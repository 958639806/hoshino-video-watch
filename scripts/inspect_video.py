"""Extract timestamped evidence from local media, with optional speech recognition."""

import argparse
import html
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import wave


FORMATS = "mov,matroska,webm,avi,flv,ogg,mpeg,mpegts,asf"
INPUT_OPTIONS = ["-protocol_whitelist", "file", "-format_whitelist", FORMATS]
TEXT_SUBS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
MAX_BYTES = 512 * 1024 * 1024
MAX_SECONDS = 4 * 3600
MAX_ASR_SECONDS = 900
MAX_SUBTITLE_TRACKS = 6
MAX_SEGMENTS = 400
SUBTITLE_BYTES = 512 * 1024
FF_LIMIT = 180
ASR_LIMIT = 180
TIMECODE = re.compile(r"(\d+):(\d{2}):(\d{2})[,.](\d{3})")


class InspectError(ValueError):
    pass


def run_tool(args, deadline, timeout=30):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise InspectError("media processing time limit reached")
    try:
        result = subprocess.run(
            list(map(str, args)), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, timeout=min(remaining, timeout),
        )
    except subprocess.TimeoutExpired as exc:
        raise InspectError("media processing time limit reached") from exc
    if result.returncode:
        raise InspectError("media tool could not process the input")
    return result.stdout


def binary(name):
    command = os.environ.get(name.upper()) or name
    resolved = shutil.which(command)
    if not resolved:
        raise InspectError(f"{name} missing; install it or set {name.upper()}")
    return resolved


def number(value, fallback=0.0):
    try:
        result = float(value)
    except (ValueError, TypeError):
        return fallback
    return result if math.isfinite(result) else fallback


def frame_interval(stream):
    numerator, _, denominator = stream.get("avg_frame_rate", "").partition("/")
    rate = number(numerator) / (number(denominator) or 1)
    return min(5.0, 1 / rate) if rate > 0 else 0.04


def probe(media, deadline):
    entries = (
        "format=duration,start_time:stream=index,codec_type,codec_name,width,height,"
        "duration,start_time,avg_frame_rate,nb_frames:stream_disposition=attached_pic,default,"
        "timed_thumbnails,still_image:stream_tags=language"
    )
    raw = run_tool([binary("ffprobe"), "-v", "error", *INPUT_OPTIONS, "-show_entries",
                    entries, "-of", "json", media], deadline)
    info = json.loads(raw)
    streams = info.get("streams", [])
    if len(streams) > 128:
        raise InspectError("stream count exceeds limit")
    videos = [
        stream for stream in streams if stream.get("codec_type") == "video"
        and not any(stream.get("disposition", {}).get(tag)
                    for tag in ("attached_pic", "timed_thumbnails", "still_image"))
    ]
    if not videos:
        raise InspectError("no playable video stream (artwork alone is insufficient)")
    video = max(videos, key=lambda stream: stream.get("disposition", {}).get("default", 0))
    if not 0 < video.get("width", 0) * video.get("height", 0) <= 36_000_000:
        raise InspectError("unsupported video dimensions")
    fmt = info.get("format", {})
    origin = number(fmt.get("start_time"))
    video_start = max(0.0, number(video.get("start_time"), origin) - origin)
    duration = number(fmt.get("duration")) or number(video.get("duration"))
    v_duration = number(video.get("duration"))
    # Some older mov demuxers report the absolute end time in the duration field.
    # Correct only when the independent sample count/rate agrees with the subtraction.
    frames = number(video.get("nb_frames"))
    absolute_start = number(video.get("start_time"))
    expected = frames * frame_interval(video)
    if frames > 0 and absolute_start > 0.1 and v_duration > expected:
        if abs((v_duration - absolute_start) - expected) < min(0.05, absolute_start / 8):
            v_duration -= absolute_start
            if origin > 0 and abs(duration - origin - (v_duration + video_start)) < 0.05:
                duration -= origin
    if not 0 < duration <= MAX_SECONDS:
        raise InspectError("unknown duration or media exceeds 4 hours")
    video_end = min(duration, video_start + v_duration) if v_duration > 0 else duration
    return streams, video, duration, origin, [video_start, video_end]


def metadata(stream):
    return {
        "stream_index": stream["index"], "codec": stream.get("codec_name"),
        "language": stream.get("tags", {}).get("language"),
    }


def sampling_targets(start, end, frame_step, count):
    span = end - start
    last = max(start, end - min(span / 2, frame_step))
    return [start + (last - start) * i / (count - 1) for i in range(count)]


def plan_frames(ff, media, video, start, end, count, deadline):
    interval = frame_interval(video)
    uniform = sampling_targets(start, end, interval, count)
    strategy = {"method": "uniform", "scene_scan": "not_requested"}
    if end - start > 60 or count < 4:
        return uniform, strategy
    # Reserve several slots for short-lived shots. Omitting fps preserves actual source timestamps.
    scan = ("scale=w='min(iw,192)':h=-2,select='gt(scene,0.16)',"
            "metadata=mode=print:key=lavfi.scene_score:file=-")
    try:
        raw = run_tool([*ff, "-ss", f"{start:.6f}", "-t", f"{end - start:.6f}",
                        "-copyts", "-start_at_zero", *INPUT_OPTIONS, "-threads", "2", "-i", media,
                        "-map", f"0:{video['index']}", "-vf", scan, "-threads", "1", "-fps_mode", "passthrough",
                        "-frames:v", "128", "-f", "null", "-"], deadline, timeout=10)
    except InspectError:
        strategy["scene_scan"] = "unavailable"
        return uniform, strategy
    matches = re.findall(rb"pts_time:([\d.eE+-]+)\s+lavfi.scene_score=([\d.]+)", raw)
    cuts = [(number(t), number(score)) for t, score in matches if start <= number(t) < end]
    strategy["scene_scan"] = "candidate_limit" if len(matches) == 128 else "ok"
    if not cuts:
        return uniform, strategy
    slots = min(len(cuts), max(1, count // 3))
    targets = sampling_targets(start, end, interval, count - slots)
    for point, _ in sorted(cuts, key=lambda cut: cut[1], reverse=True):
        if len(targets) == count:
            break
        if min(abs(t - point) for t in targets) > min(interval / 2, 0.04):
            # ffmpeg rounds seeks up to a decodeable frame; allow for rounded scene timestamps.
            targets.append(max(start, point - min(0.0001, interval / 10)))
            strategy["method"] = "uniform_and_scene_changes"
    for point in sorted(uniform, key=lambda t: min(abs(t - u) for u in targets), reverse=True):
        if len(targets) == count:
            break
        if point not in targets:
            targets.append(point)
    return sorted(targets), strategy


def extract_frames(ff, media, video, start, end, targets, stage, deadline):
    directory = stage / "frames"
    directory.mkdir()
    frames = []
    seen = set()
    for i, target in enumerate(targets):
        # Encode the actual presentation timestamp as microseconds in the output name.
        # This also works for variable frame rate where a nominal frame rate cannot locate a frame.
        pattern = f"seek_{i}_%d.jpg"
        run_tool([*ff, "-ss", f"{target:.6f}", "-copyts", "-start_at_zero",
                  *INPUT_OPTIONS, "-threads", "2", "-i", media, "-map", f"0:{video['index']}",
                  "-vf", "scale=w='min(iw,1280)':h='min(ih,1280)':force_original_aspect_ratio=decrease",
                  "-frames:v", "1", "-threads", "1", "-fps_mode", "passthrough", "-enc_time_base", "1:1000000",
                  "-frame_pts", "1", "-q:v", "3", directory / pattern], deadline)
        for generated in directory.glob(f"seek_{i}_*.jpg"):
            pts = int(generated.stem.rsplit("_", 1)[1])
            sec = pts / 1_000_000
            if pts in seen or sec + 0.000002 < start or sec >= end or not generated.stat().st_size:
                generated.unlink()
                continue
            name = f"frames/{len(frames) + 1:03}.jpg"
            generated.rename(stage / name)
            frames.append({"path": name, "time_s": sec, "requested_s": round(target, 6)})
            seen.add(pts)
    if not frames:
        raise InspectError("no frame with a verified timestamp in this interval")
    return frames


def cue_time(match):
    h, m, s, ms = map(int, match.groups())
    return 3600 * h + 60 * m + s + ms / 1000


def parse_srt(content, start, end):
    segments = []
    truncated = False
    for cue in re.split(r"\n[ \t]*\n", content.replace("\r\n", "\n").strip()):
        lines = cue.splitlines()
        position = next((i for i, line in enumerate(lines[:2]) if "-->" in line), None)
        if position is None:
            continue
        times = list(TIMECODE.finditer(lines[position]))
        if len(times) != 2:
            continue
        begin, finish = map(cue_time, times)
        if finish <= start or begin >= end or finish <= begin:
            continue
        text = html.unescape(re.sub(r"</?(?:i|b|u|font)\b[^>]*>", "",
                                    "\n".join(lines[position + 1:]), flags=re.I)).strip()
        if text:
            if len(segments) == MAX_SEGMENTS:
                truncated = True
                break
            truncated |= len(text) > 1600
            segments.append({"start_s": max(start, begin), "end_s": min(end, finish), "text": text[:1600]})
    return segments, truncated


def extract_subtitles(ff, media, streams, start, end, stage, deadline):
    tracks = []
    for i, stream in enumerate(s for s in streams if s.get("codec_type") == "subtitle"):
        track = {**metadata(stream), "range_s": [start, end], "segments": []}
        tracks.append(track)
        if i >= MAX_SUBTITLE_TRACKS:
            track["status"] = "track_limit"
            continue
        if stream.get("codec_name") not in TEXT_SUBS:
            track["status"] = "unsupported_codec"
            continue
        scratch = stage / f"captions-{i}.srt"
        try:
            # Start from the beginning so a cue spanning the requested start remains available.
            run_tool([*ff, "-copyts", "-start_at_zero", *INPUT_OPTIONS, "-i", media,
                      "-map", f"0:{stream['index']}", "-t", f"{end:.6f}", "-c:s", "srt",
                      "-fs", str(SUBTITLE_BYTES), scratch], deadline)
            size = scratch.stat().st_size
            with scratch.open("rb") as handle:
                content = handle.read(SUBTITLE_BYTES).decode("utf-8-sig", "replace")
            track["segments"], truncated = parse_srt(content, start, end)
            track["status"] = "partial" if truncated or size >= SUBTITLE_BYTES else "ok"
        except (InspectError, OSError):
            track["status"] = "unavailable"
        finally:
            scratch.unlink(missing_ok=True)
    return tracks


def asr_worker(model_dir, wav_file):
    # The parent runs inference in a child with a timeout. Local directories only, no model download.
    from faster_whisper import WhisperModel
    import numpy as np
    model = WhisperModel(str(model_dir), device="cpu", compute_type="int8",
                         cpu_threads=4, num_workers=1, local_files_only=True)
    with wave.open(str(wav_file), "rb") as source:
        pcm = source.readframes(source.getnframes())
    waveform = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    segments, info = model.transcribe(waveform, vad_filter=True, beam_size=3,
                                      condition_on_previous_text=False)
    result = {"status": "ok", "segments": []}
    for segment in segments:
        text = segment.text.strip()
        if not text:
            continue
        if len(result["segments"]) == MAX_SEGMENTS:
            result["status"] = "partial"
            break
        bounded_text = text[:1600]
        if len(bounded_text) < len(text):
            result["status"] = "partial"
        low = (segment.avg_logprob < -1.0 or segment.no_speech_prob >= 0.6
               or segment.compression_ratio > 2.4)
        result["segments"].append({
            "start_s": segment.start, "end_s": segment.end, "text": bounded_text,
            "low_confidence": low, "avg_logprob": round(segment.avg_logprob, 4),
            "no_speech_prob": round(segment.no_speech_prob, 4),
        })
    if result["segments"]:
        result["language"] = info.language
    print(json.dumps(result, allow_nan=False))


def transcribe_wav(wav_file, model, mimo_key_file, start, end, stream_index):
    """Use the same clock and provider selection for local and SSH audio."""
    deadline = time.monotonic() + ASR_LIMIT
    audio_end = min(end, start + MAX_ASR_SECONDS)
    result = None
    if mimo_key_file:
        import mimo_asr
        result = mimo_asr.transcribe(wav_file, mimo_key_file, start, min(deadline, time.monotonic() + 65))
    if model and model.is_dir() and (not result or not result["segments"]):
        cmd = [sys.executable, Path(__file__).resolve(), "--asr-worker", model.resolve(), wav_file]
        result = json.loads(run_tool(cmd, deadline, timeout=ASR_LIMIT))
        for segment in result["segments"]:
            for field in ("start_s", "end_s"):
                segment[field] = round(min(audio_end, max(start, start + segment[field])), 3)
        result["segments"] = [s for s in result["segments"] if s["end_s"] > s["start_s"]]
    if result is None:
        return {"status": "local_model_missing", "segments": []}
    if audio_end < end and result["status"] in ("ok", "empty"):
        result["status"] = "partial"
    result.update(stream_index=stream_index, range_s=[start, audio_end])
    return result


def extract_asr(ff, media, stream, model, start, end, stage, deadline, *, mimo_key_file=None, tracks=()):
    if not model and not mimo_key_file:
        return {"status": "not_requested", "segments": []}
    if stream is None:
        return {"status": "no_audio", "segments": []}
    if mimo_key_file:
        import mimo_asr
        if mimo_asr.captions_cover(tracks, start, end):
            return {"status": "captions_available", "segments": []}
    elif end - start > MAX_ASR_SECONDS:
        return {"status": "range_exceeds_900s", "segments": []}
    elif not model.is_dir():
        return {"status": "local_model_missing", "segments": []}
    audio_end = min(end, start + MAX_ASR_SECONDS)
    wav_file = stage / "asr-input.wav"
    try:
        # Insert silence for late-starting or discontinuous audio and put ASR offsets on the media clock.
        af = f"atrim=start={start:.6f}:end={audio_end:.6f},asetpts=PTS-{start:.6f}/TB,aresample=16000:async=1:first_pts=0"
        run_tool([*ff, "-ss", f"{start:.6f}", "-copyts", "-start_at_zero", *INPUT_OPTIONS,
                  "-threads", "2", "-i", media, "-map", f"0:{stream['index']}", "-af", af,
                  "-t", f"{audio_end - start:.6f}", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
                  wav_file], deadline)
        with wave.open(str(wav_file), "rb") as source:
            if not source.getnframes():
                return {"status": "no_audio_in_range", "segments": []}
        return transcribe_wav(wav_file, model, mimo_key_file, start, end, stream["index"])
    except (OSError, ValueError, EOFError, wave.Error):
        return {"status": "unavailable", "segments": []}
    finally:
        wav_file.unlink(missing_ok=True)


def local_path(text):
    if str(text).startswith(("\\\\", "//")):
        raise InspectError("local filesystem paths required")
    path = Path(text).resolve()
    if str(path).startswith(("\\\\", "//")):
        raise InspectError("local filesystem paths required")
    return path


def inspect(args):
    media = local_path(args.input)
    if not media.is_file() or not 0 < media.stat().st_size <= MAX_BYTES:
        raise InspectError("input must be a regular local file of at most 512 MiB")
    if not 2 <= args.frames <= 32:
        raise InspectError("--frames must be in 2..32")
    output = local_path(args.output)
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise InspectError("--output must be a new or empty directory")
    model = local_path(args.asr_model) if args.asr_model else None
    deadline = time.monotonic() + FF_LIMIT
    streams, video, duration, origin, video_range = probe(media, deadline)
    start, end = args.start, duration if args.end is None else args.end
    if not 0 <= start < end <= duration:
        raise InspectError("range must satisfy 0 <= start < end <= media duration")
    visual_start, visual_end = max(start, video_range[0]), min(end, video_range[1])
    if visual_end <= visual_start:
        raise InspectError("requested interval has no video stream")
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    selected_audio = max(audio, key=lambda s: s.get("disposition", {}).get("default", 0), default=None)
    ff = [binary("ffmpeg"), "-nostdin", "-hide_banner", "-nostats", "-loglevel", "error"]
    output.mkdir(parents=True, exist_ok=True)
    # Acquire an exclusive directory inside the empty destination; publish the manifest last.
    lock = output / ".inspection-lock"
    try:
        lock.mkdir()
    except FileExistsError as exc:
        raise InspectError("output in use") from exc
    try:
        if any(item != lock for item in output.iterdir()):
            raise InspectError("output in use")
        with tempfile.TemporaryDirectory(dir=lock) as tmp:
            stage = Path(tmp)
            targets, strategy = plan_frames(ff, media, video, visual_start, visual_end, args.frames, deadline)
            frames = extract_frames(ff, media, video, visual_start, visual_end, targets, stage, deadline)
            subs = extract_subtitles(ff, media, streams, start, end, stage, deadline)
            mimo_key = getattr(args, "mimo_key_file", None)
            tracks = list(subs)
            if mimo_key and getattr(args, "subtitle_file", None):
                from bilibili_captions import read_captions
                tracks.extend(read_captions(local_path(args.subtitle_file), "platform", start, end))
            asr = extract_asr(ff, media, selected_audio, model, start, end, stage, deadline,
                              mimo_key_file=mimo_key, tracks=tracks)
            evidence = {
                "schema_version": 1, "duration_s": duration, "range_s": [start, end],
                "format_start_s": origin, "video_stream": {**metadata(video), "range_s": video_range},
                "audio_streams": list(map(metadata, audio)), "frames": frames,
                "requested_frames": args.frames, "sampling": strategy, "subtitles": subs, "asr": asr,
            }
            manifest = stage / "evidence.json"
            manifest.write_text(json.dumps(evidence, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                                encoding="utf-8")
            (stage / "frames").rename(output / "frames")
            try:
                manifest.rename(output / "evidence.json")
            except BaseException:
                (output / "frames").rename(stage / "frames")
                raise
    finally:
        lock.rmdir()
    print(json.dumps({"evidence": str(output / "evidence.json"), "frames": len(frames)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="downloaded local media file")
    parser.add_argument("--output", required=True, help="new or empty output directory")
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--end", type=float)
    parser.add_argument("--frames", type=int, default=12, help="number of target timestamps, 2..32")
    parser.add_argument("--asr-model", help="local faster-whisper model directory")
    parser.add_argument("--mimo-key-file", type=Path, help="absolute path to a private Xiaomi MiMo ASR key file")
    parser.add_argument("--subtitle-file", help="local WebVTT sidecar used to check speech coverage")
    inspect(parser.parse_args())


if __name__ == "__main__":
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "--asr-worker":
            asr_worker(Path(sys.argv[2]), Path(sys.argv[3]))
        else:
            main()
    except (OSError, ValueError, KeyError) as exc:
        sys.exit(f"inspect_video: {exc}")

"""Fetch a public Bilibili part and extract evidence in the SSH job directory."""

from argparse import Namespace
from contextlib import redirect_stdout
import gzip
import io
import json
from pathlib import Path
import re
import shutil
import sys
import time

import acquire_video
from bilibili_captions import read_captions
from bilibili_comments import start_comments
import inspect_video


SPEECH_LIMIT = 15 * 1024 * 1024


def speech_clip(media, stream, start, end, output):
    if not stream:
        return "no_audio_in_range"
    # Keep the full visual range, but bound the audio transfer to the first 15 minutes.
    end = min(end, start + inspect_video.MAX_ASR_SECONDS)
    clip = output / "speech.ulaw"
    archive = output / "speech.ulaw.gz"
    filters = (f"atrim=start={start:.6f}:end={end:.6f},asetpts=PTS-{start:.6f}/TB,"
               "aresample=16000:async=1:first_pts=0")
    try:
        inspect_video.run_tool(
            [inspect_video.binary("ffmpeg"), "-nostdin", "-loglevel", "error",
             "-ss", f"{start:.6f}", "-copyts", "-start_at_zero",
             *inspect_video.INPUT_OPTIONS, "-threads", "2", "-i", media,
             "-map", f"0:{stream['stream_index']}", "-af", filters, "-t", f"{end-start:.6f}",
             "-ar", "16000", "-ac", "1", "-c:a", "pcm_mulaw", "-f", "mulaw", clip],
            time.monotonic() + 35,
        )
        size = clip.stat().st_size
        if not size:
            return "no_audio_in_range"
        if size > SPEECH_LIMIT:
            return "audio_transfer_limit"
        with clip.open("rb") as source, gzip.open(archive, "wb", compresslevel=3) as target:
            shutil.copyfileobj(source, target)
        if archive.stat().st_size > SPEECH_LIMIT:
            archive.unlink()
            return "audio_transfer_limit"
        return "audio_ready"
    except (inspect_video.InspectError, OSError, ValueError):
        archive.unlink(missing_ok=True)
        return "unavailable"
    finally:
        clip.unlink(missing_ok=True)


def run(job, request):
    downloaded = job / "media"
    output = job / "evidence"
    try:
        acquired = acquire_video.acquire(request["url"], downloaded)
        if acquired["platform"] != "bilibili":
            raise acquire_video.Unavailable("unsupported_url")
        finish_comments = start_comments(acquired.get("bilibili_aid"))
        media = Path(acquired["media_path"])
        with redirect_stdout(io.StringIO()):
            inspect_video.inspect(Namespace(input=media, output=output, asr_model=None, mimo_key_file=None,
                                            start=request["start"], end=request["end"], frames=request["frames"]))
        manifest = output / "evidence.json"
        evidence = json.loads(manifest.read_text(encoding="utf-8"))
        start, end = evidence["range_s"]
        stream = next(iter(evidence["audio_streams"]), None)
        speech = speech_clip(media, stream, start, end, output) if request["speech"] else "not_requested"
        evidence.update(route="ssh_frames", part=acquired["part"], bvid=acquired["bvid"],
                        source_bytes=media.stat().st_size, asr={"status": speech, "segments": []},
                        platform_subtitles=read_captions(acquired["subtitle_path"], acquired["subtitle_source"],
                                                        start, end),
                        bilibili_comments=finish_comments())
        manifest.write_text(json.dumps(evidence, allow_nan=False), encoding="utf-8")
    finally:
        if downloaded.is_dir():
            shutil.rmtree(downloaded)


if __name__ == "__main__":
    try:
        working_dir = Path.cwd()
        request = json.loads((working_dir / "request.json").read_text(encoding="utf-8"))
        run(working_dir, request)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, acquire_video.Unavailable) else ""
        print(reason if re.fullmatch(r"[a-z0-9_]{1,64}", reason) else "remote_media_processing_failed", flush=True)
        sys.exit(1)

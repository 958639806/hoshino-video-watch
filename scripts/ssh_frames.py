"""Download timestamped evidence from an administrator-configured SSH worker."""

import argparse
import gzip
import json
import math
import os
from pathlib import Path
import struct
import sys
import tempfile
import time
import wave

import acquire_video as acquire
import inspect_video as inspect
from ssh_channel import collect


def read_config(argument):
    name = argument or os.environ.get("HOSHINO_WATCH_SSH_CONFIG")
    if not name:
        raise acquire.Unavailable("ssh_config_missing")
    path = Path(name).expanduser()
    if not path.is_absolute() or not path.is_file():
        raise acquire.Unavailable("ssh_config_missing")
    if os.name == "posix" and path.stat().st_mode & 0o022:
        raise acquire.Unavailable("ssh_config_permissions")
    with path.open("rb") as file:
        raw = file.read(16_385)
    if len(raw) > 16_384:
        raise acquire.Unavailable("invalid_ssh_config")
    config = json.loads(raw)
    if (not isinstance(config, dict) or not {"host", "username", "known_hosts", "identity_file"} <= config.keys()
            or any(not isinstance(config[key], str) or not config[key].strip()
                   for key in ("host", "username", "known_hosts", "identity_file"))
            or type(config.get("port", 22)) is not int or not 0 < config.get("port", 22) < 65536):
        raise acquire.Unavailable("invalid_ssh_config")
    return config


def connect(config):
    try:
        import paramiko
    except ImportError:
        raise acquire.Unavailable("paramiko_missing") from None
    host, port = config["host"], config.get("port", 22)
    known_hosts = Path(config["known_hosts"]).expanduser()
    identity = Path(config["identity_file"]).expanduser()
    if not (known_hosts.is_absolute() and identity.is_absolute() and identity.is_file()):
        raise acquire.Unavailable("invalid_ssh_config")
    client = paramiko.SSHClient()
    try:
        client.load_host_keys(str(known_hosts))
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        if not client.get_host_keys().lookup(host if port == 22 else f"[{host}]:{port}"):
            raise acquire.Unavailable("ssh_host_key_missing")
        client.connect(host, port=port, username=config["username"], key_filename=str(identity),
                       allow_agent=False, look_for_keys=False, timeout=10, auth_timeout=12, banner_timeout=12)
        return client
    except Exception:
        client.close()
        raise


def ulaw_sample(byte):
    # ITU-T G.711 mu-law expands each stored byte to signed 16-bit PCM.
    value = (~byte) & 255
    magnitude = (((value & 15) * 8 + 132) << ((value >> 4) & 7)) - 132
    return struct.pack("<h", -magnitude if value & 128 else magnitude)


def transcribe(evidence, stage, model):
    if model and not model.is_dir():
        evidence["asr"]["status"] = "local_model_missing"
        return
    if evidence["asr"]["status"] != "audio_ready":
        return
    audio = stage / "speech.ulaw.gz"
    wav = stage / "speech.wav"
    start, end = evidence["range_s"]
    try:
        max_samples = math.ceil((end - start) * 16000) + 1
        if not 1 <= max_samples <= inspect.MAX_ASR_SECONDS * 16000 + 1:
            raise ValueError("invalid speech range")
        table = [ulaw_sample(value) for value in range(256)]
        samples = 0
        with gzip.open(audio, "rb") as source, wave.open(str(wav), "wb") as dest:
            dest.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            while chunk := source.read(32768):
                samples += len(chunk)
                if samples > max_samples:
                    raise ValueError("invalid speech length")
                dest.writeframesraw(b"".join(map(table.__getitem__, chunk)))
        command = [sys.executable, Path(inspect.__file__), "--asr-worker", model, wav]
        result = json.loads(inspect.run_tool(command, time.monotonic() + inspect.ASR_LIMIT, inspect.ASR_LIMIT))
        for segment in result["segments"]:
            for key in ("start_s", "end_s"):
                segment[key] = round(min(end, max(start, start + segment[key])), 3)
        result["segments"] = [s for s in result["segments"] if s["end_s"] > s["start_s"]]
        result.update(range_s=[start, end], stream_index=evidence["audio_streams"][0]["stream_index"])
        evidence["asr"] = result
    except (OSError, ValueError, EOFError, wave.Error):
        evidence["asr"] = {"status": "unavailable", "segments": [], "range_s": [start, end]}
    finally:
        audio.unlink(missing_ok=True)
        wav.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--output", required=True, help="new destination directory")
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--end", type=float)
    parser.add_argument("--frames", type=int, default=12)
    parser.add_argument("--ssh-config")
    parser.add_argument("--asr-model")
    args = parser.parse_args()
    site, url = acquire.canonical(args.url)
    if site != "bilibili":
        raise acquire.Unavailable("unsupported_url")
    if (not 2 <= args.frames <= 32 or not math.isfinite(args.start) or not 0 <= args.start < acquire.MAX_SECONDS
            or args.end is not None and not args.start < args.end <= acquire.MAX_SECONDS):
        raise acquire.Unavailable("invalid_range_or_frame_count")
    output = inspect.local_path(args.output)
    if output.exists():
        raise acquire.Unavailable("output_exists")
    model = inspect.local_path(args.asr_model) if args.asr_model else None
    config = read_config(args.ssh_config)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp) / "result"
        stage.mkdir()
        with connect(config) as client:
            evidence = collect(client, url, args, stage, bool(model and model.is_dir()))
        transcribe(evidence, stage, model)
        (stage / "evidence.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2,
                                                      allow_nan=False) + "\n", encoding="utf-8")
        stage.rename(output)
    print(json.dumps({"status": "ok", "route": "ssh_frames", "part": evidence["part"],
                      "frames": len(evidence["frames"])}))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        reason = str(exc) if isinstance(exc, acquire.Unavailable) else "ssh_connection_or_transfer_failed"
        print(json.dumps({"status": "unavailable", "reason": reason}))
        sys.exit(1)

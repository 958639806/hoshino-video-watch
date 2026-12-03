"""Stream bounded evidence over the SSH worker's forced command."""

from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile

import acquire_video as acquire


MIB = 1 << 20
COMMAND = "hoshino-watch-frames-v1"
WORKER = Path(__file__).resolve().with_name("ssh_frames_worker.py")


def block(stream, maximum):
    prefix = stream.read(4)
    if len(prefix) != 4:
        raise acquire.Unavailable("incomplete_evidence")
    size = int.from_bytes(prefix, "big")
    if not 0 < size <= maximum:
        raise acquire.Unavailable("evidence_transfer_limit")
    data = stream.read(size)
    if len(data) != size:
        raise acquire.Unavailable("incomplete_evidence")
    return data


def send_block(data):
    output = sys.stdout.buffer
    output.write(len(data).to_bytes(4, "big"))
    output.write(data)


def collect(client, url, args, stage, want_audio):
    request = dict(url=url, start=args.start, end=args.end, frames=args.frames, speech=want_audio)
    stdin, stdout, stderr = client.exec_command(COMMAND, timeout=335)
    with stdin, stdout, stderr:
        stdin.write(json.dumps(request).encode())
        stdin.flush()
        stdin.channel.shutdown_write()
        raw = block(stdout, 2 * MIB)
        result = json.loads(raw)
        if "error" in result:
            reason = result["error"]
            raise acquire.Unavailable(reason if isinstance(reason, str) and re.fullmatch("[a-z0-9_]{1,64}", reason)
                                      else "ssh_worker_failed")
        frames = result.get("frames") or []
        if result.get("route") != "ssh_frames" or not 1 <= len(frames) <= args.frames:
            raise acquire.Unavailable("invalid_frame_manifest")
        (stage / "frames").mkdir()
        total = 0
        for i, frame in enumerate(frames, 1):
            name = f"frames/{i:03}.jpg"
            if frame.get("path") != name:
                raise acquire.Unavailable("invalid_frame_manifest")
            data = block(stdout, min(3 * MIB, 12 * MIB - total))
            if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
                raise acquire.Unavailable("invalid_frame_image")
            (stage / name).write_bytes(data)
            total += len(data)
        speech = 0
        if result["asr"]["status"] == "audio_ready":
            if not want_audio:
                raise acquire.Unavailable("unexpected_audio")
            data = block(stdout, 15 * MIB)
            (stage / "speech.ulaw.gz").write_bytes(data)
            speech = len(data)
        if stdout.read(1) or stdout.channel.recv_exit_status() != 0:
            raise acquire.Unavailable("invalid_frame_response")
        result["transfer_bytes"] = dict(frames=total, manifest=len(raw), speech=speech)
        return result


def validate(request):
    if not isinstance(request, dict) or set(request) != {"url", "start", "end", "frames", "speech"}:
        raise acquire.Unavailable("invalid_request")
    if not isinstance(request["url"], str):
        raise acquire.Unavailable("invalid_request")
    site, canonical = acquire.canonical(request["url"])
    start, end = request["start"], request["end"]
    if (site != "bilibili" or type(request["frames"]) is not int or not 2 <= request["frames"] <= 32
            or type(request["speech"]) is not bool or type(start) not in (int, float)
            or not math.isfinite(start) or not 0 <= start < acquire.MAX_SECONDS
            or end is not None and (type(end) not in (int, float) or not start < end <= acquire.MAX_SECONDS)):
        raise acquire.Unavailable("invalid_request")
    return {**request, "url": canonical}


@contextmanager
def worker_slot():
    import fcntl
    state_home = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    state = state_home / "hoshino-video-watch"
    state.mkdir(parents=True, exist_ok=True)
    for i in range(2):
        with (state / f"worker-{i}.lock").open("ab") as slot:
            try:
                fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            yield
            return
    raise acquire.Unavailable("ssh_worker_busy")


def request_timeout(_signal_number, _frame):
    raise acquire.Unavailable("request_timeout")


def read_request():
    signal.signal(signal.SIGALRM, request_timeout)
    signal.alarm(10)
    try:
        raw = sys.stdin.buffer.read(8193)
        if len(raw) > 8192:
            raise acquire.Unavailable("invalid_request")
        return validate(json.loads(raw))
    finally:
        signal.alarm(0)


def run_worker(job, request):
    (job / "request.json").write_text(json.dumps(request), encoding="utf-8")
    worker = subprocess.Popen([sys.executable, "-B", str(WORKER)], cwd=job, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        response, _ = worker.communicate(timeout=300)
    finally:
        if worker.poll() is None:
            os.killpg(worker.pid, signal.SIGKILL)
            worker.wait()
    if worker.returncode:
        code = response.decode(errors="replace").strip()
        raise acquire.Unavailable(code if re.fullmatch("[a-z0-9_]{1,64}", code) else "ssh_worker_failed")


def file_block(path, maximum):
    with path.open("rb") as source:
        data = source.read(maximum + 1)
    if not 0 < len(data) <= maximum:
        raise acquire.Unavailable("evidence_transfer_limit")
    return data


def serve():
    if os.environ.get("SSH_ORIGINAL_COMMAND") != COMMAND:
        raise acquire.Unavailable("unsupported_command")
    request = read_request()
    os.umask(0o077)
    with worker_slot(), tempfile.TemporaryDirectory(prefix="hoshino-watch-") as name:
        job = Path(name)
        run_worker(job, request)
        output = job / "evidence"
        raw = file_block(output / "evidence.json", 2 * MIB)
        evidence = json.loads(raw)
        payload = [raw]
        remaining = 12 * MIB
        for i in range(1, len(evidence["frames"]) + 1):
            frame = file_block(output / "frames" / f"{i:03}.jpg", min(3 * MIB, remaining))
            payload.append(frame)
            remaining -= len(frame)
        if request["speech"] and evidence["asr"]["status"] == "audio_ready":
            payload.append(file_block(output / "speech.ulaw.gz", 15 * MIB))
        for part in payload:
            send_block(part)
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    try:
        serve()
    except Exception as exc:
        code = str(exc) if isinstance(exc, acquire.Unavailable) else "ssh_worker_failed"
        send_block(json.dumps({"error": code}).encode())
        sys.exit(1)

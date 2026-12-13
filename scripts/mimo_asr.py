"""Optional MiMo transcription for local and SSH-supplied 16 kHz PCM audio."""

import base64
from concurrent.futures import ThreadPoolExecutor
import http.client
import io
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
import time
import wave


MODEL = "mimo-v2.5-asr"
RATE = 16_000
MAX_SECONDS = 900
CHUNK_SECONDS = 60
PARALLELISM = 3
MAX_TEXT = 12_000
MAX_RESPONSE = 1 << 20


def captions_cover(tracks, start, end):
    """Use the union of valid cues, clipped to the requested media interval."""
    if not end > start:
        return False
    spans = []
    for track in tracks or []:
        if not isinstance(track, dict) or track.get("status", "ok") != "ok":
            continue
        for cue in track.get("segments") or []:
            if not isinstance(cue, dict) or not isinstance(cue.get("text"), str) or not cue["text"].strip():
                continue
            left, right = cue.get("start_s"), cue.get("end_s")
            if not all(type(n) in (int, float) and math.isfinite(n) for n in (left, right)):
                continue
            left, right = max(start, left), min(end, right)
            if right > left:
                spans.append((left, right))
    covered, cursor = 0, start
    for left, right in sorted(spans):
        if left - cursor > 12:
            return False
        covered += max(0, right - max(left, cursor))
        cursor = max(cursor, right)
    return end - cursor <= 12 and covered >= 0.8 * (end - start)


def _read_key(key_file):
    path = Path(key_file)
    if not path.is_absolute() or str(path).startswith(("\\\\", "//")):
        raise ValueError("local absolute key file required")
    before = path.lstat()
    if not stat.S_ISREG(before.st_mode) or getattr(before, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError("invalid key file")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not os.path.samestat(before, info) or info.st_nlink != 1 or info.st_size > 514:
            raise ValueError("invalid key file")
        if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise ValueError("private key file required")
        value = stream.read(515).rstrip(b"\r\n")
    if not re.fullmatch(rb"[!-~]{8,512}", value):
        raise ValueError("invalid key")
    return value.decode("ascii")


def _encode(pcm, deadline):
    if len(pcm) > 10 * RATE * 2 and deadline - time.monotonic() > 4:
        try:
            encoded = subprocess.run([
                os.environ.get("FFMPEG") or "ffmpeg", "-nostdin", "-loglevel", "error",
                "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "pipe:0",
                "-codec:a", "libmp3lame", "-b:a", "64k", "-f", "mp3", "pipe:1",
            ], input=pcm, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4, check=True)
            if 0 < len(encoded.stdout) < len(pcm):
                return encoded.stdout, "audio/mpeg", "mp3"
        except (OSError, subprocess.SubprocessError):
            pass
    buf = io.BytesIO()
    with wave.open(buf, "wb") as dest:
        dest.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        dest.writeframes(pcm)
    return buf.getvalue(), "audio/wav", "wav"


def _recognize(pcm, key, deadline, stop):
    if stop.is_set() or time.monotonic() >= deadline:
        return None
    if not pcm.strip(b"\0"):
        return ""
    raw, mime, encoding = _encode(pcm, deadline)
    data = f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")
    part = {"type": "input_audio", "input_audio": {"data": data, "format": encoding}}
    body = json.dumps({"model": MODEL, "messages": [{"role": "user", "content": [part]}],
                       "asr_options": {"language": "auto"}, "stream": False}).encode()
    timeout = min(18, deadline - time.monotonic())
    if stop.is_set() or timeout <= 0:
        return None
    connection = http.client.HTTPSConnection("api.xiaomimimo.com", timeout=timeout)
    try:
        connection.request("POST", "/v1/chat/completions", body, {
            "Authorization": f"Bearer {key}", "Content-Type": "application/json",
        })
        response = connection.getresponse()
        if response.status in (401, 402, 403, 429):
            stop.set()
        if response.status != 200:
            return None
        payload = response.read(MAX_RESPONSE + 1)
        if len(payload) > MAX_RESPONSE or time.monotonic() >= deadline:
            return None
        choice = json.loads(payload)["choices"][0]
        if choice.get("finish_reason") not in (None, "stop"):
            return None
        text = choice["message"]["content"]
        if isinstance(text, list):
            text = "".join(piece if isinstance(piece, str) else piece["text"] for piece in text)
        return text.strip() if isinstance(text, str) else None
    except (OSError, http.client.HTTPException, ValueError, TypeError, AttributeError, KeyError, IndexError, RecursionError):
        return None
    finally:
        connection.close()


def transcribe(wav_file, key_file, start, deadline):
    """Return chunk ranges on the source clock. The API does not provide word offsets."""
    segments = []
    result = {"status": "unavailable", "provider": MODEL, "segments": segments}
    if not key_file or time.monotonic() >= deadline:
        return result
    stop = threading.Event()
    remaining = MAX_TEXT
    try:
        key = _read_key(key_file)
        with wave.open(str(wav_file), "rb") as reader, ThreadPoolExecutor(max_workers=PARALLELISM) as pool:
            if (reader.getframerate(), reader.getnchannels(), reader.getsampwidth()) != (RATE, 1, 2):
                return result
            total = min(reader.getnframes(), MAX_SECONDS * RATE)
            if not total:
                return {**result, "status": "empty"}
            partial = total < reader.getnframes()
            # Balanced ranges avoid a final request with just a fraction of a second.
            count = math.ceil(total / (CHUNK_SECONDS * RATE))
            for index in range(0, count, PARALLELISM):
                if stop.is_set() or time.monotonic() >= deadline or remaining <= 0:
                    partial = True
                    break
                batch = []
                for i in range(index, min(index + PARALLELISM, count)):
                    left, right = total * i // count, total * (i + 1) // count
                    pcm = reader.readframes(right - left)
                    if len(pcm) != (right - left) * 2:
                        raise ValueError("truncated audio")
                    batch.append((left, right, pool.submit(_recognize, pcm, key, deadline, stop)))
                for left, right, pending in batch:
                    text = pending.result()
                    if text is None or remaining <= 0:
                        partial = True
                    elif text:
                        partial |= len(text) > remaining
                        segments.append({"start_s": round(start + left / RATE, 3),
                                         "end_s": round(start + right / RATE, 3), "text": text[:remaining]})
                        remaining -= len(text)
    except (EOFError, OSError, ValueError, wave.Error):
        partial = True
    if segments:
        result["status"] = "partial" if partial else "ok"
    elif not partial:
        result["status"] = "empty"
    return result

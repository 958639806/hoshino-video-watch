"""Read an acquired Bilibili WebVTT sidecar on the selected part's clock."""

from html import unescape
from pathlib import Path
import re

from acquire_video import MAX_CAPTION


MAX_CUES = 96
TEXT_BUDGET = 4000
STAMP = r"(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}"
CUE = re.compile(rf"^({STAMP})[ \t]+-->[ \t]+({STAMP})(?:[ \t]|$)")


def seconds(stamp):
    fields = stamp.split(":")
    return sum(float(value) * 60 ** place for place, value in enumerate(reversed(fields)))


def segments(body, start, end):
    cues = []
    budget = TEXT_BUDGET
    for block in re.split(r"\n[ \t]*\n", body):
        lines = block.strip().splitlines()
        if not lines or re.match(r"^(?:NOTE(?:[ \t]|$)|STYLE$|REGION$|WEBVTT(?:[ \t]|$))", lines[0]):
            continue
        pos = next((i for i, line in enumerate(lines[:2]) if CUE.match(line)), None)
        if pos is None:
            continue
        begin, finish = map(seconds, CUE.match(lines[pos]).groups())
        begin, finish = max(begin, start), min(finish, end)
        if begin >= finish:
            continue
        text = unescape(re.sub(r"<[^>]*>", "", " ".join(lines[pos + 1:])))
        text = " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", text).split())[:min(500, budget)]
        if not text:
            continue
        cues.append({"start_s": begin, "end_s": finish, "text": text})
        budget -= len(text)
        if not budget or len(cues) >= MAX_CUES:
            break
    return sorted(cues, key=lambda row: row["start_s"])


def read_captions(path, source, start, end):
    if not path or source not in {"platform", "platform_auto"}:
        return []
    try:
        with Path(path).open("rb") as subtitle:
            raw = subtitle.read(MAX_CAPTION + 1)
        if len(raw) > MAX_CAPTION:
            return []
        body = raw.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
        if not body.startswith("WEBVTT"):
            return []
        cues = segments(body, start, end)
    except (ValueError, OSError):
        return []
    return [{"source": source, "segments": cues}] if cues else []

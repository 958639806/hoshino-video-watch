"""Collect a bounded sample of the public Bilibili comment page."""

import http.client
import json
from queue import Empty, Queue
import re
from threading import Thread
import time
import urllib.error
from urllib.parse import urlencode
from urllib.request import Request

import acquire_video


COMMENT_LIMIT = 12
COMMENT_TIMEOUT = 2
RESPONSE_LIMIT = 512 * 1024
UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]")


def parse_comments(payload, aid):
    result = {"comments_status": "unavailable", "comments": []}
    if not isinstance(payload, dict) or type(payload.get("code")) is not int:
        return result
    code = payload["code"]
    if code == -101:
        result["comments_status"] = "login_required"
    elif code in (-403, -412):
        result["comments_status"] = "restricted"
    if code != 0:
        return result
    body = payload.get("data")
    if not isinstance(body, dict) or "replies" not in body:
        return result

    rows = body["replies"]
    if rows is None or rows == []:
        page = body.get("page")
        count = page.get("acount") if isinstance(page, dict) else None
        if type(count) is int and count == 0:
            result["comments_status"] = "empty"
        return result
    if not isinstance(rows, list):
        return result

    seen = set()
    for row in rows[:COMMENT_LIMIT]:
        if not isinstance(row, dict) or type(row.get("oid")) is not int or row["oid"] != aid:
            continue
        content = row.get("content")
        text = content.get("message") if isinstance(content, dict) else None
        if not isinstance(text, str):
            continue
        text = UNSAFE_TEXT.sub(" ", text).encode("utf-8", "replace").decode("utf-8")
        text = " ".join(text.split())[:500]
        if not text or text in seen:
            continue
        seen.add(text)
        item = {"text": text}
        likes = row.get("like")
        if type(likes) is int and 0 <= likes <= 1_000_000_000:
            item["likes"] = likes
        result["comments"].append(item)
    if result["comments"]:
        result["comments_status"] = "ok"
    return result


def fetch_comments(aid):
    if type(aid) is not int or not 0 < aid < 1 << 63:
        return {"comments_status": "unavailable", "comments": []}
    query = urlencode({"type": 1, "oid": aid, "pn": 1, "ps": COMMENT_LIMIT, "sort": 1})
    request = Request("https://api.bilibili.com/x/v2/reply?" + query,
                      headers={"Referer": "https://www.bilibili.com/", "User-Agent": "Mozilla/5.0",
                               "Accept-Encoding": "identity"})
    try:
        with acquire_video.public_opener().open(request, timeout=COMMENT_TIMEOUT) as response:
            raw = response.read(RESPONSE_LIMIT + 1)
        if len(raw) <= RESPONSE_LIMIT:
            return parse_comments(json.loads(raw), aid)
    except urllib.error.HTTPError as exc:
        with exc:
            if exc.code in (403, 412, 429):
                return {"comments_status": "restricted", "comments": []}
    except (acquire_video.Unavailable, OSError, ValueError, RecursionError, http.client.HTTPException):
        pass
    return {"comments_status": "unavailable", "comments": []}


def start_comments(aid):
    unavailable = {"comments_status": "unavailable", "comments": []}
    if aid is None:
        return lambda: unavailable
    deadline = time.monotonic() + COMMENT_TIMEOUT
    result = Queue(maxsize=1)

    def collect():
        evidence = fetch_comments(aid)
        result.put((time.monotonic(), evidence))

    def finish():
        try:
            completed, evidence = result.get(timeout=max(0, deadline - time.monotonic()))
            if completed <= deadline:
                return evidence
        except Empty:
            pass
        return unavailable

    # The SSH job is a dedicated process and only starts this one HTTP request
    # after the acquisition process finishes. ffmpeg reads local files.
    acquire_video.restrict_network()
    try:
        Thread(target=collect, daemon=True).start()
    except RuntimeError:
        return lambda: unavailable
    return finish

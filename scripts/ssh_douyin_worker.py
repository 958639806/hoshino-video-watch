"""Serve one Douyin evidence request under a restricted SSH entry."""

import json
import os
import signal
from pathlib import Path
import sys
import tempfile
import urllib.error
import urllib.request
from urllib.parse import urljoin, urlsplit

import acquire_video as acquire
from ssh_channel import file_block, request_timeout, send_block
from ssh_douyin import COMMAND, checked_manifest, request_url
from douyin_browser import collect


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def resolve_url(url):
    if urlsplit(url).hostname != "v.douyin.com":
        return url
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    seen = {url}
    for _ in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with opener.open(req, timeout=8):
                break
        except urllib.error.HTTPError as exc:
            with exc:
                target = exc.headers.get("Location")
                if exc.code not in {301, 302, 303, 307, 308} or not target:
                    break
            url = request_url(urljoin(url, target))
            if urlsplit(url).hostname != "v.douyin.com":
                return url
            if url in seen:
                break
            seen.add(url)
    raise acquire.Unavailable("short_link_unavailable")


def serve():
    if os.environ.get("SSH_ORIGINAL_COMMAND") != COMMAND:
        raise acquire.Unavailable("unsupported_command")
    signal.signal(signal.SIGALRM, request_timeout)
    signal.alarm(10)
    try:
        raw = sys.stdin.buffer.read(8193)
    finally:
        signal.alarm(0)
    if len(raw) > 8192:
        raise acquire.Unavailable("invalid_request")
    req = json.loads(raw)
    if not isinstance(req, dict) or set(req) != {"url"}:
        raise acquire.Unavailable("invalid_request")
    url = request_url(req["url"])
    # Guard short-link resolution independently of Chromium and its local CDP port.
    original = acquire.socket.getaddrinfo
    try:
        acquire.restrict_network()
        url = resolve_url(url)
    finally:
        acquire.socket.getaddrinfo = original

    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="hoshino-douyin-") as folder:
        stage = Path(folder)
        evidence = checked_manifest(collect(url, stage))
        images = []
        remaining = 12 * 2**20
        for item in evidence['items']:
            image = file_block(stage / item['path'], min(2 * 2**20, remaining))
            if not (image.startswith(b"\xff\xd8") and image.endswith(b"\xff\xd9")):
                raise acquire.Unavailable("invalid_douyin_image")
            images.append(image)
            remaining -= len(image)
        send_block(json.dumps(evidence, ensure_ascii=False).encode("utf-8"))
        for image in images:
            send_block(image)
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    try:
        import fcntl

        os.umask(0o077)
        # Serialize access to the single persistent browser profile.
        state_home = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
        state = state_home / "hoshino-video-watch"
        state.mkdir(parents=True, exist_ok=True)
        with (state / "douyin-worker.lock").open("ab") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            serve()
    except Exception as exc:
        code = "ssh_douyin_busy" if isinstance(exc, BlockingIOError) else "ssh_douyin_failed"
        if isinstance(exc, acquire.Unavailable):
            code = str(exc)
        send_block(json.dumps({"error": code}).encode())
        sys.exit(1)

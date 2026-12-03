"""Transfer scoped Douyin page evidence over the evidence-only SSH command."""

import argparse
import json
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlsplit

import acquire_video as acquire
from ssh_channel import block
from ssh_frames import connect, read_config


COMMAND = "hoshino-watch-douyin-v1"
MIB = 1 << 20
STATES = {"ok", "empty", "login_required", "restricted", "unavailable"}


def request_url(raw):
    if not isinstance(raw, str) or not 0 < len(raw) <= 4096 or re.search(r"[\x00-\x20\\\x7f]", raw):
        raise acquire.Unavailable("unsupported_url")
    try:
        parsed = urlsplit(raw)
        if parsed.scheme != "https" or parsed.username is not None or parsed.password is not None or parsed.port not in (None, 443):
            raise ValueError
        host, path = parsed.hostname, parsed.path.rstrip("/")
        if host == "v.douyin.com" and re.fullmatch(r"/[A-Za-z0-9_-]{2,40}", path):
            return f"https://{host}{path}"
        if host in {"douyin.com", "www.douyin.com", "iesdouyin.com", "www.iesdouyin.com"}:
            match = re.fullmatch(r"/(?:share/)?(video|note)/([0-9]{8,24})", path)
            if match and path.startswith("/share/") == host.endswith("iesdouyin.com"):
                return f"https://www.douyin.com/{match[1]}/{match[2]}"
    except ValueError:
        pass
    raise acquire.Unavailable("unsupported_url")


def checked_manifest(data):
    if not isinstance(data, dict) or not {"status", "media_kind", "comments_status"} <= data.keys():
        raise acquire.Unavailable("invalid_douyin_evidence")
    status, kind, comment_status = (data[k] for k in ("status", "media_kind", "comments_status"))
    if (status not in ("ok", "partial", "unavailable") or kind not in (None, "video", "carousel")
            or not isinstance(comment_status, str) or comment_status not in STATES):
        raise acquire.Unavailable("invalid_douyin_evidence")
    comments, items = data.get("comments"), data.get("items")
    if not isinstance(comments, list) or len(comments) > 20 or not isinstance(items, list) or len(items) > 12:
        raise acquire.Unavailable("invalid_douyin_evidence")
    evidence = {k: data[k] for k in ("status", "media_kind", "comments_status")}
    evidence["comments"] = []
    for comment in comments:
        text = comment.get("text") if isinstance(comment, dict) else None
        if not isinstance(text, str) or not 0 < len(text) <= 1000:
            raise acquire.Unavailable("invalid_douyin_evidence")
        item = {"text": text}
        if type(comment.get("likes")) is int and 0 <= comment["likes"] <= 1_000_000_000:
            item["likes"] = comment["likes"]
        evidence["comments"].append(item)
    evidence["items"] = []
    previous = 0
    for item in items:
        index = item.get("index") if isinstance(item, dict) else None
        if type(index) is not int or not previous < index <= 12:
            raise acquire.Unavailable("invalid_douyin_evidence")
        expected_path = f"item-{index:02}.jpg"
        if item.get("kind") != "image" or item.get("path") != expected_path or kind != "carousel":
            raise acquire.Unavailable("invalid_douyin_evidence")
        evidence["items"].append({"kind": "image", "index": index, "path": expected_path})
        previous = index
    return evidence


def collect(client, url, stage):
    stdin, stdout, stderr = client.exec_command(COMMAND, timeout=75)
    with stdin, stdout, stderr:
        stdin.write(json.dumps({"url": url}).encode())
        stdin.flush()
        stdin.channel.shutdown_write()
        data = json.loads(block(stdout, 128 * 1024))
        if isinstance(data, dict) and "error" in data:
            reason = data["error"]
            raise acquire.Unavailable(reason if isinstance(reason, str) and re.fullmatch(r"[a-z0-9_]{1,64}", reason)
                                      else "ssh_douyin_failed")
        evidence = checked_manifest(data)
        total = 0
        for item in evidence["items"]:
            image = block(stdout, min(2 * MIB, 12 * MIB - total))
            if not (image.startswith(b"\xff\xd8") and image.endswith(b"\xff\xd9")):
                raise acquire.Unavailable("invalid_douyin_image")
            (stage / item["path"]).write_bytes(image)
            total += len(image)
        if stdout.read(1) or stdout.channel.recv_exit_status():
            raise acquire.Unavailable("invalid_douyin_evidence")
        return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--output", required=True)
    parser.add_argument("--ssh-config", required=True)
    args = parser.parse_args()
    url = request_url(args.url)
    config = read_config(args.ssh_config)
    output = Path(args.output).absolute()
    if output.exists() or not output.parent.is_dir():
        raise acquire.Unavailable("output_unavailable")
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp) / "evidence"
        stage.mkdir()
        with connect(config) as client:
            evidence = collect(client, url, stage)
        (stage / "evidence.json").write_text(json.dumps(evidence, ensure_ascii=False), encoding="utf-8")
        stage.rename(output)
    print(json.dumps({"status": "ok", "route": "ssh_douyin"}))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        reason = str(exc) if isinstance(exc, acquire.Unavailable) else "ssh_douyin_failed"
        print(json.dumps({"status": "unavailable", "reason": reason}))
        sys.exit(1)

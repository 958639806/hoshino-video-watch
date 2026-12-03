"""Fetch one public platform video to a fresh private directory. Python 3.10+.

Entry points are in platforms.json. Platform extractors may contact their
public APIs and CDNs. Direct connections resolve to public unicast addresses
only, including after redirects. The worker never uses environment proxies or
browser credentials. ffmpeg reads finished local files only.
"""

import argparse
import ipaddress
import json
import multiprocessing
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
from urllib.parse import parse_qs, urljoin, urlsplit
import urllib.request


MIB = 1024 * 1024
MAX_MEDIA = 160 * MIB
MAX_CAPTION = MIB
MAX_METADATA = 16 * MIB
MAX_SECONDS = 7200
FETCH_TIMEOUT = 180
MERGE_TIMEOUT = 60
EXTRACTORS = {"bilibili": "BiliBili", "youtube": "Youtube", "vimeo": "Vimeo",
              "tiktok": "TikTok", "douyin": "Douyin", "wikimedia": "Wikimedia"}
MEDIA_EXTS = {"mp4", "webm", "flv", "mov", "mkv", "m4a", "mp3", "ogg", "ogv", "aac", "opus"}
SHORT_HOSTS = {"b23.tv", "v.douyin.com", "vm.tiktok.com", "vt.tiktok.com"}
DOUYIN_MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
    "Version/17.5 Mobile/15E148 Safari/604.1"
)
DOUYIN_SSR_DATA = re.compile(r"<script(?:\s[^>]*)?>\s*window\._SSR_DATA\s*=\s*")


class Unavailable(Exception):
    """A short, non-sensitive reason suitable for the host."""


def canonical(raw):
    try:
        url = urlsplit(raw)
        if (len(raw) > 4096 or re.search(r"[\x00-\x20\\\x7f]", raw)
                or url.scheme != "https" or url.port not in (None, 443)
                or url.username is not None or url.password is not None):
            raise Unavailable("unsupported_url")
        rules = json.loads(Path(__file__).with_name("platforms.json").read_text("utf-8"))
        rule = next((row for row in rules["platforms"] if url.hostname in row["hosts"]
                     and re.fullmatch(row["path_pattern"], url.path, re.ASCII)), None)
        if rule is None:
            raise Unavailable("unsupported_url")
        query = parse_qs(url.query, keep_blank_values=True, max_num_fields=64)
    except ValueError:
        raise Unavailable("unsupported_url") from None
    site = rule["id"]
    path = url.path.rstrip("/")
    if site == "bilibili":
        part = query.get("p", ["1"])
        if len(part) != 1 or not re.fullmatch(r"[1-9][0-9]{0,3}", part[0]):
            raise Unavailable("invalid_part")
        if url.hostname == "b23.tv":
            return site, "https://b23.tv" + path + ("?p=" + part[0] if "p" in query else "")
        return site, f"https://www.bilibili.com{path}?p={part[0]}"
    if url.hostname in SHORT_HOSTS:
        return site, "https://" + url.hostname + path
    if site == "youtube":
        ids = query.get("v", []) if path == "/watch" else [path.rsplit("/", 1)[-1]]
        if len(ids) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{11}", ids[0]):
            raise Unavailable("unsupported_url")
        return site, "https://www.youtube.com/watch?v=" + ids[0]
    if site == "douyin":
        if path.startswith(("/note/", "/share/note/")):
            raise Unavailable("douyin_note_unavailable")
        path = "/video/" + path.rsplit("/", 1)[-1]
    if site == "vimeo":
        # Public player uses the same numeric ID. The Vimeo webpage extractor
        # can require a logged-in account even for an embeddable public video.
        return site, "https://player.vimeo.com/video" + path
    if site == "wikimedia":
        return site, "https://commons.wikimedia.org" + path
    host = {"douyin": "www.douyin.com", "tiktok": "www.tiktok.com"}[site]
    return site, "https://" + host + path


def restrict_network():
    original = socket.getaddrinfo

    def public_resolution(host, port, *args, **kwargs):
        if str(port) not in {"80", "443"}:
            raise Unavailable("network_address_blocked")
        rows = original(host, port, *args, **kwargs)
        for _, _, _, _, address in rows:
            ip = ipaddress.ip_address(address[0])
            if isinstance(ip, ipaddress.IPv6Address):
                if ip.ipv4_mapped:
                    ip = ip.ipv4_mapped
                elif (ip.sixtofour or ip.teredo or ip in ipaddress.ip_network("64:ff9b::/96")
                      or ip in ipaddress.ip_network("64:ff9b:1::/48")):
                    raise Unavailable("network_address_blocked")
            if not ip.is_global or ip.is_multicast or ip.is_reserved:
                raise Unavailable("network_address_blocked")
        return rows

    # Both transports used here connect to the exact sockaddr returned by this
    # lookup, so a second unvalidated resolution cannot change the destination.
    socket.getaddrinfo = public_resolution


def public_opener():
    class NoFollow(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoFollow())


def resolve_short(url, site):
    opener = public_opener()
    seen = {url}
    requested_part = parse_qs(urlsplit(url).query).get("p") if site == "bilibili" else None
    for _ in range(4):
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        try:
            with opener.open(req, timeout=12):
                raise Unavailable("short_link_unavailable")
        except urllib.error.HTTPError as exc:
            with exc:
                if exc.code not in {301, 302, 303, 307, 308}:
                    raise Unavailable("short_link_unavailable") from None
                target_site, url = canonical(urljoin(url, exc.headers.get("Location", "")))
                if target_site != site or url in seen:
                    raise Unavailable("short_link_unavailable")
                if urlsplit(url).hostname not in SHORT_HOSTS:
                    if requested_part:
                        return urlsplit(url)._replace(query="p=" + requested_part[0]).geturl()
                    return url
                if site == "bilibili" and not requested_part:
                    requested_part = parse_qs(urlsplit(url).query).get("p")
                seen.add(url)
    raise Unavailable("short_link_unavailable")


def track_urls(track):
    protocol = track.get("protocol")
    if protocol in {"http", "https"} and not track.get("fragments"):
        urls = [track.get("url") or ""]
    elif protocol == "http_dash_segments":
        fragments = track.get("fragments") or []
        if not isinstance(fragments, list) or not 1 <= len(fragments) <= 250:
            return []
        urls = []
        for frag in fragments:
            if not isinstance(frag, dict) or set(frag) - {"path", "url", "duration", "fragment_count"}:
                return []
            target = frag.get("url") or frag.get("path")
            if not target:
                return []
            urls.append(urljoin(track.get("fragment_base_url") or "", target))
    else:
        return []
    return urls if all(urlsplit(u).scheme in {"http", "https"} for u in urls) else []


def choose_streams(formats):
    playable = [f for f in formats if f.get("ext") in MEDIA_EXTS
                and not f.get("has_drm") and track_urls(f)]
    videos = [f for f in playable if f.get("vcodec") != "none"]
    if not videos:
        raise Unavailable("no_direct_video_stream")
    audio = [f for f in playable if f.get("vcodec") == "none" and f.get("acodec") != "none"]
    # Raw extractor order differs between sites. Prefer a modest resolution,
    # then muxed audio/video at the same size. Keep separate audio if necessary.
    modest = [f for f in videos if 0 < (f.get("height") or 0) <= 720]
    pool = sorted(modest or videos, key=lambda f: (
        (1 if modest else -1) * (f.get("height") or 0),
        f.get("acodec") != "none", f.get("tbr") or 0), reverse=True)
    audio_expected = any(f.get("acodec") not in ("none", None) for f in formats)
    for video in pool:
        tracks = [video]
        if video.get("acodec") == "none":
            if audio:
                tracks.append(min(audio, key=lambda f: abs((f.get("abr") or f.get("tbr") or 96) - 96)))
            elif audio_expected:
                continue
        estimate = sum(f.get("filesize") or f.get("filesize_approx") or 0 for f in tracks)
        if estimate <= MAX_MEDIA:
            return tracks
    raise Unavailable("no_stream_within_limits")


def to_vtt(data, ext):
    text = data.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    if ext == "srt":
        text = re.sub(r"(?m)^([0-9:]+),(\d{3}) --> ([0-9:]+),(\d{3})",
                      r"\1.\2 --> \3.\4", text)
        text = "WEBVTT\n\n" + text
    if not text.startswith("WEBVTT") or not re.search(r"(?m)^\d[\d:.]+ --> \d[\d:.]+", text):
        raise ValueError("invalid timed text")
    return text


def douyin_jingxuan(dl, request_class, video_id):
    page = f"https://jingxuan.douyin.com/m/video/{video_id}"
    with dl.urlopen(request_class(page, headers={"User-Agent": DOUYIN_MOBILE_UA})) as response:
        document = response.read(MAX_METADATA + 1).decode("utf-8")
    match = DOUYIN_SSR_DATA.search(document)
    if not match:
        raise Unavailable("douyin_public_player_unavailable")
    try:
        payload, _ = json.JSONDecoder().raw_decode(document, match.end())
        result = payload["data"]["storeState"]["detail"]["videoData"]["result"]
        model = json.loads(result["video_model"])
        if result["gid"] != video_id or result["video_id"] != model["video_id"]:
            raise Unavailable("douyin_public_player_unavailable")
        duration, renditions = model["video_duration"], model["video_list"]
        if (model["status"] != 10 or model["media_type"] != "video" or not isinstance(renditions, list)
                or type(duration) not in {int, float} or not duration > 0):
            raise Unavailable("douyin_public_player_unavailable")
    except (KeyError, TypeError, ValueError):
        raise Unavailable("douyin_public_player_unavailable") from None

    formats = []
    for entry in renditions:
        try:
            src = entry["main_url"]
            url = urlsplit(src)
            meta = entry["video_meta"]
            width, height, size = meta["vwidth"], meta["vheight"], meta["size"]
            codec = meta["codec_type"]
            if (len(src) > 8192 or re.search(r"[\x00-\x20\\\x7f]", src)
                    or url.scheme != "https" or url.port not in (None, 443)
                    or url.username is not None or url.password is not None
                    or not (url.hostname or "").endswith(".douyinvod.com")
                    or meta["vtype"] != "mp4" or codec not in {"h264", "h265"}
                    or any(type(i) is not int or i <= 0 for i in (width, height, size))):
                continue
        except (AttributeError, KeyError, TypeError, ValueError):
            continue
        formats.append({"url": src, "protocol": "https", "ext": "mp4", "vcodec": codec,
                        "height": min(width, height), "filesize": size})
    if not formats:
        raise Unavailable("douyin_public_player_unavailable")
    return {"duration": duration, "formats": formats,
            "http_headers": {"User-Agent": DOUYIN_MOBILE_UA, "Referer": page}}


def bilibili_archive_aid(archive_ids, part):
    # yt-dlp carries the numeric aid from the same video metadata in its legacy
    # download archive ID. Skip comments if that field is absent or ambiguous.
    if not isinstance(archive_ids, list):
        return None
    aids = set()
    for value in archive_ids:
        if not isinstance(value, str):
            continue
        match = re.fullmatch(rf"bilibili ([1-9][0-9]{{0,18}})_part{part}", value)
        if match and (aid := int(match[1])) < 1 << 63:
            aids.add(aid)
    return aids.pop() if len(aids) == 1 else None


def fetch_video(url, site, folder):
    os.environ["YTDLP_NO_PLUGINS"] = "1"
    try:
        from yt_dlp import YoutubeDL
        from yt_dlp.networking import Request
        from yt_dlp.networking.exceptions import RequestError
    except ImportError:
        raise Unavailable("yt_dlp_missing") from None
    restrict_network()
    if urlsplit(url).hostname in SHORT_HOSTS:
        url = resolve_short(url, site)

    class Quiet:
        def debug(self, *args): pass
        def warning(self, *args): pass
        def error(self, *args): pass

    class PublicDL(YoutubeDL):
        metadata_left = MAX_METADATA
        reading_metadata = True

        def build_request_director(self, handlers, preferences=None):
            return super().build_request_director([h for h in handlers if h.RH_KEY == "Urllib"], preferences)

        def urlopen(self, req):
            response = super().urlopen(req)
            if self.reading_metadata:
                original_read = response.read

                def capped_read(size=-1):
                    if size == 0:
                        return b""
                    limit = self.metadata_left + 1
                    chunk = original_read(min(limit, size) if size and size > 0 else limit)
                    self.metadata_left -= len(chunk)
                    if self.metadata_left < 0:
                        response.close()
                        raise Unavailable("metadata_too_large")
                    return chunk

                response.read = capped_read
            return response

    opts = {"quiet": True, "no_warnings": True, "logger": Quiet(), "cachedir": False,
            "proxy": "", "socket_timeout": 12, "extractor_retries": 0, "noplaylist": True,
            "writesubtitles": True, "writeautomaticsub": True, "js_runtimes": {},
            "remote_components": set(), "http_headers": {"Accept-Encoding": "identity"}}
    with PublicDL(opts) as dl:
        info = None
        if site == "douyin":
            try:
                info = douyin_jingxuan(dl, Request, urlsplit(url).path.rsplit("/", 1)[-1])
            except (RequestError, Unavailable, UnicodeError) as exc:
                reason = public_error(exc)
                if reason in {"network_address_blocked", "metadata_too_large"}:
                    raise Unavailable(reason) from None
        # The selected extractor returns one video. Never dispatch a returned
        # URL, collection, external manifest, or user-specified extractor.
        if info is None:
            info = dl.extract_info(url, download=False, process=False, ie_key=EXTRACTORS[site])
        if not info or info.get("_type", "video") != "video":
            raise Unavailable("single_video_required")
        if info.get("is_live") or info.get("live_status") in {"is_live", "is_upcoming", "post_live"}:
            raise Unavailable("live_unavailable")
        if (info.get("duration") or 0) > MAX_SECONDS:
            raise Unavailable("duration_limit")
        source_identity = {}
        if site == "bilibili":
            parsed = urlsplit(url)
            requested_id = parsed.path.rsplit("/", 1)[-1]
            identity = re.fullmatch(r"(BV[0-9A-Za-z]{10})(?:_p([1-9][0-9]{0,3}))?", str(info.get("id", "")))
            part = int(parse_qs(parsed.query)["p"][0])
            if (identity is None or int(identity.group(2) or 1) != part
                    or requested_id.startswith("BV") and requested_id != identity.group(1)):
                raise Unavailable("bilibili_part_mismatch")
            source_identity = {"bvid": identity.group(1), "part": part,
                               "bilibili_aid": bilibili_archive_aid(info.get("_old_archive_ids"), part)}
        formats = info.get("formats") or []
        for f in formats:
            # Raw extractor results sometimes omit the protocol for direct URLs.
            if not f.get("protocol"):
                f["protocol"] = urlsplit(f.get("url") or "").scheme
            if not f.get("ext"):
                f["ext"] = Path(urlsplit(f.get("url") or "").path).suffix.lower().lstrip(".")
        tracks = choose_streams(formats)
        dl.reading_metadata = False
        remaining = MAX_MEDIA
        names = []
        for i, track in enumerate(tracks):
            fname = f"track-{i}.{track['ext']}"
            headers = {**(info.get("http_headers") or {}), **(track.get("http_headers") or {})}
            with (folder / fname).open("xb") as f:
                for track_url in track_urls(track):
                    with dl.urlopen(Request(track_url, headers=headers)) as response:
                        if (response.get_header("Content-Type") or "").lower().startswith(("text/", "application/json")):
                            raise Unavailable("non_media_response")
                        length = response.get_header("Content-Length")
                        if length and length.isdigit() and int(length) > remaining:
                            raise Unavailable("media_too_large")
                        before = remaining
                        while chunk := response.read(min(256 * 1024, remaining + 1)):
                            remaining -= len(chunk)
                            if remaining < 0:
                                raise Unavailable("media_too_large")
                            f.write(chunk)
                        if before == remaining or (length and length.isdigit() and before - remaining != int(length)):
                            raise Unavailable("incomplete_media")
            if (folder / fname).stat().st_size == 0:
                raise Unavailable("empty_media")
            names.append(fname)
        subtitle_source = save_caption(dl, Request, info, folder)
        return {"tracks": names, "subtitle_source": subtitle_source, **source_identity}


def save_caption(dl, request_class, info, folder):
    for field in ("subtitles", "automatic_captions"):
        captions = info.get(field) or {}
        def preference(lang):
            base = lang.lower().removeprefix("ai-")
            return (not base.startswith(("zh", "cmn")), not base.startswith("en"), lang)

        for lang in sorted(captions, key=preference)[:12]:
            if lang in {"danmaku", "live_chat"}:
                continue
            for sub in captions[lang]:
                ext = sub.get("ext")
                if ext not in {"vtt", "srt"}:
                    continue
                try:
                    if isinstance(sub.get("data"), str):
                        data = sub["data"].encode("utf-8")
                    else:
                        if urlsplit(sub.get("url") or "").scheme not in {"https", "http"}:
                            continue
                        headers = {**(info.get("http_headers") or {}), **(sub.get("http_headers") or {})}
                        with dl.urlopen(request_class(sub["url"], headers=headers)) as response:
                            data = response.read(MAX_CAPTION + 1)
                    if len(data) > MAX_CAPTION:
                        continue
                    text = to_vtt(data, ext)
                except Exception:
                    continue
                (folder / "captions.vtt").write_text(text, encoding="utf-8")
                auto = field == "automatic_captions" or lang.startswith("ai-")
                return "platform_auto" if auto else "platform"
    return None


def public_error(exc, site=None):
    # yt-dlp may wrap a network rejection. Never echo a signed URL, metadata,
    # a filename from the remote service, or account/authentication messages.
    seen = set()
    pending = [exc]
    while pending:
        exc = pending.pop()
        if exc is None or id(exc) in seen:
            continue
        seen.add(id(exc))
        if isinstance(exc, Unavailable):
            return str(exc)
        if "network_address_blocked" in str(exc):
            return "network_address_blocked"
        if site == "douyin" and "Fresh cookies (not necessarily logged in) are needed" in str(exc):
            return "douyin_access_required"
        pending.extend([exc.__cause__, exc.__context__, getattr(exc, "cause", None)])
        pending.extend(getattr(exc, "unexpected_errors", None) or [])
    return "platform_fetch_failed"


def worker(url, site, folder, sender):
    try:
        sender.send(fetch_video(url, site, folder))
    except Exception as exc:
        sender.send({"error": public_error(exc, site)})
    finally:
        sender.close()


def obtain_tracks(url, site, folder):
    context = multiprocessing.get_context("spawn")
    receiver, sender = context.Pipe(duplex=False)
    proc = context.Process(target=worker, args=(url, site, folder, sender))
    try:
        proc.start()
        sender.close()
        proc.join(FETCH_TIMEOUT)
        if proc.is_alive():
            raise Unavailable("timeout")
        if not receiver.poll() or proc.exitcode != 0:
            raise Unavailable("worker_failed")
        try:
            result = receiver.recv()
        except EOFError:
            raise Unavailable("worker_failed") from None
        if result.get("error"):
            raise Unavailable(result["error"])
        return result
    finally:
        if proc.pid and proc.is_alive():
            proc.kill()
            proc.join()
        receiver.close()
        sender.close()
        proc.close()


def finish_media(folder, tracks):
    if len(tracks) == 1:
        path = folder / ("media" + Path(tracks[0]).suffix)
        (folder / tracks[0]).rename(path)
        return path
    ffmpeg = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if not ffmpeg:
        raise Unavailable("ffmpeg_required_for_split_streams")
    args = [ffmpeg, "-nostdin", "-v", "error", "-n"]
    for name in tracks:
        args += ["-protocol_whitelist", "file", "-format_whitelist",
                 "mov,matroska,webm,flv,mp3,ogg,aac", "-i", str(folder / name)]
    path = folder / "media.mkv"
    args += ["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", str(path)]
    try:
        subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True, timeout=MERGE_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        raise Unavailable("merge_failed") from None
    if not 0 < path.stat().st_size <= MAX_MEDIA:
        raise Unavailable("media_too_large")
    for name in tracks:
        (folder / name).unlink()
    return path


def acquire(raw, output):
    if re.fullmatch(r"BV[0-9A-Za-z]{10}", raw):
        raw = "https://www.bilibili.com/video/" + raw
    site, url = canonical(raw)
    output = Path(output).absolute()
    # Create exclusively. Never overwrite or clean up a caller-owned directory.
    try:
        output.mkdir(mode=0o700)
    except FileExistsError:
        raise Unavailable("output_exists") from None
    try:
        result = obtain_tracks(url, site, output)
        media = finish_media(output, result.pop("tracks"))
        source = result["subtitle_source"]
        return {"status": "ok", "platform": site, "media_path": str(media),
                "subtitle_path": str(output / "captions.vtt") if source else None,
                **result}
    except BaseException:
        shutil.rmtree(output)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--output", required=True, help="new directory under a trusted existing parent")
    args = parser.parse_args()
    try:
        result = acquire(args.url, args.output)
        result.pop("bilibili_aid", None)
    except Unavailable as exc:
        result = {"status": "unavailable", "reason": str(exc)}
    except OSError:
        result = {"status": "unavailable", "reason": "local_io_error"}
    print(json.dumps(result, ensure_ascii=True))
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())

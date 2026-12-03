"""Collect Douyin evidence in the operator's dedicated browser."""

from contextlib import suppress
from io import BytesIO
import ipaddress
import json
from pathlib import Path
import re
import socket
import time
import warnings
from http.client import HTTPSConnection
from urllib.parse import parse_qs, urlsplit


CDP_ENDPOINT = "http://127.0.0.1:19229"
PAGE_PATH = re.compile(r"/(video|note)/([0-9]{8,24})/?")
COMMENT_PATH = "/aweme/v1/web/comment/list/"
JOB_SECONDS = 32
MAX_COMMENTS = 20
MAX_COMMENT_BODY = 2 * 1024 * 1024
MAX_SSR_BODY = 2 * 1024 * 1024
MAX_ITEMS = 12
MAX_SOURCE_IMAGE_BYTES = 4 * 1024 * 1024
MAX_IMAGE_BYTES = 2 * 1024 * 1024
MAX_GALLERY_BYTES = 12 * 1024 * 1024
MAX_IMAGE_PIXELS = 20_000_000
MAX_IMAGE_EDGE = 1920
PICTURE_HOST = ".douyinpic.com"
LOGIN_TEXT = re.compile(r"登录后(?:才可?|即可|才能)?(?:查看|浏览|看)(?:全部)?评论|登录后解锁评论|请先登录后查看评论")
RESTRICTED_TEXT = re.compile(r"评论已关闭|作者已关闭评论|暂不支持查看评论|评论区暂不开放")
SSR_PREFIX = "self.__pace_f.push([1,"
RENDERED_COMMENTS = r"""({path, limit}) => {
    if (location.origin !== 'https://www.douyin.com' ||
        location.pathname.replace(/\/$/, '') !== path || location.search) return null;
    const visible = element => element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility === 'visible';
    const listSelector = '[data-e2e="comment-list"]';
    const rowSelector = '[data-e2e="comment-item"]';
    const visibleLists = Array.from(document.querySelectorAll(listSelector)).filter(visible);
    if (visibleLists.length !== 1) return null;
    const [list] = visibleLists;
    const rows = [];
    for (const item of list.querySelectorAll(rowSelector)) {
        if (!visible(item) || item.closest(listSelector) !== list ||
            item.parentElement.closest(rowSelector)) continue;
        const header = item.querySelector('.comment-item-info-wrap');
        const stats = item.querySelector('.comment-item-stats-container');
        const body = header?.nextElementSibling;
        if (!body || !stats || !visible(body) ||
            header.closest(rowSelector) !== item || stats.closest(rowSelector) !== item ||
            !(body.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING) ||
            body.contains(stats)) continue;
        const text = body.innerText.trim();
        if (!text) continue;
        const count = stats.querySelector(':scope > :first-child > p > span')?.innerText.trim();
        rows.push({text: text.slice(0, 500), likes: /^\d{1,10}$/.test(count) ? Number(count) : null});
        if (rows.length >= limit) break;
    }
    const empty = !list.querySelector(rowSelector) && /^(暂无评论|还没有评论|暂时没有评论)$/.test(list.innerText.trim());
    return {rows, empty};
}"""


def page_identity(url):
    parsed = urlsplit(url)
    path = PAGE_PATH.fullmatch(parsed.path)
    if (parsed.scheme != "https" or parsed.netloc != "www.douyin.com" or
            parsed.query or parsed.fragment or not path):
        raise ValueError("douyin_invalid_url")
    return path.groups()


def comment_rows(rows, limit, likes_field):
    evidence = []
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("text"), str):
            continue
        visible = re.sub(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]", " ", row["text"])
        visible = " ".join(visible.encode("utf-8", "replace").decode().split())[:500]
        if not visible or visible in seen:
            continue
        seen.add(visible)
        comment = {"text": visible}
        likes = row.get(likes_field)
        if type(likes) is int and 0 <= likes <= 1_000_000_000:
            comment["likes"] = likes
        evidence.append(comment)
        if len(evidence) == limit:
            break
    return evidence


def comments_payload(payload, aweme_id, limit):
    if not isinstance(payload, dict) or payload.get("status_code") != 0:
        return None
    rows = payload.get("comments")
    if payload.get("total") == 0 and (rows is None or rows == []):
        return "empty", []
    if not isinstance(rows, list) or not rows:
        return None
    matching = (row for row in rows if isinstance(row, dict) and row.get("aweme_id") == aweme_id)
    evidence = comment_rows(matching, limit, "digg_count")
    return ("ok", evidence) if evidence else None


def comment_response(response, aweme_id, limit):
    url = urlsplit(response.url)
    if (response.request.method != "GET" or url.scheme != "https" or url.netloc != "www.douyin.com" or
            url.path != COMMENT_PATH):
        return None
    query = parse_qs(url.query, keep_blank_values=True, max_num_fields=100)
    if query.get("aweme_id") != [aweme_id] or query.get("cursor", ["0"]) != ["0"]:
        return None
    if response.status != 200 or "application/json" not in response.headers.get("content-type", "").lower():
        return None
    length = response.headers.get("content-length", "")
    if length.isdecimal() and int(length) > MAX_COMMENT_BODY:
        return None
    raw = response.body()
    if len(raw) > MAX_COMMENT_BODY:
        return None
    return comments_payload(json.loads(raw), aweme_id, limit)


def rendered_comments(page, url, limit):
    if page.url.rstrip("/") != url.rstrip("/"):
        return None
    result = page.evaluate(RENDERED_COMMENTS, {"path": urlsplit(url).path.rstrip("/"), "limit": limit})
    if page.url.rstrip("/") != url.rstrip("/") or not isinstance(result, dict):
        return None
    rows = result.get("rows")
    evidence = comment_rows(rows, limit, "likes") if isinstance(rows, list) else []
    if evidence:
        return "ok", evidence
    return ("empty", []) if result.get("empty") is True else None


def picture_address(candidate):
    addresses = candidate if isinstance(candidate, list) else [candidate]
    for address in addresses[:12]:
        if isinstance(address, dict):
            address = address.get("src") or address.get("url")
        if not isinstance(address, str) or len(address) > 4096 or re.search(r"[\x00-\x20\\\x7f]", address):
            continue
        with suppress(ValueError):
            url = urlsplit(address)
            if (url.scheme == "https" and url.port in (None, 443) and url.username is None and
                    url.password is None and (url.hostname or "").endswith(PICTURE_HOST)):
                return address
    return None


def carousel_images(scripts, aweme_id):
    decoder = json.JSONDecoder()
    for script in scripts:
        prefix = script.find(SSR_PREFIX)
        if prefix < 0 or len(script) > MAX_SSR_BODY or aweme_id not in script:
            continue
        try:
            payload_start = prefix + len(SSR_PREFIX)
            segment, _ = decoder.raw_decode(script, payload_start)
            record = json.loads(segment.split(":", 1)[-1])
        except (AttributeError, ValueError, RecursionError):
            continue
        queue = [record]
        while queue:
            node = queue.pop()
            if isinstance(node, dict):
                if node.get("awemeId") == aweme_id and isinstance(node.get("images"), list):
                    return [(index, address) for index, image in enumerate(node["images"][:MAX_ITEMS], 1)
                            if isinstance(image, dict) and (address := picture_address(image.get("urlList")))]
                queue.extend(node.values())
            elif isinstance(node, list):
                queue.extend(node)
    return []


def public_socket(address, timeout, source_address=None):
    host, port = address
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    for _, _, _, _, sockaddr in addresses:
        ip = ipaddress.ip_address(sockaddr[0])
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise OSError("picture address unavailable")
    failure = OSError("picture address unavailable")
    for family, socktype, protocol, _, sockaddr in addresses:
        stream = socket.socket(family, socktype, protocol)
        try:
            stream.settimeout(timeout)
            if source_address:
                stream.bind(source_address)
            stream.connect(sockaddr)
            return stream
        except OSError as exc:
            stream.close()
            failure = exc
    raise failure


def download_picture(address, referer, limit, timeout):
    image_url = urlsplit(address)
    connection = HTTPSConnection(image_url.hostname, 443, timeout=timeout)
    connection._create_connection = public_socket
    try:
        connection.request("GET", image_url.path + ("?" + image_url.query if image_url.query else ""),
                           headers={"Accept": "image/jpeg,image/png,image/webp", "Referer": referer})
        response = connection.getresponse()
        if response.status != 200:
            return None
        length = response.headers.get("Content-Length", "")
        if length.isdecimal() and int(length) > limit:
            return None
        raw = response.read(limit + 1)
        if len(raw) > limit or (length.isdecimal() and len(raw) != int(length)):
            return None
        return raw
    finally:
        connection.close()


def jpeg_picture(raw, limit):
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return None

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            image = Image.open(BytesIO(raw), formats=("JPEG", "PNG", "WEBP"))
        with image:
            if image.width * image.height > MAX_IMAGE_PIXELS:
                return None
            image.thumbnail((MAX_IMAGE_EDGE, MAX_IMAGE_EDGE))
            with ImageOps.exif_transpose(image).convert("RGB") as rgb:
                rgb.info.clear()
                output = BytesIO()
                rgb.save(output, format="JPEG", quality=86)
                if output.tell() <= limit:
                    return output.getvalue()
    except (Image.DecompressionBombError, Image.DecompressionBombWarning, OSError, ValueError):
        return None
    return None


def store_gallery(images, url, outdir, deadline):
    evidence = []
    remaining = MAX_GALLERY_BYTES
    for index, address in images:
        timeout = min(4.0, deadline - time.monotonic())
        if timeout <= 0 or remaining <= 0:
            break
        try:
            raw = download_picture(address, url, MAX_SOURCE_IMAGE_BYTES, timeout)
            if not raw:
                continue
            jpeg = jpeg_picture(raw, min(MAX_IMAGE_BYTES, remaining))
            if not jpeg:
                continue
            name = f"item-{index:02}.jpg"
            with (Path(outdir) / name).open("xb") as output:
                output.write(jpeg)
            evidence.append({"kind": "image", "index": index, "path": name})
            remaining -= len(jpeg)
        except (OSError, ValueError):
            continue
    return evidence


def collect(url, outdir, cdp_endpoint=CDP_ENDPOINT, max_comments=MAX_COMMENTS):
    kind, aweme_id = page_identity(url)
    if cdp_endpoint != CDP_ENDPOINT or type(max_comments) is not int or not 1 <= max_comments <= MAX_COMMENTS:
        raise ValueError("douyin_invalid_request")
    evidence = {"status": "unavailable", "media_kind": "carousel" if kind == "note" else "video",
                "comments_status": "unavailable", "comments": [], "items": []}
    try:
        from playwright.sync_api import Error, sync_playwright
    except ImportError:
        return {**evidence, "reason": "douyin_browser_dependency_missing"}

    stop_at = time.monotonic() + JOB_SECONDS
    images = []
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.connect_over_cdp(cdp_endpoint, timeout=4500)
            if len(browser.contexts) != 1:
                return {**evidence, "reason": "douyin_browser_unavailable"}
            page = browser.contexts[0].new_page()
            page.set_default_timeout(4000)
            responses = []
            page.on("response", lambda response: responses.append(response)
                    if len(responses) < 8 and COMMENT_PATH in response.url else None)
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=16000)
                comment_started = time.monotonic()
                comment_deadline = min(stop_at - 7, comment_started + 7)
                tried_comment_pane = False
                while time.monotonic() < comment_deadline:
                    while responses:
                        with suppress(Error, ValueError, RecursionError):
                            result = comment_response(responses.pop(0), aweme_id, max_comments)
                            if result:
                                evidence["comments_status"], evidence["comments"] = result
                                break
                    if evidence["comments_status"] in {"ok", "empty"}:
                        break
                    with suppress(Error):
                        result = rendered_comments(page, url, max_comments)
                        if result:
                            evidence["comments_status"], evidence["comments"] = result
                            break
                    if not tried_comment_pane and time.monotonic() >= comment_started + 2:
                        tried_comment_pane = True
                        with suppress(Error):
                            button = page.locator('[data-e2e="feed-comment-icon"]').first
                            if page.url.rstrip("/") == url.rstrip("/") and button.is_visible():
                                button.click(timeout=1200)
                    page.wait_for_timeout(300)
                if page.url.rstrip("/") != url.rstrip("/"):
                    return {**evidence, "comments_status": "unavailable", "comments": [],
                            "reason": "douyin_page_unavailable"}
                if evidence["comments_status"] == "unavailable":
                    text = page.locator("body").inner_text()[:16000]
                    if LOGIN_TEXT.search(text):
                        evidence["comments_status"] = "login_required"
                    elif RESTRICTED_TEXT.search(text):
                        evidence["comments_status"] = "restricted"
                if kind == "note":
                    scripts = page.locator("script").evaluate_all("""(els, awemeId) => {
                        const scripts = [];
                        let remaining = 2 * 1024 * 1024;
                        for (const el of els) {
                            const code = el.textContent || '';
                            if (code.length > remaining || !code.includes('self.__pace_f.push([1,') ||
                                !code.includes(awemeId)) continue;
                            scripts.push(code);
                            remaining -= code.length;
                        }
                        return scripts;
                    }""", aweme_id)
                    images = carousel_images(scripts, aweme_id)
            finally:
                with suppress(Error):
                    page.close()
    except Error:
        if evidence["comments_status"] == "unavailable":
            return {**evidence, "reason": "douyin_browser_unavailable"}
    if images:
        evidence["items"] = store_gallery(images, url, outdir, stop_at)
    if evidence["comments_status"] in {"ok", "empty"}:
        evidence["status"] = "ok" if kind == "video" or evidence["items"] else "partial"
    elif evidence["items"]:
        evidence["status"] = "partial"
    return evidence

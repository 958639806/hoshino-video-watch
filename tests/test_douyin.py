import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import acquire_video as acquire


VIDEO_ID = "1234567890123456789"
PAGE = f"https://jingxuan.douyin.com/m/video/{VIDEO_ID}"
CDN_URL = "https://v3-qingtao.douyinvod.com/play.mp4"


def public_player_response(gid=VIDEO_ID, model_id="model-1", rendition_url=CDN_URL):
    rendition = {
        "main_url": rendition_url,
        "video_meta": {"vtype": "mp4", "codec_type": "h264", "vwidth": 720, "vheight": 1280, "size": 1024},
    }
    model = {"video_id": model_id, "status": 10, "media_type": "video", "video_duration": 12, "video_list": [rendition]}
    result = {"gid": gid, "video_id": "model-1", "video_model": json.dumps(model)}
    detail = {"videoData": {"result": result}}
    payload = {"data": {"storeState": {"detail": detail}}}
    document = f"<html><script>window._SSR_DATA = {json.dumps(payload)};</script></html>"
    return io.BytesIO(document.encode())


class DouyinAcquisition(unittest.TestCase):
    def test_public_player_matches_requested_video_and_uses_direct_mp4(self):
        reader = Mock()
        reader.urlopen.return_value = public_player_response()

        info = acquire.douyin_jingxuan(reader, Request, VIDEO_ID)

        self.assertEqual(reader.urlopen.call_args.args[0].full_url, PAGE)
        self.assertEqual(info["duration"], 12)
        self.assertEqual(info["http_headers"]["Referer"], PAGE)
        self.assertEqual(acquire.choose_streams(info["formats"]), [{
            "url": CDN_URL, "protocol": "https", "ext": "mp4", "vcodec": "h264", "height": 720, "filesize": 1024,
        }])

    def test_douyin_public_player_rejects_unrelated_or_untrusted_data(self):
        for overrides in (
            {"gid": "9876543210987654321"},
            {"model_id": "unrelated-model"},
            {"rendition_url": "https://v3-qingtao.douyinvod.com.example.org/play.mp4"},
            {"rendition_url": "https://example.org@v3-qingtao.douyinvod.com/play.mp4"},
            {"rendition_url": "http://v3-qingtao.douyinvod.com/play.mp4"},
        ):
            with self.subTest(overrides=overrides):
                reader = Mock()
                reader.urlopen.return_value = public_player_response(**overrides)
                with self.assertRaisesRegex(acquire.Unavailable, "^douyin_public_player_unavailable$"):
                    acquire.douyin_jingxuan(reader, Request, VIDEO_ID)

    def test_douyin_short_note_and_direct_note_return_same_reason(self):
        note = f"https://www.iesdouyin.com/share/note/{VIDEO_ID}/"
        for url in (note, f"https://www.douyin.com/note/{VIDEO_ID}"):
            with self.subTest(url=url):
                with self.assertRaisesRegex(acquire.Unavailable, "^douyin_note_unavailable$"):
                    acquire.canonical(url)

        site, short_url = acquire.canonical("https://v.douyin.com/test123/")
        opener = Mock()
        opener.open.side_effect = HTTPError(short_url, 302, "", {"Location": note}, io.BytesIO())
        with patch.object(acquire.urllib.request, "build_opener", return_value=opener):
            with self.assertRaisesRegex(acquire.Unavailable, "^douyin_note_unavailable$"):
                acquire.resolve_short(short_url, site)

    def test_douyin_access_requirement_does_not_expose_upstream_exception(self):
        cause = ValueError("Fresh cookies (not necessarily logged in) are needed")
        outer = RuntimeError("signed URL omitted from public result")
        outer.cause = cause
        outer.unexpected_errors = None
        self.assertEqual(acquire.public_error(outer, "douyin"), "douyin_access_required")
        self.assertEqual(acquire.public_error(outer, "tiktok"), "platform_fetch_failed")


if __name__ == "__main__":
    unittest.main()

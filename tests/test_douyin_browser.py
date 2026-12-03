import importlib.util
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, PropertyMock, patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import douyin_browser as browser


NOTE_ID = "1234567890123456789"
NOTE = f"https://www.douyin.com/note/{NOTE_ID}"
COMMENT_API = f"https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id={NOTE_ID}&cursor=0"
IMAGE = "https://p3-pc-sign.douyinpic.com/photo"


class DouyinBrowserEvidence(unittest.TestCase):
    def test_accepts_only_canonical_douyin_post_and_loopback_cdp(self):
        self.assertEqual(browser.page_identity(NOTE), ("note", NOTE_ID))
        for url in [
            NOTE + "?x=5",
            NOTE.replace("https", "http"),
            NOTE.replace("douyin.com", "douyin.com.example.org"),
            NOTE.replace("www.", "example.org@www."),
            NOTE.replace("/note/", "/unknown/"),
        ]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                browser.page_identity(url)
        with self.assertRaises(ValueError):
            browser.collect(NOTE, None, "http://example.org:19229")

    def test_comment_payload_discards_author_metadata_and_unrelated_posts(self):
        comment = {"aweme_id": NOTE_ID, "text": "行\u202e\n不行", "digg_count": 12,
                   "user": {"nickname": "external", "sec_uid": "external"}, "ip_label": "external"}
        payload = {"status_code": 0, "total": 3, "comments": [
            {**comment, "aweme_id": "9876543210123456789"},
            comment,
            comment,
            {**comment, "text": "下一条", "digg_count": True},
        ]}
        self.assertEqual(browser.comments_payload(payload, NOTE_ID, 2), ("ok", [
            {"text": "行 不行", "likes": 12},
            {"text": "下一条"},
        ]))
        self.assertIsNone(browser.comments_payload({"status_code": 0, "total": 50, "comments": []}, NOTE_ID, 2))
        self.assertEqual(browser.comments_payload({"status_code": 0, "total": 0}, NOTE_ID, 2), ("empty", []))

    def test_only_matching_official_comment_first_page_is_read(self):
        response = Mock(url=COMMENT_API, status=200, headers={"content-type": "application/json"})
        response.request.method = "GET"
        response.body.return_value = b'{"status_code":0,"total":0,"comments":[]}'
        self.assertEqual(browser.comment_response(response, NOTE_ID, 2), ("empty", []))
        response.body.reset_mock()
        for url in (COMMENT_API + "&aweme_id=", COMMENT_API.replace("cursor=0", "cursor=12"),
                    COMMENT_API.replace("www.douyin.com", "www.douyin.com.example.org"),
                    COMMENT_API.replace(NOTE_ID, "9876543210123456789")):
            response.url = url
            self.assertIsNone(browser.comment_response(response, NOTE_ID, 2))
        response.url = COMMENT_API
        response.headers["content-length"] = str(browser.MAX_COMMENT_BODY + 1)
        self.assertIsNone(browser.comment_response(response, NOTE_ID, 2))
        response.body.assert_not_called()

    def test_rendered_comments_are_discarded_on_opposite_post_or_navigation(self):
        other = NOTE.replace(NOTE_ID, "9876543210123456789")
        page = Mock(url=other)
        self.assertIsNone(browser.rendered_comments(page, NOTE, 2))
        page.evaluate.assert_not_called()

        page.evaluate.return_value = {"rows": [{"text": "示例正文", "likes": 4}], "empty": False}
        with patch.object(type(page), "url", new_callable=PropertyMock, create=True) as current:
            current.side_effect = [NOTE, other]
            self.assertIsNone(browser.rendered_comments(page, NOTE, 2))
        page.url = NOTE
        self.assertEqual(browser.rendered_comments(page, NOTE, 2), ("ok", [{"text": "示例正文", "likes": 4}]))

    def test_comment_window_is_bounded_and_closes_only_the_ephemeral_tab(self):
        clock = [0.0]
        page = Mock(url=NOTE)
        page.wait_for_timeout.side_effect = lambda milliseconds: clock.__setitem__(0, clock[0] + milliseconds / 1000)
        page.locator.return_value.inner_text.return_value = ""
        page.locator.return_value.evaluate_all.return_value = []
        context = Mock()
        context.new_page.return_value = page
        original = Mock(url=NOTE)
        context.pages = [original]
        controller = MagicMock()
        controller.__enter__.return_value.chromium.connect_over_cdp.return_value.contexts = [context]
        playwright = SimpleNamespace(sync_playwright=lambda: controller, Error=RuntimeError)
        with (
            patch.dict(sys.modules, {"playwright.sync_api": playwright}),
            patch.object(browser.time, "monotonic", side_effect=lambda: clock[0]),
            patch.object(browser, "rendered_comments", return_value=None),
        ):
            self.assertEqual(browser.collect(NOTE, None)["comments_status"], "unavailable")
        self.assertLess(clock[0], 8)
        self.assertGreaterEqual(clock[0], 7)
        page.close.assert_called_once_with()
        original.close.assert_not_called()

    def test_note_carousel_requires_matching_post_keeps_numbered_real_images(self):
        post = {"awemeId": NOTE_ID, "images": [
            {"urlList": ["https://first.example.org/photo"]},
            {"urlList": [IMAGE], "video": {"playAddr": ["https://signed.example.org/play"]}},
            {"urlList": [{"url": IMAGE + "-third"}]},
        ]}
        wire = "7:" + json.dumps([None, {"post": post}])
        blob = f"self.__pace_f.push([1,{json.dumps(wire)}])"
        self.assertEqual(browser.carousel_images([blob], NOTE_ID), [(2, IMAGE), (3, IMAGE + "-third")])
        self.assertEqual(browser.carousel_images([blob], "9876543210123456789"), [])
        self.assertIsNone(browser.picture_address("https://p3-pc-sign.douyinpic.com.example.org/photo"))

    def test_gallery_numbers_jpegs_by_original_index_and_budgets_converted_bytes(self):
        with (
            tempfile.TemporaryDirectory() as output,
            patch.object(browser, "MAX_GALLERY_BYTES", 11),
            patch.object(browser, "download_picture", side_effect=[None, b"png", b"webp"]) as download,
            patch.object(browser, "jpeg_picture", side_effect=[b"jpeg-2", b"jpg-3"]) as convert,
        ):
            items = browser.store_gallery([(1, IMAGE), (2, IMAGE), (3, IMAGE)], NOTE, output, browser.time.monotonic() + 10)
            self.assertEqual(items, [
                {"kind": "image", "index": 2, "path": "item-02.jpg"},
                {"kind": "image", "index": 3, "path": "item-03.jpg"},
            ])
            self.assertEqual((Path(output) / "item-02.jpg").read_bytes(), b"jpeg-2")
            self.assertEqual(download.call_count, 3)
            self.assertEqual([call.args for call in convert.call_args_list], [(b"png", 11), (b"webp", 5)])

    @unittest.skipUnless(importlib.util.find_spec("PIL"), "browser worker Pillow not installed")
    def test_jpeg_conversion_decodes_images_and_applies_output_limits(self):
        from PIL import Image

        for source_format in ("PNG", "WEBP", "JPEG"):
            with self.subTest(source_format=source_format), Image.new("RGB", (2100, 120), "red") as picture:
                source = BytesIO()
                picture.save(source, format=source_format)
                jpeg = browser.jpeg_picture(source.getvalue(), 524_288)
                self.assertTrue(jpeg.startswith(b"\xff\xd8") and jpeg.endswith(b"\xff\xd9"))
                with Image.open(BytesIO(jpeg)) as converted:
                    self.assertEqual(converted.format, "JPEG")
                    self.assertEqual(converted.width, 1920)
                self.assertIsNone(browser.jpeg_picture(source.getvalue(), len(jpeg) - 1))
        self.assertIsNone(browser.jpeg_picture(b"not an image", 524_288))


if __name__ == "__main__":
    unittest.main()

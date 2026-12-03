import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import acquire_video
import bilibili_comments as comments
import ssh_frames_worker


AID = 386297310


def page(rows, count=0):
    return {"code": 0, "data": {"page": {"acount": count}, "replies": rows}}


class BilibiliComments(unittest.TestCase):
    def test_numeric_aid_comes_from_verified_extractor_part(self):
        find = acquire_video.bilibili_archive_aid
        self.assertEqual(find([f"bilibili {AID}_part2"], 2), AID)
        self.assertIsNone(find([f"bilibili {AID}_part1"], 2))
        self.assertIsNone(find([f"bilibili {AID}_part2", "bilibili 42_part2"], 2))
        self.assertIsNone(find(["bilibili 9223372036854775808_part1"], 1))
        self.assertIsNone(find(None, 1))

    def test_keeps_text_and_likes_from_matching_top_level_comments(self):
        first = {"oid": AID, "content": {"message": " first\tline\u202e "}, "like": 3,
                 "member": {"uname": "account", "mid": "pid"}, "rpid": 1,
                 "replies": [{"content": {"message": "nested"}}]}
        wrong_video = {**first, "oid": 42}
        duplicate = {**first, "content": {"message": "first line"}}
        long = {**first, "content": {"message": "x" * 800}, "like": True}
        sample = comments.parse_comments(page([wrong_video, first, duplicate, long]), AID)
        self.assertEqual(sample, {"comments_status": "ok", "comments": [
            {"text": "first line", "likes": 3}, {"text": "x" * 500}
        ]})

    def test_caps_first_page_sample(self):
        rows = [{"oid": AID, "content": {"message": str(i)}} for i in range(100)]
        self.assertEqual(len(comments.parse_comments(page(rows), AID)["comments"]), comments.COMMENT_LIMIT)

    def test_distinguishes_empty_restricted_unavailable_and_login_required(self):
        for payload, expected in [
            (page(None), "empty"),
            (page([]), "empty"),
            (page(None, count=4), "unavailable"),
            (page("unexpected"), "unavailable"),
            (page([], count=False), "unavailable"),
            ({"code": 0, "data": {"page": {"acount": 0}}}, "unavailable"),
            ({"code": -101}, "login_required"),
            ({"code": -412}, "restricted"),
            ({"code": -404}, "unavailable"),
            ({"code": False}, "unavailable"),
        ]:
            with self.subTest(payload=payload):
                self.assertEqual(comments.parse_comments(payload, AID),
                                 {"comments_status": expected, "comments": []})

    def test_requests_anonymous_bounded_first_page(self):
        with patch.object(acquire_video, "public_opener") as opener:
            open_request = opener.return_value.open
            open_request.return_value = io.BytesIO(json.dumps(page([])).encode("utf-8"))
            self.assertEqual(comments.fetch_comments(AID)["comments_status"], "empty")
            request, = open_request.call_args.args
            endpoint = urlsplit(request.full_url)
            self.assertEqual((endpoint.scheme, endpoint.hostname, endpoint.path),
                             ("https", "api.bilibili.com", "/x/v2/reply"))
            self.assertEqual(parse_qs(endpoint.query), {
                "type": ["1"], "oid": [str(AID)], "pn": ["1"], "ps": [str(comments.COMMENT_LIMIT)], "sort": ["1"]
            })
            self.assertIsNone(request.get_header("Cookie"))
            self.assertEqual(open_request.call_args.kwargs["timeout"], comments.COMMENT_TIMEOUT)

            open_request.return_value = io.BytesIO(b" " * comments.RESPONSE_LIMIT + b"{}")
            self.assertEqual(comments.fetch_comments(AID)["comments_status"], "unavailable")
            open_request.return_value = io.BytesIO(b"invalid JSON")
            self.assertEqual(comments.fetch_comments(AID)["comments_status"], "unavailable")
            open_request.side_effect = HTTPError(request.full_url, 412, "", {}, io.BytesIO())
            self.assertEqual(comments.fetch_comments(AID)["comments_status"], "restricted")

    def test_frame_worker_keeps_media_when_comments_are_unavailable(self):
        with tempfile.TemporaryDirectory() as temporary, \
             patch.object(acquire_video, "acquire") as acquire, \
             patch.object(ssh_frames_worker.inspect_video, "inspect") as inspect, \
             patch.object(ssh_frames_worker, "start_comments") as start:
            job = Path(temporary)
            media = job / "test.mp4"
            media.write_bytes(b"media")
            acquire.return_value = {"platform": "bilibili", "bvid": "BV1od4y1S7Mf", "part": 2,
                                    "bilibili_aid": AID, "media_path": str(media),
                                    "subtitle_path": None, "subtitle_source": None}
            original = {"range_s": [0, 1], "audio_streams": [], "frames": [{"path": "frames/001.jpg"}]}

            def write_evidence(args):
                args.output.mkdir()
                (args.output / "evidence.json").write_text(json.dumps(original), encoding="utf-8")

            inspect.side_effect = write_evidence
            unavailable = {"comments_status": "unavailable", "comments": []}
            start.return_value.return_value = unavailable
            ssh_frames_worker.run(job, {"url": "unused", "start": 0, "end": 1, "frames": 2, "speech": False})
            evidence = json.loads((job / "evidence" / "evidence.json").read_text(encoding="utf-8"))
            start.assert_called_once_with(AID)
            self.assertEqual(evidence["frames"], original["frames"])
            self.assertEqual(evidence["bilibili_comments"], unavailable)


if __name__ == "__main__":
    unittest.main()

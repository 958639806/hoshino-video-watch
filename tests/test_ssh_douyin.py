from io import BytesIO
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from acquire_video import Unavailable
from ssh_douyin import COMMAND, checked_manifest, collect, request_url
from ssh_douyin_worker import resolve_url


class BrowserTransferTest(unittest.TestCase):
    def test_normalizes_douyin_share_url(self):
        self.assertEqual(request_url("https://www.iesdouyin.com/share/note/123456789/?tracking=a"),
                         "https://www.douyin.com/note/123456789")
        self.assertEqual(request_url("https://v.douyin.com/Demo123/?tracking=a"), "https://v.douyin.com/Demo123")
        for url in ("https://other.example/note/123456789", "https://foo@www.douyin.com/note/123456789",
                    "https://www.douyin.com/share/note/123456789", "http://v.douyin.com/Demo123"):
            with self.subTest(url=url), self.assertRaises(Unavailable):
                request_url(url)

    def test_evidence_contains_only_scoped_images_and_comment_fields(self):
        fixture = {"status": "partial", "media_kind": "carousel", "comments_status": "ok",
                   "comments": [{"text": "一条评论", "likes": 3, "account_id": "masked"}],
                   "items": [{"kind": "image", "index": 3, "path": "item-03.jpg"}],
                   "source": "discard this field"}
        result = checked_manifest(fixture)
        self.assertEqual(result["comments"], [{"text": "一条评论", "likes": 3}])
        self.assertEqual(result["items"], fixture["items"])
        self.assertNotIn("source", result)
        with self.assertRaises(Unavailable):
            checked_manifest({**fixture, "items": [{"kind": "image", "index": 3, "path": "../item-03.jpg"}]})

    def test_ssh_transfer_bounds_evidence_and_rejects_trailing_bytes(self):
        image = b"\xff\xd8fixture\xff\xd9"
        fixture = {"status": "ok", "media_kind": "carousel", "comments_status": "ok",
                   "comments": [{"text": "sample"}], "items": [{"kind": "image", "index": 3, "path": "item-03.jpg"}]}

        def block(payload):
            return len(payload).to_bytes(4, "big") + payload

        class Stream(BytesIO):
            channel = Mock()

            def __exit__(self, *_):
                pass

        payload = block(json.dumps(fixture).encode()) + block(image)
        url = "https://www.douyin.com/note/123456789"
        for tail in (b"", b"trailing"):
            with self.subTest(tail=tail), TemporaryDirectory() as directory:
                stage = Path(directory)
                request, response = Stream(), Stream(payload + tail)
                response.channel.recv_exit_status.return_value = 0
                client = Mock()
                client.exec_command.return_value = request, response, Stream()
                if tail:
                    with self.assertRaisesRegex(Unavailable, "invalid_douyin_evidence"):
                        collect(client, url, stage)
                else:
                    self.assertEqual(collect(client, url, stage), fixture)
                    self.assertEqual((stage / "item-03.jpg").read_bytes(), image)
                    self.assertEqual(json.loads(request.getvalue()), {"url": url})
                    client.exec_command.assert_called_once_with(COMMAND, timeout=75)
                    self.assertEqual(resolve_url(url), url)


if __name__ == "__main__":
    unittest.main()

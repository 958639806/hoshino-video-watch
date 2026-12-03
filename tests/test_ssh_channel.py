from io import BytesIO
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import ssh_channel as channel


class InstalledWorkerTest(unittest.TestCase):
    def test_only_bounded_bilibili_sampling_requests_are_accepted(self):
        request = dict(url="https://www.bilibili.com/video/BV1xx411c7mD/?p=2",
                       start=2.3, end=2.7, frames=5, speech=False)
        self.assertIn("p=2", channel.validate(request)["url"])
        for change in [dict(url="https://vimeo.com/123"), dict(path="/tmp/movie"), dict(start=-1),
                       dict(end=2.2), dict(frames=33), dict(frames=True), dict(speech="true")]:
            with self.subTest(change=change), self.assertRaises(channel.acquire.Unavailable):
                channel.validate({**request, **change})

    def test_truncated_or_oversized_evidence_is_rejected_before_use(self):
        frame = b"\xff\xd8sample\xff\xd9"
        data = len(frame).to_bytes(4, "big") + frame
        self.assertEqual(channel.block(BytesIO(data), len(frame)), frame)
        for raw, limit in [(data, len(frame) - 1), (data[:-1], len(frame)), (b"\x00", 32)]:
            with self.assertRaises(channel.acquire.Unavailable):
                channel.block(BytesIO(raw), limit)

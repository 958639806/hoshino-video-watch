from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bilibili_captions as captions


class BilibiliCaptions(unittest.TestCase):
    def read(self, text, source="platform", start=4.5, end=7):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "captions.vtt"
            path.write_bytes(text.encode("utf-8"))
            return captions.read_captions(path, source, start, end)

    def test_clips_to_requested_range_and_keeps_source(self):
        fixture = """WEBVTT

00:00.000 --> 00:02.000
outside

cue-id
00:00:03.000 --> 00:00:06.000 align:start
<b>first</b>
line

00:05.000 --> 00:08.000
second &amp; third

00:07.000 --> 00:09.000
outside
"""
        self.assertEqual(self.read(fixture, "platform_auto"), [{"source": "platform_auto", "segments": [
            {"start_s": 4.5, "end_s": 6, "text": "first line"},
            {"start_s": 5, "end_s": 7, "text": "second & third"},
        ]}])

    def test_ignores_unavailable_or_unreadable_subtitles(self):
        self.assertEqual(captions.read_captions(None, "platform", 0, 10), [])
        self.assertEqual(self.read("not WebVTT"), [])
        self.assertEqual(self.read("WEBVTT\n\n04:34.000 --> not a timestamp"), [])

    def test_bounds_cue_text_and_caption_file(self):
        cues = "\n\n".join([("00:05.000 --> 00:06.000\n" + "x" * 700) for _ in range(140)])
        track, = self.read("WEBVTT\n\n" + cues)
        self.assertLessEqual(len(track["segments"]), captions.MAX_CUES)
        self.assertEqual(sum(len(c["text"]) for c in track["segments"]), captions.TEXT_BUDGET)
        self.assertEqual(self.read("WEBVTT\n\n" + "x" * captions.MAX_CAPTION), [])


if __name__ == "__main__":
    unittest.main()

"""Exercise ASR requests and evidence timing with no external services."""

import base64
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import mimo_asr as mimo
import inspect_video


class MimoTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.key = root / "credential"
        self.key.write_bytes(b"sample-placeholder\r\n")
        self.key.chmod(0o600)
        self.wav = root / "audio.wav"
        self.deadline = time.monotonic() + 65
        network = patch.object(mimo.http.client, "HTTPSConnection")
        self.connection = network.start()
        self.addCleanup(network.stop)

    def audio(self, seconds, rate=16000, silent=False):
        with wave.open(str(self.wav), "wb") as writer:
            writer.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            for second in range(seconds):
                sample = 0 if silent else second + 1
                writer.writeframesraw(sample.to_bytes(2, "little") * rate)

    def run_asr(self, start=0):
        return mimo.transcribe(self.wav, self.key, start, self.deadline)

    def test_missing_key_falls_back_to_local_and_offsets_once(self):
        self.audio(1)
        self.key.unlink()
        transcript = {"status": "ok", "segments": [{"start_s": 0.2, "end_s": 0.8, "text": "sample"}]}
        with patch.object(inspect_video, "run_tool", return_value=json.dumps(transcript)) as local:
            result = inspect_video.transcribe_wav(self.wav, self.wav.parent, self.key, 120, 121, 2)
        self.connection.assert_not_called()
        local.assert_called_once()
        self.assertEqual(result["segments"], [{"start_s": 120.2, "end_s": 120.8, "text": "sample"}])
        self.assertNotIn("provider", result)

    def test_caption_union_clipping_partial_and_long_gaps(self):
        def cue(start, end):
            return {"start_s": start, "end_s": end, "text": "words"}

        track = {"source": "platform", "segments": [cue(0, 15), cue(10, 15), cue(18, 30)]}
        self.assertFalse(mimo.captions_cover([track], 10, 20))
        self.assertTrue(mimo.captions_cover([track], 11, 15))
        self.assertFalse(mimo.captions_cover([{**track, "status": "partial"}], 11, 15))
        self.assertTrue(mimo.captions_cover([track, {"status": "ok", "segments": [cue(14, 19)]}], 10, 20))
        self.assertFalse(mimo.captions_cover([{"segments": [cue(0, 50), cue(65, 100)]}], 0, 100))
        self.assertFalse(mimo.captions_cover([], 0, 100))

    def test_long_clip_has_bounded_ordered_audio_only_requests_and_media_offsets(self):
        self.audio(340)

        def connect(host, timeout):
            self.assertEqual(host, "api.xiaomimimo.com")
            self.assertTrue(0 < timeout <= 18)
            client = MagicMock()

            def request(method, path, body, headers):
                self.assertEqual((method, path), ("POST", "/v1/chat/completions"))
                self.assertEqual(headers["Authorization"], "Bearer sample-placeholder")
                payload = json.loads(body)
                self.assertEqual(payload["model"], "mimo-v2.5-asr")
                self.assertEqual(len(payload["messages"]), 1)
                parts = payload["messages"][0]["content"]
                self.assertEqual([p["type"] for p in parts], ["input_audio"])
                audio = parts[0]["input_audio"]
                self.assertEqual(audio["format"], "wav")
                prefix, encoded = audio["data"].split(",", 1)
                self.assertEqual(prefix, "data:audio/wav;base64")
                with wave.open(io.BytesIO(base64.b64decode(encoded)), "rb") as reader:
                    self.assertEqual((reader.getnchannels(), reader.getframerate()), (1, 16000))
                    self.assertLessEqual(reader.getnframes(), 60 * 16000)
                    label = str(int.from_bytes(reader.readframes(1), "little"))
                response = client.getresponse.return_value
                response.status = 200
                response.read.return_value = json.dumps({
                    "choices": [{"finish_reason": "stop", "message": {"content": [{"text": label}]}}],
                }).encode()

            client.request.side_effect = request
            return client

        self.connection.side_effect = connect
        with patch.object(mimo.subprocess, "run", side_effect=FileNotFoundError):
            result = self.run_asr(10.5)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["provider"], "mimo-v2.5-asr")
        self.assertEqual(self.connection.call_count, 6)
        segments = result["segments"]
        self.assertEqual([item["text"] for item in segments], ["1", "57", "114", "171", "227", "284"])
        self.assertEqual(segments[0]["start_s"], 10.5)
        self.assertEqual(segments[-1]["end_s"], 350.5)
        self.assertTrue(all(a["end_s"] == b["start_s"] for a, b in zip(segments, segments[1:])))

    def test_long_audio_prefers_mp3_and_sends_no_key_in_body(self):
        self.audio(11)
        client = self.connection.return_value
        client.getresponse.return_value.status = 200
        client.getresponse.return_value.read.return_value = b'{"choices":[{"message":{"content":"speech"}}]}'
        with patch.object(mimo.subprocess, "run") as encoder:
            encoder.return_value.stdout = b"compressed"
            result = self.run_asr()
        self.assertEqual(result["segments"][0]["text"], "speech")
        body = client.request.call_args.args[2]
        self.assertNotIn(b"sample-placeholder", body)
        audio = json.loads(body)["messages"][0]["content"][0]["input_audio"]
        self.assertEqual(audio["format"], "mp3")
        self.assertEqual(audio["data"], "data:audio/mpeg;base64," + base64.b64encode(b"compressed").decode())

    def test_failed_chunk_preserves_other_timed_segments(self):
        self.audio(121)

        def recognize(pcm, *_):
            return None if int.from_bytes(pcm[:2], "little") == 41 else "speech"

        with patch.object(mimo, "_recognize", side_effect=recognize):
            result = self.run_asr()
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["segments"]), 2)
        self.assertGreater(result["segments"][1]["start_s"], 80)
        self.assertEqual(result["segments"][1]["end_s"], 121)

    def test_no_upload_for_silence_invalid_audio_unsafe_key_or_expired_deadline(self):
        self.audio(1, silent=True)
        self.assertEqual(self.run_asr()["status"], "empty")
        self.audio(1, rate=8000)
        self.assertEqual(self.run_asr()["status"], "unavailable")
        self.audio(1)
        self.assertEqual(mimo.transcribe(self.wav, self.key, 0, time.monotonic() - 1)["status"], "unavailable")
        if os.name == "posix":
            self.key.chmod(0o644)
            self.assertEqual(self.run_asr()["status"], "unavailable")
            self.key.chmod(0o600)
        self.key.write_bytes(b"invalid\nsecond-line")
        self.assertEqual(self.run_asr()["status"], "unavailable")
        self.key.unlink()
        self.assertEqual(self.run_asr()["status"], "unavailable")
        self.connection.assert_not_called()

    def test_redirects_and_unusable_replies_fail_without_returning_payload(self):
        self.audio(1)
        response = self.connection.return_value.getresponse.return_value
        for status, raw in [(302, b"redirect"), (401, b"access denied"), (200, b"{}"),
                            (200, b'{"choices":[{"finish_reason":"length","message":{"content":"short"}}]}'),
                            (200, b"x" * (mimo.MAX_RESPONSE + 1))]:
            with self.subTest(status=status):
                response.status = status
                response.read.return_value = raw
                self.assertEqual(self.run_asr(), {"status": "unavailable", "provider": mimo.MODEL, "segments": []})


if __name__ == "__main__":
    unittest.main()

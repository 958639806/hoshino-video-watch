"""Exercise the Bilibili audio handoff without an SSH server or model access."""

from contextlib import redirect_stdout
import gzip
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import ssh_frames
import ssh_frames_worker as worker


class AudioHandoffTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.key = self.root / "private-asr-key"
        self.evidence = {
            "route": "ssh_frames", "part": 1, "range_s": [7, 9],
            "frames": [{"path": "frames/001.jpg", "time_s": 7}],
            "audio_streams": [{"stream_index": 2}], "asr": {"status": "audio_ready", "segments": []},
        }

    def test_gateway_only_transcribes_received_audio_and_keeps_source_times(self):
        self.evidence["platform_subtitles"] = [
            {"source": "platform", "segments": [{"start_s": 7, "end_s": 7.2, "text": "片头"}]},
        ]
        parts = (json.dumps(self.evidence).encode(), b"\xff\xd8frame\xff\xd9", gzip.compress(b"\xab" * 32000))
        response = io.BytesIO(b"".join(len(part).to_bytes(4, "big") + part for part in parts))
        response.channel = MagicMock()
        response.channel.recv_exit_status.return_value = 0
        request = MagicMock()
        client = MagicMock()
        client.__enter__.return_value.exec_command.return_value = (request, response, io.BytesIO())
        output = self.root / "result"
        args = ["ssh_frames.py", "https://b23.tv/example", "--start", "7", "--end", "9",
                "--output", str(output), "--mimo-key-file", str(self.key)]

        def recognize(wav_file, key_file, start, deadline):
            self.assertEqual(key_file, self.key)
            self.assertEqual(start, 7)
            with wave.open(str(wav_file), "rb") as speech:
                self.assertEqual((speech.getframerate(), speech.getnframes()), (16000, 32000))
            return {"provider": "mimo-v2.5-asr", "status": "ok",
                    "segments": [{"start_s": 7, "end_s": 9, "text": "旁白"}]}

        with patch.object(sys, "argv", args), patch.object(ssh_frames, "read_config"), \
                patch.object(ssh_frames, "connect", return_value=client), \
                patch.object(ssh_frames.mimo_asr, "transcribe", side_effect=recognize) as asr, \
                redirect_stdout(io.StringIO()):
            ssh_frames.main()
        asr.assert_called_once()
        self.assertEqual(json.loads(request.write.call_args.args[0]), {
            "url": "https://b23.tv/example", "start": 7, "end": 9, "speech": True, "frames": 12,
        })
        result = json.loads((output / "evidence.json").read_text("utf-8"))
        self.assertEqual(result["asr"]["segments"], [{"start_s": 7, "end_s": 9, "text": "旁白"}])
        self.assertEqual(result["asr"]["stream_index"], 2)
        self.assertEqual(result["asr"]["provider"], "mimo-v2.5-asr")
        self.assertFalse(list(output.glob("speech.*")))

    def test_caption_coverage_skips_recognition_and_removes_received_audio(self):
        self.evidence["subtitles"] = [
            {"status": "ok", "segments": [{"start_s": 7, "end_s": 9, "text": "完整字幕"}]},
        ]
        (self.root / "speech.ulaw.gz").write_bytes(gzip.compress(b"\xab" * 32000))
        with patch.object(ssh_frames.mimo_asr, "transcribe") as asr:
            ssh_frames.transcribe(self.evidence, self.root, None, self.key)
        asr.assert_not_called()
        self.assertEqual(self.evidence["asr"]["status"], "captions_available")
        self.assertFalse(list(self.root.glob("speech.*")))

    def test_remote_audio_is_captured_before_media_cleanup_and_bounded_to_15_minutes(self):
        downloaded = self.root / "media"
        downloaded.mkdir()
        movie = downloaded / "part.mp4"
        movie.write_bytes(b"fixture")
        self.evidence["range_s"] = [7, 1900]
        acquired = {"platform": "bilibili", "bvid": "fixture", "part": 1,
                    "media_path": str(movie), "subtitle_path": None, "subtitle_source": None}

        def write_frames(args):
            args.output.mkdir()
            (args.output / "evidence.json").write_text(json.dumps(self.evidence), encoding="utf-8")

        def extract(command, deadline):
            self.assertTrue(movie.is_file())
            self.assertEqual(float(command[command.index("-t") + 1]), 900)
            Path(command[-1]).write_bytes(b"\xab" * 32000)

        with patch.object(worker.acquire_video, "acquire", return_value=acquired), \
                patch.object(worker, "start_comments", return_value=lambda: {"comments": []}), \
                patch.object(worker.inspect_video, "inspect", side_effect=write_frames), \
                patch.object(worker.inspect_video, "binary", return_value="ffmpeg"), \
                patch.object(worker.inspect_video, "run_tool", side_effect=extract):
            worker.run(self.root, {"url": "unused", "start": 7, "end": 1900, "frames": 2, "speech": True})
        output = self.root / "evidence"
        self.assertFalse(downloaded.exists())
        self.assertTrue((output / "speech.ulaw.gz").is_file())
        evidence = json.loads((output / "evidence.json").read_text("utf-8"))
        self.assertEqual(evidence["range_s"], [7, 1900])
        self.assertEqual(evidence["asr"]["status"], "audio_ready")
        with patch.object(ssh_frames.mimo_asr, "transcribe", return_value={
            "status": "ok", "provider": "mimo-v2.5-asr",
            "segments": [{"start_s": 7, "end_s": 8, "text": "开头"}],
        }):
            ssh_frames.transcribe(evidence, output, None, self.key)
        self.assertEqual(evidence["asr"]["status"], "partial")
        self.assertFalse(list(output.glob("speech.*")))

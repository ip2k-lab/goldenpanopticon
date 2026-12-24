import fcntl
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import wave

from align import normalize_word, run, safe_audio_path


class FakeAligner:
    revision = "test-v1"
    def __init__(self):
        self.calls = 0
    def align_row(self, row, path):
        self.calls += 1
        return dict(row, alignment_status="aligned", alignment_revision=self.revision)


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        self.manifest = self.root / "manifest.json"
        self.manifest.write_text(json.dumps({"transmissions": [{"id": "a", "path": "a.wav"}]}))
        with wave.open(str(self.root / "a.wav"), "wb") as wav:
            wav.setparams((1, 2, 22050, 2205, "NONE", "not compressed"))
            wav.writeframes(bytes(4410))
        self.source = self.root / "asr.jsonl"
        self.source.write_text(json.dumps({"transmission_id": "a", "text": "hello", "words": []}) + "\n")
        self.output = self.root / "aligned.jsonl"
    def tearDown(self):
        self.folder.cleanup()
    def test_punctuation_preserved_by_normalization_contract(self):
        vocab = {c: i for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ'")}
        self.assertEqual(normalize_word("can't!", vocab), "CAN'T")
        self.assertIsNone(normalize_word("TF2", vocab))
        self.assertIsNone(normalize_word("日本語", vocab))
        self.assertIsNone(normalize_word("[laughs]", vocab))
        self.assertIsNone(normalize_word("two words", vocab))
    def test_resume_uses_full_input_and_wav_content(self):
        aligner = FakeAligner()
        run(self.manifest, self.source, self.output, aligner)
        first = self.output.read_bytes()
        run(self.manifest, self.source, self.output, aligner)
        self.assertEqual(aligner.calls, 1)
        self.assertEqual(self.output.read_bytes(), first)
        self.source.write_text(self.source.read_text().replace("hello", "world"))
        run(self.manifest, self.source, self.output, aligner)
        self.assertEqual(aligner.calls, 2)
        with (self.root / "a.wav").open("ab") as wav:
            wav.write(b"extra")
        run(self.manifest, self.source, self.output, aligner)
        self.assertEqual(aligner.calls, 3)
    def test_partial_failure_keeps_previous_output(self):
        self.output.write_text("previous\n")
        self.source.write_text(self.source.read_text() + "malformed\n")
        with self.assertRaises(ValueError):
            run(self.manifest, self.source, self.output, FakeAligner(), resume=False)
        self.assertEqual(self.output.read_text(), "previous\n")
        self.assertFalse(self.output.with_name("aligned.jsonl.aligning").exists())
    def test_rejects_in_place_overwrite(self):
        with self.assertRaises(ValueError):
            run(self.manifest, self.source, self.source, FakeAligner())
    def test_rejects_path_escape(self):
        with self.assertRaises(ValueError):
            safe_audio_path(self.root, "../outside.wav")
    def test_rejects_concurrent_writer(self):
        lock = self.output.with_name("aligned.jsonl.lock")
        with lock.open("w") as owner:
            fcntl.flock(owner, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                run(self.manifest, self.source, self.output, FakeAligner())
    def test_kill_releases_lock_and_rerun_cleans_stale_temp(self):
        code = '''import sys,time
from pathlib import Path
from align import run
class Slow:
 revision="slow"
 def align_row(self,row,path):
  print("INFERENCE",flush=True)
  time.sleep(60)
  return row
run(*map(Path,sys.argv[1:]),Slow())
'''
        child = subprocess.Popen([sys.executable, "-c", code, str(self.manifest), str(self.source), str(self.output)],
                                 cwd=Path(__file__).parent, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), "INFERENCE")
            child.kill()
            child.wait(timeout=5)
            run(self.manifest, self.source, self.output, FakeAligner())
            self.assertEqual(json.loads(self.output.read_text())["text"], "hello")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            child.stdout.close()


if __name__ == "__main__":
    unittest.main()

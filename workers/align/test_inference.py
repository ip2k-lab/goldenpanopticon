"""Requires isolated alignment dependencies; no model download or real audio."""
from pathlib import Path
import tempfile
import unittest
import wave
from unittest.mock import patch
import numpy as np
from align import Aligner, normalize_word, trim_silence


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.path = Path(self.root.name) / "test.wav"
        self.aligner = object.__new__(Aligner)
        self.aligner.revision = "test-revision"
        self.aligner.vocab = {c: i for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ'")}
    def tearDown(self):
        self.root.cleanup()
    def wav(self, samples, rate=22050):
        with wave.open(str(self.path), "wb") as wav:
            wav.setparams((1, 2, rate, len(samples), "NONE", "not compressed"))
            wav.writeframes(np.asarray(samples, dtype="<i2").tobytes())
    def row(self):
        return {"text": "Hello", "language": "en", "words": [{"text": "Hello", "start_ms": 0,
                 "end_ms": 100, "start_sample": 0, "end_sample": 100, "alignment_status": "aligned"}]}
    def test_silence_clears_stale_ranges_and_preserves_text(self):
        self.wav(np.zeros(22050))
        original = self.row()
        result = self.aligner.align_row(original, self.path)
        self.assertEqual(result["words"][0]["start_ms"], 0)
        self.assertEqual(result["text"], original["text"])
        self.assertIsNone(result["words"][0]["start_sample"])
        self.assertEqual(result["alignment_reason"], "digital_silence")
        self.assertEqual(original["words"][0]["start_sample"], 0)
    def test_sub_receptive_field_abstains_before_inference(self):
        self.wav([1000] * 100, 16000)
        result = self.aligner.align_row(self.row(), self.path)
        self.assertEqual(result["alignment_reason"], "clip_shorter_than_receptive_field")
        self.assertIsNone(result["words"][0]["start_sample"])
    def test_long_clip_explicitly_abstains(self):
        self.wav([1000] * 480001, 16000)
        result = self.aligner.align_row(self.row(), self.path)
        self.assertEqual(result["alignment_reason"], "clip_exceeds_30_seconds")
    def test_corrupt_clip_is_per_row_error(self):
        self.path.write_bytes(b"not-a-wav")
        result = self.aligner.align_row(self.row(), self.path)
        self.assertEqual(result["words"][0]["alignment_status"], "error")
        self.assertIsNone(result["words"][0]["start_sample"])
    def test_wrong_input_hash_is_not_accepted(self):
        self.wav([1000] * 22050)
        row = self.row()
        row["input_sha256"] = "incorrect"
        result = self.aligner.align_row(row, self.path)
        self.assertEqual(result["alignment_status"], "error")
    def test_unsupported_language_and_bracketed_sounds_abstain(self):
        self.wav([1000] * 22050)
        row = self.row()
        row["language"] = "ru"
        result = self.aligner.align_row(row, self.path)
        self.assertEqual(result["words"][0]["alignment_status"], "unsupported")
        self.assertIsNone(normalize_word("[laughter]", self.aligner.vocab))
    def test_compact_targets_restore_feasible_word_timings(self):
        self.wav([1000] * 4000, 16000)
        self.aligner.vocab = {"<pad>": 0, "A": 1, "B": 2, "C": 3, "D": 4}
        self.aligner.config = {"conv_stride": [320]}
        self.aligner.min_confidence = -1.5
        # Four one-character words require ten prepared rows with boundary
        # blanks, but fit in nine frames as a single token-list utterance.
        logits = np.full((9, 5), -10.0, dtype=np.float32)
        for t, token in enumerate([0, 0, 1, 2, 3, 4, 0, 0, 0]):
            logits[t, token] = 0
        self.aligner.emissions = lambda audio, rate: logits
        from ctc_segmentation import CtcSegmentationParameters, prepare_token_list, ctc_segmentation
        params = CtcSegmentationParameters(char_list=list(self.aligner.vocab))
        original_targets, _ = prepare_token_list(params, [np.array([i]) for i in range(1, 5)])
        with self.assertRaises(AssertionError):
            ctc_segmentation(params, logits, original_targets)
        row = {"words": [{"text": c} for c in "ABCD"]}
        result = self.aligner.align_row(row, self.path)
        self.assertNotEqual(result["alignment_status"], "error")
        self.assertGreater(sum(w["alignment_status"] == "aligned" for w in result["words"]), 0)
        for w in result["words"]:
            if w["alignment_status"] == "aligned":
                self.assertLess(w["start_sample"], w["end_sample"])
                self.assertLessEqual(w["end_sample"], 4000)

    def test_infeasible_targets_abstain_without_ranges(self):
        self.wav([1000] * 4000, 16000)
        self.aligner.vocab = {"<pad>": 0, "A": 1}
        self.aligner.config = {"conv_stride": [320]}
        self.aligner.emissions = lambda audio, rate: np.zeros((4, 2), dtype=np.float32)
        result = self.aligner.align_row({"words": [{"text": "AAAA"}]}, self.path)
        self.assertEqual(result["alignment_status"], "unalignable")
        self.assertEqual(result["alignment_reason"], "target_exceeds_acoustic_frames")
        self.assertIsNone(result["words"][0]["start_sample"])

    def test_unexpected_assertion_remains_error(self):
        self.wav([1000] * 4000, 16000)
        self.aligner.vocab = {"<pad>": 0, "A": 1}
        self.aligner.config = {"conv_stride": [320]}
        self.aligner.emissions = lambda audio, rate: np.zeros((20, 2), dtype=np.float32)
        with patch("ctc_segmentation.ctc_segmentation", side_effect=AssertionError):
            result = self.aligner.align_row({"words": [{"text": "A"}]}, self.path)
        self.assertEqual(result["alignment_status"], "error")
        self.assertEqual(result["alignment_reason"], "AssertionError")

    def test_zero_confident_words_are_unalignable(self):
        self.wav([1000] * 4000, 16000)
        self.aligner.vocab = {"<pad>": 0, "A": 1}
        self.aligner.config = {"conv_stride": [320]}
        self.aligner.min_confidence = -1.5
        self.aligner.emissions = lambda audio, rate: np.full((20, 2), -10, dtype=np.float32)
        result = self.aligner.align_row({"words": [{"text": "A"}]}, self.path)
        self.assertEqual(result["alignment_status"], "unalignable")
        self.assertEqual(result["alignment_reason"], "no_confident_alignment")

    def test_silence_trim_is_inside_ctc_range(self):
        audio = np.concatenate([np.zeros(1000), np.ones(2000), np.zeros(1000)])
        start, end = trim_silence(audio, 500, 3500, 16000)
        self.assertTrue(950 <= start <= 1000)
        self.assertTrue(3000 <= end <= 3050)
        self.assertGreaterEqual(start, 500)
        self.assertLessEqual(end, 3500)


if __name__ == "__main__":
    unittest.main()

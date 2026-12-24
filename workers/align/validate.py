"""Private LAN validation. Emits aggregate timing/coverage only; removes synthetic audio."""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import subprocess
import tempfile
import wave
from align import Aligner, pcm_audio


def validate(model_dir: Path, manifest: Path, predictions: Path, scratch_root: Path):
    import numpy as np
    aligner = Aligner(model_dir)
    scratch_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="control-", dir=scratch_root) as work:
        work = Path(work)
        words = ["hello", "world", "team", "fortress"]
        pieces, gold = [], []
        cursor, rate = 0, 22050
        for index, word in enumerate(words):
            path = work / f"{index}.wav"
            subprocess.run(["espeak-ng", "-s", "130", "-w", str(path), word], check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            samples, actual_rate, _ = pcm_audio(path)
            assert actual_rate == rate
            active = np.flatnonzero(np.abs(samples) > .002)
            samples = samples[active[0]:active[-1] + 1]
            silence = np.zeros(rate // 2, dtype=np.float32)
            pieces.extend([silence, samples])
            cursor += len(silence)
            gold.append((cursor, cursor + len(samples)))
            cursor += len(samples)
        pieces.append(np.zeros(rate // 2, dtype=np.float32))
        signal = np.concatenate(pieces)
        path = work / "phrase.wav"
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, rate, len(signal), "NONE", "not compressed"))
            wav.writeframes((signal * 32767).astype("<i2").tobytes())
        row = {"text": " ".join(words), "language": "en", "words": [{"text": w} for w in words]}
        phrase = aligner.align_row(row, path)
        errors, phrase_words = [], []
        for word, expected in zip(phrase["words"], gold):
            item = {"status": word["alignment_status"], "expected_start_sample": expected[0],
                    "expected_end_sample": expected[1], "start_sample": word["start_sample"],
                    "end_sample": word["end_sample"], "confidence": word["alignment_confidence"]}
            if word["alignment_status"] == "aligned":
                error = [(word["start_sample"] - expected[0]) * 1000 / rate,
                         (word["end_sample"] - expected[1]) * 1000 / rate]
                item["signed_boundary_error_ms"] = error
                errors.extend(map(abs, error))
            phrase_words.append(item)
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, rate, rate, "NONE", "not compressed"))
            wav.writeframes(bytes(rate * 2))
        silence_result = aligner.align_row(row, path)
        assert all(w["start_sample"] is None and w["alignment_status"] != "aligned"
                   for w in silence_result["words"])
        assert len(errors) >= 6, "Control phrase needs at least three aligned words"
        # Explicit measured gate; precision beyond this needs owner listening/labels.
        assert max(errors) <= 250, f"Synthetic boundary error {max(errors):.1f} ms exceeds 250ms"
        synthetic = {"sample_rate": rate, "words": phrase_words,
                     "max_absolute_boundary_error_ms": max(errors),
                     "median_absolute_boundary_error_ms": float(np.median(errors)),
                     "silence_aligned_words": 0}
    data = json.loads(manifest.read_text())
    wavs = {entry["id"]: manifest.parent / entry["path"] for entry in data["transmissions"]}
    counts = {"rows": 0, "words": 0, "aligned": 0, "unalignable": 0, "unsupported": 0, "error": 0}
    for line in predictions.read_text().splitlines():
        source = json.loads(line)
        result = aligner.align_row(source, wavs[source["transmission_id"]])
        assert result["text"] == source["text"]
        counts["rows"] += 1
        previous = 0
        for original_word, word in zip(source["words"], result["words"]):
            assert word["text"] == original_word["text"]
            counts["words"] += 1
            counts[word["alignment_status"]] += 1
            if word["alignment_status"] == "aligned":
                assert previous <= word["start_sample"] < word["end_sample"] <= result["frame_count"]
                previous = word["end_sample"]
    return {"revision": aligner.revision, "synthetic": synthetic, "real": counts,
            "limits": "No hand-labeled real word oracle; coverage and sample invariants only. Synthetic isolated words differ from gameplay speech."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("model-dir", "manifest", "predictions", "scratch-root", "report"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    report = validate(args.model_dir, args.manifest, args.predictions, args.scratch_root)
    args.report.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))

"""Offline acoustic word alignment; keep hypotheses and abstain on unsupported timing."""
from __future__ import annotations

import argparse
import copy
import fcntl
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import unicodedata
import wave

METHOD = "wav2vec2-ctc-segmentation-energy-trim"
CODE_REVISION = "native-pcm-v4"
MODEL_ID = "onnx-community/wav2vec2-base-960h-ONNX"
MODEL_REVISION = "729c1a6730fb549c20a1c73a3d3f96f11020225e"
TARGET_RATE = 16000
MAX_SECONDS = 30
# Development abstention threshold, not a calibrated recognition probability.
DEFAULT_MIN_CONFIDENCE = -1.5


def normalize_word(text: str, vocab: dict) -> str | None:
    """Punctuation may be removed; unknown letters/digits are never silently deleted."""
    if len(text.split()) != 1 or any(c in text for c in "[]<>{}"):
        return None
    text = unicodedata.normalize("NFC", text).upper().replace("’", "'")
    value = "".join(c for c in text if c.isalnum() or c == "'")
    if not value or any(c not in vocab for c in value):
        return None
    return value


def pcm_audio(path: Path):
    import numpy as np
    with wave.open(str(path), "rb") as wav:
        channels, width, rate, frames = (wav.getnchannels(), wav.getsampwidth(),
                                         wav.getframerate(), wav.getnframes())
        if channels != 1 or width != 2 or wav.getcomptype() != "NONE":
            raise ValueError("Expected original mono PCM16 WAV")
        data = np.frombuffer(wav.readframes(frames), dtype="<i2").astype(np.float32) / 32768
    if len(data) != frames:
        raise ValueError("Truncated WAV")
    return data, rate, frames


def trim_silence(audio, start: int, end: int, rate: int):
    """Trim quiet margins inside CTC boundaries, never search beyond them.

    A 5ms RMS envelope and -40dB relative threshold avoid assigning a long
    inter-word pause to the word. This is silence trimming, not word recognition.
    """
    import numpy as np
    samples = audio[start:end]
    if not len(samples):
        return start, start
    window = min(len(samples), max(1, round(rate * .005)))
    energy = np.sqrt(np.convolve(samples.astype(np.float64) ** 2,
                                np.ones(window) / window, mode="same"))
    threshold = max(1e-5, float(energy.max()) * .01)
    active = np.flatnonzero(energy >= threshold)
    if not len(active):
        return start, start
    return start + int(active[0]), start + int(active[-1]) + 1


def verified_model(model_dir: Path):
    receipt = json.loads((model_dir / "receipt.json").read_text())
    if receipt.get("model_id") != MODEL_ID or receipt.get("revision") != MODEL_REVISION:
        raise ValueError("Expected pinned alignment model receipt")
    for name in ("config.json", "preprocessor_config.json", "vocab.json", "onnx/model.onnx"):
        expected = receipt["files"][name]["sha256"]
        with (model_dir / name).open("rb") as handle:
            if hashlib.file_digest(handle, "sha256").hexdigest() != expected:
                raise ValueError(f"Alignment model checksum mismatch: {name}")
    return receipt


class Aligner:
    def __init__(self, model_dir: Path, min_confidence: float = DEFAULT_MIN_CONFIDENCE):
        import onnxruntime as ort
        verified_model(model_dir)
        self.vocab = json.loads((model_dir / "vocab.json").read_text())
        self.config = json.loads((model_dir / "config.json").read_text())
        self.preprocessing = json.loads((model_dir / "preprocessor_config.json").read_text())
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = min(4, os.cpu_count() or 1)
        opts.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(model_dir / "onnx/model.onnx"), opts,
                                            providers=["CPUExecutionProvider"])
        versions = {p: importlib.metadata.version(p) for p in
                    ("onnxruntime", "ctc-segmentation", "numpy", "scipy")}
        self.revision = f"{MODEL_ID}@{MODEL_REVISION}:{CODE_REVISION}:" + json.dumps(versions, sort_keys=True)
        self.min_confidence = min_confidence
        if not math.isfinite(min_confidence) or min_confidence > 0:
            raise ValueError("min_confidence must be a finite non-positive log score")
        self.revision += f":min_confidence={min_confidence}"

    def emissions(self, audio, rate):
        import numpy as np
        from scipy.signal import resample_poly
        divisor = math.gcd(rate, TARGET_RATE)
        audio = resample_poly(audio, TARGET_RATE // divisor, rate // divisor).astype(np.float32)
        if self.preprocessing.get("do_normalize", True):
            audio = (audio - audio.mean()) / np.sqrt(audio.var() + 1e-7)
        feed = {"input_values": audio.reshape(1, -1)}
        names = {item.name for item in self.session.get_inputs()}
        if "attention_mask" in names:
            feed["attention_mask"] = np.ones((1, len(audio)), dtype=np.int64)
        logits = self.session.run(None, feed)[0][0].astype(np.float64)
        logits -= logits.max(axis=-1, keepdims=True)
        logprobs = logits - np.log(np.exp(logits).sum(axis=-1, keepdims=True))
        return logprobs.astype(np.float32)

    def align_row(self, original: dict, wav_path: Path) -> dict:
        import numpy as np
        from ctc_segmentation import CtcSegmentationParameters, ctc_segmentation, prepare_token_list, determine_utterance_segments
        row = copy.deepcopy(original)
        words = row.get("words", [])
        for word in words:
            # Clear old timings, including on failures; no stale Remix eligibility.
            word.update(start_sample=None, end_sample=None, alignment_status="unalignable",
                        alignment_method=METHOD, alignment_confidence=None,
                        alignment_revision=self.revision)
        row["alignment_revision"] = self.revision
        row["alignment_status"] = "unalignable"
        try:
            audio, rate, frames = pcm_audio(wav_path)
            row.update(sample_rate=rate, frame_count=frames)
            actual_hash = hashlib.sha256(wav_path.read_bytes()).hexdigest()
            if original.get("input_sha256") and original["input_sha256"] != actual_hash:
                raise ValueError("ASR/WAV input checksum mismatch")
            if not len(audio) or not np.any(audio):
                row["alignment_reason"] = "digital_silence"
                return row
            if frames / rate < 400 / TARGET_RATE:
                row["alignment_reason"] = "clip_shorter_than_receptive_field"
                return row
            if frames / rate > MAX_SECONDS:
                row["alignment_reason"] = "clip_exceeds_30_seconds"
                return row
            if row.get("language", "en") not in ("en", "english", "English"):
                for word in words:
                    word["alignment_status"] = "unsupported"
                row["alignment_status"] = "unsupported"
                row["alignment_reason"] = "english_aligner_only"
                return row
            normalized = [normalize_word(w["text"], self.vocab) for w in words]
            # Unknown words are omitted only from alignment targets, never from output/search.
            supported = [(i, value) for i, value in enumerate(normalized) if value]
            for index, value in enumerate(normalized):
                if value is None:
                    words[index]["alignment_status"] = "unsupported"
            if not supported:
                row["alignment_reason"] = "no_supported_words"
                return row
            logprobs = self.emissions(audio, rate)
            vocabulary = [token for token, index in sorted(self.vocab.items(), key=lambda x: x[1])]
            parameters = CtcSegmentationParameters(char_list=vocabulary)
            parameters.blank = self.vocab["<pad>"]
            # wav2vec2 convolution stride is 320/16000s; do not stretch time
            # by clip_duration/frames (the receptive field removes edge frames).
            stride = math.prod(self.config["conv_stride"])
            parameters.index_duration = stride / TARGET_RATE
            token_lists = [np.array([self.vocab[c] for c in text], dtype=np.int64)
                           for _, text in supported]
            targets, indices = prepare_token_list(parameters, token_lists)
            if len(targets) > len(logprobs):
                # The token-list API inserts a blank at every word boundary. If
                # those separators alone exhaust the frames, align the same
                # tokens as one utterance, then restore boundary positions for
                # the library's utterance segmentation API.
                flat = np.concatenate(token_lists)
                repeats = int(np.sum(flat[1:] == flat[:-1]))
                compact, _ = prepare_token_list(parameters, [flat])
                if len(compact) > len(logprobs) or len(flat) + repeats > len(logprobs):
                    row["alignment_reason"] = "target_exceeds_acoustic_frames"
                    return row
                compact_timings, char_probs, _ = ctc_segmentation(parameters, logprobs, compact)
                timings = np.empty(len(targets), dtype=compact_timings.dtype)
                timings[:2] = compact_timings[:2]
                source = 2
                for i, tokens in enumerate(token_lists):
                    start = indices[i] + 1
                    end = start + len(tokens)
                    timings[start:end] = compact_timings[source:source + len(tokens)]
                    source += len(tokens)
                    if i + 1 < len(token_lists):
                        timings[end] = (compact_timings[source - 1] + compact_timings[source]) / 2
                timings[-1] = compact_timings[-1]
            else:
                timings, char_probs, _ = ctc_segmentation(parameters, logprobs, targets)
            segments = determine_utterance_segments(parameters, indices, char_probs, timings,
                                                    [text for _, text in supported])
            previous_end = 0
            for local_index, (word_index, text) in enumerate(supported):
                # Character transition times from the established CTC backtracker.
                # Add half the convolution receptive field (~12.5ms) for centers;
                # half a 20ms frame on either side bounds the acoustic estimate.
                first = indices[local_index] + 1
                last = indices[local_index + 1] - 1
                char_times = timings[first:last + 1]
                if len(char_times) != len(text) or not np.all(np.isfinite(char_times)):
                    continue
                frame_indices = np.rint(char_times / parameters.index_duration).astype(int)
                frame_indices = np.clip(frame_indices, 0, len(logprobs) - 1)
                confidence = float(np.mean([logprobs[t, self.vocab[c]]
                                            for t, c in zip(frame_indices, text)]))
                word = words[word_index]
                word["alignment_confidence"] = confidence
                # Established CTC segmentation supplies utterance boundaries for
                # each word, including the blank transitions. Character spikes
                # alone would truncate held vowels and final consonants.
                start_seconds, end_seconds, _ = segments[local_index]
                start = max(0, round(start_seconds * rate))
                end = min(frames, round(end_seconds * rate))
                start, end = trim_silence(audio, start, end, rate)
                if confidence < self.min_confidence or start < previous_end or end <= start:
                    continue
                word.update(start_sample=start, end_sample=end, alignment_status="aligned")
                previous_end = end
            count = sum(word["alignment_status"] == "aligned" for word in words)
            row["alignment_status"] = ("aligned" if count == len(words) and count
                                       else "partial" if count else "unalignable")
            row["alignment_reason"] = None if count else "no_confident_alignment"
        except Exception as exc:
            # Error messages are classes only: no audio/transcript/path leakage in logs.
            row["alignment_status"] = "error"
            row["alignment_reason"] = type(exc).__name__
            for word in words:
                word.update(start_sample=None, end_sample=None, alignment_status="error")
        return row


def safe_audio_path(root: Path, relative: str) -> Path:
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        raise ValueError("Manifest audio path escapes bundle or is missing")
    return path


def fingerprint(row: dict, revision: str) -> str:
    value = {"row": row, "alignment_revision": revision}
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def run(manifest: Path, input_path: Path, output: Path, aligner: Aligner, resume=True):
    if input_path.resolve() == output.resolve():
        raise ValueError("Use a separate --output; preserve original predictions")
    manifest_data = json.loads(manifest.read_text())
    audio = {entry["id"]: entry["path"] for entry in manifest_data["transmissions"]}
    cached = {}
    if resume and output.exists():
        for line in output.read_text().splitlines():
            row = json.loads(line)
            cached[row.get("alignment_input_sha256")] = row
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(output.name + ".aligning")
    # Unique single-writer lock prevents two dispatchers destroying each other's temp.
    lock = output.with_name(output.name + ".lock")
    descriptor = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
    owner = os.fdopen(descriptor, "w")
    try:
        fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BaseException:
        owner.close()
        raise
    counts = {"rows": 0, "aligned_words": 0, "words": 0}
    try:
        owner.write(str(os.getpid()))
        owner.flush()
        # A killed run leaves only this reproducible temporary; lock is released
        # by the OS. The stable lock inode is intentionally retained.
        temporary.unlink(missing_ok=True)
        with temporary.open("w") as target, input_path.open() as source:
            for line in source:
                row = json.loads(line)
                key = fingerprint(row, aligner.revision)
                # Resolve even on resume: deleted/escaped media cannot remain valid.
                path = safe_audio_path(manifest.parent, audio[row["transmission_id"]])
                wav_hash = hashlib.sha256(path.read_bytes()).hexdigest()
                key = hashlib.sha256((key + wav_hash).encode()).hexdigest()
                result = cached.get(key)
                if result is None or result.get("alignment_status") == "error":
                    result = aligner.align_row(row, path)
                    result["alignment_input_sha256"] = key
                target.write(json.dumps(result, ensure_ascii=False, allow_nan=False) + "\n")
                counts["rows"] += 1
                counts["words"] += len(result.get("words", []))
                counts["aligned_words"] += sum(w.get("alignment_status") == "aligned"
                                                  for w in result.get("words", []))
            target.flush()
            os.fsync(target.fileno())
        os.replace(temporary, output)
        directory_fd = os.open(output.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        temporary.unlink(missing_ok=True)
        owner.close()
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--min-confidence", type=float, default=DEFAULT_MIN_CONFIDENCE)
    parser.add_argument("--no-resume", action="store_true")
    args = parser.parse_args()
    aligner = Aligner(args.model_dir, args.min_confidence)
    print(json.dumps(run(args.manifest, args.input, args.output, aligner, not args.no_resume)))


if __name__ == "__main__":
    main()

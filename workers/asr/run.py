#!/usr/bin/env python3
"""Offline, single-GPU, resumable ASR. stdout contains aggregate counts only."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import wave

SCHEMA = 1


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def canonical_hash(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def load_inputs(manifest: Path) -> list[tuple[str, Path, str, int]]:
    if manifest.stat().st_size > 32 * 1024 * 1024:
        raise ValueError("manifest size limit")
    document = json.loads(manifest.read_text())
    rows = document["transmissions"]
    if not isinstance(rows, list) or len(rows) > 100_000:
        raise ValueError("transmission count limit")
    base = manifest.resolve().parent
    result, seen = [], set()
    for row in rows:
        identifier, relative = row["id"], row["path"]
        if not isinstance(identifier, str) or not identifier or identifier in seen:
            raise ValueError("invalid or duplicate transmission id")
        seen.add(identifier)
        if not isinstance(relative, str) or Path(relative).is_absolute():
            raise ValueError("audio path must be relative")
        audio = (base / relative).resolve(strict=True)
        if not audio.is_relative_to(base) or audio.suffix.lower() != ".wav":
            raise ValueError("audio path outside manifest directory or not WAV")
        if audio.stat().st_size > 32 * 1024 * 1024:
            raise ValueError("audio size limit")
        with wave.open(str(audio), "rb") as wav:
            if wav.getnchannels() != 1 or wav.getsampwidth() != 2 or wav.getcomptype() != "NONE":
                raise ValueError("audio must be mono PCM16 WAV")
            duration = round(wav.getnframes() * 1000 / wav.getframerate())
        if not 0 < duration <= 600_000:
            raise ValueError("audio duration outside 0..600 seconds")
        result.append((identifier, audio, digest(audio), duration))
    return result


def digital_silence(audio: Path) -> bool:
    """Only exact zero PCM is rejected; no unvalidated speech-energy threshold."""
    with wave.open(str(audio), "rb") as wav:
        while frames := wav.readframes(16384):
            if any(frames):
                return False
    return True


def validate_model(model_dir: Path) -> dict:
    receipt = json.loads((model_dir / "receipt.json").read_text())
    if len(receipt["revision"]) != 40 or any(c not in "0123456789abcdef" for c in receipt["revision"]) or not receipt["files"]:
        raise ValueError("invalid model receipt")
    for name, expected in receipt["files"].items():
        path = (model_dir / name).resolve(strict=True)
        if not path.is_relative_to(model_dir.resolve()) or digest(path) != expected:
            raise ValueError("model receipt digest mismatch")
    if not {"model.bin", "config.json", "tokenizer.json"}.issubset(receipt["files"]):
        raise ValueError("incomplete model receipt")
    return receipt


def verify_gpu(uuid: str) -> None:
    if not uuid.startswith("GPU-") or os.environ.get("CUDA_VISIBLE_DEVICES") != uuid:
        raise ValueError("CUDA_VISIBLE_DEVICES must equal the requested GPU UUID")
    result = subprocess.run(
        ["nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"],
        check=True, capture_output=True, text=True, timeout=10,
    )
    if result.stdout.strip().splitlines() != [uuid]:
        raise ValueError("exactly the requested GPU must be visible")


def read_completed(stream, max_bytes: int) -> dict:
    """A killed append may leave one partial tail; complete malformed rows fail closed."""
    stream.seek(0, os.SEEK_END)
    if stream.tell() > max_bytes:
        raise ValueError("output size limit")
    stream.seek(0)
    completed = {}
    while True:
        position = stream.tell()
        line = stream.readline()
        if not line:
            break
        if not line.endswith(b"\n"):
            stream.seek(position)
            stream.truncate()
            stream.flush()
            os.fsync(stream.fileno())
            break
        row = json.loads(line)
        if row.get("schema_version") != SCHEMA or row.get("status") != "ok":
            raise ValueError("invalid existing result")
        if not isinstance(row.get("text"), str) or not isinstance(row.get("words"), list):
            raise ValueError("invalid existing prediction")
        for word in row["words"]:
            if not isinstance(word.get("text"), str) or not 0 <= word["start_ms"] <= word["end_ms"] <= row["audio_duration_ms"]:
                raise ValueError("invalid existing word timestamps")
            if not 0 <= word["score"] <= 1:
                raise ValueError("invalid existing word score")
        completed[(row["transmission_id"], row["input_sha256"], row["config_sha256"])] = row
    stream.seek(0, os.SEEK_END)
    return completed


def predict(model, audio: Path, duration: int, language: str | None) -> tuple[str, str, list]:
    segments, info = model.transcribe(
        str(audio), language=language, task="transcribe", beam_size=5,
        temperature=0, word_timestamps=True, condition_on_previous_text=False,
        vad_filter=False,
    )
    text, words = [], []
    last_start = 0
    for segment in segments:
        text.append(segment.text)
        for word in segment.words or []:
            start, end, probability = word.start * 1000, word.end * 1000, word.probability
            if not all(math.isfinite(x) for x in (start, end, probability)) or not 0 <= probability <= 1:
                raise ValueError("invalid model word values")
            # Whisper may round a boundary slightly past the file; flag/clamp that explicitly.
            start, end = max(0, round(start)), max(0, round(end))
            if start < last_start or end < start:
                raise ValueError("unordered model word timestamps")
            bounded = start > duration or end > duration
            words.append({"text": word.word.strip(), "start_ms": min(start, duration),
                          "end_ms": min(end, duration), "score": probability,
                          "boundary_clamped": bounded})
            last_start = start
    return "".join(text).strip(), info.language, words


def run(args, model_factory=None, gpu_probe=verify_gpu) -> dict:
    started = time.monotonic()
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    if args.device == "cuda":
        if not args.gpu_uuid:
            raise ValueError("CUDA requires an explicit GPU UUID")
        gpu_probe(args.gpu_uuid)
    elif args.device != "cpu" or args.gpu_uuid:
        raise ValueError("CPU mode requires no GPU UUID")
    if args.cpu_threads < 1:
        raise ValueError("CPU threads must be positive")
    if args.device == "cuda" and args.cpu_threads != 4:
        raise ValueError("CUDA mode uses four CPU threads")
    receipt = validate_model(args.model_dir)
    inputs = load_inputs(args.manifest)
    runtime = {name: importlib.metadata.version(name) for name in ("faster-whisper", "ctranslate2")} if model_factory is None else {"test": "fake"}
    config = {"schema": SCHEMA, "worker_sha256": digest(Path(__file__)), "model_id": receipt["model_id"],
              "model_revision": receipt["revision"], "model_files": receipt["files"], "runtime": runtime,
              "language": args.language, "beam_size": 5, "temperature": 0, "word_timestamps": True,
              "condition_on_previous_text": False, "vad_filter": False,
              "compute_type": "int8" if args.device == "cpu" else "float16"}
    if args.device == "cpu":
        config.update(device="cpu", cpu_threads=args.cpu_threads)
    config_sha = canonical_hash(config)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    max_bytes = args.max_output_mib * 1024 * 1024
    counts = {"total": len(inputs), "processed": 0, "skipped": 0, "audio_ms": 0}
    with args.output.open("a+b") as output:
        fcntl.flock(output, fcntl.LOCK_EX | fcntl.LOCK_NB)
        completed = read_completed(output, max_bytes)
        model = None
        for identifier, audio, input_sha, duration in inputs:
            if (identifier, input_sha, config_sha) in completed:
                counts["skipped"] += 1
                continue
            if (counts["audio_ms"] + duration > args.max_audio_seconds * 1000 or
                    (args.device == "cuda" and time.monotonic() - started >= args.max_wall_seconds)):
                counts["budget_exhausted"] = True
                break
            silent = digital_silence(audio)
            if not silent and model is None:
                if model_factory is None:
                    from faster_whisper import WhisperModel
                    model_factory = WhisperModel
                model = model_factory(str(args.model_dir), device=args.device, device_index=0,
                                      compute_type=config["compute_type"], cpu_threads=args.cpu_threads, num_workers=1,
                                      local_files_only=True)
            text, language, words = ("", "und" if args.language == "auto" else args.language, []) if silent else predict(model, audio, duration, None if args.language == "auto" else args.language)
            if digest(audio) != input_sha:
                raise ValueError("input changed during inference")
            row = {"schema_version": SCHEMA, "status": "ok", "transmission_id": identifier,
                   "input_sha256": input_sha, "config_sha256": config_sha,
                   "model_id": receipt["model_id"], "model_revision": receipt["revision"],
                   "runtime_versions": runtime, "gpu_uuid": args.gpu_uuid, "language": language,
                   "text": text, "words": words, "audio_duration_ms": duration, "digital_silence": silent, "silence_reason": "all_zero_pcm" if silent else None}
            encoded = (json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
            if output.tell() + len(encoded) > max_bytes:
                raise ValueError("output size limit")
            output.write(encoded)
            output.flush()
            os.fsync(output.fileno())
            counts["processed"] += 1
            counts["audio_ms"] += duration
    counts["wall_seconds"] = round(time.monotonic() - started, 3)
    return counts


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--device", choices=("cuda", "cpu"), default="cuda")
    parser.add_argument("--gpu-uuid")
    parser.add_argument("--cpu-threads", type=int, default=4)
    parser.add_argument("--language", default="auto")
    parser.add_argument("--max-audio-seconds", type=int, default=3600)
    parser.add_argument("--max-wall-seconds", type=int, default=3600)
    parser.add_argument("--max-output-mib", type=int, default=64)
    args = parser.parse_args()
    if min(args.max_audio_seconds, args.max_wall_seconds, args.max_output_mib, args.cpu_threads) <= 0:
        parser.error("budgets must be positive")
    return args


if __name__ == "__main__":
    options = arguments()
    # The external container timeout is the final backstop; alarm also bounds model load/inference.
    signal.signal(signal.SIGALRM, lambda *_: (_ for _ in ()).throw(TimeoutError("wall budget")))
    if options.device == "cuda":
        signal.alarm(options.max_wall_seconds)
    try:
        summary = run(options)
        print(json.dumps(summary, separators=(",", ":")))
        sys.exit(75 if summary.get("budget_exhausted") else 0)
    except Exception as error:
        # Paths, IDs and model exception messages may carry private data. Keep logs aggregate-only.
        print(json.dumps({"status": "failed", "error_type": type(error).__name__}), file=sys.stderr)
        sys.exit(1)

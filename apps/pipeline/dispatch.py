"""Process an immutable replay worklist on Hera and hand completed sessions to the receiver."""
import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path, obj):
    tmp = path.with_suffix(".tmp")
    with tmp.open("w") as stream:
        json.dump(obj, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    tmp.replace(path)


def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def objects(root):
    index = json.loads((root / "raw/index.json").read_text())
    if index.get("schema_version") != 1:
        raise ValueError("unsupported worklist")
    for obj in index["objects"]:
        sha = obj["sha256"]
        if not re.fullmatch("[a-f0-9]{64}", sha):
            raise ValueError("invalid source digest")
        path = (root / obj["path"]).resolve()
        if not path.is_relative_to(root / "raw") or path.name != sha + ".dem":
            raise ValueError("object outside archive")
        yield obj, path


def hash_parts(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


# Scheduling changes do not invalidate acoustic products. This is the SHA256 of
# the deployed dispatcher before per-demo claims; bump for output semantics only.
PIPELINE_CONTENT_REVISION = "971d2e354efab33bf0a1e476c821acc4db1ab0d2cfc382b98f4a1f1287ada071"


# Products are keyed on what the extractor declares about its WAV output
# (`tf2-extract --output-revision`, held to its output by a golden test), not on
# the binary's bytes: a rebuild with unchanged output keeps every session current.
# The first declared value is the 0.3.0 binary's sha256, so products made when
# the key was that digest keep their identity. Binary digests stay in each
# product's extractor.json for provenance.
def output_revision(binary):
    result = subprocess.run([binary, "--output-revision"], check=True, capture_output=True, text=True, timeout=60)
    value = result.stdout.strip()
    if not re.fullmatch("[a-f0-9]{64}", value):
        raise ValueError("extractor declared no output revision")
    return value


def extraction_revision(output, runtime_library_sha256=None):
    # The decoder library decides decoded PCM, so a verified library is part of
    # the key; deployments without the option key on the declared output alone.
    if runtime_library_sha256 is None:
        return output
    return hash_parts("extractor-runtime-v1", output, runtime_library_sha256)


def extractor_binary(args):
    binary = shutil.which(args.extractor)
    if not binary:
        raise ValueError("extractor missing")
    return Path(binary)


def library_digest(args):
    # Opt in only when the caller has verified this is the loaded codec library.
    runtime_library = getattr(args, "extractor_runtime_library", None)
    return None if runtime_library is None else digest(runtime_library)


def revisions(args):
    extraction = extraction_revision(output_revision(extractor_binary(args)), library_digest(args))
    asr = hash_parts(extraction, digest(args.worker), digest(args.model_dir / "receipt.json"), args.language)
    if getattr(args, "device", "cuda") == "cpu":
        asr = hash_parts(asr, "cpu-int8", args.cpu_threads)
    align = None
    if args.aligner:
        align = hash_parts(digest(args.aligner), args.alignment_revision)
    return extraction, asr, hash_parts(PIPELINE_CONTENT_REVISION, asr, align)


def extract(args, obj, path, product):
    stage = product.with_suffix(".extracting")
    product.parent.mkdir(parents=True, exist_ok=True)
    if stage.exists():
        shutil.rmtree(stage)
    if path.stat().st_size != obj["bytes"]:
        raise ValueError("archive object size mismatch")
    # ASR, alignment and publication read PCM: the extractor must be built with
    # its `wav` feature (default output is undecoded Ogg/Opus without a mix).
    subprocess.run([args.extractor, "--audio", "wav", "--out", stage, path], check=True)
    data = json.loads((stage / "manifest.json").read_text())
    if data["source"]["sha256"] != obj["sha256"]:
        raise ValueError("extractor source digest mismatch")
    if data.get("audio_format") != "wav_pcm16":
        raise ValueError("extractor did not write WAV audio")
    binary = extractor_binary(args)
    declared, library = output_revision(binary), library_digest(args)
    if extraction_revision(declared, library) != product.name:
        raise ValueError("extractor or decoder library changed during the run")
    write_json(stage / "extractor.json", {"schema_version": 1, "output_revision": declared,
                                          "extractor_sha256": digest(binary), "runtime_library_sha256": library})
    stage.rename(product)


def consistent(session):
    """The session's ready record when its manifest and predictions still match it, else None."""
    ready = session / "ready.json"
    if not ready.exists():
        return None
    record = json.loads(ready.read_text())
    for name, key in (("manifest.json", "manifest_sha256"), ("predictions.jsonl", "predictions_sha256")):
        path = session / name
        if not path.is_file() or digest(path) != record[key]:
            return None
    return record


def current(session, revision):
    record = consistent(session)
    return record is not None and record.get("pipeline_revision") == revision


def session_manifest(data, product, session, obj):
    """The session's copy of a product manifest: session-relative audio paths and the listing time."""
    prefix = product.relative_to(session)
    for audio in [*data["transmissions"], data["mix"]]:
        audio["path"] = str(prefix / audio["path"])
    timestamp = obj["listing_ts"]
    data["source"]["session_at"] = dt.datetime.fromtimestamp(timestamp, dt.timezone.utc).isoformat() if timestamp is not None else None
    data["source"]["session_at_basis"] = "replay_listing_data_ts" if timestamp is not None else None
    return data


def install_file(source, target):
    # The receiver checks both digests against ready.json before importing.
    stage = target.with_suffix(".installing")
    shutil.copyfile(source, stage)
    stage.replace(target)


def process(args, obj, path, session, versions):
    extraction, asr_revision, pipeline = versions
    product = session / "products" / extraction
    if not product.exists():
        extract(args, obj, path, product)
    manifest = product / "manifest.json"
    data = json.loads(manifest.read_text())
    if data["source"]["sha256"] != obj["sha256"]:
        raise ValueError("session source mismatch")
    if data["status"] != "complete" and not data["transmissions"]:
        write_json(session / "partial.json", {"pipeline_revision": pipeline, "status": data["status"],
                                               "unsupported": data.get("unsupported")})
        return "partial"
    work = session / "asr" / asr_revision
    work.mkdir(parents=True, exist_ok=True)
    predictions = work / "asr.jsonl"
    if data["transmissions"]:
        # The worker reads only each transmission's id and path, and refuses a
        # manifest over 32 MiB. Per-transmission native detail can exceed that.
        # Its own digest is part of the ASR revision, so hand it this subset
        # instead of changing it. It must sit beside the WAVs: the worker
        # resolves audio paths against the manifest's directory.
        asr_manifest = product / "asr-input.json"
        write_json(asr_manifest, {"transmissions": [{"id": t["id"], "path": t["path"]} for t in data["transmissions"]]})
        worker_args = [sys.executable, args.worker, "--manifest", asr_manifest, "--output", predictions,
                       "--language", args.language, "--model-dir", args.model_dir]
        # The CUDA worker pinned in the deployed image predates --device and
        # --cpu-threads; the current worker defaults to the same CUDA settings.
        if args.device == "cuda":
            worker_args.extend(["--gpu-uuid", args.gpu_uuid])
        else:
            worker_args.extend(["--device", args.device, "--cpu-threads", str(args.cpu_threads)])
        try:
            subprocess.run(worker_args, check=True)
        finally:
            asr_manifest.unlink(missing_ok=True)
        if args.aligner:
            aligned = work / (pipeline + ".jsonl")
            subprocess.run([args.aligner, "--manifest", manifest, "--input", predictions,
                            "--output", aligned, "--model-dir", args.alignment_model_dir], check=True)
            predictions = aligned
    else:
        predictions.touch()
    expected = {t["id"] for t in data["transmissions"]}
    rows = [json.loads(line) for line in predictions.read_text().splitlines()]
    if expected != {r["transmission_id"] for r in rows if r["status"] == "ok"}:
        raise ValueError("incomplete transcription set")
    write_json(session / "manifest.json", session_manifest(data, product, session, obj))
    install_file(predictions, session / "predictions.jsonl")
    write_json(session / "ready.json", {
        "schema_version": 1, "pipeline_revision": pipeline, "demo_sha256": obj["sha256"],
        "manifest_sha256": digest(session / "manifest.json"), "predictions_sha256": digest(predictions),
        "extraction_status": data["status"], "transmissions": len(expected), "completed_at": utc_now(),
    })
    (session / "partial.json").unlink(missing_ok=True)
    return "ready"


@contextlib.contextmanager
def demo_claim(sessions, sha):
    # Never unlink lock files: waiters must always address the same NFS inode.
    claims = sessions / ".claims"
    claims.mkdir(exist_ok=True)
    with (claims / (sha + ".lock")).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            try:
                yield True
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)


def gpu_available():
    # Other programs may share the card: leave it alone below 10 GB free.
    result = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                            check=True, capture_output=True, text=True)
    return int(result.stdout.strip().splitlines()[0]) >= 10000


def dispatch(args):
    root = args.root.resolve()
    sessions = root / "derived/sessions"
    sessions.mkdir(parents=True, exist_ok=True)
    versions = revisions(args)
    jobs = []
    found = not args.demo
    for obj, path in objects(root):
        sha = obj["sha256"]
        if args.demo and args.demo != sha:
            continue
        found = True
        failure = sessions / ("." + sha + ".retry.json")
        jobs.append((failure.stat().st_mtime if failure.exists() else 0, obj, path, sessions / sha, failure))
    jobs.sort(key=lambda job: job[0])
    if not found:
        raise ValueError("requested demo absent from archive worklist")
    counts = {"ready": 0, "partial": 0, "failed": 0, "busy": 0, "current": 0}
    start = time.monotonic()
    for _, obj, path, session, failure in jobs:
        if time.monotonic() - start > args.max_wall_seconds:
            break
        if args.limit is not None and sum(counts[k] for k in ("ready", "partial", "failed")) >= args.limit:
            break
        with demo_claim(sessions, obj["sha256"]) as claimed:
            if not claimed:
                counts["busy"] += 1
                continue
            # Recheck under the claim; a peer may have completed since scan.
            partial = session / "partial.json"
            if current(session, versions[-1]) or (partial.exists() and json.loads(partial.read_text()).get("pipeline_revision") == versions[-1]):
                counts["current"] += 1
                continue
            if getattr(args, "defer_busy_gpu", False) and not gpu_available():
                print(json.dumps({"deferred": "gpu_busy"}), flush=True)
                break
            if shutil.disk_usage(sessions).free < args.min_free_gib * 1024**3:
                raise OSError("derived free-space reserve reached")
            began = time.monotonic()
            try:
                result = process(args, obj, path, session, versions)
                failure.unlink(missing_ok=True)
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
                result = "failed"
                _sentry_report(exc)
                write_json(failure, {"last_failure": utc_now(), "class": type(exc).__name__, "returncode": getattr(exc, "returncode", None)})
            counts[result] += 1
            print(json.dumps({"demo_sha256": obj["sha256"], "status": result,
                              "elapsed_seconds": round(time.monotonic() - began, 3)}), flush=True)
    print(json.dumps(counts), flush=True)
    return int(counts["failed"] > 0)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("--extractor", default="tf2-extract")
    p.add_argument("--extractor-runtime-library", type=Path, help="decoder library; its SHA256 is part of product identity")
    p.add_argument("--worker", type=Path, required=True)
    p.add_argument("--model-dir", type=Path, required=True)
    p.add_argument("--device", choices=("cuda", "cpu"), default="cuda")
    p.add_argument("--cpu-threads", type=int, default=4)
    p.add_argument("--gpu-uuid", default=os.environ.get("CUDA_VISIBLE_DEVICES"))
    p.add_argument("--aligner", type=Path, help="executable offline alignment wrapper")
    p.add_argument("--alignment-model-dir", type=Path)
    p.add_argument("--alignment-revision", help="immutable alignment code, environment and model revision")
    p.add_argument("--language", default="en")
    p.add_argument("--defer-busy-gpu", action="store_true", help="defer before each demo if the GPU has under 10 GB free")
    p.add_argument("--demo")
    p.add_argument("--limit", type=int)
    p.add_argument("--max-wall-seconds", type=int, default=5 * 3600)
    p.add_argument("--min-free-gib", type=int, default=32)
    args = p.parse_args()
    if args.aligner and not (args.alignment_model_dir and args.alignment_revision):
        p.error("alignment requires a pinned model and local model directory")
    if ((args.device == "cuda" and (not args.gpu_uuid or args.cpu_threads != 4)) or
            (args.device == "cpu" and (args.gpu_uuid or args.defer_busy_gpu)) or
            (args.limit is not None and args.limit < 1) or
            min(args.max_wall_seconds, args.min_free_gib, args.cpu_threads) <= 0):
        p.error("invalid device, GPU UUID, CPU threads or budgets")
    return dispatch(args)


def _sentry_report(exc):
    # Hands a caught failure to tf2_sentry when _sentry_run started it; does nothing otherwise.
    try:
        sys.modules['tf2_sentry'].report(exc)
    except Exception:
        pass


def _sentry_run(tool, main, *args):
    # Sentry and OTLP traces when tools/telemetry/tf2_sentry.py is importable and SENTRY_DSN or
    # TF2_SENTRY_OTLP_TRACES_URL is set.
    try:
        import tf2_sentry
    except Exception:  # absent, or unimportable on this host's Python
        try:
            import os, sys
            # Both popped (no short-circuit): children never get the key or the collector route.
            asked = [os.environ.pop(name, None) for name in ('SENTRY_DSN', 'TF2_SENTRY_OTLP_TRACES_URL')]
            if any(asked):  # asked for, so say once that it is off
                print('tf2_sentry: helper not importable; telemetry off', file=sys.stderr, flush=True)
        except Exception:
            pass
        return main(*args)
    return tf2_sentry.run(tool, main, *args)


if __name__ == "__main__":
    _sentry_run('pipeline-dispatch', lambda: sys.exit(main()))

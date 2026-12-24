"""Explicit one-time acquisition. Inference never contacts the network."""
import argparse
import hashlib
import json
import os
from pathlib import Path

MODEL_ID = "onnx-community/wav2vec2-base-960h-ONNX"
MODEL_REVISION = "729c1a6730fb549c20a1c73a3d3f96f11020225e"
FILES = ["config.json", "preprocessor_config.json", "vocab.json", "onnx/model.onnx"]
CAP_BYTES = 2 * 1024**3


def acquire(root):
    root = Path(root)
    os.environ["HF_HOME"] = str(root / ".hf")
    os.environ["HF_XET_CACHE"] = str(root / ".hf" / "xet")
    from huggingface_hub import hf_hub_download
    root.mkdir(parents=True, exist_ok=True)
    if sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) > CAP_BYTES:
        raise RuntimeError("Alignment model cache exceeds 2 GiB cap")
    receipt = {"model_id": MODEL_ID, "revision": MODEL_REVISION,
               "license": "apache-2.0 (facebook/wav2vec2-base-960h)", "files": {}}
    for name in FILES:
        path = Path(hf_hub_download(MODEL_ID, name, revision=MODEL_REVISION, local_dir=root))
        with path.open("rb") as handle:
            checksum = hashlib.file_digest(handle, "sha256").hexdigest()
        receipt["files"][name] = {"bytes": path.stat().st_size, "sha256": checksum}
    if sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) > CAP_BYTES:
        raise RuntimeError("Alignment model cache exceeds 2 GiB cap after download")
    (root / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", type=Path, required=True)
    acquire(parser.parse_args().model_dir)

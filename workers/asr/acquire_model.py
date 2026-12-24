#!/usr/bin/env python3
"""Download only public model artifacts; never mount voice during setup."""
import argparse
import hashlib
import json
from pathlib import Path
import urllib.request

p = argparse.ArgumentParser()
p.add_argument('--destination', type=Path, required=True)
p.add_argument('--revision', required=True)
a = p.parse_args()
if len(a.revision) != 40 or any(c not in '0123456789abcdef' for c in a.revision):
    p.error('revision must be a full commit SHA')
root = a.destination
root.mkdir(parents=True, exist_ok=True)
model = 'Systran/faster-whisper-large-v3'
names = ['config.json', 'model.bin', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json']
files = {}
try:
    for name in names:
        target = root / name
        partial = root / (name + '.partial')
        try:
            total = 0
            with urllib.request.urlopen(f'https://huggingface.co/{model}/resolve/{a.revision}/{name}', timeout=120) as src, partial.open('wb') as out:
                while block := src.read(1024 * 1024):
                    total += len(block)
                    if total > 4 * 1024**3:
                        raise ValueError('artifact cap')
                    out.write(block)
            partial.replace(target)
        finally:
            partial.unlink(missing_ok=True)
        h = hashlib.sha256()
        with target.open('rb') as src:
            for block in iter(lambda: src.read(1024 * 1024), b''):
                h.update(block)
        files[name] = h.hexdigest()
    receipt = {'model_id': model, 'revision': a.revision, 'files': files,
               'size_bytes': sum((root / name).stat().st_size for name in names)}
    (root / 'receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps({'revision': a.revision, 'size_bytes': receipt['size_bytes']}))
except Exception as error:
    print(json.dumps({'status': 'failed', 'error_type': type(error).__name__}))
    raise SystemExit(1)

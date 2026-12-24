"""Bounded private authored-chat canary; receipts contain only digests/counts.

Never schedules work or writes the archive. Temporary sidecars live outside Git.
"""
import argparse
import collections
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import tempfile
import time

from dispatch import sha256, worklist


def selection(objects, limit):
    """Original five, size extremes, index quantiles, then digest order."""
    if not objects:
        return []
    order = list(range(min(5, len(objects))))
    by_size = sorted(range(len(objects)), key=lambda i: objects[i][0]['bytes'])
    order += by_size[:4] + by_size[-4:]
    order += [round(i * (len(objects) - 1) / 23) for i in range(24)]
    order += sorted(range(len(objects)), key=lambda i: objects[i][0]['sha256'])
    seen = set()
    chosen = []
    for index in order:
        digest = objects[index][0]['sha256']
        if digest in seen:
            continue
        seen.add(digest)
        chosen.append(objects[index])
        if len(chosen) == limit:
            break
    return chosen


def sample(binary, revision, obj, source, timeout):
    if source.stat().st_size != obj['bytes']:
        return {'demo_sha256': obj['sha256'], 'status': 'source_size_mismatch'}
    with tempfile.TemporaryDirectory(prefix='tf2-chat-canary-', dir='/tmp') as folder:
        output = Path(folder) / 'chat.json'
        try:
            result = subprocess.run([str(binary), str(source), '--output', str(output),
                                     '--parser-revision', revision, '--expected-sha256', obj['sha256'],
                                     '--stats'], capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            return {'demo_sha256': obj['sha256'], 'status': 'timeout'}
        if result.returncode:
            # Never copy native stderr: parser errors could include source content.
            return {'demo_sha256': obj['sha256'], 'status': 'extractor_failed',
                    'exit_code': result.returncode}
        stats = json.loads(result.stderr)
        if (set(stats) != {'demo_sha256', 'parser_revision', 'counts', 'duplicates', 'emitted'}
                or stats['demo_sha256'] != obj['sha256'] or stats['parser_revision'] != revision
                or not isinstance(stats['counts'], dict)
                or any(not isinstance(k, str) or not k.isascii() or not all(c.islower() or c.isdigit() or c == '_' for c in k)
                       or type(v) is not int or v < 0 for k, v in stats['counts'].items())
                or type(stats['emitted']) is not int or type(stats['duplicates']) is not int):
            raise ValueError('invalid aggregate diagnostics')
        # Do not retain or report any row values, handles, identities or text.
        with output.open() as stream:
            sidecar = json.load(stream)
        if (sidecar.get('demo_sha256') != obj['sha256'] or sidecar.get('parser_revision') != revision
                or len(sidecar['entries']) != stats['emitted']):
            raise ValueError('sidecar/diagnostics mismatch')
        return {'demo_sha256': obj['sha256'], 'status': 'checked',
                'bytes': obj['bytes'], 'counts': stats['counts'],
                'duplicates': stats['duplicates'], 'emitted': stats['emitted']}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('root', type=Path)
    p.add_argument('--extractor', type=Path, required=True)
    p.add_argument('--receipt', type=Path, required=True)
    p.add_argument('--limit', type=int, default=32)
    p.add_argument('--per-demo-seconds', type=int, default=240)
    p.add_argument('--max-wall-seconds', type=int, default=1800)
    a = p.parse_args()
    if not 5 <= a.limit <= 64 or not 0 < a.per_demo_seconds <= 600 or not 0 < a.max_wall_seconds <= 3600:
        p.error('sample limits out of bounds')
    if a.receipt.exists():
        p.error('receipt already exists')
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    cap = 1536 * 1024**2
    resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
    os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
    os.nice(15)
    root = a.root.resolve()
    binary = a.extractor.resolve(strict=True)
    revision = sha256(binary)
    index_digest = sha256(root / 'raw/index.json')
    objects = list(worklist(root))
    if index_digest != sha256(root / 'raw/index.json'):
        raise ValueError('archive index changed during selection')
    chosen = selection(objects, a.limit)
    started = time.monotonic()
    rows = []
    for obj, source in chosen:
        remaining = a.max_wall_seconds - (time.monotonic() - started)
        if remaining <= 0:
            break
        if sha256(binary) != revision:
            raise ValueError('extractor changed during canary')
        row = sample(binary, revision, obj, source, min(remaining, a.per_demo_seconds))
        if sha256(binary) != revision:
            raise ValueError('extractor changed during canary')
        rows.append(row)
        print(json.dumps(row), flush=True)
    totals = collections.Counter()
    for row in rows:
        totals.update(row.get('counts', {}))
    receipt = {'schema_version': 1, 'parser_revision': revision,
               'index_sha256': index_digest,
               'selection': 'original-five-size-extremes-index-quantiles-digest-v1',
               'selected': len(chosen), 'checked': sum(r['status'] == 'checked' for r in rows),
               'emitted': sum(r.get('emitted', 0) for r in rows),
               'counts': dict(totals), 'demos': rows}
    # Create only after completing the bounded run; never overwrite a receipt.
    descriptor = os.open(a.receipt, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        json.dump(receipt, stream)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    print(json.dumps({k: v for k, v in receipt.items() if k != 'demos'}), flush=True)
    return int(receipt['checked'] != len(chosen))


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


if __name__ == '__main__':
    _sentry_run('gameplay-chat-pilot', lambda: sys.exit(main()))

"""Explicit FastDL recovery/acquisition using an existing immutable listing snapshot.

Never run alongside the archive downloader. Uses its archive-wide .fetch.lock.
No discovery, case guessing, BSP expansion, or automatic network activity.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import quote, unquote, urlsplit, urlunsplit

from verify import atomic_json, utc


def resolve_names(listing, requested):
    result = []
    for name in requested:
        if name in listing:
            selected = name
        else:
            candidates = [candidate for candidate in listing if candidate.casefold() == name.casefold()]
            if len(candidates) != 1:
                raise ValueError('no unique exact/listed-case variant for ' + name)
            selected = candidates[0]
        if selected not in result:
            result.append(selected)
    return result


def safe_url(value, base_url):
    parts, base = urlsplit(value), urlsplit(base_url)
    if (parts.scheme != 'https' or parts.netloc != base.netloc or parts.username or parts.password
            or parts.query or parts.fragment or not unquote(parts.path).startswith(base.path)):
        raise ValueError('URL outside configured HTTPS listing origin/path')
    relative = unquote(parts.path)[len(base.path):]
    if relative in ('.', '..') or not re.fullmatch(r'[A-Za-z0-9_.+() -]+', relative):
        raise ValueError('URL must name a single listed file')
    return urlunsplit((parts.scheme, parts.netloc, quote(unquote(parts.path), safe='/'), '', ''))


def acquire(root, name, url, max_bytes, transport_url=None):
    if name in ('.', '..') or not re.fullmatch(r'[A-Za-z0-9_.+() -]+', name):
        raise ValueError('unsafe filename')
    objects, receipts = root / 'fastdl', root / 'receipts'
    objects.mkdir(exist_ok=True)
    receipts.mkdir(exist_ok=True)
    dest, partial = objects / name, objects / (name + '.part')
    receipt_path = receipts / (name + '.json')
    if dest.exists():
        with dest.open('rb') as stream:
            sha = hashlib.file_digest(stream, 'sha256').hexdigest()
        if receipt_path.exists():
            saved = json.loads(receipt_path.read_text())
            if saved.get('sha256') == sha and saved.get('bytes') == dest.stat().st_size and saved.get('source') == url:
                return 'cached'
        # Never overwrite an archived object, including classified non-BSP junk.
        raise ValueError('existing object without matching receipt; retain for review')
    if shutil.disk_usage(root).free < max_bytes + 1024**3:
        raise ValueError('insufficient space for bounded transfer')
    common = ['curl', '--silent', '--show-error', '--fail', '--proto', '=https',
              '--connect-timeout', '12', '--max-time', '1800', '--speed-time', '90',
              '--speed-limit', '1024', '--retry', '5', '--retry-delay', '2',
              '--max-filesize', str(max_bytes), '--write-out', '%{http_code}', '--output', str(partial)]
    resumed = partial.exists() and partial.stat().st_size > 0
    command = common + (['--continue-at', '-'] if resumed else []) + [transport_url or url]
    done = subprocess.run(command, capture_output=True, text=True)
    http = done.stdout[-3:]
    if resumed and (done.returncode == 33 or http == '416'):
        # Full retry only for a rejected/ignored Range. Keep the old bytes for diagnosis.
        rejected = partial.with_name(partial.name + '.range-rejected')
        if rejected.exists():
            raise ValueError('previous rejected range retained; explicit operator review required')
        partial.rename(rejected)
        done = subprocess.run(common + [transport_url or url], capture_output=True, text=True)
        http = done.stdout[-3:]
    if done.returncode or http not in ('200', '206'):
        raise ValueError(f'curl exit={done.returncode}, HTTP={http}; partial retained; 404 requires refreshed exact listing, never guessed alias')
    size = partial.stat().st_size
    if not size or size > max_bytes:
        raise ValueError('empty/oversize transfer retained as partial')
    with partial.open('rb') as stream:
        sha = hashlib.file_digest(stream, 'sha256').hexdigest()
    # Preserve all payload types; offline verifier handles CRC and classification.
    partial.rename(dest)
    atomic_json(receipt_path, {'filename': name, 'source': url, 'bytes': size,
                              'sha256': sha, 'downloaded_utc': utc(), 'http_status': int(http)})
    return 'downloaded'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--base-url', required=True)
    parser.add_argument('--name', action='append', required=True, help='exact listing entry or unique case variant; repeat explicitly')
    parser.add_argument('--max-file-bytes', type=int, default=1024**3)
    args = parser.parse_args()
    os.umask(0o027)
    listing = json.loads((args.archive / 'listing.json').read_text())
    names = resolve_names(listing, args.name)
    with (args.archive / '.fetch.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for name in names:
            url = safe_url(listing[name], args.base_url)
            print(json.dumps({'filename': name, 'status': acquire(args.archive, name, listing[name], args.max_file_bytes, url)}), flush=True)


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
    _sentry_run('map-archive-fetch', main)

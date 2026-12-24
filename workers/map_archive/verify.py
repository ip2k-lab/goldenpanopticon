"""Offline, single-BSP-at-a-time FastDL integrity and ServerInfo evidence index."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import tempfile
import time

ALGORITHM = 'source_lumps_1_63_md5_empirical'
REVISION = 'map-library-v5'
HEADER_SIZE = 8 + 64 * 16 + 4
CHUNK = 1024 * 1024


def utc():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.' + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(value, out, indent=2, sort_keys=True)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def fingerprint(path):
    st = path.stat()
    return {'bytes': st.st_size, 'mtime_ns': st.st_mtime_ns}


def digest_slice(stream, offset, length, digest):
    stream.seek(offset)
    while length:
        chunk = stream.read(min(CHUNK, length))
        if not chunk:
            raise ValueError('truncated lump')
        digest.update(chunk)
        length -= len(chunk)


class BspDirectoryError(ValueError):
    def __init__(self, errors, evidence):
        super().__init__('; '.join(errors))
        self.evidence = evidence


def inspect_bsp(stream, size):
    stream.seek(0)
    header = stream.read(HEADER_SIZE)
    if header[:4] != b'VBSP':
        return {'classification': 'zip_archive' if header[:2] == b'PK' else 'non_bsp',
                'signature_hex': header[:16].hex(), 'bsp_valid': False}
    if len(header) != HEADER_SIZE:
        raise ValueError('truncated BSP header')
    version = struct.unpack_from('<i', header, 4)[0]
    lumps, errors, invalid_indices = [], [], set()
    for index in range(64):
        offset, length, lump_version, fourcc = struct.unpack_from('<4i', header, 8 + index * 16)
        if offset < 0 or length < 0 or offset + length > size:
            errors.append(f'lump {index} outside file (offset={offset}, length={length}, bsp_bytes={size})')
            invalid_indices.add(index)
        if length and offset < HEADER_SIZE:
            errors.append(f'lump {index} overlaps header')
            invalid_indices.add(index)
        lumps.append({'index': index, 'offset': offset, 'length': length,
                      'version': lump_version, 'fourcc_hex': struct.pack('<i', fourcc).hex()})
    unhashable_indices = invalid_indices.copy()
    ordered = sorted((l['offset'], l['offset'] + l['length'], l['index'])
                     for l in lumps if l['length'])
    aliases = []
    for previous, current in zip(ordered, ordered[1:]):
        if current[:2] == previous[:2]:
            aliases.append([previous[2], current[2]])
        elif current[0] < previous[1]:
            errors.append(f'overlapping lumps {previous[2]}/{current[2]}')
            invalid_indices.update((previous[2], current[2]))
    result = {'classification': 'bsp', 'bsp_valid': not errors, 'bsp_version': version,
              'map_revision': struct.unpack_from('<i', header, HEADER_SIZE - 4)[0],
              'bsp_bytes': size, 'lumps': lumps, 'identical_lump_aliases': aliases, 'entity_lump_authenticated': False,
              'geometry_hash_valid': not (unhashable_indices - {0}),
              'geometry_directory_valid': not (invalid_indices - {0}),
              'validation_scope': 'outer bzip2 CRC, VBSP header, directory bounds/nonoverlap except identical aliases; raw lump bytes; no semantic or inner LZMA validation'}
    stream.seek(0)
    result['bsp_sha256'] = hashlib.file_digest(stream, 'sha256').hexdigest()
    if result['geometry_hash_valid']:
        geometry = hashlib.md5(usedforsecurity=False)
        for lump in lumps[1:]:
            digest_slice(stream, lump['offset'], lump['length'], geometry)
        result.update(map_hash_hex=geometry.hexdigest(), map_hash_algorithm=ALGORITHM)
    if 0 not in invalid_indices:
        entity = hashlib.sha256()
        digest_slice(stream, lumps[0]['offset'], lumps[0]['length'], entity)
        result['entity_lump_sha256'] = entity.hexdigest()
    if errors:
        result['classification'] = 'invalid_bsp'
        raise BspDirectoryError(errors, result)
    return result


def verify_file(path, acquisition, scratch, max_bsp_bytes):
    before = fingerprint(path)
    with path.open('rb') as src:
        sha = hashlib.file_digest(src, 'sha256').hexdigest()
    if acquisition.get('bytes') != before['bytes'] or acquisition.get('sha256') != sha:
        raise ValueError('acquisition receipt size/SHA256 mismatch')
    result = {'filename': path.name, 'source': acquisition['source'],
              'compressed_sha256': sha, 'compressed_bytes': before['bytes'],
              'fingerprint': before, 'verified_utc': utc(), 'verifier_revision': REVISION}
    if path.name == 'maps.txt':
        result.update(classification='listing_metadata', bsp_valid=False)
    else:
        with tempfile.TemporaryFile(dir=scratch) as raw, tempfile.TemporaryFile(dir=scratch) as err:
            if path.name.lower().endswith('.bz2'):
                proc = subprocess.Popen(['bzip2', '--decompress', '--stdout', '--', str(path)],
                                        stdout=subprocess.PIPE, stderr=err)
                size = 0
                try:
                    while True:
                        chunk = proc.stdout.read(CHUNK)
                        if not chunk:
                            break
                        size += len(chunk)
                        if size > max_bsp_bytes:
                            raise ValueError('decompressed file exceeds configured cap')
                        raw.write(chunk)
                    code = proc.wait()
                    err.seek(0)
                    warning = err.read(4096).decode('utf-8', 'replace')
                    # bzip2 can return 0 while warning about trailing garbage.
                    if code or warning:
                        raise ValueError('bzip2 CRC/stream error: ' + warning[:500])
                finally:
                    if proc.poll() is None:
                        proc.kill()
                    proc.wait()
                    proc.stdout.close()
                result['compressed_stream_crc_valid'] = True
            else:
                size = 0
                with path.open('rb') as src:
                    while chunk := src.read(CHUNK):
                        size += len(chunk)
                        if size > max_bsp_bytes:
                            raise ValueError('raw file exceeds configured cap')
                        raw.write(chunk)
                result['compressed_stream_crc_valid'] = None
            raw.flush()
            try:
                result.update(inspect_bsp(raw, size))
            except BspDirectoryError as exc:
                exc.evidence.update(result)
                raise
            result['decompressed_bytes'] = size
    if before != fingerprint(path):
        raise ValueError('source changed during verification')
    return result


def recording_evidence(sessions, assets):
    """Read immutable byte snapshots; emit only map identities, never events/players."""
    by_hash = {}
    by_name = {}
    for asset in assets:
        if asset.get('bsp_valid') or asset.get('geometry_hash_valid'):
            by_hash.setdefault(asset['map_hash_hex'], []).append(asset['filename'])
            name = re.sub(r'(?i)(\.bsp)?\.bz2$|\.bsp$', '', asset['filename'])
            by_name.setdefault(name.casefold(), set()).add(asset['map_hash_hex'])
    pairs = {}
    missing_hash = set()
    snapshots = []
    errors = 0
    sidecars = sorted(Path(sessions).glob('*/gameplay.json')) if sessions else []
    for path in sidecars:
        try:
            raw = path.read_bytes()
            gameplay = json.loads(raw)
            observations = gameplay.get('map_observations', [])
            snapshots.append({'demo_sha256': path.parent.name,
                              'gameplay_sha256': hashlib.sha256(raw).hexdigest()})
            if not observations:
                missing_hash.add(str(gameplay.get('map', '')))
            for obs in observations:
                name, value = obs.get('map'), obs.get('map_hash_hex')
                if not isinstance(name, str) or not isinstance(value, str) or not re.fullmatch('[0-9a-fA-F]{32}', value) or obs.get('map_hash_basis') != 'server_info_opaque_16_bytes':
                    missing_hash.add(str(name))
                    continue
                pair = (name, value.lower())
                pairs[pair] = pairs.get(pair, 0) + 1
        except (OSError, ValueError, TypeError, AttributeError):
            errors += 1
    rows = []
    for (name, value), count in sorted(pairs.items()):
        matches = by_hash.get(value, [])
        status = 'matched' if matches else ('name_present_hash_mismatch' if name.casefold() in by_name else 'missing_asset')
        rows.append({'map': name, 'map_hash_hex': value, 'observations': count,
                     'status': status, 'matching_files': matches})
    name_hashes = {}
    for name, value in pairs:
        name_hashes.setdefault(name, set()).add(value)
    session_dirs = [p for p in Path(sessions).iterdir() if p.is_dir() and re.fullmatch('[0-9a-fA-F]{64}', p.name)] if sessions else []
    return {'snapshot_utc': utc(), 'session_directories_seen': len(session_dirs),
            'sessions_without_gameplay': sum(not (p / 'gameplay.json').is_file() for p in session_dirs),
            'sidecars_seen': len(sidecars), 'sidecars_read': len(snapshots),
            'read_errors': errors, 'distinct_maps': len(name_hashes), 'distinct_map_hash_pairs': len(rows),
            'matched_pairs': sum(r['status'] == 'matched' for r in rows),
            'distinct_matched_maps': len({r['map'] for r in rows if r['status'] == 'matched'}),
            'distinct_unmatched_maps': len({r['map'] for r in rows if r['status'] != 'matched'}),
            'missing_asset_pairs': sum(r['status'] == 'missing_asset' for r in rows),
            'name_present_hash_mismatch_pairs': sum(r['status'] == 'name_present_hash_mismatch' for r in rows),
            'maps_with_multiple_recorded_hashes': sum(len(v) > 1 for v in name_hashes.values()),
            'maps_without_usable_hash': sorted(missing_hash), 'pairs': rows, 'snapshots': snapshots,
            'match_rule': ALGORITHM + '; match by hash only; multiple files may have identical geometry; entities unauthenticated'}


def pass_once(args):
    listing_raw = (args.archive / 'listing.json').read_bytes()
    listing = json.loads(listing_raw)
    receipts = args.output / 'receipts'
    receipts.mkdir(exist_ok=True)
    assets, pending, errors, invalid_assets = [], [], {}, []
    for name, url in listing.items():
        if name in ('.', '..') or not re.fullmatch(r'[A-Za-z0-9_.+() -]+', name):
            errors[name] = 'unsafe listing filename'
            continue
        path = args.archive / 'fastdl' / name
        source_receipt = args.archive / 'receipts' / (name + '.json')
        if not path.is_file() or not source_receipt.is_file():
            pending.append(name)
            continue
        target = receipts / (name + '.json')
        try:
            acquisition = json.loads(source_receipt.read_text())
            if acquisition['source'] != url:
                raise ValueError('source URL differs from listing')
            invalid_target = receipts / (name + '.invalid.json')
            invalid = json.loads(invalid_target.read_text()) if invalid_target.exists() else {}
            if (invalid.get('fingerprint') == fingerprint(path) and invalid.get('verifier_revision') == REVISION
                    and invalid.get('compressed_sha256') == acquisition.get('sha256') and invalid.get('source') == url):
                errors[name] = invalid['validation_error']
                invalid_assets.append(invalid)
                continue
            cached = json.loads(target.read_text()) if target.exists() else {}
            if (cached.get('fingerprint') == fingerprint(path) and cached.get('verifier_revision') == REVISION
                    and cached.get('compressed_sha256') == acquisition.get('sha256') and cached.get('source') == url):
                result = cached
            else:
                result = verify_file(path, acquisition, args.scratch, args.max_bsp_bytes)
                atomic_json(target, result)
                invalid_target.unlink(missing_ok=True)
            assets.append(result)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
            errors[name] = str(exc)
            # Preserve audit evidence even when the hosted object is malformed.
            # These receipts are never eligible for the successful validation cache.
            if isinstance(exc, ValueError) and ('lump' in str(exc) or 'BSP header' in str(exc) or 'bzip2 CRC/stream error' in str(exc)):
                before = fingerprint(path)
                with path.open('rb') as stream:
                    sha = hashlib.file_digest(stream, 'sha256').hexdigest()
                if before == fingerprint(path) and acquisition.get('sha256') == sha and acquisition.get('bytes') == before['bytes']:
                    invalid = {
                        'filename': name, 'source': url, 'compressed_sha256': sha,
                        'compressed_bytes': before['bytes'], 'fingerprint': before,
                        'classification': 'invalid_compressed_stream' if 'bzip2 CRC' in str(exc) else 'invalid_bsp',
                        'compressed_stream_crc_valid': False if 'bzip2 CRC' in str(exc) else True,
                        'bsp_valid': False, 'validation_error': str(exc), 'verified_utc': utc(),
                        'verifier_revision': REVISION}
                    if isinstance(exc, BspDirectoryError):
                        invalid.update(exc.evidence)
                        invalid['validation_error'] = str(exc)
                    atomic_json(receipts / (name + '.invalid.json'), invalid)
                    invalid_assets.append(invalid)
        # Publish incremental progress without waiting for the entire library.
        atomic_json(args.output / 'progress.json', {'utc': utc(), 'listed': len(listing),
                    'verified': len(assets), 'pending_seen': len(pending), 'errors': errors,
                    'last_filename': name})
    evidence = recording_evidence(args.sessions, assets + invalid_assets)
    atomic_json(args.output / 'recording-matches.json', evidence)
    audited = assets + invalid_assets
    report = {'schema_version': 1, 'verifier_revision': REVISION, 'updated_utc': utc(),
              'listing_sha256': hashlib.sha256(listing_raw).hexdigest(),
              'listed': len(listing), 'verified': len(assets), 'valid_bsps': sum(a.get('bsp_valid', False) for a in assets),
              'classified_non_bsp': [a['filename'] for a in assets if not a.get('bsp_valid')],
              'pending': pending, 'errors': errors, 'complete': not pending and not errors,
              'audit_complete': not pending and len(assets) + len(invalid_assets) == len(listing),
              'invalid_assets': invalid_assets,
              'compressed_total_bytes': sum(a['compressed_bytes'] for a in audited),
              'crc_valid_streams': sum(a.get('compressed_stream_crc_valid') is True for a in audited),
              'crc_invalid_streams': sum(a.get('compressed_stream_crc_valid') is False for a in audited),
              'distinct_geometry_hashes': len({a['map_hash_hex'] for a in audited if a.get('geometry_hash_valid') or a.get('bsp_valid')}),
              'assets': assets, 'recordings': {k: v for k, v in evidence.items() if k not in ('pairs', 'snapshots')}}
    atomic_json(args.output / 'index.json', report)
    print(json.dumps({k: v for k, v in report.items() if k not in ('assets', 'invalid_assets', 'pending', 'errors', 'recordings')}), flush=True)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--scratch', type=Path, required=True)
    parser.add_argument('--sessions', type=Path)
    parser.add_argument('--watch-seconds', type=int, default=0)
    parser.add_argument('--poll-seconds', type=int, default=30)
    parser.add_argument('--max-bsp-bytes', type=int, default=2 * 1024**3)
    args = parser.parse_args()
    os.umask(0o027)
    args.output.mkdir(parents=True, exist_ok=True)
    args.scratch.mkdir(parents=True, exist_ok=True)
    with (args.output / '.verify.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deadline = time.monotonic() + args.watch_seconds
        while True:
            result = pass_once(args)
            if result['complete']:
                return
            if result['audit_complete']:
                raise SystemExit(2)
            if time.monotonic() >= deadline:
                raise SystemExit(1)
            time.sleep(max(1, min(args.poll_seconds, deadline - time.monotonic())))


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
    _sentry_run('map-archive-verify', main)

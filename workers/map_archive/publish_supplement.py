"""Publish verified supplemental maps without modifying the audited baseline index."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile

from verify import atomic_json


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def publish(archive, stage, index_name):
    archive, stage = Path(archive), Path(stage)
    if Path(index_name).name != index_name or not index_name.endswith('.json') or index_name == 'index.json':
        raise ValueError('supplement index must be a distinct plain JSON filename')
    baseline_path = archive / 'verification/index.json'
    output = archive / 'verification' / index_name
    with (archive / '.fetch.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        baseline = json.loads(baseline_path.read_bytes())
        supplemental = json.loads((stage / 'verified.json').read_bytes())['assets']
        recorded = set()
        for directory in (archive.parent / 'derived/sessions').iterdir():
            if len(directory.name) != 64 or not (directory / 'manifest.json').is_file() or not (directory / 'gameplay.json').is_file():
                continue
            gameplay = json.loads((directory / 'gameplay.json').read_bytes())
            manifest = json.loads((directory / 'manifest.json').read_bytes())
            if (gameplay['source']['sha256'] != directory.name or manifest['source']['sha256'] != directory.name
                    or gameplay.get('map') != manifest['source'].get('map')):
                continue
            observations = gameplay.get('map_observations', [])
            if observations and all(o.get('map') == gameplay['map'] and o.get('map_hash_basis') == 'server_info_opaque_16_bytes' for o in observations):
                hashes = {o.get('map_hash_hex') for o in observations}
                if len(hashes) == 1:
                    recorded.add(next(iter(hashes)))
        if not supplemental:
            raise ValueError('no verified supplemental maps')
        names = set()
        for entry in supplemental:
            name = entry['filename']
            if Path(name).name != name or not name.endswith('.bsp.bz2') or name in names:
                raise ValueError('unsafe or duplicate supplemental filename')
            names.add(name)
            if any(item.get('filename') == name for item in baseline['assets'] + baseline.get('invalid_assets', [])):
                raise ValueError('supplement collides with baseline')
            if (entry.get('classification') != 'bsp' or entry.get('bsp_valid') is not True
                    or entry.get('geometry_directory_valid') is not True
                    or entry.get('compressed_stream_crc_valid') is not True
                    or entry.get('map_hash_hex') not in recorded):
                raise ValueError('unverified supplemental receipt')
            source = stage / 'fastdl' / name
            if source.is_symlink() or not source.is_file() or source.stat().st_size != entry['compressed_bytes'] or digest(source) != entry['compressed_sha256']:
                raise ValueError('supplement source checksum mismatch')
        combined = dict(baseline)
        combined['assets'] = baseline['assets'] + supplemental
        combined['supplement'] = {'baseline_sha256': digest(baseline_path), 'assets': len(supplemental)}
        if output.exists() and json.loads(output.read_bytes()) != combined:
            raise ValueError('existing supplemental index differs; choose a new filename')
        # Preflight all destinations before making any asset visible.
        for entry in supplemental:
            source, target = stage / 'fastdl' / entry['filename'], archive / 'fastdl' / entry['filename']
            if target.exists():
                if target.is_symlink() or target.stat().st_size != entry['compressed_bytes'] or digest(target) != entry['compressed_sha256']:
                    raise ValueError('supplement destination collision')
        for entry in supplemental:
            source, target = stage / 'fastdl' / entry['filename'], archive / 'fastdl' / entry['filename']
            if not target.exists():
                fd, temporary = tempfile.mkstemp(prefix='.supplement-', dir=target.parent)
                try:
                    with os.fdopen(fd, 'wb') as out, source.open('rb') as src:
                        shutil.copyfileobj(src, out, 1024 * 1024)
                        out.flush()
                        os.fsync(out.fileno())
                    if digest(Path(temporary)) != entry['compressed_sha256']:
                        raise ValueError('supplement copy checksum mismatch')
                    directory = target.parent.stat()
                    os.chown(temporary, directory.st_uid, directory.st_gid)
                    os.chmod(temporary, 0o640)
                    os.link(temporary, target)
                finally:
                    Path(temporary).unlink(missing_ok=True)
        if not output.exists():
            atomic_json(output, combined)
            directory = output.parent.stat()
            os.chown(output, directory.st_uid, directory.st_gid)
            os.chmod(output, 0o640)
        return len(supplemental)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', required=True)
    parser.add_argument('--stage', required=True)
    parser.add_argument('--index-name', required=True)
    args = parser.parse_args()
    print(json.dumps({'published_assets': publish(args.archive, args.stage, args.index_name)}))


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
    _sentry_run('map-archive-publish', main)

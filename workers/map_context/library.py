"""Offline adapter for verified compressed map-library receipts, one BSP at a time."""
import bz2
from contextlib import contextmanager, redirect_stdout
import hashlib
import json
from pathlib import Path
import struct
import sys

from .assets import ALGORITHM, MAX_BSP, bounded_read, inspect_bsp, map_name, sha256
from .geometry import World

# This offline path reads previously verified local assets, not downloads.
# Expanded BSP and inner-lump limits remain unchanged.
MAX_LIBRARY_COMPRESSED = 128 * 1024 * 1024
# Only current verifier receipts authorize geometry; originals can be reverified.
REQUIRED_VERIFIER_REVISION = 'map-library-v5'


class Unavailable(ValueError):
    """A typed abstention, distinct from an interrupted or failed data write."""


def receipts(path):
    path = Path(path)
    if path.is_file():
        index = json.loads(bounded_read(path, 32 * 1024 * 1024))
        values = index['assets'] + index.get('invalid_assets', [])
    elif path.is_dir():
        values = [json.loads(bounded_read(p, 256 * 1024)) for p in sorted(path.glob('*.json'))]
    else:
        raise Unavailable('library_receipts_missing')
    # A newer invalid receipt supersedes an older successful one for that file.
    latest = {}
    for value in values:
        name = value.get('filename')
        if not isinstance(name, str) or Path(name).name != name or not name.endswith('.bsp.bz2'):
            continue
        map_name(name[:-8])
        if name not in latest or value.get('verified_utc', '') >= latest[name].get('verified_utc', ''):
            latest[name] = value
    return latest


def choose(library, name, expected):
    map_name(name)
    candidates = [entry for entry in library.values() if entry.get('map_hash_hex') == expected
                  and entry.get('map_hash_algorithm') == ALGORITHM
                  and entry.get('verifier_revision') == REQUIRED_VERIFIER_REVISION]
    if not candidates:
        raise Unavailable('library_geometry_missing')
    candidates = [r for r in candidates if r.get('bsp_valid') is True
                  and r.get('geometry_directory_valid') is not False
                  and r.get('classification') == 'bsp' and r.get('compressed_stream_crc_valid') is True]
    if not candidates:
        raise Unavailable('library_geometry_rejected')
    exact = [r for r in candidates if r['filename'].casefold() == (name + '.bsp.bz2').casefold()]
    if exact:
        candidates = exact
    elif len({r.get('entity_lump_sha256') for r in candidates}) > 1:
        raise Unavailable('library_entities_ambiguous')
    return sorted(candidates, key=lambda r: r['filename'])[0]


def receipt_digest(receipt):
    # Do not rerun solely because a verifier refreshed its timestamp.
    return sha256(json.dumps({key: receipt.get(key) for key in (
        'filename', 'compressed_sha256', 'compressed_bytes', 'bsp_sha256', 'bsp_bytes',
        'map_hash_hex', 'map_hash_algorithm', 'entity_lump_sha256', 'bsp_version',
        'map_revision', 'bsp_valid', 'geometry_directory_valid', 'verifier_revision'
    )}, sort_keys=True, separators=(',', ':'), allow_nan=False).encode())


def verify_compressed(receipt, compressed_root):
    if not 0 < receipt['compressed_bytes'] <= MAX_LIBRARY_COMPRESSED or not 0 < receipt['bsp_bytes'] <= MAX_BSP:
        raise Unavailable('asset_budget_exceeded')
    root = Path(compressed_root).resolve()
    path = (root / receipt['filename']).resolve()
    if not path.is_relative_to(root):
        raise ValueError('compressed asset escapes library')
    digest, size = hashlib.sha256(), 0
    with path.open('rb') as stream:
        while block := stream.read(64 * 1024):
            size += len(block)
            if size > receipt['compressed_bytes']:
                raise ValueError('compressed asset exceeds receipt')
            digest.update(block)
    if size != receipt['compressed_bytes'] or digest.hexdigest() != receipt['compressed_sha256']:
        raise ValueError('compressed asset checksum mismatch')


@contextmanager
def prepared_world(receipt, compressed_root, scratch_root):
    """Verify CRC/full hashes/inner geometry, load one canonical World, then unlink."""
    if not 0 < receipt['bsp_bytes'] <= MAX_BSP or not 0 < receipt['compressed_bytes'] <= MAX_LIBRARY_COMPRESSED:
        raise Unavailable('asset_budget_exceeded')
    root = Path(compressed_root).resolve()
    source = (root / receipt['filename']).resolve()
    if not source.is_relative_to(root):
        raise ValueError('compressed asset escapes library')
    # A stable fixed name allows bounded recovery after SIGKILL while holding the
    # batch-wide lock. No second expanded snapshot is made by canonical build().
    path = Path(scratch_root) / 'world.bsp'
    path.unlink(missing_ok=True)
    try:
        digest, total, compressed = hashlib.sha256(), 0, 0
        decoder = None
        with source.open('rb') as stream, path.open('xb') as output:
            while block := stream.read(64 * 1024):
                digest.update(block); compressed += len(block)
                if compressed > MAX_LIBRARY_COMPRESSED or compressed > receipt['compressed_bytes']:
                    raise ValueError('compressed asset exceeds receipt/cap')
                while block:
                    if decoder is None or decoder.eof:
                        decoder = bz2.BZ2Decompressor()
                    out = decoder.decompress(block, max_length=MAX_BSP - total + 1)
                    total += len(out)
                    if total > MAX_BSP or not decoder.needs_input and not decoder.eof:
                        raise ValueError('expanded asset cap exceeded')
                    output.write(out)
                    block = decoder.unused_data if decoder.eof else b''
        if decoder is None or not decoder.eof or total != receipt['bsp_bytes'] or compressed != receipt['compressed_bytes']:
            raise ValueError('truncated or changed compressed asset')
        if digest.hexdigest() != receipt['compressed_sha256']:
            raise ValueError('compressed asset checksum mismatch')
        data = bounded_read(path, MAX_BSP)
        actual = inspect_bsp(data)
        entity_offset, entity_length = struct.unpack_from('<ii', data, 8)
        # Library receipts hash raw on-disk lump0; canonical context hashes the
        # decompressed entity text. These differ for internally compressed BSPs.
        if sha256(data[entity_offset:entity_offset + entity_length]) != receipt['entity_lump_sha256']:
            raise ValueError('raw entity lump receipt mismatch')
        if any(actual[key] != receipt[key] for key in (
                'bsp_sha256', 'bsp_version', 'map_revision', 'map_hash_hex',
                'map_hash_algorithm')):
            raise ValueError('expanded asset receipt mismatch')
        del data
        actual['asset_match'] = 'geometry_hash_match'
        with redirect_stdout(sys.stderr):
            world = World(path)
        yield world, actual
    finally:
        path.unlink(missing_ok=True)

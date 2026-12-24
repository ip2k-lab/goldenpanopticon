"""Explicit bounded asset acquisition and offline, hash-checked BSP resolution."""
import argparse
import bz2
import hashlib
import json
import lzma
import math
from pathlib import Path
import re
import struct
import urllib.parse
import urllib.request

MAX_COMPRESSED = 64 * 1024 * 1024
MAX_BSP = 256 * 1024 * 1024
MAX_EXPANDED = 256 * 1024 * 1024
ALGORITHM = 'source_lumps_1_63_md5_empirical'
MAP_RE = re.compile(r'[a-zA-Z0-9_][a-zA-Z0-9_-]{0,95}\Z')


def map_name(value):
    if not isinstance(value, str) or not MAP_RE.fullmatch(value):
        raise ValueError('unsafe map name')
    return value


def sha256(data):
    return hashlib.sha256(data).hexdigest()


class HTTPSRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        target = urllib.parse.urlsplit(new_url)
        if target.scheme != 'https' or target.username or target.password:
            raise ValueError('unsafe asset redirect')
        return super().redirect_request(request, fp, code, message, headers, new_url)


def open_https(url):
    return urllib.request.build_opener(HTTPSRedirects()).open(url, timeout=30)


def bounded_read(path, cap):
    with Path(path).open('rb') as stream:
        data = stream.read(cap + 1)
    if len(data) > cap:
        raise ValueError('input size cap exceeded')
    return data


def decompress(raw, expected, budget):
    if len(raw) < 17 or raw[:4] != b'LZMA':
        raise ValueError('invalid compressed lump')
    size, compressed, props, dictionary = struct.unpack_from('<IIBI', raw, 4)
    if size != expected or size > budget or props >= 225 or dictionary > 64 * 1024 * 1024:
        raise ValueError('invalid compressed lump bounds')
    if compressed > len(raw) - 17:
        raise ValueError('truncated compressed lump')
    decoder = lzma.LZMADecompressor(lzma.FORMAT_RAW, filters=[{
        'id': lzma.FILTER_LZMA1, 'dict_size': max(dictionary, 4096),
        'lc': props % 9, 'lp': props // 9 % 5, 'pb': props // 45}])
    # Valve's decoder stops at actualSize.  Some valid TF2 streams emit up to
    # two further zero bytes when Python's raw decoder is allowed to continue.
    # Read one byte beyond that allowance to reject longer output, and require
    # the decoder to have consumed the supplied input before accepting padding.
    result = decoder.decompress(raw[17:17 + compressed], max_length=expected + 3)
    extra = result[expected:]
    if (len(result) < expected or len(extra) > 2 or any(extra)
            or (decoder.eof and decoder.unused_data)
            or (extra and not (decoder.needs_input or decoder.eof))):
        raise ValueError('decompressed lump size mismatch')
    return result[:expected]


def inspect_bsp(data):
    if len(data) < 1036 or len(data) > MAX_BSP or data[:4] != b'VBSP':
        raise ValueError('invalid BSP header/size')
    version = struct.unpack_from('<i', data, 4)[0]
    if version != 20:
        raise ValueError('unsupported BSP version')
    headers = [struct.unpack_from('<4i', data, 8 + 16 * i) for i in range(64)]
    lumps, expanded = [], 0
    digest = hashlib.md5(usedforsecurity=False)
    for i, (offset, length, _, uncompressed) in enumerate(headers):
        if min(offset, length, uncompressed) < 0 or (length and offset < 1036) or offset + length > len(data):
            raise ValueError('invalid lump extent')
        raw = data[offset:offset + length]
        if i:
            digest.update(raw)
        lump = decompress(raw, uncompressed, MAX_EXPANDED - expanded) if uncompressed else raw
        expanded += len(lump)
        if expanded > MAX_EXPANDED:
            raise ValueError('expanded BSP cap exceeded')
        lumps.append(lump)
    # Validate the signed raw tree independently before srctools follows links.
    planes, nodes, leaves, models = lumps[1], lumps[5], lumps[10], lumps[14]
    leaf_size = 32
    if headers[10][2] != 1:
        raise ValueError('unsupported leaf version')
    for raw, size in [(planes, 20), (nodes, 32), (leaves, leaf_size), (models, 48),
                      (lumps[6], 72), (lumps[7], 56), (lumps[17], 2), (lumps[18], 12), (lumps[19], 8)]:
        if len(raw) % size:
            raise ValueError('invalid geometry record size')
    if not nodes or not leaves or not models or len(lumps[46]) != len(leaves) // leaf_size * 2:
        raise ValueError('missing geometry or leaf distance records')
    tree = list(struct.iter_unpack('<iii6hHHh2x', nodes))
    root = struct.unpack_from('<i', models, 36)[0]
    if not 0 <= root < len(tree):
        raise ValueError('invalid world root')
    active, done, stack = set(), set(), [(root, False)]
    while stack:
        index, leaving = stack.pop()
        if index < 0:
            if -1 - index >= len(leaves) // leaf_size:
                raise ValueError('invalid leaf child')
            continue
        if index >= len(tree):
            raise ValueError('invalid node child')
        if leaving:
            active.remove(index); done.add(index); continue
        if index in active:
            raise ValueError('cyclic BSP tree')
        if index in done:
            continue
        plane, front, back, *_ = tree[index]
        if not 0 <= plane < len(planes) // 20:
            raise ValueError('invalid node plane')
        active.add(index)
        stack.extend([(index, True), (front, False), (back, False)])
    for normal_x, normal_y, normal_z, distance, _ in struct.iter_unpack('<4fi', planes):
        if not all(math.isfinite(v) for v in (normal_x, normal_y, normal_z, distance)):
            raise ValueError('nonfinite plane')
        if abs(normal_x ** 2 + normal_y ** 2 + normal_z ** 2 - 1) > 0.001:
            raise ValueError('nonunit plane')
    for first, count, _ in struct.iter_unpack('<iii', lumps[18]):
        if first < 0 or count < 4 or first + count > len(lumps[19]) // 8:
            raise ValueError('invalid convex brush sides')
    for plane, texture, _, _ in struct.iter_unpack('<HhhH', lumps[19]):
        if plane >= len(planes) // 20 or not 0 <= texture < len(lumps[6]) // 72:
            raise ValueError('invalid brush plane or texture')
    for (brush,) in struct.iter_unpack('<H', lumps[17]):
        if brush >= len(lumps[18]) // 12:
            raise ValueError('invalid leaf brush reference')
    for leaf in struct.iter_unpack('<ihh6h4Hh2x', leaves):
        first, count = leaf[11:13]
        if first + count > len(lumps[17]) // 2:
            raise ValueError('invalid leaf brush range')
    # Bound nested game-lump decompression too, even though props are unused.
    # Use exact compressed lengths, avoiding srctools' game-lump slice issue.
    warnings = []
    game = lumps[35]
    if len(game) < 4:
        raise ValueError('missing game lump header')
    count = struct.unpack_from('<i', game)[0]
    if not 0 <= count <= 4096 or 4 + count * 16 > len(game):
        raise ValueError('invalid game lump directory')
    for ident, flags, _, offset, size in struct.iter_unpack('<4sHHii', game[4:4 + count * 16]):
        if ident == b'\0' * 4:
            continue
        if offset < 1036 or size < 0 or size > MAX_EXPANDED - expanded or offset > len(data):
            raise ValueError('invalid game lump extent')
        if flags & 1:
            if offset + 17 > len(data):
                raise ValueError('truncated game lump')
            payload_size, compressed_size = struct.unpack_from('<II', data, offset + 4)
            if offset + 17 + compressed_size > len(data):
                raise ValueError('truncated compressed game lump')
            payload = decompress(data[offset:offset + 17 + compressed_size], payload_size,
                                 MAX_EXPANDED - expanded)
            expanded += len(payload)
        elif offset + size > len(data):
            raise ValueError('truncated game lump')
    return {'bsp_sha256': sha256(data), 'bsp_version': version,
            'map_revision': struct.unpack_from('<i', data, 1032)[0],
            'map_hash_hex': digest.hexdigest(), 'map_hash_algorithm': ALGORITHM,
            'whole_file_md5': hashlib.md5(data, usedforsecurity=False).hexdigest(),
            'entity_lump_sha256': sha256(lumps[0]),
            'entity_lump_authenticated': False, 'bytes': len(data), 'warnings': warnings}


def resolve(index_path, name, expected):
    name = map_name(name)
    index_path = Path(index_path).resolve()
    if not index_path.is_file():
        return None, None, 'asset_index_missing'
    index = json.loads(bounded_read(index_path, 1024 * 1024))
    entry = index['maps'].get(name)
    if entry is None:
        return None, None, 'asset_missing'
    path = Path(entry['path'])
    if path.is_absolute() or '..' in path.parts or path.suffix != '.bsp':
        raise ValueError('unsafe asset path')
    path = (index_path.parent / path).resolve()
    if not path.is_relative_to(index_path.parent):
        raise ValueError('asset path escapes index directory')
    if not path.is_file():
        return None, None, 'asset_missing'
    data = bounded_read(path, MAX_BSP)
    receipt = inspect_bsp(data)
    if any(entry.get(k) != receipt[k] for k in ('bsp_sha256', 'map_hash_hex', 'entity_lump_sha256')):
        return None, None, 'asset_receipt_mismatch'
    if receipt['map_hash_hex'] != expected:
        return None, None, 'map_hash_mismatch'
    receipt.update(map=name, asset_match='geometry_hash_match')
    # Do not expose cache paths or download URLs in the consumer artifact.
    return data, receipt, None


def download(name, url, directory):
    """Download exactly one explicit HTTPS .bsp.bz2 URL; never crawl."""
    name = map_name(name)
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != 'https' or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError('expected credential-free HTTPS asset URL')
    if urllib.parse.unquote(parts.path).rsplit('/', 1)[-1] != name + '.bsp.bz2':
        raise ValueError('URL does not name requested map')
    directory = Path(directory); directory.mkdir(parents=True, exist_ok=True)
    from .io import atomic_json, atomic_bytes, locked
    with locked(directory / '.download.lock'):
        decoder, chunks, size, compressed = bz2.BZ2Decompressor(), [], 0, 0
        with open_https(url) as response:
            if urllib.parse.urlsplit(response.url).scheme != 'https':
                raise ValueError('insecure redirect')
            while True:
                block = response.read(65536)
                if not block:
                    break
                compressed += len(block)
                if compressed > MAX_COMPRESSED:
                    raise ValueError('compressed download cap exceeded')
                out = decoder.decompress(block, max_length=MAX_BSP - size + 1)
                chunks.append(out); size += len(out)
                if size > MAX_BSP or not decoder.needs_input and not decoder.eof:
                    raise ValueError('decompressed download cap exceeded')
                if decoder.eof and decoder.unused_data:
                    raise ValueError('trailing compressed data')
        if not decoder.eof:
            raise ValueError('truncated bz2 asset')
        data = b''.join(chunks); receipt = inspect_bsp(data)
        receipt.update(map=name, path=name + '.bsp', source_url=url, compressed_bytes=compressed)
        index_path = directory / 'assets-index.json'
        index = json.loads(index_path.read_bytes()) if index_path.exists() else {'schema_version': 1, 'maps': {}}
        old = index['maps'].get(name)
        if old and old['bsp_sha256'] != receipt['bsp_sha256']:
            raise ValueError('existing map differs; use a separate asset directory')
        atomic_bytes(directory / (name + '.bsp'), data)
        index['maps'][name] = receipt
        atomic_json(index_path, index)
        return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--map', required=True); parser.add_argument('--url', required=True)
    parser.add_argument('--directory', required=True)
    args = parser.parse_args()
    print(json.dumps(download(args.map, args.url, args.directory), sort_keys=True))


if __name__ == '__main__':
    main()

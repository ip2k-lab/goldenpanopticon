"""Synthetic BSP geometry and source/atomicity regressions. No private fixtures."""
import bz2
import hashlib
import json
import lzma
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from srctools import Vec
from .assets import decompress, inspect_bsp, resolve, download, map_name, HTTPSRedirects
from .geometry import World
from .io import atomic_json
from .__main__ import build, run, REJECTED_PARSER


def bsp_bytes(boxes=(), entities='', front_area=1, back_area=2):
    """Minimal on-disk BSP20; raw children[0] points to positive-x leaf."""
    lumps = [b''] * 64
    lumps[0] = ('{\n"classname" "worldspawn"\n}\n' + entities + '\0').encode()
    planes = [(1, 0, 0, -500, 0)]
    brushes, sides = [], []
    for mins, maxes, flags, contents in boxes:
        first = len(sides)
        for axis in range(3):
            for sign, distance in [(1, maxes[axis]), (-1, -mins[axis])]:
                normal = [0, 0, 0]; normal[axis] = sign
                planes.append((*normal, distance, axis))
                sides.append((len(planes) - 1, 1 if flags else 0, -1, 0))
        brushes.append((first, 6, contents))
    lumps[1] = b''.join(struct.pack('<4fi', *p) for p in planes)
    lumps[2] = struct.pack('<3f5i', 0, 0, 0, 0, 64, 64, 64, 64)
    lumps[5] = struct.pack('<iii6hHHh2x', 0, -1, -2, -8192, -8192, -8192, 8192, 8192, 8192, 0, 0, 0)
    lumps[6] = b''.join(struct.pack('<16fii', *([0] * 16), flags, 0) for flags in [0, 4])
    lumps[10] = b''.join(struct.pack('<ihh6h4Hh2x', 0, 0, area,
        -8192, -8192, -8192, 8192, 8192, 8192, 0, 0, 0, len(brushes), -1) for area in [front_area, back_area])
    lumps[14] = struct.pack('<9fiii', -8192, -8192, -8192, 8192, 8192, 8192, 0, 0, 0, 0, 0, 0)
    lumps[17] = b''.join(struct.pack('<H', i) for i in range(len(brushes)))
    lumps[18] = b''.join(struct.pack('<iii', *b) for b in brushes)
    lumps[19] = b''.join(struct.pack('<HhhH', *s) for s in sides)
    lumps[29] = struct.pack('<iiii', -1, 0, 0, 0)
    lumps[35] = struct.pack('<i', 0)
    lumps[43] = b'synthetic\0'; lumps[44] = struct.pack('<i', 0)
    lumps[46] = b'\0' * 4
    headers, offset = [], 1036
    for i, lump in enumerate(lumps):
        headers.append(struct.pack('<4i', offset, len(lump), 1 if i == 10 else 0, 0))
        offset += len(lump)
    return b'VBSP' + struct.pack('<i', 20) + b''.join(headers) + struct.pack('<i', 1) + b''.join(lumps)


FLOOR = ((-8000, -8000, -64), (8000, 8000, 0), 0, 1)
SKY = ((-8000, -8000, 2048), (8000, 8000, 2080), 4, 1)
ROOF = ((-256, -256, 128), (256, 256, 160), 0, 1)
CP = '{"classname" "team_control_point" "point_index" "0" "origin" "100 0 0"}\n'


def sources(data, events=None):
    receipt = inspect_bsp(data)
    location = {'x': 0, 'y': 0, 'z': 0, 'basis': 'player_entity_sendprops', 'xy_tick': 99, 'z_tick': 100}
    gameplay = {'source': {'sha256': 'a' * 64, 'generation': {'counter': 2}}, 'map': 'synthetic',
        'map_observations': [{'map': 'synthetic', 'map_hash_basis': 'server_info_opaque_16_bytes',
                              'map_hash_hex': receipt['map_hash_hex'], 'demo_tick': 200}],
        'events': events if events is not None else [{'event_id': 'raw_1', 'demo_tick': 100, 'location': location}]}
    manifest = {'source': {'sha256': 'a' * 64, 'map': 'synthetic', 'interval_per_tick': 0.015}}
    return manifest, gameplay


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.root = Path(self.temp.name)
    def tearDown(self):
        self.temp.cleanup()
    def asset(self, boxes=(FLOOR, SKY), entities=CP):
        data = bsp_bytes(boxes, entities); path = self.root / 'synthetic.bsp'; path.write_bytes(data)
        receipt = inspect_bsp(data); receipt['path'] = path.name
        index = self.root / 'assets-index.json'; atomic_json(index, {'maps': {'synthetic': receipt}})
        return data, index, path
    def estimate(self, boxes, feet=Vec(), entities=CP):
        _, _, path = self.asset(boxes, entities)
        return World(path).estimate(feet)
    def input_files(self):
        data, index, _ = self.asset(); m, g = sources(data)
        manifest, gameplay = self.root / 'manifest.json', self.root / 'gameplay.json'
        atomic_json(manifest, m); atomic_json(gameplay, g)
        return manifest, gameplay, index, self.root / 'map_context.json'


class GeometryTests(Fixture):
    def test_positive_raw_child_and_brush_floor(self):
        _, _, path = self.asset()
        world = World(path)
        self.assertEqual(world.leaf(Vec(0, 0, 48)).area, 1)
        self.assertEqual(world.leaf(Vec(-600, 0, 48)).area, 2)
        self.assertEqual(world.trace(Vec(0, 0, 48), Vec(0, 0, -1)).distance, 48)
    def test_ray_crosses_signed_split(self):
        # Only the front leaf owns this brush. A backwards sign loses the hit.
        data = bytearray(bsp_bytes([((100, -10, 0), (120, 10, 100), 0, 1)]))
        offset = struct.unpack_from('<i', data, 8 + 10 * 16)[0]
        struct.pack_into('<H', data, offset + 32 + 26, 0)  # back leaf numleafbrushes
        path = self.root / 'split.bsp'; path.write_bytes(data); inspect_bsp(data)
        world = World(path)
        self.assertEqual(world.trace(Vec(-600, 0, 48), Vec(1, 0, 0)).distance, 700)
        self.assertIsNone(world.trace(Vec(-600, 0, 48), Vec(-1, 0, 0)))
    def test_room(self):
        environment, _, ev = self.estimate([FLOOR, SKY, ROOF])
        self.assertEqual(environment['value'], 'INT'); self.assertEqual(ev['blocked_rays'], 9)
    def test_outdoors(self):
        env, landmark, ev = self.estimate([FLOOR, SKY])
        self.assertEqual(env['value'], 'EXT'); self.assertEqual(ev['sky_rays'], 9)
        self.assertEqual(landmark['index'], 0); self.assertFalse(landmark['entity_lump_authenticated'])
    def test_unrelated_entity_outputs_do_not_block_point_geometry(self):
        unrelated = '{"classname" "logic_timer" "OnTimer" "synthetic_target\x1bFire,,0,-1"}\n'
        env, landmark, _ = self.estimate([FLOOR, SKY], entities=CP + unrelated)
        self.assertEqual(env['value'], 'EXT'); self.assertEqual(landmark['index'], 0)
    def test_covered_awning(self):
        env, _, ev = self.estimate([FLOOR, SKY, ((-16, -16, 128), (16, 16, 144), 0, 1)])
        self.assertEqual(env['value'], 'EXT'); self.assertEqual(ev['rule'], 'covered_open_sides')
    def test_cave_limited_opening(self):
        # A roof ending just south of the actor exposes three upward diagonals.
        env, lm, ev = self.estimate([FLOOR, SKY, ((-256, -20, 128), (256, 256, 160), 0, 1)])
        self.assertIsNone(env); self.assertIsNone(lm); self.assertEqual(ev['sky_rays'], 3)
    def test_skybox_and_outside(self):
        env, _, ev = self.estimate([FLOOR, SKY], entities='{"classname" "sky_camera" "origin" "0 0 100"}\n')
        self.assertIsNone(env); self.assertEqual(ev['status'], 'skybox_area')
        env, _, ev = self.estimate([FLOOR, SKY], Vec(10000, 0, 0))
        self.assertIsNone(env); self.assertEqual(ev['status'], 'outside_or_solid')
    def test_stacked_floors(self):
        boxes = [FLOOR, SKY, ((-256, -256, 128), (256, 256, 160), 0, 1)]
        lower, _, _ = self.estimate(boxes); upper, _, ev = self.estimate(boxes, Vec(0, 0, 160))
        self.assertEqual(lower['value'], 'INT'); self.assertEqual(upper['value'], 'EXT')
        self.assertEqual(ev['floor_distance_units'], 48)
    def test_clipbrush_and_solidpoint(self):
        env, _, _ = self.estimate([FLOOR, SKY, ((-256, -256, 128), (256, 256, 160), 0, 65536)])
        self.assertEqual(env['value'], 'EXT')
        env, _, ev = self.estimate([FLOOR, SKY, ((-10, -10, 20), (10, 10, 80), 0, 1)])
        self.assertIsNone(env); self.assertEqual(ev['status'], 'outside_or_solid')
    def test_floor_missing(self):
        env, _, ev = self.estimate([SKY]); self.assertIsNone(env)
        self.assertEqual(ev['status'], 'no_nearby_world_floor')
    def test_landmark_los_distance_duplicates(self):
        wall = ((40, -100, 0), (60, 100, 100), 0, 1)
        _, lm, _ = self.estimate([FLOOR, SKY, wall]); self.assertIsNone(lm)
        _, lm, _ = self.estimate([FLOOR, SKY], entities=CP + CP); self.assertIsNone(lm)
        _, lm, _ = self.estimate([FLOOR, SKY], entities=CP.replace('100 0 0', '400 0 0')); self.assertIsNone(lm)
        _, lm, _ = self.estimate([FLOOR, SKY], entities=CP.replace('100 0 0', 'invalid')); self.assertIsNone(lm)

    def test_landmark_label_belongs_to_same_visible_entity(self):
        named = CP.replace('"origin"', '"point_printname" "Synthetic gate" "origin"')
        _, landmark, _ = self.estimate([FLOOR, SKY], entities=named)
        self.assertEqual(landmark['name'], 'Synthetic gate')
        for value in ('#Localization_Key', '', 'x' * 97, 'bad\nline', 'X', 'Point', 'Control Point', ' two spaces ', 'two  spaces', '<markup>'):
            entity = CP.replace('"origin"', f'"point_printname" "{value}" "origin"')
            _, landmark, _ = self.estimate([FLOOR, SKY], entities=entity)
            self.assertNotIn('name', landmark)
        named_point = CP.replace('"origin"', '"point_printname" "Point A" "origin"')
        _, landmark, _ = self.estimate([FLOOR, SKY], entities=named_point)
        self.assertEqual(landmark['name'], 'Point A')
        wall = ((40, -100, 0), (60, 100, 100), 0, 1)
        _, landmark, _ = self.estimate([FLOOR, SKY, wall], entities=named)
        self.assertIsNone(landmark)
        with self.assertRaisesRegex(ValueError, 'ambiguous BSP point metadata'):
            self.estimate([FLOOR, SKY], entities=named.replace('"origin"', '"point_printname" "Other" "origin"'))


class BindingTests(Fixture):
    def test_hash_binding_resume_and_generation(self):
        paths = self.input_files(); result = run(*paths); output = paths[-1]; before = output.stat().st_mtime_ns
        self.assertEqual(result['source']['gameplay_generation'], {'counter': 2})
        self.assertEqual(result['events'][0]['event_id'], 'raw_1')
        self.assertEqual(result['source']['gameplay_sha256'], hashlib.sha256(paths[1].read_bytes()).hexdigest())
        self.assertEqual(run(*paths), result); self.assertEqual(output.stat().st_mtime_ns, before)
        g = json.loads(paths[1].read_bytes()); g['source']['generation']['counter'] = 3; atomic_json(paths[1], g)
        changed = run(*paths); self.assertNotEqual(changed['source'], result['source'])
    def test_stale_future_wrong_basis_and_nonfinite(self):
        data, index, _ = self.asset(); m, g = sources(data)
        for key, value, expected in [('xy_tick', 0, 'location_stale'), ('z_tick', 101, 'location_future'),
                ('basis', 'camera', 'location_basis_unsupported'), ('x', float('nan'), 'location_invalid')]:
            modified = json.loads(json.dumps(g)); modified['events'][0]['location'][key] = value
            result = build(json.dumps(m).encode(), json.dumps(modified).encode(), index)
            self.assertIsNone(result['events'][0]['environment']); self.assertEqual(result['events'][0]['evidence']['status'], expected)
    def test_wrong_map_hash_missing_asset_and_receipt(self):
        data, index, path = self.asset(); m, g = sources(data)
        g['map_observations'][0]['map_hash_hex'] = 'b' * 32
        self.assertEqual(build(json.dumps(m).encode(), json.dumps(g).encode(), index)['events'][0]['evidence']['status'], 'map_hash_mismatch')
        m, g = sources(data); path.unlink()
        self.assertEqual(build(json.dumps(m).encode(), json.dumps(g).encode(), index)['events'][0]['evidence']['status'], 'asset_missing')
        path.write_bytes(data.replace(b'synthetic\0', b'synthetix\0'))
        self.assertEqual(resolve(index, 'synthetic', inspect_bsp(data)['map_hash_hex'])[2], 'asset_receipt_mismatch')
    def test_source_errors_preserve_output(self):
        paths = self.input_files(); run(*paths); saved = paths[-1].read_bytes()
        paths[1].write_text('{invalid')
        with self.assertRaises(ValueError): run(*paths)
        self.assertEqual(saved, paths[-1].read_bytes())
        with self.assertRaises(ValueError): run(paths[0], paths[0], paths[2], paths[0])
    def test_rejected_producer_and_ambiguous_map(self):
        data, index, _ = self.asset(); m, g = sources(data)
        g['source']['parser_revision'] = REJECTED_PARSER
        result = build(json.dumps(m).encode(), json.dumps(g).encode(), index)
        self.assertEqual(result['events'][0]['evidence']['status'], 'producer_revision_rejected')
        self.assertIsNone(result['asset'])
        m, g = sources(data); g['map_observations'].append(dict(g['map_observations'][0], map_hash_hex='b' * 32))
        result = build(json.dumps(m).encode(), json.dumps(g).encode(), index)
        self.assertEqual(result['events'][0]['evidence']['status'], 'map_observations_ambiguous')
    def test_offline_and_no_handle_copy(self):
        data, index, _ = self.asset(); m, g = sources(data)
        g['events'][0]['actor'] = {'handle': 'Synthetic Display Name', 'user_id': 7}
        with patch('urllib.request.urlopen', side_effect=AssertionError('network forbidden')):
            result = build(json.dumps(m).encode(), json.dumps(g).encode(), index)
        self.assertNotIn('Synthetic Display Name', json.dumps(result))
        self.assertEqual(result['events'][0]['location'], g['events'][0]['location'])
    def test_duplicate_events_and_source_sha(self):
        data, index, _ = self.asset(); m, g = sources(data)
        g['events'].append(g['events'][0])
        with self.assertRaisesRegex(ValueError, 'duplicate'): build(json.dumps(m).encode(), json.dumps(g).encode(), index)
        m, g = sources(data); m['source']['sha256'] = 'b' * 64
        with self.assertRaisesRegex(ValueError, 'SHA mismatch'): build(json.dumps(m).encode(), json.dumps(g).encode(), index)
    def test_malformed_and_cyclic_asset(self):
        for data in [b'', b'VBSP' + b'\0' * 1100]:
            with self.assertRaises(ValueError): inspect_bsp(data)
        data = bytearray(bsp_bytes([FLOOR, SKY])); off = struct.unpack_from('<i', data, 8 + 5 * 16)[0]
        struct.pack_into('<i', data, off + 4, 0)
        with self.assertRaisesRegex(ValueError, 'cyclic'): inspect_bsp(data)
    def test_safe_names_and_paths(self):
        for name in ['../a', '/a', 'a.bsp', 'a/b', 'x\n', 'a' * 97]:
            with self.assertRaises(ValueError): map_name(name)
        data, index, _ = self.asset(); receipt = inspect_bsp(data); receipt['path'] = '../else.bsp'
        atomic_json(index, {'maps': {'synthetic': receipt}})
        with self.assertRaises(ValueError): resolve(index, 'synthetic', receipt['map_hash_hex'])
    def test_lzma_bounded_valve_padding_and_rejection(self):
        payload = b'geometry payload' * 64
        filters = [{'id': lzma.FILTER_LZMA1, 'dict_size': 4096, 'lc': 3, 'lp': 0, 'pb': 2}]
        def packed(extra):
            stream = lzma.compress(payload + extra, format=lzma.FORMAT_RAW, filters=filters)
            return b'LZMA' + struct.pack('<IIBI', len(payload), len(stream), 93, 4096) + stream
        for extra in (b'', b'\0', b'\0\0'):
            self.assertEqual(decompress(packed(extra), len(payload), 4096), payload)
        for extra in (b'\x01', b'\0\x01', b'\0\0\0'):
            with self.assertRaises(ValueError): decompress(packed(extra), len(payload), 4096)
        trailing = bytearray(packed(b'\0\0') + b'garbage')
        struct.pack_into('<I', trailing, 8, len(trailing) - 17)
        with self.assertRaises(ValueError): decompress(bytes(trailing), len(payload), 4096)
        with self.assertRaises(ValueError): decompress(packed(b'')[:-8], len(payload), 4096)
        with self.assertRaises(ValueError): decompress(packed(b''), len(payload), len(payload) - 1)

    def test_required_geometry_and_compression_bounds(self):
        data = bytearray(bsp_bytes([FLOOR, SKY])); offset = struct.unpack_from('<i', data, 8 + 18 * 16)[0]
        struct.pack_into('<i', data, offset, 1000)
        with self.assertRaisesRegex(ValueError, 'brush sides'): inspect_bsp(data)
        with self.assertRaises(ValueError): decompress(b'LZMA' + struct.pack('<IIBI', 100, 0, 93, 4096), 100, 10)
        # Raw leaf area is low nine bits. A flag bit must never become area.
        data = bytearray(bsp_bytes([FLOOR, SKY])); offset = struct.unpack_from('<i', data, 8 + 10 * 16)[0]
        struct.pack_into('<h', data, offset + 6, 1 | (3 << 9))
        path = self.root / 'flags.bsp'; path.write_bytes(data)
        self.assertEqual(World(path).leaf(Vec(0, 0, 48)).area, 1)


class AtomicTests(Fixture):
    def test_sigkill_before_replace_and_resume(self):
        paths = self.input_files(); run(*paths); before = paths[-1].read_bytes()
        # Real process dies after fsync(temp), before replace. Lock auto-releases.
        marker = self.root / 'ready'
        code = '''import os,sys,time\nfrom pathlib import Path\nfrom workers.map_context.io import atomic_json,locked\norig=os.replace\ndef stop(src,dst):\n Path(sys.argv[2]).write_text('ready')\n time.sleep(30)\nos.replace=stop\nwith locked(Path(sys.argv[1]+'.lock')): atomic_json(sys.argv[1],{'interrupted':True})\n'''
        proc = subprocess.Popen([sys.executable, '-c', code, str(paths[-1]), str(marker)])
        try:
            deadline = time.monotonic() + 5
            while not marker.exists() and time.monotonic() < deadline: time.sleep(0.01)
            self.assertTrue(marker.exists()); proc.kill(); proc.wait(timeout=5)
            self.assertEqual(before, paths[-1].read_bytes()); self.assertEqual(run(*paths)['summary']['EXT'], 1)
        finally:
            if proc.poll() is None: proc.kill(); proc.wait()
    def test_write_failure_retains_prior(self):
        path = self.root / 'out.json'; atomic_json(path, {'old': 1}); before = path.read_bytes()
        with patch('os.replace', side_effect=OSError('injected failure')):
            with self.assertRaises(OSError): atomic_json(path, {'new': 2})
        self.assertEqual(before, path.read_bytes()); self.assertEqual(list(self.root.glob('.*.tmp')), [])


class DownloadTests(Fixture):
    def test_redirects_rejected_before_following(self):
        for url in ['http://example.invalid/a', 'https://user:password@example.invalid/a']:
            with self.assertRaisesRegex(ValueError, 'redirect'):
                HTTPSRedirects().redirect_request(None, None, 302, '', {}, url)
    def test_explicit_bounded_download(self):
        data = bsp_bytes([FLOOR, SKY]); compressed = bz2.compress(data)
        class Response:
            url = 'https://example.invalid/synthetic.bsp.bz2'
            def __init__(self): self.offset = 0
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, n):
                out = compressed[self.offset:self.offset+n]; self.offset += len(out); return out
        with patch('workers.map_context.assets.open_https', return_value=Response()):
            receipt = download('synthetic', Response.url, self.root)
        self.assertEqual(receipt['bsp_sha256'], hashlib.sha256(data).hexdigest())
        self.assertEqual((self.root / 'synthetic.bsp').read_bytes(), data)
        with patch('workers.map_context.assets.open_https', return_value=Response()), patch('workers.map_context.assets.MAX_COMPRESSED', 2):
            with self.assertRaises(ValueError): download('synthetic', Response.url, self.root)
        self.assertEqual((self.root / 'synthetic.bsp').read_bytes(), data)


if __name__ == '__main__':
    unittest.main()

"""Synthetic corruption, CRC, hash scope and recording identity regression tests."""
import argparse
import bz2
import hashlib
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

from verify import REVISION, BspDirectoryError, HEADER_SIZE, atomic_json, inspect_bsp, pass_once, recording_evidence, verify_file


def bsp(entities=b'entity', geometry=b'geometry'):
    header = bytearray(HEADER_SIZE)
    struct.pack_into('<4si', header, 0, b'VBSP', 20)
    struct.pack_into('<4i', header, 8, HEADER_SIZE, len(entities), 0, 0)
    struct.pack_into('<4i', header, 24, HEADER_SIZE + len(entities), len(geometry), 0, 0)
    struct.pack_into('<i', header, HEADER_SIZE - 4, 42)
    return bytes(header) + entities + geometry


class VerifyTests(unittest.TestCase):
    def test_hash_excludes_entities_and_uses_directory_order(self):
        first, second = bsp(), bsp(b'changed entities')
        a = inspect_bsp(io.BytesIO(first), len(first))
        b = inspect_bsp(io.BytesIO(second), len(second))
        self.assertEqual(a['map_hash_hex'], hashlib.md5(b'geometry').hexdigest())
        self.assertEqual(a['map_hash_hex'], b['map_hash_hex'])
        self.assertNotEqual(a['entity_lump_sha256'], b['entity_lump_sha256'])
        header = bytearray(HEADER_SIZE)
        struct.pack_into('<4si', header, 0, b'VBSP', 20)
        struct.pack_into('<4i', header, 24, HEADER_SIZE + 1, 1, 0, 0)
        struct.pack_into('<4i', header, 40, HEADER_SIZE, 1, 0, 0)
        data = bytes(header) + b'BA'
        self.assertEqual(inspect_bsp(io.BytesIO(data), len(data))['map_hash_hex'], hashlib.md5(b'AB').hexdigest())

    def test_directory_rejects_negative_outside_and_overlap(self):
        for offset, length in [(-1, 3), (HEADER_SIZE, 100000), (0, 1)]:
            raw = bytearray(bsp())
            struct.pack_into('<ii', raw, 24, offset, length)
            with self.assertRaises(ValueError):
                inspect_bsp(io.BytesIO(raw), len(raw))
        raw = bytearray(bsp())
        struct.pack_into('<ii', raw, 24, HEADER_SIZE, 2)
        with self.assertRaisesRegex(ValueError, 'overlapping'):
            inspect_bsp(io.BytesIO(raw), len(raw))
        with self.assertRaises(ValueError):
            inspect_bsp(io.BytesIO(b'VBSP'), 4)

    def test_identical_lump_aliases_are_hashed_for_each_index(self):
        raw = bytearray(bsp())
        struct.pack_into('<4i', raw, 40, HEADER_SIZE + len(b'entity'), len(b'geometry'), 0, 0)
        result = inspect_bsp(io.BytesIO(raw), len(raw))
        self.assertEqual(result['identical_lump_aliases'], [[1, 2]])
        self.assertEqual(result['map_hash_hex'], hashlib.md5(b'geometrygeometry').hexdigest())
        self.assertTrue(result['bsp_valid'])

    def test_partial_overlap_remains_invalid_but_raw_hash_is_computable(self):
        raw = bytearray(bsp())
        struct.pack_into('<4i', raw, 40, HEADER_SIZE + len(b'entity') + 1, 2, 0, 0)
        with self.assertRaises(BspDirectoryError) as caught:
            inspect_bsp(io.BytesIO(raw), len(raw))
        result = caught.exception.evidence
        self.assertFalse(result['bsp_valid'])
        self.assertFalse(result['geometry_directory_valid'])
        self.assertTrue(result['geometry_hash_valid'])
        self.assertEqual(result['map_hash_hex'], hashlib.md5(b'geometryeo').hexdigest())

    def test_bad_entity_directory_preserves_only_valid_geometry_identity(self):
        raw = bytearray(bsp())
        struct.pack_into('<i', raw, 8, 2**20)
        with self.assertRaises(BspDirectoryError) as caught:
            inspect_bsp(io.BytesIO(raw), len(raw))
        result = caught.exception.evidence
        self.assertFalse(result['bsp_valid'])
        self.assertTrue(result['geometry_hash_valid'])
        self.assertEqual(len(result['lumps']), 64)
        self.assertEqual(result['map_hash_hex'], hashlib.md5(b'geometry').hexdigest())
        self.assertNotIn('entity_lump_sha256', result)
        struct.pack_into('<i', raw, 24, 2**20)
        with self.assertRaises(BspDirectoryError) as caught:
            inspect_bsp(io.BytesIO(raw), len(raw))
        self.assertFalse(caught.exception.evidence['geometry_hash_valid'])
        self.assertNotIn('map_hash_hex', caught.exception.evidence)

    def test_crc_truncation_trailing_junk_cap_and_zip_retention(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / 'synthetic.bsp.bz2'
            valid = bz2.compress(bsp())
            for data, cap, error in [(valid, 2**20, False), (valid[:-6], 2**20, True),
                                     (valid + b'garbage', 2**20, True), (valid, 2, True),
                                     (bz2.compress(b'PK\x03\x04zip'), 2**20, False)]:
                path.write_bytes(data)
                receipt = {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), 'source': 'https://example.invalid/synthetic.bsp.bz2'}
                if error:
                    with self.assertRaises(ValueError):
                        verify_file(path, receipt, root, cap)
                else:
                    result = verify_file(path, receipt, root, cap)
                    self.assertTrue(result['compressed_stream_crc_valid'])
                    self.assertEqual(result['bsp_valid'], data == valid)
                self.assertEqual(path.read_bytes(), data)
            path.write_bytes(valid)
            with self.assertRaisesRegex(ValueError, 'receipt'):
                verify_file(path, {'bytes': 0}, root, 10000)
            self.assertEqual(sorted(p.name for p in root.iterdir()), [path.name])

    def test_full_inventory_distinguishes_invalid_and_pending(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive, output, scratch = root / 'archive', root / 'output', root / 'scratch'
            for sub in (archive / 'fastdl', archive / 'receipts', output, scratch):
                sub.mkdir(parents=True)
            listing = {'good.bz2': 'https://example.invalid/good.bz2',
                       'broken.bz2': 'https://example.invalid/broken.bz2'}
            atomic_json(archive / 'listing.json', listing)
            args = argparse.Namespace(archive=archive, output=output, scratch=scratch,
                                      max_bsp_bytes=2**20, sessions=None)
            data = bz2.compress(bsp())
            (archive / 'fastdl/good.bz2').write_bytes(data)
            atomic_json(archive / 'receipts/good.bz2.json',
                        {'source': listing['good.bz2'], 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
            first = pass_once(args)
            self.assertFalse(first['audit_complete'])
            self.assertEqual(first['pending'], ['broken.bz2'])
            malformed = bytearray(bsp())
            struct.pack_into('<i', malformed, 8, 2**20)
            broken = bz2.compress(malformed)
            (archive / 'fastdl/broken.bz2').write_bytes(broken)
            atomic_json(archive / 'receipts/broken.bz2.json',
                        {'source': listing['broken.bz2'], 'bytes': len(broken), 'sha256': hashlib.sha256(broken).hexdigest()})
            second = pass_once(args)
            self.assertTrue(second['audit_complete'])
            self.assertFalse(second['complete'])
            self.assertEqual(len(second['invalid_assets']), 1)
            third = pass_once(args)
            self.assertEqual(second['invalid_assets'], third['invalid_assets'])

    def test_current_receipts_regenerate_from_original_then_reuse(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive, output, scratch = root / 'archive', root / 'output', root / 'scratch'
            for sub in (archive / 'fastdl', archive / 'receipts', output, scratch):
                sub.mkdir(parents=True)
            name = 'synthetic.bsp.bz2'
            url = 'https://example.invalid/' + name
            source = archive / 'fastdl' / name
            data = bz2.compress(bsp())
            source.write_bytes(data)
            atomic_json(archive / 'listing.json', {name: url})
            atomic_json(archive / 'receipts' / (name + '.json'),
                        {'source': url, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
            args = argparse.Namespace(archive=archive, output=output, scratch=scratch,
                                      max_bsp_bytes=2**20, sessions=None)
            current = pass_once(args)['assets'][0]
            target = output / 'receipts' / (name + '.json')
            for prior in ('map-library-v1', 'map-library-v2', 'map-library-v3', 'map-library-v4'):
                atomic_json(target, dict(current, verifier_revision=prior))
                with patch('verify.verify_file', wraps=verify_file) as verify:
                    regenerated = pass_once(args)['assets'][0]
                    self.assertEqual(verify.call_count, 1)
                self.assertEqual(regenerated['verifier_revision'], REVISION)
                self.assertEqual(regenerated['bsp_sha256'], current['bsp_sha256'])
                self.assertEqual(regenerated['map_hash_hex'], current['map_hash_hex'])
                with patch('verify.verify_file', wraps=verify_file) as verify:
                    self.assertEqual(pass_once(args)['assets'][0], regenerated)
                    verify.assert_not_called()
                self.assertEqual(source.read_bytes(), data)
                self.assertEqual(list(scratch.iterdir()), [])

    def test_recording_hash_match_never_name_match(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = root / ('a' * 64)
            session.mkdir()
            (session / 'gameplay.json').write_text(json.dumps({'map_observations': [
                {'map': 'same_name', 'map_hash_hex': '1' * 32, 'map_hash_basis': 'server_info_opaque_16_bytes'},
                {'map': 'other_name', 'map_hash_hex': '2' * 32, 'map_hash_basis': 'server_info_opaque_16_bytes'},
                {'map': 'same_name', 'map_hash_hex': '3' * 32, 'map_hash_basis': 'server_info_opaque_16_bytes'}]}))
            result = recording_evidence(root, [{'filename': 'same_name.bsp.bz2', 'bsp_valid': True, 'map_hash_hex': '2' * 32}])
            self.assertEqual(result['matched_pairs'], 1)
            self.assertEqual(result['name_present_hash_mismatch_pairs'], 2)
            self.assertEqual(result['maps_with_multiple_recorded_hashes'], 1)
            self.assertEqual(next(p for p in result['pairs'] if p['status'] == 'matched')['map'], 'other_name')


if __name__ == '__main__':
    unittest.main()

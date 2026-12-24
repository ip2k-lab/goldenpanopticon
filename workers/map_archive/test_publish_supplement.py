import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from publish_supplement import publish


class PublishSupplementTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.archive, self.stage = root / 'maps', root / 'stage'
        for path in (self.archive / 'verification', self.archive / 'fastdl', self.stage / 'fastdl'):
            path.mkdir(parents=True)
        self.baseline = self.archive / 'verification/index.json'
        self.baseline.write_text(json.dumps({'assets': [], 'invalid_assets': []}))
        data = b'private synthetic compressed data'
        (self.stage / 'fastdl/synthetic.bsp.bz2').write_bytes(data)
        self.entry = {'filename': 'synthetic.bsp.bz2', 'classification': 'bsp', 'bsp_valid': True,
                      'geometry_directory_valid': True, 'compressed_stream_crc_valid': True,
                      'map_hash_hex': '1' * 32, 'compressed_bytes': len(data),
                      'compressed_sha256': hashlib.sha256(data).hexdigest()}
        self.write_receipts()
        demo = root / 'derived/sessions' / ('a' * 64)
        demo.mkdir(parents=True)
        (demo / 'manifest.json').write_text(json.dumps({'source': {'sha256': demo.name, 'map': 'synthetic'}}))
        (demo / 'gameplay.json').write_text(json.dumps({'source': {'sha256': demo.name}, 'map': 'synthetic',
            'map_observations': [{'map': 'synthetic', 'map_hash_basis': 'server_info_opaque_16_bytes',
                                  'map_hash_hex': '1' * 32}]}))
    def tearDown(self):
        self.temp.cleanup()
    def write_receipts(self):
        (self.stage / 'verified.json').write_text(json.dumps({'assets': [self.entry]}))
    def test_additive_idempotent_and_baseline_unchanged(self):
        before = self.baseline.read_bytes()
        self.assertEqual(publish(self.archive, self.stage, 'supplement.json'), 1)
        index = self.archive / 'verification/supplement.json'
        initial = index.read_bytes()
        self.assertEqual(publish(self.archive, self.stage, 'supplement.json'), 1)
        self.assertEqual(index.read_bytes(), initial)
        self.assertEqual(self.baseline.read_bytes(), before)
        self.assertEqual((self.archive/'fastdl/synthetic.bsp.bz2').read_bytes(), (self.stage/'fastdl/synthetic.bsp.bz2').read_bytes())
        self.assertNotEqual((self.archive/'fastdl/synthetic.bsp.bz2').stat().st_ino, (self.stage/'fastdl/synthetic.bsp.bz2').stat().st_ino)
    def test_mismatch_and_collision_do_not_publish_index(self):
        self.entry['map_hash_hex'] = '2' * 32
        self.write_receipts()
        with self.assertRaises(ValueError): publish(self.archive, self.stage, 'supplement.json')
        self.entry['map_hash_hex'] = '1' * 32
        self.write_receipts()
        (self.archive/'fastdl/synthetic.bsp.bz2').write_bytes(b'other')
        with self.assertRaises(ValueError): publish(self.archive, self.stage, 'supplement.json')
        self.assertFalse((self.archive/'verification/supplement.json').exists())


if __name__ == '__main__':
    unittest.main()

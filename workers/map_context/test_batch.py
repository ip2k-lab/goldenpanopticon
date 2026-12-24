"""Batch regressions use invented demos, actual synthetic BSPs and receipt bytes."""
import bz2
import hashlib
import json
from pathlib import Path
import struct
import tempfile
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from .assets import inspect_bsp
from .batch import batch
from .io import atomic_json
from .library import choose, prepared_world, receipts, verify_compressed, Unavailable, REQUIRED_VERIFIER_REVISION
from .test_map_context import bsp_bytes, sources, FLOOR, SKY

APPROVED = 'c' * 64


class BatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.root = Path(self.temp.name)
        self.sessions = self.root / 'sessions'; self.sessions.mkdir()
        self.maps = self.root / 'maps'; self.maps.mkdir()
        self.state = self.root / 'state'; self.receipts = self.root / 'receipts'; self.receipts.mkdir()
        self.data = bsp_bytes([FLOOR, SKY]); self.compressed = bz2.compress(self.data)
        (self.maps / 'synthetic.bsp.bz2').write_bytes(self.compressed)
        actual = inspect_bsp(self.data)
        self.receipt = dict(actual, filename='synthetic.bsp.bz2', bsp_bytes=len(self.data),
            compressed_bytes=len(self.compressed), compressed_sha256=hashlib.sha256(self.compressed).hexdigest(),
            verifier_revision=REQUIRED_VERIFIER_REVISION, bsp_valid=True, classification='bsp', compressed_stream_crc_valid=True, verified_utc='2026-01-01')
        atomic_json(self.receipts / 'synthetic.json', self.receipt)
        self.demo = self.add_demo('a' * 64)
    def tearDown(self): self.temp.cleanup()
    def add_demo(self, sha):
        directory = self.sessions / sha; directory.mkdir()
        manifest, gameplay = sources(self.data)
        manifest['source']['sha256'] = sha
        gameplay['source'].update(sha256=sha, generation=1, parser_revision=APPROVED)
        atomic_json(directory / 'manifest.json', manifest); atomic_json(directory / 'gameplay.json', gameplay)
        return directory
    def run_batch(self, **kwargs):
        return batch(self.sessions, self.receipts, self.maps, self.state, {APPROVED}, **kwargs)
    def test_separate_speech_root_controls_manifest_and_missing_never_falls_back(self):
        speech = self.root / 'speech'; (speech / self.demo.name).mkdir(parents=True)
        corrected = json.loads((self.demo / 'manifest.json').read_text())
        corrected['correction'] = 1
        atomic_json(speech / self.demo.name / 'manifest.json', corrected)
        result = self.run_batch(speech_sessions=speech)
        self.assertEqual(result['counts']['written'], 1)
        self.assertEqual(result['outputs'][0]['manifest_sha256'], hashlib.sha256((speech / self.demo.name / 'manifest.json').read_bytes()).hexdigest())
        (speech / self.demo.name / 'manifest.json').unlink()
        self.assertEqual(self.run_batch(speech_sessions=speech)['reasons']['manifest_missing'], 1)

    def test_local_library_cap_is_separate_and_enforced_before_reading(self):
        with patch('workers.map_context.assets.MAX_COMPRESSED', 1):
            verify_compressed(self.receipt, self.maps)
            with prepared_world(self.receipt, self.maps, self.root):
                pass
        with patch('workers.map_context.library.MAX_LIBRARY_COMPRESSED', len(self.compressed) - 1):
            with self.assertRaisesRegex(Unavailable, 'asset_budget_exceeded'):
                verify_compressed(self.receipt, self.maps)
            with self.assertRaisesRegex(Unavailable, 'asset_budget_exceeded'):
                with prepared_world(self.receipt, self.maps, self.root):
                    pass
    def test_concatenated_bzip_streams_and_invalid_tail(self):
        split = len(self.data) // 2
        encoded_data = bz2.compress(self.data[:split]) + bz2.compress(self.data[split:])
        path = self.maps / 'synthetic.bsp.bz2'
        corrupt = bytearray(encoded_data); corrupt[-2] ^= 1
        for data, succeeds in ((encoded_data, True), (encoded_data + b'junk', False),
                               (encoded_data + bz2.compress(b'x')[:-1], False),
                               (bytes(corrupt), False)):
            path.write_bytes(data)
            receipt = dict(self.receipt, compressed_bytes=len(data),
                           compressed_sha256=hashlib.sha256(data).hexdigest())
            if succeeds:
                with prepared_world(receipt, self.maps, self.root):
                    pass
            else:
                with self.assertRaises((ValueError, OSError, EOFError)):
                    with prepared_world(receipt, self.maps, self.root):
                        pass
            self.assertFalse((self.root / 'world.bsp').exists())
    def test_idempotent_and_only_one_asset_load(self):
        self.add_demo('b' * 64)
        first = self.run_batch()
        self.assertEqual(first['counts']['written'], 2); self.assertEqual(first['counts']['assets_loaded'], 1)
        self.assertEqual(first['summary']['EXT'], 2)
        before = (self.demo / 'map_context.json').stat().st_mtime_ns
        second = self.run_batch()
        self.assertEqual(second['counts']['unchanged'], 2); self.assertNotIn('assets_loaded', second['counts'])
        self.assertEqual((self.demo / 'map_context.json').stat().st_mtime_ns, before)
        self.assertFalse((self.state / 'scratch/world.bsp').exists())
        self.assertEqual(len(list(self.state.glob('*/revisions/*.json'))), 2)
    def test_source_generation_and_checksum_independently_rerun(self):
        self.run_batch()
        source = self.demo / 'gameplay.json'; value = json.loads(source.read_bytes())
        value['source']['generation'] = 2; atomic_json(source, value)
        self.assertEqual(self.run_batch()['outputs'][0]['generation'], 2)
        # Even an equal-generation byte change invalidates prior context binding.
        value['events'][0]['demo_tick'] += 1; atomic_json(source, value)
        self.assertEqual(self.run_batch()['outputs'][0]['generation'], 3)
        self.assertEqual(len(list((self.state / self.demo.name / 'revisions').glob('*.json'))), 3)
    def test_implementation_and_asset_receipt_rerun(self):
        self.run_batch()
        with patch('workers.map_context.batch.implementation_sha', return_value='d' * 64):
            self.assertEqual(self.run_batch()['outputs'][0]['generation'], 2)
        self.receipt['map_revision'] += 1; atomic_json(self.receipts / 'synthetic.json', self.receipt)
        # The changed current receipt is rechecked against the original BSP.
        self.assertEqual(self.run_batch()['counts']['failed'], 1)
    def test_only_current_parser_and_library_receipt_are_accepted(self):
        with self.assertRaisesRegex(ValueError, 'exactly one current'):
            batch(self.sessions, self.receipts, self.maps, self.state, {APPROVED, 'e' * 64})
        original = (self.maps / 'synthetic.bsp.bz2').read_bytes()
        self.receipt['verifier_revision'] = 'map-library-v4'
        atomic_json(self.receipts / 'synthetic.json', self.receipt)
        self.assertEqual(self.run_batch()['reasons']['library_geometry_missing'], 1)
        self.assertFalse((self.demo / 'map_context.json').exists())
        self.receipt['verifier_revision'] = REQUIRED_VERIFIER_REVISION
        atomic_json(self.receipts / 'synthetic.json', self.receipt)
        self.assertEqual(self.run_batch()['counts']['written'], 1)
        self.assertEqual(self.run_batch()['counts']['unchanged'], 1)
        self.assertEqual((self.maps / 'synthetic.bsp.bz2').read_bytes(), original)

    def test_corrupt_current_repairs_without_new_generation(self):
        self.run_batch(); before = (self.demo / 'map_context.json').read_bytes()
        (self.demo / 'map_context.json').write_bytes(b'corrupt')
        result = self.run_batch()
        self.assertEqual(result['outputs'][0]['generation'], 1)
        self.assertEqual((self.demo / 'map_context.json').read_bytes(), before)
    def test_reserved_generation_recovers_after_failed_publication(self):
        from . import batch as module
        original = module.atomic_bytes
        def fail(path, data):
            if Path(path).name == 'map_context.json': raise OSError('injected publication failure')
            return original(path, data)
        with patch.object(module, 'atomic_bytes', side_effect=fail):
            self.assertEqual(self.run_batch()['counts']['failed'], 1)
        self.assertFalse((self.demo / 'map_context.json').exists())
        ledger = json.loads((self.state / self.demo.name / 'generation.json').read_bytes())
        self.assertEqual(ledger['generation'], 1)
        recovered = self.run_batch(); self.assertEqual(recovered['outputs'][0]['generation'], 1)
    def test_changed_inputs_during_geometry_do_not_publish(self):
        from . import batch as module
        original = module.build
        def change(*args, **kwargs):
            result = original(*args, **kwargs)
            value = json.loads((self.demo / 'gameplay.json').read_bytes()); value['source']['generation'] = 2
            atomic_json(self.demo / 'gameplay.json', value)
            return result
        with patch.object(module, 'build', side_effect=change):
            result = self.run_batch()
        self.assertEqual(result['reasons']['source_changed_during_estimate'], 1)
        self.assertFalse((self.demo / 'map_context.json').exists())
        self.assertEqual(self.run_batch()['outputs'][0]['gameplay_generation'], 2)
    def test_allowlist_and_private_validation_generation_rejected(self):
        path = self.demo / 'gameplay.json'; value = json.loads(path.read_bytes())
        value['source']['parser_revision'] = 'e' * 64; atomic_json(path, value)
        self.assertEqual(self.run_batch()['reasons']['producer_not_allowlisted'], 1)
        value['source'].update(parser_revision=APPROVED, generation={'scope': 'validation'})
        atomic_json(path, value)
        self.assertEqual(self.run_batch()['reasons']['production_generation_invalid'], 1)
    def test_invalid_receipt_does_not_become_geometry_permission(self):
        self.receipt.update(bsp_valid=False, geometry_hash_valid=True)
        atomic_json(self.receipts / 'synthetic.json', self.receipt)
        result = self.run_batch()
        self.assertEqual(result['reasons']['library_geometry_rejected'], 1)
        self.assertFalse((self.demo / 'map_context.json').exists())
    def test_hashes_and_bounds_checked_and_prior_output_retained(self):
        self.run_batch(); old = (self.demo / 'map_context.json').read_bytes()
        path = self.demo / 'gameplay.json'; value = json.loads(path.read_bytes()); value['source']['generation'] = 2
        atomic_json(path, value)
        (self.maps / 'synthetic.bsp.bz2').write_bytes(self.compressed[:-1])
        self.assertEqual(self.run_batch()['counts']['failed'], 1)
        self.assertEqual((self.demo / 'map_context.json').read_bytes(), old)
        self.assertFalse((self.state / 'scratch/world.bsp').exists())
    def test_bounded_partial_and_resume(self):
        self.add_demo('b' * 64)
        first = self.run_batch(limit=1)
        self.assertEqual(first['status'], 'bounded_partial'); self.assertEqual(first['counts']['written'], 1)
        resumed = self.run_batch(limit=1); self.assertEqual(resumed['counts']['written'], 1)
        self.assertEqual(resumed['counts']['unchanged'], 1)
    def test_sigkill_reserved_revision_resumes_and_reclaims_one_bsp(self):
        marker = self.root / 'ready'
        code = '''import sys,time\nfrom pathlib import Path\nfrom workers.map_context import batch as m\noriginal=m.atomic_bytes\ndef stop(path,data):\n if Path(path).name=='map_context.json':\n  Path(sys.argv[5]).write_text('ready')\n  time.sleep(60)\n return original(path,data)\nm.atomic_bytes=stop\nm.batch(sys.argv[1],sys.argv[2],sys.argv[3],sys.argv[4],{'c'*64})\n'''
        child = subprocess.Popen([sys.executable, '-c', code, str(self.sessions), str(self.receipts), str(self.maps), str(self.state), str(marker)])
        try:
            deadline = time.monotonic() + 15
            while not marker.exists() and time.monotonic() < deadline: time.sleep(0.02)
            self.assertTrue(marker.exists()); child.kill(); child.wait(timeout=5)
            self.assertFalse((self.demo / 'map_context.json').exists())
            self.assertTrue((self.state / 'scratch/world.bsp').exists())
            result = self.run_batch(); self.assertEqual(result['outputs'][0]['generation'], 1)
            self.assertFalse((self.state / 'scratch/world.bsp').exists())
        finally:
            if child.poll() is None: child.kill(); child.wait()
    def test_alias_receipts_require_entity_disambiguation(self):
        other = dict(self.receipt, filename='alias.bsp.bz2', entity_lump_sha256='f' * 64)
        with self.assertRaisesRegex(Unavailable, 'ambiguous'):
            choose({'one':self.receipt,'two':other}, 'different_name', self.receipt['map_hash_hex'])
        self.assertEqual(choose({'one':self.receipt,'two':other}, 'synthetic', self.receipt['map_hash_hex']),self.receipt)
    def test_latest_invalid_receipt_wins(self):
        newer = dict(self.receipt, bsp_valid=False, verified_utc='2026-02-01')
        atomic_json(self.receipts / 'synthetic.invalid.json', newer)
        self.assertFalse(receipts(self.receipts)['synthetic.bsp.bz2']['bsp_valid'])
    def test_full_index_keeps_rejected_identity_separate_from_usability(self):
        path = self.root / 'index.json'
        atomic_json(path, {'assets': [], 'invalid_assets': [dict(self.receipt, bsp_valid=False)]})
        with self.assertRaisesRegex(Unavailable, 'rejected'):
            choose(receipts(path), 'synthetic', self.receipt['map_hash_hex'])
    def test_missing_timing_manifest_has_typed_reason(self):
        (self.demo / 'manifest.json').unlink()
        self.assertEqual(self.run_batch()['reasons']['manifest_missing'], 1)
    def test_cache_does_not_trust_old_compressed_receipt(self):
        self.run_batch(); old = (self.demo / 'map_context.json').read_bytes()
        changed = self.compressed[:-1] + bytes([self.compressed[-1] ^ 1])
        (self.maps / 'synthetic.bsp.bz2').write_bytes(changed)
        self.assertEqual(self.run_batch()['counts']['failed'], 1)
        self.assertEqual((self.demo / 'map_context.json').read_bytes(), old)
    def test_staging_reads_original_inputs_without_producer_writes(self):
        before = {p.name:p.read_bytes() for p in self.demo.iterdir()}
        staging = self.root / 'staging'
        result = self.run_batch(output_root=staging)
        self.assertEqual(result['output_mode'], 'staged')
        self.assertTrue((staging / self.demo.name / 'map_context.json').exists())
        self.assertEqual({p.name:p.read_bytes() for p in self.demo.iterdir()}, before)
    def test_raw_compressed_entity_receipt_and_canonical_entity_hash(self):
        from srctools.binformat import compress_lzma
        headers = [list(struct.unpack_from('<4i', self.data, 8 + 16 * i)) for i in range(64)]
        lumps = [self.data[o:o+n] for o,n,_,_ in headers]
        original_entity_sha = hashlib.sha256(lumps[0]).hexdigest()
        headers[0][3] = len(lumps[0]); lumps[0] = compress_lzma(lumps[0])
        offset = 1036
        for h,lump in zip(headers,lumps): h[0]=offset;h[1]=len(lump);offset+=len(lump)
        data = self.data[:8] + b''.join(struct.pack('<4i',*h) for h in headers) + self.data[1032:1036] + b''.join(lumps)
        compressed = bz2.compress(data); (self.maps/'synthetic.bsp.bz2').write_bytes(compressed)
        receipt = dict(self.receipt, **inspect_bsp(data))
        receipt.update(bsp_bytes=len(data),compressed_bytes=len(compressed),
            compressed_sha256=hashlib.sha256(compressed).hexdigest(),entity_lump_sha256=hashlib.sha256(lumps[0]).hexdigest())
        atomic_json(self.receipts/'synthetic.json',receipt)
        result=self.run_batch();self.assertEqual(result['counts']['written'],1)
        output=json.loads((self.demo/'map_context.json').read_bytes())
        self.assertEqual(output['asset']['entity_lump_sha256'],original_entity_sha)
        self.assertNotEqual(output['asset']['entity_lump_sha256'],receipt['entity_lump_sha256'])
    def test_orphan_bsp_reclaimed_under_batch_lock(self):
        scratch=self.state/'scratch';scratch.mkdir(parents=True);(scratch/'world.bsp').write_bytes(b'orphan')
        self.run_batch();self.assertFalse((scratch/'world.bsp').exists())


if __name__ == '__main__': unittest.main()

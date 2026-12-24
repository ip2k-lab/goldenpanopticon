import json
import hashlib
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import dispatch
import player_events as packets


class PacketStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.session = self.root / 'sessions' / ('a' * 64)
        self.session.mkdir(parents=True)
        self.store = self.root / 'private-revisions'
        self.ledger = self.root / 'ledgers' / 'packet.json'
        self.source = self.root / 'input.dem'
        self.source.write_bytes(b'synthetic')
        self.obj = {'sha256': 'a' * 64, 'bytes': 9}
        self.revision = 'b' * 64
        self.calls = []

    def fake_extract(self, args, **kwargs):
        self.calls.append(args)
        def arg(name):
            return args[args.index(name) + 1]
        source = {'sha256': self.obj['sha256'],
                  'extractor_revision': arg('--parser-revision'),
                  'generation': int(arg('--player-events-generation')), 'completeness': 'complete', 'last_certain_tick': None}
        Path(arg('--player-events-output')).write_text(json.dumps({
            'schema_version': 1, 'source': source, 'census': [], 'events': []}))
        Path(arg('--private-native-audit')).write_text(json.dumps({
            'record': 'header', 'source': {'sha256': source['sha256'],
                'parser_revision': source['extractor_revision']}}) + '\n' +
            json.dumps({'record': 'summary', 'complete': True}) + '\n')
        return subprocess.CompletedProcess(args, 0)

    def run_packet(self):
        with patch.object(packets.subprocess, 'run', side_effect=self.fake_extract):
            return packets.process(Path('/synthetic/binary'), self.revision, self.obj,
                self.source, self.session, 30, self.ledger, self.store,
                dispatch.reserve_generation)

    def test_valid_pair_retains_exact_bytes_receipt_and_skips_retry(self):
        self.assertEqual(self.run_packet(), 'written')
        current = self.session / 'player-events.json'
        receipt = json.loads((self.session / 'player-events-receipt.json').read_text())
        saved = self.store / self.obj['sha256'] / str(receipt['source']['generation'])
        self.assertEqual(current.read_bytes(), (saved / 'packet.json').read_bytes())
        self.assertEqual(packets.digest(current), receipt['packet_sha256'])
        self.assertEqual(self.run_packet(), 'current')
        self.assertEqual(len(self.calls), 1)
        self.assertFalse((saved.parent / '.staging').exists())

    def test_verified_prefix_is_sealed_and_invalid_finality_fails_closed(self):
        original = self.fake_extract
        def prefix(args, **kwargs):
            self.assertIn('--allow-truncated', args)
            original(args, **kwargs)
            packet = Path(args[args.index('--player-events-output') + 1])
            audit = Path(args[args.index('--private-native-audit') + 1])
            data = json.loads(packet.read_text())
            data['source'].update(completeness='truncated', last_certain_tick=42)
            packet.write_text(json.dumps(data))
            lines = audit.read_text().splitlines()
            lines[-1] = json.dumps({'record': 'summary', 'complete': False})
            audit.write_text('\n'.join(lines) + '\n')
        with patch.object(packets.subprocess, 'run', side_effect=prefix):
            self.assertEqual(packets.process(Path('/synthetic'), self.revision, self.obj,
                self.source, self.session, 30, self.ledger, self.store, dispatch.reserve_generation), 'written')
            self.assertTrue(packets.is_current(self.session, self.store, self.obj['sha256'], self.revision))
            self.assertEqual(packets.process(Path('/synthetic'), self.revision, self.obj,
                self.source, self.session, 30, self.ledger, self.store, dispatch.reserve_generation), 'current')
        generation = json.loads(self.ledger.read_text())['generation']
        saved = self.store / self.obj['sha256'] / str(generation)
        packet, audit = saved / 'packet.json', saved / 'audit.jsonl'
        data = json.loads(packet.read_text())
        for status, tick in [('truncated', None), ('truncated', True), ('complete', 42), ('unknown', 42)]:
            data['source'].update(completeness=status, last_certain_tick=tick)
            packet.write_text(json.dumps(data))
            with self.assertRaises(ValueError):
                packets.validate(packet, audit, self.obj['sha256'], self.revision, generation)
        data['source'].update(completeness='truncated', last_certain_tick=42)
        packet.write_text(json.dumps(data))
        audit.write_text(audit.read_text().replace('false', 'true'))
        with self.assertRaises(ValueError):
            packets.validate(packet, audit, self.obj['sha256'], self.revision, generation)

    def test_new_revision_increases_generation_retains_history(self):
        self.run_packet()
        before = json.loads(self.ledger.read_text())['generation']
        self.revision = 'c' * 64
        self.run_packet()
        after = json.loads(self.ledger.read_text())['generation']
        self.assertGreater(after, before)
        self.assertTrue((self.store / self.obj['sha256'] / str(before) / 'audit.jsonl').exists())

    def test_failure_consumes_generation_preserves_current_and_cleans_scratch(self):
        self.run_packet()
        before = (self.session / 'player-events.json').read_bytes()
        old_generation = json.loads(self.ledger.read_text())['generation']
        self.revision = 'c' * 64
        with patch.object(packets.subprocess, 'run', side_effect=subprocess.TimeoutExpired('synthetic', 1)):
            with self.assertRaises(subprocess.TimeoutExpired):
                packets.process(Path('/synthetic/binary'), self.revision, self.obj,
                    self.source, self.session, 1, self.ledger, self.store,
                    dispatch.reserve_generation)
        self.assertGreater(json.loads(self.ledger.read_text())['generation'], old_generation)
        self.assertEqual((self.session / 'player-events.json').read_bytes(), before)
        self.assertFalse((self.store / self.obj['sha256'] / '.staging').exists())

    def test_missing_ledger_does_not_reset_existing_packet(self):
        self.run_packet()
        self.ledger.unlink()
        self.revision = 'c' * 64
        with self.assertRaises(ValueError):
            self.run_packet()
        self.assertFalse(self.ledger.exists())

    def test_tampered_private_audit_is_not_current(self):
        self.run_packet()
        generation = json.loads(self.ledger.read_text())['generation']
        saved = self.store / self.obj['sha256'] / str(generation)
        (saved / 'audit.jsonl').write_text('{}\n')
        self.assertFalse(packets.is_current(self.session, self.store, self.obj['sha256'], self.revision))

    def test_partial_selection_after_crash_requires_retry(self):
        self.run_packet()
        (self.session / 'player-events-receipt.json').unlink()
        self.assertEqual(self.run_packet(), 'written')
        self.assertEqual(len(self.calls), 2)

    def test_incomplete_audit_and_wrong_provenance_rejected(self):
        self.run_packet()
        generation = json.loads(self.ledger.read_text())['generation']
        saved = self.store / self.obj['sha256'] / str(generation)
        with self.assertRaises(ValueError):
            packets.validate(saved / 'packet.json', saved / 'audit.jsonl', 'd' * 64, self.revision, generation)
        (saved / 'audit.jsonl').write_text(json.dumps({'record': 'header'}) + '\n')
        with self.assertRaises(ValueError):
            packets.validate(saved / 'packet.json', saved / 'audit.jsonl', self.obj['sha256'], self.revision, generation)

    def test_dispatcher_real_subprocess_creates_both_streams_then_skips(self):
        archive = self.root / 'archive'
        raw = archive / 'raw'
        raw.mkdir(parents=True)
        demo = hashlib.sha256(b'synthetic').hexdigest()
        (raw / (demo + '.dem')).write_bytes(b'synthetic')
        (raw / 'index.json').write_text(json.dumps({'schema_version': 1, 'objects': [{
            'sha256': demo, 'bytes': 9, 'path': 'raw/' + demo + '.dem'}]}))
        binary = self.root / 'synthetic-extractor'
        binary.write_text('#!' + sys.executable + '\n' + """
import json,sys
from pathlib import Path
a=sys.argv
def arg(k):return a[a.index(k)+1]
r=arg('--parser-revision');d=arg('--expected-sha256')
if '--output' in a:
 Path(arg('--output')).write_text(json.dumps({'source':{'sha256':d,'parser_revision':r}}))
else:
 Path(arg('--player-events-output')).write_text(json.dumps({'schema_version':1,'source':{'sha256':d,'extractor_revision':r,'generation':int(arg('--player-events-generation')),'completeness':'complete','last_certain_tick':None},'census':[],'events':[]}))
 Path(arg('--private-native-audit')).write_text(json.dumps({'record':'header','source':{'sha256':d,'parser_revision':r}})+'\\n'+json.dumps({'record':'summary','complete':True})+'\\n')
""")
        binary.chmod(0o700)
        native = self.root / 'independent-native-extractor'
        native.write_text(binary.read_text() + '\n# Independent native revision.\n')
        native.chmod(0o700)
        command = [sys.executable, str(Path(dispatch.__file__)), str(archive),
            '--extractor', str(binary), '--player-events', '--player-events-extractor', str(native), '--workers', '1', '--limit', '1',
            '--min-free-gib', '1']
        result = subprocess.run(command, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout)['status'], 'written')
        session = archive / 'derived/sessions' / demo
        self.assertTrue((session / 'gameplay.json').is_file())
        self.assertTrue((session / 'player-events.json').is_file())
        gameplay = json.loads((session / 'gameplay.json').read_text())
        packet = json.loads((session / 'player-events.json').read_text())
        self.assertEqual(gameplay['source']['parser_revision'], packets.digest(binary))
        self.assertEqual(packet['source']['extractor_revision'], 'sha256:' + packets.digest(native))
        self.assertNotEqual(packet['source']['extractor_revision'], gameplay['source']['parser_revision'])
        self.assertTrue((archive / 'derived/player-event-generations' / (demo + '.json')).is_file())
        retry = subprocess.run(command, capture_output=True, text=True, check=True)
        self.assertEqual(retry.stdout, '')
        # Enabling the separate chat pass later must not advance native/gameplay.
        previous_gameplay=(session/'gameplay.json').read_bytes()
        previous_packet=(session/'player-events.json').read_bytes()
        chat=self.root/'synthetic-chat-extractor'
        chat.write_text('#!'+sys.executable+'\n'+"""
import json,sys
from pathlib import Path
a=sys.argv
def arg(k):return a[a.index(k)+1]
Path(arg('--output')).write_text(json.dumps({'schema_version':1,'demo_sha256':arg('--expected-sha256'),'parser_revision':arg('--parser-revision'),'completeness':'complete','last_certain_tick':None,'entries':[]}))
""")
        chat.chmod(0o700)
        attestations=self.root/'chat-attestations'
        attestations.mkdir()
        combined=command+['--chat-extractor',str(chat),'--chat-attestations',str(attestations)]
        result=subprocess.run(combined,capture_output=True,text=True,check=True)
        self.assertEqual(json.loads(result.stdout)['status'],'current,chat:written')
        self.assertEqual((session/'gameplay.json').read_bytes(),previous_gameplay)
        self.assertEqual((session/'player-events.json').read_bytes(),previous_packet)
        self.assertEqual(json.loads((session/'chat.json').read_text())['parser_revision'],packets.digest(chat))
        self.assertEqual(subprocess.run(combined,capture_output=True,text=True,check=True).stdout,'')

    def test_validation_deadline_applies_to_current_audit_hashing(self):
        self.run_packet()
        with self.assertRaises(TimeoutError):
            packets.digest(self.session / 'player-events.json', deadline=0)
        self.assertFalse(packets.is_current(self.session, self.store, self.obj['sha256'], self.revision, deadline=0))

    def test_symlink_and_oversized_packet_rejected(self):
        self.run_packet()
        current = self.session / 'player-events.json'
        current.unlink()
        current.symlink_to(self.source)
        self.assertFalse(packets.is_current(self.session, self.store, self.obj['sha256'], self.revision))
        with patch.object(packets, 'MAX_PACKET', 1):
            self.assertFalse(packets.is_current(self.session, self.store, self.obj['sha256'], self.revision))


if __name__ == '__main__':
    unittest.main()

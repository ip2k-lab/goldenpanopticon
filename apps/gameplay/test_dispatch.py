import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dispatch


class GenerationTests(unittest.TestCase):
    def test_reservations_increase_even_when_clock_does_not(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(dispatch.time, 'time_ns', return_value=2_000_000):
            ledger = Path(folder) / 'ledger.json'
            self.assertEqual(dispatch.reserve_generation(ledger), 2000)
            self.assertEqual(dispatch.reserve_generation(ledger), 2001)
            self.assertEqual(json.loads(ledger.read_text())['generation'], 2001)

    def test_missing_ledger_preserves_existing_output(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            output = root / 'gameplay.json'
            output.write_text('existing')
            with self.assertRaises(ValueError):
                dispatch.reserve_generation(root / 'ledger.json', output)
            self.assertEqual(output.read_text(), 'existing')
            self.assertFalse((root / 'ledger.json').exists())

    def test_corrupt_ledger_is_not_replaced(self):
        with tempfile.TemporaryDirectory() as folder:
            ledger = Path(folder) / 'ledger.json'
            ledger.write_text('{"generation": true}')
            with self.assertRaises(ValueError):
                dispatch.reserve_generation(ledger)
            self.assertEqual(ledger.read_text(), '{"generation": true}')


class ChatStageTests(unittest.TestCase):
    def test_prefix_requires_valid_finality_and_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'source.dem'
            source.write_bytes(b'synthetic')
            obj = {'sha256': 'a' * 64, 'bytes': 9}
            session, ledger, receipt = root / 'session', root / 'ledger', root / 'protected' / 'receipt.json'
            def extract(args, **kwargs):
                self.assertIn('--allow-truncated', args)
                Path(args[args.index('--output') + 1]).write_text(json.dumps({
                    'schema_version': 1, 'demo_sha256': obj['sha256'], 'parser_revision': 'r',
                    'completeness': 'truncated', 'last_certain_tick': 42, 'entries': []}))
            with patch.object(dispatch.subprocess, 'run', side_effect=extract) as run:
                self.assertEqual(dispatch.process_chat(Path('/parser'), 'r', obj, source, session, 10, ledger, receipt), 'written')
                self.assertEqual(dispatch.process_chat(Path('/parser'), 'r', obj, source, session, 10, ledger, receipt), 'current')
                self.assertEqual(run.call_count, 1)
            data = json.loads((session / 'chat.json').read_text())
            for status, tick in [('truncated', None), ('truncated', True), ('complete', 42), ('unknown', 42)]:
                data.update(completeness=status, last_certain_tick=tick)
                (session / 'chat.json').write_text(json.dumps(data))
                self.assertFalse(dispatch.chat_current(session / 'chat.json', obj, 'r', ledger, receipt))

    def test_independent_generation_and_retry(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'source.dem'
            source.write_bytes(b'synthetic')
            session = root / 'session'
            session.mkdir()
            gameplay = session / 'gameplay.json'
            gameplay.write_text('unchanged')
            ledger = root / 'chat-generations' / 'ledger.json'
            obj = {'sha256': 'a' * 64, 'bytes': len(b'synthetic')}
            def extract(args, **kwargs):
                Path(args[args.index('--output') + 1]).write_text(json.dumps({
                    'schema_version': 1, 'demo_sha256': obj['sha256'],
                    'parser_revision': args[args.index('--parser-revision') + 1], 'completeness': 'complete', 'last_certain_tick': None, 'entries': []}))
            with patch.object(dispatch.subprocess, 'run', side_effect=extract):
                self.assertEqual(dispatch.process_chat(Path('/synthetic'), 'revision', obj, source, session, 10, ledger), 'written')
                self.assertEqual(dispatch.process_chat(Path('/synthetic'), 'revision', obj, source, session, 10, ledger), 'current')
            self.assertGreater(json.loads((session / 'chat.json').read_text())['generation'], 0)
            self.assertEqual(gameplay.read_text(), 'unchanged')
            ledger.unlink()
            with patch.object(dispatch.subprocess, 'run', side_effect=extract), self.assertRaises(ValueError):
                dispatch.process_chat(Path('/synthetic'), 'new-revision', obj, source, session, 10, ledger)
            self.assertEqual(gameplay.read_text(), 'unchanged')


class ChatIntegrationTests(unittest.TestCase):
    def test_current_gameplay_gets_only_additive_chat_and_retries_are_current(self):
        import contextlib
        import io
        import sys
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            raw = root / 'raw'
            raw.mkdir()
            source = raw / ('a' * 64 + '.dem')
            source.write_bytes(b'synthetic')
            obj = {'sha256': 'a' * 64, 'bytes': 9, 'path': 'raw/' + source.name}
            (raw / 'index.json').write_text(json.dumps({'schema_version': 1, 'objects': [obj]}))
            game = root / 'game-extractor'
            game.write_bytes(b'game')
            chat = root / 'chat-extractor'
            chat.write_bytes(b'chat')
            session = root / 'derived/sessions' / obj['sha256']
            session.mkdir(parents=True)
            old = json.dumps({'source': {'sha256': obj['sha256'], 'parser_revision': dispatch.sha256(game), 'generation': 1}, 'events': []})
            (session / 'gameplay.json').write_text(old)
            attestations = root.parent / (root.name + '-attestations')
            attestations.mkdir()
            self.addCleanup(attestations.rmdir)
            argv = ['dispatch', str(root), '--extractor', str(game), '--chat-extractor', str(chat), '--chat-attestations', str(attestations), '--limit', '1', '--workers', '1', '--min-free-gib', '1']
            def extract(args, **kwargs):
                self.assertEqual(Path(args[0]), chat.resolve())
                Path(args[args.index('--output') + 1]).write_text(json.dumps({
                    'schema_version': 1, 'demo_sha256': obj['sha256'],
                    'parser_revision': dispatch.sha256(chat), 'completeness': 'complete', 'last_certain_tick': None, 'entries': []}))
            with patch.object(sys, 'argv', argv), patch.object(dispatch.subprocess, 'run', side_effect=extract) as run, patch.object(dispatch.shutil, 'disk_usage', return_value=SimpleNamespace(free=2**40)), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(dispatch.main(), 0)
                self.assertEqual(dispatch.main(), 0)
                self.assertEqual(run.call_count, 1)
            self.assertEqual((session / 'gameplay.json').read_text(), old)
            self.assertFalse((root / 'derived/gameplay-generations').exists())
            data = json.loads((session / 'chat.json').read_text())
            self.assertTrue(dispatch.valid_chat_generation(data['generation']))
            ledger = root / 'derived/chat-generations' / (obj['sha256'] + '.json')
            (attestations / (obj['sha256'] + '.json')).unlink()
            ledger.unlink()
            with self.assertRaises(FileNotFoundError):
                dispatch.chat_current(session / 'chat.json', obj, dispatch.sha256(chat), ledger)

    def test_protected_receipt_detects_substitution_and_old_pair(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            session = root / 'session'
            source = root / 'source.dem'
            source.write_bytes(b'synthetic')
            ledger = root / 'ledger.json'
            receipt = root / 'protected' / 'receipt.json'
            obj = {'sha256': 'a' * 64, 'bytes': 9}
            def extract(args, **kwargs):
                stage = Path(args[args.index('--output') + 1])
                self.assertEqual(stage.parent, receipt.parent)
                stage.write_text(json.dumps({
                    'schema_version': 1, 'demo_sha256': obj['sha256'],
                    'parser_revision': 'r', 'completeness': 'complete', 'last_certain_tick': None, 'entries': []}))
            with patch.object(dispatch.subprocess, 'run', side_effect=extract):
                dispatch.process_chat(Path('/synthetic'), 'r', obj, source, session, 10, ledger, receipt)
                old_sidecar = (session / 'chat.json').read_bytes()
                old_receipt = receipt.read_bytes()
                self.assertTrue(dispatch.chat_current(session / 'chat.json', obj, 'r', ledger, receipt))
                (session / 'chat.json').write_bytes(old_sidecar + b' ')
                self.assertFalse(dispatch.chat_current(session / 'chat.json', obj, 'r', ledger, receipt))
                dispatch.process_chat(Path('/synthetic'), 'r', obj, source, session, 10, ledger, receipt)
                self.assertNotEqual(receipt.read_bytes(), old_receipt)
                (session / 'chat.json').write_bytes(old_sidecar)
                self.assertFalse(dispatch.chat_current(session / 'chat.json', obj, 'r', ledger, receipt))
                receipt.write_bytes(old_receipt)
                # A prior pair is rejected by the strictly newer generation ledger.
                self.assertFalse(dispatch.chat_current(session / 'chat.json', obj, 'r', ledger, receipt))

    def test_ledger_mismatch_and_invalid_generation_are_not_current(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            output = root / 'chat.json'
            ledger = root / 'ledger.json'
            obj = {'sha256': 'a' * 64}
            data = {'schema_version': 1, 'demo_sha256': obj['sha256'], 'parser_revision': 'r', 'generation': 10, 'completeness': 'complete', 'last_certain_tick': None, 'entries': []}
            output.write_text(json.dumps(data))
            ledger.write_text(json.dumps({'generation': 9}))
            with self.assertRaises(ValueError):
                dispatch.chat_current(output, obj, 'r', ledger)
            for generation in [True, False, 0, -1, 2**53]:
                data['generation'] = generation
                output.write_text(json.dumps(data))
                self.assertFalse(dispatch.chat_current(output, obj, 'r', ledger))


class TerminalChatTests(unittest.TestCase):
    def test_verified_truncation_is_terminal_but_transient_and_changed_inputs_are_not(self):
        import hashlib
        import subprocess
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'input.dem'
            source.write_bytes(b'truncated fixture')
            obj = {'sha256': hashlib.sha256(source.read_bytes()).hexdigest(), 'bytes': source.stat().st_size}
            receipt = root / 'protected' / (obj['sha256'] + '.json')
            ledger = root / 'ledger.json'
            session = root / 'session'
            def malformed(args, **kwargs):
                kwargs['stderr'].write(b'Error: Not enough data in the buffer to read all requested bits, requested to read 32 bits while only 8 bits are left\n')
                raise subprocess.CalledProcessError(1, args)
            with patch.object(dispatch.subprocess, 'run', side_effect=malformed) as run:
                self.assertEqual(dispatch.process_chat(Path('/parser'), 'rev1', obj, source, session, 10, ledger, receipt), 'malformed')
                self.assertEqual(dispatch.process_chat(Path('/parser'), 'rev1', obj, source, session, 10, ledger, receipt), 'malformed')
                self.assertEqual(run.call_count, 1)
                self.assertFalse((session / 'chat.json').exists())
                self.assertFalse(receipt.exists())
                self.assertEqual(dispatch.process_chat(Path('/parser'), 'rev1', obj, source, session, 10, ledger, receipt, True), 'malformed')
                self.assertEqual(run.call_count, 2)
                self.assertEqual(dispatch.process_chat(Path('/parser'), 'rev2', obj, source, session, 10, ledger, receipt), 'malformed')
                self.assertEqual(run.call_count, 3)
            source.write_bytes(b'corrupted fixture')
            with patch.object(dispatch.subprocess, 'run', side_effect=malformed), self.assertRaises(subprocess.CalledProcessError):
                dispatch.process_chat(Path('/parser'), 'rev2', obj, source, session, 10, ledger, receipt)
            source.write_bytes(b'truncated fixture')
            def transient(args, **kwargs):
                kwargs['stderr'].write(b'Error: temporary IO failure\n')
                raise subprocess.CalledProcessError(1, args)
            with patch.object(dispatch.subprocess, 'run', side_effect=transient), self.assertRaises(subprocess.CalledProcessError):
                dispatch.process_chat(Path('/parser'), 'rev3', obj, source, session, 10, ledger, receipt)

class NativeTerminalTests(unittest.TestCase):
    def test_native_truncation_does_not_block_chat_but_transient_fails(self):
        import contextlib
        import hashlib
        import io
        import subprocess
        import sys
        from types import SimpleNamespace
        for malformed in (True, False):
            with self.subTest(malformed=malformed), tempfile.TemporaryDirectory() as folder:
                root = Path(folder) / 'archive'; raw = root / 'raw'; raw.mkdir(parents=True)
                data = b'synthetic native input'; demo = hashlib.sha256(data).hexdigest()
                source = raw / (demo + '.dem'); source.write_bytes(data)
                (raw / 'index.json').write_text(json.dumps({'schema_version': 1, 'objects': [{'sha256': demo, 'bytes': len(data), 'path': 'raw/' + source.name}]}))
                game = Path(folder) / 'game'; game.write_bytes(b'game')
                native = Path(folder) / 'native'; native.write_bytes(b'native')
                chat = Path(folder) / 'chat'; chat.write_bytes(b'chat')
                attestations = Path(folder) / 'protected'; attestations.mkdir()
                session = root / 'derived' / 'sessions' / demo; session.mkdir(parents=True)
                (session / 'gameplay.json').write_text(json.dumps({'source': {'sha256': demo, 'parser_revision': dispatch.sha256(game), 'generation': 1}}))
                args = ['dispatch', str(root), '--extractor', str(game), '--player-events', '--player-events-extractor', str(native), '--chat-extractor', str(chat), '--chat-attestations', str(attestations), '--workers', '1', '--limit', '1', '--min-free-gib', '1']
                def native_failure(*args, **kwargs):
                    kwargs['stderr'].write((b'Error: Not enough data in the buffer to read all requested bits, requested to read 32 bits while only 8 bits are left\n' if malformed else b'Error: temporary IO failure\n'))
                    raise subprocess.CalledProcessError(1, 'native')
                with patch.object(sys, 'argv', args), patch.object(dispatch.player_events, 'is_current', return_value=False), patch.object(dispatch.player_events, 'process', side_effect=native_failure), patch.object(dispatch, 'process_chat', return_value='malformed') as chat_run, patch.object(dispatch.shutil, 'disk_usage', return_value=SimpleNamespace(free=2**40)), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(dispatch.main(), 0 if malformed else 1)
                marker = attestations / (demo + '.native.terminal.json')
                self.assertEqual(marker.exists(), malformed)
                self.assertEqual(chat_run.call_count, int(malformed))

if __name__ == '__main__':
    unittest.main()

"""Synthetic condition terminal receipts; no archive media or parser replay."""
import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import dispatch
import condition_rises


INCOMPLETE = b'Error: incomplete demo cannot establish condition rises\n'


class ConditionTerminalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.root = self.base / 'archive'
        (self.root / 'raw').mkdir(parents=True)
        self.binary = self.base / 'parser'
        self.binary.write_bytes(b'synthetic parser')
        self.revision = dispatch.sha256(self.binary)
        self.protected = self.base / 'protected'
        self.protected.mkdir()
        self.obj, self.source = self.add_source(b'synthetic incomplete')
        self.session = self.root / 'derived/sessions' / self.obj['sha256']
        self.ledger = self.root / 'derived/gameplay-generations' / (self.obj['sha256'] + '.json')
        self.receipt = self.protected / (self.obj['sha256'] + '.condition.json')

    def add_source(self, content):
        import hashlib
        digest = hashlib.sha256(content).hexdigest()
        source = self.root / 'raw' / (digest + '.dem')
        source.write_bytes(content)
        return {'sha256': digest, 'bytes': len(content), 'path': 'raw/' + source.name}, source

    def failure(self, message=INCOMPLETE, error=subprocess.CalledProcessError):
        def run(args, **kwargs):
            kwargs['stderr'].write(message)
            Path(args[args.index('--output') + 1]).write_bytes(b'partial output')
            raise error(1, args)
        return run

    def process(self, **kwargs):
        return dispatch.process(self.binary, self.revision, self.obj, self.source,
            self.session, 10, self.ledger, include_conditions=True, receipt=self.receipt, **kwargs)

    def successful(self, args, **kwargs):
        self.assertIn('--allow-truncated', args)
        digest = args[args.index('--expected-sha256') + 1]
        revision = args[args.index('--parser-revision') + 1]
        Path(args[args.index('--output') + 1]).write_text(json.dumps({
            'schema_version': 2, 'source': {'sha256': digest, 'parser_revision': revision,
                'condition_policy_sha256': condition_rises.POLICY, 'ordering': condition_rises.ORDERING,
                'completeness': 'truncated', 'last_certain_tick': 42},
            'events': [], 'event_order': [], 'condition_summary': {}}))

    def test_terminal_preserves_old_generation_and_retries_clear_only_after_success(self):
        self.session.mkdir(parents=True)
        old = '{"source":{"sha256":"historical"},"events":[]}'
        (self.session / 'gameplay.json').write_text(old)
        self.ledger.parent.mkdir(parents=True)
        self.ledger.write_text('{"generation":5}')
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.failure()) as run:
            self.assertEqual(self.process(), 'conditions:unavailable_structural_truncation')
            self.assertEqual(self.process(), 'conditions:unavailable_structural_truncation')
            self.assertEqual(run.call_count, 1)
            self.assertEqual(self.process(retry_terminal=True), 'conditions:unavailable_structural_truncation')
            self.assertEqual(run.call_count, 2)
        self.assertEqual((self.session / 'gameplay.json').read_text(), old)
        self.assertEqual(json.loads(self.ledger.read_text())['generation'], 5)
        self.assertFalse(list(self.session.glob('.*staging')))
        self.assertFalse(list(self.protected.glob('*staging')))
        marker = self.receipt.with_suffix('.terminal.json')
        self.assertEqual(json.loads(marker.read_text()), dispatch.terminal_record(self.obj, self.revision, True))
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.successful):
            self.assertEqual(self.process(retry_terminal=True), 'written')
        self.assertFalse(marker.exists())
        self.assertGreater(json.loads(self.ledger.read_text())['generation'], 5)
        self.assertEqual(self.process(), 'current')

    def test_old_schema2_rebuilt_once_with_prefix_flag(self):
        self.session.mkdir(parents=True)
        old = {'schema_version': 2, 'source': {'sha256': self.obj['sha256'],
            'parser_revision': self.revision, 'generation': 5,
            'condition_policy_sha256': condition_rises.POLICY, 'ordering': condition_rises.ORDERING},
            'events': [], 'event_order': [], 'condition_summary': {}}
        (self.session / 'gameplay.json').write_text(json.dumps(old))
        self.ledger.parent.mkdir(parents=True)
        self.ledger.write_text('{"generation":5}')
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.successful) as run:
            self.assertEqual(self.process(), 'written')
            self.assertEqual(self.process(), 'current')
            self.assertEqual(run.call_count, 1)
        data = json.loads((self.session / 'gameplay.json').read_text())
        self.assertEqual((data['source']['completeness'], data['source']['last_certain_tick']), ('truncated', 42))
        self.assertGreater(data['source']['generation'], 5)

    def test_exact_error_only_and_no_receipt_without_verified_bytes(self):
        messages = [b'Error: IO failure\n', INCOMPLETE + b'additional failure\n',
                    INCOMPLETE.replace(b'Error:', b'warning:'), b'x' * 4097]
        for message in messages:
            with self.subTest(message=message[:60]), patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.failure(message)):
                with self.assertRaises(subprocess.CalledProcessError):
                    self.process()
                self.assertFalse(self.receipt.with_suffix('.terminal.json').exists())
        def killed(args, **kwargs):
            kwargs['stderr'].write(INCOMPLETE)
            raise subprocess.CalledProcessError(-9, args)
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=killed):
            with self.assertRaises(subprocess.CalledProcessError):
                self.process()
            self.assertFalse(self.receipt.with_suffix('.terminal.json').exists())
        self.source.write_bytes(b'x' * self.obj['bytes'])
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.failure()):
            with self.assertRaises(subprocess.CalledProcessError):
                self.process()
        self.source.write_bytes(b'short')
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run') as run:
            with self.assertRaisesRegex(ValueError, 'size mismatch'):
                self.process()
            run.assert_not_called()

    def test_missing_protected_store_timeout_and_invalid_receipt_remain_retryable(self):
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'parser')):
            with self.assertRaises(subprocess.CalledProcessError):
                dispatch.process(self.binary, self.revision, self.obj, self.source,
                    self.session, 10, self.ledger, include_conditions=True)
        marker = self.receipt.with_suffix('.terminal.json')
        marker.write_text('invalid JSON')
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=subprocess.TimeoutExpired('parser', 10)):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.process()
        self.assertEqual(marker.read_text(), 'invalid JSON')
        self.assertFalse(list(self.protected.glob('*staging')))
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.successful):
            self.assertEqual(self.process(), 'written')
        self.assertFalse(marker.exists())

    def test_parser_policy_digest_and_bytes_are_bound_and_other_receipts_do_not_apply(self):
        marker = self.receipt.with_suffix('.terminal.json')
        record = dispatch.terminal_record(self.obj, self.revision, True)
        marker.write_text(json.dumps(record))
        self.assertTrue(dispatch.terminal_current(self.receipt, self.obj, self.revision, self.source, True))
        for field in ('parser_revision', 'demo_sha256', 'condition_policy_sha256'):
            marker.write_text(json.dumps({**record, field: 'other'}))
            with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.failure()) as run:
                self.process()
                self.assertEqual(run.call_count, 1)
        marker.write_text(json.dumps(dispatch.terminal_record(self.obj, self.revision)))
        self.assertFalse(dispatch.terminal_current(self.receipt, self.obj, self.revision, self.source, True))
        marker.write_text(json.dumps(record))
        self.source.write_bytes(b'x' * self.obj['bytes'])
        self.assertFalse(dispatch.terminal_current(self.receipt, self.obj, self.revision, self.source, True))
        corrected, corrected_source = self.add_source(b'corrected synthetic demo')
        with patch.object(condition_rises, 'require_capability'), patch.object(dispatch.subprocess, 'run', side_effect=self.successful):
            self.assertEqual(dispatch.process(self.binary, self.revision, corrected, corrected_source,
                self.session, 10, self.ledger, True, self.receipt), 'written')
        self.assertEqual(json.loads((self.session / 'gameplay.json').read_text())['source']['sha256'], corrected['sha256'])

    def invoke(self, objects, extra=()):
        (self.root / 'raw/index.json').write_text(json.dumps({'schema_version': 1, 'objects': objects}))
        args = ['dispatch', str(self.root), '--extractor', str(self.binary), '--condition-rises',
                '--chat-attestations', str(self.protected), '--workers', '1', '--min-free-gib', '1', *extra]
        out, err = io.StringIO(), io.StringIO()
        with patch.object(sys, 'argv', args), patch.object(condition_rises, 'require_capability'), patch.object(dispatch.shutil, 'disk_usage', return_value=SimpleNamespace(free=2**40)), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = dispatch.main()
        return result, [json.loads(line) for line in out.getvalue().splitlines()], [json.loads(line) for line in err.getvalue().splitlines()]

    def test_mixed_batch_partial_progress_counts_and_terminal_not_starving_limit(self):
        good, _ = self.add_source(b'good synthetic')
        bad, _ = self.add_source(b'unrelated synthetic failure')
        objects = [self.obj, good, bad, self.obj]
        def run(args, **kwargs):
            self.assertIn('--allow-truncated', args)
            digest = args[args.index('--expected-sha256') + 1]
            if digest == self.obj['sha256']:
                return self.failure()(args, **kwargs)
            if digest == bad['sha256']:
                return self.failure(b'Error: disk IO failure\n')(args, **kwargs)
            return self.successful(args, **kwargs)
        with patch.object(dispatch.subprocess, 'run', side_effect=run):
            code, rows, summaries = self.invoke(objects)
            self.assertEqual(code, 1)
            self.assertEqual(len(rows), 3)
            self.assertEqual(summaries[0], {'condition_available_current': 1,
                'condition_terminal_structural_truncation': 1, 'condition_pending_or_failed': 1})
            code, rows, summaries = self.invoke(objects, ['--limit', '1'])
            self.assertEqual(code, 1)
            self.assertEqual([row['demo_sha256'] for row in rows], [bad['sha256']])
            self.assertEqual(summaries[0]['condition_terminal_structural_truncation'], 1)
            code, rows, _ = self.invoke([self.obj], ['--retry-condition-terminal'])
            self.assertEqual(code, 0)
            self.assertEqual(len(rows), 1)

    def test_terminal_condition_absence_allows_independent_chat_and_counts_unattempted(self):
        chat = self.base / 'chat'; chat.write_bytes(b'chat')
        pending, _ = self.add_source(b'unattempted synthetic')
        with patch.object(dispatch.subprocess, 'run', side_effect=self.failure()) as run, patch.object(dispatch, 'process_chat', return_value='written') as chat_run:
            code, rows, summaries = self.invoke([self.obj, pending], ['--chat-extractor', str(chat), '--limit', '1'])
            self.assertEqual(code, 0)
            self.assertEqual(chat_run.call_count, 1)
            self.assertEqual(rows[0]['status'], 'conditions:unavailable_structural_truncation,chat:written')
            self.assertEqual(summaries[0], {'condition_available_current': 0,
                'condition_terminal_structural_truncation': 1, 'condition_pending_or_failed': 1})
            # Chat is still missing in this synthetic fixture, so retry its stage
            # without rerunning the condition parser.
            self.invoke([self.obj], ['--chat-extractor', str(chat)])
            self.assertEqual(run.call_count, 1)
            self.assertEqual(chat_run.call_count, 2)
        self.assertFalse((self.session / 'gameplay.json').exists())
        self.assertFalse(self.ledger.exists())

    def test_condition_progress_survives_later_unknown_stage_failure(self):
        chat = self.base / 'chat'; chat.write_bytes(b'chat')
        with patch.object(dispatch.subprocess, 'run', side_effect=self.successful), patch.object(dispatch, 'process_chat', side_effect=ValueError('unrelated')):
            code, rows, summaries = self.invoke([self.obj], ['--chat-extractor', str(chat)])
        self.assertEqual(code, 1)
        self.assertEqual(rows[0]['status'], 'failed:ValueError')
        self.assertEqual(rows[0]['gameplay_status'], 'written')
        self.assertEqual(summaries[0]['condition_available_current'], 1)


if __name__ == '__main__':
    unittest.main()

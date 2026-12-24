import contextlib
import io
import json
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'extractor/tools'))
import complete_events_queue as queue


class QueueInventory(unittest.TestCase):
    def setUp(self):
        # Scheduling and receipt tests use a store with enough room to accept work.
        disk_usage = patch.object(queue.shutil, 'disk_usage', return_value=SimpleNamespace(free=32 * 1024**3))
        disk_usage.start()
        self.addCleanup(disk_usage.stop)

    def test_restart_rejects_forged_finality_and_adopts_partial_receipt(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, store = base / 'archive', base / 'private'
            raw = root / 'raw'
            raw.mkdir(parents=True)
            store.mkdir(mode=0o700)
            data = b'prefix'
            digest = hashlib.sha256(data).hexdigest()
            source = raw / (digest + '.dem')
            source.write_bytes(data)
            (raw / 'index.json').write_text(json.dumps({'schema_version': 1, 'objects': [
                {'sha256': digest, 'path': 'raw/' + digest + '.dem'}]}))
            binary = base / 'extractor'
            binary.write_text('''#!/usr/bin/env python3
import hashlib,json,sys
source=hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest()
revision=sys.argv[sys.argv.index("--parser-revision")+1]
print(json.dumps({"record":"header","format":"tf2-private-native-events-v1","wire_encoding":"hex-lsb-first-with-bit-length","source":{"sha256":source,"parser_revision":revision,"map":"synthetic"}}))
print(json.dumps({"record":"summary","complete":False,"last_certain_tick":17,"observed_events":0,"inventory":{"outer_commands":{},"network_messages":{},"usermessage_types":{},"created_string_tables":{},"entity_updates":{}}}))
''')
            binary.chmod(0o700)
            revision = queue.archive_complete_events.digest_file(binary)
            directory = store / 'objects' / digest / revision
            directory.mkdir(parents=True, mode=0o700)
            output = directory / 'events.jsonl.gz'
            queue.archive_complete_events.archive(binary, source, output, True, expected_demo_sha=digest, expected_binary_sha=revision)
            receipt = directory / 'events.jsonl.gz.receipt.json'
            original = json.loads(receipt.read_text())
            forged = dict(original, complete=True, last_certain_tick=None)
            receipt.write_text(json.dumps(forged))
            queue.save_inventory(store / 'inventory.json', {digest: {'class': 'new', 'state': 'pending'}})
            argv = ['queue', str(root), '--store', str(store), '--binary', str(binary), '--allow-truncated']
            with patch.object(sys, 'argv', argv):
                with self.assertRaisesRegex(ValueError, 'finality mismatch'):
                    queue.main()
                receipt.write_text(json.dumps(original))
                self.assertEqual(queue.main(), 0)
            item = json.loads((store / 'inventory.json').read_text())['items'][digest]
            self.assertEqual((item['state'], item['last_certain_tick']), ('partial', 17))

    def test_new_source_retry_and_retained_historical(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, store = base / 'archive', base / 'private'
            raw = root / 'raw'
            raw.mkdir(parents=True)
            binary = base / 'extractor'
            binary.write_bytes(b'extractor')
            sources = [b'historical', b'new']
            digests = [hashlib.sha256(data).hexdigest() for data in sources]
            for digest, data in zip(digests, sources):
                (raw / (digest + '.dem')).write_bytes(data)

            def index(count):
                (raw / 'index.json').write_text(json.dumps({'schema_version': 1, 'objects': [
                    {'sha256': digest, 'path': 'raw/' + digest + '.dem'} for digest in digests[:count]]}))

            calls = []
            def archive(extractor, source, output, allow_truncated=False, **kwargs):
                calls.append(source.name)
                output.write_bytes(b'sealed')
                output.with_name(output.name + '.receipt.json').write_text(json.dumps({
                    'format': 'tf2-private-native-events-receipt-v1',
                    'demo_sha256': source.stem, 'extractor_sha256': queue.archive_complete_events.digest_file(extractor),
                    'gzip_sha256': hashlib.sha256(b'sealed').hexdigest(), 'gzip_bytes': 6,
                    'complete': True, 'last_certain_tick': None}))

            argv = ['queue', str(root), '--store', str(store), '--binary', str(binary)]
            index(1)
            with patch.object(sys, 'argv', argv), patch.object(queue.archive_complete_events, 'archive', side_effect=archive):
                queue.main()
                index(2)
                with patch.object(sys, 'argv', argv + ['--include-historical']):
                    queue.main()
                queue.main()
                binary.write_bytes(b'new extractor revision')
                queue.main()
            with patch.object(sys, 'argv', argv + ['--rebuild-revision']), patch.object(queue.archive_complete_events, 'archive', side_effect=archive):
                queue.main()
            items = json.loads((store / 'inventory.json').read_text())['items']
            self.assertEqual(items[digests[0]]['state'], 'pending')
            self.assertEqual(items[digests[1]]['state'], 'complete')
            self.assertEqual(calls, [digests[1] + '.dem', digests[1] + '.dem'])

    def test_decode_failure_does_not_starve_next_new_source(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, store = base / 'archive', base / 'private'
            raw = root / 'raw'
            raw.mkdir(parents=True)
            binary = base / 'extractor'
            binary.write_bytes(b'extractor')
            sources = [b'first', b'second']
            digests = sorted(hashlib.sha256(data).hexdigest() for data in sources)
            index = raw / 'index.json'
            index.write_text(json.dumps({'schema_version': 1, 'objects': []}))
            argv = ['queue', str(root), '--store', str(store), '--binary', str(binary)]
            with patch.object(sys, 'argv', argv):
                queue.main()
                for digest in digests:
                    (raw / (digest + '.dem')).write_bytes(b'fixture')
                index.write_text(json.dumps({'schema_version': 1, 'objects': [
                    {'sha256': digest, 'path': 'raw/' + digest + '.dem'} for digest in digests]}))
                with patch.object(queue.archive_complete_events, 'archive', side_effect=ValueError('private details')) as run:
                    self.assertEqual(queue.main(), 1)
                    self.assertEqual(queue.main(), 1)
            self.assertEqual([call.args[1].stem for call in run.call_args_list], digests)
            items = json.loads((store / 'inventory.json').read_text())['items']
            self.assertEqual([items[d]['last_error'] for d in digests], ['extraction_failed'] * 2)

    def test_failed_new_source_does_not_starve_fresh_historical(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, store = base / 'archive', base / 'private'
            raw = root / 'raw'
            raw.mkdir(parents=True)
            binary = base / 'extractor'
            binary.write_bytes(b'extractor')
            old, new = 'a' * 64, 'b' * 64
            index = raw / 'index.json'
            def write_index(ids):
                for digest in ids:
                    (raw / (digest + '.dem')).write_bytes(b'fixture')
                index.write_text(json.dumps({'schema_version': 1, 'objects': [
                    {'sha256': digest, 'path': 'raw/' + digest + '.dem'} for digest in ids]}))
            argv = ['queue', str(root), '--store', str(store), '--binary', str(binary), '--include-historical']
            write_index([old])
            with patch.object(sys, 'argv', argv), patch.object(queue.archive_complete_events, 'archive', side_effect=ValueError('fixture')) as run:
                # Establish the baseline without draining it.
                store.mkdir(mode=0o700)
                queue.discover(root, store)
                write_index([old, new])
                self.assertEqual(queue.main(), 1)
                self.assertEqual(queue.main(), 1)
            self.assertEqual([call.args[1].stem for call in run.call_args_list], [new, old])

    def test_new_arrival_discovered_during_historical_drain(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, store = base / 'archive', base / 'private'
            raw = root / 'raw'
            raw.mkdir(parents=True)
            binary = base / 'extractor'
            binary.write_bytes(b'extractor')
            old1, old2, new = 'a' * 64, 'b' * 64, 'c' * 64
            for digest in [old1, old2, new]:
                (raw / (digest + '.dem')).write_bytes(b'fixture')
            index = raw / 'index.json'
            def write_index(ids):
                index.write_text(json.dumps({'schema_version': 1, 'objects': [
                    {'sha256': digest, 'path': 'raw/' + digest + '.dem'} for digest in ids]}))
            calls = []
            def fail(extractor, source, output, allow_truncated=False, **kwargs):
                calls.append(source.stem)
                if len(calls) == 1:
                    write_index([old1, old2, new])
                raise ValueError('fixture')
            write_index([old1, old2])
            argv = ['queue', str(root), '--store', str(store), '--binary', str(binary), '--include-historical', '--limit', '3']
            with patch.object(sys, 'argv', argv), patch.object(queue.archive_complete_events, 'archive', side_effect=fail):
                self.assertEqual(queue.main(), 1)
            self.assertEqual(calls, [old1, new, old2])

    def test_baseline_pending_and_new_discovery_commit_together(self):
        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp)
            old, new = 'a' * 64, 'b' * 64
            with patch.object(queue.dispatch, 'worklist', return_value=[({'sha256': old}, Path('/old'))]):
                items, _ = queue.discover(Path('/unused'), store)
            self.assertEqual(items[old], {'class': 'historical', 'state': 'pending'})
            with patch.object(queue.dispatch, 'worklist', return_value=[({'sha256': old}, Path('/old')), ({'sha256': new}, Path('/new'))]):
                items, _ = queue.discover(Path('/unused'), store)
            saved = json.loads((store / 'inventory.json').read_text())['items']
            self.assertEqual(saved, items)
            self.assertEqual(saved[old]['state'], 'pending')
            self.assertEqual(saved[new], {'class': 'new', 'state': 'pending'})
            self.assertEqual((store / 'inventory.json').stat().st_mode & 0o777, 0o600)

    def test_malformed_inventory_does_not_get_replaced(self):
        with tempfile.TemporaryDirectory() as temp:
            store = Path(temp)
            path = store / 'inventory.json'
            path.write_text('{"format":"tf2-complete-events-queue-v1","items":{"../bad":{}}}')
            original = path.read_bytes()
            with self.assertRaises(ValueError):
                queue.discover(Path('/unused'), store)
            self.assertEqual(path.read_bytes(), original)


OK_BINARY = """#!/usr/bin/env python3
import hashlib,json,sys
source=hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest()
revision=sys.argv[sys.argv.index("--parser-revision")+1]
sys.stderr.write("x" * 200000)
print(json.dumps({"record":"header","format":"tf2-private-native-events-v1","wire_encoding":"hex-lsb-first-with-bit-length","source":{"sha256":source,"parser_revision":revision,"map":"synthetic"}}))
print(json.dumps({"record":"summary","complete":False,"last_certain_tick":9,"observed_events":0,"inventory":{"outer_commands":{},"network_messages":{},"usermessage_types":{},"created_string_tables":{},"entity_updates":{}}}))
"""

FAILING_BINARY = """#!/usr/bin/env python3
import sys
sys.stderr.write("noise " * 30000 + "\\n")
sys.stderr.write("context line\\n")
sys.stderr.write("Error: corrupt demo packet in /archive/raw/" + "ab" * 32 + ".dem at 11111111111111111\\n")
sys.exit(1)
"""


class FailedState(unittest.TestCase):
    """The terminal `failed` state, attempt limits and sanitized errors."""

    def setUp(self):
        disk_usage = patch.object(queue.shutil, 'disk_usage', return_value=SimpleNamespace(free=32 * 1024**3))
        disk_usage.start()
        self.addCleanup(disk_usage.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.root, self.store = self.base / 'archive', self.base / 'private'
        (self.root / 'raw').mkdir(parents=True)
        self.store.mkdir(mode=0o700)
        self.demo = hashlib.sha256(b'demo').hexdigest()
        (self.root / 'raw' / (self.demo + '.dem')).write_bytes(b'demo')
        (self.root / 'raw' / 'index.json').write_text(json.dumps({'schema_version': 1, 'objects': [
            {'sha256': self.demo, 'path': 'raw/' + self.demo + '.dem'}]}))
        self.binary = self.base / 'extractor'
        self.inventory()

    def binary_text(self, text):
        self.binary.write_text(text)
        self.binary.chmod(0o700)

    def inventory(self, **item):
        queue.save_inventory(self.store / 'inventory.json', {self.demo: dict({'class': 'new', 'state': 'pending'}, **item)})

    def item(self):
        return json.loads((self.store / 'inventory.json').read_text())['items'][self.demo]

    def run_queue(self, *extra, archive=None):
        argv = ['queue', str(self.root), '--store', str(self.store), '--binary', str(self.binary),
                '--allow-truncated', *extra]
        out = io.StringIO()
        with patch.object(sys, 'argv', argv), contextlib.redirect_stdout(out):
            if archive is None:
                code = queue.main()
            else:
                with patch.object(queue.archive_complete_events, 'archive', side_effect=archive) as run:
                    code = queue.main()
                    self.calls = run.call_count
        lines = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(lines[-1]['status'], 'summary')  # every run ends with one counts-only line
        self.summary = lines.pop()
        return code, lines

    def test_sanitize_error_strips_digests_paths_ids_and_caps(self):
        raw = 'bad /archive/raw/' + 'AB' * 32 + '.dem raw/' + 'cd' * 32 + ' id 11111111111111111 \x00\u00e9 ' + 'z' * 400
        text = queue.sanitize_error(raw)
        self.assertEqual(len(text), 200)
        self.assertTrue(text.endswith('...'))
        for leaked in ('/archive', 'raw/', 'AB' * 32, 'cd' * 32, '11111111111111111', '\x00', '\u00e9'):
            self.assertNotIn(leaked, text)
        self.assertEqual(queue.sanitize_error('event extractor failed: Error: truncated'),
                         'event extractor failed: Error: truncated')
        self.assertEqual(queue.sanitize_error('no digest ' + 'a' * 64 + ' here'), 'no digest <sha256> here')

    def test_failure_cells_for_every_state(self):
        revision = 'f' * 64
        cases = [  # state, attempts, max, -> state, counts as Job failure
            ('pending', 1, 5, 'pending', True),
            ('pending', 4, 5, 'pending', True),
            ('pending', 5, 5, 'failed', False),
            ('pending', 14, 5, 'failed', False),
            ('complete', 5, 5, 'complete', True),
            ('partial', 99, 5, 'partial', True),
        ]
        for state, attempts, limit, expected, counts in cases:
            with self.subTest(state=state, attempts=attempts):
                item = {'class': 'new', 'state': state, 'attempts': attempts}
                self.assertIs(queue.settle_failure(item, limit, revision, 'boom'), counts)
                self.assertEqual((item['state'], item['last_error'], item['last_error_detail']),
                                 (expected, 'extraction_failed', 'boom'))
                self.assertEqual(item.get('failed_extractor_sha256'), revision if expected == 'failed' else None)

    def test_signal_kill_cells_never_become_failed(self):
        for state, attempts in (('pending', 1), ('pending', 14), ('complete', 5)):
            item = {'class': 'new', 'state': state, 'attempts': attempts}
            self.assertIs(queue.settle_failure(item, 5, 'f' * 64, 'killed', terminal_ok=False), True)
            self.assertEqual((item['state'], 'failed_extractor_sha256' in item), (state, False))

    def test_failures_below_the_limit_fail_the_job_then_the_item_stops_failing_it(self):
        self.binary_text('x')
        fail = ValueError('event extractor failed: Error: bad')
        codes, statuses = [], []
        for _ in range(4):
            code, lines = self.run_queue('--max-attempts', '3', archive=fail)
            codes.append(code)
            statuses.append([line['status'] for line in lines])
        self.assertEqual(codes, [1, 1, 0, 0])
        self.assertEqual(statuses, [['extraction_failed'], ['extraction_failed'], ['failed'], []])
        item = self.item()
        self.assertEqual((item['state'], item['attempts'], item['last_error']), ('failed', 3, 'extraction_failed'))
        self.assertEqual(item['last_error_detail'], 'event extractor failed: Error: bad')
        self.assertEqual(self.calls, 0)  # the fourth run never selected it

    def test_log_line_and_item_carry_a_sanitized_bounded_error(self):
        self.binary_text(FAILING_BINARY)
        code, lines = self.run_queue('--max-attempts', '1')
        self.assertEqual(code, 0)
        self.assertEqual(lines[0]['status'], 'failed')
        error = lines[0]['error']
        self.assertEqual(error, self.item()['last_error_detail'])
        self.assertLessEqual(len(error), 200)
        self.assertIn('corrupt demo packet', error)
        for leaked in ('/archive', 'abab', '11111111111111111', 'noise'):
            self.assertNotIn(leaked, error)

    def test_pending_item_past_the_limit_gets_one_real_try_with_a_new_extractor(self):
        self.inventory(attempts=14, last_error='extraction_failed')
        self.binary_text(OK_BINARY)  # also writes 200 kB to stderr: must not deadlock
        code, lines = self.run_queue()
        self.assertEqual(code, 0)
        item = self.item()
        self.assertEqual((item['state'], item['last_certain_tick'], item['attempts']), ('partial', 9, 15))
        self.assertNotIn('last_error', item)
        self.assertEqual(lines, [{'demo_sha256': self.demo, 'status': 'partial'}])

    def test_pending_item_past_the_limit_fails_terminally_when_its_one_try_fails(self):
        self.inventory(attempts=14)
        self.binary_text(FAILING_BINARY)
        code, lines = self.run_queue()
        self.assertEqual((code, self.item()['state'], self.item()['attempts']), (0, 'failed', 15))
        self.assertEqual(lines[0]['status'], 'failed')

    def test_failed_item_is_skipped_until_the_binary_revision_changes(self):
        self.binary_text('first extractor')
        revision = queue.archive_complete_events.digest_file(self.binary)
        self.inventory(state='failed', attempts=5, failed_extractor_sha256=revision, last_error='extraction_failed')
        code, lines = self.run_queue(archive=ValueError('must not run'))
        self.assertEqual((code, lines, self.calls), (0, [], 0))
        self.binary_text('second extractor')
        code, lines = self.run_queue('--max-attempts', '2', archive=ValueError('still bad'))
        item = self.item()
        # one real try on the new revision: a failed retry returns to failed without failing the Job
        self.assertEqual((code, item['state'], item['attempts'], self.calls), (0, 'failed', 2, 1))
        self.assertEqual(lines[0]['status'], 'failed')
        self.assertEqual(item['failed_extractor_sha256'], queue.archive_complete_events.digest_file(self.binary))
        code, lines = self.run_queue('--max-attempts', '2', archive=ValueError('must not run'))
        self.assertEqual((code, lines, self.calls), (0, [], 0))

    def test_failed_item_without_a_revision_is_never_retried(self):
        self.binary_text('anything')
        self.inventory(state='failed', attempts=5)
        for extra in ((), ('--rebuild-revision',)):
            code, lines = self.run_queue(*extra, archive=ValueError('must not run'))
            self.assertEqual((code, lines, self.calls), (0, [], 0))

    def test_failed_item_that_succeeds_on_a_new_revision_becomes_partial(self):
        self.binary_text(OK_BINARY)
        self.inventory(state='failed', attempts=5, failed_extractor_sha256='e' * 64, last_error='extraction_failed',
                       last_error_detail='old')
        code, lines = self.run_queue()
        item = self.item()
        self.assertEqual((code, item['state'], item['attempts']), (0, 'partial', 5))
        for gone in ('last_error', 'last_error_detail', 'failed_extractor_sha256'):
            self.assertNotIn(gone, item)

    def test_rebuild_failure_never_downgrades_a_finished_item(self):
        self.binary_text('rebuild')
        self.inventory(state='complete', attempts=9, extractor_sha256='0' * 64, gzip_sha256='1' * 64)
        code, lines = self.run_queue('--rebuild-revision', '--max-attempts', '1', archive=ValueError('bad'))
        item = self.item()
        self.assertEqual((code, item['state'], lines[0]['status']), (1, 'complete', 'extraction_failed'))

    def test_malformed_output_is_a_per_source_failure(self):
        self.binary_text('x')
        for exc, text in ((KeyError('source'), 'malformed extractor output'), (EOFError(), '')):
            with self.subTest(exc=type(exc).__name__):
                self.inventory()
                code, lines = self.run_queue(archive=exc)
                self.assertEqual((code, lines[0]['status'], lines[0]['error']), (1, 'extraction_failed', text))

    def test_signal_kill_is_counted_but_never_terminal(self):
        self.binary_text('x')
        kill = RuntimeError('event extractor terminated by signal')
        self.inventory(attempts=99)
        for _ in range(3):
            code, lines = self.run_queue('--max-attempts', '2', archive=kill)
            item = self.item()
            self.assertEqual((code, item['state'], lines[0]['status'], lines[0]['error']),
                             (1, 'pending', 'extraction_failed', 'event extractor terminated by signal'))
        self.assertEqual(item['attempts'], 102)
        self.assertNotIn('failed_extractor_sha256', item)
        # a retry of a failed item on a new revision that is killed returns to pending, loudly
        self.binary_text('y')
        self.inventory(state='failed', attempts=5, failed_extractor_sha256='e' * 64)
        code, lines = self.run_queue('--max-attempts', '2', archive=kill)
        self.assertEqual((code, self.item()['state'], self.item()['attempts']), (1, 'pending', 2))

    def test_every_run_ends_with_a_counts_only_summary(self):
        self.binary_text(OK_BINARY)
        self.inventory(attempts=3)
        code, lines = self.run_queue()
        self.assertEqual(self.summary, {'status': 'summary', 'pending': 0, 'partial': 1, 'complete': 0, 'failed': 0})
        code, lines = self.run_queue()  # nothing to do: still one summary line, and nothing else
        self.assertEqual((lines, self.summary['partial']), ([], 1))
        self.inventory(state='failed', attempts=5, failed_extractor_sha256=queue.archive_complete_events.digest_file(self.binary))
        code, lines = self.run_queue()
        self.assertEqual(self.summary, {'status': 'summary', 'pending': 0, 'partial': 0, 'complete': 0, 'failed': 1})

    def test_discover_accepts_failed_and_rejects_a_bad_failure_revision(self):
        queue.save_inventory(self.store / 'inventory.json', {self.demo: {
            'class': 'new', 'state': 'failed', 'attempts': 5, 'failed_extractor_sha256': 'a' * 64}})
        items, _ = queue.discover(self.root, self.store)
        self.assertEqual(items[self.demo]['state'], 'failed')
        for bad in ('short', 5, ['a' * 64]):
            queue.save_inventory(self.store / 'inventory.json', {self.demo: {
                'class': 'new', 'state': 'failed', 'failed_extractor_sha256': bad}})
            with self.assertRaises(ValueError):
                queue.discover(self.root, self.store)

    def test_max_attempts_must_be_positive(self):
        self.binary_text('x')
        with self.assertRaises(SystemExit):
            self.run_queue('--max-attempts', '0')


class ArchiveStderr(unittest.TestCase):
    def test_failure_error_carries_a_bounded_stderr_tail_without_stalling(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            binary, demo = base / 'extractor', base / 'x.dem'
            binary.write_text(FAILING_BINARY)
            binary.chmod(0o700)
            demo.write_bytes(b'demo')
            with self.assertRaises(ValueError) as caught:
                queue.archive_complete_events.archive(binary, demo, base / 'out.jsonl.gz', True)
            text = str(caught.exception)
            self.assertTrue(text.startswith('event extractor failed: '))
            self.assertIn('corrupt demo packet', text)
            self.assertLessEqual(len(text), 24 + 160)
            self.assertNotIn('noise', text)
            self.assertEqual(list(base.glob('.native-events-*')), [])

    def test_tail_keeps_the_first_error_line_and_drops_note_lines(self):
        import io
        tail = queue.archive_complete_events.stderr_tail
        chain = b'Error: unsupported demo format\n\nCaused by:\n    0: header\n    1: bad magic\n'
        self.assertEqual(tail(io.BytesIO(chain)), 'Error: unsupported demo format | 1: bad magic')
        panic = (b"thread 'main' panicked at src/main.rs:10:5:\nindex out of bounds\n"
                 b'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n')
        self.assertEqual(tail(io.BytesIO(panic)), 'index out of bounds')
        self.assertEqual(tail(io.BytesIO(b'Error: only\n')), 'Error: only')
        self.assertEqual(tail(io.BytesIO(b'note: a\nnote: b\n')), '')
        self.assertEqual(tail(io.BytesIO(b'')), '')
        long = tail(io.BytesIO(b'Error: ' + b'e' * 500 + b'\n' + b'tail ' + b'z' * 500 + b'\n'))
        self.assertLessEqual(len(long), 160)
        self.assertTrue(long.startswith('Error: eee') and long.endswith('zzz'))

    def test_a_silent_failure_has_no_trailing_colon(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            binary, demo = base / 'extractor', base / 'x.dem'
            binary.write_text('#!/bin/sh\nexit 3\n')
            binary.chmod(0o700)
            demo.write_bytes(b'demo')
            with self.assertRaisesRegex(ValueError, r'^event extractor failed$'):
                queue.archive_complete_events.archive(binary, demo, base / 'out.jsonl.gz', True)


if __name__ == '__main__':
    unittest.main()

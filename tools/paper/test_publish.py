"""Real canonical formatter/PDF worker from sealed descriptor through transfer tar."""
import hashlib
import io
import json
import os
import re
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

from publish import (FILES, NotReady, digest, produce, source_inputs, package, spool_path, source_lease, actor_labels,
                     MissingActorLabels, demo_component, index_config, renderer_digest, renderer_files)
from offline_index import DEFAULT_MAX_INDEX_BYTES, export_demo, identity
from layout_digest import layout_digest

REPO = Path(__file__).resolve().parents[2]
if os.environ.get('PAPER_WORKFLOW_REQUIRED') == '1' and not ((REPO / 'apps/web/node_modules/pdfkit').exists() and (REPO / 'apps/api/dist/screenplay.js').exists()):
    raise RuntimeError('Required real paper worker dependencies are missing')


class PublishWorkflowTest(unittest.TestCase):
    def setUp(self):
        origin = patch.dict(os.environ, PUBLIC_ORIGIN='https://papers.example.invalid')
        origin.start()
        self.addCleanup(origin.stop)

    ACTOR, OTHER, SECOND = '76561198000000001', '76561198000000002', 'demo two/b'

    def fixture(self, root):
        actor, other, second, publication = self.ACTOR, self.OTHER, self.SECOND, 'a' * 64
        def payload(n, demo, steam, name):
            return {'type': 'voice', 'line': {'clip_id': 'synthetic-%d' % n, 'demo_id': demo,
                'speaker_name': name, 'steam_id': steam, 'transcript': 'A complete synthetic dialogue.',
                'recorded_at': None, 'round_time_ms': None, 'source_ordinal': n, 'words': [],
                'audio_path': '/private/source/never/public', 'session_order': n}}
        # One actor speaks in two sessions; the other is a cue in one line and
        # speaks once, only in the second session; nobody acts in "empty".
        lines = [(1, 'demo', actor, 'Canonical actor'), (2, second, actor, 'Canonical actor'), (3, second, other, 'Other actor')]
        rows = []
        for variant in (0, 1):
            rows += [['entry', variant, n, n, 0, demo, None, n, 'voice', 'synthetic-%d' % n, None, payload(n, demo, steam, name)]
                     for n, demo, steam, name in lines]
        for variant in (0, 1):
            rows += [['member', variant, actor, 1, 'demo', False, [], 1, 1, 1, 1],
                     ['member', variant, actor, 2, second, False, [], 2, 2, 1, 1],
                     ['member', variant, other, 2, second, True, [], 1, None, 1, None],
                     ['member', variant, other, 3, second, False, [], 2, 1, 2, 1]]
        for variant in (0, 1):
            rows += [['actor', variant, actor, '', 2, 2], ['actor', variant, actor, 'demo', 1, 1],
                     ['actor', variant, actor, second, 1, 1],
                     ['actor', variant, other, '', 2, 1], ['actor', variant, other, second, 2, 1]]
        for variant in (0, 1):
            for demo, count in [('demo', 1), (second, 2), ('empty', 0)]:
                credits = {'map': 'cp_synthetic', 'recorded_at': None,
                           'cast': [{'steam_id': actor, 'name': 'Canonical actor', 'classes': ['Scout']},
                                    {'steam_id': other, 'name': 'Other actor', 'classes': ['Medic']}]}
                rows.append(['demo', variant, demo, 1 if count else None, count or None, count,
                             'b' * 64, 'c' * 64, 'complete', 10, credits, 'complete', None, 'cp_synthetic', 1, {}, 1])
        encode = lambda row: (json.dumps(row, ensure_ascii=False) + '\n').encode()
        body = b''.join(map(encode, rows))
        source = {'publication': publication, 'snapshot': 1, 'dump': 'd' * 64, 'authority': 'e' * 64,
                  'content_authority': 'f' * 64, 'formatter': '1' * 40, 'scope': {'kind': 'snapshot'}}
        header = ['screenplay-v1', 'header', publication, 1, source['dump'], source['authority'],
                  source['content_authority'], source['formatter'], source['scope'], 3, '2' * 64, 6, 8]
        raw = encode(header) + body
        source['manifest'] = hashlib.sha256(raw).hexdigest()
        metadata = {'source': source, 'rows': {'sha256': source['manifest'], 'body_sha256': hashlib.sha256(body).hexdigest(),
                    'bytes': len(raw), 'rows': 1 + len(rows), 'entries': 6, 'members': 8},
                    'expected_demo_count': 3, 'expected_demo_sha256': '2' * 64, 'policy_generation': 3}
        # Real tar view: no second canonical payload copy used by the producer.
        archive = root / 'sealed.tar'
        with tarfile.open(archive, 'w') as output:
            member = tarfile.TarInfo('rows.jsonl'); member.size = len(raw)
            output.addfile(member, io.BytesIO(raw))
        with tarfile.open(archive) as opened:
            offset = opened.getmember('rows.jsonl').offset_data
        def save(name, value):
            path = root / name; path.write_text(json.dumps(value)); path.chmod(0o600); return str(path)
        labels = save('labels.json', {actor: 'Canonical actor'})
        proof = {'version': 1, 'snapshot': '1', 'sourcePublicationId': publication,
                 'manifest_sha256': source['manifest'], 'sourceDigest': metadata['rows']['body_sha256'],
                 'labels_sha256': digest(labels)}
        ready = {'version': 1, 'snapshot': '1', 'sourceDump': source['dump'], 'source': str(archive),
                 'sourceOffset': offset, 'sourceBytes': len(raw), 'metadata': save('metadata.json', metadata),
                 'labels': labels, 'labelsReceipt': save('labels-receipt.json', proof)}
        (root / 'ready').mkdir()
        (root / 'locks').mkdir()
        lock = root / 'locks' / (source['dump'] + '.lock')
        lock.touch(mode=0o600)
        descriptor = root / 'ready' / (source['dump'] + '.json')
        descriptor.write_text(json.dumps(ready))
        descriptor.chmod(0o600)  # Match the protected provider output regardless of runner umask.
        target = {'dump_sha256': source['dump'], 'snapshot': '1', 'manifest_sha256': source['manifest'],
                  'publicationId': '3' * 64, 'layoutDigest': layout_digest(REPO, 'https://papers.example.invalid')}
        config = {'publicOrigin': 'https://papers.example.invalid', 'readyRoot': str(root / 'ready'), 'workRoot': str(root / 'work'),
                  'spoolRoot': str(root / 'spool'), 'workers': 1, 'node': shutil.which('node'), 'maxOutputBytes': 1024**2, 'maxIndexBytes': 1024**2, 'minFreeBytes': 0}
        return config, target, ready

    def test_authenticated_cast_supplements_nonspeakers_without_overriding_profiles(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript('CREATE TABLE pairs(actor TEXT); CREATE TABLE demos(variant INTEGER,demo TEXT,credits TEXT);')
        first, second = '76561198000000001', '76561198000000002'
        db.executemany('INSERT INTO pairs VALUES(?)', [(first,), (second,), (second,)])
        for demo, date, name in [('later', '2026-02-01T00:00:00Z', 'Later handle'), ('earlier', '2026-01-01T00:00:00Z', 'First handle')]:
            db.execute('INSERT INTO demos VALUES(1,?,?)', (demo, json.dumps({'recorded_at': date, 'cast': [{'steam_id': first, 'name': name}, {'steam_id': second, 'name': name}]})))
        self.assertEqual(actor_labels(db, {first: 'Profile name'}), {first: 'Profile name', second: 'First handle'})
        db.execute('INSERT INTO pairs VALUES(?)', ('76561198000000003',))
        with self.assertRaises(MissingActorLabels) as failure:
            actor_labels(db, {})
        self.assertEqual(failure.exception.count, 1)
        self.assertNotIn('7656119', str(failure.exception))

    def test_demo_path_component_matches_api_and_rejects_unsafe_ids(self):
        self.assertEqual(demo_component('a' * 64), 'a' * 64)
        self.assertEqual(demo_component("demo two/b~!*'()%"), "demo%20two%2Fb~!*'()%25")
        for demo in ('', '.', '..', 'a\0b', 'a' * 201, None):
            with self.subTest(demo=demo), self.assertRaisesRegex(ValueError, 'demo identity'):
                demo_component(demo)

    def test_missing_or_different_seal_is_pending_without_output(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            wrong = dict(target, snapshot='2')
            with self.assertRaises(NotReady): produce(config, wrong)
            self.assertFalse((root / 'spool').exists())
            Path(ready['labels']).write_text('{}')
            with self.assertRaisesRegex(ValueError, 'provenance'): source_inputs(config, target)

    def test_cleanup_cannot_lock_source_while_consumer_holds_shared_lease(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root=Path(temporary);config,target,_=self.fixture(root)
            lock=root/'locks'/(target['dump_sha256']+'.lock')
            script="import fcntl,sys; f=open(sys.argv[1],'rb'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)"
            with source_lease(config,target):
                self.assertNotEqual(subprocess.run([sys.executable,'-c',script,str(lock)],stderr=subprocess.DEVNULL).returncode,0)
            self.assertEqual(subprocess.run([sys.executable,'-c',script,str(lock)]).returncode,0)

    def test_packaging_sigkill_retry_and_new_selection_on_same_dump(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root=Path(temporary);config,target,ready=self.fixture(root)
            metadata=json.loads(Path(ready['metadata']).read_text())
            work=root/'package-work';folder=work/'artifacts/demos/synthetic/compact'
            folder.mkdir(parents=True)
            for name in FILES:(folder/name).write_bytes(b'synthetic completed file')
            scopes=[{'outDir':str(folder)}]
            request=root/'request.json';request.write_text(json.dumps([config,target,metadata,scopes,str(work)]))
            # The real child is killed after writing its first tar member.
            script="""import json,os,signal,sys,tarfile
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from publish import package
c,t,m,s,w=json.loads(Path(sys.argv[2]).read_text())
original=tarfile.TarFile.addfile
def killed(self,*a,**kw):
 original(self,*a,**kw)
 os.kill(os.getpid(),signal.SIGKILL)
tarfile.TarFile.addfile=killed
package(c,t,m,s,Path(w))
"""
            child=subprocess.run([sys.executable,'-c',script,str(REPO/'tools/paper'),str(request)])
            self.assertEqual(child.returncode,-9)
            spool=spool_path(config,target)
            self.assertTrue(spool.with_name(spool.name+'.building').is_dir())
            first=package(config,target,metadata,scopes,work)
            self.assertEqual(first['tar_sha256'],digest(spool/'bundle.tar'))
            self.assertFalse(spool.with_name(spool.name+'.building').exists())
            changed=dict(target,layoutDigest='5'*64,publicationId='6'*64)
            second=package(config,changed,metadata,scopes,work)
            self.assertNotEqual(spool_path(config,changed),spool)
            self.assertTrue((spool/'bundle.tar').is_file(),'old selection remains intact for sender ownership')
            self.assertEqual(second['publicationId'],'6'*64)
            with self.assertRaisesRegex(ValueError,'budget'):
                package(dict(config,maxOutputBytes=1),dict(target,layoutDigest='7'*64),metadata,scopes,work)

    def test_configured_index_budget_reaches_the_index_and_the_workspace_reserve(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            metadata = json.loads(Path(ready['metadata']).read_text())
            work = root / 'work'
            default = {k: v for k, v in config.items() if k != 'maxIndexBytes'}
            self.assertEqual(index_config(default, ready, metadata, work)['maxIndexBytes'], DEFAULT_MAX_INDEX_BYTES)
            self.assertEqual(DEFAULT_MAX_INDEX_BYTES, 12 * 1024**3)
            self.assertEqual(index_config(dict(config, maxIndexBytes=5), ready, metadata, work)['maxIndexBytes'], 5)
            for bad in (0, -1, True, '4096', 4096.0):
                with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'index disk budget'):
                    index_config(dict(config, maxIndexBytes=bad), ready, metadata, work)
            # The reserve counts the configured index cap, not a fixed 2 GiB.
            index_cap = 64 * 1024**3
            required = 2 * config['maxOutputBytes'] + index_cap + config['minFreeBytes']
            usage = shutil.disk_usage(root)
            with patch('publish.shutil.disk_usage', return_value=usage._replace(free=required - 1)), \
                    self.assertRaisesRegex(ValueError, 'workspace reserve'):
                produce(dict(config, maxIndexBytes=index_cap), target)
            self.assertFalse(any(work.rglob('offsets.sqlite')))
            # A configured cap smaller than the index refuses during index
            # validation and leaves no index or staging directory behind.
            with patch('publish.shutil.disk_usage', return_value=usage._replace(free=required)), \
                    self.assertRaisesRegex(ValueError, 'exceeds declared disk budget'):
                produce(dict(config, maxIndexBytes=4096), target)
            self.assertFalse(any(work.rglob('index*')), 'no index or .building stage remains')
            self.assertFalse(spool_path(config, target).exists())

    class PastIndexValidation(Exception):
        pass

    def rematerialize(self, root, ready):
        """Replace the ready source with an identical copy at a new path,
        inode and mtime, as the provider does when it re-prepares a tar."""
        old = Path(ready['source'])
        new = root / 'rematerialized.tar'
        shutil.copyfile(old, new)
        new.chmod(0o600)
        before = old.stat()
        os.utime(new, ns=(before.st_atime_ns, before.st_mtime_ns + 10**9))
        old.unlink()
        ready = dict(ready, source=str(new))
        descriptor = root / 'ready' / (json.loads(Path(ready['metadata']).read_text())['source']['dump'] + '.json')
        descriptor.write_text(json.dumps(ready))
        descriptor.chmod(0o600)
        return ready

    def produce_to_scope_configuration(self, config, target):
        with patch('publish.configs', side_effect=self.PastIndexValidation):
            with self.assertRaises(self.PastIndexValidation):
                produce(config, target)

    def test_rematerialized_identical_source_rebuilds_index(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            self.produce_to_scope_configuration(config, target)
            receipts = list((root / 'work').rglob('index/receipt.json'))
            self.assertEqual(len(receipts), 1)
            first = json.loads(receipts[0].read_text())
            self.assertEqual(first['sourceIdentity'], identity(Path(ready['source']).stat()))
            ready = self.rematerialize(root, ready)
            current = identity(Path(ready['source']).stat())
            self.assertNotEqual(first['sourceIdentity'], current)
            # Same content at a new file identity: the index is rebuilt for the
            # new file and production continues past index validation.
            self.produce_to_scope_configuration(config, target)
            second = json.loads(receipts[0].read_text())
            self.assertEqual(second['sourceIdentity'], current)
            for key in ('rawSha256', 'bodySha256', 'publicationId', 'pairScopes'):
                self.assertEqual(second[key], first[key])
            saved = json.loads(next((root / 'work').rglob('index-config.json')).read_text())
            self.assertEqual(saved['source'], ready['source'])
            self.assertFalse(any((root / 'work').rglob('index.building')))
            # The rebuilt index serves the new file; the reader's identity
            # check accepts it.
            output = io.BytesIO()
            export_demo(saved, 1, 'demo', output)
            self.assertEqual(len(output.getvalue().splitlines()), 1)

    def test_existing_index_with_different_content_hash_still_refuses(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            self.produce_to_scope_configuration(config, target)
            receipt_path = next((root / 'work').rglob('index/receipt.json'))
            for key in ('rawSha256', 'bodySha256', 'publicationId'):
                with self.subTest(key=key):
                    original = receipt_path.read_text()
                    receipt = json.loads(original)
                    receipt[key] = '9' * 64
                    receipt_path.write_text(json.dumps(receipt))
                    with patch('publish.build', side_effect=AssertionError('must not rebuild')), \
                            self.assertRaisesRegex(ValueError, 'Existing index source differs'):
                        produce(config, target)
                    self.assertTrue(receipt_path.is_file(), 'refused index is left in place')
                    receipt_path.write_text(original)
            # Content mismatch refuses even when the file identity also changed.
            self.rematerialize(root, ready)
            receipt = json.loads(receipt_path.read_text())
            receipt['bodySha256'] = '9' * 64
            receipt_path.write_text(json.dumps(receipt))
            with patch('publish.build', side_effect=AssertionError('must not rebuild')), \
                    self.assertRaisesRegex(ValueError, 'Existing index source differs'):
                produce(config, target)
            self.assertTrue(receipt_path.is_file(), 'refused index is left in place')
            self.assertEqual(sorted(p.name for p in receipt_path.parent.parent.iterdir() if p.name.startswith('index')),
                             ['index', 'index-config.json'], 'refusal neither retires nor stages an index')

    # A child producer is SIGKILLed at one seam that both the current and the
    # earlier index lifecycle pass through, so the flock is released by the
    # kernel as it is after OOM, reboot or docker stop.
    KILLED_PRODUCER = """import json,os,pathlib,shutil,signal,sys
sys.path.insert(0,sys.argv[1])
import publish
config,target=json.loads(pathlib.Path(sys.argv[2]).read_text())
def die(*a,**k): os.kill(os.getpid(),signal.SIGKILL)
seam=sys.argv[3]
if seam=='build':
 publish.build=die
elif seam=='index-written':
 chmod=pathlib.Path.chmod
 def written(self,*a,**k):
  chmod(self,*a,**k)
  if self.name=='offsets.sqlite': die()
 pathlib.Path.chmod=written
elif seam=='index-delete':
 def partial(path,*a,**k):
  os.unlink(os.path.join(path,'receipt.json')); die()
 shutil.rmtree=partial
elif seam=='retire':
 publish.retire=die
publish.produce(config,target)
"""

    def kill_producer_at(self, root, config, target, seam):
        request = root / 'killed-request.json'
        request.write_text(json.dumps([config, target]))
        child = subprocess.run([sys.executable, '-c', self.KILLED_PRODUCER, str(REPO / 'tools/paper'), str(request), seam],
                               stderr=subprocess.DEVNULL)
        self.assertEqual(child.returncode, -9)

    def work_dir(self, config, target):
        return Path(config['workRoot']) / target['dump_sha256'] / target['publicationId'] / target['layoutDigest']

    def assert_current_index(self, work, ready):
        """One whole index for the current source file, and nothing beside it."""
        self.assertEqual(sorted(path.name for path in work.iterdir() if path.name.startswith('index')),
                         ['index', 'index-config.json'])
        receipt = json.loads((work / 'index/receipt.json').read_text())
        self.assertEqual(receipt['indexBytes'], (work / 'index/offsets.sqlite').stat().st_size)
        self.assertEqual(receipt['pairScopes'], 3 * 2)
        self.assertEqual(receipt['sourceIdentity'], identity(Path(ready['source']).stat()))
        output = io.BytesIO()
        export_demo(json.loads((work / 'index-config.json').read_text()), 1, 'demo', output)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        return receipt

    def test_killed_index_build_leaves_staging_that_the_next_run_discards(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            # Killed after the offsets database is written, before its receipt.
            self.kill_producer_at(root, config, target, 'index-written')
            self.assertTrue((work / 'index.building/offsets.sqlite').is_file())
            self.assertFalse((work / 'index').exists(), 'a killed build never installs an index')
            self.produce_to_scope_configuration(config, target)
            self.assert_current_index(work, ready)

    def test_index_killed_while_being_replaced_is_rebuilt(self):
        for seam in ('index-delete', 'build'):
            with self.subTest(seam=seam), tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
                root = Path(temporary); config, target, ready = self.fixture(root)
                work = self.work_dir(config, target)
                self.produce_to_scope_configuration(config, target)
                ready = self.rematerialize(root, ready)
                # The re-materialized source sends the next run into replacing
                # the index; it is killed partway through deleting the old one
                # (index-delete) or after the old one is gone (build).
                self.kill_producer_at(root, config, target, seam)
                self.assertFalse((work / 'index/receipt.json').exists(), 'the old index is out of service')
                self.produce_to_scope_configuration(config, target)
                self.assert_current_index(work, ready)

    def test_index_without_a_complete_receipt_is_rebuilt_not_trusted(self):
        def missing(index):
            (index / 'receipt.json').unlink()
        def torn(index):
            text = (index / 'receipt.json').read_text()
            (index / 'receipt.json').write_text(text[:len(text) // 2])
        def incomplete(index):
            receipt = json.loads((index / 'receipt.json').read_text())
            del receipt['sourceIdentity']
            (index / 'receipt.json').write_text(json.dumps(receipt))
        def offsets_differ(index):
            with (index / 'offsets.sqlite').open('ab') as offsets:
                offsets.write(b'\0' * 8192)
        def offsets_missing(index):
            (index / 'offsets.sqlite').unlink()
        def not_a_directory(index):
            shutil.rmtree(index)
            index.write_bytes(b'')
        def symlink(index):
            # A whole index reached through a link is not the producer's own
            # directory: the link is replaced, and what it points to is kept.
            elsewhere = index.with_name('linked-index')
            index.rename(elsewhere)
            index.symlink_to(elsewhere)
        # Each damage starts from its own whole index, so one cannot mask another.
        for damage in (missing, torn, incomplete, offsets_differ, offsets_missing, not_a_directory, symlink):
            with self.subTest(damage=damage.__name__), tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
                root = Path(temporary); config, target, ready = self.fixture(root)
                work = self.work_dir(config, target)
                self.produce_to_scope_configuration(config, target)
                damage(work / 'index')
                self.produce_to_scope_configuration(config, target)
                if damage is symlink:
                    self.assertFalse((work / 'index').is_symlink())
                    self.assertTrue((work / 'linked-index/receipt.json').is_file(), 'link target untouched')
                    shutil.rmtree(work / 'linked-index')
                self.assert_current_index(work, ready)

    def test_unsafe_index_receipt_refuses_without_rebuilding(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            self.produce_to_scope_configuration(config, target)
            receipt_path = self.work_dir(config, target) / 'index/receipt.json'
            receipt_path.chmod(0o622)
            with patch('publish.build', side_effect=AssertionError('must not rebuild')), \
                    self.assertRaisesRegex(ValueError, 'Unsafe producer input'):
                produce(config, target)
            self.assertTrue(receipt_path.is_file())

    def test_stale_staging_does_not_count_against_the_workspace_reserve(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            (work / 'index.building').mkdir(parents=True)
            (work / 'index.building/offsets.sqlite').write_bytes(b'stale')
            real = shutil.disk_usage
            # Free space is short exactly while the stale stage still exists.
            def usage(path):
                free = 0 if (work / 'index.building').exists() else 10**15
                return real(path)._replace(free=free)
            with patch('publish.shutil.disk_usage', side_effect=usage):
                self.produce_to_scope_configuration(config, target)
            self.assert_current_index(work, ready)

    @unittest.skipUnless((REPO / 'apps/web/node_modules/pdfkit').exists() and (REPO / 'apps/api/dist/screenplay.js').exists(),
                         'requires locked web deps and compiled current API projection')
    def test_actual_worker_all_scopes_retry_and_fixed_transfer_inventory(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            Path(ready['labels']).write_text('{}')
            proof = json.loads(Path(ready['labelsReceipt']).read_text())
            proof['labels_sha256'] = digest(ready['labels'])
            Path(ready['labelsReceipt']).write_text(json.dumps(proof))
            # A failed worker must not mark the set ready; retry uses the same source.
            wrong = dict(config, node='/nonexistent/node')
            with self.assertRaises(subprocess.CalledProcessError): produce(wrong, target)
            self.assertFalse((spool_path(config, target)).exists())
            with patch('publish.build', side_effect=AssertionError('validated index must be reused')):
                receipt = produce(config, target)
            # 3 (actor, session) pairs + 3 demos, each in both variants.
            self.assertEqual(receipt['scopes'], 12)
            spool = spool_path(config, target)
            self.assertEqual(receipt['tar_sha256'], digest(spool / 'bundle.tar'))
            self.assertEqual(produce(config, target), receipt, 'completed retry is idempotent')
            with tarfile.open(spool / 'bundle.tar') as archive:
                names = archive.getnames()
                self.assertEqual(len(names), 12 * len(FILES))
                self.assertTrue(all(Path(name).name in FILES for name in names))
                self.assertFalse(any('build-receipt' in name or 'source' in name or 'config' in name for name in names))
                books = {str(Path(name).parent) for name in names if name.startswith('actors/')}
                encoded = demo_component(self.SECOND)
                self.assertEqual(books, {f'actors/{steam}/demos/{demo}/{variant}' for variant in ('compact', 'expanded')
                    for steam, demo in [(self.ACTOR, 'demo'), (self.ACTOR, encoded), (self.OTHER, encoded)]},
                    'one book per actor per session; no all-sessions book and none for absent pairs')
                empty = json.load(archive.extractfile('demos/empty/compact/manifest.json'))
                self.assertEqual(empty['totalEntries'], 0)
                self.assertGreaterEqual(empty['totalPages'], 2, 'empty demo retains complete title/cast pages')
                for steam, demo, count in [(self.ACTOR, 'demo', 1), (self.ACTOR, self.SECOND, 1), (self.OTHER, self.SECOND, 2)]:
                    manifest = json.load(archive.extractfile(f'actors/{steam}/demos/{demo_component(demo)}/expanded/manifest.json'))
                    self.assertEqual(manifest['scope'], {'steamId': steam, 'demoId': demo, 'sides': True})
                    self.assertEqual((manifest['variant'], manifest['totalEntries']), ('expanded', count))
                pdf = archive.extractfile(f'actors/{self.ACTOR}/demos/demo/expanded/document.pdf').read()
                self.assertTrue(pdf.startswith(b'%PDF-'))
            self.assertFalse(any((root / 'work').rglob('offsets.sqlite')), 'reproducible index removed after tar completion')
            self.assertTrue(Path(ready['source']).is_file(), 'sealed original preserved')

    REAL_WORKER = unittest.skipUnless((REPO / 'apps/web/node_modules/pdfkit').exists() and (REPO / 'apps/api/dist/screenplay.js').exists(),
                                      'requires locked web deps and compiled current API projection')

    class StoppedBeforePackaging(Exception):
        pass

    def render_without_packaging(self, config, target):
        with patch('publish.package', side_effect=self.StoppedBeforePackaging):
            with self.assertRaises(self.StoppedBeforePackaging):
                produce(config, target)
        work = self.work_dir(config, target)
        # Each book's manifest records the policy generation it was rendered
        # under. (Inode numbers cannot tell a re-rendered book from a reused
        # one: Linux reuses a deleted book's inode at once.)
        books = {str(p.parent.relative_to(work / 'artifacts')): json.loads(p.read_text())['policyRevision']
                 for p in (work / 'artifacts').rglob('manifest.json')}
        self.assertEqual(len(books), 12)
        return books, json.loads((work / 'bulk-complete.json').read_text())

    @staticmethod
    def counts(marker):
        return {k: marker[k] for k in ('producedScopes', 'reusedScopes', 'retiredScopes')}

    @REAL_WORKER
    def test_policy_generation_bump_reuses_rendered_books(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            self.render_without_packaging(config, target)
            # The provider re-prepares identical rows under a later policy
            # generation: a new metadata generation and a new tar file.
            metadata = json.loads(Path(ready['metadata']).read_text())
            metadata['policy_generation'] += 86
            Path(ready['metadata']).write_text(json.dumps(metadata))
            ready = self.rematerialize(root, ready)
            receipt = produce(config, target)
            self.assertEqual(receipt['scopes'], 12)
            marker = json.loads((work / 'bulk-complete.json').read_text())
            self.assertEqual(self.counts(marker), {'producedScopes': 0, 'reusedScopes': 12, 'retiredScopes': 0})
            with tarfile.open(spool_path(config, target) / 'bundle.tar') as archive:
                revisions = {json.load(archive.extractfile(name))['policyRevision']
                             for name in archive.getnames() if name.endswith('/manifest.json')}
            self.assertEqual(revisions, {'3'}, 'each book keeps the generation it was rendered under')
            # Every scope carries the digest of the renderer code actually
            # installed, not a constant.
            digests = {json.loads(p.read_text())['rendererSha256'] for p in (work / 'scope-configs').glob('*.json')}
            self.assertEqual(digests, {renderer_digest()})

    @REAL_WORKER
    def test_label_change_rerenders_only_that_actors_books(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            before, _ = self.render_without_packaging(config, target)
            self.assertEqual(set(before.values()), {'3'})
            # A label the capture directory changed (for example an opt-out
            # that renames a profile) reaches only that actor's sides titles.
            # It comes with a re-preparation under a later generation.
            Path(ready['labels']).write_text(json.dumps({self.ACTOR: 'Renamed actor'}))
            proof = json.loads(Path(ready['labelsReceipt']).read_text())
            proof['labels_sha256'] = digest(ready['labels'])
            Path(ready['labelsReceipt']).write_text(json.dumps(proof))
            metadata = json.loads(Path(ready['metadata']).read_text())
            metadata['policy_generation'] = 4
            Path(ready['metadata']).write_text(json.dumps(metadata))
            after, marker = self.render_without_packaging(config, target)
            changed = {book for book in before if after[book] == '4'}
            self.assertEqual(changed, {book for book in before if book.startswith(f'actors/{self.ACTOR}/')})
            self.assertEqual(len(changed), 4)
            self.assertEqual(self.counts(marker), {'producedScopes': 4, 'reusedScopes': 8, 'retiredScopes': 4})
            self.assertEqual(produce(config, target)['scopes'], 12)
            # Once the tar is complete it holds the earlier titles, so a later
            # label change refuses for this selection rather than re-render.
            Path(ready['labels']).write_text(json.dumps({self.ACTOR: 'Renamed again'}))
            proof['labels_sha256'] = digest(ready['labels'])
            Path(ready['labelsReceipt']).write_text(json.dumps(proof))
            with self.assertRaisesRegex(ValueError, 'Completed paper source/labels changed'):
                produce(config, target)

    @REAL_WORKER
    def test_different_rows_in_an_existing_work_directory_refuse_and_keep_books(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            self.render_without_packaging(config, target)
            kept = {path: path.read_bytes() for path in [work / 'source-proof.json', work / 'index/receipt.json',
                                                          *(work / 'artifacts').rglob('*')] if path.is_file()}
            # Different sealed rows (a cast, opt-out, exclusion or withdrawal
            # change) under a target that differs only in its manifest: the
            # same work directory.
            changed = '9' * 64
            metadata = json.loads(Path(ready['metadata']).read_text())
            metadata['source']['manifest'] = metadata['rows']['sha256'] = changed
            Path(ready['metadata']).write_text(json.dumps(metadata))
            proof = json.loads(Path(ready['labelsReceipt']).read_text())
            proof['manifest_sha256'] = changed
            Path(ready['labelsReceipt']).write_text(json.dumps(proof))
            other = dict(target, manifest_sha256=changed)
            self.assertEqual(self.work_dir(config, other), work)
            with self.assertRaisesRegex(ValueError, 'Paper source changed during retry'):
                produce(config, other)
            # Nothing was retired or rewritten, including the proof of the
            # rows the books were rendered from, and nothing was packaged.
            self.assertEqual({path: path.read_bytes() for path in kept}, kept)
            self.assertEqual(sorted(p.name for p in work.iterdir() if p.name.startswith(('index', 'artifacts'))),
                             ['artifacts', 'index', 'index-config.json'])
            self.assertFalse(spool_path(config, other).exists())
            # The original target no longer matches the sealed rows: pending.
            with self.assertRaises(NotReady):
                produce(config, target)

    def start_producer(self, root, config, target, seam='run'):
        request = root / 'killed-request.json'
        request.write_text(json.dumps([config, target]))
        child = subprocess.Popen([sys.executable, '-c', self.KILLED_PRODUCER, str(REPO / 'tools/paper'), str(request), seam],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        def stop():
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
        self.addCleanup(stop)
        return child

    @staticmethod
    def book_stages(work):
        return [os.path.join(folder, name) for folder, names, _ in os.walk(work / 'artifacts')
                for name in names if name.endswith(('.pending', '.pending.building'))]

    def wait_until(self, condition, seconds, message):
        deadline = time.monotonic() + seconds
        while not condition():
            self.assertLess(time.monotonic(), deadline, message)
            time.sleep(0.01)

    def lock_free(self, work):
        import fcntl
        with (work / 'producer.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            return True

    @REAL_WORKER
    def test_render_killed_with_its_workers_leaves_stages_the_next_run_discards(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            child = self.start_producer(root, config, target)
            # Freeze the whole process group the moment a book stage exists,
            # then kill it, as a container death or OOM does.
            caught = False
            deadline = time.monotonic() + 120
            while not caught and child.poll() is None and time.monotonic() < deadline:
                if self.book_stages(work):
                    os.killpg(child.pid, signal.SIGSTOP)
                    caught = bool(self.book_stages(work))
                    if not caught:
                        os.killpg(child.pid, signal.SIGCONT)
                time.sleep(0.002)
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            self.assertTrue(caught, 'the kill left a book stage')
            self.assertFalse(spool_path(config, target).exists())
            self.wait_until(lambda: self.lock_free(work), 30, 'killed processes release the lock')
            receipt = produce(config, target)
            self.assertEqual(receipt['scopes'], 12)
            marker = json.loads((work / 'bulk-complete.json').read_text())
            self.assertGreaterEqual(marker['discardedStages'], 1)
            self.assertEqual(marker['producedScopes'] + marker['reusedScopes'], 12)

    GATE = ("import os,pathlib,sys,time\npathlib.Path(sys.argv[1]+'.started').touch()\n"
            "while not os.path.exists(sys.argv[1]): time.sleep(0.01)\nos.execv(sys.argv[2],sys.argv[2:])\n")

    @REAL_WORKER
    def test_lock_stays_held_while_an_orphaned_worker_can_write(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            gate, release = root / 'gate.py', root / 'release'
            gate.write_text(self.GATE)
            config = dict(config, workerPrefix=[sys.executable, str(gate), str(release)])
            child = self.start_producer(root, config, target)
            self.wait_until(lambda: Path(str(release) + '.started').exists(), 120, 'a worker started')
            # Only publish.py dies (outside a container nothing kills its
            # children); bulk.py, the exporter and the worker live on.
            os.kill(child.pid, signal.SIGKILL)
            self.assertEqual(child.wait(), -9)
            # Checked directly first: a run that got the lock here would wait
            # on the closed gate instead of failing.
            self.assertFalse(self.lock_free(work), 'the orphaned run still holds the work lock')
            with self.assertRaises(BlockingIOError):
                produce(config, target)
            release.touch()
            self.wait_until(lambda: self.lock_free(work), 120, 'the orphaned run finishes')
            receipt = produce(config, target)
            self.assertEqual(receipt['scopes'], 12)
            marker = json.loads((work / 'bulk-complete.json').read_text())
            self.assertEqual(self.counts(marker), {'producedScopes': 0, 'reusedScopes': 12, 'retiredScopes': 0},
                             'books the orphan completed are whole and reused')

    @REAL_WORKER
    def test_index_and_books_left_by_a_kill_after_packaging_are_removed(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as temporary:
            root = Path(temporary); config, target, ready = self.fixture(root)
            work = self.work_dir(config, target)
            # Killed at the first cleanup step after the tar is complete.
            self.kill_producer_at(root, config, target, 'retire')
            spool = spool_path(config, target)
            self.assertTrue((spool / 'receipt.json').is_file())
            self.assertTrue((work / 'index/receipt.json').is_file() and (work / 'artifacts').is_dir())
            (work / 'artifacts.retired-0123456789abcdef').mkdir()
            receipt = produce(config, target)
            self.assertEqual(receipt, json.loads((spool / 'receipt.json').read_text()))
            self.assertEqual(sorted(p.name for p in work.iterdir() if p.name.startswith(('index', 'artifacts'))),
                             ['index-config.json'])


class RendererDigestTest(unittest.TestCase):
    """rendererSha256 is the only thing that re-renders books after a change to
    renderer or public-projection code outside the layout digest."""
    # Hard-coded on purpose, not read from publish.RENDERER_FILES/TREES: an
    # entry dropped there must fail here.
    COVERED = ('apps/web/paper-artifact.mjs', 'apps/web/demo-paper-cover.mjs', 'apps/web/fontkit-gpos-anchor-guard.mjs',
               'apps/web/package-lock.json', 'apps/api/package-lock.json', 'tools/paper/offline_index.py',
               'apps/web/src/screenplay-pdf.ts', 'apps/web/src/nested/credits.ts',
               'apps/api/src/screenplay.ts', 'apps/api/src/nested/clock.ts',
               'apps/api/dist/screenplay.js', 'apps/api/dist/nested/projection.js')
    UNRELATED = ('apps/web/node_modules/pdfkit/js/pdfkit.js', 'apps/api/node_modules/pg/lib/index.js',
                 'apps/api/dist/screenplay.js.map', 'apps/web/src/style.css', 'apps/web/vite.config.mjs', 'docs/paper-producer.md')

    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(folder.cleanup)
        self.repo = Path(folder.name)
        for name in self.COVERED + self.UNRELATED:
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('// synthetic ' + name + '\n')
        self.base = renderer_digest(self.repo)

    def test_every_renderer_input_changes_the_digest(self):
        for name in self.COVERED:
            with self.subTest(changed=name):
                path = self.repo / name
                original = path.read_bytes()
                path.write_bytes(original + b'// changed\n')
                self.assertNotEqual(renderer_digest(self.repo), self.base)
                path.write_bytes(original)
                self.assertEqual(renderer_digest(self.repo), self.base)
        for name in ('apps/web/src/added.ts', 'apps/api/src/added.ts', 'apps/api/dist/added.js'):
            with self.subTest(added=name):
                (self.repo / name).write_text('// added\n')
                self.assertNotEqual(renderer_digest(self.repo), self.base)
                (self.repo / name).unlink()
        with self.subTest(renamed='apps/api/dist/nested/projection.js'):
            path = self.repo / 'apps/api/dist/nested/projection.js'
            path.rename(path.with_name('renamed.js'))
            self.assertNotEqual(renderer_digest(self.repo), self.base)

    def test_dependencies_and_unrelated_files_leave_the_digest(self):
        for name in self.UNRELATED:
            with self.subTest(changed=name):
                (self.repo / name).write_text('// changed\n')
                self.assertEqual(renderer_digest(self.repo), self.base)

    def test_a_missing_renderer_source_refuses(self):
        for folder in ('apps/web/src', 'apps/api/src', 'apps/api/dist'):
            with self.subTest(empty=folder):
                saved = {p: p.read_bytes() for p in (self.repo / folder).rglob('*') if p.is_file()}
                for path in saved:
                    if path.suffix in ('.ts', '.js'):
                        path.unlink()
                with self.assertRaisesRegex(ValueError, 'Paper renderer sources missing'):
                    renderer_digest(self.repo)
                for path, data in saved.items():
                    path.write_bytes(data)
        with self.subTest(missing='apps/web/paper-artifact.mjs'):
            (self.repo / 'apps/web/paper-artifact.mjs').unlink()
            with self.assertRaises(FileNotFoundError):
                renderer_digest(self.repo)

    IMPORT = re.compile(r'''(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}/[^'"]+)['"]''')

    @unittest.skipUnless((REPO / 'apps/api/dist/screenplay.js').exists(), 'requires the compiled current API projection')
    def test_every_local_module_the_worker_loads_is_in_the_digest(self):
        """Walk the worker's relative imports from paper-artifact.mjs and from
        the projection module it imports dynamically (configs()'s
        publicProjectionModule), so a new module outside the digest fails."""
        covered = {path.resolve() for path in renderer_files(REPO)}
        pending = [REPO / 'apps/web/paper-artifact.mjs', REPO / 'apps/api/dist/screenplay.js']
        seen = set()
        while pending:
            path = pending.pop().resolve()
            if path in seen:
                continue
            seen.add(path)
            self.assertTrue(path in covered, f'{path.relative_to(REPO)} is loaded by the worker but not digested')
            for spec in self.IMPORT.findall(path.read_text()):
                # Type-only imports may omit the extension; they are erased
                # at run time but are followed anyway (over-inclusive).
                found = [c for c in (path.parent / spec, path.parent / (spec + '.ts'), path.parent / (spec + '.js')) if c.is_file()]
                self.assertTrue(found, f'unresolved import {spec} in {path.relative_to(REPO)}')
                pending.append(found[0])
        self.assertGreater(len(seen), 10)


if __name__ == '__main__':
    unittest.main()

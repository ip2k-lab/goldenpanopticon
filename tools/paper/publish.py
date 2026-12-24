"""LAN-only complete paper set. Existing sender supplies fresh target pins on stdin.

The managed source provider supplies a protected sealed descriptor per dump.
No target, source DB or publication selection is changed by this producer.
"""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
from urllib.parse import quote

from offline_index import build, complete_receipt, discard_stale, identity, max_index_bytes, retire
from layout_digest import layout_digest
from public_origin import require_public_origin

HEX = re.compile(r'[a-f0-9]{64}')
FILES = ('manifest.json', 'pages.bin', 'page-index.bin', 'entry-pages.bin', 'document.pdf', 'contents.json')
REPO = Path(__file__).resolve().parents[2]


class NotReady(Exception):
    pass


def digest(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def read_json(path, protected=False):
    path = Path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or (protected and (info.st_uid != os.geteuid() or info.st_mode & 0o022)):
        raise ValueError('Unsafe producer input')
    if info.st_size > 16 * 1024**2:
        raise ValueError('Oversized producer metadata')
    return json.loads(path.read_text())


def save(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + '.new')
    with temporary.open('w', encoding='utf-8') as output:
        os.chmod(temporary, 0o600)
        json.dump(value, output, ensure_ascii=True)
        output.write('\n')
        output.flush()
        os.fsync(output.fileno())
    temporary.replace(path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def selection(value):
    keys = {'dump_sha256', 'snapshot', 'manifest_sha256', 'publicationId', 'layoutDigest'}
    if not isinstance(value, dict) or set(value) != keys:
        raise ValueError('Invalid paper target selection')
    if any(not isinstance(value[k], str) or not HEX.fullmatch(value[k]) for k in keys - {'snapshot'}):
        raise ValueError('Invalid paper target pins')
    if not isinstance(value['snapshot'], str) or not re.fullmatch('[1-9][0-9]*', value['snapshot']):
        raise ValueError('Invalid paper target snapshot')
    return value


def source_inputs(config, target):
    descriptor = Path(config['readyRoot']) / (target['dump_sha256'] + '.json')
    if not descriptor.exists():
        raise NotReady('Matching sealed paper source pending')
    ready = read_json(descriptor, True)
    if set(ready) != {'version', 'snapshot', 'sourceDump', 'source', 'metadata', 'sourceOffset', 'sourceBytes', 'labels', 'labelsReceipt'} or ready['version'] != 1:
        raise ValueError('Invalid paper source descriptor')
    if ready['sourceDump'] != target['dump_sha256'] or str(ready['snapshot']) != target['snapshot']:
        raise NotReady('Paper source selection differs')
    for name in ('source', 'metadata', 'labels', 'labelsReceipt'):
        if not Path(ready[name]).is_absolute():
            raise ValueError('Paper source requires managed absolute paths')
    metadata = read_json(ready['metadata'], True)
    source, rows = metadata['source'], metadata['rows']
    if ready['sourceBytes'] != rows['bytes']:
        raise ValueError('Canonical source region size mismatch')
    if (str(source['snapshot']) != target['snapshot'] or source['dump'] != target['dump_sha256']
            or source['manifest'] != target['manifest_sha256'] or rows['sha256'] != source['manifest']):
        raise NotReady('Sealed paper manifest differs from target selection')
    if not HEX.fullmatch(source['publication']) or not HEX.fullmatch(rows['body_sha256']):
        raise ValueError('Invalid sealed source pins')
    proof = read_json(ready['labelsReceipt'], True)
    labels = read_json(ready['labels'], True)
    expected = {'version': 1, 'snapshot': target['snapshot'], 'sourcePublicationId': source['publication'],
                'manifest_sha256': source['manifest'], 'sourceDigest': rows['body_sha256'],
                'labels_sha256': digest(ready['labels'])}
    if proof != expected:
        raise ValueError('Canonical actor-label provenance mismatch')
    if not isinstance(labels, dict) or any(not re.fullmatch('[1-9][0-9]{16}', k) or not isinstance(v, str) or not v for k, v in labels.items()):
        raise ValueError('Invalid canonical actor labels')
    return ready, metadata, labels


def index_config(config, ready, metadata, work):
    source = metadata['source']
    return {'source': ready['source'], 'indexDir': str(work / 'index'),
            'maxIndexBytes': max_index_bytes(config),
            'rawSha256': metadata['rows']['sha256'], 'bodySha256': metadata['rows']['body_sha256'],
            'publicationId': source['publication'], 'snapshot': source['snapshot'],
            'sourceOffset': ready['sourceOffset'], 'sourceBytes': ready['sourceBytes'], 'requireDemos': True,
            'expectedHeader': ['screenplay-v1', 'header', source['publication'], source['snapshot'],
                source['dump'], source['authority'], source['content_authority'], source['formatter'],
                source['scope'], metadata['expected_demo_count'], metadata['expected_demo_sha256'],
                metadata['rows']['entries'], metadata['rows']['members']]}


def installed_index_receipt(index_dir):
    """Receipt of the whole index installed at index_dir, or None if incomplete.

    None covers a missing index, a non-directory, and a directory without a
    complete current-layout receipt over its offsets file; the producer
    rebuilds those. An unsafe receipt (wrong owner, writable by others, not a
    regular file) still refuses through read_json, as an access failure."""
    if index_dir.is_symlink() or not index_dir.is_dir():
        return None
    path = index_dir / 'receipt.json'
    if not os.path.lexists(path):
        return None
    try:
        receipt = read_json(path, True)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return receipt if complete_receipt(receipt, index_dir) else None


class MissingActorLabels(ValueError):
    def __init__(self, count):
        super().__init__('Canonical actor labels unavailable')
        self.count = count


def actor_labels(database, captured):
    """Supplement voice-directory profiles only from authenticated demo credits.

    Credits are the protected roster's first-seen handles, not event payload names.
    Prefer the earliest dated demo; undated demos and ties use canonical demo ID.
    """
    labels = dict(captured)
    demos = [(demo, json.loads(raw)) for demo, raw in database.execute(
        'SELECT demo,credits FROM demos WHERE variant=1 ORDER BY demo')]
    demos.sort(key=lambda row: (row[1].get('recorded_at') is None,
                               row[1].get('recorded_at') or '', row[0]))
    for _, credits in demos:
        for actor in credits.get('cast', []):
            steam, name = actor.get('steam_id'), actor.get('name')
            if isinstance(steam, str) and re.fullmatch('[1-9][0-9]{16}', steam) and isinstance(name, str) and name.strip() and name.strip() != steam:
                labels.setdefault(steam, name)
    missing = database.execute('SELECT DISTINCT actor FROM pairs').fetchall()
    missing = sum(actor not in labels for (actor,) in missing)
    if missing:
        raise MissingActorLabels(missing)
    return labels


def demo_component(demo):
    """One path component for a canonical demo ID, as the API's encodeURIComponent spells it."""
    if not isinstance(demo, str) or not demo or demo in ('.', '..') or '\0' in demo or len(demo) > 200:
        raise ValueError('Invalid canonical demo identity')
    return quote(demo, safe="~!*'()")


def phase(name):
    print(json.dumps({'event': 'paper_producer_phase', 'phase': name}), file=sys.stderr, flush=True)


# Renderer and exporter code that reaches a book but is outside layoutDigest:
# the worker and its local modules, the compiled public projection with the
# API sources it and the demo cover import, the dependency locks, and the
# exporter. Over-inclusive on purpose; it changes only with the producer image.
RENDERER_FILES = ('apps/web/paper-artifact.mjs', 'apps/web/demo-paper-cover.mjs',
                  'apps/web/fontkit-gpos-anchor-guard.mjs', 'apps/web/package-lock.json',
                  'apps/api/package-lock.json', 'tools/paper/offline_index.py')
RENDERER_TREES = (('apps/web/src', '.ts'), ('apps/api/src', '.ts'), ('apps/api/dist', '.js'))


def renderer_files(repo=REPO):
    files = [repo / name for name in RENDERER_FILES]
    for folder, suffix in RENDERER_TREES:
        found = sorted(path for path in (repo / folder).rglob('*' + suffix) if path.is_file())
        if not found:
            raise ValueError('Paper renderer sources missing')
        files += found
    return files


def renderer_digest(repo=REPO):
    result = hashlib.sha256()
    for path in renderer_files(repo):
        result.update((str(path.relative_to(repo)) + '\0' + digest(path) + '\n').encode())
    return result.hexdigest()


def configs(config, target, ready, metadata, labels, work, indexed):
    # policyRevision is audit data: the generation each book was rendered
    # under. bulk.py's book identity leaves it out (see bulk.identity()). It
    # reaches only audit fields: the manifest, the private book receipt and the
    # opaque PDF trailer /ID, which paper-artifact.mjs derives from all pins.
    # It reaches no rendered content; what a policy change can do to a book
    # arrives through the rows (fixed by rawSha256) or the labels.
    pins = {'version': 1, 'publicationId': target['publicationId'],
            'sourcePublicationId': metadata['source']['publication'],
            'sourceDigest': metadata['rows']['body_sha256'], 'layoutDigest': target['layoutDigest'],
            'policyRevision': str(metadata['policy_generation'])}
    common = {'publicOrigin': require_public_origin(config.get('publicOrigin')), 'font': str(REPO / 'apps/web/src/assets/fonts/NotoSansMono-Regular.ttf'),
              'publicProjectionModule': str(REPO / 'apps/api/dist/screenplay.js'), 'input': '/dev/stdin',
              'sourceSha256': metadata['rows']['sha256'], 'rendererSha256': renderer_digest()}
    result = []
    db = sqlite3.connect('file:' + quote(str((work / 'index/offsets.sqlite').resolve())) + '?mode=ro&immutable=1', uri=True)
    try:
        labels = actor_labels(db, labels)
        # Actor sides are one book per (actor, session); the index holds only
        # pairs with at least one entry, so absent pairs have no book.
        for variant, actor, demo, count in db.execute('SELECT variant,actor,demo,count FROM pairs ORDER BY variant,actor,demo'):
            name = 'expanded' if variant else 'compact'
            result.append({**common, 'pins': {**pins, 'scope': {'steamId': actor, 'demoId': demo, 'sides': True}, 'variant': name},
                           'layoutOptions': {'title': 'Actor sides · ' + labels[actor], 'actorSides': True,
                                             'featuredSteamId': actor, 'showEvents': bool(variant)},
                           'expectedEntries': count,
                           'outDir': str(work / 'artifacts/actors' / actor / 'demos' / demo_component(demo) / name),
                           'exportArgs': ['pair', str(variant), actor, demo]})
        for variant, demo, count, credits in db.execute('SELECT variant,demo,entry_count,credits FROM demos ORDER BY variant,demo'):
            name = 'expanded' if variant else 'compact'
            result.append({**common, 'pins': {**pins, 'scope': {'demoId': demo}, 'variant': name},
                           'layoutOptions': {'showEvents': bool(variant)}, 'demoCredits': json.loads(credits),
                           'expectedEntries': count, 'outDir': str(work / 'artifacts/demos' / demo_component(demo) / name),
                           'exportArgs': ['demo', str(variant), demo]})
    finally:
        db.close()
    paths = []
    folder = work / 'scope-configs'
    folder.mkdir(mode=0o700, exist_ok=True)
    for n, row in enumerate(result):
        path = folder / (str(n) + '.json')
        save(path, row)
        paths.append(str(path))
    return result, paths


def selection_key(target):
    return hashlib.sha256(json.dumps(target, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def spool_path(config, target):
    return Path(config['spoolRoot']) / target['dump_sha256'] / selection_key(target)


def package(config, target, metadata, scopes, work):
    spool = spool_path(config, target)
    spool.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with spool.with_name(spool.name + '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return package_locked(config, target, metadata, scopes, work, spool)


def package_locked(config, target, metadata, scopes, work, spool):
    staging = spool.with_name(spool.name + '.building')
    expected = {'version': 1, **target, 'sourcePublicationId': metadata['source']['publication'],
                'sourceDigest': metadata['rows']['body_sha256'], 'scopes': len(scopes)}
    # A successful retry reuses only the exact bound complete bundle.
    if spool.exists():
        previous = read_json(spool / 'receipt.json', True)
        if any(previous.get(k) != v for k, v in expected.items()) or previous.get('tar_bytes') != (spool / 'bundle.tar').stat().st_size or previous.get('tar_sha256') != digest(spool / 'bundle.tar'):
            raise ValueError('Existing paper spool differs; keep it for operator inspection')
        return previous
    spool.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.path.lexists(staging):
        # Only this Python process writes the exact selection's tar stage; its
        # flock cannot survive SIGKILL. No exporter/Node child uses this path.
        info = staging.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or any(p.name not in ('bundle.tar', 'receipt.json', 'receipt.json.new') or not p.is_file() or p.is_symlink() for p in staging.iterdir()):
            raise ValueError('Unsafe interrupted paper package stage')
        shutil.rmtree(staging)
    staging.mkdir(mode=0o700)
    try:
        with tarfile.open(staging / 'bundle.tar', mode='w', format=tarfile.USTAR_FORMAT) as archive:
            for scope in scopes:
                folder = Path(scope['outDir'])
                relative = folder.relative_to(work / 'artifacts')
                for name in FILES:
                    path = folder / name
                    info = path.lstat()
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        raise ValueError('Invalid completed paper file')
                    member = tarfile.TarInfo(str(relative / name))
                    member.size, member.mode = info.st_size, 0o640
                    with path.open('rb') as source:
                        archive.addfile(member, source)
        bundle = staging / 'bundle.tar'
        if bundle.stat().st_size > config.get('maxOutputBytes', 2 * 1024**3):
            raise ValueError('Complete paper tar exceeds declared output budget')
        with bundle.open('rb') as source:
            os.fsync(source.fileno())
        receipt = {**expected, 'tar_sha256': digest(bundle), 'tar_bytes': bundle.stat().st_size}
        save(staging / 'receipt.json', receipt)  # LAST: no ready marker before complete bytes.
        staging.rename(spool)
        fd = os.open(spool.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return receipt
    except BaseException:
        if staging.exists():
            shutil.rmtree(staging)
        raise


@contextlib.contextmanager
def source_lease(config, target):
    path = Path(config['readyRoot']).parent / 'locks' / (target['dump_sha256'] + '.lock')
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError as error:
        raise NotReady('Matching sealed source lock pending') from error
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or info.st_nlink != 1:
            raise ValueError('Unsafe source lifetime lock')
        fcntl.flock(descriptor, fcntl.LOCK_SH)
        yield
    finally:
        os.close(descriptor)


def produce(config, target):
    target = selection(target)
    with source_lease(config, target):
        return produce_locked(config, target)


def produce_locked(config, target):
    public_origin = require_public_origin(config.get('publicOrigin'))
    if require_public_origin(os.environ.get('PUBLIC_ORIGIN')) != public_origin:
        raise ValueError('Producer public origin differs')
    if target['layoutDigest'] != layout_digest(REPO, public_origin):
        raise NotReady('Current producer layout differs from target')
    phase('source_validation')
    ready, metadata, labels = source_inputs(config, target)
    work = Path(config['workRoot']) / target['dump_sha256'] / target['publicationId'] / target['layoutDigest']
    proof = {'rawSha256': metadata['rows']['sha256'], 'labels_sha256': digest(ready['labels'])}
    spool = spool_path(config, target)
    if spool.exists():
        if read_json(work / 'source-proof.json', True) != proof:
            raise ValueError('Completed paper source/labels changed')
        previous = read_json(spool / 'receipt.json', True)
        expected = {**target, 'sourcePublicationId': metadata['source']['publication'],
                    'sourceDigest': metadata['rows']['body_sha256']}
        if any(previous.get(k) != v for k, v in expected.items()) or previous.get('version') != 1 or type(previous.get('scopes')) is not int or previous['scopes'] < 0 or previous.get('tar_bytes') != (spool / 'bundle.tar').stat().st_size or previous.get('tar_sha256') != digest(spool / 'bundle.tar'):
            raise ValueError('Existing paper spool differs')
        discard_completed(work)
        return previous
    work.mkdir(parents=True, exist_ok=True, mode=0o700)
    budget = config.get('maxOutputBytes', 2 * 1024**3)
    if type(budget) is not int or budget < 1:
        raise ValueError('Invalid output budget')
    indexed = index_config(config, ready, metadata, work)
    with (work / 'producer.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A killed run (SIGKILL, OOM, reboot, docker stop) can leave a staging
        # or retired index beside work/index, or retired books. This lock
        # excludes every other build and reader of them, and both are
        # reproducible, so delete them before measuring free space they would
        # otherwise hold.
        discard_stale(indexed['indexDir'])
        discard_stale(work / 'artifacts')
        # Scope outputs coexist with their transfer tar; source tar is already
        # allocated by its provider. Reserve the bounded index and normal floor.
        required = 2 * budget + max_index_bytes(config) + config.get('minFreeBytes', 5 * 1024**3)
        if shutil.disk_usage(work).free < required:
            raise ValueError('Insufficient declared paper workspace reserve')
        source_proof = work / 'source-proof.json'
        # Different rows are a different sealed source: refuse. Different
        # labels are not: each book's identity carries the label it renders,
        # so only the affected books are rendered again. The proof records
        # the labels the next tar is built from.
        if source_proof.exists() and read_json(source_proof, True)['rawSha256'] != proof['rawSha256']:
            raise ValueError('Paper source changed during retry')
        save(source_proof, proof)
        phase('index_validation')
        index_dir = Path(indexed['indexDir'])
        receipt = installed_index_receipt(index_dir)
        if receipt is not None and any(receipt[k] != indexed[k] for k in ('rawSha256', 'bodySha256', 'publicationId')):
            # A whole index of different content: refuse and leave it for
            # inspection rather than rebuild over it.
            raise ValueError('Existing index source differs')
        if receipt is None or receipt['sourceIdentity'] != identity(Path(ready['source']).stat()):
            # No whole index, or the same sealed content re-materialized as a
            # new file (new inode/mtime). The offsets are bound to the file
            # identity they were built from, and readers re-check it, so build
            # one for the current file.
            if os.path.lexists(index_dir):
                retire(index_dir)
            with contextlib.redirect_stdout(sys.stderr):
                build(indexed)
        save(work / 'index-config.json', indexed)
        phase('scope_configuration')
        scopes, paths = configs(config, target, ready, metadata, labels, work, indexed)
        settings = {'root': str(work), 'scopeConfigs': paths, 'exporter': str(REPO / 'tools/paper/offline_index.py'),
                    'producer': str(REPO / 'apps/web/paper-artifact.mjs'), 'node': config.get('node', '/usr/bin/node'),
                    'psqlCommand': ['--config', str(work / 'index-config.json')],
                    'workers': config.get('workers', 2), 'maxOutputBytes': config.get('maxOutputBytes', 2 * 1024**3),
                    'workerPrefix': config.get('workerPrefix', []), 'cpuSets': config.get('cpuSets', [''] * config.get('workers', 2))}
        save(work / 'settings.json', settings)
        phase('rendering')
        # bulk.py and every exporter and worker it starts inherit this lock's
        # open file description, so the lock stays held while any of them can
        # still write a book stage, even after this process is killed.
        subprocess.run([sys.executable, str(REPO / 'tools/paper/bulk.py'), str(work / 'settings.json')], check=True, stdout=sys.stderr,
                       pass_fds=(lock.fileno(),), env=dict(os.environ, PAPER_PRODUCER_LOCK_FD=str(lock.fileno())))
        phase('packaging')
        receipt = package(config, target, metadata, scopes, work)
        # All bounded exporters/workers have exited. The completed tar now owns
        # the reproducible output; keep only small configs/logs/audit receipts.
        retire(work / 'index')
        retire(work / 'artifacts')
        return receipt


def discard_completed(work):
    """Delete the reproducible index and books a kill left after packaging.

    The tar is complete, so nothing reads them again. Skipped while another
    process holds the work lock; the next completed retry tries again."""
    with (work / 'producer.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        for name in ('index', 'artifacts'):
            discard_stale(work / name)
            if os.path.lexists(work / name):
                retire(work / name)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        raw = sys.stdin.buffer.read(16385)
        if len(raw) > 16384:
            raise ValueError('Oversized paper selection')
        print(json.dumps(produce(read_json(sys.argv[1], True), json.loads(raw))))
    except NotReady:
        print(json.dumps({'ok': False, 'state': 'sealed_source_pending'}))
        raise SystemExit(75)
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        diagnostic = {'event': 'paper_producer_refused', 'reason': 'canonical_actor_labels_unavailable' if isinstance(error, MissingActorLabels) else type(error).__name__}
        if isinstance(error, MissingActorLabels):
            diagnostic['missing_actor_count'] = error.count
        print(json.dumps(diagnostic), file=sys.stderr)
        raise SystemExit(1)

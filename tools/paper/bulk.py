"""Private operational driver; source records pass only through a pipe.

Per-scope process lifetime bounds PDFKit metadata. A final rename occurs only
when both source pre/post authority/count guards and the PDF worker succeed.
All settings/labels/logs are project-private; no credentials are accepted.

A completed book is reused only when its private receipt records the same
identity: a digest of every input that reaches the exporter and renderer for
that book (identity()), except the policy generation. The generation reaches
only audit fields: the manifest, the receipt and the opaque PDF trailer /ID
(derived from all pins), never rendered content. A reused book keeps the
generation it was rendered under in all three, so it is consistent with itself
but not byte-identical to a fresh render under the current generation. A book
whose identity differs is retired and rendered again; a book whose identity
matches but whose bytes differ from its receipt refuses for inspection.

Stale stages and stale books are removed only when the producer hands this
driver its exclusive work lock (PAPER_PRODUCER_LOCK_FD). The lock's open file
description is passed on to every exporter and worker, so the lock stays held
while any process that could still write a stage is alive. Run by hand,
without the lock, the driver refuses them as before.
"""
import concurrent.futures, fcntl, hashlib, json, os, pathlib, queue, re, shutil, signal, struct, subprocess, sys, threading, time
settings = json.loads(pathlib.Path(sys.argv[1]).read_text())
root = pathlib.Path(settings['root']).resolve()
root.mkdir(parents=True, exist_ok=True, mode=0o700)
assert root.is_dir() and (not root.is_symlink())
marker = root / 'bulk-complete.json'
marker.unlink(missing_ok=True)
scopes = [json.loads(pathlib.Path(path).read_text()) for path in settings['scopeConfigs']]
assert all(isinstance(c.get('exportArgs'), list) and c['exportArgs'] for c in scopes), 'every scope names its exporter arguments'
assert all(isinstance(c.get(k), str) and re.fullmatch('[a-f0-9]{64}', c[k]) for c in scopes for k in ('sourceSha256', 'rendererSha256')), 'every scope names its source and renderer digests'
scopes.sort(key=lambda c: -c['expectedEntries'])
lock = threading.Lock()
started = time.monotonic()
owned = root / 'bulk-private'
owned.mkdir(mode=0o700, exist_ok=True)
for sub in ['configs', 'logs', 'receipts', 'scratch']:
    (owned / sub).mkdir(mode=0o700, exist_ok=True)
stop = threading.Event()
output_bytes = 0
completed = 0
slots = queue.Queue()
for cpu_set in settings.get('cpuSets', [''] * settings.get('workers', 1)):
    slots.put(cpu_set)
assert slots.qsize() == settings.get('workers', 1)
active = set()
produced = reused = retired = discarded = 0


def held_lock():
    """The producer's exclusive work lock, inherited from publish.py, or None."""
    value = os.environ.get('PAPER_PRODUCER_LOCK_FD')
    if value is None:
        return None
    fd = int(value)
    held, expected = os.fstat(fd), (root / 'producer.lock').stat()
    assert (held.st_dev, held.st_ino) == (expected.st_dev, expected.st_ino), "inherited lock is not this work directory's"
    # Same open file description as the producer's, so this confirms the
    # exclusive lock without waiting; any other holder makes it fail.
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return fd


lock_fd = held_lock()
child_fds = () if lock_fd is None else (lock_fd,)

def cancel(signum, frame):
    stop.set()
    with lock:
        for proc in active:
            if proc.poll() is None:
                proc.terminate()
signal.signal(signal.SIGTERM, cancel)
signal.signal(signal.SIGINT, cancel)

def validate_files(c, directory, policy_revision=None):
    """Structure of a whole book for config c. policy_revision is the one it
    was rendered under: the current one for a new book, the recorded one for
    a reused book."""
    manifest = json.loads((directory / 'manifest.json').read_text())
    pins = dict(c['pins'], policyRevision=policy_revision or c['pins']['policyRevision'])
    assert all((manifest.get(k) == v for k, v in pins.items())), 'existing identity mismatch'
    assert manifest['totalEntries'] == c['expectedEntries'], 'existing count mismatch'
    assert (directory / 'document.pdf').stat().st_size == manifest['pdfBytes']
    assert (directory / 'entry-pages.bin').stat().st_size == manifest['totalEntries'] * 4
    assert (directory / 'page-index.bin').stat().st_size == manifest['totalPages'] * 24
    assert manifest['totalPages'] > 0
    assert json.loads((directory / 'contents.json').read_text())['version'] == 1, 'contents missing'
    with (directory / 'page-index.bin').open('rb') as index:
        index.seek(-24, 2)
        offset, length = struct.unpack('<QI', index.read(12))
    assert (directory / 'pages.bin').stat().st_size == offset + length, 'page data size mismatch'
    return sum((p.stat().st_size for p in directory.iterdir() if p.is_file()))

def scope_tag(c):
    return hashlib.sha256(json.dumps([c['pins']['scope'], c['pins']['variant']], sort_keys=True).encode()).hexdigest()

# Everything in a scope config that reaches the exporter or the renderer,
# besides pins. Paths (font, projection module, outDir, input) are not content;
# their bytes are bound by layoutDigest and rendererSha256.
IDENTITY_KEYS = ('exportArgs', 'expectedEntries', 'layoutOptions', 'demoCredits', 'publicOrigin',
                 'sourceSha256', 'rendererSha256')


def identity(c):
    """Content identity of one book: its pins without policyRevision, plus
    every other exporter and renderer input. sourceSha256 binds the whole
    sealed rows file, so the scope's rows, its demo credits and cast, and every
    exclusion, opt-out or withdrawal applied to them; layoutOptions carries the
    actor label in an actor-sides title."""
    pins = {k: v for k, v in c['pins'].items() if k != 'policyRevision'}
    value = {'pins': pins, **{k: c.get(k) for k in IDENTITY_KEYS}}
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest()


def file_digests(directory):
    result = {}
    for path in sorted(directory.iterdir()):
        assert path.is_file() and not path.is_symlink(), 'unexpected book entry'
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
        result[path.name] = digest.hexdigest()
    return result


def receipt_path(c):
    return owned / 'receipts' / (scope_tag(c) + '.json')


def recorded(c):
    """This book's receipt if it is whole and records the current identity."""
    try:
        proof = json.loads(receipt_path(c).read_text())
    except (FileNotFoundError, json.JSONDecodeError, UnicodeDecodeError):
        return None
    if not isinstance(proof, dict) or proof.get('version') != 2 or proof.get('identitySha256') != identity(c):
        return None
    return proof


def reuse(c, final, proof):
    """Size of a book whose receipt records the current identity. Its bytes
    must be exactly the recorded ones; anything else refuses for inspection."""
    assert final.is_dir() and not final.is_symlink(), 'existing book differs from its receipt'
    assert json.loads((final / 'manifest.json').read_text()) == proof['manifest'], 'existing book differs from its receipt'
    size = validate_files(c, final, proof['policyRevision'])
    assert file_digests(final) == proof['files'], 'existing book differs from its receipt'
    return size


def fsync_path(path, directory=False):
    fd = os.open(path, os.O_RDONLY | (os.O_DIRECTORY if directory else 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def stages(final):
    """Stage siblings of one book. Book leaves are only 'compact' or
    'expanded', so these exact names never collide with a demo or actor
    directory, whatever the demo ID."""
    return [pathlib.Path(str(final) + suffix) for suffix in ('.pending', '.pending.building', '.retired')]


def remove_stage(path):
    """Delete one stale stage or retired book; never follows a link."""
    info = path.lstat()
    if path.is_symlink() or not path.is_dir():
        path.unlink()
        return
    assert info.st_uid == os.geteuid(), 'unsafe private book stage'
    shutil.rmtree(path)


def retire_book(c, final):
    """Take a stale book out of service by one rename, then delete it."""
    retired_path = stages(final)[2]
    final.rename(retired_path)
    fsync_path(final.parent, directory=True)
    receipt_path(c).unlink(missing_ok=True)
    remove_stage(retired_path)

def run_scope(row):
    global completed, output_bytes, produced, reused, retired
    if stop.is_set():
        return
    c = json.loads(json.dumps(row))
    final = pathlib.Path(c['outDir'])
    tag = scope_tag(c)
    status = 'reused'
    size = None
    if os.path.lexists(final):
        proof = recorded(c)
        if proof is not None:
            size = reuse(c, final, proof)
        else:
            # Rendered from other inputs, or its receipt is gone: reproducible
            # output, so it is rendered again from the current inputs.
            assert lock_fd is not None, 'existing identity mismatch'
            retire_book(c, final)
            status = 'retired'
    if size is None:
        pending = pathlib.Path(str(final) + '.pending')
        assert not any(os.path.lexists(stage) for stage in stages(final)), 'stale private pending stage requires owner/process inspection'
        c['outDir'] = str(pending)
        config = owned / 'configs' / f'{tag}.json'
        config.write_text(json.dumps(c) + '\n')
        config.chmod(0o600)
        env = dict(os.environ, UV_THREADPOOL_SIZE='2', TMPDIR=str(owned / 'scratch'))
        cmd = [*settings.get('exporterPrefix', [sys.executable]), settings['exporter'],
               *c['exportArgs'], *settings['psqlCommand']]
        export = None
        worker = None
        cpu_set = slots.get()
        log = owned / 'logs' / f'{tag}.log'
        worker_receipt = owned / 'logs' / f'{tag}.worker.json'
        try:
            with log.open('wb') as errors, worker_receipt.open('wb') as receipt:
                export = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errors, env=env, pass_fds=child_fds)
                prefix = [arg.format(cpus=cpu_set) for arg in settings.get('workerPrefix', [])]
                worker = subprocess.Popen([*prefix, settings.get('node', 'node'), '--max-old-space-size=1536', '--experimental-strip-types', settings['producer'], str(config)], stdin=export.stdout, stdout=receipt, stderr=errors, env=env, pass_fds=child_fds)
                with lock:
                    active.update([export, worker])
                if stop.is_set():
                    export.terminate()
                    worker.terminate()
                export.stdout.close()
                worker_code = worker.wait()
                export_code = export.wait()
            if worker_code or export_code:
                raise RuntimeError(f'private scope process failed; see exact project log; source={export_code},producer={worker_code}')
            c['outDir'] = str(final)
            size = validate_files(c, pending)
            manifest = json.loads((pending / 'manifest.json').read_text())
            # The book's bytes are durable before its receipt and its rename,
            # so a power loss cannot leave a final book with torn files.
            for path in pending.iterdir():
                fsync_path(path)
            fsync_path(pending, directory=True)
            proof = {'version': 2, 'identitySha256': identity(c), 'policyRevision': c['pins']['policyRevision'],
                     'files': file_digests(pending), 'sourceExit': 0, 'producerExit': 0, 'manifest': manifest,
                     'workerReceipt': json.loads(worker_receipt.read_text())}
            proof_path = receipt_path(c)
            temp = pathlib.Path(str(proof_path) + '.tmp')
            temp.write_text(json.dumps(proof) + '\n')
            temp.chmod(0o600)
            temp.replace(proof_path)
            pending.rename(final)
            fsync_path(final.parent, directory=True)
            if status != 'retired':
                status = 'produced'
        except BaseException:
            for proc in [worker, export]:
                if proc and proc.poll() is None:
                    proc.terminate()
            for proc in [worker, export]:
                if proc:
                    try:
                        proc.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
            if pending.exists():
                shutil.rmtree(pending)
            building = pathlib.Path(str(pending) + '.building')
            if building.exists():
                shutil.rmtree(building)
            raise
        finally:
            with lock:
                active.discard(export)
                active.discard(worker)
            slots.put(cpu_set)
    with lock:
        output_bytes += size
        completed += 1
        if status == 'reused':
            reused += 1
        else:
            produced += 1
            retired += status == 'retired'
        assert output_bytes <= settings.get('maxOutputBytes', 2 * 1024 ** 3), 'private artifact set exceeded declared disk budget'
        record = {'completedScopes': completed, 'totalScopes': len(scopes), 'producedScopes': produced,
                  'reusedScopes': reused, 'retiredScopes': retired, 'discardedStages': discarded,
                  'outputBytes': output_bytes, 'elapsedSeconds': round(time.monotonic() - started), 'lastStatus': status}
        tmp = owned / 'progress.json.tmp'
        tmp.write_text(json.dumps(record) + '\n')
        tmp.chmod(0o600)
        tmp.replace(owned / 'progress.json')
        if completed % 25 == 0 or completed == len(scopes):
            print(json.dumps(record), flush=True)
# Under the lock, a stage beside a book belongs to a dead run: delete it and
# render that book again. A partial stage is never adopted.
for row in scopes:
    for stage in stages(pathlib.Path(row['outDir'])):
        if os.path.lexists(stage):
            assert lock_fd is not None, 'stale private pending stage requires owner/process inspection'
            remove_stage(stage)
            discarded += 1
try:
    with concurrent.futures.ThreadPoolExecutor(max_workers=settings.get('workers', 1)) as pool:
        futures = [pool.submit(run_scope, row) for row in scopes]
        for future in concurrent.futures.as_completed(futures):
            try:
                future.result()
            except BaseException:
                stop.set()
                raise
except BaseException:
    stop.set()
    raise
if stop.is_set():
    raise RuntimeError('Bulk production interrupted; complete marker withheld')
marker_temp = root / 'bulk-complete.json.tmp'
marker_temp.write_text(json.dumps({'scopes': completed, 'producedScopes': produced, 'reusedScopes': reused,
    'retiredScopes': retired, 'discardedStages': discarded, 'outputBytes': output_bytes, 'sourcePublicationId': scopes[0]['pins']['sourcePublicationId'] if scopes else None, 'layoutDigest': scopes[0]['pins']['layoutDigest'] if scopes else None, 'elapsedSeconds': round(time.monotonic() - started)}) + '\n')
marker_temp.chmod(0o600)
marker_temp.replace(marker)

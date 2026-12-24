"""Private immutable native audits and separate catalog packets; no publication."""
import hashlib
import json
import os
import shutil
import subprocess
import time

MAX_PACKET = 32 * 1024**2
MAX_AUDIT = 512 * 1024**2
MAX_LINE = 8 * 1024**2


def regular(path, limit):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError('invalid private artifact')
    return path


def check_deadline(deadline):
    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError('private artifact time budget exhausted')


def digest(path, deadline=None):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(1024 * 1024):
            check_deadline(deadline)
            value.update(chunk)
    return value.hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    with open(path, 'x', opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
        json.dump(value, stream, separators=(',', ':'))
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())


def valid_finality(source):
    """Accept only the current producer's explicit complete or verified-prefix state."""
    status = source.get('completeness')
    tick = source.get('last_certain_tick')
    return ('last_certain_tick' in source and ((status == 'complete' and tick is None) or
            (status == 'truncated' and type(tick) is int and 0 <= tick <= 2**32 - 1)))


def validate(packet, audit, demo, revision, generation, deadline=None):
    check_deadline(deadline)
    data = json.loads(regular(packet, MAX_PACKET).read_bytes())
    source = data.get('source')
    if (data.get('schema_version') != 1 or not isinstance(source, dict) or
            set(source) != {'sha256', 'generation', 'extractor_revision', 'completeness', 'last_certain_tick'} or
            source['sha256'] != demo or source['generation'] != generation or
            source['extractor_revision'] != revision or not valid_finality(source)):
        raise ValueError('player packet provenance mismatch')
    regular(audit, MAX_AUDIT)
    first = last = None
    with audit.open('rb') as stream:
        while line := stream.readline(MAX_LINE + 1):
            check_deadline(deadline)
            if len(line) > MAX_LINE or not line.endswith(b'\n'):
                raise ValueError('invalid private audit record')
            if first is None:
                first = json.loads(line)
            last = line
    summary = json.loads(last) if last else {}
    if (first is None or first.get('record') != 'header' or first.get('source') != {
            'sha256': demo, 'parser_revision': revision} or
            summary.get('record') != 'summary' or
            summary.get('complete') is not (source['completeness'] == 'complete')):
        raise ValueError('incomplete private audit')
    for path in (packet, audit):
        with path.open('rb') as stream:
            os.fsync(stream.fileno())
    return {'schema_version': 1, 'source': data['source'],
            'packet_sha256': digest(packet, deadline), 'audit_sha256': digest(audit, deadline),
            'packet_bytes': packet.stat().st_size, 'audit_bytes': audit.stat().st_size}


def is_current(session, store, demo, revision, deadline=None):
    """Never infer completion from a packet alone after a crash."""
    try:
        packet = regular(session / 'player-events.json', MAX_PACKET)
        receipt = json.loads(regular(session / 'player-events-receipt.json', 4096).read_bytes())
        source = receipt['source']
        generation = source['generation']
        if (not isinstance(source, dict) or source.get('sha256') != demo
                or source.get('extractor_revision') != revision or not valid_finality(source)
                or isinstance(generation, bool) or not isinstance(generation, int)
                or not 0 < generation < 2**53):
            return False
        saved = store / demo / str(generation)
        if saved.is_symlink() or not saved.is_dir():
            return False
        actual = validate(saved / 'packet.json', saved / 'audit.jsonl', demo, revision, generation, deadline)
        return actual == receipt and digest(packet, deadline) == receipt['packet_sha256']
    except (OSError, ValueError, KeyError, TypeError):
        return False


def process(binary, revision, obj, source, session, timeout, ledger, store, reserve_generation, stderr=None):
    """Caller holds gameplay lock. A failed generation is consumed, never reset."""
    deadline = time.monotonic() + timeout
    demo = obj['sha256']
    if is_current(session, store, demo, revision, deadline):
        return 'current'
    if source.stat().st_size != obj['bytes']:
        raise ValueError('source size mismatch')
    current = session / 'player-events.json'
    generation = reserve_generation(ledger, current)
    parent = store / demo
    if parent.is_symlink() or store.is_symlink():
        raise ValueError('invalid private revision directory')
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    stage = parent / '.staging'
    # Single global producer lock makes this exact staging directory ours.
    if stage.is_symlink():
        raise ValueError('invalid private staging directory')
    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir(mode=0o700)
    packet, audit = stage / 'packet.json', stage / 'audit.jsonl'
    try:
        subprocess.run([str(binary), str(source), '--parser-revision', revision,
            '--expected-sha256', demo, '--player-events-output', str(packet),
            '--player-events-generation', str(generation), '--private-native-audit', str(audit),
            '--allow-truncated'],
            check=True, timeout=max(0.001, deadline - time.monotonic()), stderr=stderr)
        receipt = validate(packet, audit, demo, revision, generation, deadline)
        write_json(stage / 'receipt.json', receipt)
        sync_directory(stage)
        saved = parent / str(generation)
        if saved.exists():
            raise ValueError('immutable revision already exists')
        os.rename(stage, saved)
        sync_directory(parent)
        session.mkdir(mode=0o700, parents=True, exist_ok=True)
        for name, source_name in [('player-events.json', 'packet.json'),
                                  ('player-events-receipt.json', 'receipt.json')]:
            temporary = session / ('.' + name + '.staging')
            temporary.unlink(missing_ok=True)
            # Same filesystem: preserve exact validated bytes, never serialize packet again.
            os.link(saved / source_name, temporary, follow_symlinks=False)
            os.replace(temporary, session / name)
        sync_directory(session)
    finally:
        if stage.exists():
            shutil.rmtree(stage)
    return 'written'

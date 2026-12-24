"""Bounded, restartable CPU-only gameplay sidecar reanalysis."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

import player_events
import condition_rises


def sha256(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def worklist(root):
    raw = (root / 'raw').resolve()
    data = json.loads((raw / 'index.json').read_text())
    if data.get('schema_version') != 1:
        raise ValueError('unsupported index')
    for obj in data['objects']:
        sha = obj['sha256']
        if not re.fullmatch(r'[a-f0-9]{64}', sha):
            raise ValueError('invalid digest')
        path = (root / obj['path']).resolve()
        if not path.is_relative_to(raw) or path.name != sha + '.dem':
            raise ValueError('source outside raw archive')
        yield obj, path


def reserve_generation(ledger, existing_output=None):
    """Reserve a durable per-demo generation; callers hold the global lock."""
    ledger.parent.mkdir(parents=True, exist_ok=True)
    try:
        previous = json.loads(ledger.read_text())['generation']
        if not isinstance(previous, int) or isinstance(previous, bool) or not 0 < previous < 2**53 - 1:
            raise ValueError('invalid generation ledger')
    except FileNotFoundError:
        if existing_output is not None and existing_output.exists():
            raise ValueError('generation ledger missing for existing sidecar')
        previous = 0
    generation = max(previous + 1, time.time_ns() // 1000)
    if generation >= 2**53:
        raise ValueError('generation exceeds safe integer range')
    stage = ledger.with_suffix('.staging')
    with stage.open('w') as stream:
        json.dump({'generation': generation}, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stage, ledger)
    directory = os.open(ledger.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    return generation


def process(binary, revision, obj, source, session, timeout, ledger, include_conditions=False, receipt=None, retry_terminal=False):
    session.mkdir(parents=True, exist_ok=True)
    output = session / 'gameplay.json'
    if output.exists():
        data = json.loads(output.read_text())
        if condition_rises.is_current(data,obj,revision,include_conditions,ledger):
            return 'current'
    if include_conditions and not retry_terminal and terminal_current(receipt, obj, revision, source, condition=True):
        return 'conditions:unavailable_structural_truncation'
    if include_conditions:
        condition_rises.require_capability(binary)
    if source.stat().st_size != obj['bytes']:
        raise ValueError('source size mismatch')
    # Single locked producer, so the stage belongs exclusively to this dispatcher.
    stage = session / '.gameplay.json.staging'
    stage.unlink(missing_ok=True)
    try:
        command = [str(binary), str(source), '--output', str(stage), '--parser-revision', revision,
                   '--expected-sha256', obj['sha256'], *(['--include-condition-rises', '--allow-truncated'] if include_conditions else [])]
        if include_conditions and receipt is not None:
            receipt.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            diagnostic = receipt.with_suffix('.diagnostic-staging')
            try:
                with diagnostic.open('wb') as error_file:
                    try:
                        subprocess.run(command, check=True, timeout=timeout, stderr=error_file)
                    except subprocess.CalledProcessError as exc:
                        error_file.flush()
                        if exc.returncode != 1 or not record_truncation(receipt, obj, revision, source, diagnostic, condition=True):
                            raise
                        return 'conditions:unavailable_structural_truncation'
            finally:
                diagnostic.unlink(missing_ok=True)
        else:
            subprocess.run(command, check=True, timeout=timeout)
        data = json.loads(stage.read_text())
        if data.get('source', {}).get('sha256') != obj['sha256'] or data['source'].get('parser_revision') != revision:
            raise ValueError('sidecar provenance mismatch')
        if include_conditions:
            condition_rises.validate(data,obj,revision)
        data['source']['generation'] = reserve_generation(ledger, output)
        with stage.open('w') as stream:
            json.dump(data, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(stage, output)
        if include_conditions and receipt is not None:
            receipt.with_suffix('.terminal.json').unlink(missing_ok=True)
    finally:
        stage.unlink(missing_ok=True)
    return 'written'


def valid_chat_generation(value):
    return type(value) is int and 0 < value < 2**53


def chat_current(output, obj, revision, ledger, receipt=None):
    if not output.exists():
        return False
    data = json.loads(output.read_text())
    if (data.get('schema_version') != 1 or data.get('demo_sha256') != obj['sha256']
            or data.get('parser_revision') != revision or not isinstance(data.get('entries'), list)
            or not valid_chat_generation(data.get('generation')) or not player_events.valid_finality(data)):
        return False
    # A missing/corrupt ledger cannot silently make an old sidecar current.
    reserved = json.loads(ledger.read_text()).get('generation')
    if not valid_chat_generation(reserved) or reserved < data['generation']:
        raise ValueError('chat generation ledger mismatch')
    if reserved > data['generation']:
        return False
    if receipt is not None:
        try:
            attestation = json.loads(receipt.read_text())
        except (FileNotFoundError, ValueError, OSError):
            return False
        if attestation != {'schema_version': 1, 'demo_sha256': obj['sha256'],
                           'parser_revision': revision, 'generation': data['generation'],
                           'sidecar_sha256': sha256(output)}:
            return False
    return True


TRUNCATION = re.compile(r"Error: Not enough data in the buffer to read all requested bits, requested to read [0-9]+ bits while only [0-9]+ bits are left\s*\Z")


def terminal_record(obj, revision, condition=False):
    record = {'schema_version': 1, 'demo_sha256': obj['sha256'],
              'parser_revision': revision, 'reason': 'structural_truncation'}
    if condition:
        record['condition_policy_sha256'] = condition_rises.POLICY
    return record


def terminal_current(receipt, obj, revision, source, condition=False):
    if receipt is None:
        return False
    terminal = receipt.with_suffix('.terminal.json')
    try:
        record = json.loads(terminal.read_text())
        return (record == terminal_record(obj, revision, condition)
                and source.stat().st_size == obj['bytes'] and sha256(source) == obj['sha256'])
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        if condition:
            return False
        raise


def record_truncation(receipt, obj, revision, source, diagnostic, condition=False):
    message = diagnostic.read_bytes() if diagnostic.stat().st_size <= 4096 else b''
    known = (message == b'Error: incomplete demo cannot establish condition rises\n' if condition
             else TRUNCATION.fullmatch(message.decode('utf-8', 'replace')))
    if (receipt is None or not known
            or source.stat().st_size != obj['bytes'] or sha256(source) != obj['sha256']):
        return False
    terminal = receipt.with_suffix('.terminal.json')
    temporary = receipt.with_suffix('.terminal-staging')
    try:
        with temporary.open('w') as stream:
            json.dump(terminal_record(obj, revision, condition), stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, terminal)
        directory = os.open(terminal.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)
    return True


def process_chat(binary, revision, obj, source, session, timeout, ledger, receipt=None, retry_terminal=False):
    """Publish an independent private sidecar with its own durable generation."""
    session.mkdir(parents=True, exist_ok=True)
    output = session / 'chat.json'
    if chat_current(output, obj, revision, ledger, receipt):
        return 'current'
    if not retry_terminal and terminal_current(receipt, obj, revision, source):
        return 'malformed'
    if source.stat().st_size != obj['bytes']:
        raise ValueError('source size mismatch')
    # The parser output and digest must not pass through the shared archive
    # until their trusted bytes are fixed. The parser shares this trust boundary.
    if receipt is not None:
        receipt.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    stage = receipt.with_suffix('.sidecar-staging') if receipt else session / '.chat.json.staging'
    shared_stage = session / '.chat.json.staging'
    stage.unlink(missing_ok=True)
    try:
        # Capture diagnostics privately; only the precise parser truncation error
        # on verified immutable bytes is terminal. All other failures propagate.
        diagnostic = receipt.with_suffix('.diagnostic-staging') if receipt else session / '.chat-diagnostic-staging'
        try:
            with diagnostic.open('wb') as error_file:
                try:
                    subprocess.run([str(binary), str(source), '--output', str(stage), '--parser-revision', revision,
                                    '--expected-sha256', obj['sha256'], '--allow-truncated'], check=True, timeout=timeout, stderr=error_file)
                except subprocess.CalledProcessError:
                    error_file.flush()
                    if not record_truncation(receipt, obj, revision, source, diagnostic):
                        raise
                    return 'malformed'
        finally:
            diagnostic.unlink(missing_ok=True)
        if receipt is not None:
            receipt.with_suffix('.terminal.json').unlink(missing_ok=True)
        if stage.stat().st_size >= 32 * 1024 * 1024:
            raise ValueError('chat sidecar exceeds size limit')
        data = json.loads(stage.read_text())
        if (data.get('demo_sha256') != obj['sha256'] or data.get('parser_revision') != revision
                or data.get('schema_version') != 1 or not isinstance(data.get('entries'), list)
                or not player_events.valid_finality(data)):
            raise ValueError('chat provenance mismatch')
        data['generation'] = reserve_generation(ledger, output)
        with stage.open('w') as stream:
            json.dump(data, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        digest = sha256(stage)
        if receipt is not None:
            # Bind mounts may cross filesystems. Copy fixed protected bytes to
            # an atomic archive stage; tampering there invalidates the receipt.
            shared_stage.unlink(missing_ok=True)
            with stage.open('rb') as source_stream, shared_stage.open('xb') as dest:
                shutil.copyfileobj(source_stream, dest)
                dest.flush()
                os.fsync(dest.fileno())
            os.replace(shared_stage, output)
        else:
            os.replace(stage, output)
        directory = os.open(session, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        if receipt is not None:
            # This directory must be mounted separately from the shared archive.
            receipt.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            temporary = receipt.with_suffix('.staging')
            try:
                with temporary.open('w') as stream:
                    json.dump({'schema_version': 1, 'demo_sha256': obj['sha256'],
                               'parser_revision': revision, 'generation': data['generation'],
                               'sidecar_sha256': digest}, stream)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, receipt)
                directory = os.open(receipt.parent, os.O_RDONLY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                temporary.unlink(missing_ok=True)
    finally:
        stage.unlink(missing_ok=True)
        shared_stage.unlink(missing_ok=True)
    return 'written'


def main():
    p = argparse.ArgumentParser()
    p.add_argument('root', type=Path)
    p.add_argument('--extractor', type=Path, required=True)
    p.add_argument('--chat-extractor', type=Path, help='optional additive private chat stage')
    p.add_argument('--chat-attestations', type=Path, help='protected chat/native/condition producer receipt directory, outside archive')
    p.add_argument('--retry-chat-terminal', action='store_true', help='retry structurally truncated chat inputs')
    p.add_argument('--retry-condition-terminal', action='store_true', help='retry parser-confirmed incomplete condition inputs')
    p.add_argument('--retry-native-terminal', action='store_true', help='retry structurally truncated native inputs')
    p.add_argument('--limit', type=int, default=50)
    p.add_argument('--workers', type=int, default=4, choices=range(1, 9))
    p.add_argument('--max-wall-seconds', type=int, default=3600)
    p.add_argument('--per-demo-seconds', type=int, default=120)
    p.add_argument('--min-free-gib', type=int, default=20)
    p.add_argument('--demo')
    p.add_argument('--condition-rises', action='store_true', help='opt in to pinned schema-2 condition rises; old runtime fails closed')
    p.add_argument('--player-events', action='store_true', help='also retain separate private audit/catalog packets')
    p.add_argument('--player-events-extractor', type=Path, help='independent immutable native binary; default uses gameplay extractor')
    p.add_argument('--max-audit-total-gib', type=int, default=64)
    a = p.parse_args()
    if min(a.limit, a.max_wall_seconds, a.per_demo_seconds, a.min_free_gib, a.max_audit_total_gib) <= 0:
        p.error('limits must be positive')
    root = a.root.resolve()
    binary = a.extractor.resolve(strict=True)
    revision = sha256(binary)
    if a.condition_rises:
        condition_rises.require_capability(binary)
    native_binary = a.player_events_extractor.resolve(strict=True) if a.player_events_extractor else binary
    native_revision = 'sha256:' + sha256(native_binary) if a.player_events else revision
    chat_binary = a.chat_extractor.resolve(strict=True) if a.chat_extractor else None
    if chat_binary and not a.chat_attestations:
        p.error('chat requires a separate protected attestation directory')
    attestations = a.chat_attestations.resolve(strict=True) if a.chat_attestations else None
    if attestations and (attestations == root or attestations.is_relative_to(root)):
        p.error('chat attestations must be outside the archive')
    chat_revision = sha256(chat_binary) if chat_binary else None
    sessions = root / 'derived/sessions'
    sessions.mkdir(parents=True, exist_ok=True)
    audit_store = root / 'derived/player-events-revisions'
    if a.player_events:
        audit_store.mkdir(mode=0o700, parents=True, exist_ok=True)
        if audit_store.is_symlink():
            raise ValueError('invalid private audit store')
    failures = 0
    started = time.monotonic()
    with (root / 'derived/.gameplay.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pending = []
        seen = set()
        for obj, source in worklist(root):
            if time.monotonic() - started >= a.max_wall_seconds:
                break
            if a.demo and obj['sha256'] != a.demo:
                continue
            if obj['sha256'] in seen:
                continue
            seen.add(obj['sha256'])
            session = sessions / obj['sha256']
            output = session / 'gameplay.json'
            try:
                try:
                    data = json.loads(output.read_text())
                except FileNotFoundError:
                    data = {}
                condition_done = (a.condition_rises and attestations and not a.retry_condition_terminal
                    and terminal_current(attestations / (obj['sha256'] + '.condition.json'), obj, revision, source, condition=True))
                if condition_done or condition_rises.is_current(data, obj, revision, a.condition_rises,
                        root / 'derived/gameplay-generations' / (obj['sha256'] + '.json')):
                    native_done = (not a.player_events or player_events.is_current(session, audit_store, obj['sha256'], native_revision, started + a.max_wall_seconds)
                        or (attestations and not a.retry_native_terminal and terminal_current(
                            attestations / (obj['sha256'] + '.native.json'), obj, native_revision, source)))
                    chat_done = not chat_binary or chat_current(session / 'chat.json', obj, chat_revision,
                        root / 'derived/chat-generations' / (obj['sha256'] + '.json'),
                        attestations / (obj['sha256'] + '.json'))
                    terminal_done = (chat_binary and not a.retry_chat_terminal and
                        terminal_current(attestations / (obj['sha256'] + '.json'), obj, chat_revision, source))
                    if native_done and (chat_done or terminal_done):
                        continue
            except (FileNotFoundError, ValueError, OSError, AttributeError, KeyError):
                pass
            retry = sessions / ('.' + obj['sha256'] + '.gameplay-retry')
            pending.append((retry.stat().st_mtime if retry.exists() else 0, obj, source, session, retry))
        pending.sort(key=lambda row: row[0])
        def run_one(row, timeout):
            _, obj, source, session, retry = row
            gameplay_status = 'not_completed'
            try:
                attempt_started = time.monotonic()
                status = process(binary, revision, obj, source, session, timeout,
                                 root / 'derived/gameplay-generations' / (obj['sha256'] + '.json'), include_conditions=a.condition_rises,
                                 receipt=attestations / (obj['sha256'] + '.condition.json') if attestations else None,
                                 retry_terminal=a.retry_condition_terminal)
                gameplay_status = status
                if a.player_events:
                    remaining = timeout - (time.monotonic() - attempt_started)
                    if remaining <= 0:
                        raise ValueError('per-demo time budget exhausted')
                    native_receipt = attestations / (obj['sha256'] + '.native.json') if attestations else None
                    if not (native_receipt and not a.retry_native_terminal and
                            terminal_current(native_receipt, obj, native_revision, source)):
                        diagnostic = native_receipt.with_suffix('.diagnostic-staging') if native_receipt else None
                        try:
                            if diagnostic:
                                with diagnostic.open('wb') as error_file:
                                    try:
                                        player_events.process(native_binary, native_revision, obj, source, session, remaining,
                                            root / 'derived/player-event-generations' / (obj['sha256'] + '.json'),
                                            audit_store, reserve_generation, stderr=error_file)
                                    except subprocess.CalledProcessError:
                                        error_file.flush()
                                        if not record_truncation(native_receipt, obj, native_revision, source, diagnostic):
                                            raise
                                        status += ',native:malformed'
                                    else:
                                        native_receipt.with_suffix('.terminal.json').unlink(missing_ok=True)
                            else:
                                player_events.process(native_binary, native_revision, obj, source, session, remaining,
                                    root / 'derived/player-event-generations' / (obj['sha256'] + '.json'),
                                    audit_store, reserve_generation)
                        finally:
                            if diagnostic:
                                diagnostic.unlink(missing_ok=True)
                    else:
                        status += ',native:malformed'
                if chat_binary:
                    remaining = timeout - (time.monotonic() - attempt_started)
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(str(chat_binary), timeout)
                    chat_status = process_chat(chat_binary, chat_revision, obj, source, session, remaining,
                        root / 'derived/chat-generations' / (obj['sha256'] + '.json'),
                        attestations / (obj['sha256'] + '.json'), a.retry_chat_terminal)
                    status += ',chat:' + chat_status
                retry.unlink(missing_ok=True)
            except (OSError, ValueError, KeyError, AttributeError, subprocess.SubprocessError) as exc:
                retry.touch()
                _sentry_report(exc)
                status = 'failed:' + type(exc).__name__
            return obj['sha256'], status, gameplay_status

        # The global lock excludes other producers; deduplication ensures each
        # concurrent worker owns a different sidecar and generation ledger.
        with ThreadPoolExecutor(max_workers=a.workers) as pool:
            selected = pending[:a.limit]
            for offset in range(0, len(selected), a.workers):
                remaining = a.max_wall_seconds - (time.monotonic() - started)
                if remaining <= 0:
                    break
                if shutil.disk_usage(sessions).free < a.min_free_gib * 1024**3:
                    raise OSError('free-space reserve reached')
                if a.player_events:
                    # Worst-case reservation for this batch bounds retained audits, including
                    # immutable history. No automatic deletion of provenance evidence.
                    retained = sum(p.stat().st_size for p in audit_store.rglob('*') if p.is_file() and not p.is_symlink())
                    batch_size = min(a.workers, len(selected) - offset)
                    reservation = batch_size * (player_events.MAX_AUDIT + player_events.MAX_PACKET + 4096)
                    if retained + reservation > a.max_audit_total_gib * 1024**3:
                        raise OSError('private audit storage cap reached')
                    if shutil.disk_usage(sessions).free < a.min_free_gib * 1024**3 + reservation:
                        raise OSError('private audit free-space reserve reached')
                futures = [pool.submit(run_one, row, min(a.per_demo_seconds, remaining))
                           for row in selected[offset:offset + a.workers]]
                for future in as_completed(futures):
                    demo, status, gameplay_status = future.result()
                    failures += status.startswith('failed:')
                    print(json.dumps({'demo_sha256': demo, 'status': status, 'gameplay_status': gameplay_status}), flush=True)
    if a.condition_rises:
        counts = {'condition_available_current': 0, 'condition_terminal_structural_truncation': 0,
                  'condition_pending_or_failed': 0}
        counted = set()
        for obj, source in worklist(root):
            if obj['sha256'] in counted or (a.demo and obj['sha256'] != a.demo):
                continue
            counted.add(obj['sha256'])
            try:
                data = json.loads((sessions / obj['sha256'] / 'gameplay.json').read_text())
                available = condition_rises.is_current(data, obj, revision, True,
                    root / 'derived/gameplay-generations' / (obj['sha256'] + '.json'))
            except (OSError, ValueError, KeyError, AttributeError):
                available = False
            if available:
                counts['condition_available_current'] += 1
            elif attestations and terminal_current(attestations / (obj['sha256'] + '.condition.json'),
                    obj, revision, source, condition=True):
                counts['condition_terminal_structural_truncation'] += 1
            else:
                counts['condition_pending_or_failed'] += 1
        print(json.dumps(counts), file=sys.stderr, flush=True)
    if attestations:
        terminal_count = sum(1 for obj, source in worklist(root)
                             if chat_binary and terminal_current(attestations / (obj['sha256'] + '.json'),
                                                 obj, chat_revision, source))
        native_terminal_count = (sum(1 for obj, source in worklist(root)
                                     if terminal_current(attestations / (obj['sha256'] + '.native.json'),
                                                         obj, native_revision, source)) if a.player_events else 0)
        print(json.dumps({'chat_terminal_structural_truncation': terminal_count,
                          'native_terminal_structural_truncation': native_terminal_count}), file=sys.stderr, flush=True)
    return int(failures > 0)


def _sentry_report(exc):
    # Hands a caught failure to tf2_sentry when _sentry_run started it; does nothing otherwise.
    try:
        sys.modules['tf2_sentry'].report(exc)
    except Exception:
        pass


def _sentry_run(tool, main, *args):
    # Sentry and OTLP traces when tools/telemetry/tf2_sentry.py is importable and SENTRY_DSN or
    # TF2_SENTRY_OTLP_TRACES_URL is set.
    try:
        import tf2_sentry
    except Exception:  # absent, or unimportable on this host's Python
        try:
            import os, sys
            # Both popped (no short-circuit): children never get the key or the collector route.
            asked = [os.environ.pop(name, None) for name in ('SENTRY_DSN', 'TF2_SENTRY_OTLP_TRACES_URL')]
            if any(asked):  # asked for, so say once that it is off
                print('tf2_sentry: helper not importable; telemetry off', file=sys.stderr, flush=True)
        except Exception:
            pass
        return main(*args)
    return tf2_sentry.run(tool, main, *args)


if __name__ == '__main__':
    _sentry_run('gameplay-dispatch', lambda: sys.exit(main()))

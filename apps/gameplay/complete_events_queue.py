"""Private, bounded inventory for streamed complete-event extraction.

Inventory item lifecycle (states x events; every cell has a next state or a reason).
"absent" is a source not yet in the inventory. "ok-final"/"ok-partial" are an accepted
receipt for a complete / explicitly truncated extraction. N = --max-attempts.

event                         | absent  | pending                 | complete / partial        | failed
------------------------------+---------+-------------------------+---------------------------+--------------------------
discover: new source          | pending | impossible (present)    | impossible (present)      | impossible (present)
discover: known source        | ignored | ignored (idempotent)    | ignored (idempotent)      | ignored (idempotent)
source gone from the index    | ignored | stays pending, not      | stays, not selectable     | stays, not selectable
                              | (n/a)   | selectable              |                           |
select, no --rebuild-revision | n/a     | extract                 | ignored (done)            | ignored (terminal) unless
                              |         |                         |                           | the binary revision differs
                              |         |                         |                           | from failed_extractor_sha256
select, --rebuild-revision    | n/a     | extract                 | extract if the revision   | as above
                              |         |                         | differs, else ignored     |
select: failed, new revision  | n/a     | n/a                     | n/a                       | pending, attempts=N-1, then
                              |         |                         |                           | extract (one real try per revision)
extract ok-final              | n/a     | complete                | complete (re-extraction)  | (via pending) complete
extract ok-partial            | n/a     | partial                 | partial (re-extraction)   | (via pending) partial
extract fails, attempts < N   | n/a     | pending, last_error set,| unchanged state (the older| (via pending) pending
                              |         | Job failure counted     | artifact stays valid),    |
                              |         |                         | Job failure counted       |
extract fails, attempts >= N  | n/a     | failed, no Job failure  | unchanged state, as above | (via pending) failed
                              |         |                         | (never downgraded)        |
bad output / short stream     | n/a     | same as "extract fails" | same as "extract fails"   | same as "extract fails"
signal kill (RuntimeError)    | n/a     | stays pending, counted, | unchanged state, Job      | (via pending) pending,
                              |         | never failed; Job       | failure counted           | Job failure counted
                              |         | failure counted         |                           |
OSError (disk, permissions)   | n/a     | run aborts, attempts    | run aborts                | run aborts; if raised before
                              |         | already counted         |                           | the attempts save the reset is
                              |         |                         |                           | not persisted (still failed),
                              |         |                         |                           | after it: pending, attempts=N
receipt survives a crash      | n/a     | adopt after re-validating the sealed summary; a mismatch aborts the run
                              |         | (finality mismatch)     |                           |

A pending item already past N attempts (older runs counted them with no limit) gets its
next try like any other and becomes failed only if that try fails; a failed item retried on
a new binary revision gets the same single try (attempts reset to N-1), so a re-pin never
re-alerts for N nights. A signal kill (OOM, node pressure) is an environmental failure, not
a verdict on the source: it is counted and fails the Job, but never makes an item failed, so
fixing the environment retries it. Failures below N still fail the Job, so a new bad source
alerts for N nights; a failed item raises no alert and is reported once, in the log line that
fails it. Each run ends with one counts-only line: {"status": "summary", "pending",
"partial", "complete", "failed"}.
"""
import argparse
import fcntl
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile

import archive_complete_events
import dispatch


ERROR_CAP = 200
_SANITIZERS = (
    # Any token containing a slash is a path (absolute, or relative like raw/<digest>.dem).
    (re.compile(r'[^\s\'":|,;()\[\]{}<>]*/[^\s\'":|,;()\[\]{}<>]*'), '<path>'),
    (re.compile(r'[A-Fa-f0-9]{64}'), '<sha256>'),
    (re.compile(r'\b\d{17,20}\b'), '<id>'),
    (re.compile(r'[^\x20-\x7e]'), '?'),
)


def sanitize_error(text):
    """Short log-safe form of an extraction error: no digests, paths or long ids, capped."""
    text = ' '.join(str(text).split())
    for pattern, replacement in _SANITIZERS:
        text = pattern.sub(replacement, text)
    return text if len(text) <= ERROR_CAP else text[:ERROR_CAP - 3] + '...'


def settle_failure(item, max_attempts, revision, error, terminal_ok=True):
    """Apply one failed extraction to an inventory item; return True if it still fails the Job.

    terminal_ok=False (a signal kill) counts the failure but never makes the item failed.
    """
    item['last_error'] = 'extraction_failed'
    item['last_error_detail'] = error
    if terminal_ok and item['state'] == 'pending' and item.get('attempts', 0) >= max_attempts:
        item.update(state='failed', failed_extractor_sha256=revision)
        return False
    return True


def save_inventory(path, items):
    fd, name = tempfile.mkstemp(prefix='.inventory-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as target:
            json.dump({'format': 'tf2-complete-events-queue-v1', 'items': items}, target, sort_keys=True)
            target.write('\n')
            target.flush()
            os.fsync(target.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(name).unlink(missing_ok=True)


def discover(root, store):
    """Commit initial historical baseline and subsequent additions together."""
    path = store / 'inventory.json'
    try:
        inventory = json.loads(path.read_text())
        if inventory.get('format') != 'tf2-complete-events-queue-v1' or not isinstance(inventory.get('items'), dict):
            raise ValueError('invalid inventory')
        items = inventory['items']
        if any(not re.fullmatch(r'[a-f0-9]{64}', key) or not isinstance(value, dict)
               or value.get('class') not in ('historical', 'new')
               or value.get('state') not in ('pending', 'complete', 'partial', 'failed')
               or type(value.get('attempts', 0)) is not int or value.get('attempts', 0) < 0
               or not (value.get('failed_extractor_sha256') is None
                       or (isinstance(value['failed_extractor_sha256'], str)
                           and re.fullmatch(r'[a-f0-9]{64}', value['failed_extractor_sha256'])))
               for key, value in items.items()):
            raise ValueError('invalid inventory entry')
        initial = False
    except FileNotFoundError:
        items = {}
        initial = True
    sources = {}
    for obj, source in dispatch.worklist(root):
        digest = obj['sha256']
        if digest in sources and sources[digest] != source:
            raise ValueError('duplicate source identity')
        sources[digest] = source
        if digest not in items:
            items[digest] = {'class': 'historical' if initial else 'new', 'state': 'pending'}
    save_inventory(path, items)
    return items, sources


def main():
    p = argparse.ArgumentParser()
    p.add_argument('root', type=Path)
    p.add_argument('--store', type=Path, required=True)
    p.add_argument('--binary', type=Path, required=True)
    p.add_argument('--limit', type=int, default=1)
    p.add_argument('--min-free-gib', type=int, default=20)
    p.add_argument('--max-store-gib', type=int, default=64)
    p.add_argument('--include-historical', action='store_true')
    p.add_argument('--rebuild-revision', action='store_true', help='explicitly rebuild completed sources with the selected binary')
    p.add_argument('--allow-truncated', action='store_true')
    p.add_argument('--max-attempts', type=int, default=5,
                   help='failed extractions after which a pending source becomes terminal (failed)')
    a = p.parse_args()
    if min(a.limit, a.min_free_gib, a.max_store_gib, a.max_attempts) < 1:
        p.error('limits must be positive')
    root = a.root.resolve(strict=True)
    binary = a.binary.resolve(strict=True)
    store = a.store
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    if store.is_symlink() or store.stat().st_uid != os.geteuid() or store.stat().st_mode & 0o077:
        raise ValueError('private store must be owned and inaccessible to group/other')
    revision = archive_complete_events.digest_file(binary)
    with (store / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        processed = 0
        failures = 0
        attempted_ids = set()
        while processed < a.limit:
            # Re-read the atomic source index between items so newly arrived
            # work can advance while a finite historical drain is running.
            items, sources = discover(root, store)
            ordered = sorted(items.items(), key=lambda pair: (pair[1].get('attempts', 0) != 0,
                             pair[1].get('attempts', 0), pair[1]['class'] != 'new', pair[0]))
            selected = None
            for digest, item in ordered:
                # A failed source is terminal for the binary that failed it; a new binary
                # revision (a parser fix) earns it a fresh set of attempts.
                eligible = (item['state'] == 'pending' or (a.rebuild_revision
                            and item['state'] in ('complete', 'partial')
                            and item.get('extractor_sha256') != revision)
                            or (item['state'] == 'failed'
                                and item.get('failed_extractor_sha256') not in (None, revision)))
                if (eligible and digest not in attempted_ids and digest in sources
                        and (item['class'] != 'historical' or a.include_historical)):
                    selected = digest, item, sources[digest]
                    break
            if selected is None:
                break
            digest, item, source = selected
            attempted_ids.add(digest)
            if item['state'] == 'failed':
                # One real try on the new revision: a failed retry returns to failed
                # without failing the Job (re-pins must not re-alert for N nights).
                item.update(state='pending', attempts=a.max_attempts - 1)
                item.pop('failed_extractor_sha256', None)
            directory = store / 'objects' / digest / revision
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            output = directory / 'events.jsonl.gz'
            receipt = directory / 'events.jsonl.gz.receipt.json'
            attempted = False
            if output.is_symlink() or receipt.is_symlink():
                raise ValueError('unsafe artifact path')
            if output.exists() and not receipt.exists():
                # The locked, content-addressed output has no commit marker; it
                # is our reproducible crash remnant, not an accepted artifact.
                if output.is_symlink() or output.stat().st_uid != os.geteuid():
                    raise ValueError('unsafe incomplete artifact')
                output.unlink()
            for stale in directory.iterdir():
                if stale.name.startswith(('.native-events-', '.native-events-receipt-')):
                    info = stale.lstat()
                    linked = any(p.exists() and not p.is_symlink() and p.stat().st_ino == info.st_ino
                                 for p in (output, receipt))
                    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                            or info.st_nlink != (2 if linked else 1)):
                        raise ValueError('unsafe staging remnant')
                    stale.unlink()
            if not receipt.exists():
                # The pinned Rust producer limits the stream to 2 GiB;
                # reserve its worst-case gzip size before another writer.
                reservation = 2 * 1024**3 + 2 * 1024**2
                retained = sum(p.stat().st_size for p in (store / 'objects').rglob('*')
                               if p.is_file() and not p.is_symlink())
                if retained + reservation > a.max_store_gib * 1024**3:
                    raise OSError('private archive storage cap reached')
                if shutil.disk_usage(store).free < a.min_free_gib * 1024**3 + reservation:
                    raise OSError('private archive free-space reserve reached')
                item['attempts'] = item.get('attempts', 0) + 1
                save_inventory(store / 'inventory.json', items)
                processed += 1
                attempted = True
                try:
                    archive_complete_events.archive(binary, source, output, a.allow_truncated,
                                                    expected_demo_sha=digest, expected_binary_sha=revision)
                except (ValueError, RuntimeError, KeyError, EOFError) as exc:
                    # ValueError: the extractor or validator refused the demo; the others are
                    # a signal kill, a malformed header or a short stream. All are per-source;
                    # a signal kill is environmental, so it is counted but never terminal.
                    error = sanitize_error('malformed extractor output' if isinstance(exc, KeyError) else exc)
                    counted = settle_failure(item, a.max_attempts, revision, error,
                                             terminal_ok=not isinstance(exc, RuntimeError))
                    save_inventory(store / 'inventory.json', items)
                    failures += counted
                    print(json.dumps({'demo_sha256': digest, 'status': 'extraction_failed' if counted else 'failed',
                                      'attempts': item['attempts'], 'error': error}), flush=True)
                    continue
            info = json.loads(receipt.read_text())
            if (info.get('format') != 'tf2-private-native-events-receipt-v1'
                    or info.get('demo_sha256') != digest or info.get('extractor_sha256') != revision
                    or info.get('gzip_bytes') != output.stat().st_size
                    or info.get('gzip_sha256') != archive_complete_events.digest_file(output)):
                raise ValueError('private artifact receipt mismatch')
            if type(info.get('complete')) is not bool:
                raise ValueError('invalid finality receipt')
            if not attempted:
                # A receipt can survive a crash before inventory is committed.
                # Recheck the sealed summary before adopting its finality.
                actual_count = archive_complete_events.validate_complete_events.validate(output)
                with gzip.open(output, 'rt', encoding='utf-8') as stream:
                    header = json.loads(next(stream))
                    summary = None
                    for line in stream:
                        summary = json.loads(line)
                if (header.get('source', {}).get('sha256') != digest
                        or header.get('source', {}).get('parser_revision') != revision
                        or not isinstance(summary, dict) or summary.get('record') != 'summary'
                        or info.get('events') != actual_count
                        or info['complete'] != summary.get('complete')
                        or info.get('last_certain_tick') != summary.get('last_certain_tick')
                        or (not a.allow_truncated and not info['complete'])):
                    raise ValueError('private artifact finality mismatch')
            item.update(state='complete' if info['complete'] else 'partial',
                        last_certain_tick=info.get('last_certain_tick'),
                        extractor_sha256=revision, gzip_sha256=info['gzip_sha256'])
            for stale in ('last_error', 'last_error_detail', 'failed_extractor_sha256'):
                item.pop(stale, None)
            save_inventory(store / 'inventory.json', items)
            if not attempted:
                processed += 1
            print(json.dumps({'demo_sha256': digest, 'status': item['state']}), flush=True)
        counts = {state: 0 for state in ('pending', 'partial', 'complete', 'failed')}
        for item in items.values():
            counts[item['state']] += 1
        print(json.dumps(dict(status='summary', **counts)), flush=True)
    return int(failures > 0)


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
    _sentry_run('gameplay-complete-events', lambda: sys.exit(main()))

"""Bounded private DATA pass. No downloader, scheduler, database or public writes."""
import argparse
from collections import Counter, defaultdict
import contextlib
import fcntl
import gc
import importlib.metadata
import json
import os
from pathlib import Path
import resource
import signal
import struct
import sys
import time

from .__main__ import METHOD, SHA_RE, SOURCE_CAP, REJECTED_PARSER, build, integer, map_identity
from .assets import bounded_read, sha256
from .io import atomic_bytes, atomic_json, locked
from .library import Unavailable, choose, prepared_world, receipt_digest, receipts, verify_compressed

BATCH_REVISION = 'map-context-batch-v1'
SAFE_INTEGER = 9007199254740991
DATA_ERRORS = (OSError, ValueError, KeyError, TypeError, IndexError, struct.error,
               EOFError, MemoryError, RecursionError, AssertionError)


class Deadline(BaseException):
    """Hard wall limit unwinds scratch/locks without being swallowed per demo."""


def encoded(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False) + '\n').encode()


def implementation_sha():
    digest = bytearray()
    for name in ('geometry.py', 'assets.py', '__main__.py', 'io.py', 'library.py', 'batch.py'):
        digest.extend(name.encode() + b'\0' + Path(__file__).with_name(name).read_bytes() + b'\0')
    digest.extend(importlib.metadata.version('srctools').encode())
    return sha256(digest)


def snapshot(directory, allowed, speech_sessions):
    gameplay_bytes = bounded_read(directory / 'gameplay.json', SOURCE_CAP)
    if not (speech_sessions / directory.name / 'manifest.json').is_file():
        raise Unavailable('manifest_missing')
    manifest_bytes = bounded_read(speech_sessions / directory.name / 'manifest.json', SOURCE_CAP)
    gameplay, manifest = json.loads(gameplay_bytes), json.loads(manifest_bytes)
    source = gameplay['source']
    if source.get('parser_revision') == REJECTED_PARSER or source.get('parser_revision') not in allowed:
        raise Unavailable('producer_not_allowlisted')
    if source.get('sha256') != directory.name or manifest['source'].get('sha256') != directory.name:
        raise ValueError('demo directory/source identity mismatch')
    if not integer(source.get('generation')) or not 0 < source['generation'] <= SAFE_INTEGER:
        raise Unavailable('production_generation_invalid')
    name, expected, reason = map_identity(gameplay, manifest)
    if reason:
        raise Unavailable(reason)
    return manifest_bytes, gameplay_bytes, name, expected


def input_fingerprint(manifest_bytes, gameplay_bytes, receipt, implementation):
    return sha256(encoded({'manifest_sha256': sha256(manifest_bytes),
        'gameplay_sha256': sha256(gameplay_bytes), 'receipt_sha256': receipt_digest(receipt),
        'implementation_sha256': implementation, 'method_revision': METHOD,
        'batch_revision': BATCH_REVISION}))


def publish(directory, state_root, result, fingerprint, implementation, manifest_bytes, gameplay_bytes, output_root=None, speech_sessions=None):
    """Reserve independent generation before immutable write/current replacement."""
    speech_sessions = Path(speech_sessions) if speech_sessions is not None else directory.parent
    state = state_root / directory.name; state.mkdir(parents=True, exist_ok=True)
    output_directory = Path(output_root) / directory.name if output_root is not None else directory
    output_directory.mkdir(parents=True, exist_ok=True)
    output = output_directory / 'map_context.json'
    with locked(output.with_suffix('.json.lock')):
        # Producer may atomically replace either input while geometry runs.
        if (bounded_read(directory / 'gameplay.json', SOURCE_CAP) != gameplay_bytes
                or bounded_read(speech_sessions / directory.name / 'manifest.json', SOURCE_CAP) != manifest_bytes):
            raise Unavailable('source_changed_during_estimate')
        ledger_path = state / 'generation.json'
        ledger = json.loads(bounded_read(ledger_path, 64 * 1024)) if ledger_path.exists() else None
        if ledger and (not integer(ledger.get('generation')) or not 0 < ledger['generation'] <= SAFE_INTEGER):
            raise ValueError('corrupt context generation ledger')
        generation = ledger['generation'] if ledger and ledger['input_sha256'] == fingerprint else (ledger['generation'] + 1 if ledger else 1)
        if generation > SAFE_INTEGER:
            raise ValueError('context generation exhausted')
        result.update(generation=generation, generation_basis='independent_map_context_ledger',
                      implementation_sha256=implementation, input_sha256=fingerprint)
        data = encoded(result); digest = sha256(data)
        if ledger and ledger['input_sha256'] == fingerprint and ledger['output_sha256'] != digest:
            raise ValueError('same context inputs produced different output')
        revision = state / 'revisions' / (str(generation) + '-' + digest + '.json')
        revision.parent.mkdir(exist_ok=True)
        if ledger is None or ledger['input_sha256'] != fingerprint:
            atomic_json(ledger_path, {'generation': generation, 'input_sha256': fingerprint,
                                     'output_sha256': digest, 'revision': revision.name})
        if revision.exists():
            if bounded_read(revision, SOURCE_CAP * 2) != data:
                raise ValueError('immutable context revision is corrupt')
        else:
            atomic_bytes(revision, data)
        changed = not output.exists() or bounded_read(output, SOURCE_CAP * 2) != data
        if changed:
            atomic_bytes(output, data)
        return {'demo_sha256': directory.name, 'generation': generation,
                'input_sha256': fingerprint, 'output_sha256': digest,
                'gameplay_sha256': result['source']['gameplay_sha256'],
                'manifest_sha256': result['source']['manifest_sha256'],
                'gameplay_generation': result['source']['gameplay_generation'],
                'revision': str(revision.relative_to(state_root)), 'changed': changed,
                'summary': result['summary']}


def cached(directory, state_root, fingerprint, output_root=None):
    """Verify both ledger-bound immutable bytes and current output, never mtime."""
    ledger = state_root / directory.name / 'generation.json'
    output = (Path(output_root) / directory.name if output_root is not None else directory) / 'map_context.json'
    if not ledger.exists() or not output.exists():
        return None
    value = json.loads(bounded_read(ledger, 64 * 1024))
    if value.get('input_sha256') != fingerprint:
        return None
    if not isinstance(value.get('revision'), str) or Path(value['revision']).name != value['revision']:
        raise ValueError('invalid context revision path')
    revision = ledger.parent / 'revisions' / value['revision']
    if not revision.exists():
        return None
    data = bounded_read(output, SOURCE_CAP * 2)
    if sha256(data) != value['output_sha256'] or bounded_read(revision, SOURCE_CAP * 2) != data:
        return None
    result = json.loads(data)
    return {'demo_sha256': directory.name, 'generation': value['generation'],
            'input_sha256': fingerprint, 'output_sha256': value['output_sha256'],
            'gameplay_sha256': result['source']['gameplay_sha256'],
            'manifest_sha256': result['source']['manifest_sha256'],
            'gameplay_generation': result['source']['gameplay_generation'],
            'revision': str(revision.relative_to(state_root)), 'changed': False,
            'summary': result['summary']}


def batch(sessions, library_receipts, compressed_root, state_root, allowed, *, limit=0, max_seconds=3300, only=(), output_root=None, speech_sessions=None):
    sessions, state_root = Path(sessions).resolve(), Path(state_root).resolve()
    speech_sessions = Path(speech_sessions).resolve() if speech_sessions is not None else sessions
    if len(allowed) != 1 or any(not SHA_RE.fullmatch(value) for value in allowed):
        raise ValueError('exactly one current approved producer SHA256 required')
    if state_root == sessions or state_root.is_relative_to(sessions):
        raise ValueError('state root must be separate from producer session directories')
    state_root.mkdir(parents=True, exist_ok=True)
    started, cpu_started = time.monotonic(), time.process_time()
    report = {'schema_version': 1, 'batch_revision': BATCH_REVISION, 'implementation_sha256': implementation_sha(),
              'output_mode': 'staged' if output_root is not None else 'session_sibling',
              'status': 'running', 'counts': {}, 'reasons': {}, 'summary': {}, 'outputs': []}
    counts, reasons, summary = Counter(), Counter(), Counter()
    groups = defaultdict(list)
    # One lock serializes overlapping recurring/manual invocations and ownership
    # of the single scratch BSP. No extra scheduler is introduced.
    with locked(state_root / 'batch.lock'):
        scratch = state_root / 'scratch'; scratch.mkdir(exist_ok=True)
        (scratch / 'world.bsp').unlink(missing_ok=True)
        library = receipts(library_receipts)
        for directory in sorted(sessions.iterdir()):
            if not directory.is_dir() or not SHA_RE.fullmatch(directory.name) or (only and directory.name not in only):
                continue
            counts['scanned'] += 1
            try:
                m, g, name, expected = snapshot(directory, allowed, speech_sessions)
                receipt = choose(library, name, expected)
                groups[receipt['filename']].append(directory)
                counts['eligible'] += 1
            except DATA_ERRORS as exc:
                counts['skipped'] += 1
                reasons[str(exc) if isinstance(exc, Unavailable) else type(exc).__name__] += 1
        processed = 0
        for filename, directories in sorted(groups.items()):
            if (limit and processed >= limit) or time.monotonic() - started >= max_seconds:
                report['status'] = 'bounded_partial'; break
            receipt = library[filename]
            world_context = None
            prepared, asset_error = None, None
            try:
                try:
                    verify_compressed(receipt, compressed_root)
                except DATA_ERRORS as exc:
                    asset_error = exc
                # Lazy world loading: unchanged demos need only checksums.
                for directory in directories:
                    if (limit and processed >= limit) or time.monotonic() - started >= max_seconds:
                        report['status'] = 'bounded_partial'; break
                    try:
                        m, g, name, expected = snapshot(directory, allowed, speech_sessions)
                        if choose(library, name, expected)['filename'] != filename:
                            raise Unavailable('source_map_changed')
                        fingerprint = input_fingerprint(m, g, receipt, report['implementation_sha256'])
                        if asset_error is not None:
                            raise asset_error
                        entry = cached(directory, state_root, fingerprint, output_root)
                        if entry is None:
                            if asset_error is not None:
                                raise asset_error
                            if world_context is None:
                                world_context = contextlib.ExitStack()
                                try:
                                    prepared = world_context.enter_context(prepared_world(receipt, compressed_root, scratch))
                                except Exception as exc:
                                    asset_error = exc
                                    raise
                                counts['assets_loaded'] += 1
                            result = build(m, g, None, scratch, prepared=prepared)
                            entry = publish(directory, state_root, result, fingerprint, report['implementation_sha256'], m, g, output_root, speech_sessions)
                            processed += 1
                            del result
                        # Recheck source for cache hits too, before reporting current.
                        if (sha256(bounded_read(directory / 'gameplay.json', SOURCE_CAP)) != entry['gameplay_sha256']
                                or sha256(bounded_read(speech_sessions / directory.name / 'manifest.json', SOURCE_CAP)) != entry['manifest_sha256']):
                            raise Unavailable('source_changed_during_estimate')
                        counts['written' if entry['changed'] else 'unchanged'] += 1
                        report['outputs'].append(entry)
                        for key in ('total_events', 'eligible_positions', 'INT', 'EXT', 'unknown', 'landmarks'):
                            summary[key] += entry['summary'][key]
                    except DATA_ERRORS as exc:
                        counts['skipped' if isinstance(exc, Unavailable) else 'failed'] += 1
                        reasons[str(exc) if isinstance(exc, Unavailable) else type(exc).__name__] += 1
                    report.update(counts=dict(counts), reasons=dict(reasons), summary=dict(summary))
                    atomic_json(state_root / 'progress.json', report)
            finally:
                if world_context is not None:
                    world_context.close()
                    prepared = None
                asset_error = None
                gc.collect()
        if report['status'] == 'running':
            report['status'] = 'complete' if not counts['failed'] else 'complete_with_errors'
        report.update(counts=dict(counts), reasons=dict(reasons), summary=dict(summary),
                      elapsed_seconds=time.monotonic() - started, cpu_seconds=time.process_time() - cpu_started,
                      peak_rss_kib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                      cpu_affinity=sorted(os.sched_getaffinity(0)), max_temporary_bsp_bytes=256 * 1024 * 1024)
        data = encoded(report); digest = sha256(data)
        reports = state_root / 'runs'; reports.mkdir(exist_ok=True)
        immutable = reports / (digest + '.json')
        if not immutable.exists(): atomic_bytes(immutable, data)
        atomic_bytes(state_root / 'latest.json', data)
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('sessions', 'speech-sessions', 'library-receipts', 'compressed-root', 'state-root'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--accepted-parser-revision', action='append', required=True)
    parser.add_argument('--only-demo', action='append', default=[])
    parser.add_argument('--limit', type=int, default=0)
    parser.add_argument('--max-seconds', type=int, default=3300)
    parser.add_argument('--cpu-threads', type=int, choices=(1, 2), default=1)
    parser.add_argument('--memory-mib', type=int, default=1536)
    parser.add_argument('--output-root', help='Stage current artifacts here while reading original sessions; no producer-directory writes')
    args = parser.parse_args()
    os.umask(0o077)
    if args.limit < 0 or args.max_seconds < 1 or not 512 <= args.memory_mib <= 2048:
        parser.error('invalid bounded resource settings')
    affinity = sorted(os.sched_getaffinity(0))[:args.cpu_threads]
    os.sched_setaffinity(0, affinity)
    resource.setrlimit(resource.RLIMIT_AS, (args.memory_mib * 1024 ** 2,) * 2)
    for variable in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS'):
        os.environ[variable] = '1'
    def deadline(signum, frame):
        raise Deadline()
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(args.max_seconds + 10)
    try:
        report = batch(args.sessions, args.library_receipts, args.compressed_root, args.state_root,
                       set(args.accepted_parser_revision), limit=args.limit, max_seconds=args.max_seconds,
                       only=set(args.only_demo), output_root=args.output_root, speech_sessions=args.speech_sessions)
    except Deadline:
        parser.exit(124, 'geometry batch wall deadline; rerun resumes verified revisions\n')
    except DATA_ERRORS as exc:
        parser.exit(1, 'geometry batch failed: ' + type(exc).__name__ + '\n')
    finally:
        signal.alarm(0)
    print(json.dumps({key: report[key] for key in ('status', 'counts', 'reasons', 'summary')}, sort_keys=True))
    if report['counts'].get('failed'): parser.exit(2)


if __name__ == '__main__':
    main()

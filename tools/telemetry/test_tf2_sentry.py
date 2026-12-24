"""Tests for tf2_sentry: allowlist rebuilds, the no-op paths and the real wire bytes.

The stdlib tests always run. The wire tests need sentry-sdk and OpenTelemetry
(tools/telemetry/requirements.txt). They skip without them, and fail instead when
TF2_SENTRY_TEST_REQUIRED=1, which CI sets on the step that installs the lock.
All identifiers are synthetic markers, never real players.
"""

from __future__ import annotations

import gzip
import io
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import tf2_sentry  # noqa: E402

STEAM2 = 'STEAM_0:1:12345'
STEAM64 = '76561190000012345'
STEAM3 = '[U:1:12345]'
MARKERS = (STEAM2, STEAM64, STEAM3)
KEY = 'a' * 32
REQUIRED = os.environ.get('TF2_SENTRY_TEST_REQUIRED') == '1'

ENTRY_POINTS = {
    # path: tool slug. Every one imports tf2_sentry behind a guard in its __main__ block.
    'apps/archive/archive.py': 'archive-poll',
    'apps/pipeline/dispatch.py': 'pipeline-dispatch',
    'apps/pipeline/continue.py': 'pipeline-continue',
    'apps/gameplay/dispatch.py': 'gameplay-dispatch',
    'apps/gameplay/complete_events_queue.py': 'gameplay-complete-events',
    'apps/gameplay/chat_pilot.py': 'gameplay-chat-pilot',
    'apps/profiles/refresh.py': 'profiles-refresh',
    'workers/map_archive/fetch.py': 'map-archive-fetch',
    'workers/map_archive/verify.py': 'map-archive-verify',
    'workers/map_archive/publish_supplement.py': 'map-archive-publish',
}

# Files whose own bytes are part of a product identity: editing them makes every stored
# product stale (a full re-transcription, a geometry rebuild) or breaks a reviewed revision.
# They stay unwired; their callers report for them.
IDENTITY_FILES = {
    'workers/asr/run.py': 'digest(args.worker) in apps/pipeline/dispatch.py revisions() and worker_sha256',
    'workers/align/align.py': 'the reviewed tf2_voice_nightly_alignment_revision',
    'workers/map_context/__main__.py': 'implementation_sha() in workers/map_context/batch.py',
    'workers/map_context/batch.py': 'implementation_sha() in workers/map_context/batch.py',
}

# Dockerfiles that copy a wired entry point. Each installs the telemetry site and helper.
WIRED_IMAGES = (
    'apps/gameplay/Dockerfile',
    'apps/gameplay/Dockerfile.additive',
    'apps/gameplay/Dockerfile.complete-events',
    'apps/pipeline/Dockerfile.cpu',
)
# The nightly pod's env sets PYTHONPATH=/runtime/site (the deployment tf2_voice_nightly
# cluster.yaml.j2), which replaces the image's ENV, so these also install a .pth file.
PTH_IMAGES = ('apps/pipeline/Dockerfile.cpu',)
# Recipes frozen to an older source by a hash pin or a pinned base digest. They cannot
# build from this source unchanged, so the next recipe that replaces each one adds telemetry.
FROZEN_IMAGES = {}


def sdk_available() -> bool:
    probe = subprocess.run([sys.executable, '-c', textwrap.dedent(f'''
        import sys; sys.path.insert(0, {str(HERE)!r})
        import tf2_sentry
        tf2_sentry._import_sdk()
        import opentelemetry.sdk.trace, opentelemetry.exporter.otlp.proto.http.trace_exporter
        import opentelemetry.proto.collector.trace.v1.trace_service_pb2
    ''')], capture_output=True)
    return probe.returncode == 0


def skip_without_sdk(test):
    if sdk_available():
        return test
    if REQUIRED:
        def fail(self):
            self.fail('TF2_SENTRY_TEST_REQUIRED=1 but sentry-sdk/OpenTelemetry are not importable')
        return fail
    return unittest.skip('sentry-sdk and OpenTelemetry are not installed')(test)


class Validation(unittest.TestCase):
    def test_dsn_is_the_personal_archive_project_only(self):
        good = [f'https://{KEY}@o4500000000000001.ingest.us.sentry.io/4500000000000002',
                f'http://{KEY}@127.0.0.1:8789/4500000000000002']
        bad = ['', f'https://{KEY}@o1.ingest.us.sentry.io/4500000000000002',
               f'https://{KEY}@o4500000000000001.ingest.us.sentry.io/1',
               f'https://{KEY}@o4500000000000001.ingest.us.sentry.io/prefix/4500000000000002',
               f'https://{KEY}@o4500000000000001.ingest.sentry.io/4500000000000002',
               f'https://{KEY}@o4500000000000001.ingest.us.sentry.io:8443/4500000000000002',
               f'https://{KEY}:secret@o4500000000000001.ingest.us.sentry.io/4500000000000002',
               f'https://{KEY}@o4500000000000001.ingest.us.sentry.io/4500000000000002?x=1',
               f'https://{KEY}@o4500000000000001.ingest.us.sentry.io/4500000000000002#x',
               f'https://{"A" * 32}@o4500000000000001.ingest.us.sentry.io/4500000000000002',
               f'https://{KEY[:31]}@o4500000000000001.ingest.us.sentry.io/4500000000000002',
               f'http://{KEY}@o4500000000000001.ingest.us.sentry.io/4500000000000002',
               f'http://{KEY}@localhost:8789/4500000000000002', f'http://{KEY}@127.0.0.1/4500000000000002',
               f'http://{KEY}@192.0.2.25:8789/4500000000000002', f'https://{KEY}@127.0.0.1:8789/4500000000000002',
               f'http://{KEY}@127.0.0.1:8789/4500000000000002 ', f'http://{KEY}@127.0.0.1:99999/4500000000000002']
        for dsn in good:
            self.assertTrue(tf2_sentry.valid_dsn(dsn), dsn)
        for dsn in bad:
            self.assertFalse(tf2_sentry.valid_dsn(dsn), dsn)

    def test_collector_is_the_pinned_tf2_collector(self):
        # the collector config: Service tf2-sentry-collector, ClusterIP 10.96.0.43, port 4320, OTLP/HTTP.
        # 127.0.0.1 is the voice-audit worker's relay shim.
        good = ['http://10.96.0.43:4320/v1/traces', 'http://127.0.0.1:4320/v1/traces']
        bad = ['', 'http://10.96.0.43:4320/v1/logs', 'http://10.96.0.43:4320/v1/traces?x=1',
               'http://10.96.0.43:4320/v1/traces#x', 'http://10.96.0.43:4320/v1/traces/',
               'http://u:p@10.96.0.43:4320/v1/traces', 'http://10.96.0.43:4320/v1/traces ',
               'https://10.96.0.43:4320/v1/traces', 'https://127.0.0.1:4320/v1/traces',
               'https://o4500000000000001.ingest.us.sentry.io/v1/traces',
               'https://o4500000000000001.ingest.us.sentry.io/api/4500000000000002/integration/otlp/v1/traces',
               'http://8.8.8.8:4320/v1/traces', 'http://example.com:4320/v1/traces', 'ftp://10.96.0.43:4320/v1/traces',
               # the wrong ports for the right hosts
               'http://10.96.0.43:4318/v1/traces', 'http://10.96.0.43:4317/v1/traces', 'http://127.0.0.1:4318/v1/traces',
               'http://10.96.0.43:4321/v1/traces', 'http://10.96.0.43:8888/v1/traces', 'http://10.96.0.43:13133/v1/traces',
               'http://10.96.0.43:80/v1/traces', 'http://10.96.0.43:0/v1/traces', 'http://10.96.0.43/v1/traces',
               # not endpoints: an unlisted host and a DNS name
               'http://192.0.2.25:4320/v1/traces', 'http://192.0.2.25:4318/v1/traces',
               'http://tf2-sentry-collector.monitoring.svc:4320/v1/traces',
               'http://tf2-sentry-collector.monitoring.svc.cluster.local:4320/v1/traces',
               'http://tf2-sentry-otel.observability.svc:4320/v1/traces',
               'http://otel-collector.monitoring.svc:4320/v1/traces', 'http://localhost:4320/v1/traces',
               # other private, unspecified and link-local addresses, IPv6
               'http://10.96.0.12:4320/v1/traces', 'http://192.0.2.45:4320/v1/traces',
               'http://0.0.0.0:4320/v1/traces', 'http://169.254.169.254:4320/v1/traces', 'http://[::1]:4320/v1/traces']
        for url in good:
            self.assertTrue(tf2_sentry.valid_collector(url), url)
        for url in bad:
            self.assertFalse(tf2_sentry.valid_collector(url), url)
        self.assertEqual((tf2_sentry.COLLECTOR_HOSTS, tf2_sentry.COLLECTOR_PORT), (frozenset({'10.96.0.43', '127.0.0.1'}), 4320))

    def test_span_error_type_is_what_the_collector_keeps_or_other(self):
        # the collector config's error.type pattern: a bare class name with one of these endings.
        kept = ('RuntimeError', 'CalledProcessError', 'OSError', 'SystemExit', 'KeyboardInterrupt', 'StopIteration',
                'TimeoutError', 'ResourceWarning')
        for name in kept:
            self.assertEqual(tf2_sentry.span_error_type(name), name)
        for name in ('Exception', 'TimeoutExpired', 'Deadline', 'ExitStatus', '_PrivateError', 'lowerError', 'Outer.InnerError',
                     'Steam76561190000000001Error', f'{STEAM2}Error', '', None, 7):
            with self.subTest(name=name):
                self.assertEqual(tf2_sentry.span_error_type(name), '_OTHER')

    def test_tool_slug_is_checked_before_anything_else(self):
        for slug in ('', 'Tool', 'a' * 41, 'tool/x', STEAM2):
            with self.assertRaises(ValueError):
                tf2_sentry.start(slug)
        self.assertEqual(len(set(ENTRY_POINTS.values())), len(ENTRY_POINTS))
        for slug in ENTRY_POINTS.values():
            self.assertRegex(slug, tf2_sentry.TOOL.pattern)


class Rebuild(unittest.TestCase):
    def planted_event(self):
        frame = {'filename': f'/home/{STEAM2}/dispatch.py', 'abs_path': f'/data/{STEAM64}/dispatch.py',
                 'module': '__main__', 'function': 'work', 'lineno': 12, 'in_app': True,
                 'context_line': STEAM3, 'pre_context': [STEAM2], 'post_context': [STEAM64],
                 'vars': {'player': STEAM2, 'transcript': STEAM64}, 'package': STEAM3}
        return {
            'event_id': 'b' * 32, 'timestamp': f'2026-11-26T00:00:00Z {STEAM64}', 'level': 'fatal', 'platform': 'python',
            'message': STEAM2, 'logentry': {'message': STEAM64, 'params': [STEAM3]},
            'exception': {'values': [
                {'type': 'CalledProcessError', 'value': f"Command ['x', '{STEAM2}'] returned 3", 'module': STEAM3,
                 'mechanism': {'type': 'chained', 'handled': True, 'exception_id': 1, 'parent_id': 0,
                               'source': '__cause__', 'data': {'x': STEAM2}, 'help_link': STEAM64},
                 'stacktrace': {'frames': [frame]}},
                {'type': f'Weird{STEAM2}', 'value': STEAM64, 'stacktrace': {'frames': [dict(frame, function=STEAM3)]},
                 'mechanism': {'type': STEAM2, 'handled': False}},
                # Identifiers of an allowed shape that carry a SteamID64-shaped number.
                {'type': f'Fail{STEAM64}', 'value': STEAM64, 'stacktrace': {'frames': [dict(
                    frame, module=f'demo_{STEAM64}', function=f'f_{STEAM64}', filename=f'demo_{STEAM64}.py',
                    abs_path=f'/x/demo_{STEAM64}.py')]}},
            ]},
            'breadcrumbs': {'values': [{'message': STEAM2}]}, 'extra': {'sys.argv': [STEAM64]},
            'user': {'id': STEAM3, 'ip_address': '192.0.2.9'}, 'request': {'url': f'http://x/{STEAM2}'},
            'server_name': STEAM64, 'modules': {STEAM3: '1'}, 'tags': {'player': STEAM2},
            'contexts': {'trace': {'trace_id': 'c' * 32, 'span_id': 'd' * 16, 'data': {'p': STEAM2}},
                         'runtime': {'name': STEAM64}, 'os': {'name': STEAM3}},
            'threads': {'values': [{'name': STEAM2}]}, 'fingerprint': [STEAM2], 'transaction': STEAM64,
            'release': STEAM3, 'environment': STEAM2, 'dist': STEAM64, 'sdk': {'name': 'sentry.python', 'version': '3.0.1',
                                                                            'packages': [{'name': STEAM2}]},
            'debug_meta': {'images': [{'code_file': STEAM64}]},
        }

    def test_event_keeps_only_classes_frames_and_fixed_tags(self):
        error = subprocess.CalledProcessError(3, ['x', STEAM2], stderr=STEAM64)
        out = tf2_sentry.rebuild_event(self.planted_event(), {'exc_info': (type(error), error, None)},
                                       'marker-test', 'e' * 40, 'production')
        wire = json.dumps(out)
        for marker in MARKERS:
            self.assertNotIn(marker, wire)
        self.assertEqual(set(out), {'event_id', 'platform', 'level', 'environment', 'transaction', 'tags',
                                    'fingerprint', 'exception', 'release', 'sdk', 'contexts'})
        first, second, third = out['exception']['values']
        self.assertEqual(first, {'type': 'CalledProcessError', 'value': 'CalledProcessError',
                                 'mechanism': {'type': 'chained', 'handled': True, 'exception_id': 1, 'parent_id': 0,
                                               'source': '__cause__'},
                                 'stacktrace': {'frames': [{'in_app': True, 'module': '__main__', 'function': 'work',
                                                            'lineno': 12, 'filename': 'dispatch.py'}]}})
        self.assertEqual(second['type'], 'Exception')
        self.assertNotIn('function', second['stacktrace']['frames'][0])
        self.assertEqual(second['mechanism'], {'type': 'generic', 'handled': False})
        self.assertEqual(third['type'], 'Exception')
        self.assertEqual(third['stacktrace']['frames'], [{'in_app': True, 'lineno': 12}])
        self.assertEqual(out['tags'], {'tool': 'marker-test', 'error.class': 'Exception', 'exit.code': '3'})
        self.assertEqual(out['fingerprint'], ['tf2-python', 'marker-test', 'Exception', '3'])
        self.assertEqual(out['contexts'], {'trace': {'trace_id': 'c' * 32, 'span_id': 'd' * 16}})
        self.assertEqual(out['level'], 'error')
        self.assertEqual(out['sdk'], {'name': 'sentry.python', 'version': '3.0.1'})

    def test_timestamps_keep_only_their_own_shape(self):
        import datetime
        now = datetime.datetime.now(datetime.timezone.utc)
        for value, kept in ((now, True), ('2026-11-26T00:00:00.123456+00:00', True), (1764115200.5, True),
                            (STEAM64, False), (f'{STEAM2}', False), (True, False), ({'t': 1}, False)):
            event = {'exception': {'values': [{'type': 'KeyError'}]}, 'timestamp': value}
            out = tf2_sentry.rebuild_event(event, None, 'marker-test', None, 'production')
            self.assertEqual('timestamp' in out, kept, value)
            if kept:
                self.assertIs(out['timestamp'], value)

    def test_non_exception_events_are_dropped(self):
        self.assertIsNone(tf2_sentry.rebuild_event({'message': STEAM2}, None, 'marker-test', None, 'production'))
        self.assertIsNone(tf2_sentry.rebuild_event({'exception': {'values': []}}, None, 'marker-test', None, 'production'))

    def test_failure_codes_are_integers_and_errno_names(self):
        try:
            try:
                try:
                    raise FileNotFoundError(2, STEAM2)
                except OSError:
                    raise subprocess.CalledProcessError(-9, [STEAM3])
            except subprocess.CalledProcessError as failed:
                raise RuntimeError(STEAM64) from failed
        except RuntimeError as outer:
            codes = tf2_sentry.failure_codes(outer)
        self.assertEqual(codes, {'exit.code': '-9', 'error.code': 'ENOENT'})
        self.assertEqual(tf2_sentry.failure_codes(SystemExit(STEAM2)), {})
        self.assertEqual(tf2_sentry.failure_codes(SystemExit(4)), {'exit.code': '4'})


# The collector's port is fixed at 4320 in the helper. A wire test's recorder listens on a free
# port instead, so a child process (never the helper's code) is told to use it.
PORT_PREAMBLE = f'''import os, sys
sys.path.insert(0, {str(HERE)!r})
import tf2_sentry
if os.environ.get('TF2_TEST_COLLECTOR_PORT'):
    tf2_sentry.COLLECTOR_PORT = int(os.environ['TF2_TEST_COLLECTOR_PORT'])
'''


def child(code: str, env: dict[str, str], cwd: str | None = None, argv: tuple[str, ...] = ()) -> subprocess.CompletedProcess:
    script = Path(cwd or tempfile.gettempdir()) / 'child.py'
    script.write_text(PORT_PREAMBLE + code)
    return subprocess.run([sys.executable, str(script), *argv], env=env, cwd=cwd, capture_output=True, text=True,
                          timeout=60)


def base_env(**extra: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith(('SENTRY_', 'TF2_SENTRY_OTLP', 'OTEL_'))}
    env.update(extra)
    return env


NO_OP_CHILD = textwrap.dedent(f'''
    import sys
    sys.path.insert(0, {str(HERE)!r})
    import tf2_sentry
    def main(value):
        return value + 1
    result = tf2_sentry.run('noop-test', main, 41)
    print(result, 'sentry_sdk' in sys.modules, 'opentelemetry' in sys.modules)
    try:
        tf2_sentry.run('noop-test', lambda: 1 / 0)
    except ZeroDivisionError:
        pass
    raise SystemExit(tf2_sentry.run('noop-test', lambda: 5))
''')


class NoOp(unittest.TestCase):
    def run_no_op(self, env):
        with tempfile.TemporaryDirectory() as tmp:
            return child(NO_OP_CHILD, env, tmp)

    def test_no_dsn_and_no_collector_never_import_anything(self):
        result = self.run_no_op(base_env())
        self.assertEqual(result.returncode, 5, result.stderr)
        self.assertEqual(result.stdout.split(), ['42', 'False', 'False'])
        self.assertEqual(result.stderr, '')

    def test_a_bad_collector_url_alone_is_a_no_op_with_one_notice(self):
        for url in ('http://127.0.0.1:9/v1/traces', 'http://192.0.2.25:4320/v1/traces',
                    'https://10.96.0.43:4320/v1/traces', 'http://tf2-sentry-collector.monitoring.svc:4320/v1/traces'):
            with self.subTest(url=url):
                result = self.run_no_op(base_env(TF2_SENTRY_OTLP_TRACES_URL=url))
                self.assertEqual(result.returncode, 5, result.stderr)
                self.assertEqual(result.stdout.split(), ['42', 'False', 'False'])
                self.assertEqual(result.stderr.count('tf2_sentry:'), 1)  # the first run takes the URL out of the environment

    def test_invalid_dsn_is_a_quiet_no_op(self):
        dsn = f'https://{KEY}@o1.ingest.us.sentry.io/{STEAM64}'
        result = self.run_no_op(base_env(SENTRY_DSN=dsn))
        self.assertEqual(result.returncode, 5, result.stderr)
        self.assertEqual(result.stdout.split(), ['42', 'False', 'False'])
        # One notice: the first run removes SENTRY_DSN from the environment, so later runs are plain no-ops.
        self.assertEqual(result.stderr.count('tf2_sentry:'), 1)
        self.assertNotIn(KEY, result.stderr)
        self.assertNotIn(STEAM64, result.stderr)

    def test_missing_sdk_is_a_no_op(self):
        blocker = textwrap.dedent('''
            import sys
            class Block:
                def find_spec(self, name, path=None, target=None):
                    if name.split('.')[0] in ('sentry_sdk', 'opentelemetry'):
                        raise ImportError(name)
            sys.meta_path.insert(0, Block())
        ''')
        with tempfile.TemporaryDirectory() as tmp:
            result = child(blocker + NO_OP_CHILD, base_env(
                SENTRY_DSN=f'http://{KEY}@127.0.0.1:9/4500000000000002', TF2_SENTRY_SITE=str(Path(tmp) / 'none')), tmp)
        self.assertEqual(result.returncode, 5, result.stderr)
        self.assertEqual(result.stdout.split(), ['42', 'False', 'False'])
        self.assertIn('tf2_sentry: sentry_sdk is not installed; telemetry off', result.stderr)


class Wiring(unittest.TestCase):
    def test_every_entry_point_is_wired_behind_a_guard(self):
        for path, slug in ENTRY_POINTS.items():
            source = (ROOT / path).read_text()
            with self.subTest(path=path):
                self.assertIn('import tf2_sentry', source)
                self.assertIn('except Exception:  # absent, or unimportable', source)
                self.assertIn(f"_sentry_run('{slug}', ", source)
                main_block = source[re.search(r'^if __name__ == [\'"]__main__[\'"]:', source, re.M).start():]
                self.assertIn('_sentry_run(', main_block)
                self.assertIn("print('tf2_sentry: helper not importable; telemetry off'", source)
                self.assertIn("os.environ.pop(name, None) for name in ('SENTRY_DSN', 'TF2_SENTRY_OTLP_TRACES_URL')",
                              source)

    def test_every_guard_pops_both_routes_and_warns_once_without_the_helper(self):
        # Each entry point's own _sentry_run, run where tf2_sentry cannot be imported (-I: no
        # script directory, no PYTHONPATH). main starts a child that reports what it inherited.
        for path in ENTRY_POINTS:
            source = (ROOT / path).read_text()
            guard = re.search(r'^def _sentry_run\(.*?(?=^\S)', source, re.M | re.S).group(0)
            code = guard + textwrap.dedent('''
                import os, subprocess, sys
                def main():
                    probe = "import os; print(sorted(k for k in ('SENTRY_DSN', 'TF2_SENTRY_OTLP_TRACES_URL') if k in os.environ))"
                    subprocess.run([sys.executable, '-I', '-c', probe], check=True, env=dict(os.environ))
                    return 3
                raise SystemExit(_sentry_run('guard-test', main))
            ''')
            for env, notice in (({'SENTRY_DSN': f'http://{KEY}@127.0.0.1:9/4500000000000002',
                                  'TF2_SENTRY_OTLP_TRACES_URL': 'http://127.0.0.1:4320/v1/traces'}, True),
                                ({'TF2_SENTRY_OTLP_TRACES_URL': 'http://127.0.0.1:4320/v1/traces'}, True),
                                ({}, False)):
                with self.subTest(path=path, env=sorted(env)), tempfile.TemporaryDirectory() as tmp:
                    result = subprocess.run([sys.executable, '-I', '-c', code], capture_output=True, text=True,
                                            env=base_env(**env), cwd=tmp, timeout=60)
                    self.assertEqual(result.returncode, 3, result.stderr)
                    self.assertEqual(result.stdout.strip(), '[]')
                    self.assertEqual(result.stderr,
                                     'tf2_sentry: helper not importable; telemetry off\n' if notice else '')

    def test_identity_bearing_files_stay_unwired(self):
        for path, why in IDENTITY_FILES.items():
            with self.subTest(path=path, identity=why):
                self.assertNotIn('tf2_sentry', (ROOT / path).read_text())
                self.assertNotIn(path, ENTRY_POINTS)

    def test_the_dispatchers_report_caught_demo_failures(self):
        for path, handler in (('apps/pipeline/dispatch.py', 'except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:'),
                              ('apps/gameplay/dispatch.py', 'except (OSError, ValueError, KeyError, AttributeError, subprocess.SubprocessError) as exc:')):
            source = (ROOT / path).read_text()
            with self.subTest(path=path):
                block = source[source.index(handler):][:400]
                self.assertIn('_sentry_report(exc)', block)
                self.assertIn("sys.modules['tf2_sentry'].report(exc)", source)

    def lone_refresh(self, helper: str | None, **env: str) -> subprocess.CompletedProcess:
        # The guard is the deployment contract: a lone copied file still runs.
        with tempfile.TemporaryDirectory() as tmp:
            lone = Path(tmp) / 'refresh.py'
            lone.write_text((ROOT / 'apps/profiles/refresh.py').read_text())
            if helper is not None:
                (Path(tmp) / 'tf2_sentry.py').write_text(helper)
            return subprocess.run([sys.executable, str(lone), '--help'], capture_output=True, text=True,
                                  env=base_env(**env), timeout=60)

    def test_an_entry_point_runs_without_the_helper(self):
        result = self.lone_refresh(None)
        self.assertEqual((result.returncode, result.stderr), (0, ''))
        result = self.lone_refresh(None, SENTRY_DSN=f'http://{KEY}@127.0.0.1:9/4500000000000002')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, 'tf2_sentry: helper not importable; telemetry off\n')

    def test_an_entry_point_runs_beside_a_helper_that_cannot_import(self):
        broken = 'x: int | None = None\nraise SyntaxError("older Python")\n'
        result = self.lone_refresh(broken, SENTRY_DSN=f'http://{KEY}@127.0.0.1:9/4500000000000002')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, 'tf2_sentry: helper not importable; telemetry off\n')
        self.assertNotIn(KEY, result.stderr)

    def test_images_carry_the_helper_and_the_pinned_site(self):
        for dockerfile in sorted(ROOT.glob('**/Dockerfile*')):
            relative = dockerfile.relative_to(ROOT).as_posix()
            if 'node_modules' in relative:
                continue
            text = dockerfile.read_text()
            if not any(path in text for path in ENTRY_POINTS):
                with self.subTest(dockerfile=relative):
                    self.assertNotIn('tf2-telemetry', text)
                continue
            with self.subTest(dockerfile=relative):
                if relative in FROZEN_IMAGES:
                    self.assertNotIn('tf2-telemetry', text)
                    continue
                self.assertIn(relative, WIRED_IMAGES)
                self.assertIn('AS telemetry', text)
                self.assertIn('COPY tools/telemetry/requirements.txt', text)
                self.assertIn('--require-hashes', text)
                self.assertIn('--only-binary=:all: --implementation py --abi none --platform any', text)
                self.assertIn('COPY --from=telemetry /opt/tf2-telemetry /opt/tf2-telemetry', text)
                self.assertIn('ENV PYTHONPATH=/opt/tf2-telemetry', text)
        for relative in (*WIRED_IMAGES, *FROZEN_IMAGES):
            self.assertTrue((ROOT / relative).is_file(), relative)

    def test_the_nightly_images_find_the_helper_under_the_pods_pythonpath(self):
        for relative in PTH_IMAGES:
            text = (ROOT / relative).read_text()
            with self.subTest(dockerfile=relative):
                self.assertIn("/tf2-telemetry.pth', 'w').write('/opt/tf2-telemetry", text)
                self.assertIn('env PYTHONPATH=/runtime/site python3 -c "import tf2_sentry"', text)

    def test_the_pth_line_finds_the_helper_when_pythonpath_is_replaced(self):
        # The same one-liner the nightly images run, in a fresh venv, with the pod's PYTHONPATH.
        text = (ROOT / PTH_IMAGES[0]).read_text()
        line = re.search(r'RUN python3 -c "(.*?)" && ', text).group(1).replace('\\\\', '\\')
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run([sys.executable, '-m', 'venv', '--without-pip', f'{tmp}/venv'], check=True, timeout=120)
            python = f'{tmp}/venv/bin/python3'
            subprocess.run([python, '-c', line.replace('/opt/tf2-telemetry', str(HERE))], check=True, timeout=60)
            result = subprocess.run([python, '-c', 'import tf2_sentry; print(tf2_sentry.__file__)'], capture_output=True,
                                    text=True, env=base_env(PYTHONPATH=f'{tmp}/runtime/site'), timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(Path(result.stdout.strip()).resolve(), HERE / 'tf2_sentry.py')

    def test_lock_pins_every_package_with_hashes(self):
        lock = (HERE / 'requirements.txt').read_text()
        packages = [line.split('==')[0] for line in lock.splitlines() if line and not line[0] in ' #']
        self.assertIn('sentry-sdk', packages)
        self.assertIn('opentelemetry-exporter-otlp-proto-http', packages)
        self.assertNotIn('grpcio', packages)
        for line in lock.splitlines():
            if line and line[0] not in ' #':
                self.assertRegex(line, r'^[a-z0-9-]+==[0-9][0-9a-z.]* \\$')
        self.assertIn('sentry-sdk==3.0.1', lock)


class Recorder(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        self.server.requests.append((self.path, dict(self.headers), body))
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{}')

    def do_GET(self):
        self.server.requests.append((self.path, dict(self.headers), b''))
        self.send_response(404)
        self.end_headers()

    def do_CONNECT(self):  # what a client sends a proxy for an https destination
        self.server.requests.append(('CONNECT ' + self.path, dict(self.headers), b''))
        self.send_response(502)
        self.end_headers()

    def log_message(self, *_args):
        pass


class Wire(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Recorder)
        self.server.requests = []
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        port = self.server.server_address[1]
        self.dsn = f'http://{KEY}@127.0.0.1:{port}/4500000000000002'
        self.collector = f'http://127.0.0.1:{port}/v1/traces'
        os.environ['TF2_TEST_COLLECTOR_PORT'] = str(port)  # children copy it; see PORT_PREAMBLE
        self.addCleanup(os.environ.pop, 'TF2_TEST_COLLECTOR_PORT', None)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def received(self):
        envelopes, spans = [], []
        for path, headers, body in self.server.requests:
            for marker in MARKERS:
                self.assertNotIn(marker, path + json.dumps(headers), path)
            encoding = headers.get('Content-Encoding', '').lower()
            for marker in MARKERS:
                self.assertNotIn(marker.encode(), body, path)
            if encoding == 'gzip':
                body = gzip.decompress(body)
            else:
                self.assertIn(encoding, ('', 'identity'), path)
            for marker in MARKERS:
                self.assertNotIn(marker.encode(), body, path)
            if path == '/api/4500000000000002/envelope/':
                envelopes.append(body)
            elif path == '/v1/traces':
                # What a relay requires of every request.
                lowered = {k.lower(): v for k, v in headers.items()}
                self.assertEqual(lowered.get('content-type'), 'application/x-protobuf')
                self.assertTrue(lowered.get('content-length', '').isdigit() and 'transfer-encoding' not in lowered)
                self.assertIn(lowered.get('content-encoding', 'identity'), ('identity', 'gzip'))
                spans.append(body)
            else:
                self.fail(f'unexpected path {path}')
        return envelopes, spans

    @staticmethod
    def items(envelope: bytes):
        lines = envelope.split(b'\n')
        header = json.loads(lines[0])
        items, index = [], 1
        while index < len(lines) and lines[index]:
            item_header = json.loads(lines[index])
            items.append((item_header, json.loads(lines[index + 1])))
            index += 2
        return header, items

    @staticmethod
    def spans(body: bytes):
        tf2_sentry._import_sdk()  # puts TF2_SENTRY_SITE on the path, as in an image
        from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
        request = ExportTraceServiceRequest()
        request.ParseFromString(body)
        found = []
        for resource_spans in request.resource_spans:
            resource = {a.key: a.value.string_value for a in resource_spans.resource.attributes}
            for scope_spans in resource_spans.scope_spans:
                for span in scope_spans.spans:
                    found.append((resource, scope_spans.scope.name, span))
        return found

    def planted_child(self):
        return textwrap.dedent(f'''
            import logging, subprocess, sys
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            MARK = ' '.join(sys.argv[1:])
            def work(player=MARK):
                transcript = 'said ' + MARK
                logging.getLogger('tf2').error('player %s', MARK)
                # What an instrumented library might add to the job span and below it.
                from opentelemetry import trace
                job = trace.get_current_span()
                job.set_attribute('tf2.player', MARK)
                job.add_event(MARK, {{'player': MARK}})
                with trace.get_tracer(MARK).start_as_current_span(
                        MARK, attributes={{'player': MARK}},
                        links=[trace.Link(job.get_span_context(), {{'player': MARK}})]) as step:
                    step.add_event(MARK)
                    step.set_status(trace.Status(trace.StatusCode.ERROR, MARK))
                try:
                    subprocess.run([sys.executable, '-c', 'import sys; sys.stderr.write(sys.argv[1]); sys.exit(3)', MARK],
                                   check=True, capture_output=True)
                except subprocess.CalledProcessError as exc:
                    error = RuntimeError('extract failed for ' + MARK)
                    error.add_note(MARK)
                    raise error from exc
            def main():
                return work()
            raise SystemExit(tf2_sentry.run('marker-test', main))
        ''')

    @skip_without_sdk
    def test_planted_markers_never_reach_the_wire(self):
        with tempfile.TemporaryDirectory(prefix=f'tf2 {STEAM64} {STEAM3} ') as tmp:
            result = child(self.planted_child(), base_env(
                SENTRY_DSN=self.dsn, SENTRY_RELEASE='f' * 40, TF2_SENTRY_OTLP_TRACES_URL=self.collector,
                TF2_MARKER_ENV=' '.join(MARKERS), OTEL_RESOURCE_ATTRIBUTES=f'player={STEAM2}',
                OTEL_SERVICE_NAME=STEAM64), tmp, MARKERS)
        # Positive control: the markers really were in the exception, and the exit status is Python's own.
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f'extract failed for {" ".join(MARKERS)}', result.stderr)
        self.assertNotIn('tf2_sentry:', result.stderr)
        envelopes, span_bodies = self.received()
        self.assertEqual(len(envelopes), 1)
        header, items = self.items(envelopes[0])
        self.assertEqual([item['type'] for item, _ in items], ['event'])
        event = items[0][1]
        self.assertEqual([v['type'] for v in event['exception']['values']], ['CalledProcessError', 'RuntimeError'])
        self.assertEqual([v['value'] for v in event['exception']['values']], ['CalledProcessError', 'RuntimeError'])
        self.assertEqual(event['tags'], {'tool': 'marker-test', 'error.class': 'RuntimeError', 'exit.code': '3'})
        self.assertEqual(event['release'], 'f' * 40)
        frames = event['exception']['values'][-1]['stacktrace']['frames']
        raise_line = (self.planted_child().splitlines().index('        raise error from exc') + 1
                      + PORT_PREAMBLE.count('\n'))
        self.assertIn({'in_app': True, 'module': '__main__', 'function': 'work', 'lineno': raise_line,
                       'filename': 'child.py'}, frames)
        for frame in frames:
            self.assertLessEqual(set(frame), {'in_app', 'module', 'function', 'lineno', 'filename'})
        self.assertNotIn('breadcrumbs', event)
        self.assertNotIn('server_name', event)
        self.assertNotIn('extra', event)
        self.assertLessEqual(set(header), {'event_id', 'sent_at', 'dsn', 'sdk', 'trace'})
        self.assertLessEqual(set(header.get('trace', {})), {'trace_id', 'public_key', 'release', 'environment',
                                                            'sample_rate', 'sample_rand', 'sampled', 'org_id'})
        self.assertLessEqual(set(event), {'event_id', 'timestamp', 'platform', 'level', 'environment', 'transaction',
                                          'tags', 'fingerprint', 'exception', 'release', 'sdk', 'contexts'})

        self.assertGreaterEqual(len(span_bodies), 1)
        spans = [found for body in span_bodies for found in self.spans(body)]
        self.assertEqual(sorted(found[2].name for found in spans), ['tf2.job', 'tf2.step'])
        (_, _, step), = [found for found in spans if found[2].name == 'tf2.step']
        resource, scope, span = next(found for found in spans if found[2].name == 'tf2.job')
        self.assertEqual((len(step.attributes), len(step.events), len(step.links)), (0, 0, 0))
        self.assertEqual((step.status.code, step.status.message), (2, ''))
        self.assertEqual(step.parent_span_id, span.span_id)
        self.assertEqual(resource, {'service.name': 'tf2-marker-test',
                                    'deployment.environment.name': 'production', 'telemetry.sdk.name': 'opentelemetry',
                                    'telemetry.sdk.language': 'python', 'telemetry.sdk.version': resource['telemetry.sdk.version'],
                                    'service.version': 'f' * 40})
        self.assertEqual(scope, 'tf2_sentry')
        self.assertEqual(span.name, 'tf2.job')
        self.assertEqual({a.key: a.value.string_value for a in span.attributes},
                         {'tf2.job': 'marker-test', 'error.type': 'RuntimeError'})
        self.assertEqual(len(span.events), 0)
        self.assertEqual(span.status.code, 2)
        self.assertEqual(span.status.message, '')
        self.assertEqual(span.trace_state, '')
        self.assertEqual(event['contexts']['trace']['trace_id'], span.trace_id.hex())
        self.assertEqual(event['contexts']['trace']['span_id'], span.span_id.hex())

    @skip_without_sdk
    def test_a_caught_failure_keeps_the_callers_handler_and_status(self):
        code = textwrap.dedent(f'''
            import sys
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            ORIGINAL = KeyError({STEAM3!r})
            def main():
                raise ORIGINAL
            try:
                tf2_sentry.run('caught-test', main)
            except KeyError as exc:
                print(exc is ORIGINAL)
                sys.exit(7)
        ''')
        with tempfile.TemporaryDirectory() as tmp:
            result = child(code, base_env(SENTRY_DSN=self.dsn), tmp)
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertEqual(result.stdout.strip(), 'True')
        envelopes, spans = self.received()
        self.assertEqual(spans, [])
        self.assertEqual(len(envelopes), 1)
        _, items = self.items(envelopes[0])
        self.assertEqual(items[0][1]['tags'], {'tool': 'caught-test', 'error.class': 'KeyError'})

    @skip_without_sdk
    def test_success_sends_one_ok_span_and_no_event(self):
        code = textwrap.dedent(f'''
            import sys
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            raise SystemExit(tf2_sentry.run('ok-test', lambda: 0))
        ''')
        with tempfile.TemporaryDirectory() as tmp:
            result = child(code, base_env(SENTRY_DSN=self.dsn, TF2_SENTRY_OTLP_TRACES_URL=self.collector), tmp)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        envelopes, span_bodies = self.received()
        self.assertEqual(envelopes, [])
        spans = [found for body in span_bodies for found in self.spans(body)]
        self.assertEqual(len(spans), 1)
        self.assertEqual(spans[0][2].status.code, 0)
        self.assertEqual({a.key for a in spans[0][2].attributes}, {'tf2.job'})


    @skip_without_sdk
    def test_the_collector_route_sends_spans_with_no_dsn_and_never_imports_the_sdk(self):
        # What the tf2-voice-asr pods and the voice-audit worker do: a URL, no key. The collector
        # holds the key and its allowlist; the sender's contract is the shape asserted here.
        for exit_with, failed in ((0, False), (4, True)):
            code = textwrap.dedent(f'''
                import sys
                sys.path.insert(0, {str(HERE)!r})
                import tf2_sentry
                def main():
                    if {failed!r}:
                        assert tf2_sentry.report(RuntimeError('x')) is False  # no SDK: nothing to send, and it says so
                    return {exit_with}
                try:
                    tf2_sentry.run('route-test', lambda: sys.exit(main()))
                finally:
                    print('sentry_sdk' in sys.modules, 'SENTRY_DSN' in __import__('os').environ)
            ''')
            self.server.requests.clear()
            with self.subTest(exit=exit_with), tempfile.TemporaryDirectory() as tmp:
                result = child(code, base_env(TF2_SENTRY_OTLP_TRACES_URL=self.collector, SENTRY_RELEASE='e' * 40), tmp)
                self.assertEqual(result.returncode, exit_with, result.stderr)
                self.assertEqual(result.stdout.split(), ['False', 'False'])
                self.assertEqual(result.stderr, '')
                envelopes, span_bodies = self.received()
                self.assertEqual(envelopes, [])
                spans = [found for body in span_bodies for found in self.spans(body)]
                self.assertEqual(len(spans), 1)
                resource, scope, span = spans[0]
                self.assertEqual((span.name, scope), ('tf2.job', 'tf2_sentry'))
                self.assertEqual(span.status.code, 2 if failed else 0)
                self.assertEqual({a.key: a.value.string_value for a in span.attributes},
                                 {'tf2.job': 'route-test', **({'error.type': 'SystemExit'} if failed else {})})
                self.assertEqual(resource['service.name'], 'tf2-route-test')
                self.assertEqual(resource['telemetry.sdk.name'], 'opentelemetry')
                self.assertEqual(resource['service.version'], 'e' * 40)

    @skip_without_sdk
    def test_a_nonzero_exit_status_is_reported_without_its_message(self):
        for exit_with, status in (("main()", 4), ("' '.join(sys.argv[1:])", 1)):
            code = textwrap.dedent(f'''
                import sys
                sys.path.insert(0, {str(HERE)!r})
                import tf2_sentry
                def main():
                    return 4
                tf2_sentry.run('exit-test', lambda: sys.exit({exit_with}))
            ''')
            self.server.requests.clear()
            with self.subTest(status=status), tempfile.TemporaryDirectory() as tmp:
                result = child(code, base_env(SENTRY_DSN=self.dsn, TF2_SENTRY_OTLP_TRACES_URL=self.collector), tmp, MARKERS)
                self.assertEqual(result.returncode, status, result.stderr)
                envelopes, span_bodies = self.received()
                self.assertEqual(len(envelopes), 1)
                event = self.items(envelopes[0])[1][0][1]
                self.assertEqual([v['type'] for v in event['exception']['values']], ['SystemExit', 'ExitStatus'])
                self.assertEqual(event['tags'], {'tool': 'exit-test', 'error.class': 'ExitStatus', 'exit.code': str(status)})
                spans = [found for body in span_bodies for found in self.spans(body)]
                self.assertEqual([(found[2].status.code, {a.key: a.value.string_value for a in found[2].attributes})
                                  for found in spans], [(2, {'tf2.job': 'exit-test', 'error.type': 'SystemExit'})])

    @skip_without_sdk
    def test_a_zero_exit_status_is_not_reported(self):
        for exit_with in ('0', 'None'):
            code = textwrap.dedent(f'''
                import sys
                sys.path.insert(0, {str(HERE)!r})
                import tf2_sentry
                tf2_sentry.run('exit-test', lambda: sys.exit({exit_with}))
            ''')
            self.server.requests.clear()
            with self.subTest(exit_with=exit_with), tempfile.TemporaryDirectory() as tmp:
                result = child(code, base_env(SENTRY_DSN=self.dsn), tmp)
                self.assertEqual((result.returncode, result.stderr), (0, ''))
                self.assertEqual(self.received(), ([], []))

    def trap(self):
        """A second recorder standing in for a proxy, a Spotlight sidecar or a stray endpoint."""
        trap = ThreadingHTTPServer(('127.0.0.1', 0), Recorder)
        trap.requests = []
        threading.Thread(target=trap.serve_forever, daemon=True).start()
        self.addCleanup(trap.server_close)
        self.addCleanup(trap.shutdown)
        return trap, f'http://127.0.0.1:{trap.server_address[1]}'

    @skip_without_sdk
    def test_environment_cannot_send_data_elsewhere_or_add_to_it(self):
        trap, elsewhere = self.trap()
        code = textwrap.dedent(f'''
            import os, subprocess, sys
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            def main():
                # A child of the tool must not inherit the key.
                seen = subprocess.run([sys.executable, '-c', 'import os; print("SENTRY_DSN" in os.environ)'],
                                      capture_output=True, text=True).stdout.strip()
                print('child sees key:', seen)
                raise LookupError(' '.join(sys.argv[1:]))
            tf2_sentry.run('egress-test', main)
        ''')
        env = base_env(
            SENTRY_DSN=self.dsn, TF2_SENTRY_OTLP_TRACES_URL=self.collector,
            SENTRY_SPOTLIGHT=elsewhere + '/stream', SENTRY_DEBUG='1', SENTRY_PRINT_ENVELOPES='1',
            HTTP_PROXY=elsewhere, HTTPS_PROXY=elsewhere, http_proxy=elsewhere, https_proxy=elsewhere,
            ALL_PROXY=elsewhere, NO_PROXY='', no_proxy='',
            SENTRY_TRACE='c' * 32 + '-' + 'd' * 16 + '-1', SENTRY_BAGGAGE=f'sentry-release={STEAM64},player={STEAM2}',
            OTEL_EXPORTER_OTLP_HEADERS=f'x-player={STEAM64}', OTEL_EXPORTER_OTLP_TRACES_HEADERS=f'x-player={STEAM3}',
            OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=elsewhere + '/v1/traces', OTEL_EXPORTER_OTLP_ENDPOINT=elsewhere)
        with tempfile.TemporaryDirectory() as tmp:
            result = child(code, env, tmp, MARKERS)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('child sees key: False', result.stdout)
        self.assertEqual(trap.requests, [])
        self.assertNotIn('spotlight', result.stderr.lower())
        self.assertNotIn('[sentry]', result.stderr)
        self.assertNotIn('Sentry Envelope', result.stderr)  # SENTRY_PRINT_ENVELOPES is dropped
        self.assertNotIn(KEY, result.stderr)
        envelopes, span_bodies = self.received()
        self.assertEqual(len(envelopes), 1)
        header, items = self.items(envelopes[0])
        self.assertNotEqual(header.get('trace', {}).get('trace_id'), 'c' * 32)
        self.assertEqual(items[0][1]['tags'], {'tool': 'egress-test', 'error.class': 'LookupError'})
        self.assertGreaterEqual(len(span_bodies), 1)
        for path, headers, _ in self.server.requests:
            self.assertFalse({k.lower() for k in headers} & {'x-player'}, path)

    @skip_without_sdk
    def test_a_redirect_from_the_dsn_host_is_never_followed(self):
        # urllib3 follows redirects unless told not to; a 307/308 would resend the envelope and its
        # X-Sentry-Auth key to the Location host. The helper's transport answers the 3xx as final.
        trap, elsewhere = self.trap()
        for status in (307, 308, 302, 301):
            class Redirect(BaseHTTPRequestHandler):
                def do_POST(self):
                    self.rfile.read(int(self.headers.get('Content-Length') or 0))
                    self.server.requests.append(self.path)
                    self.send_response(self.server.status)
                    self.send_header('Location', elsewhere + self.path)
                    self.send_header('Content-Length', '0')
                    self.end_headers()

                def log_message(self, *_args):
                    pass

            redirect = ThreadingHTTPServer(('127.0.0.1', 0), Redirect)
            redirect.requests, redirect.status = [], status
            threading.Thread(target=redirect.serve_forever, daemon=True).start()
            self.addCleanup(redirect.server_close)
            self.addCleanup(redirect.shutdown)
            code = textwrap.dedent(f'''
                import sys
                sys.path.insert(0, {str(HERE)!r})
                import tf2_sentry
                def main():
                    raise LookupError('x')
                try:
                    tf2_sentry.run('redirect-test', main)
                except LookupError:
                    sys.exit(6)
            ''')
            dsn = f'http://{KEY}@127.0.0.1:{redirect.server_address[1]}/4500000000000002'
            with self.subTest(status=status), tempfile.TemporaryDirectory() as tmp:
                result = child(code, base_env(SENTRY_DSN=dsn), tmp)
                self.assertEqual(result.returncode, 6, result.stderr)
                self.assertEqual(redirect.requests, ['/api/4500000000000002/envelope/'])
                self.assertEqual(trap.requests, [])
                self.assertNotIn(KEY, result.stderr)

    @skip_without_sdk
    def test_a_class_the_collector_would_delete_is_sent_as_other(self):
        code = textwrap.dedent(f'''
            import subprocess, sys
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            def main():
                raise subprocess.TimeoutExpired(['x'], 1)
            try:
                tf2_sentry.run('other-test', main)
            except subprocess.TimeoutExpired:
                sys.exit(5)
        ''')
        with tempfile.TemporaryDirectory() as tmp:
            result = child(code, base_env(TF2_SENTRY_OTLP_TRACES_URL=self.collector), tmp)
        self.assertEqual(result.returncode, 5, result.stderr)
        _, span_bodies = self.received()
        [(_, _, span)] = [found for body in span_bodies for found in self.spans(body)]
        self.assertEqual(span.status.code, 2)
        self.assertEqual({a.key: a.value.string_value for a in span.attributes},
                         {'tf2.job': 'other-test', 'error.type': '_OTHER'})

    @skip_without_sdk
    def test_caught_failures_are_reported_once_each_and_capped(self):
        code = textwrap.dedent(f'''
            import errno, subprocess, sys
            from concurrent.futures import ThreadPoolExecutor
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            MARK = ' '.join(sys.argv[1:])
            print('outside run:', tf2_sentry.report(KeyError(MARK)))
            def missing():
                try:
                    open('/nonexistent/' + MARK)
                except OSError as exc:
                    return tf2_sentry.report(exc)
            def main():
                sent = []
                for _ in range(10):  # one failing demo after another, all the same failure
                    try:
                        subprocess.run([sys.executable, '-c', 'import sys; sys.exit(3)', MARK], check=True)
                    except subprocess.CalledProcessError as exc:
                        sent.append(tf2_sentry.report(exc))
                with ThreadPoolExecutor(max_workers=2) as pool:  # a dispatcher's worker thread
                    sent.append(pool.submit(missing).result())
                for kind in (KeyError, ValueError, IndexError, TypeError, LookupError, ArithmeticError):
                    sent.append(tf2_sentry.report(kind(MARK)))
                print('sent:', sent.count(True))
                return 1
            tf2_sentry.run('report-test', lambda: sys.exit(main()))
        ''')
        with tempfile.TemporaryDirectory() as tmp:
            result = child(code, base_env(SENTRY_DSN=self.dsn, TF2_SENTRY_OTLP_TRACES_URL=self.collector), tmp, MARKERS)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('outside run: False', result.stdout)
        self.assertIn(f'sent: {tf2_sentry.REPORT_LIMIT}', result.stdout)
        envelopes, span_bodies = self.received()
        events = [self.items(envelope)[1][0][1] for envelope in envelopes]
        self.assertEqual(len(events), tf2_sentry.REPORT_LIMIT)
        tags = [event['tags'] for event in events]
        self.assertIn({'tool': 'report-test', 'error.class': 'CalledProcessError', 'exit.code': '3'}, tags)
        self.assertIn({'tool': 'report-test', 'error.class': 'FileNotFoundError', 'error.code': 'ENOENT'}, tags)
        self.assertNotIn('ExitStatus', [t['error.class'] for t in tags])  # the reports already say why
        for event in events:
            mechanism = event['exception']['values'][-1]['mechanism']
            self.assertEqual((mechanism['type'], mechanism['handled']), ('tf2', True))
        spans = [found for body in span_bodies for found in self.spans(body)]
        self.assertEqual([(found[2].name, found[2].status.code) for found in spans], [('tf2.job', 2)])

    @skip_without_sdk
    def test_every_entry_point_reports_through_the_helper(self):
        # The real files, run with no arguments: argparse exits 2 inside run, so each sends one event.
        site = os.environ.get('TF2_SENTRY_SITE') or str(HERE / 'site')
        path = os.pathsep.join([str(HERE), str(ROOT / 'extractor/tools')])
        for entry, slug in ENTRY_POINTS.items():
            self.server.requests.clear()
            with self.subTest(entry=entry):
                result = subprocess.run([sys.executable, str(ROOT / entry)], capture_output=True, text=True, timeout=60,
                                        stdin=subprocess.DEVNULL, cwd=ROOT,
                                        env=base_env(SENTRY_DSN=self.dsn, TF2_SENTRY_SITE=site, PYTHONPATH=path))
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertNotIn('tf2_sentry:', result.stderr)
                envelopes, _ = self.received()
                self.assertEqual(len(envelopes), 1)
                self.assertEqual(self.items(envelopes[0])[1][0][1]['tags'],
                                 {'tool': slug, 'error.class': 'ExitStatus', 'exit.code': '2'})

    @skip_without_sdk
    def test_every_entry_point_reports_its_span_on_the_collector_route(self):
        # The real files with a URL and no DSN, as the nightly pods and the audit worker run them:
        # argparse exits 2 inside run, so each sends one ERROR span and no envelope. The helper's
        # port is patched in the child only, as in PORT_PREAMBLE; with neither variable nothing is sent.
        site = os.environ.get('TF2_SENTRY_SITE') or str(HERE / 'site')
        path = os.pathsep.join([str(HERE), str(ROOT / 'extractor/tools')])
        for entry, slug in ENTRY_POINTS.items():
            for armed in (True, False):
                self.server.requests.clear()
                with self.subTest(entry=entry, armed=armed):
                    target = ROOT / entry  # a script's own directory leads sys.path, which run_path does not do
                    script = PORT_PREAMBLE + (f"sys.path.insert(0, {str(target.parent)!r}); import runpy; "
                                              f"runpy.run_path({str(target)!r}, run_name='__main__')")
                    env = base_env(TF2_SENTRY_SITE=site, PYTHONPATH=path, **(
                        {'TF2_SENTRY_OTLP_TRACES_URL': self.collector} if armed else {}))
                    result = subprocess.run([sys.executable, '-c', script], capture_output=True, text=True,
                                            timeout=60, stdin=subprocess.DEVNULL, cwd=ROOT, env=env)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertNotIn('tf2_sentry:', result.stderr)
                    envelopes, span_bodies = self.received()
                    self.assertEqual(envelopes, [])
                    spans = [found for body in span_bodies for found in self.spans(body)]
                    if not armed:
                        self.assertEqual(spans, [])
                        continue
                    self.assertEqual([(found[0]['service.name'], found[2].name, found[2].status.code,
                                       {a.key: a.value.string_value for a in found[2].attributes}) for found in spans],
                                     [('tf2-' + slug, 'tf2.job', 2, {'tf2.job': slug, 'error.type': 'SystemExit'})])

    @skip_without_sdk
    def test_an_unreachable_relay_and_collector_do_not_change_the_outcome(self):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            closed = probe.getsockname()[1]
        code = textwrap.dedent(f'''
            import sys
            sys.path.insert(0, {str(HERE)!r})
            import tf2_sentry
            def main():
                raise RuntimeError('boom')
            tf2_sentry.run('closed-test', main)
        ''')
        with tempfile.TemporaryDirectory() as tmp:
            began = time.monotonic()
            result = child(code, base_env(SENTRY_DSN=f'http://{KEY}@127.0.0.1:{closed}/4500000000000002',
                                          TF2_SENTRY_OTLP_TRACES_URL=f'http://127.0.0.1:{closed}/v1/traces',
                                          TF2_TEST_COLLECTOR_PORT=str(closed)), tmp)
            elapsed = time.monotonic() - began
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stderr.rstrip().endswith('RuntimeError: boom'), result.stderr)
        self.assertNotIn('tf2_sentry:', result.stderr)
        self.assertLess(elapsed, 15)


class FakeSdk:
    """Stands in for sentry_sdk: capture and flush take longer than the tool's alarm."""

    def __init__(self):
        self.finished = []

    def capture_event(self, event, hint=None):
        time.sleep(0.4)
        self.finished.append('capture')

    def flush(self, timeout=None):
        time.sleep(0.4)
        self.finished.append('flush')


class Deadline(Exception):
    pass


@unittest.skipUnless(hasattr(__import__('signal'), 'pthread_sigmask'), 'POSIX signal masks')
class Alarm(unittest.TestCase):
    def setUp(self):
        import signal
        self.signal = signal
        previous = signal.signal(signal.SIGALRM, self.deadline)
        self.addCleanup(signal.signal, signal.SIGALRM, previous)
        self.addCleanup(signal.setitimer, signal.ITIMER_REAL, 0)

    @staticmethod
    def deadline(signum, frame):
        raise Deadline()

    def test_a_deadline_during_flush_reaches_the_tool(self):
        sdk = FakeSdk()
        session = tf2_sentry.Session(sdk, None, 'alarm-test')
        self.signal.setitimer(self.signal.ITIMER_REAL, 0.1)
        with self.assertRaises(Deadline):
            session.close()
        self.assertEqual(sdk.finished, ['flush'])  # held until the flush ended, then delivered

    def test_a_deadline_during_capture_reaches_the_tool(self):
        sdk = FakeSdk()
        session = tf2_sentry.Session(sdk, None, 'alarm-test')
        with mock.patch.dict(sys.modules, {'sentry_sdk.utils': mock.Mock(
                event_from_exception=lambda exc, mechanism: ({'exception': {}}, {}))}):
            self.signal.setitimer(self.signal.ITIMER_REAL, 0.1)
            with self.assertRaises(Deadline):
                session.report(KeyError(STEAM2))
        self.assertEqual(sdk.finished, ['capture'])


class Startup(unittest.TestCase):
    def test_a_start_failure_still_runs_main(self):
        with mock.patch.object(tf2_sentry, 'start', side_effect=RuntimeError('broken')), \
                mock.patch('sys.stderr', new_callable=io.StringIO) as stderr:
            self.assertEqual(tf2_sentry.run('start-test', lambda value: value + 1, 41), 42)
        self.assertEqual(stderr.getvalue(), 'tf2_sentry: telemetry did not start; telemetry off\n')

    def test_an_sdk_that_fails_to_import_is_a_no_op(self):
        with mock.patch.dict(os.environ, {'SENTRY_DSN': f'http://{KEY}@127.0.0.1:9/4500000000000002'}), \
                mock.patch.object(tf2_sentry, '_import_sdk', side_effect=SyntaxError('old python')), \
                mock.patch('sys.stderr', new_callable=io.StringIO) as stderr:
            self.assertEqual(tf2_sentry.run('start-test', lambda: 'ran'), 'ran')
        self.assertEqual(stderr.getvalue(), 'tf2_sentry: sentry_sdk did not import; telemetry off\n')

if __name__ == '__main__':
    unittest.main()

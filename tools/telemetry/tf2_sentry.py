"""Sentry errors and OpenTelemetry traces for the archive's Python tools and workers.

Off unless ``SENTRY_DSN`` is a key of the personal TF2 archive project, or
``TF2_SENTRY_OTLP_TRACES_URL`` is the dedicated tf2 collector (spans only, no
error events). With neither, an invalid DSN or URL, or no SDK, ``run`` calls the
tool's ``main`` and nothing else: nothing is imported. Telemetry never changes a tool's result or
exit status.

What leaves the process is rebuilt from allowlists, never filtered from what the
SDK collected:

- An error event keeps exception class names, frames (module, function, line,
  file basename), the tool slug, the exit code of a failed subprocess or a
  SystemExit, an errno name, and the trace identity. No identifier may hold a
  run of seven or more digits, the shape of a SteamID64. A tool that exits with
  a nonzero status (``sys.exit(1)``, ``return 1`` passed to ``sys.exit`` inside
  ``run``) is reported as ``ExitStatus`` chained from that SystemExit, unless
  the run already handed a caught failure to ``report``. Never an exception
  message, a note, a frame variable, a source line, an argument, the
  environment, a path, a host name, a log record or a breadcrumb.
- A span keeps a fixed name, the tool slug (``tf2.job``), the error class (or
  ``_OTHER`` when the collector's pattern would delete it), its status code and
  timing. Never a status description, an event, a link or a trace
  state. Spans go only to the dedicated collector named by ``TF2_SENTRY_OTLP_TRACES_URL``, which must be
  exactly ``http://<COLLECTOR_HOSTS entry>:4320/v1/traces``; with no URL there is
  no tracer provider at all. The collector holds the Sentry key and its allowlist
  forwards the span, so a sender on that route needs no ``SENTRY_DSN``: with a URL
  and no DSN the run sends spans only, and the Sentry SDK is never imported.
- Nothing is sent anywhere but the DSN and that collector: Spotlight, debug
  output, proxies and the OTLP exporter's environment settings are pinned off,
  and neither route follows a redirect (the SDK's transport sends with
  ``redirect=False``; the OTLP exporter never follows one).
  ``SENTRY_DSN`` and the collector URL are removed from the environment once read,
  so child processes never inherit the key or the route.

Environment:
  SENTRY_DSN                  https key at the personal ingest host, or a
                              loopback relay http://<key>@127.0.0.1:<port>/<project>
  SENTRY_RELEASE              40-hex git revision (optional)
  SENTRY_ENVIRONMENT          defaults to production
  TF2_SENTRY_OTLP_TRACES_URL  http://<COLLECTOR_HOSTS entry>:4320/v1/traces (optional; works without a DSN)
  TF2_SENTRY_SITE             where the SDK wheels are; defaults to ./site beside this file

Stdlib only at import time. Entry points import this module behind a guard, so a
deployment that copies only the entry point keeps working without telemetry.
"""

from __future__ import annotations

import errno
import os
import re
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import urlsplit

PROJECT_ID = '4500000000000002'
INGEST_HOST = 'o4500000000000001.ingest.us.sentry.io'
FLUSH_SECONDS = 2.0
# Exact tokens: the collector's span-name allowlist takes letters, digits, _ . and - only, no space.
SPAN_NAME = 'tf2.job'
OTHER_SPAN_NAME = 'tf2.step'

TOOL = re.compile(r'[a-z][a-z0-9-]{0,39}')
_KEY = re.compile(r'[a-f0-9]{32}')
_RELEASE = re.compile(r'[a-f0-9]{40}')
_ENVIRONMENT = re.compile(r'[a-z][a-z0-9-]{0,31}')
_CLASS = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,99}')
_MODULE = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,99}(?:\.[A-Za-z_][A-Za-z0-9_]{0,99}){0,15}')
_FUNCTION = re.compile(r'<[a-z]{1,20}>|[A-Za-z_][A-Za-z0-9_]{0,99}')
_BASENAME = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.py')
_SDK_VERSION = re.compile(r'[0-9A-Za-z.+-]{1,40}')
_HEX32 = re.compile(r'[a-f0-9]{32}')
_HEX16 = re.compile(r'[a-f0-9]{16}')
_GROUP_SOURCE = re.compile(r'exceptions\[[0-9]{1,4}\]')
_DIGIT_RUN = re.compile(r'[0-9]{7,}')  # a SteamID64 or an account number inside an identifier
_TIMESTAMP = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})?')
_MECHANISMS = frozenset({'generic', 'chained', 'tf2'})
_MAX_EXCEPTIONS = 10
_MAX_FRAMES = 60
REPORT_LIMIT = 5  # caught failures sent per process; the client key's rate limit caps across runs

# The dedicated collector. These addresses and the Sentry project above are examples: set your own.
# Use literal IP addresses, never DNS names. The port is fixed.
COLLECTOR_HOSTS = frozenset({
    '10.96.0.43',
    '127.0.0.1',
})
COLLECTOR_PORT = 4320

# Read by sentry-sdk or the OTLP exporter from the environment. Each could send data
# somewhere else or add values to what is sent, so none reaches either library.
_SENTRY_ENVIRONMENT_INPUTS = ('SENTRY_TRACE', 'SENTRY_BAGGAGE', 'SENTRY_SPOTLIGHT', 'SENTRY_DEBUG',
                             'SENTRY_PRINT_ENVELOPES')  # the last wraps the transport in a printer that logs every envelope
_OTLP_ENVIRONMENT_PREFIXES = ('OTEL_EXPORTER_OTLP_', 'OTEL_PYTHON_EXPORTER_OTLP_')


def _notice(text: str, effect: str = 'telemetry off') -> None:
    """One fixed line on stderr. Never a value from the environment or the error."""
    try:
        print(f'tf2_sentry: {text}; {effect}', file=sys.stderr, flush=True)
    except Exception:
        pass


def _identifier(pattern: re.Pattern, value: object) -> bool:
    """A code identifier of the allowed shape that cannot carry a SteamID64-shaped number."""
    return isinstance(value, str) and pattern.fullmatch(value) is not None and _DIGIT_RUN.search(value) is None


# The collector's error.type pattern (the collector config, tf2_sentry_collector_span_attributes):
# a bare class name with one of these endings. The collector deletes any other value, so the
# helper sends ``_OTHER`` instead and the span still says that it failed.
_SPAN_ERROR_TYPE = re.compile(r'[A-Z][A-Za-z0-9]{0,62}(?:Error|Exception|Exit|Interrupt|Timeout|Warning|Iteration)')


def span_error_type(value: object) -> str:
    """The class name when the collector keeps it, else ``_OTHER``."""
    return value if _identifier(_SPAN_ERROR_TYPE, value) else '_OTHER'


def valid_dsn(value: str) -> bool:
    """A public key of the TF2 archive project: the personal ingest host or the loopback relay."""
    if not value or any(c.isspace() or c == '\\' for c in value):
        return False
    try:
        u = urlsplit(value)
        port = u.port
    except ValueError:
        return False
    if u.password is not None or u.query or u.fragment or not _KEY.fullmatch(u.username or ''):
        return False
    if u.path != '/' + PROJECT_ID:
        return False
    if u.scheme == 'https':
        return u.hostname == INGEST_HOST and port is None
    return u.scheme == 'http' and u.hostname == '127.0.0.1' and port is not None and 0 < port < 65536


def valid_collector(value: str) -> bool:
    """The dedicated tf2 collector's OTLP/HTTP traces URL: http, a pinned host, its one port."""
    if not value or any(c.isspace() or c == '\\' for c in value):
        return False
    try:
        u = urlsplit(value)
        port = u.port
    except ValueError:
        return False
    if u.scheme != 'http' or u.username or u.password or u.query or u.fragment:
        return False
    if u.path != '/v1/traces' or u.hostname not in COLLECTOR_HOSTS:
        return False
    return port == COLLECTOR_PORT


def _chain(exc: BaseException | None):
    seen = set()
    while exc is not None and id(exc) not in seen and len(seen) < _MAX_EXCEPTIONS:
        seen.add(id(exc))
        yield exc
        exc = exc.__cause__ or (None if exc.__suppress_context__ else exc.__context__)


class ExitStatus(Exception):
    """A nonzero exit status from inside ``run``. It has no message; the status is its ``exit.code`` tag."""

    def __init__(self, code: int):
        super().__init__()
        self.code = code


def exit_status(code) -> int:
    """The process exit status ``SystemExit(code)`` produces."""
    if code is None:
        return 0
    if isinstance(code, int) and not isinstance(code, bool):
        return code
    return 1


def failure_codes(exc: BaseException | None) -> dict[str, str]:
    """Integer exit codes and errno names from the exception chain: fixed shapes only."""
    codes: dict[str, str] = {}
    for item in _chain(exc):
        if 'exit.code' not in codes:
            code = getattr(item, 'returncode', None) if isinstance(item, subprocess.CalledProcessError) else (
                item.code if isinstance(item, (SystemExit, ExitStatus)) else None)
            if isinstance(code, int) and not isinstance(code, bool) and -255 <= code <= 255:
                codes['exit.code'] = str(code)
        if 'error.code' not in codes and isinstance(item, OSError):
            name = errno.errorcode.get(item.errno) if isinstance(item.errno, int) else None
            if name:
                codes['error.code'] = name
    return codes


def _external_roots() -> tuple[str, ...]:
    import sysconfig
    roots = {sys.prefix, sys.base_prefix, sys.exec_prefix, os.environ.get('TF2_SENTRY_SITE') or '',
             str(Path(__file__).resolve().with_name('site'))}
    for name in ('stdlib', 'platstdlib', 'purelib', 'platlib'):
        try:
            roots.add(sysconfig.get_paths()[name])
        except (KeyError, OSError):
            pass
    return tuple(sorted({os.path.realpath(root) + os.sep for root in roots if root}))


_OWN_MODULES = ('tf2_sentry', 'sentry_sdk', 'opentelemetry')


def _frame(frame: dict, external: tuple[str, ...]) -> dict | None:
    module, function, lineno = frame.get('module'), frame.get('function'), frame.get('lineno')
    if isinstance(module, str) and module.split('.')[0] in _OWN_MODULES:
        return None
    path = frame.get('abs_path')
    path = os.path.realpath(path) if isinstance(path, str) and path else ''
    out: dict = {'in_app': bool(path) and not path.startswith(external)}
    if _identifier(_MODULE, module):
        out['module'] = module
    if _identifier(_FUNCTION, function):
        out['function'] = function
    if isinstance(lineno, int) and not isinstance(lineno, bool) and 0 < lineno < 10**7:
        out['lineno'] = lineno
    for key in ('filename', 'abs_path'):
        raw = frame.get(key)
        base = raw.replace('\\', '/').rsplit('/', 1)[-1] if isinstance(raw, str) else ''
        if _identifier(_BASENAME, base):
            out['filename'] = base
            break
    return out


def _mechanism(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    out: dict = {'type': raw.get('type') if raw.get('type') in _MECHANISMS else 'generic',
                 'handled': raw.get('handled') is True}
    for key in ('exception_id', 'parent_id'):
        value = raw.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < 1000:
            out[key] = value
    source = raw.get('source')
    if source in ('__cause__', '__context__') or (isinstance(source, str) and _GROUP_SOURCE.fullmatch(source)):
        out['source'] = source
    if raw.get('is_exception_group') is True:
        out['is_exception_group'] = True
    return out


def _timestamp(value: object):
    """The SDK's own event time (a datetime), or an ISO-8601 string or epoch number of that shape."""
    import datetime
    if isinstance(value, datetime.datetime):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 < value < 10**11:
        return value
    if isinstance(value, str) and _TIMESTAMP.fullmatch(value):
        return value
    return None


def rebuild_event(event: dict, hint: dict | None, tool: str, release: str | None, environment: str) -> dict | None:
    """The whole outgoing error event, built from allowlisted fields. Non-exception events are dropped."""
    raw = (event.get('exception') or {}).get('values') if isinstance(event.get('exception'), dict) else None
    if not raw or not isinstance(raw, list):
        return None
    values = []
    external = _external_roots()
    for exception in raw[-_MAX_EXCEPTIONS:]:
        exception = exception if isinstance(exception, dict) else {}
        kind = exception.get('type')
        kind = kind if _identifier(_CLASS, kind) else 'Exception'
        stack = exception.get('stacktrace') if isinstance(exception.get('stacktrace'), dict) else {}
        frames = [f for f in (_frame(f, external) for f in (stack.get('frames') or [])[-_MAX_FRAMES:]
                              if isinstance(f, dict)) if f]
        value: dict = {'type': kind, 'value': kind}
        if frames:
            value['stacktrace'] = {'frames': frames}
        mechanism = _mechanism(exception.get('mechanism'))
        if mechanism:
            value['mechanism'] = mechanism
        values.append(value)
    error_class = values[-1]['type']
    exc_info = (hint or {}).get('exc_info')
    original = exc_info[1] if isinstance(exc_info, tuple) and len(exc_info) == 3 else None
    codes = failure_codes(original if isinstance(original, BaseException) else None)
    tags = {'tool': tool, 'error.class': error_class, **codes}
    out: dict = {
        'event_id': event.get('event_id') if isinstance(event.get('event_id'), str) and _HEX32.fullmatch(event['event_id']) else None,
        'timestamp': _timestamp(event.get('timestamp')),
        'platform': 'python',
        'level': 'error',
        'environment': environment,
        'transaction': tool,
        'tags': tags,
        'fingerprint': ['tf2-python', tool, error_class, codes.get('exit.code') or codes.get('error.code') or '-'],
        'exception': {'values': values},
    }
    for key in ('event_id', 'timestamp'):
        if out[key] is None:
            del out[key]
    if release:
        out['release'] = release
    sdk = event.get('sdk')
    if isinstance(sdk, dict) and isinstance(sdk.get('name'), str) and isinstance(sdk.get('version'), str) \
            and _identifier(_MODULE, sdk['name']) and _identifier(_SDK_VERSION, sdk['version']):
        out['sdk'] = {'name': sdk['name'], 'version': sdk['version']}
    trace = (event.get('contexts') or {}).get('trace') if isinstance(event.get('contexts'), dict) else None
    if isinstance(trace, dict) and _HEX32.fullmatch(str(trace.get('trace_id'))) and _HEX16.fullmatch(str(trace.get('span_id'))):
        out['contexts'] = {'trace': {'trace_id': trace['trace_id'], 'span_id': trace['span_id']}}
    return out


def _drop(*_args):
    return None


def _add_site() -> bool:
    """Put the SDK site last on ``sys.path``, so an image's own libraries win. False if there is none."""
    site = os.environ.get('TF2_SENTRY_SITE') or str(Path(__file__).resolve().with_name('site'))
    if not os.path.isdir(site):
        return False
    if site not in sys.path:
        sys.path.append(site)
    return True


def _import_sdk():
    try:
        import sentry_sdk
    except ImportError:
        if not _add_site():
            raise
        import sentry_sdk
    return sentry_sdk


def _no_redirect_transport():
    """The SDK's own urllib3 transport, except that a 3xx answer is final and never followed.

    urllib3's PoolManager follows redirects by default, re-sending the envelope (and its
    X-Sentry-Auth key) to whatever host a Location names. With ``redirect=False`` the 3xx
    is the response: the SDK drops the event as a failed send, and nothing reaches any host
    but the DSN's. Built after the SDK imports, so this module stays stdlib-only.
    """
    from sentry_sdk.transport import HttpTransport

    class NoRedirectTransport(HttpTransport):
        def _request(self, method, endpoint_type, body, headers):
            return self._pool.request(method, self._auth.get_api_url(endpoint_type), body=body, headers=headers,
                                      redirect=False)

    return NoRedirectTransport


class _alarm_deferred:
    """Hold SIGALRM while the SDK captures or flushes, so a tool's deadline is never swallowed.

    The signal stays pending and the tool's own handler runs as soon as the block ends,
    outside any ``except`` here. Without POSIX signal masks this does nothing.
    """

    def __enter__(self):
        self._blocked = False
        try:
            import signal
            if signal.SIGALRM not in signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM}):
                self._blocked = True
        except (AttributeError, ImportError, OSError, ValueError):
            pass
        return self

    def __exit__(self, *_exc):
        if self._blocked:
            import signal
            signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
        return False


class _environment_hidden:
    """Remove environment variables while a library reads its configuration, then put them back."""

    def __init__(self, prefixes: tuple[str, ...]):
        self._prefixes = prefixes

    def __enter__(self):
        self._saved = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith(self._prefixes)}
        return self

    def __exit__(self, *_exc):
        os.environ.update(self._saved)
        return False


class _Tracing:
    """One tracer provider whose exporter rebuilds every span from the allowlist."""

    def __init__(self, url: str, tool: str, release: str | None, environment: str):
        import requests
        from opentelemetry import trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter
        from opentelemetry.sdk.trace.sampling import ALWAYS_ON
        from opentelemetry.sdk.util.instrumentation import InstrumentationScope
        from opentelemetry.sdk.version import __version__ as otel_version
        from opentelemetry.trace import SpanContext, Status, StatusCode, TraceState

        attributes = {
            'service.name': 'tf2-' + tool,
            'deployment.environment.name': environment,
            'telemetry.sdk.name': 'opentelemetry',
            'telemetry.sdk.language': 'python',
            'telemetry.sdk.version': otel_version,
        }
        if release:
            attributes['service.version'] = release
        resource = Resource(attributes)  # not Resource.create: no OTEL_RESOURCE_ATTRIBUTES, no detectors
        scope = InstrumentationScope('tf2_sentry')

        def context(value):
            if value is None:
                return None
            return SpanContext(value.trace_id, value.span_id, value.is_remote, value.trace_flags, TraceState())

        def rebuild(span):
            attrs = {}
            slug, error_type = span.attributes.get('tf2.job'), span.attributes.get('error.type')
            if isinstance(slug, str) and TOOL.fullmatch(slug):
                attrs['tf2.job'] = slug
            if error_type is not None:
                attrs['error.type'] = span_error_type(error_type)
            return ReadableSpan(
                name=span.name if span.name == SPAN_NAME else OTHER_SPAN_NAME,
                context=context(span.context), parent=context(span.parent), resource=resource,
                attributes=attrs, events=(), links=(), kind=span.kind,
                status=Status(span.status.status_code if span.status.status_code == StatusCode.ERROR else StatusCode.UNSET),
                start_time=span.start_time, end_time=span.end_time, instrumentation_scope=scope)

        class AllowlistExporter(SpanExporter):
            def __init__(self, inner):
                self._inner = inner

            def export(self, spans):
                return self._inner.export([rebuild(span) for span in spans])

            def shutdown(self):
                self._inner.shutdown()

            def force_flush(self, timeout_millis: int = 30000) -> bool:
                return self._inner.force_flush(timeout_millis)

        # A session that ignores proxy, netrc and CA settings from the environment, and an
        # exporter that never sees OTEL_EXPORTER_OTLP_* (headers, endpoint, certificates,
        # credential-provider plug-ins): the request goes to the pinned URL only.
        session = requests.Session()
        session.trust_env = False
        with _environment_hidden(_OTLP_ENVIRONMENT_PREFIXES):
            exporter = OTLPSpanExporter(endpoint=url, timeout=FLUSH_SECONDS, session=session)
        self.provider = TracerProvider(resource=resource, sampler=ALWAYS_ON, shutdown_on_exit=False)
        self.provider.add_span_processor(BatchSpanProcessor(AllowlistExporter(exporter)))
        trace.set_tracer_provider(self.provider)
        self.tracer = trace.get_tracer('tf2_sentry')
        self.error = Status(StatusCode.ERROR)

    def close(self) -> None:
        try:
            self.provider.force_flush(int(FLUSH_SECONDS * 1000))
        finally:
            self.provider.shutdown()


class Session:
    def __init__(self, sdk, tracing: _Tracing | None, tool: str):
        # ``sdk`` is None on the collector-only route: spans go out, error events do not.
        self._sdk, self._tracing, self._tool = sdk, tracing, tool
        self._span = None
        self._lock = threading.Lock()
        self._sent: set[tuple[str, ...]] = set()

    def _capture(self, exc: BaseException, handled: bool) -> None:
        if self._sdk is None:
            return
        with _alarm_deferred():
            try:
                from sentry_sdk.utils import event_from_exception
                event, hint = event_from_exception(exc, mechanism={'type': 'tf2', 'handled': handled})
                self._sdk.capture_event(event, hint=hint)
            except Exception:
                pass

    def _mark(self, exc: BaseException, span) -> None:
        try:
            if span is not None:
                span.set_status(self._tracing.error)
                # rebuild() sends _OTHER for a class name the collector's pattern would delete.
                span.set_attribute('error.type', 'SystemExit' if isinstance(exc, ExitStatus) else type(exc).__name__)
        except Exception:
            pass

    def report(self, exc: BaseException) -> bool:
        """Send a failure the tool caught and handled. One per class and code, at most REPORT_LIMIT."""
        codes = failure_codes(exc)
        key = (type(exc).__name__, codes.get('exit.code', ''), codes.get('error.code', ''))
        with self._lock:
            if key in self._sent or len(self._sent) >= REPORT_LIMIT:
                return False
            self._sent.add(key)
        self._mark(exc, self._span)
        self._capture(exc, handled=True)
        return self._sdk is not None

    def call(self, main, args, kwargs):
        if self._tracing is None:
            return self._call(main, args, kwargs)
        with self._tracing.tracer.start_as_current_span(
                SPAN_NAME, attributes={'tf2.job': self._tool}, record_exception=False,
                set_status_on_exception=False) as span:
            self._span = span
            try:
                return self._call(main, args, kwargs)
            finally:
                self._span = None

    def _call(self, main, args, kwargs):
        try:
            return main(*args, **kwargs)
        except SystemExit as exc:
            status = exit_status(exc.code)
            if status:
                try:
                    raise ExitStatus(status) from exc
                except ExitStatus as failure:
                    self._mark(failure, self._span)
                    with self._lock:
                        reported = bool(self._sent)
                    if not reported:  # the caught failure already says why the run failed
                        self._capture(failure, handled=False)
            raise
        except Exception as exc:
            self._mark(exc, self._span)
            self._capture(exc, handled=False)
            raise

    def close(self) -> None:
        with _alarm_deferred():
            try:
                if self._sdk is not None:
                    self._sdk.flush(timeout=FLUSH_SECONDS)
            except Exception:
                pass
            if self._tracing is not None:
                try:
                    self._tracing.close()
                except Exception:
                    pass


_SESSION: Session | None = None  # the running session; a module global so worker threads see it


def report(exc: BaseException) -> bool:
    """Report a failure the tool caught and handled itself, such as one failed item in a batch.

    It does nothing outside ``run`` or with telemetry off, never raises, and sends at most
    one event per exception class and exit code and REPORT_LIMIT in all. A run that
    reported something does not also report its final nonzero exit status.
    """
    session = _SESSION
    if session is None or not isinstance(exc, BaseException):
        return False
    try:
        return session.report(exc)
    except Exception:
        return False


def start(tool: str) -> Session | None:
    """Start telemetry for this process, or return None and leave the SDK unimported.

    A DSN starts error reporting (and spans, with a collector URL). A collector URL alone
    starts spans only, with no Sentry SDK. Both are removed from the environment here.
    """
    if not isinstance(tool, str) or not TOOL.fullmatch(tool):
        raise ValueError('tool slug must match [a-z][a-z0-9-]{0,39}')
    # Children never inherit the key or the collector route: no worker this runs is meant to
    # report on its own, and a second run in this process is a plain no-op.
    dsn = os.environ.pop('SENTRY_DSN', '').strip()
    url = os.environ.pop('TF2_SENTRY_OTLP_TRACES_URL', '').strip()
    if not dsn and not url:
        return None
    if dsn and not valid_dsn(dsn):
        _notice('SENTRY_DSN is not a key of the TF2 archive project')
        return None
    if url and not valid_collector(url):
        _notice('TF2_SENTRY_OTLP_TRACES_URL is not the tf2 collector', 'tracing off')
        url = ''
        if not dsn:
            return None
    release = os.environ.get('SENTRY_RELEASE', '').strip()
    if release and not _RELEASE.fullmatch(release):
        _notice('SENTRY_RELEASE is not a 40-hex revision')
        return None
    environment = os.environ.get('SENTRY_ENVIRONMENT', '').strip() or 'production'
    if not _ENVIRONMENT.fullmatch(environment):
        _notice('SENTRY_ENVIRONMENT is malformed')
        return None
    for name in _SENTRY_ENVIRONMENT_INPUTS:  # read when the SDK imports, before init's options apply
        os.environ.pop(name, None)
    os.environ.setdefault('SENTRY_AGENT_HINTS', '0')  # the SDK's setup hint goes to stderr and names local paths
    sdk = None
    if dsn:
        try:
            sdk = _import_sdk()
        except ImportError:
            _notice('sentry_sdk is not installed')
            return None
        except Exception:
            _notice('sentry_sdk did not import')
            return None
    else:
        _add_site()  # the collector-only route needs OpenTelemetry, not the Sentry SDK

    tracing = None
    integrations = []
    if url:
        try:
            tracing = _Tracing(url, tool, release or None, environment)
            if sdk is not None:
                from sentry_sdk.integrations.otlp import OTLPIntegration
                integrations.append(OTLPIntegration(setup_otlp_traces_exporter=False, setup_propagator=False,
                                                    capture_exceptions=False))
        except Exception:
            tracing = None
            integrations = []
            _notice('OpenTelemetry did not import', 'tracing off')
    if sdk is None:
        return Session(None, tracing, tool) if tracing is not None else None

    def before_send(event, hint):
        try:
            return rebuild_event(event, hint, tool, release or None, environment)
        except Exception:
            return None

    try:
        sdk.init(
            dsn=dsn,
            transport=_no_redirect_transport(),
            release=release or None,
            environment=environment,
            server_name='tf2',
            default_integrations=False,
            auto_enabling_integrations=False,
            integrations=integrations,
            max_breadcrumbs=0,
            attach_stacktrace=False,
            send_client_reports=False,
            auto_session_tracking=False,
            trace_propagation_targets=[],
            shutdown_timeout=FLUSH_SECONDS,
            debug=False,
            spotlight=False,
            http_proxy='',
            https_proxy='',
            data_collection={
                'user_info': False,
                'cookies': {'mode': 'off'},
                'http_headers': {'request': {'mode': 'off'}},
                'http_bodies': [],
                'url_query_params': {'mode': 'off'},
                'graphql': {'document': False, 'variables': False},
                'gen_ai': {'inputs': False, 'outputs': False},
                'mcp': {'inputs': False, 'outputs': False},
                'database_query_data': False,
                'queues': False,
                'stack_frame_variables': False,
                'frame_context_lines': 0,
            },
            before_send=before_send,
            before_breadcrumb=_drop,
            before_send_log=_drop,
            before_send_metric=_drop,
            before_send_span=_drop,
            before_send_check_in=_drop,
        )
    except Exception:
        if tracing is not None:
            try:
                tracing.close()
            except Exception:
                pass
        _notice('the SDK did not start')
        return None
    return Session(sdk, tracing, tool)


def run(tool: str, main, *args, **kwargs):
    """Call ``main(*args, **kwargs)`` and return its result, reporting how it failed.

    An uncaught Exception is reported and re-raised unchanged, so the caller's
    own handler, traceback and exit status are what they were without telemetry.
    A SystemExit with a nonzero status is reported as ``ExitStatus`` and
    re-raised; a zero status and KeyboardInterrupt pass through unreported. A
    return value is never read: a tool whose ``main`` returns its status calls
    ``run(tool, lambda: sys.exit(main()))``. Inside ``main``, ``report(exc)``
    sends a failure the tool handles itself. If telemetry cannot start, ``main``
    still runs.
    """
    global _SESSION
    if not isinstance(tool, str) or not TOOL.fullmatch(tool):
        raise ValueError('tool slug must match [a-z][a-z0-9-]{0,39}')
    try:
        session = start(tool)
    except Exception:
        _notice('telemetry did not start')
        session = None
    if session is None:
        return main(*args, **kwargs)
    _SESSION = session
    try:
        return session.call(main, args, kwargs)
    finally:
        _SESSION = None
        session.close()

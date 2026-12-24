import type { BrowserOptions, ErrorEvent, StackFrame } from '@sentry/vue';
import type { BenchmarkContext } from '../../api/src/telemetry-benchmark';
import { requestOperation as operation, telemetryOperationNames } from '../../api/src/telemetry-routes.ts';
export { requestOperation as operation, propagationTargets } from '../../api/src/telemetry-routes.ts';

export function pageGroup(hash: string): string {
  if (hash.split('?')[0] === '#sessions') return 'Sessions';
  if (hash === '#players') return 'Players';
  if (hash.startsWith('#words/') || hash.startsWith('#speaker/')) return 'Speaker';
  if (hash.split('?')[0] === '#transcript') return 'Transcript';
  if (['#mememelder', '#remix'].includes(hash.split('?')[0])) return 'Mememelder';
  return 'Archive';
}

export function publicDsn(value: unknown): value is string {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && /^[a-f0-9]{32}$/i.test(u.username) && !u.password &&
      !u.search && !u.hash && /^\/(?:[a-z0-9_-]+\/)*[0-9]+$/i.test(u.pathname);
  } catch { return false; }
}

/** Only an operator-selected same-origin relay path; never a third-party URL. */
export function browserTunnel(value: unknown): string | undefined {
  return typeof value === 'string' && /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

const operations = new Set(['ui.archive.action', 'pageload', 'navigation', 'http.client', 'ui.archive.request', 'ui.webvital.lcp', 'ui.webvital.cls',
  'ui.interaction.click', 'ui.interaction.press', 'ui.interaction.hover', 'ui.interaction.drag']);
const pages = new Set(['Archive', 'Sessions', 'Players', 'Mememelder', 'Transcript', 'Speaker']);
const safeNames = new Set([...pages, ...telemetryOperationNames, 'screenplay.pdf', 'screenplay.csv', 'cart.zip', 'remix.generate']);

type WireSpan = Parameters<NonNullable<BrowserOptions['beforeSendSpan']>>[0];
export function safeSpan(span: WireSpan, page: string, release: string, benchmark?: BenchmarkContext): WireSpan {
  const raw = span.attributes;
  const op = typeof raw['sentry.op'] === 'string' && operations.has(raw['sentry.op']) ? raw['sentry.op'] : 'browser';
  const segment = raw['archive.page'] ?? raw['sentry.segment.name'];
  const pageAtStart = typeof segment === 'string' && pages.has(segment) ? segment : page;
  const attributes: WireSpan['attributes'] = {
    'sentry.op': op, 'sentry.segment.name': pageAtStart, 'sentry.environment': 'production', 'sentry.release': release,
  };
  if (benchmark) { attributes['benchmark.run'] = benchmark.run; attributes['benchmark.stage'] = benchmark.stage; }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value) &&
        (/^browser\.web_vital\.(cls|inp|lcp|fcp|ttfb)\.value$/.test(key) ||
         ['sentry.exclusive_time', 'http.response.status_code'].includes(key))) attributes[key] = value;
  }
  return {
    trace_id: span.trace_id, parent_span_id: span.parent_span_id, span_id: span.span_id,
    start_timestamp: span.start_timestamp, end_timestamp: span.end_timestamp,
    is_segment: span.is_segment, status: span.status,
    name: safeNames.has(span.name) ? span.name : requestName(raw['url.full'], raw['http.url']) ?? op, attributes,
  };
}

// Built-in and WebIDL DOMException names, plus the SDK's name for a rejection with a non-Error value.
// They are fixed vocabulary; any other name (an app or third-party class) is reported as "Error".
const errorClasses = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError',
  'URIError', 'AggregateError', 'NetworkError', 'DOMException', 'AbortError', 'TimeoutError', 'NotAllowedError',
  'NotSupportedError', 'NotFoundError', 'SecurityError', 'InvalidStateError', 'QuotaExceededError', 'DataCloneError',
  'EncodingError', 'UnhandledRejection']);
// The SDK's capture paths: window error, unhandled rejection, Vue error handler, and a linked cause.
const mechanisms = new Set(['auto.browser.global_handlers.onerror', 'auto.browser.global_handlers.onunhandledrejection',
  'auto.function.vue.error_handler', 'chained']);
const assetFile = /^\/assets\/[A-Za-z0-9_.-]+\.js$/;
function assetPath(filename: string | undefined, origin: string, assets: ReadonlySet<string>): string | undefined {
  try {
    const url = new URL(filename || '', origin);
    if (url.origin === origin && assets.has(url.pathname)) return url.pathname;
  } catch { /* Invalid or third-party source. */ }
}
/**
 * Where a stack came from, without its paths: our bundle, our origin's assets from another deploy, elsewhere,
 * or no frames. With no inventory (it failed, timed out or named another release) our origin's asset frames
 * cannot be told apart from another deploy's, so they are `unknown` rather than `stale`.
 */
function frameSource(frames: StackFrame[], origin: string, assets: ReadonlySet<string>): 'app' | 'stale' | 'unknown' | 'other' | 'none' {
  if (!frames.length) return 'none';
  if (frames.some(frame => assetPath(frame.filename, origin, assets))) return 'app';
  const siteAsset = frames.some(frame => {
    try { const url = new URL(frame.filename || '', origin); return url.origin === origin && assetFile.test(url.pathname); }
    catch { return false; }
  });
  if (!siteAsset) return 'other';
  return assets.size ? 'stale' : 'unknown';
}
function appFrame(frame: StackFrame, origin: string, assets: ReadonlySet<string>): StackFrame[] {
  const filename = assetPath(frame.filename, origin, assets);
  return filename ? [{ filename, lineno: frame.lineno, colno: frame.colno, in_app: true }] : [];
}

export function requestName(...urls: unknown[]): string | undefined {
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    try { const label = operation(new URL(raw, 'https://invalid.test').pathname); if (label) return label; } catch { /* Ignore. */ }
  }
}

export function safeError(event: ErrorEvent, page: string, release: string, origin: string, assets: ReadonlySet<string> = new Set()): ErrorEvent {
  const values = (event.exception?.values?.length ? event.exception.values : [{}]).map(exception => {
    const type = exception.type && errorClasses.has(exception.type) ? exception.type : 'Error';
    const frames = exception.stacktrace?.frames?.flatMap(frame => appFrame(frame, origin, assets));
    const mechanism = exception.mechanism;
    return { type, value: type, stacktrace: frames?.length ? { frames } : undefined,
      mechanism: mechanism ? { type: mechanisms.has(mechanism.type) ? mechanism.type : 'generic', handled: mechanism.handled === true,
        ...(Number.isSafeInteger(mechanism.exception_id) ? { exception_id: mechanism.exception_id } : {}),
        ...(Number.isSafeInteger(mechanism.parent_id) ? { parent_id: mechanism.parent_id } : {}),
        ...(mechanism.source === 'cause' ? { source: 'cause' } : {}),
        ...(typeof mechanism.is_exception_group === 'boolean' ? { is_exception_group: mechanism.is_exception_group } : {}),
      } : undefined };
  });
  const frameFiles = new Set(values.flatMap(exception => exception.stacktrace?.frames?.map(frame => frame.filename) ?? []));
  const images = event.debug_meta?.images?.flatMap(image => {
    if (image.type !== 'sourcemap' || !('code_file' in image) || !('debug_id' in image)) return [];
    const filename = assetPath(image.code_file, origin, assets);
    return filename && frameFiles.has(filename) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(image.debug_id)
      ? [{ type: 'sourcemap' as const, code_file: filename, debug_id: image.debug_id }] : [];
  });
  const rawFrames = (event.exception?.values ?? []).flatMap(exception => exception.stacktrace?.frames ?? []);
  return {
    type: undefined, event_id: event.event_id, timestamp: event.timestamp, platform: 'javascript', level: 'error',
    release, environment: 'production', transaction: page,
    tags: { 'error.frames': frameSource(rawFrames, origin, assets) },
    exception: { values },
    debug_meta: images?.length ? { images } : undefined,
  };
}

/**
 * `beforeSend` that waits for the asset inventory (bounded by its own fetch timeout) so an error
 * captured while it is still loading keeps its compiled frames. The page group is read at capture time.
 */
export function deferredSafeError(inventory: PromiseLike<ReadonlySet<string>>, page: () => string, release: string, origin: string) {
  return (event: ErrorEvent): Promise<ErrorEvent> => {
    const at = page();
    return Promise.resolve(inventory).then(assets => assets, () => new Set<string>())
      .then(assets => safeError(event, at, release, origin, assets));
  };
}

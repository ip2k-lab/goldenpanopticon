import { cartStreamTimingFields } from './cart-stream-timing.js';
import { paperFileKinds, paperPhases, paperTimingFields } from './paper-timing.js';
import type { ErrorEvent, NodeOptions, StackFrame } from '@sentry/node';

import { requestOperation, telemetryOperationNames } from './telemetry-routes.js';
import { benchmarkStage, type BenchmarkContext } from './telemetry-benchmark.js';
import { publicError } from './error-response.js';
export { requestOperation } from './telemetry-routes.js';
const classes = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError', 'URIError', 'AggregateError']);
const names = new Set(telemetryOperationNames);
export function publicDsn(value: unknown): value is string {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return false;
  try { const u = new URL(value); return u.protocol === 'https:' && /^[a-f0-9]{32}$/i.test(u.username) && !u.password && !u.search && !u.hash && /^\/(?:[a-z0-9_-]+\/)*[0-9]+$/i.test(u.pathname); }
  catch { return false; }
}
export function serverTunnel(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return undefined;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname) &&
      !u.username && !u.password && !u.search && !u.hash && u.pathname === '/envelope' ? u.href : undefined;
  } catch { return undefined; }
}
function appFrame(frame: StackFrame, sourceRoot: string, files: ReadonlySet<string>): StackFrame[] {
  const raw = frame.filename?.replace(/^file:\/\//, '');
  if (!raw?.startsWith(sourceRoot)) return [];
  const relative = raw.slice(sourceRoot.length);
  return files.has(relative) ? [{ filename: sourceRoot + relative, lineno: frame.lineno, colno: frame.colno, in_app: true }] : [];
}
const mediaCodes = new Set(['media_object_missing', 'media_integrity', 'media_store_denied', 'media_unavailable', 'media_busy']);
export type ErrorGroup = { label: string; tags: Record<string, string> };
/**
 * Fixed, non-identifying grouping for a server error, from the original exception's shape only:
 * the public status, a PostgreSQL SQLSTATE, a media broker code, and whether the failure is
 * expected (no published catalog). Never a message, query, path or value.
 */
export function errorGroup(error: unknown, fallbackClass: string): ErrorGroup {
  const shape = (error ?? {}) as { statusCode?: unknown; code?: unknown; severity?: unknown; expected?: unknown };
  const status = publicError(error ?? {}).status;
  const tags: Record<string, string> = { 'http.status': String(status) };
  let label = fallbackClass;
  if (typeof shape.statusCode === 'number' && typeof shape.code === 'string' && mediaCodes.has(shape.code)) {
    label = 'MediaBrokerError:' + shape.code;
    tags['media.error'] = shape.code;
  } else if (typeof shape.code === 'string' && /^[0-9A-Z]{5}$/.test(shape.code) && typeof shape.severity === 'string') {
    // node-postgres DatabaseError: the server's SQLSTATE (e.g. 42P01), never its message, detail or statement.
    label = 'PostgresError:' + shape.code;
    tags['db.sqlstate'] = shape.code;
  } else if (typeof shape.statusCode === 'number') label = 'HttpError:' + status;
  if (shape.expected === 'no_catalog') tags['error.expected'] = 'no_catalog';
  tags['error.group'] = label;
  return { label, tags };
}
export function safeServerError(event: ErrorEvent, release: string, sourceRoot: string, files: ReadonlySet<string>, original?: unknown): ErrorEvent {
  const values = (event.exception?.values?.length ? event.exception.values : [{}]).map(exception => {
    const type = classes.has(exception.type ?? '') ? exception.type! : 'Error';
    const frames = exception.stacktrace?.frames?.flatMap(frame => appFrame(frame, sourceRoot, files));
    const mechanism = exception.mechanism;
    return { type, value: type, stacktrace: frames?.length ? { frames } : undefined,
      mechanism: mechanism ? { type: mechanism.type === 'chained' ? 'chained' : 'generic', handled: mechanism.handled === true,
        ...(Number.isSafeInteger(mechanism.exception_id) ? { exception_id: mechanism.exception_id } : {}),
        ...(Number.isSafeInteger(mechanism.parent_id) ? { parent_id: mechanism.parent_id } : {}),
        ...(mechanism.source === 'cause' ? { source: 'cause' } : {}),
        ...(typeof mechanism.is_exception_group === 'boolean' ? { is_exception_group: mechanism.is_exception_group } : {}),
      } : undefined };
  });
  const frameFiles = new Set(values.flatMap(exception => exception.stacktrace?.frames?.map(frame => frame.filename) ?? []));
  const images = event.debug_meta?.images?.flatMap(image => {
    if (image.type !== 'sourcemap' || !('code_file' in image) || !('debug_id' in image)) return [];
    const path = image.code_file.replace(/^file:\/\//, '');
    return frameFiles.has(path) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(image.debug_id)
      ? [{ type: 'sourcemap' as const, code_file: path, debug_id: image.debug_id }] : [];
  });
  const trace = event.contexts?.trace;
  const safeTrace = trace && /^[a-f0-9]{32}$/.test(String(trace.trace_id)) && /^[a-f0-9]{16}$/.test(String(trace.span_id))
    ? { trace_id: trace.trace_id, span_id: trace.span_id } : undefined;
  const group = errorGroup(original, values.at(-1)?.type ?? 'Error');
  return { type: undefined, event_id: event.event_id, timestamp: event.timestamp, platform: 'node', level: 'error', release,
    environment: 'production', transaction: names.has(event.transaction ?? '') ? event.transaction : 'API request',
    tags: group.tags, fingerprint: ['{{ default }}', group.label],
    exception: { values },
    contexts: safeTrace ? { trace: safeTrace } : undefined, debug_meta: images?.length ? { images } : undefined };
}
type WireSpan = Parameters<NonNullable<NodeOptions['beforeSendSpan']>>[0];
/**
 * The span vocabulary, shared by `safeServerSpan` (which builds spans) and
 * `safeSerializedSpan` (which rebuilds them at the transport), so the two cannot drift.
 */
const dbVerbs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SET', 'SHOW', 'EXPLAIN'] as const;
const phaseNames: Record<string, readonly string[]> = {
  'screenplay.paper': paperPhases, 'serving.authority': ['serving.authority.read', 'serving.authority.wait'],
  'archive.export': ['cart.zip.stream'], 'archive.remix': ['remix.render'],
};
const spanNames: Record<string, ReadonlySet<string>> = {
  'http.server': new Set([...telemetryOperationNames, 'API request']),
  'api.internal': new Set(['API internal step']),
  'db.pool': new Set(['PostgreSQL pool acquisition']),
  'db.connection': new Set(['PostgreSQL connection']),
  'db.query': new Set(['PostgreSQL query', ...dbVerbs.map(verb => 'PostgreSQL ' + verb)]),
  ...Object.fromEntries(Object.entries(phaseNames).map(([op, list]) => [op, new Set(list)])),
};
const timingFields: Record<string, readonly string[]> = { 'archive.export': cartStreamTimingFields, 'screenplay.paper': paperTimingFields };
/** An own entry only: an op such as `constructor` or `__proto__` must not reach an inherited value. */
const own = <T>(table: Record<string, T>, key: unknown): T | undefined => typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined;
const milliseconds = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const httpStatus = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 100 && (value as number) <= 599;
const PROFILER_ID = /^[a-f0-9]{32}$/;

export function safeServerSpan(span: WireSpan, release: string, benchmark?: BenchmarkContext): WireSpan {
  const attrs = span.attributes;
  const label = requestOperation(attrs['http.route']) ?? requestOperation(attrs['url.path']) ?? requestOperation(attrs['url.full']);
  const database = attrs['sentry.op'] === 'db';
  const pool = database && span.name === 'pg-pool.connect';
  const connect = database && span.name === 'pg.connect';
  const verb = dbVerbs.find(name => name === attrs['db.operation.name']);
  const phase = own(phaseNames, attrs['sentry.op'])?.includes(span.name) === true;
  // Only real request spans are http.server; any other span gets its own op instead of inflating request counts.
  const request = attrs['sentry.op'] === 'http.server' || span.is_segment === true;
  const op = phase ? String(attrs['sentry.op']) : database ? (pool ? 'db.pool' : connect ? 'db.connection' : 'db.query') : request ? 'http.server' : 'api.internal';
  const attributes: WireSpan['attributes'] = { 'sentry.op': op, 'sentry.release': release, 'sentry.environment': 'production' };
  if (benchmark) { attributes['benchmark.run'] = benchmark.run; attributes['benchmark.stage'] = benchmark.stage; }
  for (const key of phase ? own(timingFields, op) ?? [] : []) if (milliseconds(attrs[key])) attributes[key] = attrs[key];
  if (op === 'screenplay.paper' && span.name === 'paper.file.open' && paperFileKinds.some(name => name === attrs['paper.file.kind'])) attributes['paper.file.kind'] = attrs['paper.file.kind'];
  const status = attrs['http.response.status_code'];
  if (httpStatus(status)) attributes['http.response.status_code'] = status;
  // Links the span to its profile chunk when this process profiles (trace lifecycle).
  const profiler = attrs['sentry.profiler_id'];
  if (typeof profiler === 'string' && PROFILER_ID.test(profiler)) attributes['sentry.profiler_id'] = profiler;
  return { trace_id: span.trace_id, span_id: span.span_id, parent_span_id: span.parent_span_id,
    start_timestamp: span.start_timestamp, end_timestamp: span.end_timestamp, is_segment: span.is_segment,
    status: span.status, name: phase ? span.name : pool ? 'PostgreSQL pool acquisition' : connect ? 'PostgreSQL connection' : database ? `PostgreSQL ${verb ?? 'query'}` : request ? label ?? 'API request' : 'API internal step', attributes };
}

/**
 * The span `beforeSendSpan` falls back to if the policy itself throws. The SDK
 * sends the raw span when the callback throws or returns a falsy value, so the
 * callback never does either: it returns this, built from ids and times only.
 */
export function minimalServerSpan(span: WireSpan, release: string): WireSpan {
  const request = span.is_segment === true;
  return { trace_id: span.trace_id, span_id: span.span_id, parent_span_id: span.parent_span_id,
    start_timestamp: span.start_timestamp, end_timestamp: span.end_timestamp, is_segment: span.is_segment, status: span.status,
    name: request ? 'API request' : 'API internal step',
    attributes: { 'sentry.op': request ? 'http.server' : 'api.internal', 'sentry.release': release, 'sentry.environment': 'production' } };
}

type Json = Record<string, unknown>;
type Typed = { value: string | number; type: 'string' | 'integer' | 'double' };
const typed = (value: string | number): Typed =>
  ({ value, type: typeof value === 'string' ? 'string' : Number.isInteger(value) ? 'integer' : 'double' });
const HEX16 = /^[a-f0-9]{16}$/;
const HEX32 = /^[a-f0-9]{32}$/;
const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
export type SpanGuardPolicy = { release: string; benchmarkRun?: string };

/**
 * Transport-side rebuild of one serialized (span v2) span, from the vocabulary
 * above. Runs on whatever the SDK serialized, including the raw span it sends
 * when `beforeSendSpan` throws or returns nothing. The span is dropped when its
 * ids, times, status, op or name fall outside the vocabulary; attributes are
 * rebuilt key by key, with the type derived from the kept value (no units, no links).
 */
export function safeSerializedSpan(raw: unknown, policy: SpanGuardPolicy): Json | undefined {
  const span = (raw ?? {}) as Json;
  const read = (key: string) => ((span.attributes as Json | undefined)?.[key] as Json | undefined)?.value;
  const op = read('sentry.op');
  const names = own(spanNames, op);
  if (typeof op !== 'string' || !names || typeof span.name !== 'string' || !names.has(span.name)) return undefined;
  if (typeof span.trace_id !== 'string' || !HEX32.test(span.trace_id) || typeof span.span_id !== 'string' || !HEX16.test(span.span_id)) return undefined;
  if (span.parent_span_id !== undefined && (typeof span.parent_span_id !== 'string' || !HEX16.test(span.parent_span_id))) return undefined;
  if (!timestamp(span.start_timestamp) || !timestamp(span.end_timestamp) || typeof span.is_segment !== 'boolean') return undefined;
  if (span.status !== 'ok' && span.status !== 'error') return undefined;
  const attributes: Record<string, Typed> = { 'sentry.op': typed(op), 'sentry.release': typed(policy.release), 'sentry.environment': typed('production') };
  const run = read('benchmark.run'), stage = benchmarkStage(read('benchmark.stage'));
  if (policy.benchmarkRun && run === policy.benchmarkRun && stage !== undefined) { attributes['benchmark.run'] = typed(run); attributes['benchmark.stage'] = typed(stage); }
  for (const key of own(phaseNames, op)?.includes(span.name) ? own(timingFields, op) ?? [] : []) { const ms = read(key); if (milliseconds(ms)) attributes[key] = typed(ms); }
  const kind = read('paper.file.kind');
  if (op === 'screenplay.paper' && span.name === 'paper.file.open' && paperFileKinds.some(name => name === kind)) attributes['paper.file.kind'] = typed(kind as string);
  const status = read('http.response.status_code');
  if (httpStatus(status)) attributes['http.response.status_code'] = typed(status);
  const profiler = read('sentry.profiler_id');
  if (typeof profiler === 'string' && PROFILER_ID.test(profiler)) attributes['sentry.profiler_id'] = typed(profiler);
  return { trace_id: span.trace_id, span_id: span.span_id, ...(span.parent_span_id ? { parent_span_id: span.parent_span_id } : {}),
    start_timestamp: span.start_timestamp, end_timestamp: span.end_timestamp, is_segment: span.is_segment, status: span.status, name: span.name, attributes };
}

const errorTagValues: Record<string, (value: string) => boolean> = {
  'http.status': value => /^[1-5]\d\d$/.test(value),
  'media.error': value => mediaCodes.has(value),
  'db.sqlstate': value => /^[0-9A-Z]{5}$/.test(value),
  'error.expected': value => value === 'no_catalog',
  'error.group': value => classes.has(value) || /^(?:PostgresError:[0-9A-Z]{5}|HttpError:[1-5]\d\d)$/.test(value) ||
    (value.startsWith('MediaBrokerError:') && mediaCodes.has(value.slice('MediaBrokerError:'.length))),
};
export type EventGuardPolicy = { release: string; sourceRoot: string; files: ReadonlySet<string> };

/**
 * Transport-side rebuild of one serialized error event. `beforeSend`
 * (`safeServerError`) built it, but SDK `beforeSendEvent` hooks (the profiler's
 * thread context, SDK identity) run after it. Exception, trace context, frames and
 * debug images are rebuilt by `safeServerError` again; tags and the fingerprint,
 * which it derives from the original exception the transport no longer has, are
 * re-checked against their fixed vocabulary. Anything else is dropped.
 */
export function safeSerializedEvent(raw: unknown, policy: EventGuardPolicy): Json | undefined {
  const event = (raw ?? {}) as ErrorEvent & Json;
  if (typeof event.event_id !== 'string' || !HEX32.test(event.event_id) || !timestamp(event.timestamp)) return undefined;
  if (event.platform !== 'node' || event.level !== 'error' || event.release !== policy.release || event.environment !== 'production') return undefined;
  const rebuilt = safeServerError(event, policy.release, policy.sourceRoot, policy.files) as unknown as Json;
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries((event.tags ?? {}) as Json))
    if (Object.hasOwn(errorTagValues, key) && typeof value === 'string' && errorTagValues[key](value)) tags[key] = value;
  const group = tags['error.group'];
  if (!group || !tags['http.status']) return undefined;
  const { name, version } = (event.sdk ?? {}) as Json;
  delete rebuilt.type;
  return { ...rebuilt, tags, fingerprint: ['{{ default }}', group],
    ...(name === 'sentry.javascript.node' && typeof version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? { sdk: { name, version } } : {}) };
}

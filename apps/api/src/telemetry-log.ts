import { logger } from '@sentry/node';

/**
 * Sentry Logs for the API, from a fixed table only. A log is a template id plus
 * parameters that are each an enum member or a bounded integer, so no message,
 * path, query, SQL or identifier can reach a log. `beforeSendLog` (`safeServerLog`)
 * drops every log this module did not build, and the transport guard rebuilds the
 * serialized log again from the same table (`safeSerializedLog`), because the SDK
 * merges scope attributes after `beforeSendLog` returns.
 */
type Level = 'warn' | 'error';
type Param = { values: readonly string[] } | { min: number; max: number };
type Template = { level: Level; message: string; params: Record<string, Param>; key: readonly string[] };

const mediaCodes = ['media_object_missing', 'media_integrity', 'media_store_denied', 'media_unavailable'] as const;
const sqlstate = /^[0-9A-Z]{5}$/;
export const logTemplates = {
  'serving.authority.refused': {
    level: 'warn', message: 'Serving authority refused an API response',
    params: { stage: { values: ['pre_handler', 'on_send'] }, reason: { values: ['unavailable', 'expired', 'changed', 'database'] } },
    key: ['stage', 'reason'],
  },
  'media.broker.error': {
    level: 'error', message: 'Media broker request failed',
    params: { code: { values: mediaCodes } }, key: ['code'],
  },
  'db.pool.saturated': {
    level: 'warn', message: 'Serving database pool saturated',
    params: { max: { min: 1, max: 16 }, waiting: { min: 1, max: 100000 } }, key: [],
  },
} as const satisfies Record<string, Template>;
export type LogTemplateId = keyof typeof logTemplates;
type Params<T extends LogTemplateId> = { [K in keyof (typeof logTemplates)[T]['params']]: (typeof logTemplates)[T]['params'][K] extends { values: readonly (infer V)[] } ? V : number };

/** Attributes every log may carry besides its own parameters. */
const TEMPLATE = 'tf2.log.template';
const SUPPRESSED = 'tf2.log.suppressed';
const MAX_SUPPRESSED = 1_000_000;
const RELEASE = /^[a-f0-9]{40}$/;

function template(id: unknown): Template | undefined {
  return typeof id === 'string' && Object.hasOwn(logTemplates, id) ? logTemplates[id as LogTemplateId] : undefined;
}
function validParam(spec: Param, value: unknown): string | number | undefined {
  if ('values' in spec) return typeof value === 'string' && spec.values.includes(value) ? value : undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= spec.min && value <= spec.max ? value : undefined;
}
function validSuppressed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_SUPPRESSED ? value : undefined;
}
/** The template's parameters, every one present and valid, or nothing. */
function rebuildParams(spec: Template, read: (key: string) => unknown): Record<string, string | number> | undefined {
  const params: Record<string, string | number> = {};
  for (const [key, param] of Object.entries(spec.params)) {
    const value = validParam(param, read(key));
    if (value === undefined) return undefined;
    params[key] = value;
  }
  return params;
}

/**
 * One log per template and enum key per window. A suppressed count is never lost:
 * the next log for the key carries it, or, if none comes, a trailing log at the
 * end of the window does (with the last suppressed log's parameters).
 *
 * | state \ event       | log, inside window       | log, window over             | window timer             | reset        |
 * |---------------------|--------------------------|------------------------------|--------------------------|--------------|
 * | no window           | (impossible: no window)  | emit; open window            | (impossible: cancelled)  | nothing      |
 * | open, suppressed 0  | suppressed 1; keep last  | cancel timer; emit; reopen   | close                    | cancel; drop |
 * | open, suppressed n  | n + 1 (capped); keep last| cancel timer; emit with n;   | emit last with n; reopen | cancel; drop |
 * |                     |                          | reopen                       |                          |              |
 *
 * "Reopen" starts a new window, so a storm that outlasts a window still sends one
 * log per window. The timer is unref'd: it never holds the process open, and a
 * count still pending at exit is not sent.
 */
export const LOG_WINDOW_MS = 60_000;
type Window = { id: LogTemplateId; until: number; suppressed: number; last: Record<string, string | number>; cancel: () => void };
type Schedule = (run: () => void, ms: number) => () => void;
const windows = new Map<string, Window>();
let building = false;
const realSchedule: Schedule = (run, ms) => { const timer = setTimeout(run, ms); timer.unref(); return () => clearTimeout(timer); };
let now = () => Date.now();
let schedule = realSchedule;
/** Test seam: a fixed clock, a timer scheduler, and an empty window table (pending timers are cancelled). */
export function resetLogWindows(clock: () => number = () => Date.now(), scheduler: Schedule = realSchedule) {
  for (const window of windows.values()) window.cancel();
  windows.clear(); now = clock; schedule = scheduler;
}

function emit(id: LogTemplateId, values: Record<string, string | number>, suppressed: number) {
  const spec: Template = logTemplates[id];
  const attributes: Record<string, string | number> = { [TEMPLATE]: id, ...values };
  if (suppressed) attributes[SUPPRESSED] = suppressed;
  building = true;
  try { logger[spec.level](spec.message, attributes); }
  finally { building = false; }
}
function open(key: string, id: LogTemplateId, values: Record<string, string | number>, at: number) {
  const window: Window = { id, until: at + LOG_WINDOW_MS, suppressed: 0, last: values, cancel: () => {} };
  window.cancel = schedule(() => {
    if (windows.get(key) !== window) return;
    windows.delete(key);
    if (!window.suppressed) return;
    open(key, window.id, window.last, now());
    emit(window.id, window.last, window.suppressed);
  }, LOG_WINDOW_MS);
  windows.set(key, window);
}

export function opsLog<T extends LogTemplateId>(id: T, params: Params<T>): void {
  const spec: Template = logTemplates[id];
  const values = rebuildParams(spec, key => (params as Record<string, unknown>)[key]);
  if (!values) return;
  const key = [id, ...spec.key.map(name => String(values[name]))].join('\u0000');
  const at = now();
  const window = windows.get(key);
  if (window && at < window.until) { window.suppressed = Math.min(MAX_SUPPRESSED, window.suppressed + 1); window.last = values; return; }
  window?.cancel();
  open(key, id, values, at);
  emit(id, values, window?.suppressed ?? 0);
}

type BeforeLog = { level: string; message: unknown; attributes?: Record<string, unknown>; severityNumber?: number };
/**
 * `beforeSendLog`: the SDK calls it synchronously inside `logger.*`, so `building`
 * is true only for a log `opsLog` is emitting. Anything else (a direct
 * `Sentry.logger` call, a future logging integration) is dropped. The kept log is
 * rebuilt from the table: SDK-added attributes such as `server.address` and user
 * fields are not carried.
 */
export function safeServerLog<L extends BeforeLog>(log: L, release: string): L | null {
  if (!building) return null;
  const attrs = log.attributes ?? {};
  const spec = template(attrs[TEMPLATE]);
  if (!spec || log.message !== spec.message || log.level !== spec.level) return null;
  const params = rebuildParams(spec, key => attrs[key]);
  if (!params) return null;
  const suppressed = validSuppressed(attrs[SUPPRESSED]);
  return { level: spec.level, message: spec.message, attributes: {
    [TEMPLATE]: attrs[TEMPLATE], ...params, ...(suppressed ? { [SUPPRESSED]: suppressed } : {}),
    'sentry.release': release, 'sentry.environment': 'production',
  } } as unknown as L;
}

type Attr = { value: unknown; type: string };
type SerializedLog = { timestamp?: unknown; level?: unknown; body?: unknown; trace_id?: unknown; severity_number?: unknown; attributes?: Record<string, Attr> };
const severity: Record<Level, number> = { warn: 13, error: 17 };
function attr(value: string | number): Attr {
  return typeof value === 'number' ? { value, type: 'integer' } : { value, type: 'string' };
}
/**
 * Transport-side rebuild of one serialized log, from the same table. Runs after
 * the SDK has merged scope attributes, the trace id and its sequence attribute.
 */
export function safeSerializedLog(log: SerializedLog, release: string): SerializedLog | undefined {
  const read = (key: string) => log.attributes?.[key]?.value;
  const id = read(TEMPLATE);
  const spec = template(id);
  if (!spec || log.body !== spec.message || log.level !== spec.level || !RELEASE.test(release)) return undefined;
  if (typeof log.timestamp !== 'number' || !Number.isFinite(log.timestamp)) return undefined;
  const params = rebuildParams(spec, read);
  if (!params) return undefined;
  const attributes: Record<string, Attr> = { [TEMPLATE]: attr(id as string) };
  for (const [key, value] of Object.entries(params)) attributes[key] = attr(value);
  const suppressed = validSuppressed(read(SUPPRESSED));
  if (suppressed) attributes[SUPPRESSED] = attr(suppressed);
  const sequence = read('sentry.timestamp.sequence');
  if (typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0) attributes['sentry.timestamp.sequence'] = attr(sequence);
  attributes['sentry.release'] = attr(release);
  attributes['sentry.environment'] = attr('production');
  return { timestamp: log.timestamp, level: spec.level, body: spec.message, severity_number: severity[spec.level as Level],
    ...(typeof log.trace_id === 'string' && /^[a-f0-9]{32}$/.test(log.trace_id) ? { trace_id: log.trace_id } : {}), attributes };
}

/** A fixed reason from a serving-authority failure: its own fixed messages, or a database error's shape. */
export function authorityRefusal(error: unknown): 'unavailable' | 'expired' | 'changed' | 'database' {
  const shape = (error ?? {}) as { message?: unknown; code?: unknown; severity?: unknown };
  if (shape.message === 'Serving authority expired') return 'expired';
  if (shape.message === 'Serving authority changed' || shape.message === 'Authority changed') return 'changed';
  if (typeof shape.code === 'string' && sqlstate.test(shape.code) && typeof shape.severity === 'string') return 'database';
  return 'unavailable';
}

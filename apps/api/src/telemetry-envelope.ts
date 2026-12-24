import { safeSerializedLog } from './telemetry-log.js';
import { safeSerializedEvent, safeSerializedSpan } from './telemetry-policy.js';

/**
 * The last allowlist before bytes leave the process. Every item it keeps is
 * rebuilt here from a fixed vocabulary, whatever the SDK callbacks did before it:
 * error events (SDK hooks run after `beforeSend`), spans (the SDK sends the raw
 * span when `beforeSendSpan` throws or returns nothing), logs (the SDK merges
 * scope attributes after `beforeSendLog`) and profile chunks (the profiler calls
 * `sendEnvelope` directly, past every callback). The envelope headers are rebuilt
 * too, the DSN from the configured value. Every other item type (transactions,
 * sessions, attachments, check-ins, client reports, replays, feedback, metrics)
 * is dropped. Each dropped type is reported once per process on stderr, by a
 * fixed name only.
 */
type Json = Record<string, unknown>;
type Item = [Json, unknown];
type Envelope = [Json, Item[]];
export type TransportLike = { send(envelope: never): PromiseLike<unknown>; flush(timeout?: number): PromiseLike<boolean> };
/** `dsn` is the configured public DSN; `benchmarkRun` the operator's trusted benchmark run, if any. */
export type GuardPolicy = { dsn: string; release: string; sourceRoot: string; files: ReadonlySet<string>; benchmarkRun?: string };

const knownTypes = ['event', 'span', 'log', 'profile_chunk', 'transaction', 'session', 'sessions', 'attachment', 'check_in', 'client_report',
  'replay_event', 'replay_recording', 'feedback', 'user_report', 'profile', 'statsd', 'trace_metric', 'raw_security'] as const;
const reported = new Set<string>();
let report = (line: string) => { process.stderr.write(line + '\n'); };
/** Test seam: a fresh report set and a line sink. */
export function resetDropReports(sink: (line: string) => void = line => { process.stderr.write(line + '\n'); }) { reported.clear(); report = sink; }
function dropped(type: unknown) {
  const name = knownTypes.find(known => known === type) ?? 'other';
  if (reported.has(name)) return;
  reported.add(name);
  report(JSON.stringify({ event: 'telemetry_item_dropped', type: name }));
}

const HEX32 = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const index = (value: unknown, below: number): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < below;

function sdk(value: unknown): Json | undefined {
  const { name, version } = (value ?? {}) as Json;
  return name === 'sentry.javascript.node' && typeof version === 'string' && SEMVER.test(version) ? { name, version } : undefined;
}
function publicKey(dsn: string): string | undefined {
  try { return new URL(dsn).username || undefined; } catch { return undefined; }
}
/**
 * Envelope headers: ids, time, SDK identity, the DSN and the sampling context minus
 * names. The relay forwards to the DSN-shaped envelope path with no `sentry_key`,
 * so Sentry authenticates by this `dsn` header: it is always the configured DSN,
 * never bytes from the envelope, and it is present whenever the SDK set one.
 */
export function safeEnvelopeHeaders(headers: Json, policy: GuardPolicy): Json {
  const safe: Json = {};
  if (typeof headers.event_id === 'string' && HEX32.test(headers.event_id)) safe.event_id = headers.event_id;
  if (typeof headers.sent_at === 'string' && !Number.isNaN(Date.parse(headers.sent_at))) safe.sent_at = headers.sent_at;
  const identity = sdk(headers.sdk);
  if (identity) safe.sdk = identity;
  if (headers.dsn !== undefined) safe.dsn = policy.dsn;
  const trace = headers.trace as Json | undefined;
  if (trace && typeof trace.trace_id === 'string' && HEX32.test(trace.trace_id)) {
    const dsc: Json = { trace_id: trace.trace_id, environment: 'production', release: policy.release };
    const key = publicKey(policy.dsn);
    if (key && trace.public_key === key) dsc.public_key = key;
    if (typeof trace.org_id === 'string' && /^\d{1,20}$/.test(trace.org_id)) dsc.org_id = trace.org_id;
    for (const key of ['sample_rate', 'sample_rand'] as const)
      if (typeof trace[key] === 'string' && /^(?:0|1)(?:\.\d{1,20})?$/.test(trace[key] as string)) dsc[key] = trace[key];
    if (trace.sampled === 'true' || trace.sampled === 'false') dsc.sampled = trace.sampled;
    safe.trace = dsc;
  }
  return safe;
}

/** A frame path the profile may carry: a shipped API file, a dependency file relative to `node_modules`, or a Node built-in. */
function framePath(raw: unknown, policy: GuardPolicy): { path: string; app: boolean } | undefined {
  if (typeof raw !== 'string') return undefined;
  const path = raw.replace(/^file:\/\//, '');
  if (path.startsWith(policy.sourceRoot)) {
    const relative = path.slice(policy.sourceRoot.length);
    return policy.files.has(relative) ? { path: policy.sourceRoot + relative, app: true } : undefined;
  }
  const at = path.lastIndexOf('/node_modules/');
  if (at >= 0) {
    const dependency = path.slice(at + 1);
    return /^node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+\/[A-Za-z0-9._/-]+\.[cm]?js$/.test(dependency) && !dependency.includes('..')
      ? { path: dependency, app: false } : undefined;
  }
  return /^node:[a-z_]+(?:\/[a-z0-9_]+)*$/.test(path) ? { path, app: false } : undefined;
}
const pseudo = new Set(['(root)', '(program)', '(idle)', '(garbage collector)']);
const SEGMENT = '(?:[A-Za-z_$][\\w$]*|<anonymous>)';
const FUNCTION = new RegExp(`^${SEGMENT}(?:[.#]${SEGMENT}){0,7}$`);
/** A function name only from a frame whose code we can name, and only identifier-shaped. */
function frameFunction(name: unknown, located: boolean): string {
  if (typeof name !== 'string') return '';
  if (pseudo.has(name)) return name;
  return located && name.length <= 160 && FUNCTION.test(name) ? name : '';
}

/**
 * Rebuild a profile chunk: frames keep a safe path, an identifier-shaped
 * function name and positions; stacks, samples and thread ids keep only
 * integers; measurements keep the two known series. Frames are rebuilt in place,
 * never removed, because stacks index into them.
 */
export function safeProfileChunk(chunk: unknown, policy: GuardPolicy): Json | undefined {
  const c = (chunk ?? {}) as Json;
  const profile = (c.profile ?? {}) as Json;
  if (typeof c.chunk_id !== 'string' || !HEX32.test(c.chunk_id) || typeof c.profiler_id !== 'string' || !HEX32.test(c.profiler_id)) return undefined;
  if (c.platform !== 'node' || c.version !== '2' || !Array.isArray(profile.frames) || !Array.isArray(profile.stacks) || !Array.isArray(profile.samples)) return undefined;
  const appPaths = new Set<string>();
  const frames = profile.frames.map(value => {
    const f = (value ?? {}) as Json;
    const located = framePath(f.abs_path ?? f.filename, policy);
    if (located?.app) appPaths.add(located.path);
    return {
      function: frameFunction(f.function, Boolean(located)),
      ...(located ? { abs_path: located.path, filename: located.path, in_app: located.app } : {}),
      ...(Number.isSafeInteger(f.lineno) && (f.lineno as number) >= 0 ? { lineno: f.lineno } : {}),
      ...(Number.isSafeInteger(f.colno) && (f.colno as number) >= 0 ? { colno: f.colno } : {}),
    };
  });
  const stacks = profile.stacks.map(stack => Array.isArray(stack) ? stack.filter(frame => index(frame, frames.length)) : []);
  const samples = profile.samples.flatMap(value => {
    const s = (value ?? {}) as Json;
    return index(s.stack_id, stacks.length) && typeof s.thread_id === 'string' && /^\d{1,10}$/.test(s.thread_id) && finite(s.timestamp)
      ? [{ stack_id: s.stack_id, thread_id: s.thread_id, timestamp: s.timestamp }] : [];
  });
  if (samples.length < 2) return undefined;
  const threads: Json = {};
  for (const [id, meta] of Object.entries((profile.thread_metadata ?? {}) as Json))
    if (/^\d{1,10}$/.test(id) && ['main', 'worker'].includes(String((meta as Json | undefined)?.name))) threads[id] = { name: (meta as Json).name };
  const measurements: Json = {};
  for (const [key, unit] of [['memory_footprint', 'byte'], ['cpu_usage', 'percent']] as const) {
    const series = (c.measurements as Json | undefined)?.[key] as Json | undefined;
    if (series?.unit !== unit || !Array.isArray(series.values)) continue;
    const values = series.values.flatMap(v => finite((v as Json)?.value) && finite((v as Json)?.timestamp)
      ? [{ value: (v as Json).value, timestamp: (v as Json).timestamp }] : []);
    if (values.length) measurements[key] = { unit, values };
  }
  const images = (((c.debug_meta as Json | undefined)?.images ?? []) as Json[]).flatMap(image => {
    const path = typeof image?.code_file === 'string' ? image.code_file.replace(/^file:\/\//, '') : '';
    return image?.type === 'sourcemap' && appPaths.has(path) && typeof image.debug_id === 'string' && UUID.test(image.debug_id)
      ? [{ type: 'sourcemap', code_file: path, debug_id: image.debug_id }] : [];
  });
  const identity = sdk(c.client_sdk);
  return { chunk_id: c.chunk_id, profiler_id: c.profiler_id, platform: 'node', version: '2', release: policy.release, environment: 'production',
    ...(identity ? { client_sdk: identity } : {}), measurements, debug_meta: { images },
    profile: { frames, stacks, samples, thread_metadata: threads } };
}

/** Rebuild one envelope item, or drop it. A transaction event (SDK 11 streams spans instead) is dropped. */
export function safeEnvelopeItem([header, payload]: Item, policy: GuardPolicy): Item | undefined {
  switch (header.type) {
    case 'event': {
      const event = safeSerializedEvent(payload, policy);
      return event ? [{ type: 'event' }, event] : undefined;
    }
    case 'span': {
      const items = ((payload ?? {}) as Json).items;
      const spans = Array.isArray(items) ? items.flatMap(span => safeSerializedSpan(span, policy) ?? []) : [];
      if (Array.isArray(items) && spans.length < items.length) dropped('span');
      return spans.length ? [{ type: 'span', item_count: spans.length, content_type: 'application/vnd.sentry.items.span.v2+json' }, { version: 2, items: spans }] : undefined;
    }
    case 'log': {
      const items = (((payload ?? {}) as Json).items ?? []) as unknown[];
      const logs = Array.isArray(items) ? items.flatMap(log => safeSerializedLog(log as never, policy.release) ?? []) : [];
      if (Array.isArray(items) && logs.length < items.length) dropped('log');
      return logs.length ? [{ type: 'log', item_count: logs.length, content_type: 'application/vnd.sentry.items.log+json' }, { version: 2, items: logs }] : undefined;
    }
    case 'profile_chunk': {
      const chunk = safeProfileChunk(payload, policy);
      return chunk ? [{ type: 'profile_chunk', platform: 'node' }, chunk] : undefined;
    }
    default: return undefined;
  }
}

export function safeEnvelope(envelope: Envelope, policy: GuardPolicy): Envelope | undefined {
  const items = envelope[1].flatMap((item): Item[] => {
    const safe = safeEnvelopeItem(item, policy);
    if (!safe) dropped(item[0]?.type);
    return safe ? [safe] : [];
  });
  return items.length ? [safeEnvelopeHeaders(envelope[0], policy), items] : undefined;
}

/** Wrap a transport factory so every envelope passes `safeEnvelope`; the inner transport keeps the tunnel URL. */
export function guardedTransport<O, T extends TransportLike>(inner: (options: O) => T, policy: GuardPolicy): (options: O) => T {
  return options => {
    const transport = inner(options);
    return { ...transport, send: (envelope: never) => {
      const safe = safeEnvelope(envelope as unknown as Envelope, policy);
      return safe ? transport.send(safe as never) : Promise.resolve({});
    }, flush: (timeout?: number) => transport.flush(timeout) } as T;
  };
}

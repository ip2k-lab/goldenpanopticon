// What the broker may send to Sentry. Every event and span is rebuilt from an
// allowlist, as apps/api/src/telemetry-policy.ts does for the API: nothing the
// SDK collected passes through unless it is named here. Never a bucket, key,
// endpoint, credential, digest, object path, socket path or exception message.
// Type imports only: this module loads no SDK code.
import type { ErrorEvent, EventHint, NodeOptions, StackFrame } from '@sentry/node';

export type TelemetryMode = 'serve' | 'inventory';

/** The mode main.js will run, read from its arguments before main.js loads. */
export function telemetryMode(argv: readonly string[]): TelemetryMode {
  return argv[2] === 'inventory' ? 'inventory' : 'serve';
}

/** A public client DSN: https, a 32-hex public key, no secret, query or fragment. */
export function publicDsn(value: unknown): value is string {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && /^[a-f0-9]{32}$/i.test(u.username) && !u.password && !u.search && !u.hash
      && /^\/(?:[a-z0-9_-]+\/)*[0-9]+$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * The loopback envelope relay, and nothing else. Literal 127.0.0.1 only: the
 * broker units allow AF_UNIX and AF_INET and nothing more, so a name
 * ("localhost") would need a lookup and [::1] an IPv6 socket.
 */
export function loopbackTunnel(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return undefined;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && !u.username && !u.password
      && !u.search && !u.hash && u.pathname === '/envelope' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export const RELEASE = /^[a-f0-9]{40}$/;

/** Classes whose name is safe to send. Anything else is reported as Error. */
const CLASSES = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError', 'URIError', 'AggregateError',
  'UsageError', 'InventoryFailure']);

/** Store failure codes (broker.ts ErrorCode), as InventoryFailure reports them. */
const STORE_CODES = ['bad_request', 'not_allowed', 'missing', 'integrity', 'denied', 'unavailable'];
/** Settings that config.ts and main.ts report as missing by name. */
const REQUIRED = ['MEDIA_ALLOWLIST', 'MEDIA_S3_ENDPOINT', 'MEDIA_S3_BUCKET', 'MEDIA_S3_REGION', 'MEDIA_S3_CREDENTIAL_FILE'];

/**
 * The fixed texts UsageError and InventoryFailure carry. A message is sent as a
 * reason only when it is one of these exactly; the test checks this list
 * against every literal in the source.
 */
export const FAILURE_REASONS: ReadonlySet<string> = new Set([
  // UsageError (config.ts, main.ts)
  ...REQUIRED.map((name) => `${name} is required`),
  'MEDIA_S3_PREFIX must be like "blobs/"',
  'the bucket credential is unreadable',
  'the bucket credential must be {"access_key_id","secret_access_key"}',
  'the media allowlist is missing or malformed',
  'serve needs socket activation (LISTEN_FDS=1)',
  'inventory needs a nonce',
  'STATE_DIRECTORY is required',
  'usage: main.js serve | main.js inventory <nonce>',
  // InventoryFailure (inventory.ts)
  'listing entry without an ETag',
  'listing entry with an unusable ETag',
  'probe of an empty object',
  'live probe mismatch',
  'live probe body length',
  'invalid nonce',
  'inventory file write failed',
  'listing entry without a size',
  'too many objects',
  'truncated listing without a continuation token',
  ...STORE_CODES.map((code) => `store ${code}`),
]);

/** Node system-error codes (ENOENT, EADDRINUSE, ECONNREFUSED): fixed, never a path. */
const SYSTEM_CODE = /^E[A-Z0-9_]{1,30}$/;

export type FailureLabel = { type: string; reason?: string; code?: string };

/** The class, fixed reason and system code of an original exception, from allowlists only. */
export function failureLabel(error: unknown, reportedType?: string): FailureLabel {
  const name = (error as { name?: unknown } | null)?.name;
  const type = typeof name === 'string' && CLASSES.has(name) ? name
    : reportedType && CLASSES.has(reportedType) ? reportedType : 'Error';
  const message = (error as { message?: unknown } | null)?.message;
  const code = (error as { code?: unknown } | null)?.code;
  return {
    type,
    ...((type === 'UsageError' || type === 'InventoryFailure') && typeof message === 'string' && FAILURE_REASONS.has(message)
      ? { reason: message } : {}),
    ...(typeof code === 'string' && SYSTEM_CODE.test(code) ? { code } : {}),
  };
}

const DEBUG_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function appFrame(frame: StackFrame, root: string, files: ReadonlySet<string>): StackFrame[] {
  const raw = frame.filename?.replace(/^file:\/\//, '');
  if (!raw?.startsWith(root)) return [];
  const relative = raw.slice(root.length);
  return files.has(relative) ? [{ filename: root + relative, lineno: frame.lineno, colno: frame.colno, in_app: true }] : [];
}

/** Rebuild an error event: class names, app frames, debug IDs, trace identity and fixed tags only. */
export function safeBrokerError(event: ErrorEvent, hint: EventHint | undefined, release: string, mode: TelemetryMode,
  root: string, files: ReadonlySet<string>): ErrorEvent {
  const raw = event.exception?.values?.length ? event.exception.values : [{}];
  const values = raw.map((exception) => {
    const type = CLASSES.has(exception.type ?? '') ? exception.type! : 'Error';
    const frames = exception.stacktrace?.frames?.flatMap((frame) => appFrame(frame, root, files));
    const mechanism = exception.mechanism;
    return { type, value: type, stacktrace: frames?.length ? { frames } : undefined,
      mechanism: mechanism ? { type: mechanism.type === 'chained' ? 'chained' : 'generic', handled: mechanism.handled === true,
        ...(Number.isSafeInteger(mechanism.exception_id) ? { exception_id: mechanism.exception_id } : {}),
        ...(Number.isSafeInteger(mechanism.parent_id) ? { parent_id: mechanism.parent_id } : {}),
        ...(mechanism.source === 'cause' ? { source: 'cause' } : {}),
      } : undefined };
  });
  const label = failureLabel(hint?.originalException, values.at(-1)?.type);
  const frameFiles = new Set(values.flatMap((exception) => exception.stacktrace?.frames?.map((frame) => frame.filename) ?? []));
  const images = event.debug_meta?.images?.flatMap((image) => {
    if (image.type !== 'sourcemap' || !('code_file' in image) || !('debug_id' in image)) return [];
    const path = image.code_file.replace(/^file:\/\//, '');
    return frameFiles.has(path) && DEBUG_ID.test(image.debug_id)
      ? [{ type: 'sourcemap' as const, code_file: path, debug_id: image.debug_id }] : [];
  });
  const trace = event.contexts?.trace;
  const safeTrace = trace && /^[a-f0-9]{32}$/.test(String(trace.trace_id)) && /^[a-f0-9]{16}$/.test(String(trace.span_id))
    ? { trace_id: trace.trace_id, span_id: trace.span_id } : undefined;
  const tags: Record<string, string> = { 'broker.mode': mode, 'error.class': label.type };
  if (label.reason) tags['error.reason'] = label.reason;
  if (label.code) tags['error.code'] = label.code;
  return { type: undefined, event_id: event.event_id, timestamp: event.timestamp, platform: 'node', level: 'error', release,
    environment: 'production', transaction: mode === 'inventory' ? 'Media inventory' : 'Media broker',
    tags, fingerprint: ['media-broker', mode, label.type, label.reason ?? label.code ?? '-'],
    exception: { values },
    contexts: safeTrace ? { trace: safeTrace } : undefined, debug_meta: images?.length ? { images } : undefined };
}

type WireSpan = Parameters<NonNullable<NodeOptions['beforeSendSpan']>>[0];

/** Rebuild a span: a fixed name and op, the method and status, nothing from the URL or the store. */
export function safeBrokerSpan(span: WireSpan, release: string): WireSpan {
  const attrs = span.attributes ?? {};
  const request = attrs['sentry.op'] === 'http.server' || span.is_segment === true;
  const method = attrs['http.request.method'] === 'GET' || attrs['http.request.method'] === 'HEAD'
    ? attrs['http.request.method'] : undefined;
  const attributes: WireSpan['attributes'] = {
    'sentry.op': request ? 'http.server' : 'broker.internal', 'sentry.release': release, 'sentry.environment': 'production',
  };
  if (request && method) attributes['http.request.method'] = method;
  const status = attrs['http.response.status_code'];
  if (request && typeof status === 'number' && Number.isSafeInteger(status)) attributes['http.response.status_code'] = status;
  return { trace_id: span.trace_id, span_id: span.span_id, parent_span_id: span.parent_span_id,
    start_timestamp: span.start_timestamp, end_timestamp: span.end_timestamp, is_segment: span.is_segment,
    status: span.status,
    name: !request ? 'Broker internal step' : method === 'HEAD' ? 'Media probe' : method === 'GET' ? 'Media read' : 'Media request',
    attributes };
}

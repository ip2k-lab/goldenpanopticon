import { createHash } from 'node:crypto';
import { Agent, request } from 'node:http';
import { Readable } from 'node:stream';
import { HttpError } from './catalog.js';
import { MediaAllowlist } from './media-allowlist.js';
import { opsLog } from './telemetry-log.js';

/** The largest object the archive stores or serves (observed maximum 1.9 MB). */
export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;

/** A row's media identity after normalization. `audio_bytes` is a safe integer in [44, 32 MiB]. */
export type MediaRef = { audio_sha256: string; audio_bytes: number };
export type MediaRange = { start: number; end: number };

/**
 * The one place a catalog row becomes a media reference. PostgreSQL returns
 * `audio_bytes` (bigint) as a string; every caller goes through here.
 */
export function mediaRef(row: { audio_sha256: unknown; audio_bytes: unknown }): MediaRef {
  const bytes = typeof row.audio_bytes === 'string' || typeof row.audio_bytes === 'number'
    ? Number(row.audio_bytes) : NaN;
  if (
    typeof row.audio_sha256 !== 'string' || !SHA.test(row.audio_sha256) ||
    !Number.isSafeInteger(bytes) || bytes < 44 || bytes > MAX_MEDIA_BYTES
  )
    throw new HttpError(404, 'Media unavailable');
  return { audio_sha256: row.audio_sha256, audio_bytes: bytes };
}

export function sameMedia(a: MediaRef, b: MediaRef) {
  return a.audio_sha256 === b.audio_sha256 && a.audio_bytes === b.audio_bytes;
}

export type MediaErrorCode = 'media_object_missing' | 'media_integrity' | 'media_store_denied' | 'media_unavailable' | 'media_busy';

/** A media failure. The public body is fixed text; the code is logged without identifiers. */
export class MediaError extends HttpError {
  readonly expose = true;
  readonly retryAfter?: number;
  constructor(readonly code: MediaErrorCode) {
    super(code === 'media_object_missing' ? 404 : 503, 'Media unavailable');
    if (this.statusCode === 503) this.retryAfter = 5;
  }
}

/** One line per media failure: the code only, never a path, key, sha or endpoint. */
export function logMediaError(error: unknown) {
  if (error instanceof MediaError && error.code !== 'media_busy') {
    console.error(JSON.stringify({ event: error.code }));
    opsLog('media.broker.error', { code: error.code });
  }
}

/** A pooled buffer. `release()` is idempotent. */
export class PooledBuffer {
  private released = false;
  constructor(readonly buffer: Buffer, private readonly onRelease: (bytes: number) => void) {}
  get isReleased() { return this.released; }
  release() {
    if (this.released) return;
    this.released = true;
    this.onRelease(this.buffer.length);
  }
}

export interface Pool {
  readonly lane: 'play' | 'bulk';
  acquire(bytes: number, signal: AbortSignal): Promise<PooledBuffer>;
}

type Waiter = { bytes: number; grant: (buffer: PooledBuffer) => void; fail: (error: unknown) => void };

/**
 * A process-wide byte budget for verified media buffers. Waiters are served in
 * order; a wait longer than `waitMs` gives 503.
 */
export class MediaPool implements Pool {
  private used = 0;
  private readonly waiters: Waiter[] = [];
  constructor(readonly lane: 'play' | 'bulk', readonly capacity: number, private readonly waitMs = 2000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('A media pool needs a positive capacity');
  }
  get inUse() { return this.used; }
  get waiting() { return this.waiters.length; }

  private grant(bytes: number) {
    this.used += bytes;
    return new PooledBuffer(Buffer.allocUnsafeSlow(bytes), (n) => {
      this.used -= n;
      this.drain();
    });
  }

  private drain() {
    while (this.waiters.length && this.used + this.waiters[0].bytes <= this.capacity) {
      const waiter = this.waiters.shift()!;
      waiter.grant(this.grant(waiter.bytes));
    }
  }

  acquire(bytes: number, signal: AbortSignal, waitMs = this.waitMs): Promise<PooledBuffer> {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_MEDIA_BYTES)
      return Promise.reject(new MediaError('media_integrity'));
    if (signal.aborted) return Promise.reject(signal.reason);
    if (bytes > this.capacity) return Promise.reject(new MediaError('media_busy'));
    if (!this.waiters.length && this.used + bytes <= this.capacity) return Promise.resolve(this.grant(bytes));
    if (waitMs <= 0) return Promise.reject(new MediaError('media_busy'));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        bytes,
        grant: (buffer) => { cleanup(); resolve(buffer); },
        fail: (error) => { cleanup(); reject(error); },
      };
      const remove = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        this.drain();
      };
      const timer = setTimeout(() => { remove(); waiter.fail(new MediaError('media_busy')); }, waitMs);
      const aborted = () => { remove(); waiter.fail(signal.reason); };
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); };
      signal.addEventListener('abort', aborted, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** The same pool, refusing at once instead of waiting. Used by speculative prefetch. */
  immediate(): Pool {
    return { lane: this.lane, acquire: (bytes, signal) => this.acquire(bytes, signal, 0) };
  }
}

export interface MediaStore {
  /** Resolves when the broker confirms the object; throws 404 or 503 `MediaError`s. */
  head(ref: MediaRef, signal: AbortSignal): Promise<void>;
  /** Fully read into a pooled buffer; length, total and (full reads) sha256 checked. The caller releases. */
  read(ref: MediaRef, range: MediaRange | undefined, pool: Pool, signal: AbortSignal): Promise<PooledBuffer>;
}

/** One broker reply. `body` is consumed at most once. */
export type BrokerReply = {
  status: number;
  header(name: 'content-length' | 'content-range' | 'x-media-total' | 'x-media-error'): string | undefined;
  body: AsyncIterable<Buffer>;
  destroy(): void;
};
export type BrokerTransport = (
  method: 'GET' | 'HEAD',
  sha256: string,
  range: MediaRange | undefined,
  lane: 'play' | 'bulk',
  signal: AbortSignal,
) => Promise<BrokerReply>;

/** The broker's unix-socket HTTP interface, with separate keep-alive agents for plays and bulk work. */
export function brokerTransport(socketPath: string, maxSockets = 16): BrokerTransport {
  const agents = {
    play: new Agent({ keepAlive: true, maxSockets }),
    bulk: new Agent({ keepAlive: true, maxSockets }),
  };
  return (method, sha256, range, lane, signal) =>
    new Promise<BrokerReply>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          agent: agents[lane],
          method,
          path: `/blobs/${sha256}.wav`,
          headers: range ? { range: `bytes=${range.start}-${range.end}` } : {},
          signal,
        },
        (res) =>
          resolve({
            status: res.statusCode ?? 0,
            header: (name) => {
              const value = res.headers[name];
              return typeof value === 'string' ? value : undefined;
            },
            body: res,
            destroy: () => res.destroy(),
          }),
      );
      req.on('error', reject);
      req.end();
    });
}

function decimal(value: string | undefined) {
  return value !== undefined && /^(0|[1-9][0-9]{0,15})$/.test(value) ? Number(value) : NaN;
}

function brokerFailure(reply: BrokerReply): MediaError {
  if (reply.status === 404) return new MediaError('media_object_missing');
  if (reply.status === 502) return new MediaError('media_integrity');
  if (reply.status === 503 && reply.header('x-media-error') === 'denied') return new MediaError('media_store_denied');
  return new MediaError('media_unavailable');
}

/**
 * The only production media reader. Every call has a total deadline covering
 * the pool wait, the agent queue, the broker's S3 time and the body.
 */
export class BrokerMediaStore implements MediaStore {
  constructor(private readonly transport: BrokerTransport, private readonly timeoutMs = 10_000) {}

  private call<T>(signal: AbortSignal, work: (call: AbortSignal) => Promise<T>): Promise<T> {
    const call = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    return work(call).catch((error) => {
      if (signal.aborted) throw signal.reason;
      if (call.aborted) throw new MediaError('media_unavailable');
      if (error instanceof HttpError) throw error;
      throw new MediaError('media_unavailable');
    });
  }

  head(ref: MediaRef, signal: AbortSignal): Promise<void> {
    return this.call(signal, async (call) => {
      const reply = await this.transport('HEAD', ref.audio_sha256, undefined, 'play', call);
      try {
        if (reply.status !== 200) throw brokerFailure(reply);
        if (decimal(reply.header('content-length')) !== ref.audio_bytes || decimal(reply.header('x-media-total')) !== ref.audio_bytes)
          throw new MediaError('media_integrity');
      } finally {
        reply.destroy();
      }
    });
  }

  read(ref: MediaRef, range: MediaRange | undefined, pool: Pool, signal: AbortSignal): Promise<PooledBuffer> {
    if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
        range.start < 0 || range.end < range.start || range.end >= ref.audio_bytes))
      return Promise.reject(new HttpError(416, 'Unsatisfiable range'));
    const expected = range ? range.end - range.start + 1 : ref.audio_bytes;
    return this.call(signal, async (call) => {
      const held = await pool.acquire(expected, call);
      try {
        const reply = await this.transport('GET', ref.audio_sha256, range, pool.lane, call);
        try {
          if (reply.status !== (range ? 206 : 200)) throw brokerFailure(reply);
          if (
            decimal(reply.header('content-length')) !== expected ||
            decimal(reply.header('x-media-total')) !== ref.audio_bytes ||
            (range && reply.header('content-range') !== `bytes ${range.start}-${range.end}/${ref.audio_bytes}`)
          )
            throw new MediaError('media_integrity');
          let received = 0;
          for await (const chunk of reply.body) {
            if (received + chunk.length > expected) throw new MediaError('media_integrity');
            chunk.copy(held.buffer, received);
            received += chunk.length;
          }
          if (received !== expected) throw new MediaError('media_integrity');
        } finally {
          reply.destroy();
        }
        if (!range && createHash('sha256').update(held.buffer).digest('hex') !== ref.audio_sha256)
          throw new MediaError('media_integrity');
        return held;
      } catch (error) {
        held.release();
        throw error;
      }
    });
  }
}

export type Media = {
  store: MediaStore;
  allowlist: MediaAllowlist;
  play: MediaPool;
  bulk: MediaPool;
  /** How long a paused client may hold a play buffer after the headers. Default 120 s. */
  sendDeadlineMs?: number;
};

export const SEND_DEADLINE_MS = 120_000;

/** 404 unless the generation's allowlist names this object. */
export function requireAllowed(media: Media, ref: MediaRef) {
  if (!media.allowlist.has(ref.audio_sha256)) throw new HttpError(404, 'Media unavailable');
}

function poolBytes(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MAX_MEDIA_BYTES) throw new Error(`${name} must be at least 32 MiB`);
  return value;
}

/** Build the API's media access from MEDIA_BROKER_SOCKET and MEDIA_ALLOWLIST; refuse to start without them. */
export function mediaFromEnvironment(env = process.env): Media {
  const socket = env.MEDIA_BROKER_SOCKET;
  const allowlist = env.MEDIA_ALLOWLIST;
  if (!socket || !allowlist) throw new Error('MEDIA_BROKER_SOCKET and MEDIA_ALLOWLIST are required');
  return {
    store: new BrokerMediaStore(brokerTransport(socket)),
    allowlist: MediaAllowlist.load(allowlist),
    play: new MediaPool('play', poolBytes('MEDIA_PLAY_POOL_BYTES', 32 * 1024 * 1024)),
    bulk: new MediaPool('bulk', poolBytes('MEDIA_BULK_POOL_BYTES', 96 * 1024 * 1024)),
  };
}

/** A body over a verified pooled buffer in 64 KiB chunks. Destroying or finishing it releases the buffer. */
export function pooledReadable(held: PooledBuffer, chunkBytes = 64 * 1024): Readable {
  let offset = 0;
  const { buffer } = held;
  return new Readable({
    highWaterMark: chunkBytes,
    read() {
      if (offset >= buffer.length) {
        this.push(null);
        return;
      }
      const end = Math.min(buffer.length, offset + chunkBytes);
      const chunk = buffer.subarray(offset, end);
      offset = end;
      this.push(chunk);
    },
    destroy(error, callback) {
      held.release();
      callback(error);
    },
  });
}

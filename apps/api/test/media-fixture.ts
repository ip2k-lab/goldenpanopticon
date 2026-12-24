// Test seam for media reads: an in-memory broker behind the production
// BrokerMediaStore, so every check in the store runs against injected faults.
// It is not a second production reader.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeAllowlist, MediaAllowlist } from '../src/media-allowlist.js';
import { RequestMediaCache } from '../src/media-cache.js';
import {
  BrokerMediaStore,
  MediaPool,
  type BrokerReply,
  type Media,
  type MediaRange,
  type MediaRef,
  type MediaStore,
  type Pool,
} from '../src/media-store.js';

export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');

export type MediaFault =
  | 'missing' // broker 404
  | 'integrity' // broker 502 (S3 412 or ETag mismatch)
  | 'unavailable' // broker 503
  | 'denied' // broker 503 denied
  | 'short' // advertised length, one byte missing
  | 'long' // advertised length, one byte extra
  | 'wrong-total' // X-Media-Total off by one
  | 'corrupt' // right length, different bytes
  | 'stall'; // headers then a body that never ends

export type BrokerCall = {
  method: 'GET' | 'HEAD';
  sha256: string;
  range?: MediaRange;
  lane: 'play' | 'bulk';
  aborted: boolean;
  done: boolean;
};

export class MemoryMediaStore implements MediaStore {
  readonly objects = new Map<string, Buffer>();
  readonly faults = new Map<string, MediaFault>();
  readonly calls: BrokerCall[] = [];
  /** Added before every reply, and honouring aborts. */
  delayMs = 0;
  private readonly inner: BrokerMediaStore;
  constructor(timeoutMs?: number) {
    this.inner = new BrokerMediaStore((method, sha, range, lane, signal) => this.serve(method, sha, range, lane, signal), timeoutMs);
  }

  put(bytes: Buffer) {
    const sha = sha256(bytes);
    this.objects.set(sha, bytes);
    return sha;
  }

  head(ref: MediaRef, signal: AbortSignal) { return this.inner.head(ref, signal); }
  read(ref: MediaRef, range: MediaRange | undefined, pool: Pool, signal: AbortSignal) {
    return this.inner.read(ref, range, pool, signal);
  }

  private async serve(
    method: 'GET' | 'HEAD', sha: string, range: MediaRange | undefined, lane: 'play' | 'bulk', signal: AbortSignal,
  ): Promise<BrokerReply> {
    const call: BrokerCall = { method, sha256: sha, range, lane, aborted: false, done: false };
    this.calls.push(call);
    signal.addEventListener('abort', () => { if (!call.done) call.aborted = true; }, { once: true });
    if (this.delayMs) await delay(this.delayMs, undefined, { signal });
    signal.throwIfAborted();
    const object = this.objects.get(sha);
    const fault = this.faults.get(sha) ?? this.faults.get('*');
    const headers: Record<string, string> = {};
    const reply = (status: number, body: Buffer[] | AsyncIterable<Buffer> = []): BrokerReply => ({
      status,
      header: (name) => headers[name],
      body: (async function* () { yield* body; })(),
      destroy: () => {},
    });
    if (fault === 'missing' || !object) { call.done = true; return reply(404); }
    if (fault === 'integrity') { call.done = true; return reply(502); }
    if (fault === 'unavailable') { call.done = true; return reply(503); }
    if (fault === 'denied') { call.done = true; headers['x-media-error'] = 'denied'; return reply(503); }
    const total = object.length;
    let data = range ? object.subarray(range.start, range.end + 1) : object;
    headers['content-length'] = String(data.length);
    headers['x-media-total'] = String(fault === 'wrong-total' ? total + 1 : total);
    if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${total}`;
    if (method === 'HEAD') { call.done = true; return reply(200); }
    if (fault === 'short') data = data.subarray(0, data.length - 1);
    if (fault === 'long') data = Buffer.concat([data, Buffer.alloc(1)]);
    if (fault === 'corrupt') { data = Buffer.from(data); data[data.length - 1] ^= 0xff; }
    if (fault === 'stall') {
      return reply(range ? 206 : 200, (async function* () {
        yield data.subarray(0, 1);
        await delay(60_000, undefined, { signal });
      })());
    }
    const chunks: Buffer[] = [];
    for (let at = 0; at < data.length; at += 65536) chunks.push(data.subarray(at, at + 65536));
    call.done = true;
    return reply(range ? 206 : 200, chunks);
  }
}

export type TestMedia = Media & {
  store: MemoryMediaStore;
  /** Store and allowlist more objects; routes see them on their next request. */
  add(...objects: Buffer[]): void;
};

/**
 * Media for tests: `objects` are stored and allowlisted; `allowOnly` are
 * allowlisted without a stored object (the broker then answers 404).
 */
export function memoryMedia(
  objects: Buffer[] = [],
  options: { play?: number; bulk?: number; waitMs?: number; timeoutMs?: number; allowOnly?: Buffer[]; notAllowed?: Buffer[] } = {},
): TestMedia {
  const store = new MemoryMediaStore(options.timeoutMs);
  for (const object of [...objects, ...(options.notAllowed ?? [])]) store.put(object);
  const allowed = new Map<string, string>();
  const allow = () => MediaAllowlist.parse(encodeAllowlist([...allowed].map(([sha, md]) => ({ sha256: sha, md5: md }))));
  for (const object of [...objects, ...(options.allowOnly ?? [])]) allowed.set(sha256(object), md5(object));
  const media: TestMedia = {
    store,
    allowlist: allow(),
    play: new MediaPool('play', options.play ?? 32 * 1024 * 1024, options.waitMs),
    bulk: new MediaPool('bulk', options.bulk ?? 96 * 1024 * 1024, options.waitMs),
    add(...more) {
      for (const object of more) {
        store.put(object);
        allowed.set(sha256(object), md5(object));
      }
      media.allowlist = allow();
    },
  };
  return media;
}

/** A fresh per-request source cache over test media, as the routes create one. */
export function sources(media: Media) {
  return new RequestMediaCache(media);
}

/** A synthetic mono PCM16 WAV whose bytes are distinct per `seed`. */
export function syntheticWav(samples: number, seed = 1, rate = 24000) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(((i * 31 + seed * 977) % 20000) - 10000, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * A broker on a real unix socket speaking the API-to-broker protocol, for
 * tests that run the shipped transport or spawn `main.ts`. Objects are in memory.
 */
export async function socketBroker(socketPath: string, objects: Buffer[]) {
  const { createServer } = await import('node:http');
  const byDigest = new Map(objects.map((bytes) => [sha256(bytes), bytes]));
  const requests: { method: string; url: string; range?: string }[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '', range: req.headers.range });
    const fail = (status: number, code: string) => {
      res.writeHead(status, { 'content-length': 0, 'x-media-error': code });
      res.end();
    };
    const match = /^\/blobs\/([a-f0-9]{64})\.wav$/.exec(req.url ?? '');
    if (!match || (req.method !== 'GET' && req.method !== 'HEAD')) return fail(400, 'bad_request');
    const object = byDigest.get(match[1]!);
    if (!object) return fail(404, 'missing');
    let start = 0;
    let end = object.length - 1;
    const range = req.headers.range;
    if (range !== undefined) {
      const parts = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!parts || Number(parts[1]) > Number(parts[2]) || Number(parts[2]) >= object.length) return fail(400, 'bad_request');
      start = Number(parts[1]);
      end = Number(parts[2]);
    }
    res.writeHead(range ? 206 : 200, {
      'content-length': end - start + 1,
      'x-media-total': object.length,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${object.length}` } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : object.subarray(start, end + 1));
  });
  server.listen(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return {
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** Write a media.allow file allowlisting `objects`. */
export async function writeAllowlist(path: string, objects: Buffer[]) {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, encodeAllowlist(objects.map((bytes) => ({ sha256: sha256(bytes), md5: md5(bytes) }))));
}

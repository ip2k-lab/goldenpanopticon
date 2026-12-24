// The cells of design §3.1 (one media request, API side), against the production
// BrokerMediaStore over an in-memory broker, a real unix-socket broker, and the routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, type Catalog, type Clip } from '../src/catalog.js';
import { publicError } from '../src/error-response.js';
import {
  BrokerMediaStore,
  MAX_MEDIA_BYTES,
  MediaError,
  MediaPool,
  brokerTransport,
  mediaRef,
  type MediaErrorCode,
} from '../src/media-store.js';
import { buildServer } from '../src/server.js';
import { memoryMedia, sha256, socketBroker, type MediaFault } from './media-fixture.js';

const secret = 'synthetic-media-store-secret-32-characters';
const never = new AbortController().signal;
const wav = (n: number, fill = 3) => Buffer.alloc(n, fill);

async function rejectsWith(promise: Promise<unknown>, code: MediaErrorCode | number) {
  await assert.rejects(promise, (error: unknown) => {
    if (typeof code === 'number') return error instanceof HttpError && error.statusCode === code;
    return error instanceof MediaError && error.code === code;
  });
}

test('mediaRef normalizes PostgreSQL bigint strings and rejects anything else with 404', () => {
  const sha = 'a'.repeat(64);
  assert.deepEqual(mediaRef({ audio_sha256: sha, audio_bytes: '48' }), { audio_sha256: sha, audio_bytes: 48 });
  assert.deepEqual(mediaRef({ audio_sha256: sha, audio_bytes: 44 }), { audio_sha256: sha, audio_bytes: 44 });
  for (const row of [
    { audio_sha256: sha, audio_bytes: 43 },
    { audio_sha256: sha, audio_bytes: String(MAX_MEDIA_BYTES + 1) },
    { audio_sha256: sha, audio_bytes: '4.5' },
    { audio_sha256: sha, audio_bytes: '9007199254740993' },
    { audio_sha256: sha, audio_bytes: null },
    { audio_sha256: sha.toUpperCase(), audio_bytes: 48 },
    { audio_sha256: '../' + sha.slice(3), audio_bytes: 48 },
  ])
    assert.throws(() => mediaRef(row), (error: unknown) => error instanceof HttpError && error.statusCode === 404);
});

test('full and ranged reads verify length, total and digest and hand back pooled buffers', async () => {
  const object = wav(200_000, 9);
  object.write('RIFF');
  const media = memoryMedia([object]);
  const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: String(object.length) });
  const full = await media.store.read(ref, undefined, media.play, never);
  assert.ok(full.buffer.equals(object));
  assert.equal(media.play.inUse, object.length);
  full.release();
  full.release();
  assert.equal(media.play.inUse, 0, 'release is idempotent');
  const part = await media.store.read(ref, { start: 0, end: 3 }, media.bulk, never);
  assert.equal(part.buffer.toString('latin1'), 'RIFF');
  assert.deepEqual(media.store.calls.map((c) => [c.method, c.lane, c.range]), [
    ['GET', 'play', undefined],
    ['GET', 'bulk', { start: 0, end: 3 }],
  ]);
  part.release();
  await rejectsWith(media.store.read(ref, { start: 0, end: object.length }, media.play, never), 416);
  assert.equal(media.store.calls.length, 2, 'an unsatisfiable range never reaches the broker');
});

test('broker failures map to fixed public errors and always release the buffer (E8-E10)', async () => {
  const object = wav(4096);
  const cases: [MediaFault, MediaErrorCode, number][] = [
    ['missing', 'media_object_missing', 404],
    ['integrity', 'media_integrity', 503],
    ['short', 'media_integrity', 503],
    ['long', 'media_integrity', 503],
    ['wrong-total', 'media_integrity', 503],
    ['corrupt', 'media_integrity', 503],
    ['unavailable', 'media_unavailable', 503],
    ['denied', 'media_store_denied', 503],
  ];
  for (const [fault, code, status] of cases) {
    const media = memoryMedia([object]);
    media.store.faults.set('*', fault);
    const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: object.length });
    const error = await media.store.read(ref, undefined, media.play, never).catch((e: unknown) => e);
    assert.ok(error instanceof MediaError && error.code === code, fault);
    assert.equal(media.play.inUse, 0, `${fault} released its buffer`);
    const body = publicError(error);
    assert.deepEqual(body, { status, error: 'Media unavailable', ...(status === 503 ? { retryAfter: 5 } : {}) }, fault);
  }
});

test('HEAD skips the pool and checks the advertised size', async () => {
  const object = wav(500);
  const media = memoryMedia([object]);
  const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: object.length });
  await media.store.head(ref, never);
  assert.equal(media.play.inUse, 0);
  assert.deepEqual(media.store.calls.map((c) => [c.method, c.lane]), [['HEAD', 'play']]);
  await rejectsWith(media.store.head({ ...ref, audio_bytes: 499 }, never), 'media_integrity');
  media.store.faults.set('*', 'missing');
  await rejectsWith(media.store.head(ref, never), 'media_object_missing');
});

test('a pool wait over the limit is a 503, and an abandoned waiter leaves the queue (E6, E14 in S2)', async () => {
  const object = wav(1000);
  const media = memoryMedia([object], { play: 1500, waitMs: 40 });
  const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: object.length });
  const first = await media.store.read(ref, undefined, media.play, never);
  await rejectsWith(media.store.read(ref, undefined, media.play, never), 'media_busy');
  assert.equal(media.store.calls.length, 1, 'no broker request while waiting for the pool');
  const leaving = new AbortController();
  const waiting = media.store.read(ref, undefined, media.play, leaving.signal);
  await delay(5);
  assert.equal(media.play.waiting, 1);
  leaving.abort(new Error('client left'));
  await assert.rejects(waiting, /client left/);
  assert.equal(media.play.waiting, 0);
  // Waiters are served in order once the buffer comes back.
  const queued = [media.store.read(ref, undefined, media.play, never), media.store.read(ref, undefined, media.play, never)];
  await delay(5);
  first.release();
  const second = await queued[0]!;
  second.release();
  (await queued[1]!).release();
  assert.equal(media.play.inUse, 0);
  await rejectsWith(new MediaPool('play', 100).acquire(101, never), 'media_busy');
});

test('the call deadline aborts the broker request and releases the buffer (E6 in S3)', async () => {
  const object = wav(1000);
  const media = memoryMedia([object], { timeoutMs: 40 });
  media.store.faults.set('*', 'stall');
  const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: object.length });
  await rejectsWith(media.store.read(ref, undefined, media.play, never), 'media_unavailable');
  assert.equal(media.store.calls[0]!.aborted, true);
  assert.equal(media.play.inUse, 0);
  media.store.faults.clear();
  media.store.delayMs = 200;
  await rejectsWith(media.store.head(ref, never), 'media_unavailable');
  assert.equal(media.store.calls[1]!.aborted, true);
});

test('a caller abort mid-body cancels the broker request with the caller reason (E14 in S3)', async () => {
  const object = wav(1000);
  const media = memoryMedia([object]);
  media.store.faults.set('*', 'stall');
  const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: object.length });
  const controller = new AbortController();
  const reading = media.store.read(ref, undefined, media.bulk, controller.signal);
  await delay(10);
  controller.abort(new Error('route deadline'));
  await assert.rejects(reading, /route deadline/);
  assert.equal(media.store.calls[0]!.aborted, true);
  assert.equal(media.bulk.inUse, 0);
});

test('the unix-socket transport reads through a broker and treats a dead socket as unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-media-'));
  const object = wav(300_000, 5);
  const broker = await socketBroker(join(dir, 'b.sock'), [object]);
  try {
    const store = new BrokerMediaStore(brokerTransport(join(dir, 'b.sock')));
    const pool = new MediaPool('play', 1 << 20);
    const ref = mediaRef({ audio_sha256: sha256(object), audio_bytes: String(object.length) });
    const full = await store.read(ref, undefined, pool, never);
    assert.ok(full.buffer.equals(object));
    full.release();
    const part = await store.read(ref, { start: 10, end: 19 }, pool, never);
    assert.ok(part.buffer.equals(object.subarray(10, 20)));
    part.release();
    await store.head(ref, never);
    await rejectsWith(store.read({ ...ref, audio_sha256: 'b'.repeat(64) }, undefined, pool, never), 'media_object_missing');
    assert.deepEqual(broker.requests.map((r) => [r.method, r.url.length, r.range]), [
      ['GET', 75, undefined],
      ['GET', 75, 'bytes=10-19'],
      ['HEAD', 75, undefined],
      ['GET', 75, undefined],
    ]);
    const dead = new BrokerMediaStore(brokerTransport(join(dir, 'absent.sock')));
    await rejectsWith(dead.read(ref, undefined, pool, never), 'media_unavailable');
    assert.equal(pool.inUse, 0);
  } finally {
    await broker.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** A catalog with one clip; `audio_bytes` as PostgreSQL returns it (a string). */
function oneClip(object: Buffer, patch: Partial<Record<keyof Clip, unknown>> = {}): Catalog {
  const row = {
    clip_id: 'clip_000', speaker_name: 'Synthetic', steam_id: '76561198000000000', recorded_at: null,
    round_time_ms: 1, transcript: 'synthetic', audio_path: 'unused.wav', duration_ms: 1,
    audio_bytes: String(object.length), audio_sha256: sha256(object), demo_id: 'demo', map: 'cp_synthetic',
    round_number: 1, demo_time_ms: 1, identity_state: 'verified', quality: 'synthetic', ...patch,
  } as unknown as Clip;
  return {
    policy: async () => '0',
    snapshot: async () => ({ snapshot_id: '1', expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
    search: async () => [row],
    summary: async () => ({ count: 1, bytes: object.length }),
  } as unknown as Catalog;
}

async function audioUrl(app: ReturnType<typeof buildServer>) {
  const { token } = (await app.inject('/api/search?limit=1')).json();
  return '/api/clips/clip_000/audio?' + new URLSearchParams({ token });
}

test('routes: allowlist, range and broker failures are refused before any media header (E3, E4, E8-E10)', async () => {
  const object = wav(4096);
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const unlisted = memoryMedia([], { notAllowed: [object] });
    let app = buildServer(oneClip(object), unlisted, secret);
    let response = await app.inject(await audioUrl(app));
    assert.equal(response.statusCode, 404);
    assert.equal(unlisted.store.calls.length, 0, 'an unlisted digest never reaches the broker');
    await app.close();

    const media = memoryMedia([object]);
    app = buildServer(oneClip(object), media, secret);
    const url = await audioUrl(app);
    response = await app.inject({ url, headers: { range: 'bytes=4096-4100' } });
    assert.equal(response.statusCode, 416);
    assert.equal(response.headers['content-range'], 'bytes */4096');
    assert.equal(media.store.calls.length, 0);

    response = await app.inject({ url, headers: { range: 'bytes=0-3' } });
    assert.equal(response.statusCode, 206);
    assert.equal(response.headers['content-range'], 'bytes 0-3/4096');
    assert.equal(response.rawPayload.length, 4);
    response = await app.inject({ url, method: 'HEAD' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-length'], '4096');
    assert.equal(media.play.inUse, 0);

    for (const [fault, status] of [['missing', 404], ['integrity', 503], ['corrupt', 503], ['unavailable', 503], ['denied', 503]] as const) {
      media.store.faults.set('*', fault);
      response = await app.inject(url);
      assert.equal(response.statusCode, status, fault);
      assert.deepEqual(response.json(), { error: 'Media unavailable' }, fault);
      assert.equal(response.headers['accept-ranges'], undefined, `${fault}: no media header was sent`);
      assert.equal(response.headers['retry-after'], status === 503 ? '5' : undefined, fault);
      assert.equal(media.play.inUse, 0, fault);
    }
    await app.close();
  } finally {
    console.error = original;
  }
  // The journal names the failure class only: no digest, socket path or bucket.
  const media = errors.filter((line) => line.includes('"event":"media_'));
  assert.deepEqual(media.map((line) => JSON.parse(line).event).sort(), [
    'media_integrity', 'media_integrity', 'media_object_missing', 'media_store_denied', 'media_unavailable',
  ]);
  for (const line of errors) assert.doesNotMatch(line, /[a-f0-9]{64}|\.sock|blobs\/|bucket/i);
});

test('routes: a client gone during the broker read aborts it and frees the buffer (E14 in S3)', async () => {
  const object = wav(4096);
  const media = memoryMedia([object]);
  media.store.delayMs = 200;
  const app = buildServer(oneClip(object), media, secret);
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const url = await audioUrl(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };
    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${port}${url}`, { signal: controller.signal }).catch(() => undefined);
    await delay(50);
    controller.abort();
    await request;
    for (let i = 0; i < 50 && !media.store.calls[0]?.aborted; i++) await delay(10);
    assert.equal(media.store.calls[0]!.aborted, true);
    assert.equal(media.play.inUse, 0);
    assert.deepEqual(errors, [], 'a client disconnect is not a server failure');
  } finally {
    console.error = original;
    await app.close();
  }
});

test('routes: a paused client holds the buffer until the send deadline, then is cut off (E11-E13)', async () => {
  // Larger than loopback socket buffers, so a paused reader really applies backpressure.
  const object = wav(24 * 1024 * 1024, 1);
  const media = memoryMedia([object]);
  media.sendDeadlineMs = 1000;
  const app = buildServer(oneClip(object), media, secret);
  try {
    const url = await audioUrl(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };

    // E11: a reader that drains releases the buffer.
    const full = await fetch(`http://127.0.0.1:${port}${url}`);
    assert.equal((await full.arrayBuffer()).byteLength, object.length);
    for (let i = 0; i < 50 && media.play.inUse; i++) await delay(10);
    assert.equal(media.play.inUse, 0);

    // E12 then E13: headers arrive, the client stops reading.
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(`GET ${url} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    await once(socket, 'data');
    socket.pause();
    await delay(150);
    assert.equal(media.play.inUse, object.length, 'the buffer is held while the client is paused');
    socket.on('error', () => {});
    for (let i = 0; i < 500 && media.play.inUse; i++) await delay(10);
    assert.equal(media.play.inUse, 0, 'the send deadline released the buffer of a paused client');
    socket.destroy();
  } finally {
    await app.close();
  }
});

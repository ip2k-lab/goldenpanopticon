// ZIP export against broker media: the member-1 pre-read, integrity failures
// mid-archive and policy changes between the pre-read and re-authorization.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Catalog, Clip } from '../src/catalog.js';
import { buildServer } from '../src/server.js';
import { memoryMedia, sha256, syntheticWav, type TestMedia } from './media-fixture.js';

const secret = 'synthetic-zip-media-secret-at-least-32-chars';
const EOCD = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const ZIP64_EOCD = Buffer.from([0x50, 0x4b, 0x06, 0x06]);
const objects = [1, 2, 3, 4].map((seed) => syntheticWav(2000, seed));

function catalog(state: { epoch: string }): Catalog {
  const rows = objects.map((object, i) => ({
    clip_id: `clip_00${i}`, speaker_name: 'Synthetic', steam_id: '76561198000000000', recorded_at: null,
    round_time_ms: 1, transcript: 'synthetic', audio_path: 'unused.wav', duration_ms: 1,
    audio_bytes: String(object.length), audio_sha256: sha256(object), demo_id: 'demo', map: 'cp_synthetic',
    round_number: 1, demo_time_ms: 1, identity_state: 'verified', quality: 'synthetic',
  })) as unknown as Clip[];
  const pick = (ids?: string[]) => rows.filter((row) => !ids || ids.includes(row.clip_id));
  return {
    policy: async () => state.epoch,
    snapshot: async () => ({ snapshot_id: '1', expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
    search: async (_s: string, _f: unknown, _a: string, limit: number, ids?: string[]) => pick(ids).slice(0, limit),
    summary: async (_s: string, _f: unknown, ids?: string[]) => ({
      count: pick(ids).length,
      bytes: pick(ids).reduce((n, row) => n + Number(row.audio_bytes), 0),
    }),
  } as unknown as Catalog;
}

/**
 * An export through inject(), for outcomes that end cleanly. A rejected
 * inject() (a stream destroyed after its headers) fails the test rather than
 * being hidden; such outcomes are read with exportOverHttp below.
 */
async function exportAll(media: TestMedia, state = { epoch: '0' }) {
  const app = buildServer(catalog(state), media, secret);
  try {
    const { token } = (await app.inject('/api/search')).json();
    return await app.inject({
      method: 'POST', url: '/api/export',
      payload: { token, mode: 'selected', ids: ['clip_000', 'clip_001', 'clip_002', 'clip_003'] },
    });
  } finally {
    await app.close();
  }
}

/**
 * The same export over a real socket. inject() rejects once the stream is
 * destroyed after its headers, which would hide the bytes already sent; this
 * collects every byte the client received and whether the body completed.
 */
async function exportOverHttp(media: TestMedia, state = { epoch: '0' }) {
  const app = buildServer(catalog(state), media, secret);
  try {
    const { token } = (await app.inject('/api/search')).json();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const body = JSON.stringify({ token, mode: 'selected', ids: ['clip_000', 'clip_001', 'clip_002', 'clip_003'] });
    return await new Promise<{ statusCode: number; payload: Buffer; complete: boolean }>((resolve, reject) => {
      let answered = false;
      const req = request({
        host: '127.0.0.1', port, method: 'POST', path: '/api/export', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        answered = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', () => {}); // a truncated body is the outcome under test
        res.on('close', () => resolve({ statusCode: res.statusCode!, payload: Buffer.concat(chunks), complete: res.complete }));
      });
      req.on('error', (error) => { if (!answered) reject(error); });
      req.end(body);
    });
  } finally {
    await app.close();
  }
}

const entry = (i: number) => Buffer.from(`clips/1/clip_00${i}.wav`);
const finished = (payload: Buffer) => payload.includes(EOCD) || payload.includes(ZIP64_EOCD);

test('a complete export reads each member once and releases every buffer', async () => {
  const media = memoryMedia(objects);
  const response = await exportAll(media);
  assert.equal(response.statusCode, 200);
  for (const i of [0, 1, 2, 3]) assert.ok(response.rawPayload.includes(entry(i)));
  assert.ok(finished(response.rawPayload));
  assert.equal(media.store.calls.filter((c) => c.method === 'GET').length, 4);
  assert.ok(media.store.calls.every((c) => c.lane === 'bulk'));
  assert.equal(media.bulk.inUse, 0);
});

test('a digest mismatch on member 3 leaves no entry for it and no central directory', async () => {
  const media = memoryMedia(objects);
  media.store.faults.set(sha256(objects[2]!), 'corrupt');
  const response = await exportOverHttp(media);
  assert.equal(response.statusCode, 200, 'headers were already sent for member 1');
  assert.equal(response.complete, false, 'the body was cut off, not ended cleanly');
  assert.ok(response.payload.includes(entry(0)) && response.payload.includes(entry(1)));
  assert.ok(!response.payload.includes(entry(2)), 'no entry for the bad member');
  assert.ok(!response.payload.includes(entry(3)));
  assert.ok(!finished(response.payload), 'no central directory');
  await delay(20);
  assert.equal(media.bulk.inUse, 0, 'no buffer leaked');
});

test('a policy change between the member-1 pre-read and its re-authorization writes nothing', async () => {
  const media = memoryMedia(objects);
  const state = { epoch: '0' };
  const read = media.store.read.bind(media.store);
  media.store.read = async (...args) => {
    const held = await read(...args);
    state.epoch = '1'; // the policy changes once member 1 is in memory
    return held;
  };
  const response = await exportOverHttp(media, state);
  assert.ok(!(response.statusCode === 200 && response.complete), 'the client did not get a finished download');
  assert.ok(!response.payload.includes(entry(0)), 'member 1 was not written');
  assert.ok(!finished(response.payload), 'no central directory');
  await delay(20);
  assert.equal(media.store.calls.length, 1, 'only the pre-read happened');
  assert.equal(media.bulk.inUse, 0, 'the pre-read buffer was released');
});

test('an unreachable or missing member 1 is refused before any ZIP header', async () => {
  for (const [fault, status] of [['unavailable', 503], ['denied', 503], ['missing', 404]] as const) {
    const media = memoryMedia(objects);
    media.store.faults.set('*', fault);
    const response = await exportAll(media);
    assert.equal(response.statusCode, status, fault);
    assert.deepEqual(response.json(), { error: 'Media unavailable' });
    assert.equal(response.headers['content-disposition'], undefined);
    assert.equal(response.headers['retry-after'], status === 503 ? '5' : undefined);
    assert.equal(media.bulk.inUse, 0);
  }
});

test('a member outside the allowlist refuses the export before any broker request', async () => {
  const media = memoryMedia(objects.slice(0, 3), { notAllowed: [objects[3]!] });
  const response = await exportAll(media);
  assert.equal(response.statusCode, 404);
  assert.equal(media.store.calls.length, 0);
});

test('a client gone during the member-1 pre-read is not a server failure', async () => {
  const media = memoryMedia(objects);
  media.store.delayMs = 200;
  const app = buildServer(catalog({ epoch: '0' }), media, secret);
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const { token } = (await app.inject('/api/search')).json();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };
    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${port}/api/export`, {
      method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, mode: 'selected', ids: ['clip_000'] }),
    }).catch(() => undefined);
    await delay(50);
    controller.abort();
    await request;
    for (let i = 0; i < 50 && !media.store.calls[0]?.aborted; i++) await delay(10);
    assert.equal(media.store.calls[0]!.aborted, true);
    assert.equal(media.bulk.inUse, 0);
    assert.deepEqual(errors, []);
  } finally {
    console.error = original;
    await app.close();
  }
});

test('clients gone during the member-1 pre-read give back their export slots', async () => {
  // Two disconnects fill both global export slots if either early exit leaks
  // one. `honoured` covers the read rejecting on abort; otherwise the read
  // ignores the abort and completes after the client has gone.
  for (const honoured of [true, false]) {
    const media = memoryMedia(objects);
    const read = media.store.read.bind(media.store);
    const reads: Promise<unknown>[] = [];
    media.store.read = (ref, range, pool, signal) => {
      const settled = read(ref, range, pool, honoured ? signal : new AbortController().signal);
      reads.push(settled.catch(() => undefined));
      return settled;
    };
    const app = buildServer(catalog({ epoch: '0' }), media, secret);
    try {
      const { token } = (await app.inject('/api/search')).json();
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as AddressInfo;
      for (const [index, client] of ['198.51.100.1', '198.51.100.2'].entries()) {
        media.store.delayMs = 200;
        const controller = new AbortController();
        const request = fetch(`http://127.0.0.1:${port}/api/export`, {
          method: 'POST', signal: controller.signal,
          headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
          body: JSON.stringify({ token, mode: 'selected', ids: ['clip_000'] }),
        }).catch(() => undefined);
        for (let i = 0; i < 50 && reads.length <= index; i++) await delay(10);
        assert.equal(reads.length, index + 1, 'the pre-read started before the disconnect');
        controller.abort();
        await request;
        await Promise.all(reads);
        await delay(20);
      }
      media.store.delayMs = 0;
      const after = await app.inject({
        method: 'POST', url: '/api/export', remoteAddress: '198.51.100.3',
        payload: { token, mode: 'selected', ids: ['clip_000'] },
      });
      assert.equal(after.statusCode, 200, `export after two disconnects (abort honoured: ${honoured})`);
      assert.ok(finished(after.rawPayload));
      assert.equal(media.bulk.inUse, 0);
    } finally {
      await app.close();
    }
  }
});

test('a client gone before the member-1 pre-read gets no broker request and gives back its slot', async () => {
  // DESIGN 3.1 E14 in S0/S1: a client that leaves while the catalog is still
  // resolving its selection ends the export with no store read at all.
  const media = memoryMedia(objects);
  const slow = catalog({ epoch: '0' });
  const snapshot = slow.snapshot.bind(slow);
  let gate: { started: () => void; release: Promise<void> } | undefined;
  slow.snapshot = (async (...args: Parameters<Catalog['snapshot']>) => {
    const held = gate;
    if (held) {
      gate = undefined;
      held.started();
      await held.release;
    }
    return snapshot(...args);
  }) as Catalog['snapshot'];
  const app = buildServer(slow, media, secret);
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const { token } = (await app.inject('/api/search')).json();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    let policies = 0;
    const policy = slow.policy.bind(slow);
    slow.policy = async () => { policies++; return policy(); };
    for (const client of ['198.51.100.1', '198.51.100.2']) {
      let open!: () => void;
      const release = new Promise<void>((resolve) => { open = resolve; });
      const started = new Promise<void>((resolve) => { gate = { started: resolve, release }; });
      const before = policies;
      const controller = new AbortController();
      const request = fetch(`http://127.0.0.1:${port}/api/export`, {
        method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
        body: JSON.stringify({ token, mode: 'selected', ids: ['clip_000'] }),
      }).catch(() => undefined);
      await started; // the handler is inside its catalog resolution
      controller.abort();
      await request;
      await delay(20);
      open();
      // The handler re-authorizes (policy) just before the pre-read would start.
      for (let i = 0; i < 100 && policies === before; i++) await delay(5);
      assert.ok(policies > before, 'the handler reached its authorization');
      await delay(50);
      assert.equal(media.store.calls.length, 0, `no broker request for a departed client (${client})`);
    }
    const after = await app.inject({
      method: 'POST', url: '/api/export', remoteAddress: '198.51.100.3',
      payload: { token, mode: 'selected', ids: ['clip_000'] },
    });
    assert.equal(after.statusCode, 200, 'both export slots were given back');
    assert.ok(finished(after.rawPayload));
    assert.equal(media.bulk.inUse, 0);
    assert.deepEqual(errors, []);
  } finally {
    console.error = original;
    await app.close();
  }
});

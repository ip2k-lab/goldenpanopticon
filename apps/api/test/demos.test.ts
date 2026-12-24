// The demo record and the session list's demo fields.
// Demo bytes are public objects on the demo CDN; this API only names their URL.
// Synthetic bytes and ids only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { DemoPublished, encodeDemoPublished } from '../src/demo-published.js';
import {
  DEMO_RECORD_RATE, demoBaseFromEnvironment, demoFileName, demoMediaFromEnvironment, registerDemoRoutes, watchLinkFromEnvironment,
  type DemoCatalog, type DemoMedia, type DemoSession,
} from '../src/demos.js';
import { publicError } from '../src/error-response.js';
import { HttpError } from '../src/catalog.js';
import { registerSessionRoutes, type SessionCatalog } from '../src/sessions.js';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
const synthetic = (n: number, fill: number) => {
  const bytes = Buffer.alloc(n, fill);
  bytes.write('HL2DEMO\0', 0, 'latin1');
  return bytes;
};

class FakeCatalog implements DemoCatalog {
  snapshotId = '41';
  published = new Map<string, DemoSession>();
  ready = true;
  async snapshot() { return this.snapshotId ? { snapshot_id: this.snapshotId, expires_at: '2999-01-01T00:00:00.000Z' } : undefined; }
  async session(_snapshot: string, id: string) {
    if (!this.ready) throw new HttpError(503, 'Session directory publication is not ready');
    return this.published.get(id);
  }
}

async function harness(base: string | null = '/watch/demo') {
  const a = synthetic(300_000, 1);
  const b = synthetic(5_000, 2);
  const notUploaded = synthetic(4_000, 3);
  const unpublished = synthetic(6_000, 4);
  const catalog = new FakeCatalog();
  catalog.published.set(sha256(a), { demo_id: sha256(a), recorded_at: '2026-01-02T03:04:05.000Z', map: 'cp_synthetic' });
  catalog.published.set(sha256(b), { demo_id: sha256(b), recorded_at: null, map: null });
  catalog.published.set(sha256(notUploaded), { demo_id: sha256(notUploaded), recorded_at: null, map: 'cp_synthetic' });
  const demos: DemoMedia = {
    published: DemoPublished.parse(encodeDemoPublished([a, b, unpublished].map((o) => ({ sha256: sha256(o), md5: md5(o), bytes: o.length })))),
    base: base ?? undefined,
    watchLink: false,
  };
  // As buildServer: unknown query parameters are refused, not stripped.
  const app = Fastify({ trustProxy: false, ajv: { customOptions: { removeAdditional: false } } });
  app.register(rateLimit, { global: false, cache: 10000 });
  app.setErrorHandler((err, _req, reply) => {
    const result = publicError(err);
    if (result.retryAfter) reply.header('Retry-After', String(result.retryAfter));
    reply.code(result.status).send({ error: result.error });
  });
  registerDemoRoutes(app, catalog, demos);
  await app.ready();
  const get = async (o: Buffer | string, suffix = '') => app.inject(`/api/demos/${typeof o === 'string' ? o : sha256(o)}${suffix}`);
  return { app, catalog, demos, a, b, notUploaded, unpublished, get, close: () => app.close() };
}

test('the record names the public object URL only for a published session whose object is uploaded', async () => {
  const h = await harness();
  try {
    const record = (await h.get(h.a)).json();
    assert.deepEqual(record, {
      id: sha256(h.a), name: 'cp_synthetic-20260102-0304Z.dem', map: 'cp_synthetic', recorded_at: '2026-01-02T03:04:05.000Z',
      watchable: true, url: `/watch/demo/${sha256(h.a)}.dem`, bytes: 300_000,
    });
    assert.ok(!JSON.stringify(record).includes('token'), 'no token in the record or the URL');
    const pending = (await h.get(h.notUploaded)).json();
    assert.equal(pending.watchable, false, 'published but not uploaded yet');
    assert.equal(pending.url, undefined);
    const missing = await h.get(h.unpublished);
    assert.equal(missing.statusCode, 404, 'uploaded but its session is not published (withdrawn, blocked, absent)');
    assert.deepEqual(missing.json(), { error: 'Demo unavailable' });
    assert.equal((await h.get('A'.repeat(64))).statusCode, 400, 'the id is a lowercase sha256');
    assert.equal((await h.get(h.a, '?token=x')).statusCode, 400, 'no query parameters');
    assert.equal((await h.get(h.a, '/file')).statusCode, 404, 'there is no byte route');
  } finally { await h.close(); }
});

test('authority is read on every request: a withdrawal or block that removes the session stops the URL at once; no publication is 503', async () => {
  const h = await harness();
  try {
    assert.equal((await h.get(h.a)).json().watchable, true);
    h.catalog.published.delete(sha256(h.a));
    assert.equal((await h.get(h.a)).statusCode, 404);
    h.catalog.ready = false;
    assert.equal((await h.get(h.b)).statusCode, 503);
    h.catalog.ready = true;
    h.catalog.snapshotId = '';
    assert.equal((await h.get(h.b)).statusCode, 503);
  } finally { await h.close(); }
});

test('cross-origin base: the URL is absolute on the configured host; no base names no URL', async () => {
  const cdn = await harness('https://demos.example.test');
  try {
    assert.equal((await cdn.get(cdn.a)).json().url, `https://demos.example.test/${sha256(cdn.a)}.dem`);
  } finally { await cdn.close(); }
  const off = await harness(null);
  try {
    const record = (await off.get(off.a)).json();
    assert.equal(record.watchable, false);
    assert.equal(record.url, undefined);
  } finally { await off.close(); }
});

test('the record budget is per client and answers 429 with Retry-After', async () => {
  const h = await harness();
  try {
    for (let i = 0; i < DEMO_RECORD_RATE; i++) assert.equal((await h.get(h.a)).statusCode, 200);
    const limited = await h.get(h.a);
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers['retry-after']) >= 1);
  } finally { await h.close(); }
});

test('DEMO_PUBLIC_BASE is a same-origin path or an https origin; DEMO_WATCH_LINK is 0 or 1', () => {
  assert.equal(demoBaseFromEnvironment({}), undefined);
  assert.equal(demoBaseFromEnvironment({ DEMO_PUBLIC_BASE: '' }), undefined);
  for (const [value, base] of [['/watch/demo', '/watch/demo'], ['/watch/demo/', '/watch/demo'], ['https://demos.example.test', 'https://demos.example.test'],
    ['https://demos.example.test/', 'https://demos.example.test'], ['https://cdn.example.test:8443/gp-demos', 'https://cdn.example.test:8443/gp-demos'],
    ['https://demos.goldenpanopticon.com', 'https://demos.goldenpanopticon.com']] as const)
    assert.equal(demoBaseFromEnvironment({ DEMO_PUBLIC_BASE: value }), base, value);
  for (const bad of ['http://demos.example.test', '//demos.example.test', 'demos', '/watch/../api', '/watch/./demo', 'https://demos.example.test?x=1',
    'https://user@demos.example.test', 'javascript:alert(1)', '/watch demo', 'https://Demos.example.test'])
    assert.throws(() => demoBaseFromEnvironment({ DEMO_PUBLIC_BASE: bad }), /same-origin path or an https origin/, bad);
  assert.equal(watchLinkFromEnvironment({}), false);
  assert.equal(watchLinkFromEnvironment({ DEMO_WATCH_LINK: '0' }), false);
  assert.equal(watchLinkFromEnvironment({ DEMO_WATCH_LINK: '1' }), true);
  assert.throws(() => watchLinkFromEnvironment({ DEMO_WATCH_LINK: 'yes' }), /0 or 1/);
  assert.equal(demoFileName({ demo_id: 'a'.repeat(64), recorded_at: null, map: 'pl_odd name/../x' }), 'pl_odd_name_.._x-undated.dem');
});

test('demos.published bytes match the receiver writer (the deployment tests/test_tf2_demo_objects.py VECTOR)', () => {
  const file = encodeDemoPublished([
    { sha256: 'a'.repeat(64), md5: 'b'.repeat(32), bytes: 1072 },
    { sha256: '1'.repeat(64), md5: 'e'.repeat(32), bytes: 2 * 1024 ** 3 },
  ]);
  assert.equal(file.length, 160);
  assert.equal(sha256(file), 'a1bd3f14548bcb8ae039288e5593a5a5bee2adc83b88e80635398455339bfd95');
  const list = DemoPublished.parse(file);
  assert.deepEqual(list.get('1'.repeat(64)), { sha256: '1'.repeat(64), md5: 'e'.repeat(32), bytes: 2 * 1024 ** 3 });
  assert.equal(list.has('c'.repeat(64)), false);
  for (const broken of [file.subarray(0, 47), Buffer.concat([Buffer.from('TF2DALW1'), file.subarray(8)]), Buffer.concat([file, Buffer.alloc(1)])])
    assert.throws(() => DemoPublished.parse(broken));
  const corrupt = Buffer.from(file);
  corrupt[100] ^= 1;
  assert.throws(() => DemoPublished.parse(corrupt), /digest/);
});

test('an absent, empty or malformed demos.published names no demo and never stops the API', () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-published-'));
  try {
    const reasons: string[] = [];
    const errors = console.error;
    console.error = (line: string) => { reasons.push(JSON.parse(line).reason); };
    try {
      const empty = join(dir, 'empty'), bad = join(dir, 'bad'), good = join(dir, 'good');
      writeFileSync(empty, '');
      writeFileSync(bad, 'not a list');
      writeFileSync(good, encodeDemoPublished([{ sha256: 'a'.repeat(64), md5: 'b'.repeat(32), bytes: 1072 }]));
      for (const path of [undefined, join(dir, 'absent'), empty, bad])
        assert.equal(demoMediaFromEnvironment({ MEDIA_DEMO_PUBLISHED: path }).published.count, 0, String(path));
      const media = demoMediaFromEnvironment({ MEDIA_DEMO_PUBLISHED: good, DEMO_PUBLIC_BASE: '/watch/demo', DEMO_WATCH_LINK: '1' });
      assert.deepEqual([media.published.count, media.base, media.watchLink], [1, '/watch/demo', true]);
    } finally { console.error = errors; }
    assert.deepEqual(reasons, ['absent', 'absent', 'invalid'], 'fixed reasons, never the path');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('session rows carry watchable and demo_url, and the list carries watch_link, off by default', async () => {
  const listed = 'b'.repeat(64);
  const other = 'c'.repeat(64);
  const catalog: SessionCatalog = {
    policy: async () => '1',
    snapshot: async () => ({ snapshot_id: '7', expires_at: '2999-01-01T00:00:00.000Z' }),
    list: async () => ({ total: 2, players_scale: null, sessions: [listed, other].map((demo_id) => ({ demo_id, recorded_at: null, map: null, active_players: 1, average_players: 1, lines: 0 })) }),
  };
  const secret = 'synthetic-session-secret-32-characters';
  const published = { has: (id: string) => id === listed };
  for (const [demos, link, urls] of [
    [undefined, false, [undefined, undefined]],
    [{ published, base: undefined, watchLink: true }, true, [undefined, undefined]],
    [{ published, base: '/watch/demo', watchLink: false }, false, [`/watch/demo/${listed}.dem`, undefined]],
    [{ published, base: 'https://demos.example.test', watchLink: true }, true, [`https://demos.example.test/${listed}.dem`, undefined]],
  ] as const) {
    const app = Fastify();
    registerSessionRoutes(app, catalog, secret, demos);
    const body = (await app.inject('/api/sessions')).json();
    assert.equal(body.watch_link, link);
    assert.deepEqual(body.sessions.map((s: { demo_url?: string }) => s.demo_url), urls);
    assert.deepEqual(body.sessions.map((s: { watchable: boolean }) => s.watchable), urls.map((url) => url !== undefined));
    await app.close();
  }
});

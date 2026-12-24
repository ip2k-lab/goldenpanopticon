// The built broker with its real preload (node --import ./dist/instrument.js), the
// real SDK and its real transport, sending to a loopback relay this test runs in
// place of Caddy's 127.0.0.1:8789/envelope. A local stub plays the store and
// refuses every request. Planted synthetic markers must never reach the relay,
// and no trace header may reach the store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { encodeAllowlist } from '../src/media-allowlist.js';

const broker = fileURLToPath(new URL('..', import.meta.url));
const dist = join(broker, 'dist') + '/';
const digest = 'ab'.repeat(32);
const md5 = 'cd'.repeat(16);
const bucket = 'synthetic-bucket-marker';
const accessKey = 'AKIASYNTHETICMARKER';
const secretKey = 'synthetic-secret-marker';
// Synthetic only: the three Steam ID shapes and the store's own values.
const MARKERS = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]', digest, md5, bucket, accessKey, secretKey, 'blobs/'];
const DSN = 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123';
const RELEASE = 'c'.repeat(40);

type Item = [Record<string, unknown>, any];

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
const stop = (server: Server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });

/** The relay: every envelope body as received, and its items. */
async function relay() {
  const bodies: string[] = [];
  const paths: string[] = [];
  const { server, url } = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      paths.push(`${req.method} ${req.url}`);
      const raw = Buffer.concat(chunks);
      bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
      res.writeHead(200).end('{}');
    });
  });
  const items = (): Item[] => bodies.flatMap((body) => {
    const lines = body.split('\n').filter(Boolean).slice(1);
    const out: Item[] = [];
    for (let i = 0; i + 1 < lines.length; i += 2) out.push([JSON.parse(lines[i]!), JSON.parse(lines[i + 1]!)]);
    return out;
  });
  return { server, tunnel: url + '/envelope', bodies, paths, items };
}

/** The store: refuses everything with 403 AccessDenied and records each request's headers. */
async function store() {
  const seen: IncomingHttpHeaders[] = [];
  const { server, url } = await listen((req, res) => {
    seen.push(req.headers);
    req.resume();
    res.writeHead(403, { 'content-type': 'application/xml' })
      .end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
  });
  return { server, url, seen };
}

function run(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', './dist/instrument.js', 'dist/main.js', ...args],
    { cwd: broker, env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const exited = once(child, 'exit').then(([code]) => code as number | null);
  return { child, exited, output: () => output };
}

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-broker-telemetry-'));
  await writeFile(join(dir, 'spaces-read'), JSON.stringify({ access_key_id: accessKey, secret_access_key: secretKey }), { mode: 0o600 });
  return dir;
}

function storeEnv(dir: string, endpoint: string) {
  return { MEDIA_S3_ENDPOINT: endpoint, MEDIA_S3_BUCKET: bucket, MEDIA_S3_REGION: 'us-east-1', MEDIA_S3_PATH_STYLE: '1',
    MEDIA_S3_CREDENTIAL_FILE: join(dir, 'spaces-read') };
}

function assertClean(bodies: string[], seen: IncomingHttpHeaders[]) {
  const all = bodies.join('\n');
  for (const marker of MARKERS) assert.ok(!all.includes(marker), `${marker} reached the relay`);
  for (const headers of seen) {
    for (const name of ['sentry-trace', 'baggage', 'traceparent', 'tracestate'])
      assert.equal(headers[name], undefined, `${name} reached the store`);
  }
}

test('without a DSN the preload does nothing and main.js still exits 2 with its usage text', async () => {
  const sink = await relay();
  try {
    for (const args of [['--import', './dist/instrument.js', 'dist/main.js'], ['dist/main.js']]) {
      const child = spawn(process.execPath, args, { cwd: broker, env: { PATH: process.env.PATH ?? '', SENTRY_TUNNEL: sink.tunnel,
        SENTRY_RELEASE: RELEASE }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stderr.on('data', (chunk) => { output += chunk; });
      const [code] = await once(child, 'exit');
      assert.equal(code, 2, output);
      assert.match(output, /usage: main\.js serve/);
    }
    // A DSN without the loopback relay is also off: the broker has no other egress.
    const child = spawn(process.execPath, ['--import', './dist/instrument.js', 'dist/main.js'], { cwd: broker,
      env: { PATH: process.env.PATH ?? '', SENTRY_DSN: DSN, SENTRY_RELEASE: RELEASE, SENTRY_TUNNEL: 'http://localhost:1/envelope' } });
    assert.equal((await once(child, 'exit'))[0], 2);
    assert.deepEqual(sink.paths, []);
  } finally {
    await stop(sink.server);
  }
});

test('an inventory failure is one InventoryFailure event with its fixed reason, flushed before exit, with no spans', async () => {
  const sink = await relay();
  const s3 = await store();
  const dir = await scratch();
  try {
    const job = run(['inventory', 'synthetic-nonce-0001'], { SENTRY_DSN: DSN, SENTRY_RELEASE: RELEASE, SENTRY_TUNNEL: sink.tunnel,
      STATE_DIRECTORY: dir, ...storeEnv(dir, s3.url) });
    assert.equal(await job.exited, 1, job.output());
    assert.match(job.output(), /"media_inventory_failed","error":"store denied"/);
    assert.ok(s3.seen.length >= 1, 'the store was asked');
    assertClean(sink.bodies, s3.seen);
    assert.ok(sink.paths.every((path) => path === 'POST /envelope'), sink.paths.join());
    const items = sink.items();
    const events = items.filter(([header]) => header.type === 'event').map(([, event]) => event);
    assert.equal(events.length, 1, JSON.stringify(items.map(([header]) => header.type)));
    const [event] = events;
    assert.equal(event.release, RELEASE);
    assert.equal(event.environment, 'production');
    assert.equal(event.transaction, 'Media inventory');
    assert.deepEqual(event.tags, { 'broker.mode': 'inventory', 'error.class': 'InventoryFailure', 'error.reason': 'store denied' });
    assert.deepEqual(event.fingerprint, ['media-broker', 'inventory', 'InventoryFailure', 'store denied']);
    const value = event.exception.values.at(-1);
    assert.deepEqual([value.type, value.value], ['InventoryFailure', 'InventoryFailure']);
    const frames = event.exception.values.flatMap((v: any) => v.stacktrace?.frames ?? []);
    assert.ok(frames.length > 0 && frames.every((frame: any) => frame.filename.startsWith(dist) && frame.in_app), JSON.stringify(frames));
    assert.ok(frames.some((frame: any) => frame.filename === dist + 'inventory.js'));
    assert.ok(!items.some(([header]) => header.type === 'span' || header.type === 'transaction'), 'inventory mode records no spans');
  } finally {
    await Promise.all([stop(sink.server), stop(s3.server), rm(dir, { recursive: true, force: true })]);
  }
});

test('serve continues a sampled caller trace with fixed span names and flushes on SIGTERM', async () => {
  const sink = await relay();
  const s3 = await store();
  const dir = await scratch();
  const socket = join(dir, 'broker.sock');
  await writeFile(join(dir, 'media.allow'), encodeAllowlist([{ sha256: digest, md5 }]));
  try {
    const job = run(['serve'], { SENTRY_DSN: DSN, SENTRY_RELEASE: RELEASE, SENTRY_TUNNEL: sink.tunnel,
      MEDIA_ALLOWLIST: join(dir, 'media.allow'), MEDIA_BROKER_LISTEN_PATH: socket, ...storeEnv(dir, s3.url) });
    const deadline = Date.now() + 10_000;
    while (!job.output().includes('media_broker_ready')) {
      if (Date.now() > deadline) throw new Error('broker did not start: ' + job.output());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const trace = '1'.repeat(32);
    const call = (method: string) => new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: socket, method, path: `/blobs/${digest}.wav`, agent: false, headers: {
        'sentry-trace': `${trace}-${'2'.repeat(16)}-1`,
        baggage: `sentry-trace_id=${trace},sentry-sampled=true,sentry-transaction=${encodeURIComponent(MARKERS[0]!)},sentry-user=${encodeURIComponent(MARKERS[2]!)}`,
        cookie: `steam=${MARKERS[1]}`, 'user-agent': MARKERS[0]!,
      } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(await call('GET'), 503);
    assert.equal(await call('HEAD'), 503);
    job.child.kill('SIGTERM');
    assert.equal(await job.exited, 0, job.output());
    assertClean(sink.bodies, s3.seen);
    const items = sink.items();
    assert.ok(!items.some(([header]) => header.type === 'event'), 'a refused read is an answer, not a broker error');
    const spans = items.flatMap(([header, payload]) => header.type === 'span' ? payload.items ?? [payload] : []);
    const segments = spans.filter((span: any) => span.is_segment);
    // The SDK never records HEAD (or OPTIONS) requests, so only the read has a span.
    assert.deepEqual(segments.map((span: any) => span.name), ['Media read']);
    for (const span of segments) {
      assert.equal(span.trace_id, trace, 'the caller trace continues');
      const attributes = Object.fromEntries(Object.entries(span.attributes).map(([key, value]: [string, any]) => [key, value?.value ?? value]));
      assert.equal(attributes['sentry.op'], 'http.server');
      assert.equal(attributes['http.response.status_code'], 503);
    }
  } finally {
    await Promise.all([stop(sink.server), stop(s3.server), rm(dir, { recursive: true, force: true })]);
  }
});

test('a stray rejection still ends the process, as plain Node does, after one flushed event', async () => {
  const sink = await relay();
  try {
    const stray = `setTimeout(() => {}, 10_000); Promise.reject(new TypeError(${JSON.stringify(MARKERS.join(' '))}));`;
    const exit = async (preload: boolean) => {
      const child = spawn(process.execPath, [...(preload ? ['--import', './dist/instrument.js'] : []), '--input-type=module', '-e', stray],
        { cwd: broker, env: { PATH: process.env.PATH ?? '', SENTRY_DSN: DSN, SENTRY_RELEASE: RELEASE, SENTRY_TUNNEL: sink.tunnel },
          stdio: 'ignore' });
      return (await once(child, 'exit'))[0] as number;
    };
    assert.equal(await exit(false), 1);
    assert.equal(await exit(true), 1, 'the SDK must not keep a process alive after an unhandled rejection');
    assertClean(sink.bodies, []);
    const events = sink.items().filter(([header]) => header.type === 'event').map(([, event]) => event);
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].exception.values.at(-1).type, events[0].exception.values.at(-1).value], ['TypeError', 'TypeError']);
  } finally {
    await stop(sink.server);
  }
});

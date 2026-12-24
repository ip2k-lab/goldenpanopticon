// Real SDK, real native profiler, real node transport, through a loopback tunnel that enforces the relay's body cap.
// Synthetic markers only. Prints a JSON summary of what crossed the wire.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { serverTelemetryOptions } from '../dist/telemetry.js';

const markers = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]', 'PRIVATE_HANDLE_TRANSCRIPT_COOKIE_SQL'];
const marker = markers.join('_');
const RELAY_CAP = 256 * 1024; // Caddy `request_body max_size 256KB` on the relay
const release = 'c'.repeat(40);
const root = fileURLToPath(new URL('../dist/', import.meta.url));
const files = new Set(readdirSync(root).filter(name => /^[A-Za-z0-9_-]+\.js$/.test(name)));

// The tunnel stub: what the relay would receive, compressed size checked against the cap.
const bodies = [];
let refused = 0;
const stub = createServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const wire = Buffer.concat(chunks);
    if (request.url !== '/envelope' || wire.length > RELAY_CAP) { refused++; response.writeHead(413).end(); return; }
    const raw = request.headers['content-encoding'] === 'gzip' ? gunzipSync(wire) : wire;
    bodies.push({ wire: wire.length, raw });
    response.writeHead(200).end('{}');
  });
});
stub.listen(0, '127.0.0.1');
await once(stub, 'listening');
const tunnel = 'http://127.0.0.1:' + stub.address().port + '/envelope';

/** Split a serialized envelope into [headers, [[itemHeader, payload]...]]. */
function parse(raw) {
  let at = 0;
  const line = () => { let end = raw.indexOf(10, at); if (end < 0) end = raw.length; const value = raw.subarray(at, end); at = end + 1; return value; };
  const headers = JSON.parse(line().toString());
  const items = [];
  while (at < raw.length) {
    const head = line();
    if (!head.length) continue;
    const header = JSON.parse(head.toString());
    let payload;
    if (typeof header.length === 'number') { payload = raw.subarray(at, at + header.length); at += header.length + 1; }
    else payload = line();
    const text = payload.toString();
    items.push([header, header.type === 'attachment' ? text : JSON.parse(text)]);
  }
  return [headers, items];
}

// Code under a path, and with a name, that the profiler sees but must not ship.
const scratch = await mkdtemp(join(tmpdir(), 'tf2-profiling-'));
const markerDir = join(scratch, markers[0], markers[2]);
await mkdir(markerDir, { recursive: true });
const markerModule = join(markerDir, markers[1] + '.mjs');
await writeFile(markerModule, `
import { encodeAllowlist } from ${JSON.stringify(pathToFileURL(join(root, 'media-allowlist.js')).href)};
const name = ${JSON.stringify('PRIVATE_' + markers[1])};
export const work = { [name](ms) {
  const until = performance.now() + ms; let sink = 0;
  while (performance.now() < until) sink += encodeAllowlist([{ sha256: 'a'.repeat(64), md5: 'b'.repeat(32) }]).length;
  return sink;
} }[name];
`);

// An uppercase key and a path prefix: the relay forwards with no sentry_key, so every envelope must keep this dsn header.
const dsn = 'https://' + 'Ab'.repeat(16) + '@o1.ingest.us.sentry.io/relay/123';
try {
  const options = serverTelemetryOptions(dsn, release, root, files,
    { integration: nodeProfilingIntegration(), sessionSampleRate: 1 });
  Sentry.init({ ...options, tracesSampleRate: 1, tunnel });
  Sentry.setUser({ id: markers[0], username: markers[1], email: markers[2] });
  Sentry.getGlobalScope().setAttributes({ private: marker, [marker]: 1 });

  const { work } = await import(pathToFileURL(markerModule).href);
  const { default: Fastify } = await import('fastify');
  const { installServingAuthority } = await import('../dist/serving-authority-hook.js');
  const { MediaError, logMediaError } = await import('../dist/media-store.js');
  const { observePoolSaturation } = await import('../dist/database-pool.js');
  let failAuthority = false;
  const authority = {
    current: async () => { if (failAuthority) throw Object.assign(new Error(marker), { code: marker }); return 'v1'; },
    registerStream: () => () => {}, assertCurrent: () => {},
  };
  const app = Fastify();
  installServingAuthority(app, authority);
  app.get('/api/sessions', async () => ({ sink: work(250) }));
  await app.listen({ host: '127.0.0.1', port: 0 });
  const base = 'http://127.0.0.1:' + app.server.address().port;

  for (let i = 0; i < 3; i++) assert.equal((await fetch(base + '/api/sessions?handle=' + marker, { headers: { cookie: marker } })).status, 200);
  failAuthority = true;
  for (let i = 0; i < 5; i++) assert.equal((await fetch(base + '/api/sessions?handle=' + marker)).status, 503);
  logMediaError(new MediaError('media_integrity'));
  logMediaError(new MediaError('media_busy'));
  const pool = observePoolSaturation({ totalCount: 4, idleCount: 0, waitingCount: 2, connect: async () => 'client' }, 4);
  assert.equal(await pool.connect(), 'client');
  // Logs nobody built through the wrapper.
  Sentry.logger.error(marker, { steamid: markers[1] });
  Sentry.logger.warn('Serving database pool saturated', { 'tf2.log.template': 'db.pool.saturated', max: 4, waiting: 1 });
  // A console call carrying markers: no console integration is installed, so it must not reach the wire. Kept off CI logs.
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try { console.error(marker); } finally { process.stderr.write = write; }

  await app.close();
  // The trace lifecycle stops the profiler once no sampled span is active; flush sends the chunk.
  await new Promise(resolve => setTimeout(resolve, 200));
  await Sentry.flush(5000);
  await Sentry.close(5000);

  assert.equal(refused, 0, 'no envelope exceeded the relay cap or used another path');
  assert.ok(bodies.length > 0, 'the tunnel received envelopes');
  for (const { raw } of bodies) for (const m of markers) assert.ok(!raw.toString().includes(m), 'marker crossed the wire: ' + m);
  const envelopes = bodies.map(({ raw }) => parse(raw));
  const items = envelopes.flatMap(([, entries]) => entries);
  const types = [...new Set(items.map(([header]) => header.type))].sort();
  assert.deepEqual(types, ['event', 'log', 'profile_chunk', 'span'], 'every kept item type arrives, rebuilt, and nothing else');
  for (const [headers] of envelopes) assert.equal(headers.dsn, dsn, 'every envelope, profile chunks included, carries the configured DSN');

  const chunks = items.filter(([header]) => header.type === 'profile_chunk').map(([, chunk]) => chunk);
  assert.ok(chunks.length > 0, 'a profile chunk reached the tunnel');
  const frames = chunks.flatMap(chunk => chunk.profile.frames);
  assert.ok(frames.some(frame => frame.in_app && frame.abs_path === root + 'media-allowlist.js'), 'shipped API frames keep their path');
  assert.ok(frames.some(frame => frame.abs_path?.startsWith('node_modules/')), 'dependency frames keep a relative path');
  assert.ok(frames.every(frame => !frame.abs_path || frame.abs_path.startsWith(root) || frame.abs_path.startsWith('node_modules/') || frame.abs_path.startsWith('node:')));
  for (const chunk of chunks) assert.equal(chunk.release, release);

  const profilerIds = new Set(chunks.map(chunk => chunk.profiler_id));
  const spanIds = items.flatMap(([header, payload]) => header.type === 'span'
    ? (payload.items ?? [payload]).map(span => span.attributes?.['sentry.profiler_id']?.value ?? span.data?.['sentry.profiler_id']) : []).filter(Boolean);
  assert.ok(spanIds.some(id => profilerIds.has(id)), 'a request span links to the profile it ran under');

  const logs = items.filter(([header]) => header.type === 'log').flatMap(([, payload]) => payload.items);
  const templates = logs.map(log => log.attributes['tf2.log.template'].value).sort();
  assert.deepEqual(templates, ['db.pool.saturated', 'media.broker.error', 'serving.authority.refused'],
    'one log per template: the refusal storm is rate-limited, media_busy is not logged, direct logger calls are dropped');
  const allowed = new Set(['tf2.log.template', 'tf2.log.suppressed', 'stage', 'reason', 'code', 'max', 'waiting',
    'sentry.timestamp.sequence', 'sentry.release', 'sentry.environment']);
  for (const log of logs) assert.deepEqual(Object.keys(log.attributes).filter(key => !allowed.has(key)), [], 'log attribute outside the allowlist');
  assert.equal(logs.find(log => log.attributes['tf2.log.template'].value === 'serving.authority.refused').attributes.reason.value, 'unavailable');

  console.log(JSON.stringify({
    profiling_runtime: 'passed', envelopes: bodies.length, item_types: types, profile_chunks: chunks.length,
    max_wire_bytes: Math.max(...bodies.map(body => body.wire)), max_chunk_raw_bytes: Math.max(...items.filter(([h]) => h.type === 'profile_chunk').map(([, c]) => JSON.stringify(c).length)),
    frames: frames.length, logs: logs.length,
  }));
} finally {
  stub.close();
  await rm(scratch, { recursive: true, force: true });
}

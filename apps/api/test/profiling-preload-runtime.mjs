// Boot the shipped preload three ways: profiling at session rate 1 with the real native profiler; the shipped
// default (no rate) with an unusable binary; rate 1 with a binary that cannot load. All serve; only the last
// reports `profiler_unavailable`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { encodeAllowlist } from '../dist/media-allowlist.js';

const scratch = await mkdtemp(join(tmpdir(), 'tf2-preload-'));
await writeFile(join(scratch, 'media.allow'), encodeAllowlist([]));
const bodies = [];
const stub = createHttpServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const wire = Buffer.concat(chunks);
    if (wire.length > 256 * 1024) { response.writeHead(413).end(); return; }
    bodies.push((request.headers['content-encoding'] === 'gzip' ? gunzipSync(wire) : wire).toString());
    response.writeHead(200).end('{}');
  });
});
stub.listen(0, '127.0.0.1');
await once(stub, 'listening');

async function freePort() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

async function boot(extra) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--max-old-space-size=96', '--import', './dist/instrument.js', 'dist/main.js'], {
    cwd: new URL('..', import.meta.url),
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), TOKEN_SECRET: 'synthetic-compiled-runtime-secret-32-bytes',
      SERVING_DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
      MEDIA_BROKER_SOCKET: join(scratch, 'absent.sock'), MEDIA_ALLOWLIST: join(scratch, 'media.allow'),
      SENTRY_DSN: 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', SENTRY_RELEASE: 'c'.repeat(40),
      SENTRY_TUNNEL: 'http://127.0.0.1:' + stub.address().port + '/envelope',
      SENTRY_BENCHMARK_RUN: 'preload-profiling-test', SENTRY_PROFILE_SESSION_SAMPLE_RATE: '1', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', value => { log += value; });
  try {
    const deadline = Date.now() + 10000;
    let response;
    while (Date.now() < deadline && child.exitCode === null) {
      try { response = await fetch('http://127.0.0.1:' + port + '/api/search?limit=0', { signal: AbortSignal.timeout(250) }); break; }
      catch { await delay(25); }
    }
    assert.ok(response, 'compiled API failed to listen: ' + log);
    assert.equal(response.status, 400);
    // Overlapping sampled requests keep the trace-lifecycle profiler running long enough to sample.
    const until = Date.now() + 1500;
    while (Date.now() < until)
      await Promise.all(Array.from({ length: 8 }, () => fetch('http://127.0.0.1:' + port + '/api/search?limit=0').then(r => r.arrayBuffer())));
    await delay(1500);
    return log;
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(2000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
}

try {
  const loaded = await boot({});
  assert.ok(!loaded.includes('profiler_unavailable'), 'the native profiler must load on this platform: ' + loaded);
  const chunks = bodies.filter(body => body.includes('"type":"profile_chunk"')).length;
  assert.ok(chunks > 0, 'the preloaded profiler sent a chunk through the tunnel');
  bodies.length = 0;
  // The shipped default: no rate set, so the native module is never loaded, even when its binary is unusable.
  const unset = await boot({ SENTRY_PROFILE_SESSION_SAMPLE_RATE: '', SENTRY_PROFILER_BINARY_PATH: join(scratch, 'absent.node') });
  assert.ok(!unset.includes('profiler_unavailable'), 'with no rate set the profiler is not loaded: ' + unset);
  assert.ok(bodies.length > 0 && !bodies.some(body => body.includes('"type":"profile_chunk"')), 'telemetry runs, profiles do not');
  assert.ok(!unset.includes('profiler_rate_invalid'), 'an unset rate is not reported');
  bodies.length = 0;
  // A set but invalid rate is off, reported once by a fixed name, never echoed.
  const invalid = await boot({ SENTRY_PROFILE_SESSION_SAMPLE_RATE: '5%STEAM_0:1:12345', SENTRY_PROFILER_BINARY_PATH: join(scratch, 'absent.node') });
  assert.equal(invalid.split('{"event":"profiler_rate_invalid"}').length - 1, 1, 'an invalid rate is reported once: ' + invalid);
  assert.ok(!invalid.includes('STEAM_0:1:12345') && !invalid.includes('profiler_unavailable'));
  assert.ok(!bodies.some(body => body.includes('"type":"profile_chunk"')));
  bodies.length = 0;
  const broken = await boot({ SENTRY_PROFILER_BINARY_PATH: join(scratch, 'absent.node') });
  assert.ok(broken.includes('{"event":"profiler_unavailable"}'), 'a profiler that cannot load is reported: ' + broken);
  assert.ok(!bodies.some(body => body.includes('"type":"profile_chunk"')));
  console.log(JSON.stringify({ preload_profiling: 'passed', platform: process.platform + '-' + process.arch, node: process.versions.node,
    abi: process.versions.modules, chunk_envelopes: chunks }));
} finally {
  stub.close();
  await rm(scratch, { recursive: true, force: true });
}

// Boot the shipped ES modules with native Node, synthetic settings and no database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { encodeAllowlist } from '../dist/media-allowlist.js';
// The broker is not needed to listen; an empty allowlist and an absent socket are enough.
// The packaged runtime is mounted read-only in the release builder, so use the system temp directory.
const scratch = await mkdtemp(join(tmpdir(), 'tf2-compiled-'));
await writeFile(join(scratch, 'media.allow'), encodeAllowlist([]));
const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
import { setTimeout as delay } from 'node:timers/promises';
const child = spawn(process.execPath, ['--max-old-space-size=96', '--import', './dist/instrument.js', 'dist/main.js'], {
  cwd: new URL('..', import.meta.url),
  env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), TOKEN_SECRET: 'synthetic-compiled-runtime-secret-32-bytes', SERVING_DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
    MEDIA_BROKER_SOCKET: join(scratch, 'absent.sock'), MEDIA_ALLOWLIST: join(scratch, 'media.allow') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
for (const stream of [child.stdout, child.stderr]) stream.on('data', value => { log += value; });
try {
  const deadline = Date.now() + 10000;
  let response;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      response = await fetch('http://127.0.0.1:' + port + '/api/search?limit=0', { signal: AbortSignal.timeout(250) });
      break;
    } catch { await delay(25); }
  }
  assert.ok(response, 'compiled API failed to listen: ' + log);
  assert.equal(response.status, 400, 'validation must work before any database access');
  console.log('compiled native Node runtime: listen + validation passed');
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), delay(2000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await rm(scratch, { recursive: true, force: true });
}

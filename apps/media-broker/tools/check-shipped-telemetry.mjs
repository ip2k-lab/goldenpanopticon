#!/usr/bin/env node
// Smoke test of the broker's telemetry on the staged runtime subtree, the bytes
// that ship. It runs `node --import ./dist/instrument.js dist/main.js` from that
// directory with a synthetic public DSN, a 40-hex release and a loopback relay it
// runs itself, so it proves that:
//   - the preload's lazy import of @sentry/node resolves from the pruned subtree
//     (a usage error must arrive as one UsageError event, not just exit 2);
//   - an inventory failure against a local store stub that refuses every request
//     arrives as one InventoryFailure event, flushed before exit 1;
//   - with --require-debug-ids, every dist/*.js carries a debug ID and every
//     frame of both events has a debug_meta image with the ID in its file's bytes;
//   - no synthetic store value (bucket, keys, prefix) reaches the relay.
// Plain JavaScript with no dev dependencies: the image runs it after `npm prune`.
// Loopback only; the image build runs it with no network.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const DSN = 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123';
const RELEASE = 'c'.repeat(40);
const BUCKET = 'synthetic-bucket-marker';
const ACCESS_KEY = 'AKIASYNTHETICMARKER';
const SECRET_KEY = 'synthetic-secret-marker';
const PREFIX = 'syntheticprefix/';
const MARKERS = [BUCKET, ACCESS_KEY, SECRET_KEY, PREFIX];
const DEBUG_ID = /^\/\/# debugId=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*$/im;
const CHILD_TIMEOUT_MS = 30_000;

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
const stop = (server) => new Promise((done) => { server.closeAllConnections(); server.close(done); });

function relay() {
  const bodies = [];
  return listen((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
      res.writeHead(200).end('{}');
    });
  }).then((sink) => ({ ...sink, bodies }));
}

function events(bodies) {
  return bodies.flatMap((body) => {
    const lines = body.split('\n').filter(Boolean).slice(1);
    const out = [];
    for (let i = 0; i + 1 < lines.length; i += 2) if (JSON.parse(lines[i]).type === 'event') out.push(JSON.parse(lines[i + 1]));
    return out;
  });
}

function run(root, args, env) {
  const child = spawn(process.execPath, ['--import', './dist/instrument.js', 'dist/main.js', ...args],
    { cwd: root, env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  return once(child, 'exit').then(([code, signal]) => {
    clearTimeout(timer);
    return { code, signal, output };
  });
}

/** Every way the shipped runtime at `root` falls short; empty when its telemetry works as designed. */
export async function shippedTelemetryProblems(root, { requireDebugIds = false } = {}) {
  // Node reports frames by real path (a temporary directory may sit behind a symlink).
  const base = await realpath(resolve(root));
  const dist = join(base, 'dist') + '/';
  const problems = [];
  const ids = new Map();
  for (const name of (await readdir(dist)).filter((file) => file.endsWith('.js')).sort()) {
    const id = DEBUG_ID.exec(await readFile(dist + name, 'utf8'))?.[1];
    if (id) ids.set(dist + name, id);
    else if (requireDebugIds) problems.push(`dist/${name}: no debug ID in the shipped bytes`);
  }
  const checkEvent = (label, list, type, reason, frameFile) => {
    if (list.length !== 1) return problems.push(`${label}: ${list.length} events reached the relay, expected 1`);
    const [event] = list;
    const value = event.exception?.values?.at(-1);
    if (value?.type !== type) problems.push(`${label}: event class ${value?.type}, expected ${type}`);
    if (event.tags?.['error.reason'] !== reason) problems.push(`${label}: error.reason ${event.tags?.['error.reason']}`);
    if (event.release !== RELEASE) problems.push(`${label}: wrong release`);
    const frames = (event.exception?.values ?? []).flatMap((v) => v.stacktrace?.frames ?? []);
    if (!frames.some((frame) => frame.filename === dist + frameFile)) problems.push(`${label}: no frame in dist/${frameFile}`);
    if (frames.some((frame) => !frame.filename?.startsWith(dist))) problems.push(`${label}: a frame outside dist/`);
    if (!requireDebugIds) return;
    const images = new Map((event.debug_meta?.images ?? []).map((image) => [image.code_file, image.debug_id]));
    for (const file of new Set(frames.map((frame) => frame.filename))) {
      if (!images.has(file)) problems.push(`${label}: no debug_meta image for ${file.slice(base.length + 1)}`);
      else if (images.get(file) !== ids.get(file)) problems.push(`${label}: debug ID of ${file.slice(base.length + 1)} differs from its bytes`);
    }
  };
  const sentry = (tunnel) => ({ SENTRY_DSN: DSN, SENTRY_RELEASE: RELEASE, SENTRY_TUNNEL: tunnel });

  const scratch = await mkdtemp(join(tmpdir(), 'tf2-broker-shipped-'));
  const sinks = [];
  try {
    // 1. A usage error: exit 2, and one UsageError event proves the SDK loaded.
    const usage = await relay();
    sinks.push(usage);
    const first = await run(base, [], sentry(usage.url + '/envelope'));
    if (first.code !== 2) problems.push(`usage: exit ${first.code ?? first.signal}, expected 2`);
    if (!first.output.includes('usage: main.js serve')) problems.push('usage: no usage text');
    checkEvent('usage', events(usage.bodies), 'UsageError', 'usage: main.js serve | main.js inventory <nonce>', 'main.js');

    // 2. An inventory failure through the real S3 client against a refusing store.
    const sink = await relay();
    sinks.push(sink);
    const store = await listen((req, res) => {
      req.resume();
      res.writeHead(403, { 'content-type': 'application/xml' })
        .end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
    });
    sinks.push(store);
    const credential = join(scratch, 'spaces-read');
    await writeFile(credential, JSON.stringify({ access_key_id: ACCESS_KEY, secret_access_key: SECRET_KEY }), { mode: 0o600 });
    const second = await run(base, ['inventory', 'synthetic-nonce-0001'], { ...sentry(sink.url + '/envelope'),
      STATE_DIRECTORY: scratch, MEDIA_S3_ENDPOINT: store.url, MEDIA_S3_BUCKET: BUCKET, MEDIA_S3_REGION: 'us-east-1',
      MEDIA_S3_PREFIX: PREFIX, MEDIA_S3_PATH_STYLE: '1', MEDIA_S3_CREDENTIAL_FILE: credential });
    if (second.code !== 1) problems.push(`inventory: exit ${second.code ?? second.signal}, expected 1`);
    checkEvent('inventory', events(sink.bodies), 'InventoryFailure', 'store denied', 'inventory.js');

    const sent = [...usage.bodies, ...sink.bodies].join('\n');
    for (const marker of MARKERS) if (sent.includes(marker)) problems.push(`a synthetic store value reached the relay: ${marker}`);
  } finally {
    await Promise.all(sinks.map((sink) => stop(sink.server)));
    await rm(scratch, { recursive: true, force: true });
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const requireDebugIds = args[0] === '--require-debug-ids';
  const rest = requireDebugIds ? args.slice(1) : args;
  if (rest.length !== 1) {
    console.error('usage: check-shipped-telemetry.mjs [--require-debug-ids] <media-broker runtime directory>');
    process.exit(2);
  }
  const problems = await shippedTelemetryProblems(rest[0], { requireDebugIds });
  for (const problem of problems) console.error(problem);
  if (problems.length) {
    console.error(`media broker shipped telemetry refused: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log(`media broker shipped telemetry: SDK loads from the subtree${requireDebugIds ? ', debug IDs match the shipped bytes' : ''}`);
}

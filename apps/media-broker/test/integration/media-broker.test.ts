// The built broker against a real S3-compatible server, behind a recording TCP
// proxy, and the API's BrokerMediaStore against the broker. Needs
// MEDIA_S3_TEST_ENDPOINT (path-style, e.g. a local moto server); in CI a
// missing endpoint is a failure, not a skip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import {
  CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { encodeAllowlist } from '../../src/media-allowlist.js';
import { BrokerMediaStore, MediaError, MediaPool, brokerTransport, mediaRef } from '../../../api/src/media-store.js';
import { publicError } from '../../../api/src/error-response.js';

const endpoint = process.env.MEDIA_S3_TEST_ENDPOINT;
if (process.env.CI && !endpoint) throw new Error('MEDIA_S3_TEST_ENDPOINT is required in CI');
const accessKeyId = process.env.MEDIA_S3_TEST_ACCESS_KEY_ID ?? 'synthetic-test-key';
const secretAccessKey = process.env.MEDIA_S3_TEST_SECRET_ACCESS_KEY ?? 'synthetic-test-secret';
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
const never = new AbortController().signal;

/** Forwards to the store and records each connection's request bytes, response byte count and close. */
class RecordingProxy {
  readonly connections: { request: string; received: number; closed: boolean }[] = [];
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  constructor(private readonly target: URL) {}
  async start() {
    this.server = createServer((downstream) => {
      const record = { request: '', received: 0, closed: false };
      this.connections.push(record);
      const upstream = connect(Number(this.target.port), this.target.hostname);
      for (const s of [downstream, upstream]) { this.sockets.add(s); s.on('error', () => {}); }
      downstream.on('data', (chunk: Buffer) => { if (record.request.length < 65536) record.request += chunk.toString('latin1'); });
      upstream.on('data', (chunk: Buffer) => { record.received += chunk.length; });
      downstream.pipe(upstream);
      upstream.pipe(downstream);
      const end = () => { record.closed = true; downstream.destroy(); upstream.destroy(); };
      downstream.on('close', end);
      upstream.on('close', end);
    });
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise((resolve) => this.server?.close(resolve));
  }
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };
function call(socketPath: string, method: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const req = request({ socketPath, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('the broker against an S3-compatible store', { skip: !endpoint, timeout: 120_000 }, async (t) => {
  const s3 = new S3Client({
    endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const bucket = `media-it-${process.pid}-${Date.now()}`;
  const dir = await mkdtemp(join(tmpdir(), 'tf2-broker-it-'));
  const proxy = new RecordingProxy(new URL(endpoint!));
  const small = Buffer.alloc(4096, 1);
  small.write('RIFF');
  const large = Buffer.alloc(24 * 1024 * 1024, 2);
  const replaced = Buffer.alloc(8192, 3);
  const unlisted = Buffer.alloc(100, 4);
  const absent = Buffer.alloc(100, 5);
  const keys: string[] = [];
  let broker: ChildProcess | undefined;
  try {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    for (const object of [small, large, replaced, unlisted]) {
      const Key = `blobs/${sha256(object)}.wav`;
      keys.push(Key);
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body: object, ContentMD5: createHash('md5').update(object).digest('base64') }));
    }
    const proxied = await proxy.start();
    await writeFile(join(dir, 'spaces-read'), JSON.stringify({ access_key_id: accessKeyId, secret_access_key: secretAccessKey }), { mode: 0o600 });
    await writeFile(join(dir, 'media.allow'), encodeAllowlist([small, large, replaced, absent].map((o) => ({ sha256: sha256(o), md5: md5(o) }))));
    const socketPath = join(dir, 'b.sock');
    const env = {
      PATH: process.env.PATH, MEDIA_S3_ENDPOINT: proxied, MEDIA_S3_BUCKET: bucket, MEDIA_S3_REGION: 'us-east-1',
      MEDIA_S3_PREFIX: 'blobs/', MEDIA_S3_CREDENTIAL_FILE: join(dir, 'spaces-read'), MEDIA_S3_PATH_STYLE: '1',
    };
    const main = new URL('../../dist/main.js', import.meta.url).pathname;
    broker = spawn(process.execPath, [main, 'serve'], {
      env: { ...env, MEDIA_ALLOWLIST: join(dir, 'media.allow'), MEDIA_BROKER_LISTEN_PATH: socketPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    broker.stdout!.on('data', (c) => { log += c; });
    broker.stderr!.on('data', (c) => { log += c; });
    for (let i = 0; i < 100 && !log.includes('media_broker_ready'); i++) await delay(50);
    assert.match(log, /media_broker_ready/, log);

    await t.test('full, ranged and HEAD reads', async () => {
      const path = `/blobs/${sha256(small)}.wav`;
      const full = await call(socketPath, 'GET', path);
      assert.equal(full.status, 200);
      assert.ok(full.body.equals(small));
      assert.equal(full.headers['x-media-total'], '4096');
      const part = await call(socketPath, 'GET', path, { range: 'bytes=0-43' });
      assert.equal(part.status, 206);
      assert.ok(part.body.equals(small.subarray(0, 44)));
      assert.equal(part.headers['content-range'], 'bytes 0-43/4096');
      const head = await call(socketPath, 'HEAD', path);
      assert.equal(head.status, 200);
      assert.equal(head.headers['content-length'], '4096');
    });

    await t.test('SDK requests carry If-Match and no optional checksum headers', () => {
      const requests = proxy.connections.map((c) => c.request.toLowerCase());
      assert.ok(requests.some((r) => r.includes(`if-match: "${md5(small)}"`)));
      const lines = requests.flatMap((r) => r.match(/^[a-z]+ \S+ http\/1\.1$/gm) ?? []);
      assert.ok(lines.length >= 3);
      for (const line of lines)
        assert.match(line, new RegExp(`^(get|head) /${bucket}/blobs/[a-f0-9]{64}\\.wav(\\?x-id=getobject)? http/1\\.1$`), 'path-style object GET or HEAD only');
      for (const r of requests) assert.doesNotMatch(r, /x-amz-checksum-mode|x-amz-sdk-checksum-algorithm|x-amz-checksum-crc/);
    });

    await t.test('a missing key, an unlisted digest and any other request', async () => {
      const missing = await call(socketPath, 'GET', `/blobs/${sha256(absent)}.wav`);
      assert.deepEqual([missing.status, missing.headers['x-media-error']], [404, 'missing']);
      const notAllowed = await call(socketPath, 'GET', `/blobs/${sha256(unlisted)}.wav`);
      assert.deepEqual([notAllowed.status, notAllowed.headers['x-media-error']], [404, 'not_allowed']);
      for (const [method, path] of [['PUT', `/blobs/${sha256(small)}.wav`], ['GET', `/${bucket}/blobs/${sha256(small)}.wav`], ['GET', '/blobs/']])
        assert.equal((await call(socketPath, method!, path!)).status, 400, `${method} ${path}`);
    });

    await t.test('the API reads through the broker, and an overwrite with other bytes of the same size is refused', async () => {
      const store = new BrokerMediaStore(brokerTransport(socketPath));
      const pool = new MediaPool('play', 32 * 1024 * 1024);
      const good = await store.read(mediaRef({ audio_sha256: sha256(small), audio_bytes: String(small.length) }), undefined, pool, never);
      assert.ok(good.buffer.equals(small));
      good.release();
      const other = Buffer.alloc(replaced.length, 9);
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `blobs/${sha256(replaced)}.wav`, Body: other }));
      const path = `/blobs/${sha256(replaced)}.wav`;
      for (const [method, headers] of [['GET', {}], ['GET', { range: 'bytes=0-43' }], ['HEAD', {}]] as const) {
        const r = await call(socketPath, method, path, headers);
        assert.deepEqual([r.status, r.headers['x-media-error']], [502, 'integrity'], `${method} ${JSON.stringify(headers)}`);
      }
      const error = await store.read(mediaRef({ audio_sha256: sha256(replaced), audio_bytes: replaced.length }), undefined, pool, never).catch((e: unknown) => e);
      assert.ok(error instanceof MediaError && error.code === 'media_integrity');
      assert.deepEqual(publicError(error), { status: 503, error: 'Media unavailable', retryAfter: 5 });
      assert.equal(pool.inUse, 0);
    });

    await t.test('an API close cancels the S3 request', async () => {
      const before = proxy.connections.length;
      await new Promise<void>((resolve, reject) => {
        const req = request({ socketPath, path: `/blobs/${sha256(large)}.wav`, agent: false }, (res) => {
          assert.equal(res.statusCode, 200);
          res.once('data', () => { req.destroy(); resolve(); });
        });
        req.on('error', () => {});
        req.on('close', resolve);
        setTimeout(() => reject(new Error('no response')), 20_000).unref();
        req.end();
      });
      // The connection that carried the large body closes long before the whole body crossed it.
      let carrier;
      for (let i = 0; i < 200; i++) {
        carrier = proxy.connections.slice(before).concat(proxy.connections.slice(0, before)).find((c) => c.request.includes(sha256(large)) && c.closed);
        if (carrier) break;
        await delay(25);
      }
      assert.ok(carrier, 'the upstream S3 connection was closed');
      assert.ok(carrier.received < large.length, `forwarded ${carrier.received} of ${large.length} bytes`);
    });

    await t.test('inventory lists the bucket, probes live and records If-Match behaviour', async () => {
      const state = join(dir, 'state');
      await import('node:fs/promises').then((fs) => fs.mkdir(state, { mode: 0o700 }));
      const nonce = 'integration' + Date.now();
      const run = spawn(process.execPath, [main, 'inventory', nonce], { env: { ...env, STATE_DIRECTORY: state }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      run.stdout!.on('data', (c) => { out += c; });
      run.stderr!.on('data', (c) => { out += c; });
      const [code] = await once(run, 'exit');
      assert.equal(code, 0, out);
      assert.deepEqual(await readdir(state), [`${nonce}.jsonl.gz`]);
      const lines = gunzipSync(await readFile(join(state, `${nonce}.jsonl.gz`))).toString().trim().split('\n');
      const header = JSON.parse(lines[0]!);
      assert.equal(header.count, 4);
      assert.equal(header.probe.live, 4);
      assert.equal(typeof header.probe.if_match_412, 'boolean');
      const rows = new Map(lines.slice(1).map((l) => { const [s, size, etag] = JSON.parse(l); return [s, [size, etag]]; }));
      assert.deepEqual(rows.get(sha256(small)), [small.length, md5(small)]);
      assert.deepEqual(rows.get(sha256(replaced)), [replaced.length, md5(Buffer.alloc(replaced.length, 9))], 'the listing shows the stored bytes');
      assert.doesNotMatch(out, new RegExp(`${bucket}|[a-f0-9]{64}`));
    });
  } finally {
    broker?.kill('SIGTERM');
    if (broker && broker.exitCode === null) await Promise.race([once(broker, 'exit'), delay(5000)]);
    await proxy.stop();
    for (const Key of keys) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key })).catch(() => {});
    await s3.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {});
    s3.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

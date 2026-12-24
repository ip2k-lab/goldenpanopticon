import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { brokerHandler, etagMd5, S3_AGENT_OPTIONS, s3Client, s3Failure } from '../src/broker.js';
import { settingsFromEnvironment, UsageError } from '../src/config.js';
import { encodeAllowlist, MediaAllowlist } from '../src/media-allowlist.js';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');

type Behaviour = 'ok' | 'missing' | 'precondition' | 'denied' | 'server' | 'range' | 'wrong-etag' | 'short' | 'hang' | 'endless';
class FakeS3 {
  readonly objects = new Map<string, Buffer>();
  behaviour: Behaviour = 'ok';
  readonly sent: { command: string; input: Record<string, unknown>; aborted: boolean; bodyDestroyed: boolean }[] = [];
  async send(command: { input: Record<string, unknown> }, options: { abortSignal?: AbortSignal } = {}) {
    const record = { command: command.constructor.name, input: command.input, aborted: false, bodyDestroyed: false };
    this.sent.push(record);
    options.abortSignal?.addEventListener('abort', () => { record.aborted = true; }, { once: true });
    const fail = (status: number, name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    if (this.behaviour === 'hang') {
      await new Promise((_, reject) => options.abortSignal?.addEventListener('abort', () => reject(fail(0, 'AbortError')), { once: true }));
    }
    const key = String(command.input.Key);
    const object = this.objects.get(key);
    if (this.behaviour === 'missing' || !object) throw fail(404, record.command === 'HeadObjectCommand' ? 'NotFound' : 'NoSuchKey');
    if (this.behaviour === 'precondition') throw fail(412, 'PreconditionFailed');
    if (this.behaviour === 'denied') throw fail(403, 'AccessDenied');
    if (this.behaviour === 'server') throw fail(503, 'SlowDown');
    if (this.behaviour === 'range') throw fail(416, 'InvalidRange');
    const etag = `"${this.behaviour === 'wrong-etag' ? '0'.repeat(32) : md5(object)}"`;
    if (record.command === 'HeadObjectCommand') return { ETag: etag, ContentLength: object.length };
    const range = /^bytes=(\d+)-(\d+)$/.exec(String(command.input.Range ?? ''));
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]), object.length - 1) : object.length - 1;
    let data = object.subarray(start, end + 1);
    const length = data.length;
    if (this.behaviour === 'short') data = data.subarray(0, data.length - 1);
    const body = this.behaviour === 'endless'
      ? new Readable({ read() { this.push(Buffer.alloc(65536)); } })
      : Readable.from([data]);
    body.once('close', () => { record.bodyDestroyed = true; });
    return {
      ETag: etag, ContentLength: length, Body: body,
      ...(range ? { ContentRange: `bytes ${start}-${end}/${object.length}` } : {}),
    };
  }
}

async function broker(objects: Buffer[], allowed = objects) {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-broker-'));
  const socketPath = join(dir, 'b.sock');
  const s3 = new FakeS3();
  for (const object of objects) s3.objects.set(`blobs/${sha256(object)}.wav`, object);
  const allowlist = MediaAllowlist.parse(encodeAllowlist(allowed.map((o) => ({ sha256: sha256(o), md5: md5(o) }))));
  const lines: string[] = [];
  const server = createServer(brokerHandler({ s3, bucket: 'synthetic-bucket', prefix: 'blobs/', allowlist, log: (l) => lines.push(l) }));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const call = (method: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer; error?: Error }>((resolve) => {
      const req = request({ socketPath, method, path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', (error) => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks), error }));
      });
      req.on('error', (error) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error }));
      req.end();
    });
  const close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  };
  return { s3, call, close, lines, socketPath };
}

const wav = (n: number, fill: number) => Buffer.alloc(n, fill);

test('the allowlist module is the byte-identical copy of the API one', async () => {
  const here = await readFile(new URL('../src/media-allowlist.ts', import.meta.url));
  const api = await readFile(new URL('../../api/src/media-allowlist.ts', import.meta.url));
  assert.ok(here.equals(api), 'apps/media-broker/src/media-allowlist.ts must equal apps/api/src/media-allowlist.ts');
});

test('only GET or HEAD of /blobs/<sha256>.wav with one closed range is accepted', async () => {
  const object = wav(1000, 1);
  const sha = sha256(object);
  const b = await broker([object]);
  try {
    const refused: [string, string, Record<string, string>?][] = [
      ['POST', `/blobs/${sha}.wav`], ['PUT', `/blobs/${sha}.wav`], ['DELETE', `/blobs/${sha}.wav`],
      ['GET', `/blobs/${sha.toUpperCase()}.wav`], ['GET', `/blobs/${sha}.WAV`], ['GET', `/blobs/${sha}.wav?x=1`],
      ['GET', `/blobs/${sha}`], ['GET', `/other/${sha}.wav`], ['GET', `/blobs/../${sha}.wav`], ['GET', '/'],
      ['GET', `/blobs/${sha}.wav`, { range: 'bytes=5-1' }], ['GET', `/blobs/${sha}.wav`, { range: 'bytes=-5' }],
      ['GET', `/blobs/${sha}.wav`, { range: 'bytes=0-' }], ['GET', `/blobs/${sha}.wav`, { range: 'bytes=0-1,3-4' }],
      ['GET', `/blobs/${sha}.wav`, { range: 'bytes=00-1' }], ['GET', `/blobs/${sha}.wav`, { range: 'bytes=0-33554432' }],
      ['GET', `/blobs/${sha}.wav`, { range: 'items=0-1' }], ['HEAD', `/blobs/${sha}.wav`, { range: 'bytes=0-1' }],
    ];
    for (const [method, path, headers] of refused) {
      const r = await b.call(method, path, headers);
      assert.equal(r.status, 400, `${method} ${path} ${JSON.stringify(headers ?? {})}`);
      assert.equal(r.body.length, 0);
      assert.equal(r.headers['x-media-error'], 'bad_request');
    }
    assert.equal(b.s3.sent.length, 0, 'nothing reaches the store');
    const unlisted = await b.call('GET', `/blobs/${'e'.repeat(64)}.wav`);
    assert.equal(unlisted.status, 404);
    assert.equal(unlisted.headers['x-media-error'], 'not_allowed');
    assert.equal(b.s3.sent.length, 0, 'an unlisted digest never reaches the store');
  } finally {
    await b.close();
  }
});

test('reads are bound to the allowlisted MD5 and answer with exact lengths', async () => {
  const object = wav(70_000, 2);
  const sha = sha256(object);
  const b = await broker([object]);
  try {
    const full = await b.call('GET', `/blobs/${sha}.wav`);
    assert.equal(full.status, 200);
    assert.ok(full.body.equals(object));
    assert.equal(full.headers['content-length'], '70000');
    assert.equal(full.headers['x-media-total'], '70000');
    assert.equal(full.headers['content-range'], undefined);
    const part = await b.call('GET', `/blobs/${sha}.wav`, { range: 'bytes=10-19' });
    assert.equal(part.status, 206);
    assert.ok(part.body.equals(object.subarray(10, 20)));
    assert.equal(part.headers['content-range'], 'bytes 10-19/70000');
    assert.equal(part.headers['x-media-total'], '70000');
    const head = await b.call('HEAD', `/blobs/${sha}.wav`);
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], '70000');
    assert.equal(head.headers['x-media-total'], '70000');
    for (const r of [full, part, head])
      assert.deepEqual(Object.keys(r.headers).filter((h) => !['date', 'connection', 'keep-alive'].includes(h)).sort(),
        r === part ? ['content-length', 'content-range', 'x-media-total'] : ['content-length', 'x-media-total']);
    assert.deepEqual(b.s3.sent.map((s) => [s.command, s.input]), [
      ['GetObjectCommand', { Bucket: 'synthetic-bucket', Key: `blobs/${sha}.wav`, IfMatch: `"${md5(object)}"` }],
      ['GetObjectCommand', { Bucket: 'synthetic-bucket', Key: `blobs/${sha}.wav`, IfMatch: `"${md5(object)}"`, Range: 'bytes=10-19' }],
      ['HeadObjectCommand', { Bucket: 'synthetic-bucket', Key: `blobs/${sha}.wav`, IfMatch: `"${md5(object)}"` }],
    ]);
  } finally {
    await b.close();
  }
});

test('store failures map to fixed codes, logged without identifiers', async () => {
  const object = wav(5000, 3);
  const sha = sha256(object);
  const b = await broker([object]);
  try {
    const cases: [Behaviour, number, string][] = [
      ['missing', 404, 'missing'], ['precondition', 502, 'integrity'], ['wrong-etag', 502, 'integrity'],
      ['range', 502, 'integrity'], ['denied', 503, 'denied'], ['server', 503, 'unavailable'],
    ];
    for (const [behaviour, status, code] of cases) {
      b.s3.behaviour = behaviour;
      for (const method of ['GET', 'HEAD']) {
        const r = await b.call(method, `/blobs/${sha}.wav`);
        assert.equal(r.status, status, `${behaviour} ${method}`);
        assert.equal(r.headers['x-media-error'], code, `${behaviour} ${method}`);
        assert.equal(r.body.length, 0);
      }
    }
    // A store that sends fewer bytes than announced: the API sees a cut connection, never a short 200.
    b.s3.behaviour = 'short';
    const short = await b.call('GET', `/blobs/${sha}.wav`);
    assert.ok(short.error || short.body.length < object.length);
    assert.ok(b.lines.length > 0);
    for (const line of b.lines) {
      assert.match(JSON.parse(line).event, /^media_[a-z_]+$/);
      assert.doesNotMatch(line, /[a-f0-9]{64}|synthetic-bucket|blobs\//);
    }
  } finally {
    await b.close();
  }
});

test('an API close aborts the store request, before or during the body', async () => {
  const object = wav(5000, 4);
  const sha = sha256(object);
  const b = await broker([object]);
  try {
    for (const behaviour of ['hang', 'endless'] as const) {
      b.s3.behaviour = behaviour;
      const before = b.s3.sent.length;
      const req = request({ socketPath: b.socketPath, path: `/blobs/${sha}.wav`, agent: false });
      req.on('error', () => {});
      req.on('response', (res) => { res.once('data', () => req.destroy()); });
      req.end();
      for (let i = 0; i < 100 && b.s3.sent.length === before; i++) await delay(10);
      if (behaviour === 'hang') {
        await delay(50);
        req.destroy();
      }
      const record = b.s3.sent[before]!;
      for (let i = 0; i < 100 && !(record.aborted || record.bodyDestroyed); i++) await delay(10);
      assert.ok(behaviour === 'hang' ? record.aborted : record.bodyDestroyed, behaviour);
    }
  } finally {
    await b.close();
  }
});

test('the S3 client uses virtual-hosted style, three attempts and checksums only when required', async () => {
  const client = s3Client({ endpoint: 'https://region.example.invalid', bucket: 'b', region: 'us-east-1', prefix: 'blobs/', accessKeyId: 'synthetic', secretAccessKey: 'synthetic' });
  try {
    assert.equal(client.config.forcePathStyle, false);
    assert.equal(await client.config.requestChecksumCalculation(), 'WHEN_REQUIRED');
    assert.equal(await client.config.responseChecksumValidation(), 'WHEN_REQUIRED');
    assert.equal(await client.config.maxAttempts(), 3);
    assert.equal(S3_AGENT_OPTIONS.family, 4, 'IPv4 only: the units allow AF_INET and AF_UNIX, not AF_INET6 or AF_NETLINK');
  } finally {
    client.destroy();
  }
  assert.equal(etagMd5('"' + 'A'.repeat(32) + '"'), 'a'.repeat(32));
  assert.equal(etagMd5('"' + 'a'.repeat(32) + '-2"'), undefined, 'a multipart ETag is not an MD5');
  assert.equal(etagMd5('a'.repeat(32)), undefined, 'unquoted');
  assert.equal(s3Failure(new Error('socket hang up')), 'unavailable');
});

test('settings come from the environment and the credential has exactly two keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-broker-cfg-'));
  try {
    const env = { MEDIA_S3_ENDPOINT: 'https://region.example.invalid', MEDIA_S3_BUCKET: 'b', MEDIA_S3_REGION: 'us-east-1', CREDENTIALS_DIRECTORY: dir };
    await writeFile(join(dir, 'spaces-read'), JSON.stringify({ access_key_id: 'synthetic-id', secret_access_key: 'synthetic-secret' }));
    const settings = settingsFromEnvironment(env);
    assert.equal(settings.prefix, 'blobs/');
    assert.equal(settings.accessKeyId, 'synthetic-id');
    assert.equal(settings.pathStyle, false);
    for (const body of ['null', '[]', '{}', JSON.stringify({ access_key_id: 'a', secret_access_key: 'b', extra: 1 }), JSON.stringify({ access_key_id: '', secret_access_key: 'b' }), 'not json']) {
      await writeFile(join(dir, 'spaces-read'), body);
      assert.throws(() => settingsFromEnvironment(env), UsageError, body);
    }
    assert.throws(() => settingsFromEnvironment({ ...env, MEDIA_S3_PREFIX: '../' }), UsageError);
    assert.throws(() => settingsFromEnvironment({ ...env, MEDIA_S3_ENDPOINT: '' }), UsageError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { PassThrough, Readable } from 'node:stream';
import { ServingAuthority } from '../src/serving-authority.js';
import { installServingAuthority } from '../src/serving-authority-hook.js';

test('same projection renews while changed authority refuses an in-flight response', async () => {
  let visibility = 'first';
  const authority = new ServingAuthority(async () => ({
    visibility, databaseNow: 1000, freshUntil: 61_000,
  }));
  const app = Fastify();
  installServingAuthority(app, authority);
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  app.get('/api/delayed', async () => { started(); await delayed; return { visible: true }; });
  app.get('/api/ok', async () => ({ visible: true }));
  try {
    assert.equal((await app.inject('/api/ok')).statusCode, 200);
    const pending = app.inject('/api/delayed');
    await entered;
    visibility = 'second';
    release();
    const response = await pending;
    assert.equal(response.statusCode, 503);
    assert.doesNotMatch(response.body, /visible/);
    assert.equal((await app.inject('/api/ok')).statusCode, 200);
  } finally { await app.close(); }
});

test('deadline terminates an already-started media stream', async () => {
  const authority = new ServingAuthority(async () => ({
    visibility: 'first', databaseNow: 1000, freshUntil: 1150,
  }));
  const app = Fastify();
  installServingAuthority(app, authority);
  const stream = new PassThrough();
  app.get('/api/media', async (_request, reply) => reply.send(stream));
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const responsePromise = fetch(`${address}/api/media`);
    setTimeout(() => stream.write('started'), 20);
    const response = await responsePromise;
    assert.equal(response.status, 200);
    await assert.rejects(response.text());
    assert.equal(stream.destroyed, true);
  } finally { stream.destroy(); await app.close(); }
});

test('a wall-clock advance prevents the next media chunk before polling', async () => {
  let wall = 100_000;
  const authority = new ServingAuthority(async () => ({
    visibility: 'first', databaseNow: 1000, freshUntil: 61_000,
  }), undefined, () => wall, 30_000);
  const app = Fastify();
  installServingAuthority(app, authority);
  const stream = new PassThrough();
  app.get('/api/media', async (_request, reply) => reply.send(stream));
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const pending = fetch(`${address}/api/media`);
    setTimeout(() => stream.write('started'), 20);
    const response = await pending;
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'started');
    wall += 60_000;
    stream.write('after-deadline');
    await assert.rejects(reader.read());
    assert.equal(stream.destroyed, true);
  } finally { stream.destroy(); await app.close(); }
});

test('timely unchanged renewal leaves active media and new requests available', async () => {
  let until = 61_000;
  const authority = new ServingAuthority(async () => ({
    visibility: 'first', databaseNow: 1000, freshUntil: until,
  }), undefined, undefined, 10);
  const app = Fastify();
  installServingAuthority(app, authority);
  const stream = new PassThrough();
  app.get('/api/media', async (_request, reply) => reply.send(stream));
  app.get('/api/current', async () => ({ ok: true }));
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const pending = fetch(`${address}/api/media`);
    setTimeout(() => stream.write('first'), 20);
    const response = await pending;
    until = 121_000;
    assert.equal((await fetch(`${address}/api/current`)).status, 200);
    stream.end('second');
    assert.equal(await response.text(), 'firstsecond');
  } finally { stream.destroy(); await app.close(); }
});

test('guarded media preserves bytes under a slow consumer', async () => {
  const authority = new ServingAuthority(async () => ({
    visibility: 'first', databaseNow: 1000, freshUntil: 61_000,
  }));
  const app = Fastify();
  installServingAuthority(app, authority);
  const chunks = Array.from({ length: 64 }, (_, index) => Buffer.alloc(4096, index));
  app.get('/api/media', async (_request, reply) => reply.send(Readable.from(chunks)));
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const response = await fetch(`${address}/api/media`);
    const reader = response.body!.getReader();
    const received: Buffer[] = [];
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      received.push(Buffer.from(result.value));
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.deepEqual(Buffer.concat(received), Buffer.concat(chunks));
  } finally { await app.close(); }
});

test('guarded media tears down after its source fails', async () => {
  const authority = new ServingAuthority(async () => ({
    visibility: 'first', databaseNow: 1000, freshUntil: 61_000,
  }));
  const app = Fastify();
  installServingAuthority(app, authority);
  const stream = new PassThrough();
  app.get('/api/media', async (_request, reply) => reply.send(stream));
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const pending = fetch(`${address}/api/media`);
    setTimeout(() => stream.write('started'), 20);
    const response = await pending;
    stream.destroy(new Error('synthetic read failure'));
    await assert.rejects(response.text());
  } finally { stream.destroy(); await app.close(); }
});

test('changed authority terminates media while new requests can use the new projection', async () => {
  let visibility = 'first';
  const authority = new ServingAuthority(async () => ({
    visibility, databaseNow: 1000, freshUntil: 61_000,
  }), undefined, undefined, 10);
  const app = Fastify();
  installServingAuthority(app, authority);
  const stream = new PassThrough();
  app.get('/api/media', async (_request, reply) => reply.send(stream));
  app.get('/api/current', async () => ({ ok: true }));
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const pending = fetch(`${address}/api/media`);
    setTimeout(() => stream.write('started'), 20);
    const response = await pending;
    visibility = 'second';
    await assert.rejects(response.text());
    assert.equal(stream.destroyed, true);
    assert.equal((await fetch(`${address}/api/current`)).status, 200);
  } finally { stream.destroy(); await app.close(); }
});

test('changed authority closes a request still waiting in its handler', async () => {
  let visibility = 'first';
  const authority = new ServingAuthority(async () => ({
    visibility, databaseNow: 1000, freshUntil: 61_000,
  }), undefined, undefined, 10);
  const app = Fastify();
  installServingAuthority(app, authority);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  app.get('/api/slow', async () => { entered(); await wait; return { visible: true }; });
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const pending = fetch(`${address}/api/slow`);
    await started;
    visibility = 'second';
    await assert.rejects(pending);
  } finally { release(); await app.close(); }
});

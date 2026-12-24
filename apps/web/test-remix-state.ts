import { strict as assert } from 'node:assert';
import { BusyError, RemixRevision, checkedResponse, generationResult, retryWhenBusy } from './src/remix-state.ts';
import { exactResponse } from './src/mememelder-vocabulary-state.ts';
const gate = new RemixRevision();
const a = gate.request();
gate.invalidate();
assert.equal(a.signal.aborted, true);
assert.equal(gate.current(a.revision), false);
const b = gate.request();
assert.equal(gate.current(b.revision), true);
gate.invalidate();
gate.invalidate();
assert.equal(
  gate.current(b.revision),
  false,
  'Returning to the same phrase must not revive old results',
);
await assert.rejects(
  checkedResponse(
    new Response(JSON.stringify({ error: 'Missing audio' }), { status: 409 }),
  ),
  /Missing audio/,
);
await assert.rejects(
  checkedResponse(new Response('Gateway failed', { status: 502 })),
  /502/,
);
console.log('Remix invalidation and request errors passed');

assert.equal(await generationResult(new Response(null, { status: 204 })), undefined);
await assert.rejects(generationResult(new Response('not audio')), /WAV/);
await assert.rejects(
  generationResult(
    new Response(new Uint8Array(8), {
      headers: { 'Content-Type': 'audio/wav' },
    }),
  ),
  /incomplete/,
);
const generated = await generationResult(
  new Response(new Uint8Array(44), {
    headers: {
      'Content-Type': 'audio/wav',
      'X-Mememelder-Selection': 'opaque-selection',
      'Content-Disposition': `attachment; filename="Synthetic-hello.wav"; filename*=UTF-8''%E7%8E%A9%E5%AE%B6-hello.wav`,
    },
  }),
);
assert.equal(generated?.blob.size, 44);
assert.equal(generated?.selection, 'opaque-selection');
console.log('Generation response distinguishes replacement WAV, no-op and failure');

assert.equal(generated?.filename, '玩家-hello.wav');
const rerolled = await generationResult(new Response(new Uint8Array(44), {
  headers: { 'Content-Type': 'audio/wav', 'Content-Disposition': 'attachment; filename="Synthetic-hello.wav"' },
}));
assert.equal(rerolled?.filename, 'Synthetic-hello.wav');
await assert.rejects(generationResult(new Response(new Uint8Array(44), {
  headers: { 'Content-Type': 'audio/wav', 'Content-Disposition': `attachment; filename*=UTF-8''..%2Funsafe.wav` },
})), /invalid WAV filename/);

// A busy archive (429 from the per-client generate limit, or 503 from a query
// timeout) carries Retry-After; the client waits that long and tries again.
const busyReply = (status: number, retryAfter?: string) =>
  new Response(JSON.stringify({ error: 'The archive is busy. Try again in a few seconds.' }), {
    status,
    headers: retryAfter ? { 'Retry-After': retryAfter } : {},
  });
for (const read of [checkedResponse, exactResponse]) {
  for (const status of [429, 503]) {
    const error = await read(busyReply(status, '5')).then(() => undefined, (e: unknown) => e);
    assert.ok(error instanceof BusyError, `${status} with Retry-After is a BusyError`);
    assert.equal((error as BusyError).retryAfter, 5);
    assert.equal((error as Error).message, 'The archive is busy. Try again in a few seconds.');
  }
  const plain = await read(busyReply(503)).then(() => undefined, (e: unknown) => e);
  assert.ok(plain instanceof Error && !(plain instanceof BusyError), 'no Retry-After: not retried');
  const failed = await read(busyReply(500, '5')).then(() => undefined, (e: unknown) => e);
  assert.ok(!(failed instanceof BusyError), 'a 500 is never retried');
}
{
  const replies = [busyReply(429, '5'), busyReply(503, '30'), new Response('ok')];
  const waits: number[] = [];
  const shown: number[] = [];
  let calls = 0;
  const result = await retryWhenBusy(
    async () => (await checkedResponse(replies[calls++])).text(),
    new AbortController().signal,
    seconds => shown.push(seconds),
    { wait: async ms => void waits.push(ms) },
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(shown, [5, 10], 'the shown delay follows Retry-After, capped at 10 s');
  assert.deepEqual(waits, [5000, 10000]);
}
{
  let calls = 0;
  await assert.rejects(
    retryWhenBusy(
      async () => checkedResponse(busyReply(429, '1')).then(() => calls++),
      new AbortController().signal,
      () => {},
      { wait: async () => { calls++; } },
    ),
    BusyError,
    'retries are bounded and the last busy error is shown',
  );
  assert.equal(calls, 2, 'two waits, then give up (three attempts)');
}
{
  // An edit aborts the request; the pending wait stops and nothing is retried.
  const controller = new AbortController();
  let calls = 0;
  const pending = retryWhenBusy(
    async () => {
      calls++;
      return checkedResponse(busyReply(429, '5'));
    },
    controller.signal,
    () => queueMicrotask(() => controller.abort(new Error('edited'))),
  );
  await assert.rejects(pending, /edited/);
  assert.equal(calls, 1);
}
{
  let calls = 0;
  await assert.rejects(
    retryWhenBusy(async () => {
      calls++;
      throw new Error('Missing audio');
    }, new AbortController().signal, () => assert.fail('not busy')),
    /Missing audio/,
  );
  assert.equal(calls, 1, 'ordinary errors are not retried');
}

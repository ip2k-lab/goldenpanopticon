import assert from 'node:assert/strict';
import { BlobReader, BlobWriter, ZipReader, ZipWriter, TextReader, TextWriter, Uint8ArrayReader } from '@zip.js/zip.js';
import { readCart, remainingAfterDownload, type CartEntry } from './src/cart-state.ts';
import { validatePack, receivePack } from './src/cart-download.ts';
const one: CartEntry = {
  snapshot: '1',
  clip_id: 'synthetic_1',
  speaker_name: 'Synthetic',
  transcript: 'hello',
  revision: 'old',
};
assert.deepEqual(readCart('invalid'), []);
assert.equal(readCart(JSON.stringify([one, one])).length, 1);
assert.deepEqual(readCart(JSON.stringify([{ ...one, clip_id: '../escape' }])), []);
const added = { ...one, clip_id: 'synthetic_2' };
const readded = { ...one, revision: 'new' };
assert.deepEqual(remainingAfterDownload([one, added], [one]), [added]);
assert.deepEqual(remainingAfterDownload([readded, added], [one]), [readded, added]);
async function makeZip(badManifest = false) {
  const writer = new ZipWriter(new BlobWriter(), {
    level: 0,
    zip64: true,
    useWebWorkers: false,
  });
  await writer.add(
    'clips/1/synthetic_1.wav',
    new Uint8ArrayReader(new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])),
    { level: 0 },
  );
  await writer.add('metadata/1/synthetic_1.json', new TextReader('{}'), {
    level: 0,
  });
  await writer.add(
    'manifest.json',
    new TextReader(
      JSON.stringify({
        count: badManifest ? 2 : 1,
        items: [{ snapshot: '1', clip_id: 'synthetic_1' }],
      }),
    ),
    { level: 0 },
  );
  return await writer.close();
}
const good = await makeZip();
await validatePack(good, [one]);
await assert.rejects(validatePack(await makeZip(true), [one]), /selection mismatch/);
await assert.rejects(validatePack(good.slice(0, good.size - 20), [one]));
const data = new Uint8Array(await good.arrayBuffer());
const needle = [82, 73, 70, 70, 1, 2, 3, 4];
const offset = data.findIndex((_, i) => needle.every((v, j) => data[i + j] === v));
assert(offset > 0);
data[offset + 4] = 9;
await assert.rejects(validatePack(new Blob([data]), [one]));
await assert.rejects(
  receivePack(new Response('{"error":"Unavailable"}', { status: 409 })),
  /Unavailable/,
);
await assert.rejects(receivePack(new Response('not a ZIP')), /did not return a ZIP/);
console.log(
  'Cart persistence, concurrent edits, complete ZIP64/CRC/manifest and failure retention checks passed',
);

// Synthetic durable excerpt and mixed pack: original selectors are sent, no saved
// token/audio reaches browser storage or normal whole-clip export.
const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v),
} });
const state = await import('./src/cart-state.ts');
await state.emptyCart();
assert.equal(await state.addCartLine({ ...one, transcript: 'x'.repeat(2000) }), 'added');
assert.equal(state.cart.value[0].transcript.length, 1000);
assert.equal(await state.addCartLine(one), 'duplicate');
const input = { snapshot: '2', token: 'must-not-persist', scope: { demoId: 'demo' },
  words: [{ clip_id: 'b', word_index: 2 }, { clip_id: 'a', word_index: 0 }],
  transcript: 'selected words', speaker_name: 'Synthetic' };
assert.equal(await state.addCartExcerpt(input), 'added');
assert.equal(await state.addCartExcerpt({ ...input, words: [...input.words].reverse() }), 'duplicate');
assert(!store.get(state.CART_KEY)!.includes('must-not-persist'));
const excerpt = state.cart.value[1];
assert.deepEqual(state.readCart(JSON.stringify([{ ...excerpt, audio: 'secret', token: 'secret' }]))[0], excerpt);
assert.equal(state.readCart(JSON.stringify([{ ...excerpt, scope: { cursor: 'bad' } }])).length, 0);
assert.equal(state.readCart(JSON.stringify([{ ...excerpt, words: [{ clip_id: 1, word_index: 0 }] }])).length, 0);
const { prepareCartPack, receiveExcerpt } = await import('./src/cart-download.ts');
const wave = new Uint8Array(48), header = new DataView(wave.buffer);
wave.set(new TextEncoder().encode('RIFF'), 0); wave.set(new TextEncoder().encode('WAVEfmt '), 8);
header.setUint32(4, 40, true); header.setUint32(16, 16, true); header.setUint16(20, 1, true);
header.setUint16(22, 1, true); header.setUint32(24, 24000, true); header.setUint32(28, 48000, true);
header.setUint16(32, 2, true); header.setUint16(34, 16, true); wave.set(new TextEncoder().encode('data'), 36);
header.setUint32(40, 4, true); header.setInt16(44, 1234, true); header.setInt16(46, -1234, true);
const submitted = [one, excerpt];
const calls: string[] = [];
let changed = false;
let responseWitness = 'bound-export-token';
const request = (async (url: string | URL | Request, init?: RequestInit) => {
  const path = String(url); calls.push(path);
  if (path.split('?')[0] === '/api/cart/witness') return changed && path.includes('token=')
    ? new Response('{}', { status: 409 }) : Response.json({ token: 'policy-witness' });
  const body = JSON.parse(String(init?.body));
  if (path === '/api/cart/export') {
    assert.deepEqual(body.items, [{ snapshot: '1', clip_id: one.clip_id }]);
    return new Response(good, { headers: { 'content-type': 'application/zip', 'X-Cart-Witness': responseWitness } });
  }
  assert.equal(path, '/api/transcript/selection');
  assert.equal(body.snapshot, '2'); assert.deepEqual(body.words, excerpt.words);
  assert(!('token' in body));
  return new Response(wave, { headers: { 'content-type': 'audio/wav' } });
}) as typeof fetch;
await prepareCartPack([one], new AbortController().signal, request);
assert.deepEqual(calls, ['/api/cart/export', '/api/cart/witness?token=bound-export-token']);
changed = true;
await assert.rejects(prepareCartPack([one], new AbortController().signal, request), /policy changed/);
changed = false;
responseWitness = '';
calls.length = 0;
await assert.rejects(prepareCartPack([one], new AbortController().signal, request), /authorization unavailable/);
assert.deepEqual(calls, ['/api/cart/export']);
calls.length = 0;
const pack = await prepareCartPack(submitted, new AbortController().signal, request);
await validatePack(pack, submitted);
const packed = new ZipReader(new BlobReader(pack), { useWebWorkers: false });
try {
  const entries = await packed.getEntries();
  const meta = entries.find(x => x.filename === `metadata/2/${excerpt.clip_id}.json`)!;
  assert(!meta.directory);
  assert.deepEqual(JSON.parse(await meta.getData(new TextWriter()) as string).words, excerpt.words);
  const audio = entries.find(x => x.filename === `clips/2/${excerpt.clip_id}.wav`)!;
  assert(!audio.directory);
  assert.deepEqual(new Uint8Array(await (await audio.getData(new BlobWriter()) as Blob).arrayBuffer()), wave);
} finally { await packed.close(); }
assert.match(calls.at(-1)!, /token=policy-witness/);
changed = true;
await assert.rejects(prepareCartPack(submitted, new AbortController().signal, request), /policy changed/);
assert.equal(state.cart.value.length, 2, 'failed export retains cart');
await assert.rejects(receiveExcerpt(new Response(wave.slice(0, 46), { headers: { 'content-type': 'audio/wav' } })), /Incomplete/);
await assert.rejects(prepareCartPack([...submitted, excerpt], new AbortController().signal, request), /Invalid Cart/);
await state.emptyCart();
for (let i = 0; i < 100; i++) assert.equal(await state.addCartLine({ ...one, clip_id: 'line_' + i }), 'added');
assert.equal(await state.addCartExcerpt(input), 'full');
await state.emptyCart();
console.log('Durable excerpts, bounded persistence, mixed ZIP and mid-export policy revocation passed');

const thousand = Array.from({ length: 1000 }, (_, word_index) => ({ clip_id: 'a', word_index }));
assert.equal(await state.addCartExcerpt({ ...input, words: thousand }), 'added');
assert.equal(await state.addCartExcerpt(input), 'full');
assert.equal(readCart(JSON.stringify([{ ...excerpt, words: thousand }, { ...excerpt, clip_id: 'another' }])).length, 1);
await state.emptyCart();

// Only a real 429 creates the distinctive rate-limit error and retry hint.
const { CartRateLimitError } = await import('./src/cart-download.ts');
await assert.rejects(receivePack(new Response('', {status:429, headers:{'Retry-After':'60'}})),
  (error: unknown) => error instanceof CartRateLimitError && error.retrySeconds === 60);
await assert.rejects(receivePack(new Response('', {status:429})),
  (error: unknown) => error instanceof CartRateLimitError && error.retrySeconds === undefined);
await assert.rejects(receivePack(new Response('', {status:503})),
  (error: unknown) => error instanceof Error && !(error instanceof CartRateLimitError));
console.log('Rate limiting uses actual 429 and bounded Retry-After only');

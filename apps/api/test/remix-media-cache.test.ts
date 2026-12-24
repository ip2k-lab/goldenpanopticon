// Remix and reroll over broker media: budget checks before any fetch, charging
// that does not depend on the request cache, and the duplicate-takes worst case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { setTimeout as delay } from 'node:timers/promises';
import { registerMememelderRoutes } from '../src/mememelder.js';
import type { RemixCatalog, RemixWord } from '../src/remix-catalog.js';
import { fingerprintNativeSlices, renderRemix } from '../src/remix-media.js';
import { fixtureTakes } from './mememelder-fixture-takes.js';
import { memoryMedia, sha256, sources } from './media-fixture.js';

const MiB = 1024 * 1024;
const never = new AbortController().signal;

/** A 1000-sample WAV whose first 500 samples are shared by every take; the rest differ per `seed`. */
function take(seed: number) {
  const pcm = Buffer.alloc(2000);
  for (let i = 0; i < 1000; i++) pcm.writeInt16LE(i < 500 ? 1000 : seed + 1, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function wordFor(object: Buffer, clip_id: string, text = 'go', bytes: number | string = object.length): RemixWord {
  return {
    clip_id, text, word_index: 0, start_sample: 0, end_sample: 500, sample_rate: 24000, frame_count: 1000,
    audio_path: 'unused.wav', audio_sha256: sha256(object), audio_bytes: bytes as number, duration_ms: 42,
    alignment_status: 'aligned', alignment_confidence: -0.1, quality: 'clean',
  };
}

test('source-count and read-budget errors fire before any broker request', async () => {
  const media = memoryMedia();
  const many = Array.from({ length: 129 }, (_, i) => ({ ...wordFor(take(i), `c${i}`) }));
  await assert.rejects(renderRemix(sources(media), many), /Too many reroll source files/);
  // Five sources that claim 30 MiB each: over 128 MiB on the fifth, none fetched.
  const big = Array.from({ length: 5 }, (_, i) => wordFor(take(i), `b${i}`, 'go', String(30 * MiB)));
  await assert.rejects(renderRemix(sources(media), big), /read budget exceeded/);
  assert.equal(media.store.calls.length, 0);
});

test('a cache hit is charged like a miss, so the 413 boundary does not depend on the cache', async () => {
  const object = take(1);
  const media = memoryMedia([object]);
  const cache = sources(media);
  try {
    const word = wordFor(object, 'a');
    const budget = { sourceBytes: 0, pcmBytes: 0 };
    await renderRemix(cache, [word], never, budget);
    await renderRemix(cache, [word], never, budget);
    assert.equal(budget.sourceBytes, 2 * object.length, 'charged on each call');
    assert.equal(media.store.calls.length, 1, 'fetched once');
    // Exactly at the boundary passes, one byte over fails, with the source already cached.
    await renderRemix(cache, [word], never, { sourceBytes: 128 * MiB - object.length, pcmBytes: 0 });
    await assert.rejects(
      renderRemix(cache, [word], never, { sourceBytes: 128 * MiB - object.length + 1, pcmBytes: 0 }),
      /read budget exceeded/,
    );
    // The same boundary with a cold cache.
    const cold = sources(media);
    await assert.rejects(
      renderRemix(cold, [word], never, { sourceBytes: 128 * MiB - object.length + 1, pcmBytes: 0 }),
      /read budget exceeded/,
    );
    cold.close();
  } finally {
    cache.close();
  }
  assert.equal(media.bulk.inUse, 0);
});

test('prefetched sources that are never consumed are never charged', async () => {
  const objects = Array.from({ length: 6 }, (_, i) => take(i));
  const media = memoryMedia(objects);
  const cache = sources(media);
  try {
    cache.prefetch(objects.slice(1).map((o, i) => wordFor(o, `p${i}`)));
    for (let i = 0; i < 50 && cache.prefetching; i++) await delay(5);
    assert.equal(media.store.calls.length, 5);
    const budget = { sourceBytes: 0, pcmBytes: 0 };
    await fingerprintNativeSlices(cache, [wordFor(objects[0]!, 'a')], never, budget);
    assert.equal(budget.sourceBytes, objects[0]!.length);
    assert.ok(media.bulk.inUse > 0, 'prefetched buffers are resident until close');
  } finally {
    cache.close();
  }
  assert.equal(media.bulk.inUse, 0);
});

test('a speculative read is used by the real read instead of fetching twice', async () => {
  const object = take(7);
  const media = memoryMedia([object]);
  media.store.delayMs = 30;
  const cache = sources(media);
  try {
    cache.prefetch([wordFor(object, 'a')]);
    const bytes = await cache.read(wordFor(object, 'a'));
    assert.ok(bytes.equals(object));
    assert.equal(media.store.calls.length, 1);
  } finally {
    cache.close();
  }
});

test('the worst case, one reroll position with 600 duplicate takes at 30 ms per GET, finishes within the route deadline', async () => {
  const N = 600; // read one after another this would take 18 s, over the 15 s route deadline
  const objects = Array.from({ length: N }, (_, i) => take(i));
  const media = memoryMedia(objects);
  const rows = objects.map((object, i) => wordFor(object, `take${String(i).padStart(3, '0')}`));
  const catalog: RemixCatalog = {
    policyEpoch: async () => '0', snapshot: async () => ({ snapshot_id: '7', expires_at: '2099-01-01' }),
    ...fixtureTakes, speakerHandle: async () => 'Synthetic', speakers: async () => [],
    words: async (_s, _id, tokens, all) => tokens.includes('go') ? (all ? rows : rows.slice(0, 64)) : [],
    current: async (_s, _id, ids) => ids,
  };
  const app = Fastify();
  registerMememelderRoutes(app, catalog, media);
  try {
    const input = { steamid: '76561198000000000', snapshot: '7', text: 'go', selection: true };
    const initial = await app.inject({ method: 'POST', url: '/api/mememelder', payload: input });
    assert.equal(initial.statusCode, 200, initial.body);
    media.store.calls.length = 0;
    media.store.delayMs = 30;
    const started = performance.now();
    const reroll = await app.inject({
      method: 'POST', url: '/api/mememelder', payload: { ...input, reroll: initial.headers['x-mememelder-selection'] },
    });
    const elapsed = performance.now() - started;
    assert.ok([200, 204].includes(reroll.statusCode), reroll.body);
    assert.ok(elapsed < 15_000, `took ${Math.round(elapsed)} ms`);
    const gets = media.store.calls.filter((c) => c.method === 'GET');
    assert.ok(gets.length <= N, 'each take fetched at most once');
    assert.ok(new Set(gets.map((c) => c.sha256)).size >= N - 1, 'every take was examined');
  } finally {
    await app.close();
  }
  assert.equal(media.bulk.inUse, 0);
});

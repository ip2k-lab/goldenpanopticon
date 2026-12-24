import { fixtureTakes } from './mememelder-fixture-takes.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { memoryMedia, sha256, sources } from './media-fixture.js';
import Fastify from 'fastify';
import { SelectionTickets, rerollWords } from '../src/mememelder-reroll.js';
import { registerMememelderRoutes } from '../src/mememelder.js';
import { normalizeRemixWord, tokenizeRemix } from '../src/remix-tokenize.js';
import { encodeRemixWav, fingerprintNativeSlices } from '../src/remix-media.js';
import type { RemixCatalog, RemixWord } from '../src/remix-catalog.js';

const hash = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('base64url');
const steamid = '76561198000000000';
const context = { steamid, snapshot: '7', text: 'hello there hello' };
const word = (clip_id: string, text = 'hello', index = 0): RemixWord => ({
  clip_id,
  text,
  word_index: index,
  start_sample: 100 + index * 1000,
  end_sample: 800 + index * 1000,
  sample_rate: 24000,
  frame_count: 4000,
  audio_path: `${clip_id}.wav`,
  audio_sha256: '',
  audio_bytes: 8044,
  duration_ms: 167,
  alignment_status: 'aligned',
  alignment_confidence: -0.1,
  quality: 'clean',
});

test('selection receipts bind exact phrase, identity, snapshot and count; reject tampering, oversize and expiry', () => {
  const tickets = new SelectionTickets();
  const fingerprints = Array.from({ length: 100 }, (_, i) => hash(String(i)));
  const ticket = tickets.issue(context, fingerprints, hash('audio'));
  assert(ticket.length < 8192);
  assert.deepEqual(tickets.read(ticket, context, 100).fingerprints, fingerprints);
  assert.notEqual(
    tickets.issue(context, fingerprints, hash('audio')),
    ticket,
    'fresh nonce',
  );
  for (const changed of [
    { ...context, steamid: '76561198000000001' },
    { ...context, text: context.text + '!' },
    { ...context, snapshot: '8' },
  ])
    assert.throws(() => tickets.read(ticket, changed, 100));
  assert.throws(() => tickets.read(ticket, context, 99));
  assert.throws(() => tickets.read('x'.repeat(8193), context, 100));
  assert.throws(() => tickets.read('x' + ticket.slice(1), context, 100));
  assert.throws(() => new SelectionTickets().read(ticket, context, 100), /expired/);
  const now = Date.now;
  try {
    Date.now = () => now() + 3600001;
    assert.throws(() => tickets.read(ticket, context, 100), /expired/);
  } finally {
    Date.now = now;
  }
});

test('reroll chooses distinct acoustic takes, preserves repeated token order and forces an alternative', () => {
  const rows = [word('a'), word('duplicate'), word('b'), word('a', 'there', 1)];
  const hashes = [hash('take-a'), hash('take-a'), hash('take-b'), hash('there')];
  const prior = [hash('take-a'), hash('there'), hash('take-a')];
  const result = rerollWords(tokenizeRemix(context.text), rows, hashes, prior, () => 0)!;
  assert.deepEqual(
    result.words.map((w) => w.text),
    ['hello', 'there', 'hello'],
  );
  assert.notDeepEqual(
    result.fingerprints,
    prior,
    'randomly selecting the same plan is repaired',
  );
  assert(
    result.words.some((w) => w.clip_id === 'b'),
    'cross-recording take selected',
  );
  assert(!result.words.some((w) => w.clip_id === 'duplicate'));
  assert.equal(
    rerollWords(tokenizeRemix('hello hello'), rows.slice(0, 2), hashes.slice(0, 2), [
      hash('take-a'),
      hash('take-a'),
    ]),
    undefined,
  );
  assert.throws(() => rerollWords(tokenizeRemix('missing'), rows, hashes, [hash('x')]));
});

test('repeated words balance distinct PCM before reuse and account for later pinned picks', () => {
  const tokens = tokenizeRemix('hello HELLO hello hello hello hello hello');
  const rows = Array.from({ length: 70 }, (_, i) => word(`take-${i}`));
  const hashes = rows.map((_, i) => hash(`pcm-${i}`));
  const chosen = rerollWords(tokens, rows, hashes, undefined, () => 0, new Map([[6, [hashes[0], rows[0]]]]))!;
  assert.equal(new Set(chosen.fingerprints).size, 7);
  assert.equal(chosen.fingerprints[6], hashes[0]);
  const shortRows = rows.slice(0, 3), shortHashes = hashes.slice(0, 3);
  const seven = rerollWords(tokens, shortRows, shortHashes, undefined, () => 0)!;
  const frequencies = shortHashes.map((h) => seven.fingerprints.filter((x) => x === h).length);
  assert.deepEqual(frequencies.sort(), [2, 2, 3]);
  const changed = rerollWords(tokens, shortRows, shortHashes, seven.fingerprints, () => 0)!;
  assert.notDeepEqual(changed.fingerprints, seven.fingerprints);
  assert.deepEqual(shortHashes.map((h) => changed.fingerprints.filter((x) => x === h).length).sort(), [2, 2, 3]);
});

test('reroll never sacrifices balance to force a change around a pinned take', () => {
  const a = word('a'), b = word('b'), other = word('other', 'there');
  const ha = hash('a'), hb = hash('b'), hc = hash('there');
  const rows = [a, b, other], hashes = [ha, hb, hc];
  assert.equal(rerollWords(tokenizeRemix('hello hello there'), rows, hashes,
    [ha, hb, hc], () => 0, new Map([[0, [ha, a]]])), undefined);
  assert.equal(rerollWords(tokenizeRemix('there hello hello'), rows, hashes,
    [hc, hb, ha], () => 0, new Map([[2, [ha, a]]])), undefined);
});

test('real WAV reroll replaces audio, duplicates are no-op, malformed input/policy/withdrawal never releases audio', async () => {
  const media = memoryMedia();
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  const a = Buffer.alloc(8000),
    b = Buffer.alloc(8000);
  for (let i = 0; i < 4000; i++) {
    a.writeInt16LE(1000 + i, i * 2);
    b.writeInt16LE(-1000 - i, i * 2);
  }
  const wavA = encodeRemixWav(a),
    wavB = encodeRemixWav(b);
  // Same PCM, different RIFF metadata and file hash: not a new acoustic take.
  const metadata = Buffer.from('JUNK\x04\x00\x00\x00test', 'binary');
  const duplicate = Buffer.concat([wavA.subarray(0, 12), metadata, wavA.subarray(12)]);
  duplicate.writeUInt32LE(duplicate.length - 8, 4);
  const files = { a: wavA, b: wavB, duplicate };
  const row = (name: keyof typeof files, text = 'hello', index = 0) => ({
    ...word(name, text, index),
    audio_sha256: createHash('sha256').update(files[name]).digest('hex'),
    audio_bytes: files[name].length,
  });
  let rows = [
    row('a'),
    row('b'),
    row('duplicate'),
    { ...row('a', 'there', 1), word_index: 9 },
  ];
  let discoveryMode: 'normal' | 'truncated' | 'mixed' = 'normal';
  let withdrawn = false,
    epoch = '0',
    changeOnCurrent = false;
  const catalog: RemixCatalog = {
    snapshot: async (id) =>
      !id || id === '7'
        ? { snapshot_id: '7', expires_at: '2099-01-01T00:00:00Z' }
        : undefined,
    policyEpoch: async () => epoch,
    ...fixtureTakes,
    speakerHandle: async () => 'Synthetic',
    speakers: async () => [],
    words: async (_s, id, tokens, distinct) => {
      if (discoveryMode === 'truncated' && distinct) return [row('a'), ...Array(6400).fill(row('a', 'there', 1))];
      if (discoveryMode === 'mixed' && distinct) return [
        { ...row('a', 'there', 1), word_index: 9, discovery_count: 1 },
        ...[row('a'), row('b'), row('a', 'hello', 1), ...Array(6397).fill(row('a'))]
          .map((r) => ({ ...r, discovery_count: 6400 })),
      ];
      return id === steamid ? rows.filter((row) => tokens.includes(normalizeRemixWord(row.text) ?? '')) : [];
    },
    current: async (_s, _id, ids) => {
      if (changeOnCurrent) epoch = '1';
      return withdrawn ? [] : ids;
    },
  };
  registerMememelderRoutes(app, catalog, media);
  const request = (payload: object, url = '/api/mememelder') =>
    app.inject({ method: 'POST', url, payload });
  try {
    media.add(...Object.values(files));
    const fingerprints = await fingerprintNativeSlices(
      sources(media),
      [row('a'), row('duplicate'), row('b')],
      new AbortController().signal,
      { sourceBytes: 0, pcmBytes: 0 },
    );
    assert.equal(fingerprints[0], fingerprints[1]);
    assert.notEqual(fingerprints[0], fingerprints[2]);
    const original = await request({ ...context, selection: true });
    assert.equal(original.statusCode, 200, original.body);
    const receipt = String(original.headers['x-mememelder-selection']);
    assert(receipt && receipt !== 'undefined');
    const repeated = await request(context);
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.equal(repeated.headers['x-mememelder-selection'], undefined);
    assert.deepEqual(repeated.rawPayload, original.rawPayload, 'initial generation remains deterministic');
    const rerolled = await request({ ...context, reroll: receipt });
    assert.equal(rerolled.statusCode, 200, rerolled.body);
    assert.notDeepEqual(rerolled.rawPayload, original.rawPayload);
    assert.equal(rerolled.headers['content-type'], 'audio/wav');
    assert.match(
      String(rerolled.headers['content-disposition']),
      /Synthetic-hello_there_hello\.wav/,
    );
    assert.equal(rerolled.headers['x-mememelder-snapshot'], '7');
    // The single-take recording is preserved while the two hello positions vary.
    assert.equal(rerolled.rawPayload.readInt16LE(44 + (700 + 300) * 2), 2400);
    const latest = String(rerolled.headers['x-mememelder-selection']);
    assert.notEqual(latest, receipt);
    const next = await request({ ...context, reroll: latest });
    assert.equal(next.statusCode, 200);
    assert.notDeepEqual(next.rawPayload, rerolled.rawPayload);
    for (const payload of [
      { ...context, text: 'hello', reroll: receipt },
      { ...context, steamid: '76561198000000001', reroll: receipt },
      { ...context, reroll: receipt + 'x' },
      { ...context, reroll: 'x'.repeat(8193) },
      { ...context, reroll: {} },
    ]) {
      const denied = await request(payload);
      assert(denied.statusCode >= 400);
      assert.notEqual(denied.headers['content-type'], 'audio/wav');
    }
    discoveryMode = 'truncated';
    const bounded = await request({ ...context, reroll: receipt });
    assert.equal(bounded.statusCode, 413, 'incomplete global discovery is not a false 204');
    discoveryMode = 'mixed';
    const mixed = await request({ ...context, reroll: receipt });
    assert.equal(mixed.statusCode, 200, 'complete rare word is not treated as truncated');
    discoveryMode = 'normal';
    rows = [row('a'), row('duplicate'), { ...row('a', 'there', 1), word_index: 9 }];
    const only = await request({ ...context, selection: true });
    assert.equal(only.statusCode, 200, only.body);
    const noOp = await request({ ...context, reroll: only.headers['x-mememelder-selection'] });
    assert.equal(noOp.statusCode, 204);
    assert.equal(noOp.rawPayload.length, 0);
    rows = [row('a'), row('b'), { ...row('a', 'there', 1), word_index: 9 }];
    withdrawn = true;
    assert.equal((await request({ ...context, reroll: receipt })).statusCode, 409);
    withdrawn = false;
    changeOnCurrent = true;
    assert.equal((await request({ ...context, reroll: receipt })).statusCode, 409);
    changeOnCurrent = false;
    // An allowlisted object that is gone is a changed source; other bytes under it fail integrity.
    media.store.faults.set(sha256(wavB), 'missing');
    assert.equal((await request({ ...context, reroll: receipt })).statusCode, 409);
    media.store.faults.set(sha256(wavB), 'corrupt');
    const corrupt = await request({ ...context, reroll: receipt });
    assert.equal(corrupt.statusCode, 503);
    assert(!String(corrupt.headers['content-type']).includes('audio'));
    media.store.faults.clear();
    await assert.rejects(
      fingerprintNativeSlices(
        sources(media),
        Array(6401).fill(row('a')),
        new AbortController().signal,
        { sourceBytes: 0, pcmBytes: 0 },
      ),
    );
    await assert.rejects(
      fingerprintNativeSlices(sources(media), [row('a')], new AbortController().signal, {
        sourceBytes: 128 * 1024 * 1024,
        pcmBytes: 0,
      }),
    );
    await assert.rejects(
      fingerprintNativeSlices(sources(media), [row('a')], new AbortController().signal, {
        sourceBytes: 0,
        pcmBytes: 64 * 1024 * 1024,
      }),
    );
    // Sources are distinct by sha256 and size, not by path: 129 distinct objects.
    const copies: RemixWord[] = [];
    for (let index = 0; index < 129; index++) {
      const pcm = Buffer.from(a);
      pcm.writeInt16LE(index, 0);
      const wav = encodeRemixWav(pcm);
      media.add(wav);
      copies.push({ ...row('a'), audio_path: `copy-${index}.wav`, audio_sha256: sha256(wav), audio_bytes: wav.length });
    }
    const samePath = Array.from({ length: 129 }, (_, index) => ({ ...row('a'), audio_path: `alias-${index}.wav` }));
    const aliasBudget = { sourceBytes: 0, pcmBytes: 0 };
    await fingerprintNativeSlices(sources(media), samePath, new AbortController().signal, aliasBudget);
    assert.equal(aliasBudget.sourceBytes, wavA.length, 'one object under many paths is one charged source');
    const sharedBudget = { sourceBytes: 0, pcmBytes: 0 };
    await fingerprintNativeSlices(sources(media), copies.slice(0, 64), new AbortController().signal, sharedBudget);
    await fingerprintNativeSlices(sources(media), copies.slice(64, 128), new AbortController().signal, sharedBudget);
    await fingerprintNativeSlices(sources(media), copies.slice(128), new AbortController().signal, sharedBudget);
    assert(sharedBudget.sourceBytes < 128 * 1024 * 1024, 'closed batches do not inherit the open-file cap');
    await assert.rejects(
      fingerprintNativeSlices(sources(media), copies, new AbortController().signal, {
        sourceBytes: 0,
        pcmBytes: 0,
      }),
      /Too many reroll source files/,
    );
  } finally {
    await app.close();
  }
});

test('reroll balances 70 distinct audible takes beyond discovery window', async () => {
  const media = memoryMedia();
  const app = Fastify();
  const pcm = Buffer.alloc(70 * 1000 * 2);
  for (let take = 0; take < 70; take++)
    for (let i = 0; i < 500; i++) pcm.writeInt16LE((take + 1) * 100, (take * 1000 + i) * 2);
  const wav = encodeRemixWav(pcm);
  const digest = createHash('sha256').update(wav).digest('hex');
  const rows = Array.from({ length: 70 }, (_, i) => ({
    ...word('many', 'go', i * 2), start_sample: i * 1000, end_sample: i * 1000 + 500,
    frame_count: 70000, audio_path: 'many.wav', audio_sha256: digest, audio_bytes: wav.length,
  }));
  const catalog: RemixCatalog = {
    policyEpoch: async () => '0', snapshot: async () => ({ snapshot_id: '7', expires_at: '2099-01-01' }),
    ...fixtureTakes, speakerHandle: async () => 'Synthetic', speakers: async () => [],
    words: async (_s, _id, tokens, all) => tokens.includes('go') ? (all ? rows : rows.slice(0, 64)) : [],
    current: async (_s, _id, ids) => ids,
  };
  registerMememelderRoutes(app, catalog, media);
  try {
    media.add(wav);
    const input = { steamid, snapshot: '7', text: Array(70).fill('go').join(' '), selection: true };
    const initial = await app.inject({ method: 'POST', url: '/api/mememelder', payload: input });
    assert.equal(initial.statusCode, 200, initial.body);
    const values = (data: Buffer) => Array.from({ length: 70 }, (_, i) => data.readInt16LE(44 + (i * 500 + 250) * 2));
    assert.equal(new Set(values(initial.rawPayload)).size, 1, 'initial deterministic generation is unchanged');
    const reroll = await app.inject({ method: 'POST', url: '/api/mememelder', payload: { ...input, reroll: initial.headers['x-mememelder-selection'] } });
    assert.equal(reroll.statusCode, 200, reroll.body);
    assert.equal(new Set(values(reroll.rawPayload)).size, 70);
    assert.notDeepEqual(values(initial.rawPayload), values(reroll.rawPayload));
  } finally {
    await app.close();
  }
});

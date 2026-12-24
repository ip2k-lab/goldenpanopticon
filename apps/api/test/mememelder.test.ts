import { fixtureTakes } from './mememelder-fixture-takes.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { memoryMedia, sources } from './media-fixture.js';
import { registerMememelderRoutes, planRemix } from '../src/mememelder.js';
import { tokenizeRemix, normalizeRemixWord } from '../src/remix-tokenize.js';
import { encodeRemixWav, pcmLayout, renderRemix, renderNativeSlices } from '../src/remix-media.js';
import { PgRemixCatalog, type RemixWord, type RemixCatalog } from '../src/remix-catalog.js';
const steamid = '76561198000000000';
function word(text: string, index = 0, extra: Partial<RemixWord> = {}): RemixWord {
  return {
    clip_id: 'clip-a',
    word_index: index,
    text,
    start_sample: 100 + index * 1000,
    end_sample: 600 + index * 1000,
    sample_rate: 24000,
    frame_count: 5000,
    alignment_status: 'aligned',
    alignment_confidence: -0.1,
    audio_path: 'synthetic.wav',
    audio_sha256: '',
    audio_bytes: 10044,
    duration_ms: 209,
    quality: 'clean',
    ...extra,
  };
}
test('tokenization preserves order, Unicode, apostrophes, original offsets and repeated input', () => {
  const text = '  ＨÉLLO, don’t! Café cafe\u0301; ΟΣ Οσ one-one.';
  const tokens = tokenizeRemix(text);
  assert.deepEqual(
    tokens.map((t) => t.normalized),
    ['héllo', "don't", 'café', 'café', 'οσ', 'οσ', 'one', 'one'],
  );
  assert(tokens.every((t) => text.slice(t.start, t.end) === t.text));
  assert.equal(normalizeRemixWord('  hi! '), 'hi');
  assert.equal(normalizeRemixWord('two words'), undefined);
});
test('planner rejects ASR estimates and invalid native intervals; prefers recorded runs then confidence', () => {
  const rows = [
    word('hello', 0, { clip_id: 'solo', alignment_confidence: 0 }),
    word('hello'),
    word('there', 1),
    word('missing', 2, { alignment_status: 'unalignable' }),
    word('outside', 3, { end_sample: 6000 }),
    word('zero', 4, { end_sample: 4100 }),
    word('fraction', 0, { start_sample: 1.5 }),
  ];
  const plan = planRemix(tokenizeRemix('HELLO there hello missing outside zero fraction'), rows);
  assert.deepEqual(
    plan.words.map((w) => w.clip_id),
    ['clip-a', 'clip-a', 'solo'],
  );
  assert.deepEqual(plan.missing, ['missing', 'outside', 'zero', 'fraction']);
  assert.equal(plan.tokens.length, 7);
});
test('24k PCM header includes valid zero length and parser rejects malformed formats', () => {
  const zero = encodeRemixWav(Buffer.alloc(0));
  assert.equal(zero.length, 44);
  assert.deepEqual(pcmLayout(zero), { offset: 44, length: 0, rate: 24000 });
  const bad = encodeRemixWav(Buffer.alloc(8));
  bad.writeUInt16LE(2, 22);
  assert.throws(() => pcmLayout(bad));
});
test('route integration selects immutable SteamID/snapshot, highlights missing and produces exact ordered crops', async () => {
  const media = memoryMedia();
  const pcm = Buffer.alloc(10000);
  for (let i = 0; i < 5000; i++) pcm.writeInt16LE(i, i * 2);
  const wav = encodeRemixWav(pcm);
  const digest = createHash('sha256').update(wav).digest('hex');
  const rows = [
    word('hello', 0, { audio_sha256: digest }),
    word('there', 1, { audio_sha256: digest }),
    word("don't", 2, { audio_sha256: digest }),
  ];
  let expired = false,
    withdrawn = false;
  let handle: string | null = 'Synthetic';
  const calls: unknown[] = [];
  const catalog: RemixCatalog = {
    policyEpoch: async () => '0',
    snapshot: async (id) => {
      calls.push(['snapshot', id]);
      return !expired && (!id || id === '7')
        ? { snapshot_id: '7', expires_at: new Date(Date.now() + 3600000).toISOString() }
        : undefined;
    },
    ...fixtureTakes,
    speakerHandle: async (s, id) => {
      assert.equal(s, '7');
      assert.equal(id, steamid);
      return handle;
    },
    speakers: async () => [{ steamid, name: 'Synthetic', clip_count: 1 }],
    words: async (s, id) => {
      calls.push(['words', s, id]);
      return id === steamid && !withdrawn ? rows : [];
    },
    current: async (s, id, ids) => {
      calls.push(['current', s, id, ids]);
      return withdrawn ? [] : ids;
    },
  };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  registerMememelderRoutes(app, catalog, media);
  try {
    media.add(wav);
    const payload = { steamid, snapshot: '7', text: 'HELLO, there hello!' };
    const speakers = await app.inject('/api/mememelder/speakers?q=Syn&limit=12');
    assert.equal(speakers.statusCode, 200);
    assert.equal(speakers.json().speakers[0].steamid, steamid);
    const directory = await app.inject('/api/players?q=Syn&page=0');
    assert.equal(directory.statusCode, 200);
    assert.equal(directory.headers['cache-control'], 'no-store');
    assert.deepEqual(directory.json(), { players: [{ steamid, name: 'Synthetic', clip_count: 1 }], snapshot: '7', next: false });
    assert.equal((await app.inject('/api/players?snapshot=8')).statusCode, 410);
    const checked = await app.inject({ method: 'POST', url: '/api/mememelder/check', payload });
    assert.equal(checked.statusCode, 200);
    assert.equal(checked.json().can_generate, true);
    assert(!('words' in checked.json()));
    assert.deepEqual(
      checked.json().tokens.map((t: { available: boolean }) => t.available),
      [true, true, true],
    );
    const audio = await app.inject({ method: 'POST', url: '/api/mememelder', payload });
    assert.equal(audio.statusCode, 200, audio.body);
    assert.equal(audio.headers['content-type'], 'audio/wav');
    assert.match(
      String(audio.headers['content-disposition']),
      /^attachment; filename="Synthetic-hello_there_hello\.wav"; filename\*=UTF-8''Synthetic-hello_there_hello\.wav$/,
    );
    assert.equal(audio.rawPayload.length, 44 + (1500 + 500) * 2);
    assert.equal(audio.rawPayload.readInt16LE(44 + 200 * 2), 300);
    assert.equal(audio.rawPayload.readInt16LE(44 + 1200 * 2), 1300);
    assert.equal(audio.rawPayload.readInt16LE(44 + (1500 + 200) * 2), 300);
    const again = await app.inject({ method: 'POST', url: '/api/mememelder', payload });
    assert.deepEqual(again.rawPayload, audio.rawPayload);
    assert.equal(again.headers['content-disposition'], audio.headers['content-disposition']);
    handle = '玩家 / Écho';
    const unicode = await app.inject({ method: 'POST', url: '/api/mememelder', payload });
    assert.equal(unicode.statusCode, 200);
    assert.equal(decodeURIComponent(String(unicode.headers['content-disposition']).split("UTF-8''")[1]), '玩家_Écho-hello_there_hello.wav');
    handle = null;
    const unnamed = await app.inject({ method: 'POST', url: '/api/mememelder', payload });
    assert.match(String(unnamed.headers['content-disposition']), /76561198000000000-hello_there_hello\.wav/);

    assert(calls.some((c) => JSON.stringify(c) === JSON.stringify(['words', '7', steamid])));
    const missing = await app.inject({
      method: 'POST',
      url: '/api/mememelder',
      payload: { ...payload, text: 'hello unknown unknown' },
    });
    assert.equal(missing.statusCode, 422);
    assert.deepEqual(missing.json().missing, ['unknown']);
    assert.equal(missing.json().tokens.length, 3);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mememelder',
          payload: { ...payload, text: '...' },
        })
      ).statusCode,
      422,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mememelder',
          payload: { ...payload, steamid: 'not-an-id' },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mememelder',
          payload: { ...payload, text: 'word '.repeat(101) },
        })
      ).statusCode,
      413,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mememelder/check',
          payload: { ...payload, steamid: '76561198000000001' },
        })
      ).json().can_generate,
      false,
    );
    withdrawn = true;
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/mememelder', payload })).statusCode,
      422,
    );
    withdrawn = false;
    expired = true;
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/mememelder/check', payload })).statusCode,
      410,
    );
  } finally {
    await app.close();
  }
});
test('withdrawal recheck, altered digest, frame mismatch and cancellation fail before audio release', async () => {
  const media = memoryMedia();
  try {
    const wav = encodeRemixWav(Buffer.alloc(10000, 20));
    media.add(wav);
    const row = word('hello', 0, { audio_sha256: createHash('sha256').update(wav).digest('hex') });
    await assert.rejects(renderRemix(sources(media), [{ ...row, audio_sha256: 'f'.repeat(64) }]), /changed/);
    await assert.rejects(renderRemix(sources(media), [{ ...row, frame_count: 5001 }]), /Alignment/);
    await assert.rejects(renderRemix(sources(media), [row], AbortSignal.abort()));
    const app = Fastify();
    registerMememelderRoutes(
      app,
      {
        policyEpoch: async () => '0',
        snapshot: async () => ({
          snapshot_id: '1',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        }),
        ...fixtureTakes,
        speakerHandle: async () => 'Synthetic',
        speakers: async () => [],
        words: async () => [row],
        current: async () => [],
      },
      media,
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/mememelder',
        payload: { steamid, text: 'hello' },
      });
      assert.equal(response.statusCode, 409);
      assert(!String(response.headers['content-type']).includes('audio'));
    } finally {
      await app.close();
    }
  } finally {
  }
});
test('catalog queries bind input, use serving views, current withdrawals, native alignment fields and candidate caps', async () => {
  const queries: { text: string; values: unknown[] }[] = [];
  const pool = {
    query: async (text: string, values: unknown[]) => {
      queries.push({ text, values });
      return { rows: [] };
    },
  };
  const connectedPool = { ...pool, connect: async () => ({query: pool.query, release: () => {}}) };
  const catalog = new PgRemixCatalog(connectedPool as never);
  await catalog.words('7', steamid, ["don't", "';DROP"]);
  await catalog.speakers('7', '100%_medic', 12);
  await catalog.current('7', steamid, ['clip-a']);
  assert.equal(await catalog.speakerHandle('7', steamid), null);
  assert.deepEqual(queries.at(-1)?.values, ['7', steamid]);
  assert.match(queries.at(-1)!.text, /WHERE c.snapshot_id=\$1 AND c.steam_id=\$2/);
  assert(queries.every((q) => !q.text.includes('catalog.')));
  assert(queries[0].text.includes("alignment_status = 'aligned'"));
  assert(queries[0].text.includes('rank<=64'));
  assert(!queries[0].text.includes("';DROP"));
  assert.deepEqual(queries[0].values, ['7', steamid, ["don't", "';DROP"]]);
  assert.equal(queries.find(q=>q.text.includes('AS clip_count'))!.values[2], '%100\\%\\_medic%');
});

test('shared native slices preserve exact spans and reuse a source for ordered repeats; alternate native rate resamples only after cropping', async () => {
  const media = memoryMedia();
  try {
    const pcm = Buffer.alloc(10000);
    for (let i = 0; i < 5000; i++) pcm.writeInt16LE(i, i * 2);
    const wav = encodeRemixWav(pcm);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    media.add(wav);
    const row = word('hello', 0, {
      sample_rate: 8000,
      audio_sha256: createHash('sha256').update(wav).digest('hex'),
    });
    const pieces = await renderNativeSlices(sources(media), [row, row]);
    assert.equal(pieces.length, 2);
    assert.equal(pieces[0].length, 1500 * 2);
    assert.equal(pieces[0].readInt16LE(0), 100);
    assert.equal(pieces[0].readInt16LE(300 * 2), 200);
    assert.deepEqual(pieces[1], pieces[0]);
  } finally {
  }
});

test('Mememelder enforces its client generation budget', async () => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    begun = new Promise<void>((resolve) => {
      started = resolve;
    });
  const catalog: RemixCatalog = {
    policyEpoch: async () => '0',
    snapshot: async () => ({
      snapshot_id: '5',
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    }),
    ...fixtureTakes,
    speakerHandle: async () => 'Synthetic',
    speakers: async () => [],
    current: async () => [],
    words: async () => {
      started();
      await gate;
      return [];
    },
  };
  const app = Fastify();
  registerMememelderRoutes(app, catalog, memoryMedia());
  try {
    await app.ready();
    const first = app.inject({
      method: 'POST',
      url: '/api/mememelder',
      payload: { steamid, text: 'unavailable' },
    });
    await begun;
    const second = await app.inject({
      method: 'POST',
      url: '/api/mememelder',
      payload: { steamid, text: 'unavailable' },
    });
    assert.equal(second.statusCode, 429);
    release();
    assert.equal((await first).statusCode, 422);
  } finally {
    release();
    await app.close();
  }
});
test('policy epoch changes during planning, rendering or final source authorization prevent WAV delivery', async () => {
  const media = memoryMedia();
  try {
    const wav = encodeRemixWav(Buffer.alloc(10000, 20));
    media.add(wav);
    const row = word('hello', 0, { audio_sha256: createHash('sha256').update(wav).digest('hex') });
    for (const stage of ['plan', 'render', 'authorization', 'stable']) {
      let epoch = 0,
        reads = 0;
      const catalog: RemixCatalog = {
        policyEpoch: async () => {
          reads++;
          if (stage === 'render' && reads === 3) epoch++;
          return String(epoch);
        },
        snapshot: async (id) => ({
          snapshot_id: id ?? '7',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        }),
        ...fixtureTakes,
        speakerHandle: async () => 'Synthetic',
        speakers: async () => [],
        words: async () => {
          if (stage === 'plan') epoch++;
          return [row];
        },
        current: async () => {
          if (stage === 'authorization') epoch++;
          return [row.clip_id];
        },
      };
      const app = Fastify();
      registerMememelderRoutes(app, catalog, media);
      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/mememelder',
          payload: { steamid, text: 'hello', ...(stage === 'plan' ? { snapshot: '5' } : {}) },
        });
        assert.equal(
          response.statusCode,
          stage === 'stable' ? 200 : 409,
          stage + ': ' + response.body,
        );
        if (stage !== 'stable') assert(!String(response.headers['content-type']).includes('audio'));
        else {
          assert.equal(reads, 4);
          assert.match(String(response.headers['content-disposition']), /76561198000000000-hello\.wav|Synthetic-hello\.wav/);
        }
      } finally {
        await app.close();
      }
    }
  } finally {
  }
});

test('pinned occurrences page, preview, compose, and remain fixed on reroll while policy is current', async () => {
  const media = memoryMedia();
  const pcm = Buffer.alloc(10000);
  for (let i = 0; i < 5000; i++) pcm.writeInt16LE(i, i * 2);
  const wav = encodeRemixWav(pcm), digest = createHash('sha256').update(wav).digest('hex');
  const rows = [word('hello'), word('hello', 1), word('there', 2), word('there', 3)]
    .map((w) => ({ ...w, audio_sha256: digest }));
  let epoch = '1', visible = true, retained = true;
  const catalog: RemixCatalog = {
    ...fixtureTakes,
    policyEpoch: async () => epoch,
    snapshot: async () => retained ? { snapshot_id: '7', expires_at: '2099-01-01T00:00:00Z' } : undefined,
    speakerHandle: async () => 'Synthetic', speakers: async () => [],
    words: async (_, id, terms) => visible && id === steamid ? rows.filter((w) => terms.includes(w.text)) : [],
    current: async (_, id, ids) => visible && id === steamid ? ids : [],
  };
  const app = Fastify();
  registerMememelderRoutes(app, catalog, media, 'synthetic-occurrence-test-secret');
  const url = '/api/mememelder/occurrences?snapshot=7&steamid=' + steamid + '&word=hello&limit=1';
  const render = (text: string, picks: {position:number; occurrence_id:string}[], extra = {}) =>
    app.inject({ method: 'POST', url: '/api/mememelder', payload: { steamid, snapshot: '7', text, picks, ...extra } });
  try {
    media.add(wav);
    const first = await app.inject(url);
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers['cache-control'], 'no-store');
    const { next, occurrences } = first.json();
    assert.equal(occurrences.length, 1);
    assert(!('audio_path' in occurrences[0]));
    const second = (await app.inject(url + '&cursor=' + next)).json();
    assert.equal(second.next, null);
    const pick = { position: 0, occurrence_id: second.occurrences[0].occurrence_id };
    assert.equal((await app.inject(url.replace('word=hello', 'word=there') + '&cursor=' + next)).statusCode, 409);
    const expected = await renderRemix(sources(media), [rows[1]]);
    const sample = await render('hello', [pick]);
    assert.equal(sample.statusCode, 200, sample.body);
    assert.deepEqual(sample.rawPayload, expected);
    assert.equal((await render('there', [pick])).statusCode, 409);
    assert.equal((await render('hello', [{ ...pick, position: 2 }])).statusCode, 409);
    assert.equal((await render('hello', [pick, pick])).statusCode, 409);
    assert.equal((await render('hello', [pick], { steamid: '76561198000000001' })).statusCode, 409);
    assert.equal((await render('hello', [{ ...pick, occurrence_id: pick.occurrence_id + 'X' }])).statusCode, 400);
    const generated = await render('hello there', [pick], { selection: true });
    assert.equal(generated.statusCode, 200, generated.body);
    const initialTake = generated.rawPayload.subarray(44, 44 + expected.length - 44);
    assert.deepEqual(initialTake, expected.subarray(44));
    const reroll = await render('hello there', [pick], { reroll: generated.headers['x-mememelder-selection'] });
    assert.equal(reroll.statusCode, 200, reroll.body);
    assert.deepEqual(reroll.rawPayload.subarray(44, 44 + expected.length - 44), initialTake);
    assert.notDeepEqual(reroll.rawPayload, generated.rawPayload);
    const pinnedOnly = await render('hello', [pick], { selection: true });
    assert.equal((await render('hello', [pick], { reroll: pinnedOnly.headers['x-mememelder-selection'] })).statusCode, 204);
    visible = false;
    assert.equal((await render('hello', [pick])).statusCode, 409);
    visible = true;
    epoch = '2';
    assert.equal((await app.inject(url + '&cursor=' + next)).statusCode, 409);
    assert.equal((await render('hello', [pick])).statusCode, 409);
    retained = false;
    assert.equal((await render('hello', [pick])).statusCode, 410);
  } finally {
    await app.close();
  }
});

test('administrative benchmark mode admits simultaneous remixes from one client', { timeout: 5000 }, async () => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    begun = new Promise<void>((resolve) => {
      started = resolve;
    });
  let count = 0;
  const catalog: RemixCatalog = {
    policyEpoch: async () => '0',
    snapshot: async () => ({
      snapshot_id: '5',
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    }),
    ...fixtureTakes,
    speakerHandle: async () => 'Synthetic',
    speakers: async () => [],
    current: async () => [],
    words: async () => {
      if (++count === 2) started();
      await gate;
      return [];
    },
  };
  const app = Fastify();
  const prior = process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  process.env.TF2_BENCHMARK_DISABLE_LIMITERS = '1';
  registerMememelderRoutes(app, catalog, memoryMedia());
  if (prior === undefined) delete process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  else process.env.TF2_BENCHMARK_DISABLE_LIMITERS = prior;
  try {
    await app.ready();
    const first = app.inject({
      method: 'POST',
      url: '/api/mememelder',
      payload: { steamid, text: 'unavailable' },
    });
    const second = app.inject({
      method: 'POST',
      url: '/api/mememelder',
      payload: { steamid, text: 'unavailable' },
    });
    const both = Promise.all([first, second]);
    await begun;
    release();
    assert.deepEqual((await both).map(r => r.statusCode), [422, 422]);
    assert.equal((await first).statusCode, 422);
  } finally {
    release();
    await app.close();
  }
});

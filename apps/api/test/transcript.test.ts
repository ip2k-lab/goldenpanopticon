import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { memoryMedia, sources } from './media-fixture.js';
import { tokens } from '../src/catalog.js';
import { buildServer } from '../src/server.js';
import { registerTranscriptRoutes } from '../src/transcript.js';
import {
  transcriptKey,
  PgTranscriptCatalog,
  type TranscriptCatalog,
  type TranscriptLine,
  type TranscriptWord,
} from '../src/transcript-catalog.js';
import { boundaryStatus, renderTranscriptSelection } from '../src/transcript-media.js';
const secret = 'synthetic-transcript-secret-at-least-32-characters';
function wav(value = 1000, frames = 800) {
  const out = Buffer.alloc(44 + frames * 2);
  out.write('RIFF');
  out.writeUInt32LE(out.length - 8, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24);
  out.writeUInt32LE(16000, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(frames * 2, 40);
  for (let i = 44; i < out.length; i += 2) out.writeInt16LE(value, i);
  return out;
}
function word(index: number, start = index * 200, end = start + 200): TranscriptWord {
  return {
    clip_id: 'a',
    word_index: index,
    text: ['one', 'two', 'three'][index] ?? 'word',
    start_sample: start,
    end_sample: end,
    sample_rate: 8000,
    frame_count: 800,
    alignment_status: 'aligned',
    demo_time_ms: 1000 + start / 8,
    recorded_at: null,
    round_time_ms: null,
  };
}
function line(id = 'a', demo = 'demo', time: number | null = 1000, value = 1000): TranscriptLine {
  const audio = wav(value);
  return {
    clip_id: id,
    speaker_name: 'Synthetic',
    steam_id: '76561198000000000',
    recorded_at: null,
    round_time_ms: null,
    transcript: 'one two three',
    audio_path: id + '.wav',
    duration_ms: 100,
    audio_bytes: audio.length,
    audio_sha256: createHash('sha256').update(audio).digest('hex'),
    demo_id: demo,
    map: 'cp_synthetic',
    round_number: null,
    demo_time_ms: time,
    identity_state: 'verified',
    quality: 'synthetic',
    source_ordinal: 1,
    demo_start_sample: null,
    pcm_sample_rate: null,
    session_order: '2026-01-01 00:00:00.000000',
    words: [word(0), word(1), word(2)].map((w) => ({ ...w, clip_id: id })),
  };
}
/** A fake pool whose clients pass statements through, minus transaction control. */
function direct<P extends { query: (sql: string, values: unknown[]) => Promise<unknown> }>(pool: P) {
  return {
    ...pool,
    connect: async () => ({
      query: (sql: string, values: unknown[]) =>
        /^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql) ? { rows: [] } : pool.query(sql, values),
      release: () => {},
    }),
  };
}
function fixture(rows: TranscriptLine[]) {
  let expired = false;
  const catalog: TranscriptCatalog = {
    policy: async () => '1',
    snapshot: async () =>
      expired ? undefined : { snapshot_id: '1', expires_at: null as unknown as string },
    lines: async (_s, scope, key, reverse, limit, ids) => {
      let selected = rows.filter(
        (l) =>
          (!scope.demoId || scope.demoId === l.demo_id) &&
          (!scope.steamId || scope.steamId === l.steam_id) &&
          (!ids || ids.includes(l.clip_id)),
      );
      selected.sort(
        (a, b) =>
          a.session_order.localeCompare(b.session_order) ||
          a.demo_id.localeCompare(b.demo_id) ||
          (a.demo_time_ms ?? 9007199254740991) - (b.demo_time_ms ?? 9007199254740991) ||
          (a.source_ordinal ?? 2147483647) - (b.source_ordinal ?? 2147483647) ||
          a.clip_id.localeCompare(b.clip_id),
      );
      if (key) {
        const at = selected.findIndex(
          (l) => JSON.stringify(transcriptKey(l)) === JSON.stringify(key),
        );
        selected = reverse ? selected.slice(0, at).reverse() : selected.slice(at + 1);
      } else if (reverse) selected.reverse();
      return selected.slice(0, limit);
    },
  };
  return {
    catalog,
    expire: () => {
      expired = true;
    },
  };
}
test('native boundaries require aligned safe sample offsets', () => {
  assert.equal(boundaryStatus(word(0)), 'exact');
  assert.equal(boundaryStatus({ ...word(0), alignment_status: 'unaligned' }), 'unaligned');
  assert.equal(boundaryStatus({ ...word(0), end_sample: 801 }), 'invalid');
  assert.equal(boundaryStatus({ ...word(0), start_sample: 0.1 }), 'invalid');
});
test('mid-line native crop, contiguous spacing, overlap, crosstalk exclusion and sessions', async () => {
  const media = memoryMedia();
  try {
    for (const id of ['a', 'b', 'c'])
      media.add(wav(id === 'b' ? 2000 : 1000));
    const a = line(),
      b = line('b', 'demo', 1025, 2000),
      c = line('c', 'other', 2000);
    let out = await renderTranscriptSelection(sources(media), [a], [{ clip_id: 'a', word_index: 1 }]);
    assert.equal(out.length, 44 + 600 * 2);
    assert.equal(out.readInt16LE(44), 1000);
    a.words = [word(0, 0, 100), word(1, 200, 300)];
    out = await renderTranscriptSelection(
      sources(media),
      [a],
      [
        { clip_id: 'a', word_index: 0 },
        { clip_id: 'a', word_index: 1 },
      ],
    );
    assert.equal(out.length, 44 + 900 * 2);
    assert.equal(out.readInt16LE(44 + 450 * 2), 1000);
    a.words = [word(0, 0, 400)];
    b.words = [{ ...word(0, 0, 400), clip_id: 'b' }];
    out = await renderTranscriptSelection(
      sources(media),
      [a, b],
      [
        { clip_id: 'a', word_index: 0 },
        { clip_id: 'b', word_index: 0 },
      ],
    );
    assert.equal(out.length, 44 + 1800 * 2);
    assert.equal(out.readInt16LE(44 + 900 * 2), 3000);
    out = await renderTranscriptSelection(sources(media), [a, b], [{ clip_id: 'a', word_index: 0 }]);
    assert.equal(out.length, 44 + 1200 * 2);
    assert.equal(out.readInt16LE(44 + 900 * 2), 1000);
    out = await renderTranscriptSelection(
      sources(media),
      [a, c],
      [
        { clip_id: 'a', word_index: 0 },
        { clip_id: 'c', word_index: 0 },
      ],
    );
    assert.equal(out.length, 44 + 1800 * 2);
    await assert.rejects(renderTranscriptSelection(sources(media), [a], [{ clip_id: 'a', word_index: 88 }]));
    await assert.rejects(
      renderTranscriptSelection(
        sources(media),
        [{ ...a, words: [{ ...word(0), alignment_status: 'unaligned' }] }],
        [{ clip_id: 'a', word_index: 0 }],
      ),
    );
  } finally {
  }
});
test('signed scoped paging backwards/forwards and preview/download identical, withdrawal, expiry', async () => {
  const media = memoryMedia(),
    rows = [line('a'), line('b', 'demo', 1100), line('c', 'other', 0)],
    f = fixture(rows);
  const base = {
    policy: f.catalog.policy,
    snapshot: f.catalog.snapshot,
    search: async () => [],
    summary: async () => ({ count: 0, bytes: 0 }),
  };
  const app = buildServer(base, media, secret);
  registerTranscriptRoutes(app, f.catalog, media, secret);
  try {
    for (const r of rows) media.add(wav());
    const initial = await app.inject('/api/transcript?demoId=demo&limit=1');
    assert.equal(initial.statusCode, 200);
    const first = initial.json();
    assert.equal(first.lines[0].clip_id, 'a');
    assert.equal(tokens(secret).read<{ epoch: string }>(first.token).epoch, '1');
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/transcript/selection',
          payload: {
            token: first.token,
            words: Array.from({ length: 1000 }, () => ({
              clip_id: 'x'.repeat(200),
              word_index: 0,
            })),
          },
        })
      ).statusCode,
      409,
    );
    assert.equal(first.lines[0].words[0].start_seconds, 0);
    assert(!('audio_path' in first.lines[0]));
    assert(!('session_order' in first.lines[0]));
    const second = (
      await app.inject(
        '/api/transcript?' +
          new URLSearchParams({ token: first.token, cursor: first.next, limit: '1' }),
      )
    ).json();
    assert.equal(second.lines[0].clip_id, 'b');
    const prev = (
      await app.inject(
        '/api/transcript?' +
          new URLSearchParams({ token: first.token, cursor: second.previous, limit: '1' }),
      )
    ).json();
    assert.equal(prev.lines[0].clip_id, 'a');
    assert.equal(
      (
        await app.inject(
          '/api/transcript?' + new URLSearchParams({ token: first.token, demoId: 'other' }),
        )
      ).statusCode,
      400,
    );
    assert.equal((await app.inject('/api/transcript?day=2026-02-30')).statusCode, 400);
    const payload = { token: first.token, words: [{ clip_id: 'a', word_index: 1 }] };
    const preview = await app.inject({ method: 'POST', url: '/api/transcript/selection', payload }),
      download = await app.inject({
        method: 'POST',
        url: '/api/transcript/selection',
        payload: { ...payload, download: true },
      });
    assert.equal(preview.statusCode, 200);
    assert.deepEqual(preview.rawPayload, download.rawPayload);
    assert.match(String(download.headers['content-disposition']), /attachment/);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/transcript/selection',
          payload: { ...payload, words: [{ clip_id: 'c', word_index: 0 }] },
        })
      ).statusCode,
      409,
    );
    rows.splice(0, 1);
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/transcript/selection', payload })).statusCode,
      409,
    );
    f.expire();
    assert.equal((await app.inject('/api/transcript?token=' + first.token)).statusCode, 410);
  } finally {
    await app.close();
  }
});
test('unlisted digests, missing objects and changed bytes are denied before output', async () => {
  const a = line();
  const media = memoryMedia([wav()]);
  await assert.rejects(
    renderTranscriptSelection(sources(media), [{ ...a, audio_sha256: '0'.repeat(64) }], [{ clip_id: 'a', word_index: 0 }]),
    /Source audio changed/,
  );
  media.store.faults.set(a.audio_sha256, 'missing');
  await assert.rejects(
    renderTranscriptSelection(sources(media), [a], [{ clip_id: 'a', word_index: 0 }]),
    /Source audio changed/,
  );
  media.store.faults.set(a.audio_sha256, 'corrupt');
  await assert.rejects(
    renderTranscriptSelection(sources(media), [a], [{ clip_id: 'a', word_index: 0 }]),
    (error: { statusCode?: number }) => error.statusCode === 503,
  );
  media.store.faults.clear();
  await assert.rejects(
    renderTranscriptSelection(
      sources(media),
      [a, line('b', 'demo', 200000)],
      [
        { clip_id: 'a', word_index: 0 },
        { clip_id: 'b', word_index: 0 },
      ],
    ),
  );
});
test('SQL scope uses parameters and deterministic keyset, no private catalog access', async () => {
  const calls: { sql: string; args: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, args: unknown[]) => {
      calls.push({ sql, args });
      return { rows: [] };
    },
  };
  const catalog = new PgTranscriptCatalog(direct(pool) as never);
  await catalog.lines(
    '1',
    { demoId: "';--", day: '2026-01-01', steamId: '76561198000000000' },
    transcriptKey(line()),
    false,
    51,
  );
  assert(!calls[0].sql.includes("';--"));
  assert(calls[0].args.includes("';--"));
  assert.match(calls[0].sql, /source_ordinal/);
  assert.match(calls[0].sql, /COLLATE "C"/);
  assert(!calls[0].sql.includes('catalog.'));
});
test('policy epoch invalidates a selection and changing policy during page read blocks delivery', async () => {
  const f = fixture([line()]);
  let epoch = '1';
  f.catalog.policy = async () => epoch;
  const media = memoryMedia();
  const base = {
    policy: f.catalog.policy,
    snapshot: f.catalog.snapshot,
    search: async () => [],
    summary: async () => ({ count: 0, bytes: 0 }),
  };
  const app = buildServer(base, media, secret);
  registerTranscriptRoutes(app, f.catalog, media, secret);
  try {
    const first = (await app.inject('/api/transcript?demoId=demo')).json();
    epoch = '2';
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/transcript/selection',
          payload: { token: first.token, words: [{ clip_id: 'a', word_index: 0 }] },
        })
      ).statusCode,
      409,
    );
    let reads = 0;
    f.catalog.policy = async () => String(++reads);
    assert.equal((await app.inject('/api/transcript?demoId=demo')).statusCode, 409);
  } finally {
    await app.close();
  }
});
test('unknown clocks concatenate and unselected mid-line speech becomes silence', async () => {
  const media = memoryMedia();
  try {
    media.add(wav());
    const a = line();
    const out = await renderTranscriptSelection(
      sources(media),
      [a],
      [
        { clip_id: 'a', word_index: 0 },
        { clip_id: 'a', word_index: 2 },
      ],
    );
    assert.equal(out.length, 44 + 1800 * 2);
    assert.equal(out.readInt16LE(44 + 900 * 2), 0);
    const unknown = await renderTranscriptSelection(
      sources(media),
      [{ ...a, demo_time_ms: null }],
      [
        { clip_id: 'a', word_index: 0 },
        { clip_id: 'a', word_index: 2 },
      ],
    );
    assert.equal(unknown.length, 44 + 1200 * 2);
    assert.equal(unknown.readInt16LE(44 + 900 * 2), 1000);
  } finally {
  }
});

test('separate selected lines retain sub-millisecond native origins and word offsets', async () => {
  const media = memoryMedia();
  try {
    media.add(wav());
    media.add(wav(2000));
    for (const [originA, originB, originRate, startA, startB, offsetFrames] of [
      [8001, 8003, 8000, 0, 0, 6],
      [8001, 8003, 8000, 10, 11, 9],
      [16002, 16006, 16000, 10, 11, 9],
    ]) {
      const a = {
        ...line('a', 'demo', 1000),
        demo_start_sample: originA,
        pcm_sample_rate: originRate,
        words: [word(0, startA, startA + 4)],
      };
      const b = {
        ...line('b', 'demo', 1000, 2000),
        demo_start_sample: originB,
        pcm_sample_rate: originRate,
        words: [{ ...word(0, startB, startB + 4), clip_id: 'b' }],
      };
      const out = await renderTranscriptSelection(
        sources(media),
        [a, b],
        [
          { clip_id: 'a', word_index: 0 },
          { clip_id: 'b', word_index: 0 },
        ],
      );
      const samples = Array.from({ length: (out.length - 44) / 2 }, (_, i) =>
        out.readInt16LE(44 + i * 2),
      );
      assert.deepEqual(samples, [
        ...Array(offsetFrames).fill(1000),
        ...Array(12 - offsetFrames).fill(3000),
        ...Array(offsetFrames).fill(2000),
      ]);
    }
  } finally {
  }
});

test('transcript catalog converts native timeline origins from PostgreSQL integers', async () => {
  let reads = 0;
  const pool = {
    query: async () => ({
      rows:
        reads++ === 0 ? [{ ...line(), demo_start_sample: '8001', pcm_sample_rate: '8000' }] : [],
    }),
  };
  const rows = await new PgTranscriptCatalog(direct(pool) as never).lines(
    '1',
    { demoId: 'demo' },
    undefined,
    false,
    1,
  );
  assert.equal(rows[0].demo_start_sample, 8001);
  assert.equal(rows[0].pcm_sample_rate, 8000);
});

test('durable excerpt uses original retained snapshot and screenplay token; refuses expired, excluded and changed policy', async () => {
  const media = memoryMedia();
  const rows = [line('a'), line('b', 'demo', 1100)], f = fixture(rows);
  let epoch = '1', revoked = false, changeDuringRead = false, withdrawDuringRead = false;
  const originalLines = f.catalog.lines;
  f.catalog.snapshot = async id => id === '1' ? { snapshot_id: '1', expires_at: null as unknown as string } : undefined;
  f.catalog.policy = async () => epoch;
  f.catalog.lines = async (...args) => {
    const result = revoked ? [] : await originalLines(...args);
    if (changeDuringRead) epoch = '2';
    if (withdrawDuringRead) revoked = true;
    return result;
  };
  const app = buildServer({ policy: f.catalog.policy, snapshot: f.catalog.snapshot,
    search: async () => [], summary: async () => ({ count: 0, bytes: 0 }) }, media, secret);
  registerTranscriptRoutes(app, f.catalog, media, secret);
  const payload = { snapshot: '1', scope: { demoId: 'demo' }, words: [
    { clip_id: 'a', word_index: 1 }, { clip_id: 'b', word_index: 0 }] };
  const post = (body: unknown) => app.inject({ method: 'POST', url: '/api/transcript/selection', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  try {
    media.add(wav()); media.add(wav());
    const durable = await post(payload);
    assert.equal(durable.statusCode, 200);
    const screenplayToken = tokens(secret).sign({ kind: 'transcript', snapshot: '1', epoch,
      expires: new Date(Date.now() + 60000).toISOString(), scope: payload.scope, filters: {}, showEvents: true });
    const signed = await post({ token: screenplayToken, words: payload.words });
    assert.equal(signed.statusCode, 200);
    assert.deepEqual(durable.rawPayload, signed.rawPayload);
    const expiredToken = tokens(secret).sign({ kind: 'transcript', snapshot: '1', epoch,
      expires: '2000-01-01T00:00:00.000Z', scope: payload.scope, filters: {} });
    assert.equal((await post({ token: expiredToken, words: payload.words })).statusCode, 410);
    assert.equal((await post(payload)).statusCode, 200, 'saved references survive signed-token expiry');
    assert.equal((await post({ token: '', words: payload.words })).statusCode, 400);
    assert.equal((await post({ ...payload, snapshot: '2' })).statusCode, 410);
    assert.equal((await post({ ...payload, snapshot: '9223372036854775808' })).statusCode, 400);
    assert.equal((await post({ ...payload, token: screenplayToken })).statusCode, 400);
    assert.equal((await post({ ...payload, scope: { day: '2026-02-30' } })).statusCode, 400);
    assert.equal((await post({ ...payload, scope: { sides: true } })).statusCode, 400);
    assert.equal((await post({ ...payload, scope: { demoId: 'other' } })).statusCode, 409);
    revoked = true;
    assert.equal((await post(payload)).statusCode, 409);
    revoked = false; withdrawDuringRead = true;
    assert.equal((await post(payload)).statusCode, 409, 'withdrawal during rendering is rechecked');
    withdrawDuringRead = false; revoked = false; changeDuringRead = true;
    assert.equal((await post(payload)).statusCode, 409);
    changeDuringRead = false;
    assert.equal((await post({ token: screenplayToken, words: payload.words })).statusCode, 409);
    // Fresh durable request is reauthorized under the new policy, not a saved token.
    assert.equal((await post(payload)).statusCode, 200);
    for (let i = 0; i < 120; i++) await post({ ...payload, snapshot: '2' });
    assert.equal((await post(payload)).statusCode, 429);
  } finally { await app.close(); }
});

test('transcript SQL reads scoped clips once and probes words per clip ID', async () => {
  const calls: { sql: string; args: unknown[] }[] = [];
  let reads = 0;
  const pool = {
    query: async (sql: string, args: unknown[]) => {
      calls.push({ sql, args });
      return { rows: reads++ === 0 ? [line('a'), line('b')] : [] };
    },
  };
  await new PgTranscriptCatalog(direct(pool) as never).lines('1', { steamId: '76561198000000000' }, undefined, false, 2);
  const [page, words] = calls.map((c) => c.sql);
  // The scope is filtered once; session order comes from a per-demo map, not
  // from a join that the serving overlay re-evaluates for every scoped clip.
  assert.match(page, /WITH scoped AS MATERIALIZED \(SELECT c\.\* FROM serve\.clips c WHERE/);
  assert.match(page, /jsonb_object_agg/);
  assert.doesNotMatch(page, /JOIN sessions s USING/);
  assert.equal(page.match(/FROM serve\.clips/g)?.length, 2);
  assert.match(words, /clip_id IN \(SELECT DISTINCT unnest\(\$2::text\[\]\)\)/);
  assert.doesNotMatch(words, /=ANY\(/);
  assert.deepEqual(calls[1].args, ['1', ['a', 'b']]);
});

test('a transcript page probes only the opposite direction for its neighbour', async () => {
  const media = memoryMedia();
  const rows = ['a', 'b', 'c', 'd', 'e'].map((id, i) => line(id, 'demo', i * 1000)),
    f = fixture(rows);
  const reads: boolean[] = [];
  const inner = f.catalog.lines;
  f.catalog.lines = async (...args) => {
    reads.push(args[3]);
    return inner(...args);
  };
  const app = buildServer(
    { policy: f.catalog.policy, snapshot: f.catalog.snapshot, search: async () => [], summary: async () => ({ count: 0, bytes: 0 }) },
    media,
    secret,
  );
  registerTranscriptRoutes(app, f.catalog, media, secret);
  const get = async (q: Record<string, string>) => {
    reads.length = 0;
    const r = await app.inject('/api/transcript?' + new URLSearchParams(q));
    assert.equal(r.statusCode, 200);
    return { ...r.json(), reads: reads.length };
  };
  try {
    const first = await get({ demoId: 'demo', limit: '2' });
    assert.deepEqual(first.lines.map((l: TranscriptLine) => l.clip_id), ['a', 'b']);
    assert.equal(first.reads, 2);
    assert(first.next && !first.previous);
    const middle = await get({ token: first.token, cursor: first.next, limit: '2' });
    assert.deepEqual(middle.lines.map((l: TranscriptLine) => l.clip_id), ['c', 'd']);
    assert.equal(middle.reads, 2);
    assert(middle.next && middle.previous);
    const last = await get({ token: first.token, cursor: middle.next, limit: '2' });
    assert.deepEqual(last.lines.map((l: TranscriptLine) => l.clip_id), ['e']);
    assert(!last.next && last.previous);
    const back = await get({ token: first.token, cursor: last.previous, limit: '2' });
    assert.deepEqual(back.lines.map((l: TranscriptLine) => l.clip_id), ['c', 'd']);
    assert.equal(back.reads, 2);
    assert(back.next && back.previous);
    const start = await get({ token: first.token, cursor: back.previous, limit: '2' });
    assert.deepEqual(start.lines.map((l: TranscriptLine) => l.clip_id), ['a', 'b']);
    assert(start.next && !start.previous);
    // Exactly one page in scope: nothing either side.
    const whole = await get({ demoId: 'demo', limit: '5' });
    assert.equal(whole.lines.length, 5);
    assert(!whole.next && !whole.previous);
  } finally {
  }
});

test('transcript reads run read-only with JIT off and release their client', async () => {
  const statements: string[] = [], releases: boolean[] = [];
  let reads = 0;
  const pool = {
    connect: async () => ({
      query: async (sql: string) => {
        statements.push(sql.startsWith('WITH scoped') ? 'page' : sql.includes('serve.words') ? 'words' : sql);
        return { rows: sql.startsWith('WITH scoped') && reads++ === 0 ? [line('a')] : [] };
      },
      release: (discard: boolean) => releases.push(discard),
    }),
    query: async () => assert.fail('the shared pool must not run reader queries directly'),
  };
  await new PgTranscriptCatalog(pool as never).lines('1', { demoId: 'demo' }, undefined, false, 1);
  assert.deepEqual(statements, [
    'BEGIN READ ONLY', 'SET LOCAL jit=off', 'page', 'COMMIT',
    'BEGIN READ ONLY', 'SET LOCAL jit=off', 'words', 'COMMIT',
  ]);
  assert.deepEqual(releases, [false, false]);
});

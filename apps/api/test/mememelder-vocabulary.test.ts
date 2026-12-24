import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import {
  PgMememelderVocabularyCatalog,
  completionInput,
  registerMememelderVocabularyRoutes,
  type MememelderVocabularyCatalog,
} from '../src/mememelder-vocabulary.js';
const steamid = '76561198000000000';
function fixture() {
  const calls: unknown[][] = [];
  const catalog: MememelderVocabularyCatalog = {
    policyEpoch: async () => '1',
    snapshot: async (id) =>
      id === '2' ? undefined : { snapshot_id: '1', expires_at: '2099-01-01' },
    vocabulary: async (...args) => {
      calls.push(args);
      return [
        { token: "don't", count: 3 },
        { token: 'two words', count: 2 },
      ];
    },
    continuations: async (...args) => {
      calls.push(args);
      return args[2].length > 1 ? [] : [{ token: 'go', count: 2 }];
    },
  };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  registerMememelderVocabularyRoutes(app, catalog);
  return { app, catalog, calls };
}
test('completion prefixes preserve Unicode/apostrophe normalization and UTF-16 replacement offsets', () => {
  assert.deepEqual(completionInput('Move, ＤＯＮ’T'), {
    prefix: "don't",
    context: ['move'],
    replace: { start: 6, end: 11 },
    tokenCount: 2,
  });
  assert.deepEqual(completionInput('😀 go go '), {
    prefix: '',
    context: ['go', 'go'],
    replace: { start: 9, end: 9 },
    tokenCount: 2,
  });
  assert.deepEqual(completionInput('one two three four.'), {
    prefix: '',
    context: ['two', 'three', 'four'],
    replace: { start: 19, end: 19 },
    tokenCount: 4,
  });
});
test('aligned vocabulary bounds, canonical filtering, identity and expired snapshots', async () => {
  const { app, calls } = fixture();
  try {
    const response = await app.inject(
      `/api/mememelder/vocabulary?steamid=${steamid}&snapshot=1&prefix=ＤＯＮ’Ｔ&limit=1`,
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().words, [{ token: "don't", count: 3 }]);
    assert.equal(response.json().has_more, true);
    assert.deepEqual(calls, [['1', steamid, "don't", 2]]);
    for (const query of ['limit=61', 'prefix=two%20words', 'unexpected=yes'])
      assert.equal(
        (await app.inject(`/api/mememelder/vocabulary?steamid=${steamid}&${query}`)).statusCode,
        400,
      );
    assert.equal((await app.inject(`/api/mememelder/vocabulary?steamid=bad`)).statusCode, 400);
    assert.equal(
      (await app.inject(`/api/mememelder/vocabulary?steamid=${steamid}&snapshot=2`)).statusCode,
      410,
    );
  } finally {
    await app.close();
  }
});
test('completion uses longest observed suffix, never invents a contextual vocabulary fallback', async () => {
  const { app, catalog, calls } = fixture();
  try {
    const request = (text: string) =>
      app.inject({
        method: 'POST',
        url: '/api/mememelder/complete',
        payload: { snapshot: '1', steamid, text },
      });
    const response = await request('we can g');
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().context, ['can']);
    assert.deepEqual(response.json().replace, { start: 7, end: 8 });
    assert.deepEqual(calls, [
      ['1', steamid, ['we', 'can'], 'g', 9],
      ['1', steamid, ['can'], 'g', 9],
    ]);
    calls.length = 0;
    catalog.continuations = async (...args) => {
      calls.push(args);
      return [];
    };
    assert.deepEqual((await request('unknown ')).json().suggestions, []);
    assert.equal(calls.length, 1);
    calls.length = 0;
    assert.deepEqual((await request('go '.repeat(100))).json().suggestions, []);
    assert.equal(calls.length, 0);
    assert.equal((await request('go '.repeat(101))).statusCode, 413);
    assert.equal((await request('a'.repeat(1001))).statusCode, 400);
    catalog.vocabulary = async () => [];
    assert.deepEqual((await request('prefix')).json().suggestions, []);
  } finally {
    await app.close();
  }
});
test('policy changes during read discard old and current snapshot results', async () => {
  const { app, catalog } = fixture();
  let epoch = 0;
  catalog.policyEpoch = async () => String(epoch++);
  try {
    assert.equal(
      (await app.inject(`/api/mememelder/vocabulary?steamid=${steamid}&snapshot=1`)).statusCode,
      409,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mememelder/complete',
          payload: { steamid, text: 'go ' },
        })
      ).statusCode,
      409,
    );
  } finally {
    await app.close();
  }
});
test('word requests share concurrency bounds, with slots released on failure', async () => {
  const { app, catalog } = fixture();
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  catalog.vocabulary = async () => {
    await pending;
    throw new Error('synthetic failure');
  };
  try {
    const first = app.inject(`/api/mememelder/vocabulary?steamid=${steamid}`);
    const second = app.inject(`/api/mememelder/vocabulary?steamid=${steamid}`);
    const started = [
      first.then((response) => response.statusCode),
      second.then((response) => response.statusCode),
    ];
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mememelder/complete',
          payload: { steamid, text: 'go' },
        })
      ).statusCode,
      429,
    );
    release();
    assert.deepEqual(await Promise.all(started), [500, 500]);
    catalog.vocabulary = async () => [];
    assert.equal(
      (await app.inject(`/api/mememelder/vocabulary?steamid=${steamid}`)).statusCode,
      200,
    );
  } finally {
    release();
    await app.close();
  }
});

test('SQL materializes only allowed speaker clips, correlates source reads and binds context/prefix', async () => {
  const queries: { sql: string; values: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, values: unknown[]) => {
      queries.push({ sql, values });
      return { rows: [] };
    },
  };
  const catalog = new PgMememelderVocabularyCatalog(pool as never);
  await catalog.continuations('7', steamid, ["don't", 'go'], 'l', 9);
  const { sql, values } = queries[0];
  assert.match(sql, /speaker_clips AS MATERIALIZED/);
  assert.match(sql, /CROSS JOIN LATERAL/);
  assert.match(sql, /OFFSET 0/);
  assert.match(sql, /array_agg\(token\) AS tokens/);
  assert.match(sql, /lag\(word_index,2\)/);
  assert.match(sql, /p.i0=p.word_index-2/);
  assert.match(sql, /p.i1=p.word_index-1/);
  assert.match(sql, /cardinality\(array_positions\(p.t0,\$6\)\)::numeric/);
  assert.doesNotMatch(sql, /JOIN usable_words/);
  assert.match(sql, /FROM speaker_words w WHERE w.alignment_status = 'aligned'/);
  assert.doesNotMatch(sql, /catalog\.|INSERT|UPDATE|DELETE/);
  assert.deepEqual(values, ['7', steamid, 'l', 9, 0, "don't", 'go']);
});


test('administrative benchmark mode admits concurrent vocabulary requests from one client', { timeout: 5000 }, async () => {
  const prior = process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  process.env.TF2_BENCHMARK_DISABLE_LIMITERS = '1';
  const { app, catalog } = fixture();
  if (prior === undefined) delete process.env.TF2_BENCHMARK_DISABLE_LIMITERS;
  else process.env.TF2_BENCHMARK_DISABLE_LIMITERS = prior;
  let release: () => void = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  let begun: () => void = () => {};
  const allStarted = new Promise<void>(resolve => { begun = resolve; });
  let count = 0;
  catalog.vocabulary = async () => { if (++count === 10) begun(); await pending; return []; };
  try {
    const calls = Array.from({ length: 10 }, () => app.inject(`/api/mememelder/vocabulary?steamid=${steamid}`).then(r => r.statusCode));
    await allStarted;
    release();
    assert.deepEqual(await Promise.all(calls), Array(10).fill(200));
  } finally { release(); await app.close(); }
});

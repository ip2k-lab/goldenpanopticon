import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import {
  countVocabulary,
  countTranscriptTokens,
  rankPhrases,
  scopeFilter,
  PgDiscovery,
  registerDiscoveryRoutes,
  type DiscoveryCatalog,
} from '../src/discovery.js';
import { tokenizeRemix } from '../src/remix-tokenize.js';
test('word counts count each aligned token occurrence, normalize like Remix, stable ties', () => {
  const rows = [
    { text: 'Medic', occurrences: 3 },
    { text: 'ＭＥＤＩＣ!', occurrences: 2 },
    { text: 'we’re', occurrences: 2 },
    { text: "We're", occurrences: 1 },
    { text: 'left', occurrences: 3 },
    { text: 'bad phrase', occurrences: 10 },
    { text: '<script>', occurrences: 1 },
  ];
  const first = countVocabulary(rows);
  assert.deepEqual(first, countVocabulary([...rows].reverse()));
  assert.deepEqual(first, [
    { token: 'medic', count: 5 },
    { token: 'left', count: 3 },
    { token: "we're", count: 3 },
    { token: 'script', count: 1 },
  ]);
  assert.equal(
    first.reduce((n, w) => n + w.count, 0),
    12,
  );
  assert.equal(tokenizeRemix('ＭＥＤＩＣ!')[0].normalized, first[0].token);
});
test('scope bounds are UTC half-open and leap dates validate', () => {
  assert.deepEqual(scopeFilter('day', '2024-02-29').values, [
    '2024-02-29T00:00:00Z',
    '2024-03-01T00:00:00.000Z',
  ]);
  assert.throws(() => scopeFilter('day', '2025-02-29'));
  assert.throws(() => scopeFilter('speaker', "76561198'"));
  assert.equal(scopeFilter('demo', "';DROP TABLE words").values[0], "';DROP TABLE words");
});
test('ranking is deterministic, uses recorded text, rejects unavailable words and keeps repeated-token counts', () => {
  const rows = [
    { clip_id: 'b', transcript: 'medic left' },
    { clip_id: 'a', transcript: 'left medic' },
    { clip_id: 'c', transcript: 'medic medic left' },
    { clip_id: 'd', transcript: 'medic unavailable' },
    { clip_id: 'e', transcript: 'medic left' },
  ];
  const vocabulary = new Set(['medic', 'left']);
  const suggestions = rankPhrases('medic medic left', rows, vocabulary);
  assert.equal(suggestions[0].clip_id, 'c');
  assert.equal(suggestions[0].sharedTokens, 3);
  assert.equal(suggestions[0].kind, 'recorded_quote');
  assert(!suggestions.some((s) => s.clip_id === 'd'));
  assert.equal(suggestions.filter((s) => s.transcript === 'medic left').length, 1);
});
test('SQL is read-only, binds filters and counts word rows instead of clips', async () => {
  const calls: { text: string; values: unknown[] }[] = [];
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values });
      return { rows: [] };
    },
  } as unknown as Pool;
  const catalog = new PgDiscovery(pool);
  for (const [scope, value] of [
    ['speaker', '76561198000000000'],
    ['demo', "demo';DELETE"],
    ['day', '2026-11-15'],
  ] as const)
    await catalog.words('1', scope, value);
  await catalog.phrases('1', '76561198000000000', '"medic" OR "left"');
  for (const call of calls) {
    assert(call.text.trim().startsWith('SELECT'));
    assert(!call.text.includes("demo';DELETE"));
  }
  assert(calls[0].text.includes('count(*)'));
  assert(calls[0].text.includes('GROUP BY w.text'));
  assert(calls[0].text.includes('REMIX_ELIGIBLE_SQL') === false);
  assert(calls[0].text.includes('start_sample'));
});
test('all three cloud scopes, token counts, suggestion route and expired snapshot', async () => {
  let expired = false;
  const scopes: string[] = [];
  const catalog: DiscoveryCatalog = {
    policy: async () => '0',
    transcripts: async function* (_s, scope) {
      scopes.push(scope);
      yield 'medic medic medic medic left left';
    },
    snapshot: async () =>
      expired
        ? undefined
        : { snapshot_id: '1', expires_at: new Date(Date.now() + 100000).toISOString() },
    words: async () => {
      return [
        { text: 'medic', occurrences: 4 },
        { text: 'left', occurrences: 2 },
      ];
    },
    phrases: async () => [
      { clip_id: 'a', transcript: 'medic left' },
      { clip_id: 'b', transcript: 'medic unknown' },
    ],
  };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  registerDiscoveryRoutes(app, catalog);
  try {
    for (const [scope, value] of [
      ['speaker', '76561198000000000'],
      ['demo', 'demo'],
      ['day', '2026-11-15'],
    ] as const) {
      const response = await app.inject(
        '/api/cloud?' + new URLSearchParams({ snapshot: '1', scope, value }),
      );
      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.equal(body.totalTokens, 6);
      assert.equal(body.distinctTokens, 2);
      assert.equal(body.words[0].count, 4);
    }
    assert.deepEqual(scopes, ['speaker', 'demo', 'day']);
    const response = await app.inject({
      method: 'POST',
      url: '/api/phrases/suggest',
      payload: { snapshot: '1', steamid: '76561198000000000', text: 'medic right' },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().missing, ['right']);
    assert.equal(response.json().suggestions[0].transcript, 'medic left');
    assert.equal(response.json().suggestions.length, 1);
    assert.equal(
      (await app.inject('/api/cloud?snapshot=1&scope=day&value=2025-02-29')).statusCode,
      400,
    );
    assert.equal(
      (await app.inject('/api/cloud?snapshot=1&scope=demo&value=demo&extra=1')).statusCode,
      400,
    );
    expired = true;
    assert.equal((await app.inject('/api/cloud?snapshot=1&scope=demo&value=demo')).statusCode, 410);
  } finally {
    await app.close();
  }
});
test('clouds count every transcript token even with zero aligned words', async () => {
  const rows = async function* () {
    yield 'Medic MEDIC, unavailable!';
    yield 'left left left';
    yield '<script> & medic';
  };
  assert.deepEqual(
    await countTranscriptTokens(rows()),
    [
      { token: 'medic', count: 3 },
      { token: 'left', count: 3 },
      { token: 'script', count: 1 },
      { token: 'unavailable', count: 1 },
    ].sort((a, b) => b.count - a.count || (a.token < b.token ? -1 : 1)),
  );
  const catalog: DiscoveryCatalog = {
    policy: async () => '0',
    snapshot: async () => ({
      snapshot_id: '1',
      expires_at: new Date(Date.now() + 100000).toISOString(),
    }),
    transcripts: rows,
    words: async () => [],
    phrases: async () => [{ clip_id: 'x', transcript: 'medic unavailable' }],
  };
  const app = Fastify();
  registerDiscoveryRoutes(app, catalog);
  try {
    for (const [scope, value] of [
      ['speaker', '76561198000000000'],
      ['demo', 'demo'],
      ['day', '2026-11-15'],
    ] as const) {
      const r = (
        await app.inject('/api/cloud?' + new URLSearchParams({ snapshot: '1', scope, value }))
      ).json();
      assert.equal(r.totalTokens, 8);
      assert.equal(r.eligibleOnly, false);
    }
    const r = (
      await app.inject({
        method: 'POST',
        url: '/api/phrases/suggest',
        payload: { snapshot: '1', steamid: '76561198000000000', text: 'medic' },
      })
    ).json();
    assert.deepEqual(r.suggestions, []);
    assert.deepEqual(r.missing, ['medic']);
  } finally {
    await app.close();
  }
});
test('policy changes during discovery reject in-flight counts', async () => {
  let epoch = '0';
  const catalog: DiscoveryCatalog = {
    policy: async () => epoch,
    snapshot: async () => ({
      snapshot_id: '1',
      expires_at: new Date(Date.now() + 100000).toISOString(),
    }),
    transcripts: async function* () {
      yield 'medic';
      epoch = '2';
    },
    words: async () => [],
    phrases: async () => [],
  };
  const app = Fastify();
  registerDiscoveryRoutes(app, catalog);
  try {
    assert.equal((await app.inject('/api/cloud?snapshot=1&scope=demo&value=demo')).statusCode, 409);
  } finally {
    await app.close();
  }
});

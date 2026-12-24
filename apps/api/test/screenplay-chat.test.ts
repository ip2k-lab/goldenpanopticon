import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { HttpError, tokens } from '../src/catalog.js';
import { registerScreenplayRoutes, publicChat } from '../src/screenplay.js';
import { PgScreenplayCatalog, type Entry, type PlayerChat, type ScreenplayCatalog } from '../src/screenplay-catalog.js';
import type { TranscriptCatalog, TranscriptLine } from '../src/transcript-catalog.js';

const secret = 'synthetic-chat-filter-secret-at-least-32-characters';
const steam = '76561198000000000';
const chat: PlayerChat = {
  chat_id: 'typed', demo_id: 'synthetic-demo', source_ordinal: 4,
  demo_time_ms: 400, demo_tick: 24, round_number: 1, round_time_ms: 300,
  recorded_at: '2026-01-01T00:00:00Z', map: 'cp_synthetic',
  steam_id: steam, handle: 'Synthetic sender', channel: 'team', is_dead: false,
  text: '<script>synthetic text</script>',
};
const line: TranscriptLine = {
  clip_id: 'spoken', demo_id: chat.demo_id, source_ordinal: 3, demo_time_ms: 300,
  steam_id: steam, speaker_name: 'Synthetic sender', transcript: 'Synthetic speech',
  recorded_at: chat.recorded_at, map: 'cp_synthetic', round_number: 1, round_time_ms: 200,
  audio_path: 'synthetic/private.wav', audio_bytes: 44, audio_sha256: 'a'.repeat(64),
  duration_ms: 1000, identity_state: 'corroborated', quality: 'synthetic',
  pcm_sample_rate: 8000, demo_start_sample: 0, words: [], session_order: '2026-01-01',
};
function key(time: number, type: string, id: string) {
  return { session: '2026-01-01', demo: chat.demo_id, time, ordinal: time / 100, type, id };
}
function fixture() {
  let epoch = '1', available = true;
  const calls: { showEvents: boolean; reverse: boolean; limit: number }[] = [];
  const event = (time: number): Entry => ({ type: 'event', key: key(time, 'event', `event-${time}`), event: { event_id: `event-${time}` } as any });
  const entries: Entry[] = [event(100), event(200),
    { type: 'voice', role: 'own', line, key: key(300, 'voice', line.clip_id) },
    { type: 'chat', chat, key: key(400, 'chat', chat.chat_id) }, event(500),
    { type: 'chat', chat: { ...chat, chat_id: 'typed-later', source_ordinal: 6 }, key: key(600, 'chat', 'typed-later') }];
  const catalog: ScreenplayCatalog = {
    eventsAvailable: async () => true,
    chatsAvailable: async () => available,
    entries: async (_s, _scope, after, reverse, limit, _recent, showEvents = true) => {
      calls.push({ showEvents, reverse, limit });
      const filtered = entries.filter(e => (showEvents || e.type !== 'event') &&
        (!after || (reverse ? e.key.time < after.time : e.key.time > after.time)));
      return (reverse ? filtered.reverse() : filtered).slice(0, limit);
    },
    texts: async () => [],
  };
  const transcript: TranscriptCatalog = {
    policy: async () => epoch,
    snapshot: async () => ({ snapshot_id: '12', expires_at: new Date(Date.now() + 3600000).toISOString() }),
    lines: async () => [line],
  };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  app.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.statusCode : 400).send({ error: String(error) }));
  registerScreenplayRoutes(app, catalog, transcript, secret);
  return { app, calls, catalog, withdraw: () => { epoch = '2'; }, revoke: () => { available = false; } };
}
const params = (page: any, cursor: string, extra = '') =>
  `token=${encodeURIComponent(page.token)}&cursor=${encodeURIComponent(cursor)}${extra}`;

test('event filter defaults true, accepts only 0/1, and binds before all paging reads', async () => {
  const { app, calls } = fixture();
  try {
    const initial = await app.inject(`/api/screenplay?demoId=${chat.demo_id}&limit=1`);
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().showEvents, true);
    assert.equal(initial.json().entries[0].type, 'event');
    for (const bad of ['true', 'false', '2', '-1', '', '00', '1.0'])
      assert.equal((await app.inject(`/api/screenplay?demoId=${chat.demo_id}&showEvents=${bad}`)).statusCode, 400, bad);
    calls.length = 0;
    const off = await app.inject(`/api/screenplay?demoId=${chat.demo_id}&showEvents=0&limit=1`);
    assert.equal(off.statusCode, 200, off.body);
    const first = off.json();
    assert.equal(first.showEvents, false);
    assert.equal(first.entry_offset, 0);
    assert.deepEqual(first.entries.map((e: any) => e.type), ['voice']);
    assert.equal(first.previous, null);
    assert.ok(first.next);
    assert.equal(tokens(secret).read<any>(first.token).showEvents, false);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(c => !c.showEvents));
    const second = await app.inject(`/api/screenplay?limit=1&${params(first, first.next)}`);
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(second.json().entries, [{ type: 'chat', chat }]);
    assert.equal(second.json().lines.length, 0);
    assert.equal(second.json().events.length, 0);
    assert.equal(second.json().showEvents, false);
    assert.equal(second.json().entry_offset, 1);
    const back = await app.inject(`/api/screenplay?limit=1&${params(second.json(), second.json().previous)}`);
    assert.deepEqual(back.json().entries, first.entries);
    assert.equal(back.json().entry_offset, 0);
    const repeated = await app.inject(`/api/screenplay?limit=1&${params(first, first.next)}`);
    assert.deepEqual(repeated.json().entries, second.json().entries);
    const last = await app.inject(`/api/screenplay?limit=1&${params(second.json(), second.json().next)}`);
    assert.equal(last.json().entries[0].chat.chat_id, 'typed-later');
    assert.equal(last.json().next, null);
  } finally { await app.close(); }
});

test('changing event filter or scope rejects stale bindings; fresh off/on restores events', async () => {
  const { app } = fixture();
  try {
    for (const scope of [`demoId=${chat.demo_id}`, 'day=2026-01-01', `steamId=${steam}`]) {
      const off = (await app.inject(`/api/screenplay?${scope}&showEvents=0&limit=1`)).json();
      for (const extra of ['&showEvents=1', '&demoId=changed', '&day=2026-01-02', '&steamId=76561198000000001']) {
        const stale = await app.inject(`/api/screenplay?${params(off, off.next, extra)}`);
        assert.equal(stale.statusCode, 400, stale.body);
      }
      const on = (await app.inject(`/api/screenplay?${scope}&showEvents=1&limit=1`)).json();
      assert.equal(on.showEvents, true);
      assert.equal(on.entries[0].type, 'event');
      assert.equal((await app.inject(`/api/screenplay?token=${encodeURIComponent(on.token)}&cursor=${encodeURIComponent(off.next)}`)).statusCode, 400);
    }
    const legacyBound = { kind: 'transcript', snapshot: '12', expires: new Date(Date.now() + 60000).toISOString(), epoch: '1', scope: { demoId: chat.demo_id }, filters: { demoId: chat.demo_id } };
    const legacy = tokens(secret).sign(legacyBound);
    assert.equal((await app.inject(`/api/screenplay?token=${encodeURIComponent(legacy)}`)).statusCode, 400);
    assert.equal((await app.inject(`/api/screenplay?token=${encodeURIComponent(legacy)}&showEvents=0`)).statusCode, 400);
  } finally { await app.close(); }
});

test('chat uses only its exact public DTO and cannot become recorded speech', async () => {
  assert.deepEqual(publicChat({ ...chat, audio_url: '/private', words: [], clip_id: 'wrong', snapshot_id: '12' } as any), chat);
  const { app, catalog, revoke, withdraw } = fixture();
  try {
    const page = (await app.inject(`/api/screenplay?demoId=${chat.demo_id}&showEvents=0`)).json();
    assert.deepEqual(page.entries.find((e: any) => e.type === 'chat'), { type: 'chat', chat });
    assert.equal(page.lines.length, 1);
    const read = catalog.entries;
    catalog.entries = async (...args) => { const entries = await read(...args); revoke(); return entries; };
    const revoked = (await app.inject(`/api/screenplay?demoId=${chat.demo_id}`)).json();
    assert.equal(revoked.chats_available, false);
    assert.ok(revoked.entries.every((e: any) => e.type !== 'chat'));
    catalog.entries = async (...args) => { const entries = await read(...args); withdraw(); return entries; };
    const withdrawn = await app.inject(`/api/screenplay?demoId=${chat.demo_id}`);
    assert.equal(withdrawn.statusCode, 409);
    assert.ok(!withdrawn.body.includes(chat.text));
  } finally { await app.close(); }
});

test('chat serialization preserves an unknown audience without inferring a channel', () => {
  const unknownAudience: PlayerChat = { ...chat, channel: 'unknown' };
  assert.deepEqual(JSON.parse(JSON.stringify(publicChat(unknownAudience))), unknownAudience);
});

test('PostgreSQL query excludes events before LIMIT while retaining chat; words/recent never read chat', async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const capture = { query: async (sql: string, values: unknown[]) => {
    calls.push({ sql, values });
    return { rows: sql.includes('has_table_privilege') ? [{ present: true }] : [] };
  } };
  const catalog = new PgScreenplayCatalog(capture as any,capture.query);
  await catalog.entries('12', { steamId: steam, sides: true }, undefined, false, 1, false, false);
  const page = calls.find(c => /^WITH (?:sessions|selected_voice)/.test(c.sql))!;
  assert.ok(!page.sql.includes('serve.gameplay_events'));
  assert.ok(page.sql.includes('serve.player_chat h'));
  assert.ok(page.sql.includes('h.steam_id=$'));
  assert.ok(!page.sql.includes(steam));
  assert.ok(page.values.includes(steam));
  assert.equal(page.values.at(-1), 1);
  calls.length = 0;
  await catalog.entries('12', { steamId: steam }, undefined, false, 1, true, false);
  await catalog.texts('12', { steamId: steam }, undefined, 1);
  assert.ok(calls.every(c => !c.sql.includes('player_chat')));
});

test('optional chat absence, denied grants and mid-query removal keep legacy pages usable', async () => {
  for (const code of ['42P01', '42501', 'XX000']) {
    const sqls: string[] = [];
    const catalog = new PgScreenplayCatalog({ query: async (sql: string) => {
      sqls.push(sql);
      if (sql.includes('has_table_privilege')) return { rows: [{ present: sql.includes('player_chat') }] };
      if (sql.includes('FROM serve.player_chat')) throw Object.assign(new Error('synthetic optional failure'), { code });
      return { rows: [] };
    } } as any);
    const run = () => catalog.entries('12', { demoId: 'synthetic-demo' }, undefined, false, 1, false, false);
    if (code === 'XX000') await assert.rejects(run, { code });
    else {
      assert.deepEqual(await run(), []);
      assert.equal(sqls.filter(sql => /^WITH (?:sessions|selected_voice)/.test(sql)).length, 2);
      assert.ok(!sqls.at(-1)!.includes('player_chat'));
    }
    assert.ok(sqls.every(sql => !/FROM (?:catalog|private|chat_fixture)\./.test(sql)));
  }
  for (const present of [false, null]) {
    const sqls: string[] = [];
    const catalog = new PgScreenplayCatalog({ query: async (sql: string) => {
      sqls.push(sql);
      return { rows: sql.includes('has_table_privilege') ? [{ present }] : [] };
    } } as any);
    assert.deepEqual(await catalog.entries('12', { demoId: 'synthetic-demo' }, undefined, false, 1), []);
    assert.ok(sqls.filter(sql => !sql.includes('has_table_privilege')).every(sql => !sql.includes('player_chat')));
  }
});

test('signed positions survive forward, reverse, deep-link and changed page size', async () => {
  const {app, catalog} = fixture();
  const rows: Entry[] = Array.from({length: 273}, (_, i) => ({
    type: 'voice', role: 'own', line: {...line, clip_id: `clip-${i}`},
    key: key(i, 'voice', `clip-${i}`),
  }));
  catalog.entries = async (_s, _scope, after, reverse, limit) => {
    const found = rows.filter(e => !after || (reverse ? e.key.time < after.time : e.key.time > after.time));
    return (reverse ? found.reverse() : found).slice(0, limit);
  };
  catalog.totalEntries = async () => 273;
  catalog.locateClip = async (_s, _scope, clipId, limit) => {
    const i = Number(clipId.slice(5));
    const page = Math.floor(i / limit);
    return {page_index: page, key: page ? rows[page * limit - 1].key : undefined};
  };
  try {
    const first = (await app.inject('/api/screenplay?demoId=synthetic-demo&limit=100')).json();
    assert.equal(first.entry_offset, 0);
    const second = (await app.inject(`/api/screenplay?limit=100&${params(first, first.next)}`)).json();
    assert.equal(second.entry_offset, 100);
    const last = (await app.inject(`/api/screenplay?limit=100&${params(second, second.next)}`)).json();
    assert.equal(last.entry_offset, 200);
    assert.equal(last.entries.length, 73);
    assert.equal(last.total_entries, 273);
    const back = (await app.inject(`/api/screenplay?limit=100&${params(last, last.previous)}`)).json();
    assert.equal(back.entry_offset, 100);
    const small = (await app.inject(`/api/screenplay?limit=20&${params(last, last.previous)}`)).json();
    assert.equal(small.entry_offset, 180);
    const seek = (await app.inject('/api/screenplay?demoId=synthetic-demo&limit=100&clipId=clip-240')).json();
    assert.equal(seek.entry_offset, 200);
    assert.equal(seek.entries.length, 73);
  } finally { await app.close(); }
});

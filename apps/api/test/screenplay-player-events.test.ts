import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { HttpError, tokens } from '../src/catalog.js';
import { PgScreenplayCatalog, type Entry } from '../src/screenplay-catalog.js';
import { playerAction, playerActionRoles } from '../src/screenplay-player-events.js';
import { publicEvent, registerScreenplayRoutes } from '../src/screenplay.js';
const steam = '76561198000000000', other = '76561198000000001';
const raw = {
  event_id: 'a'.repeat(64), demo_id: 'synthetic', source_ordinal: '4', native_name: 'player_healed',
  demo_tick: '40', demo_time_ms: '600', time_basis: 'server_info_interval_per_tick',
  recorded_at: new Date('2026-01-02T03:04:05+02:00'), recorded_at_basis: 'source.session_at_listing',
  participants: [{ role: 'patient', steam_id: steam, handle: '<img src=x onerror=alert(1)>' },
    { role: 'healer', steam_id: other, handle: null }],
};
const event = playerAction(raw)!;
const key = { session: '2026-01-02 01:04:05.000000', demo: 'synthetic', time: 600, ordinal: 4, type: 'player_event', id: raw.event_id };
const secret = 'synthetic-player-event-secret-at-least-32-characters';
// These SQL-capture fakes run the key query in their existing test session.
function mockCatalog(pool: ConstructorParameters<typeof PgScreenplayCatalog>[0]) {
  return new PgScreenplayCatalog(pool, pool.query.bind(pool));
}

test('012 adapter constructs only safe fields, validates bigints/clocks and preserves ordered repeated roles', () => {
  const extras = { payload: { ip: 'private' }, actor_steam_id: 'unverified', player_class: 'medic', evidence: 'private', map_context: { private: true } };
  const result = playerAction({ ...raw, ...extras, participants: raw.participants.map(p => ({ ...p, evidence: 'private', identity_status: 'corroborated' })) })!;
  assert.deepEqual(result, event);
  assert.equal(result.recorded_at, '2026-01-02T01:04:05.000Z');
  assert.equal(result.demo_tick, 40);
  assert.deepEqual(publicEvent({ ...event, ...extras } as any, true), event);
  assert.equal(playerAction({ ...raw, recorded_at: null, recorded_at_basis: null })?.recorded_at, null);
  assert.equal(playerAction({ ...raw, demo_time_ms: '9007199254740991' })?.demo_time_ms, Number.MAX_SAFE_INTEGER);
  for (const delta of [
    { demo_time_ms: '9007199254740992' }, { demo_time_ms: '-1' }, { demo_tick: '4294967296' },
    { demo_time_ms: null }, { source_ordinal: 0 }, { source_ordinal: 5000001 },
    { event_id: { toString: () => raw.event_id, payload: 'private' } }, { native_name: 'player_spawn' }, { native_name: 'unknown_private' }, { native_name: '__proto__' },
    { recorded_at: 'bad' }, { recorded_at_basis: 'inferred' }, { time_basis: 'unknown' },
    { participants: [] }, { participants: [...raw.participants].reverse() },
    { participants: raw.participants.map(p => ({ ...p, steam_id: '00000000000000000' })) },
    { participants: raw.participants.map(p => ({ ...p, steam_id: '76561202255233024' })) },
  ]) assert.equal(playerAction({ ...raw, ...delta }), undefined, JSON.stringify(delta));
  const repeated = playerAction({ ...raw, participants: raw.participants.map(p => ({ ...p, steam_id: steam })) })!;
  assert.deepEqual(repeated.participants.map(p => p.role), ['patient', 'healer']);
  assert.equal(repeated.participants.length, 2);
  // The explicitly classified schema1 family list is disjoint from the generic lane.
  for (const kind of ['player_death','player_feign_death','player_team','player_spawn','player_changeclass','player_chargedeployed',
    'teamplay_point_captured','teamplay_round_start','teamplay_round_win','rocket_jump','rocket_jump_landed',
    'sticky_jump','sticky_jump_landed','object_destroyed','teamplay_capture_blocked'])
    assert.equal(Object.hasOwn(playerActionRoles, kind), false);
});

test('native serving keys are scoped by any role, hidden before LIMIT and hydrated by compound keys only', async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const catalog = mockCatalog({ query: async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.includes('has_table_privilege')) return { rows: [{ present: sql.includes('player_events') }] };
    if (sql.includes('entries AS')) return { rows: sql.includes('serve.player_events') ? [key] : [] };
    return { rows: [raw] };
  } } as any);
  const result = await catalog.entries('12', { steamId: other, sides: true }, undefined, false, 1);
  assert.equal(result[0].type, 'event');
  assert.deepEqual(result[0].type === 'event' && result[0].event, event);
  const page = calls.find(c => c.sql.includes('entries AS'))!;
  assert.ok(page.sql.includes("n.participants @> jsonb_build_array(jsonb_build_object('steam_id',"));
  assert.ok(!page.sql.includes('n.actor_steam_id'));
  assert.ok(page.sql.includes('UNION SELECT demo_id FROM selected_player_events'));
  assert.ok(page.sql.includes('recorded_at FROM serve.player_events WHERE snapshot_id=$1 AND demo_id=d.demo_id'));
  assert.ok(page.values.includes(other));
  assert.ok(page.values.some(v => Array.isArray(v) && v.includes('player_healed') && !v.includes('player_spawn')));
  const hydrate = calls.find(c => c.sql.includes('WITH ORDINALITY'))!;
  assert.deepEqual(hydrate.values, ['12', ['synthetic'], [raw.event_id]]);
  assert.ok(hydrate.sql.includes("c.identity_state='corroborated'"));
  assert.ok(hydrate.sql.includes('c.snapshot_id=$1 AND c.demo_id=ANY($2::text[])'));
  assert.ok(hydrate.sql.includes('k.demo_id=c.demo_id AND k.steam_id=c.steam_id'));
  assert.ok(hydrate.sql.includes('c.demo_id=n.demo_id AND c.steam_id=p'));
  assert.ok(hydrate.sql.includes('c.demo_time_ms<=n.demo_time_ms'));
  assert.ok(!hydrate.sql.includes('catalog.'));
  calls.length = 0;
  await catalog.entries('12', { demoId: 'synthetic' }, undefined, false, 1, false, false);
  assert.ok(!calls.some(c => c.sql.includes('serve.player_events')));
  calls.length = 0;
  await catalog.exists('12', { demoId: 'synthetic' }, key, true);
  assert.ok(!calls.some(c => c.sql.includes('WITH ORDINALITY')));
});

test('native capability absence/revocation/view race keeps chat and propagates other SQL failures', async () => {
  for (const code of ['42P01', '42501', 'XX000']) {
    const calls: string[] = [];
    const catalog = mockCatalog({ query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('has_table_privilege')) return { rows: [{ present: !sql.includes('gameplay_events') }] };
      if (sql.includes('serve.player_events')) throw Object.assign(new Error('synthetic serve.player_events failure'), { code });
      return { rows: [] };
    } } as any);
    if (code === 'XX000') await assert.rejects(() => catalog.entries('12', { demoId: 'synthetic' }, undefined, false, 1), { code });
    else {
      assert.deepEqual(await catalog.entries('12', { demoId: 'synthetic' }, undefined, false, 1), []);
      const pages = calls.filter(sql => sql.includes('entries AS'));
      assert.equal(pages.length, 2);
      assert.ok(pages[1].includes('serve.player_chat'));
      assert.ok(!pages[1].includes('serve.player_events'));
    }
  }
  let available = false;
  const calls: string[] = [];
  const catalog = mockCatalog({ query: async (sql: string) => {
    calls.push(sql);
    return { rows: sql.includes('has_table_privilege') ? [{ present: sql.includes('player_events') && available }] : [] };
  } } as any);
  for (const granted of [false, true, false]) {
    available = granted; calls.length = 0;
    await catalog.entries('12', { demoId: 'synthetic' }, undefined, false, 1);
    assert.equal(calls.some(sql => sql.includes('entries AS') && sql.includes('serve.player_events')), granted);
  }
});

test('route exposes generic availability, historical native cursors, fresh grants and final policy checks', async () => {
  let available = true, epoch = '1', changeEpoch = false, revokeOnProbe = false;
  const reads: boolean[] = [];
  const native: Entry = { type: 'event', key, event };
  const later: Entry = { type: 'event', key: { ...key, time: 700, id: 'b'.repeat(64) }, event: { ...event, event_id: 'b'.repeat(64) } };
  const catalog = {
    entries: async (_s: string, _scope: unknown, after: any, reverse: boolean, limit: number, _recent?: boolean, show = true) => {
      reads.push(show);
      if (changeEpoch) epoch = '2';
      return (show ? [native, later] : []).filter(e => !after || (reverse ? e.key.time < after.time : e.key.time > after.time)).slice(0, limit);
    },
    exists: async (_s: string, _scope: unknown, after: any, reverse: boolean, show = true) => {
      reads.push(show);
      if (revokeOnProbe) available = false;
      return show && [native, later].some(e => reverse ? e.key.time < after.time : e.key.time > after.time);
    },
    eventsAvailable: async () => false, playerEventsAvailable: async () => available, texts: async () => [],
  };
  const transcript = { policy: async () => epoch, snapshot: async () => ({ snapshot_id: '12', expires_at: new Date(Date.now() + 60000).toISOString() }), lines: async () => [] };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  app.setErrorHandler((error, _req, reply) => reply.code(error instanceof HttpError ? error.statusCode : 500).send({ error: String(error) }));
  registerScreenplayRoutes(app, catalog, transcript, secret);
  try {
    const first = (await app.inject('/api/screenplay?demoId=synthetic&limit=1')).json();
    assert.equal(first.events_available, true); assert.equal(first.showEvents, true);
    assert.equal(first.previous, null); assert.ok(first.next);
    assert.deepEqual(first.entries, [{ type: 'event', event }]);
    assert.equal(tokens(secret).read<any>(first.next).key.type, 'player_event');
    const resume = `token=${encodeURIComponent(first.token)}&cursor=${encodeURIComponent(first.next)}&limit=1`;
    const second = (await app.inject(`/api/screenplay?${resume}`)).json();
    assert.equal(second.events[0].event_id, later.key.id); assert.equal(second.next, null); assert.ok(second.previous);
    assert.deepEqual((await app.inject(`/api/screenplay?${resume}`)).json().entries, second.entries);
    reads.length = 0;
    const off = (await app.inject('/api/screenplay?demoId=synthetic&showEvents=0&limit=1')).json();
    assert.deepEqual(off.entries, []); assert.ok(reads.every(show => !show));
    revokeOnProbe = true;
    const revoked = (await app.inject('/api/screenplay?demoId=synthetic&limit=1')).json();
    assert.equal(revoked.events_available, false); assert.deepEqual(revoked.entries, []);
    available = true; revokeOnProbe = false; changeEpoch = true;
    const changed = await app.inject('/api/screenplay?demoId=synthetic&limit=1');
    assert.equal(changed.statusCode, 409); assert.ok(!changed.body.includes(raw.event_id));
  } finally { await app.close(); }
});

test('013 touch DTOs preserve stable native IDs/clocks and expose only the single canonical subject', () => {
  for (const kind of ['controlpoint_starttouch', 'controlpoint_endtouch'] as const) {
    const input = { ...raw, native_name: kind, participants: [{ role: 'subject', steam_id: steam, handle: 'Synthetic subject' }] };
    const action = playerAction(input)!;
    assert.deepEqual(playerActionRoles[kind], ['subject']);
    assert.deepEqual(action, { event_id: raw.event_id, demo_id: raw.demo_id, source_ordinal: 4, kind,
      demo_tick: 40, demo_time_ms: 600, time_basis: raw.time_basis,
      recorded_at: '2026-01-02T01:04:05.000Z', recorded_at_basis: raw.recorded_at_basis,
      participants: [{ role: 'subject', steam_id: steam, handle: 'Synthetic subject' }] });
    assert.deepEqual(publicEvent(action, false), action);
    assert.deepEqual(publicEvent(action, true), action);
    assert.deepEqual(playerAction({ ...input, ...action, native_name: kind }), action, 'reconstruction never rehashes event IDs');
    const privateExtras = { area: 'PRIVATE AREA', index: 12, player: 13, userid: 14, raw: 'PRIVATE RAW',
      metadata: { area: 1 }, payload: { player: 2 }, evidence: 'PRIVATE EVIDENCE',
      actor_handle: 'INVENTED ACTOR', player_class: 'engineer', text: 'FREE PROSE' };
    assert.deepEqual(playerAction({ ...input, ...privateExtras,
      participants: input.participants.map(p => ({ ...p, ...privateExtras })) }), action);
    const missing = playerAction({ ...input, participants: [{ role: 'subject', steam_id: steam }] })!;
    assert.equal(missing.participants[0].handle, null, 'a safe account needs no speaking clip/handle');
    const max = playerAction({ ...input, demo_tick: '4294967295', demo_time_ms: '9007199254740991',
      recorded_at: null, recorded_at_basis: null })!;
    assert.equal(max.demo_tick, 4294967295); assert.equal(max.demo_time_ms, Number.MAX_SAFE_INTEGER);
    assert.equal(max.event_id, raw.event_id); assert.equal(max.recorded_at, null);
    const zero = playerAction({...input,demo_tick:0,demo_time_ms:0,source_ordinal:5000000})!;
    assert.equal(zero.demo_tick,0); assert.equal(zero.demo_time_ms,0); assert.equal(zero.source_ordinal,5000000);
    for (const steam_id of ['76561197960265729','76561202255233023'])
      assert.equal(playerAction({...input,participants:[{role:'subject',steam_id}]})?.participants[0].steam_id,steam_id);
    for (const participants of [undefined, null, [], [null], {},
      [{ role: 'attacker', steam_id: steam }], [{ role: 'subject' }],
      [{ role: 'subject', steam_id: null, handle: 'UNVERIFIED' }],
      [{ role: 'subject', steam_id: steam }, { role: 'subject', steam_id: other }],
      [{ role: 'victim', steam_id: other }, { role: 'subject', steam_id: steam }],
      [{ role: 'subject', steam_id: steam }, { role: 'victim', steam_id: other }],
    ]) assert.equal(playerAction({ ...input, participants }), undefined);
    for (const steam_id of ['', 'STEAM_0:1:1', '0', 1, Number(steam), ` ${steam}`, `${steam} `,
      `+${steam}`, '00000000000000000', '76561197960265728', '76561202255233024', '76561198000000000.0'])
      assert.equal(playerAction({ ...input, participants: [{ role: 'subject', steam_id }] }), undefined);
    for (const delta of [{ demo_time_ms: null }, { demo_time_ms: '9007199254740992' }, { demo_tick: -1 },
      { demo_tick: '4294967296' }, { source_ordinal: 0 }, { time_basis: 'entity_index' },
      { recorded_at_basis: 'inferred' }, { recorded_at: null }, { event_id: 'rehashed:unsafe' }])
      assert.equal(playerAction({ ...input, ...delta }), undefined);
  }
  for (const native_name of ['controlpoint_touch', 'controlpoint_start_touch', 'controlpoint_endtouch_extra', 'capture', 'payload_push'])
    assert.equal(playerAction({ ...raw, native_name, participants: [{ role: 'subject', steam_id: steam }] }), undefined);
});

test('all nine reviewed kinds use the same scoped/filterable serving lane without schema1 aliases', async () => {
  const calls: {sql: string; values: unknown[]}[] = [];
  const catalog = mockCatalog({ query: async (sql: string, values: unknown[] = []) => {
    calls.push({sql,values});
    return { rows: sql.includes('has_table_privilege') ? [{present: sql.includes('player_events')}] : [] };
  } } as any);
  await catalog.entries('12', {steamId: steam}, undefined, false, 1);
  const page = calls.find(c => c.sql.includes('entries AS'))!;
  assert.deepEqual(page.values.find(v => Array.isArray(v) && v.includes('player_healed')), Object.keys(playerActionRoles));
  assert.equal(Object.keys(playerActionRoles).length, 9);
  assert.ok(page.sql.includes("n.participants @> jsonb_build_array(jsonb_build_object('steam_id',"));
  calls.length = 0;
  await catalog.entries('11', {steamId: steam}, key, false, 1, false, false);
  assert.ok(calls.every(c => !c.sql.includes('serve.player_events')), 'old snapshot off filter stays before paging');
});

test('the original seven reviewed DTO meanings and ordered role lists are unchanged by 013', () => {
  const original = {
    player_healed: ['patient','healer'], player_hurt: ['attacker','victim'],
    player_builtobject: ['subject'], player_carryobject: ['subject'], player_dropobject: ['subject'],
    player_teleported: ['traveller','builder'], player_stunned: ['stunner','victim'],
  };
  for (const [kind, roles] of Object.entries(original)) {
    const participants = roles.map((role,i)=>({role,steam_id:i ? other : steam,handle:null}));
    assert.deepEqual(playerActionRoles[kind as keyof typeof playerActionRoles],roles);
    const reconstructed = playerAction({...raw,native_name:kind,participants})!;
    assert.equal(reconstructed.kind,kind); assert.equal(reconstructed.event_id,raw.event_id);
    assert.equal(reconstructed.demo_tick,40); assert.equal(reconstructed.demo_time_ms,600);
    assert.deepEqual(reconstructed.participants,participants);
    if (roles.length > 1)
      assert.equal(playerAction({...raw,native_name:kind,participants:[...participants].reverse()}),undefined);
  }
});

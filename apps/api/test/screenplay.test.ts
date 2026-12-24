import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { HttpError, tokens } from '../src/catalog.js';
import { registerScreenplayRoutes, occurrences, publicVoice, compactVoice } from '../src/screenplay.js';
import {
  PgScreenplayCatalog,
  type ScreenplayCatalog,
  type Entry,
} from '../src/screenplay-catalog.js';
import {
  speakerPredicate,
  type TranscriptCatalog,
  type TranscriptLine,
} from '../src/transcript-catalog.js';
const secret = 'synthetic-screenplay-secret-longer-than-thirty-two';
const steam = '76561198000000000';
const line: TranscriptLine = {
  clip_id: 'synthetic',
  speaker_name: 'Synthetic',
  steam_id: steam,
  recorded_at: '2026-01-01T00:00:00Z',
  round_time_ms: null,
  transcript: 'Go, go! GO.',
  audio_path: 'private/synthetic.wav',
  duration_ms: 1000,
  audio_bytes: 16044,
  audio_sha256: 'a'.repeat(64),
  demo_id: 'demo',
  map: 'cp_synthetic',
  round_number: 1,
  demo_time_ms: 1000,
  identity_state: 'corroborated',
  quality: 'synthetic',
  source_ordinal: 0,
  demo_start_sample: 8000,
  pcm_sample_rate: 8000,
  session_order: '2026-01-01',
  words: [0, 1, 2].map((i) => ({
    clip_id: 'synthetic',
    word_index: i,
    text: ['Go,', 'go!', 'GO.'][i],
    start_sample: i * 800,
    end_sample: (i + 1) * 800,
    sample_rate: 8000,
    frame_count: 8000,
    alignment_status: 'aligned',
    demo_time_ms: 1000 + i * 100,
    recorded_at: null,
    round_time_ms: null,
  })),
};
const key = {
  session: '2026-01-01',
  demo: 'demo',
  time: 1000,
  ordinal: 0,
  type: 'voice',
  id: line.clip_id,
};
function fixture() {
  let epoch = '1',publication='parent-1';
  const transcript: TranscriptCatalog = {
    snapshot: async () => ({
      snapshot_id: '12',
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    }),
    policy: async () => epoch,
    lines: async () => [line],
  };
  const entries: Entry[] = [{ type: 'voice', role: 'own', key, line }];
  const catalog: ScreenplayCatalog = {
    documentPublication:async()=>publication,
    entries: async (_s, _scope, k) => (k ? [] : entries),
    texts: async (_s, _scope, k) =>
      k ? [] : [{ key, clip_id: line.clip_id, transcript: line.transcript }],
  };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  app.setErrorHandler((error, _req, reply) => {
    reply
      .code(error instanceof HttpError ? error.statusCode : 400)
      .send({ error: error instanceof Error ? error.message : String(error) });
  });
  registerScreenplayRoutes(app, catalog, transcript, secret);
  return {
    app,
    catalog,
    transcript,
    replacePublication:()=>{publication+='-next';},
    withdraw: () => {
      epoch = '2';
    },
  };
}
test('uncertain speaker timing stays explicit in full and compact responses', () => {
  const uncertain = { ...line, quality: 'timing_uncertain_missing_sequence', recorded_at: null,
    demo_time_ms: null, demo_start_sample: null, round_time_ms: null };
  for (const result of [publicVoice(uncertain, 'signed'), compactVoice(uncertain, 'signed')]) {
    assert.equal(result.quality, 'timing_uncertain_missing_sequence');
    assert.equal(result.demo_time_ms, null);
    assert.equal(result.recorded_at, null);
    assert.equal(result.words[0].start_seconds, 0);
    assert.equal(result.words[0].playable, true);
  }
  assert.equal(publicVoice(uncertain, 'signed').recorded_at_basis, null);
});
test('every repeated transcript occurrence has distinct identity and exact native seek', () => {
  const out = occurrences(line, 'go', 'signed');
  assert.equal(out.length, 3);
  assert.deepEqual(
    out.map((o) => o.start_seconds),
    [0, 0.1, 0.2],
  );
  assert.deepEqual(
    out.map((o) => o.word_index),
    [0, 1, 2],
  );
  assert.equal(new Set(out.map((o) => o.occurrence_id)).size, 3);
  assert.deepEqual(
    out.map((o) => [o.start, o.end]),
    [
      [0, 2],
      [4, 6],
      [8, 10],
    ],
  );
  assert.ok(out.every((o) => o.playable && o.timing_basis === 'native_samples'));
  assert.ok(!('audio_path' in out[0].line));
});
test('unaligned or mismatching tokens never borrow a fake exact boundary', () => {
  const mismatch = occurrences({ ...line, words: line.words.slice(0, 2) }, 'go', 'signed');
  assert.ok(
    mismatch.every((o) => o.word_index === null && !o.playable && o.start_seconds === null),
  );
  const unaligned = occurrences(
    { ...line, words: line.words.map((w) => ({ ...w, alignment_status: 'unaligned' })) },
    'go',
    'signed',
  );
  assert.equal(unaligned[1].start_seconds, 0.1);
  assert.equal(unaligned[1].timing_basis, 'asr_estimate');
  assert.equal(unaligned[1].playable, false);
});
test('screenplay mints compatible selection binding and labels listing time', async () => {
  const { app } = fixture();
  try {
    const r = await app.inject('/api/screenplay?demoId=demo');
    assert.equal(r.statusCode, 200, r.body);
    const b = r.json();
    assert.equal(b.lines[0].recorded_at_basis, 'demo_listing');
    assert.equal(b.lines[0].context, null);
    assert.equal(tokens(secret).read<any>(b.token).kind, 'transcript');
    assert.equal(b.entries[0].role, 'own');
    assert.ok(!JSON.stringify(b).includes('private/synthetic.wav'));
  } finally {
    await app.close();
  }
});
test('cloud counts all tokens and occurrence cursor resumes within a repeated line', async () => {
  const { app } = fixture();
  try {
    const cloud = (await app.inject(`/api/speakers/${steam}/words`)).json();
    assert.deepEqual(cloud.words, [{ token: 'go', count: 3 }]);
    assert.equal(cloud.totalTokens, 3);
    assert.equal(cloud.distinctTokens, 1);
    const first = (await app.inject(`/api/speakers/${steam}/occurrences?word=go&limit=1`)).json();
    assert.equal(first.occurrences.length, 1);
    assert.equal(first.occurrences[0].token_index, 0);
    assert.ok(first.next);
    const second = await app.inject(
      `/api/speakers/${steam}/occurrences?word=go&limit=1&token=${encodeURIComponent(first.token)}&cursor=${encodeURIComponent(first.next)}`,
    );
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().occurrences[0].token_index, 1);
    const wrong = await app.inject(
      `/api/speakers/${steam}/occurrences?word=other&token=${encodeURIComponent(first.token)}&cursor=${encodeURIComponent(first.next)}`,
    );
    assert.equal(wrong.statusCode, 400);
  } finally {
    await app.close();
  }
});
test('policy changes reject old speaker tokens before delivery', async () => {
  const { app, withdraw } = fixture();
  try {
    const first = (await app.inject(`/api/speakers/${steam}/voice`)).json();
    withdraw();
    assert.equal(
      (await app.inject(`/api/speakers/${steam}/words?token=${encodeURIComponent(first.token)}`))
        .statusCode,
      409,
    );
  } finally {
    await app.close();
  }
});
test('query parameters remain bound, recent unknown clocks sort last and cues are bounded', async () => {
  const calls: any[] = [];
  const pg = {
    query: async (sql: string, values: unknown[]) => {
      calls.push({ sql, values });
      return { rows: [] };
    },
  };
  const c = new PgScreenplayCatalog(pg as any);
  await c.entries('12', { steamId: steam }, undefined, false, 101, true);
  assert.ok(calls[0].sql.includes('coalesce(c.demo_time_ms,-1)'));
  assert.ok(!calls[0].sql.includes(steam));
  assert.ok(calls[0].values.includes(steam));
  const predicate = speakerPredicate('$2', true);
  assert.ok(predicate.includes('own.demo_time_ms-30000'));
  assert.ok(predicate.includes('own.round_number IS NOT NULL'));
  assert.ok(predicate.includes('LIMIT 1'));
  assert.ok(predicate.includes('serve.clips'));
});

test('a policy change during cloud scan discards all in-flight text and counts', async () => {
  const { app, catalog, withdraw } = fixture();
  catalog.texts = async (_snapshot, _scope, after) => {
    if (after) return [];
    withdraw();
    return [{ key, clip_id: line.clip_id, transcript: line.transcript }];
  };
  try {
    const response = await app.inject(`/api/speakers/${steam}/words`);
    assert.equal(response.statusCode, 409);
    assert.ok(!response.body.includes('totalTokens'));
    assert.ok(!response.body.includes(line.transcript));
  } finally {
    await app.close();
  }
});

test('ASR-relative timing remains available without a demo clock; absent text yields no phantom token', () => {
  const timed = {
    ...line,
    demo_time_ms: null,
    words: line.words.map((w, i) => ({
      ...w,
      start_ms: i * 150,
      demo_time_ms: null,
      alignment_status: 'unaligned',
    })),
  };
  const out = occurrences(timed, 'go', 'signed');
  assert.deepEqual(
    out.map((o) => o.start_seconds),
    [0, 0.15, 0.3],
  );
  assert.ok(out.every((o) => !o.playable && o.timing_basis === 'asr_estimate'));
  assert.deepEqual(occurrences({ ...line, transcript: null as any }, 'null', 'signed'), []);
});

test('event-filter bindings require their signed flag without changing other scopes', async () => {
  const { app } = fixture();
  try {
    const first = (await app.inject('/api/screenplay?demoId=demo&limit=1&showEvents=0')).json();
    const bound = tokens(secret).read<any>(first.token);
    assert.equal(bound.showEvents, false);
    assert.equal((await app.inject('/api/screenplay?token=' + encodeURIComponent(first.token))).statusCode, 200);
    delete bound.showEvents;
    assert.equal((await app.inject('/api/screenplay?token=' + encodeURIComponent(tokens(secret).sign(bound)))).statusCode, 400);
    const cursor = tokens(secret).sign({bound, mode:'screenplay', key, reverse:false});
    assert.equal((await app.inject('/api/screenplay?token=' + encodeURIComponent(first.token) + '&cursor=' + encodeURIComponent(cursor))).statusCode, 400);
    const voice = await app.inject(`/api/speakers/${steam}/voice`);
    assert.equal(voice.statusCode, 200);
    assert.equal((await app.inject(`/api/speakers/${steam}/voice?token=${encodeURIComponent(voice.json().token)}`)).statusCode, 200);
  } finally { await app.close(); }
});

test('demo totals are optional exact catalog membership, independent of page size and toggles', async () => {
  const { app, catalog } = fixture();
  const calls: unknown[] = [];
  catalog.totalEntries = async (snapshot, scope, showEvents) => {
    calls.push([snapshot, scope.demoId, showEvents]);
    return showEvents ? 19 : 7;
  };
  try {
    const full = await app.inject('/api/screenplay?demoId=demo&limit=1');
    assert.equal(full.statusCode, 200);
    assert.equal(full.json().entries.length, 1);
    assert.equal(full.json().total_entries, 19);
    assert.equal((await app.inject('/api/screenplay?demoId=demo&showEvents=0')).json().total_entries, 7);
    assert.deepEqual(calls, [['12', 'demo', true], ['12', 'demo', false]]);
    assert.ok(!('total_entries' in (await app.inject(`/api/screenplay?steamId=${steam}`)).json()));
    assert.ok(!('total_entries' in (await app.inject(`/api/speakers/${steam}/voice`)).json()));
    catalog.totalEntries = async () => undefined;
    assert.ok(!('total_entries' in (await app.inject('/api/screenplay?demoId=demo')).json()));
    catalog.totalEntries = async () => 0;
    assert.equal((await app.inject('/api/screenplay?demoId=demo')).json().total_entries, 0);
  } finally { await app.close(); }
});

test('demo count reads only permitted membership and omits unsupported or racing capabilities', async () => {
  const calls: {sql: string; values: unknown[]}[] = [];
  const pool = { query: async (sql: string, values: unknown[]) => {
    calls.push({sql, values});
    return {rows: [{total: '42'}]};
  }};
  const catalog = new PgScreenplayCatalog(pool as any);
  catalog.eventsAvailable = async () => true;
  catalog.playerEventsAvailable = async () => true;
  catalog.chatsAvailable = async () => true;
  assert.equal(await catalog.totalEntries('12', {steamId: steam}), undefined);
  assert.equal(calls.length, 0);
  assert.equal(await catalog.totalEntries('12', {demoId: 'bound-demo', day: '2026-01-01', steamId: steam, sides: true}), 42);
  const {sql, values} = calls[0];
  for (const view of ['clips','gameplay_events','player_events','player_chat']) assert.ok(sql.includes(`serve.${view}`));
  assert.ok(!/transcript|serve.words|gameplay_event_order/.test(sql));
  assert.ok(!sql.includes('bound-demo'));
  assert.ok(values.includes('bound-demo') && values.includes(steam));
  await catalog.totalEntries('12', {demoId: 'demo'}, false);
  assert.ok(!/gameplay_events|player_events/.test(calls[1].sql));
  assert.ok(calls[1].sql.includes('player_chat'));
  let available = true;
  catalog.chatsAvailable = async () => { const prior = available; available = false; return prior; };
  assert.equal(await catalog.totalEntries('12', {demoId: 'demo'}), undefined);
  (pool as any).query = async () => { throw Object.assign(Error('bounded count unavailable'), {code:'57014'}); };
  assert.equal(await catalog.totalEntries('12', {demoId: 'demo'}), undefined);
});

test('policy changes while counting reject the entire screenplay response', async () => {
  const {app, catalog, withdraw} = fixture();
  catalog.totalEntries = async () => { withdraw(); return 123; };
  try {
    const response = await app.inject('/api/screenplay?demoId=demo');
    assert.equal(response.statusCode, 409);
    assert.ok(!('total_entries' in response.json()));
  } finally { await app.close(); }
});

test('clip deep links seek one authorized demo page and preserve cursor and policy gates', async () => {
  const {app, catalog, withdraw} = fixture();
  const calls: unknown[] = [];
  const predecessor = {...key, id: 'prior'};
  catalog.locateClip = async (snapshot, scope, clipId, limit, showEvents) => {
    calls.push([snapshot, scope.demoId, clipId, limit, showEvents]);
    return clipId === 'missing' ? undefined : {key: predecessor, page_index: 2};
  };
  catalog.entries = async (_snapshot, _scope, after) => after?.id === 'prior' ? [{type:'voice',role:'own',key,line}] : [];
  catalog.exists = async () => true;
  try {
    const response = await app.inject('/api/screenplay?demoId=demo&clipId=synthetic&limit=100&showEvents=0');
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().located_clip_id,'synthetic');
    assert.equal(response.json().page_index,2);
    assert.equal(response.json().entries[0].line.clip_id,'synthetic');
    assert.deepEqual(calls,[['12','demo','synthetic',100,false]]);
    assert.equal((await app.inject('/api/screenplay?demoId=demo&clipId=missing')).statusCode,404);
    assert.equal((await app.inject(`/api/screenplay?steamId=${steam}&clipId=synthetic`)).statusCode,400);
    const page=response.json();
    assert.equal((await app.inject(`/api/screenplay?clipId=synthetic&token=${encodeURIComponent(page.token)}&cursor=${encodeURIComponent(page.next)}`)).statusCode,400);
    withdraw();
    assert.equal((await app.inject(`/api/screenplay?clipId=synthetic&token=${encodeURIComponent(page.token)}`)).statusCode,409);
  } finally {await app.close();}
});

test('legacy adapters explicitly decline exact clip navigation', async () => {
  const {app}=fixture();
  try {assert.equal((await app.inject('/api/screenplay?demoId=demo&clipId=synthetic')).statusCode,503);}
  finally {await app.close();}
});

test('compact demo pages retain signed scope, paging and policy while full export retains metadata', async () => {
  const {app, catalog, withdraw} = fixture();
  const calls: boolean[] = [];
  catalog.exists = async (_snapshot, _scope, _key, reverse) => !reverse;
  catalog.entries = async (_snapshot, _scope, k, _reverse, _limit, _recent, _events, compact) => {
    calls.push(!!compact);
    return k ? [] : [{type:'voice', role:'own', key, line}];
  };
  try {
    const compact = await app.inject('/api/screenplay?demoId=demo&projection=compact&showEvents=0&limit=1');
    assert.equal(compact.statusCode, 200, compact.body);
    const page = compact.json();
    assert.equal(page.lines[0].map, undefined);
    assert.equal(page.lines[0].audio_sha256, undefined);
    assert.equal(page.lines[0].words[0].playable, true);
    assert.match(page.lines[0].audio_url, /token=/);
    assert.ok(calls[0]);
    const token = encodeURIComponent(page.token);
    assert.ok(page.next);
    const next = await app.inject(`/api/screenplay?token=${token}&showEvents=0&projection=compact&limit=1&cursor=${encodeURIComponent(page.next)}`);
    assert.equal(next.statusCode, 200);
    assert.deepEqual(next.json().entries, []);
    const full = await app.inject(`/api/screenplay?token=${token}&showEvents=0&limit=1`);
    assert.equal(full.statusCode, 200);
    assert.equal(full.json().lines[0].map, 'cp_synthetic');
    assert.equal(full.json().lines[0].audio_sha256, 'a'.repeat(64));
    assert.equal((await app.inject(`/api/screenplay?token=${token}&showEvents=1&projection=compact`)).statusCode, 400);
    assert.equal((await app.inject(`/api/screenplay?token=${token}&demoId=other&projection=compact`)).statusCode, 400);
    assert.equal((await app.inject('/api/screenplay?day=2026-01-01&projection=compact')).statusCode, 400);
    withdraw();
    assert.equal((await app.inject(`/api/screenplay?token=${token}&projection=compact`)).statusCode, 409);
    assert.equal((await app.inject(`/api/screenplay?token=${token}`)).statusCode, 409);
  } finally { await app.close(); }
});

test('full and compact screenplay responses retain combat provenance and verified native round',async()=>{
  const {app,catalog}=fixture();
  catalog.playerEventsAvailable=async()=>true;
  const native={event_id:'a'.repeat(64),demo_id:'demo',source_ordinal:1,kind:'player_hurt',demo_tick:1,demo_time_ms:50,
    time_basis:'server_info_interval_per_tick',recorded_at:null,recorded_at_basis:null,round_number:2,round_time_ms:40,round_time_basis:'round_intervals.round_start',
    participants:[{role:'attacker',steam_id:steam,handle:'Synthetic'},{role:'victim',steam_id:'76561198000000001',handle:'Other'}]};
  const death={event_id:'b'.repeat(64),demo_id:'demo',source_ordinal:2,kind:'player_death',death_flags_known:true,kill_detail:'backstab'};
  catalog.entries=async(_s,_scope,k)=>k?[]:[{type:'event',key:{...key,type:'player_event',id:native.event_id},event:native as any},{type:'event',key:{...key,type:'event',id:death.event_id},event:death as any}];
  try {
    for(const suffix of ['', '&projection=compact']) {
      const response=await app.inject(`/api/screenplay?demoId=demo&limit=10${suffix}`);
      assert.equal(response.statusCode,200,response.body);
      const events=response.json().entries.map((entry:any)=>entry.event);
      assert.equal(events[0].round_number,2);
      assert.equal(events[0].round_time_ms,40);
      assert.equal(events[0].round_time_basis,'round_intervals.round_start');
      assert.equal(events[1].death_flags_known,true);
      assert.equal(events[1].kill_detail,'backstab');
    }
  } finally {await app.close();}
});

// Optional SELECT grants are independent of the archive privacy epoch.
test('signed document authority fences pages, credits and cheap final validation', async () => {
  const f = fixture(); let authority = 'initial'; let reads = 0;
  f.catalog.contentAuthority = async () => authority;
  f.catalog.credits = async () => ({ cast: [], map: null, recorded_at: null, order_by: 'name' });
  const entries = f.catalog.entries; f.catalog.entries = async (...args) => { reads++; return entries(...args); };
  try {
    const first = (await f.app.inject('/api/screenplay?demoId=demo')).json();
    const validate = () => f.app.inject('/api/screenplay/validate?token=' + encodeURIComponent(first.token));
    const before = reads;
    assert.equal((await validate()).statusCode, 200);
    assert.equal(reads, before, 'final validation must not materialize transcript');
    for (const capability of ['chat', 'native', 'map-context', 'roster', 'kill-details', 'weapon-details', 'round-intervals', 'ordering']) {
      authority = capability;
      assert.equal((await validate()).statusCode, 409, capability);
      assert.equal((await f.app.inject('/api/screenplay?token=' + encodeURIComponent(first.token))).statusCode, 409);
      assert.equal((await f.app.inject('/api/screenplay/credits?token=' + encodeURIComponent(first.token))).statusCode, 409);
    }
    const fresh = (await f.app.inject('/api/screenplay?demoId=demo')).json();
    assert.equal((await f.app.inject('/api/screenplay/validate?token=' + encodeURIComponent(fresh.token))).statusCode, 200);
    const legacy = tokens(secret).read<any>(first.token); delete legacy.contentAuthority;
    assert.equal((await f.app.inject('/api/screenplay?token=' + encodeURIComponent(tokens(secret).sign(legacy)))).statusCode, 409, 'legacy collected optional data requires reload');
    authority = 'initial';
    f.catalog.entries = async (...args) => { const result = await entries(...args); authority = 'revoked-during-read'; return result; };
    assert.equal((await f.app.inject('/api/screenplay?demoId=demo')).statusCode, 409);
  } finally { await f.app.close(); }
});

test('signed batches switch page size without gaps, preserve scope, and keep ordinary routes bounded', async () => {
  const {app, catalog, withdraw} = fixture();
  const source: Entry[] = Array.from({length: 600}, (_, i) => ({type: 'voice', role: 'own',
    key: {...key, time: i, id: String(i)}, line: {...line, clip_id: String(i)}}));
  const reads: unknown[][] = [];
  catalog.entriesPage = async (snapshot, scope, after, reverse, limit, show) => {
    reads.push([snapshot, scope, limit, show]);
    let selected = source.filter(e => !after || (reverse ? e.key.time < after.time : e.key.time > after.time));
    if (reverse) selected = selected.slice(-limit); else selected = selected.slice(0, limit);
    return {entries: selected, previous: !!selected.length && selected[0].key.time > 0,
      next: !!selected.length && selected.at(-1)!.key.time < 599, total: 600};
  };
  const get = async (query: Record<string, string>) => app.inject({method: 'GET', url: '/api/screenplay', query});
  try {
    assert.equal((await get({demoId: 'demo', limit: '250'})).statusCode, 400);
    const initial = (await get({demoId: 'demo', showEvents: '0'})).json();
    assert.equal(initial.entries.length, 100);
    const resumed = await get({token: initial.token, cursor: initial.next, limit: '250'});
    assert.equal(resumed.statusCode, 200);
    const middle = resumed.json();
    assert.equal(middle.entry_offset, 100);
    assert.deepEqual(middle.entries.map((e: any) => e.line.clip_id), Array.from({length: 250}, (_, i) => String(i + 100)));
    const last = (await get({token: initial.token, cursor: middle.next, limit: '250'})).json();
    assert.equal(last.entry_offset, 350); assert.equal(last.next, null);
    assert.deepEqual([...initial.entries, ...middle.entries, ...last.entries].map((e: any) => e.line.clip_id), source.map(e => e.key.id));
    const back = (await get({token: initial.token, cursor: middle.previous, limit: '250'})).json();
    assert.equal(back.entry_offset, 0);
    assert.deepEqual(back.entries.map((e: any) => e.line.clip_id), initial.entries.map((e: any) => e.line.clip_id));
    assert.ok(reads.every(([snapshot, scope, , show]: any) => snapshot === '12' && scope.demoId === 'demo' && show === false));
    assert.equal((await get({token: initial.token, limit: '251'})).statusCode, 400);
    assert.equal((await get({token: initial.token, limit: '250', clipId: '0'})).statusCode, 400);
    assert.equal((await get({token: initial.token, limit: '250', showEvents: '1'})).statusCode, 400);
    assert.equal((await app.inject(`/api/speakers/${steam}/voice?limit=250`)).statusCode, 400);
    assert.equal((await app.inject(`/api/speakers/${steam}/words?limit=250`)).statusCode, 400);
    const sides = (await get({steamId: steam})).json();
    assert.equal((await get({token: sides.token, limit: '250'})).statusCode, 200);
    assert.deepEqual(reads.at(-1)?.[1], {steamId: steam, sides: true});
    const bound = tokens(secret).read<any>(initial.token);
    assert.equal((await get({token: tokens(secret).sign({...bound, expires: '2000-01-01T00:00:00Z'}), limit: '250'})).statusCode, 410);
    assert.equal((await get({token: tokens(secret).sign({...bound, snapshot: '13'}), limit: '250'})).statusCode, 410);
    assert.equal((await get({token: initial.token + 'x', limit: '250'})).statusCode, 400);
    withdraw();
    assert.equal((await get({token: initial.token, limit: '250'})).statusCode, 409);
  } finally { await app.close(); }
});

test('oversized signed batches fail closed and leave same-token small-page retry available', async () => {
  const {app, catalog} = fixture();
  let content = 'small';
  catalog.entriesPage = async () => ({entries: [{type: 'voice', role: 'own', key, line: {...line, transcript: content}}], previous: false, next: false});
  try {
    const initial = (await app.inject('/api/screenplay?demoId=demo')).json();
    const read = (limit: number) => app.inject({method: 'GET', url: '/api/screenplay', query: {token: initial.token, limit: String(limit)}});
    content = 'x'.repeat(4 * 1024 * 1024 + 1);
    const text = await read(250); assert.equal(text.statusCode, 413); assert.ok(!text.body.includes(content));
    content = '"'.repeat(2200000); // JSON escaping and duplicate lines exceed wire cap while raw text fits.
    const wire = await read(250); assert.equal(wire.statusCode, 413);
    content = 'small';
    const retry = await read(100); assert.equal(retry.statusCode, 200); assert.equal(retry.json().token, initial.token);
  } finally { await app.close(); }
});


test('complete prepared document has one ordered entry array, gzip and unchanged signed scope', async () => {
  const f=fixture();
  try {
    const first=await f.app.inject('/api/screenplay?demoId=demo&showEvents=1');
    assert.equal(first.statusCode,200);const token=first.json().token;
    const entries:Entry[]=Array.from({length:301},(_,i)=>({type:'voice',role:'own',key:{...key,id:`clip-${i}`},line:{...line,clip_id:`clip-${i}`}}));
    let calls=0;f.catalog.document=async(snapshot,scope,events)=>{calls++;assert.equal(snapshot,'12');assert.deepEqual(scope,{demoId:'demo'});assert.equal(events,true);return entries;};
    const url='/api/screenplay/document?token='+encodeURIComponent(token)+'&showEvents=1';
    const result=await f.app.inject(url);assert.equal(result.statusCode,200,result.body);
    const body=result.json();assert.equal(body.total_entries,301);assert.equal(body.token,token);assert.equal(body.snapshot,'12');assert.deepEqual(body.scope,{demoId:'demo'});
    assert.equal(body.lines,undefined);assert.equal(body.events,undefined);assert.equal(body.next,undefined);
    assert.deepEqual(body.entries,entries.map(e=>({type:'voice',role:'own',line:publicVoice((e as Extract<Entry,{type:'voice'}>).line,token)})));
    assert.ok(!result.body.includes('private/synthetic.wav'));
    const zipped=await f.app.inject({url,headers:{'accept-encoding':'gzip'}});assert.equal(zipped.statusCode,200,zipped.body);assert.equal(zipped.headers['content-encoding'],'gzip');assert.deepEqual(JSON.parse(gunzipSync(zipped.rawPayload).toString()),body);assert.equal(calls,1);
    const nozip=await f.app.inject({url,headers:{'accept-encoding':'gzip;q=0'}});assert.equal(nozip.headers['content-encoding'],undefined);
    assert.equal((await f.app.inject(url.replace('showEvents=1','showEvents=0'))).statusCode,400);
    assert.equal((await f.app.inject('/api/screenplay/document')).statusCode,400);
  } finally {await f.app.close();}
});

test('whole document refuses policy changes and size limits without partial results',async()=>{
  const f=fixture();
  try{
    const token=(await f.app.inject('/api/screenplay?demoId=demo&showEvents=1')).json().token;
    const url='/api/screenplay/document?token='+encodeURIComponent(token);
    assert.equal((await f.app.inject(url)).statusCode,503);
    const entry:Entry={type:'voice',role:'own',key,line};
    f.catalog.document=async()=>Array(100001).fill(entry);
    assert.equal((await f.app.inject(url)).statusCode,413);
    f.catalog.document=async()=>[{...entry,line:{...line,transcript:'x'.repeat(17*1024*1024)}}];
    const large=await f.app.inject({url,headers:{'accept-encoding':'gzip'}});
    assert.equal(large.statusCode,200);
    assert.equal(JSON.parse(gunzipSync(large.rawPayload).toString()).entries[0].line.transcript.length,17*1024*1024);
    f.replacePublication();
    f.catalog.document=async()=>[{...entry,line:{...line,transcript:'x'.repeat(33*1024*1024)}}];
    const over=await f.app.inject(url);assert.equal(over.statusCode,413);
    assert.equal(over.json().error,'Screenplay document exceeds response budget');
    f.catalog.document=async()=>{f.withdraw();return[entry];};
    const denied=await f.app.inject(url);assert.equal(denied.statusCode,409);assert.ok(!denied.body.includes('Go, go!'));
  }finally{await f.app.close();}
});


test('document cache coalesces requests but checks live publication, policy, expiry and grants on hits',async()=>{
 const f=fixture();let calls=0,authority='allowed';f.catalog.contentAuthority=async()=>authority;
 f.catalog.document=async()=>{calls++;await new Promise(r=>setTimeout(r,10));return[{type:'voice',role:'own',key,line}];};
 try{
  const first=(await f.app.inject('/api/screenplay?demoId=demo&showEvents=1')).json();
  const again=(await f.app.inject('/api/screenplay?demoId=demo&showEvents=1')).json();
  assert.equal(first.token,again.token,'anonymous tickets share an issuance window');
  const url='/api/screenplay/document?token='+encodeURIComponent(first.token);
  const pair=await Promise.all([f.app.inject(url),f.app.inject(url)]);
  assert.equal(calls,1);assert.equal(pair[0].statusCode,200);assert.equal(pair[0].body,pair[1].body);
  assert.equal(pair[0].headers.vary,'Accept-Encoding');assert.equal(pair[0].headers['cache-control'],'no-store');
  f.replacePublication();assert.equal((await f.app.inject(url)).statusCode,200);assert.equal(calls,2);
  f.catalog.documentPublication=async()=>{throw new HttpError(503,'Current publication not ready');};
  assert.equal((await f.app.inject(url)).statusCode,503);assert.equal(calls,2);
  f.catalog.documentPublication=async()=> 'new-parent';
  authority='revoked';assert.equal((await f.app.inject(url)).statusCode,409);assert.equal(calls,2);
  authority='allowed';f.withdraw();assert.equal((await f.app.inject(url)).statusCode,409);
  const old=tokens(secret).read<any>(first.token);
  const expired=tokens(secret).sign({...old,epoch:'2',expires:'2000-01-01T00:00:00Z'});
  assert.equal((await f.app.inject('/api/screenplay/document?token='+encodeURIComponent(expired))).statusCode,410);
 }finally{await f.app.close();}
});

test('publication switch during materialization rejects fill and retry builds the new publication',async()=>{
 const f=fixture();let calls=0;
 try{
  const token=(await f.app.inject('/api/screenplay?demoId=demo&showEvents=1')).json().token;
  const url='/api/screenplay/document?token='+encodeURIComponent(token);
  f.catalog.document=async()=>{calls++;if(calls===1)f.replacePublication();return[{type:'voice',role:'own',key,line}];};
  assert.equal((await f.app.inject(url)).statusCode,409);
  assert.equal((await f.app.inject(url)).statusCode,200);assert.equal(calls,2);
  assert.equal((await f.app.inject(url)).statusCode,200);assert.equal(calls,2);
 }finally{await f.app.close();}
});


test('prepared page shares family capabilities but rechecks its exact parent on every response',async()=>{
 const f=fixture();let reads=0,checks=0,current=true;
 f.catalog.entriesPage=async()=>{reads++;return{entries:[{type:'voice',role:'own',key,line}],previous:false,next:false,total:1,
  publication:{gameplay:true,playerEvents:true,chats:true,mapContext:true,assertCurrent:async()=>{checks++;if(!current)throw new HttpError(409,'Publication changed');}}};};
 for(const name of ['eventsAvailable','playerEventsAvailable','chatsAvailable','mapContextAvailable'] as const)
  f.catalog[name]=async()=>{throw new Error('Redundant family publication lookup');};
 try{
  const first=await f.app.inject('/api/screenplay?demoId=demo');assert.equal(first.statusCode,200,first.body);
  assert.equal(first.json().events_available,true);assert.equal(first.json().chats_available,true);assert.equal(checks,1);
  const token=encodeURIComponent(first.json().token);
  assert.equal((await f.app.inject('/api/screenplay?token='+token+'&limit=250')).statusCode,200);assert.equal(checks,2);
  current=false;assert.equal((await f.app.inject('/api/screenplay?token='+token)).statusCode,409);assert.equal(checks,3);assert.equal(reads,3);
  current=true;f.withdraw();assert.equal((await f.app.inject('/api/screenplay?token='+token)).statusCode,409);
 }finally{await f.app.close();}
});


test('recent voice consumes one prepared page and checks its parent after projection',async()=>{
 const f=fixture();let reads=0,checks=0,current=true;
 f.catalog.recentEntriesPage=async(_snapshot,scope,_key,reverse,limit)=>{
  assert.equal(scope.steamId,line.steam_id);assert.equal(scope.sides,false);
  assert.equal(reverse,false);assert.equal(limit,2);reads++;
  return{entries:[{type:'voice',role:'own',key,line}],previous:false,next:true,
   publication:{gameplay:false,playerEvents:false,chats:false,mapContext:false,
    assertCurrent:async()=>{checks++;if(!current)throw new HttpError(409,'Publication changed');}}};
 };
 f.catalog.entries=async()=>{throw new Error('Redundant recent voice pagination probe')};
 try{
  const url=`/api/speakers/${line.steam_id}/voice?limit=2`;
  const first=await f.app.inject(url);assert.equal(first.statusCode,200,first.body);
  assert.equal(first.json().previous,null);assert.ok(first.json().next);
  assert.equal(first.json().events_available,false);assert.equal(first.json().chats_available,false);
  assert.equal(reads,1);assert.equal(checks,1);
  current=false;assert.equal((await f.app.inject(url)).statusCode,409);assert.equal(checks,2);
 }finally{await f.app.close()}
});

test('prepared word cloud and postings avoid text scans and preserve exact occurrence cursors',async()=>{
 const {app,catalog}=fixture();let guarded=0;
 catalog.texts=async()=>{throw new Error('full scan forbidden')};
 catalog.wordCloud=async()=>({words:[{token:'go',count:3}],totalTokens:3,distinctTokens:1,assertCurrent:async()=>{guarded++}});
 catalog.wordOccurrences=async(_s,_scope,_word,_key,skip,limit)=>({matches:[0,1,2].filter(i=>i>=skip).slice(0,limit+1).map(token_index=>({key,clip_id:line.clip_id,token_index})),assertCurrent:async()=>{guarded++}});
 try{
  const cloud=await app.inject(`/api/speakers/${steam}/words`);assert.equal(cloud.statusCode,200);assert.equal(cloud.json().totalTokens,3);
  const first=(await app.inject(`/api/speakers/${steam}/occurrences?word=go&limit=1`)).json();assert.equal(first.occurrences[0].token_index,0);
  const second=await app.inject(`/api/speakers/${steam}/occurrences?word=go&limit=1&token=${encodeURIComponent(first.token)}&cursor=${encodeURIComponent(first.next)}`);assert.equal(second.statusCode,200);assert.equal(second.json().occurrences[0].token_index,1);assert.equal(guarded,3);
 }finally{await app.close()}
});

test('three overlapping indexed clouds use ordinary request limits without the scan semaphore',async()=>{
 assert.notEqual(process.env.TF2_BENCHMARK_DISABLE_LIMITERS,'1');
 const {app,catalog}=fixture();let release!:()=>void,ready!:()=>void,arrivals=0;
 const gate=new Promise<void>(r=>{release=r}),two=new Promise<void>(r=>{ready=r});
 catalog.wordCloud=async()=>{if(++arrivals===2)ready();await gate;return {words:[],totalTokens:0,distinctTokens:0,assertCurrent:async()=>{}}};
 try{
  const requests=Promise.all([0,1,2].map(()=>app.inject(`/api/speakers/${steam}/words`)));
  await two;await new Promise<void>(r=>setImmediate(r));release();
  assert.deepEqual((await requests).map(r=>r.statusCode),[200,200,200]);assert.equal(arrivals,3);
 }finally{release();await app.close()}
});

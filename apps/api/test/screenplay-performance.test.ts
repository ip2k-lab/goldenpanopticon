import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { PgScreenplayCatalog, type PageKey } from '../src/screenplay-catalog.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';
const steam='76561198000000000';
const key:PageKey={session:'2026-01-01 00:00:00.000000',demo:'synthetic-demo',time:100,ordinal:1,type:'event',id:'synthetic-event'};
test('cursor existence uses scoped serving keys without sort or hydration, including optional-chat retry',async()=>{
  for(const code of [undefined,'42501','42P01','XX000']) {
    const calls:{sql:string;values:unknown[]}[]=[];
    const catalog=new PgScreenplayCatalog({query:async(sql:string,values:unknown[]=[])=>{
      calls.push({sql,values});
      if(sql.includes('has_table_privilege')) return {rows:[{present:true}]};
      if(code && sql.includes('serve.player_chat')) throw Object.assign(new Error('synthetic race'),{code});
      return {rows:[key]};
    }} as any);
    const run=()=>catalog.exists('12',{demoId:key.demo,steamId:steam,sides:true},key,true);
    if(code==='XX000') {await assert.rejects(run(),{code});continue;}
    assert.equal(await run(),true);
    const pages=calls.filter(c=>c.sql.includes('entries AS'));
    assert.equal(pages.length,code?2:1);
    for(const {sql,values} of pages) {
      assert.ok(!sql.slice(sql.indexOf('SELECT * FROM entries')).includes('ORDER BY'));
      assert.ok(!sql.includes('serve.words')&&!sql.includes('gameplay_map_context')&&!sql.includes('ordered AS'));
      assert.ok(!sql.includes('own.snapshot_id=$1 AND own.demo_id='));
      assert.ok(sql.includes('recorded_at FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$'));
      assert.ok(values.includes(key.demo)&&values.includes(steam));
      assert.equal(values.at(-1),1);
    }
    if(code) assert.ok(!pages.at(-1)!.sql.includes('serve.player_chat'));
  }
});
test('day/sides candidates narrow session demos but never their timestamp rows; texts reuse the same strategy',async()=>{
  const calls:{sql:string;values:unknown[]}[]=[];
  const capture={query:async(sql:string,values:unknown[]=[])=>{
    calls.push({sql,values});return {rows:sql.includes('has_table_privilege')?[{present:true}]:[]};
  }};
  const catalog = new PgScreenplayCatalog(capture as any,capture.query);
  await catalog.entries('12',{day:'2026-01-02',steamId:steam,sides:true},undefined,false,100);
  await catalog.texts('12',{steamId:steam},undefined,100);
  const pages=calls.filter(c=>c.sql.includes('entries AS'));
  assert.equal(pages.length,2);
  for(const {sql} of pages) {
    assert.ok(sql.includes('selected_demos AS (SELECT demo_id FROM selected_voice'));
    const sessions=sql.slice(sql.indexOf('sessions AS'),sql.indexOf(', entries AS'));
    assert.ok(sessions.includes('demo_id IN (SELECT demo_id FROM selected_demos)') || (sql.includes('clock_witness AS MATERIALIZED') && sessions.includes('recorded_at<d.recorded_at')));
    assert.ok(!sessions.includes('steam_id')&&!sessions.includes('interval'));
    assert.ok(sql.includes('ORDER BY session COLLATE "C" ASC,demo COLLATE "C" ASC,time ASC,ordinal ASC,type COLLATE "C" ASC,id COLLATE "C" ASC'));
  }
  assert.ok(!pages[1].sql.includes('serve.gameplay_events')&&!pages[1].sql.includes('serve.player_chat'));
});
test('route uses key probes for screenplay and keeps ordinary entry fallback for recent voice',async()=>{
  const calls:string[]=[];
  const event={type:'event' as const,key,event:{event_id:key.id,demo_id:key.demo}};
  const catalog:any={entries:async()=>{calls.push('entries');return [event];},exists:async()=>{calls.push('exists');return true;},texts:async()=>[],eventsAvailable:async()=>true};
  const transcript:any={snapshot:async()=>({snapshot_id:'12',expires_at:null}),policy:async()=>'1'};
  const app=Fastify({logger:false,ajv:{customOptions:{removeAdditional:false}}});
  registerScreenplayRoutes(app,catalog,transcript,'synthetic-existence-secret-at-least-32-characters');
  try {
    const response=await app.inject('/api/screenplay?demoId=synthetic-demo&limit=1');
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(calls,['entries','exists','exists']);
    assert.ok(response.json().next&&response.json().previous);
    calls.length=0;
    assert.equal((await app.inject(`/api/speakers/${steam}/voice?limit=1`)).statusCode,200);
    assert.deepEqual(calls,['entries','entries','entries']);
  } finally {await app.close();}
});
/** A fake pool whose clients pass statements through, minus transaction control. */
function direct<P extends {query:(sql:string,values:unknown[])=>Promise<unknown>}>(pool:P){
  return {...pool,connect:async()=>({query:(sql:string,values:unknown[])=>/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql)?{rows:[]}:pool.query(sql,values),release:()=>{}})};
}
test('bounded transcript hydration restricts sessions by selected IDs while preserving full-demo minima',async()=>{
  const calls:{sql:string;values:unknown[]}[]=[];
  const catalog=new PgTranscriptCatalog(direct({query:async(sql:string,values:unknown[])=>{calls.push({sql,values});return {rows:[]};}}) as any);
  await catalog.lines('12',{demoId:key.demo,steamId:steam,sides:true},undefined,false,1,['synthetic-voice']);
  assert.ok(!calls[0].sql.includes('own.snapshot_id=$1 AND own.demo_id='));
  // Sessions are computed only for the demos of the hydrated rows, each from
  // all of that demo's clips (no scope or ID filter inside the minimum).
  assert.ok(calls[0].sql.includes('AND c.clip_id=ANY($4::text[])), sessions AS MATERIALIZED'));
  assert.ok(calls[0].sql.includes('FROM (SELECT DISTINCT demo_id FROM scoped) scoped_demos'));
  assert.ok(calls[0].sql.includes('(SELECT min(d.recorded_at) FROM serve.clips d WHERE d.snapshot_id=$1 AND d.demo_id=scoped_demos.demo_id)'));
  assert.deepEqual(calls[0].values,['12',key.demo,steam,['synthetic-voice'],1]);
});

test('compact transcript SQL selects only table and word selection fields', async () => {
  const calls: string[] = [];
  const catalog = new PgTranscriptCatalog(direct({query: async (sql:string) => {
    calls.push(sql);
    return {rows: calls.length === 1 ? [{clip_id:'synthetic',demo_id:'synthetic-demo',demo_time_ms:1,round_time_ms:1}] : []};
  }}) as any);
  await catalog.lines('12',{demoId:'synthetic-demo'},undefined,false,1,['synthetic'],true);
  assert.match(calls[0], /SELECT c\.clip_id,c\.demo_id,c\.speaker_name,[^)]* FROM serve\.clips c WHERE/);
  assert.doesNotMatch(calls[0], /SELECT c\.\* FROM serve\.clips|audio_sha256|c\.map/);
  assert.doesNotMatch(calls[1], /start_ms|recorded_at|round_time_ms/);
  calls.length = 0;
  await catalog.lines('12',{demoId:'synthetic-demo'},undefined,false,1,['synthetic']);
  assert.match(calls[0], /SELECT c\.\* FROM serve\.clips c WHERE/);
  assert.match(calls[1], /start_ms/);
});

test('actor voice hydration shares the read-only no-JIT executor and resets pooled state on success or failure', async () => {
  for (const fail of [false, true]) {
    const clientCalls: string[] = [], poolCalls: string[] = [], releases: boolean[] = [];
    const voiceKey = {...key, type:'voice', id:'synthetic-voice'};
    const client = {
      query: async (sql:string) => {
        clientCalls.push(sql);
        if (sql.includes('entries AS')) return {rows:[voiceKey]};
        if (sql.includes('ordered AS')) {
          if (fail) throw Object.assign(new Error('synthetic hydration failure'), {code:'57014'});
          return {rows:[{clip_id:voiceKey.id,demo_id:key.demo,steam_id:steam,transcript:'Synthetic',demo_time_ms:100,round_time_ms:null,duration_ms:1,audio_bytes:46}]};
        }
        return {rows:[]};
      },
      release: (discard:boolean) => releases.push(discard),
    };
    const pool = {
      connect: async () => client,
      query: async (sql:string) => {
        poolCalls.push(sql);
        if (sql.includes('has_table_privilege')) return {rows:[{present:false}]};
        return {rows:[]};
      },
    };
    const request=()=>new PgScreenplayCatalog(pool as any).entries('12',{steamId:steam,sides:true},undefined,false,100);
    if (fail) await assert.rejects(request(), {code:'57014'});
    else assert.equal((await request()).length,1);
    const hydration=clientCalls.findIndex(sql=>sql.includes('ordered AS'));
    assert.ok(hydration>1);
    assert.deepEqual(clientCalls.slice(hydration-2,hydration),['BEGIN READ ONLY','SET LOCAL jit=off']);
    assert.equal(clientCalls[hydration+1],fail?'ROLLBACK':'COMMIT');
    assert.ok(!poolCalls.some(sql=>sql.includes('ordered AS')||sql.includes('serve.words')));
    // Entries, then the hydration page and (when it succeeds) its words.
    assert.deepEqual(releases,fail?[false,false]:[false,false,false]);
  }
});

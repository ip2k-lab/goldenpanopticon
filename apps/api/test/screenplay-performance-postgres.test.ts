import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import Fastify from 'fastify';
import { PgScreenplayCatalog, type PageKey } from '../src/screenplay-catalog.js';
import { PgTranscriptCatalog, speakerPredicate, type TranscriptScope } from '../src/transcript-catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';
const url = process.env.SCREENPLAY_PERFORMANCE_TEST_DATABASE_URL;
const steam = '76561198000000000', other = '76561198000000001';
// Independent copy of the pre-optimization timeline shape: whole-snapshot sessions
// and composite-record ORDER BY. Only key rows are compared, never test payloads.
async function legacy(db: any, scope: TranscriptScope, key?: PageKey, reverse = false, showEvents = true, chat = true, limit = 100) {
  const values: unknown[] = ['12'];
  const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const filter = (alias: string) => {
    const terms = [`${alias}.snapshot_id=$1`];
    if (scope.demoId) terms.push(`${alias}.demo_id=${add(scope.demoId)}`);
    if (scope.day) { const p=add(scope.day+'T00:00:00Z'); terms.push(`${alias}.recorded_at>=${p}::timestamptz AND ${alias}.recorded_at<${p}::timestamptz+interval '24 hours'`); }
    if (scope.steamId) { const p=add(scope.steamId); terms.push(alias==='c' ? speakerPredicate(p,scope.sides) : alias==='h' ? `h.steam_id=${p}` : `(e.actor_steam_id=${p} OR e.target_steam_id=${p} OR e.participants @> jsonb_build_array(jsonb_build_object('steam_id',${p}::text)))`); }
    return terms.join(' AND ');
  };
  const source = (table: string, alias: string, type: string, id: string) => `SELECT coalesce(to_char(s.started AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'),'9999') AS session,${alias}.demo_id AS demo,coalesce(${alias}.demo_time_ms,9007199254740991) AS time,${type==='voice' ? `coalesce(${alias}.source_ordinal,2147483647)` : `${alias}.source_ordinal`} AS ordinal,'${type}'::text AS type,${alias}.${id} AS id,NULL::text AS transcript FROM serve.${table} ${alias} JOIN sessions s USING(demo_id) WHERE ${filter(alias)}`;
  const entries=[source('clips','c','voice','clip_id')];
  if(showEvents) entries.push(source('gameplay_events','e','event','event_id'));
  if(chat) entries.push(source('player_chat','h','chat','chat_id'));
  const tuple='(session COLLATE "C",demo COLLATE "C",time,ordinal,type COLLATE "C",id COLLATE "C")';
  const after=key ? `WHERE ${tuple}${reverse?'<':'>'}(${[key.session,key.demo,key.time,key.ordinal,key.type,key.id].map(add).map((p,i)=>p+(['::text COLLATE "C"','::text COLLATE "C"','::bigint','::integer','::text COLLATE "C"','::text COLLATE "C"'][i])).join(',')})` : '';
  const result=await db.query(`WITH sessions AS (SELECT demo_id,min(recorded_at) AS started FROM (SELECT demo_id,recorded_at FROM serve.clips WHERE snapshot_id=$1 ${showEvents?'UNION ALL SELECT demo_id,recorded_at FROM serve.gameplay_events WHERE snapshot_id=$1':''} ${chat?'UNION ALL SELECT demo_id,recorded_at FROM serve.player_chat WHERE snapshot_id=$1':''}) s GROUP BY demo_id), entries AS (${entries.join(' UNION ALL ')}) SELECT * FROM entries ${after} ORDER BY ${tuple} ${reverse?'DESC':'ASC'} LIMIT ${add(limit)}`, values);
  return result.rows.map((r:any)=>({...r,time:Number(r.time),ordinal:Number(r.ordinal)}));
}
test('scoped timeline matches pre-optimization PG keys, sessions, probes and 100 mixed entries', {skip:!url,timeout:60000}, async()=>{
  const pool=new Pool({connectionString:url,max:1,options:'-c statement_timeout=5000 -c max_parallel_workers_per_gather=0'});
  const db=await pool.connect();
  const sqls:string[]=[];
  const reader={query:async(sql:string,values?:unknown[])=>{sqls.push(sql);return db.query(sql,values);}};
  const app=Fastify({logger:false,ajv:{customOptions:{removeAdditional:false}}});
  try {
    assert.equal((await db.query('SELECT current_database() AS db')).rows[0].db,'screenplay_performance');
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA serve; CREATE SCHEMA perf_fixture;
        CREATE TABLE serve.policy(epoch bigint); INSERT INTO serve.policy VALUES(1);
        CREATE TABLE serve.snapshots(snapshot_id bigint,expires_at timestamptz); INSERT INTO serve.snapshots VALUES(12,NULL);
        CREATE TABLE serve.clips(snapshot_id bigint,clip_id text,steam_id text,speaker_name text,recorded_at timestamptz,round_time_ms bigint,transcript text,audio_path text,duration_ms bigint,audio_bytes bigint,audio_sha256 text,demo_id text,map text,round_number int,demo_time_ms bigint,identity_state text,quality text,source_ordinal int,demo_start_sample bigint,pcm_sample_rate int);
        CREATE TABLE serve.words(snapshot_id bigint,clip_id text,word_index int,text text,start_ms bigint,end_ms bigint,start_sample bigint,end_sample bigint,sample_rate int,frame_count bigint,alignment_status text,demo_time_ms bigint,recorded_at timestamptz,round_time_ms bigint);
        CREATE TABLE serve.gameplay_events(snapshot_id bigint,event_id text,demo_id text,source_ordinal int,kind text,demo_time_ms bigint,demo_tick bigint,time_basis text,round_number int,round_time_ms bigint,round_time_basis text,recorded_at timestamptz,recorded_at_basis text,map text,actor_steam_id text,actor_handle text,actor_identity_status text,target_steam_id text,target_handle text,target_identity_status text,team text,player_class text,actor_context_basis text,x float8,y float8,z float8,callout text,callout_basis text,actor_is_world boolean,location_basis text,location_xy_tick bigint,location_z_tick bigint,participants jsonb DEFAULT '[]',environment_value text,environment_basis text,environment_confidence float8,headshot boolean,objective_name text);
CREATE TABLE serve.player_chat(snapshot_id bigint,demo_id text,chat_id text,source_ordinal int,demo_time_ms bigint,demo_tick bigint,round_number int,round_time_ms bigint,recorded_at timestamptz,map text,steam_id text,handle text,channel text,is_dead boolean,text text);
      ALTER TABLE serve.clips SET SCHEMA perf_fixture; ALTER TABLE serve.gameplay_events SET SCHEMA perf_fixture; ALTER TABLE serve.player_chat SET SCHEMA perf_fixture;
      CREATE TABLE perf_fixture.withdrawn(demo_id text); CREATE TABLE perf_fixture.excluded(steam_id text);
      CREATE VIEW serve.clips AS SELECT * FROM perf_fixture.clips c WHERE NOT EXISTS(SELECT 1 FROM perf_fixture.withdrawn w WHERE w.demo_id=c.demo_id) AND NOT EXISTS(SELECT 1 FROM perf_fixture.excluded x WHERE x.steam_id=c.steam_id);
      CREATE VIEW serve.gameplay_events AS SELECT * FROM perf_fixture.gameplay_events e WHERE NOT EXISTS(SELECT 1 FROM perf_fixture.withdrawn w WHERE w.demo_id=e.demo_id) AND NOT EXISTS(SELECT 1 FROM perf_fixture.excluded x WHERE x.steam_id=e.actor_steam_id);
      CREATE VIEW serve.player_chat AS SELECT * FROM perf_fixture.player_chat h WHERE NOT EXISTS(SELECT 1 FROM perf_fixture.withdrawn w WHERE w.demo_id=h.demo_id) AND NOT EXISTS(SELECT 1 FROM perf_fixture.excluded x WHERE x.steam_id=h.steam_id);
      INSERT INTO perf_fixture.clips(snapshot_id,clip_id,demo_id,steam_id,recorded_at,source_ordinal,demo_time_ms,round_number,transcript)
        SELECT 12,'voice-'||i,'mixed','${steam}','2026-01-02',i,i*100,1,'Synthetic speech' FROM generate_series(1,36) i;
      INSERT INTO perf_fixture.player_chat(snapshot_id,chat_id,demo_id,steam_id,recorded_at,source_ordinal,demo_time_ms,text,handle,channel)
        SELECT 12,'chat-'||i,'mixed','${steam}','2026-01-02',i,i*100,'Synthetic chat','Synthetic','global' FROM generate_series(1,36) i;
      INSERT INTO perf_fixture.gameplay_events(snapshot_id,event_id,demo_id,actor_steam_id,recorded_at,source_ordinal,demo_time_ms,kind)
        SELECT 12,'event-'||i,'mixed','${steam}','2026-01-02',i,i*100,'dynamic_'||(i%100) FROM generate_series(1,130) i;
      INSERT INTO perf_fixture.clips(snapshot_id,clip_id,demo_id,steam_id,recorded_at,source_ordinal,demo_time_ms,round_number,transcript) VALUES
        (12,'early-other','mixed','${other}','2026-01-01',0,0,1,'Synthetic early speaker'),
        (12,'cue-day','cross-day','${other}','2026-01-01',1,100,1,'Synthetic cue'),
        (12,'own-day','cross-day','${steam}','2026-01-02',2,200,1,'Synthetic own'),
        (12,'shared-cue','collision-a','${other}','2026-01-01',1,100,1,'Synthetic shared cue'),
        (12,'shared-cue','collision-b','${other}','2026-01-01',1,100,1,'Synthetic shared cue'),
        (12,'collision-own','collision-b','${steam}','2026-01-01',2,200,1,'Synthetic own'),
        (12,'unknown','unknown','${steam}',NULL,NULL,NULL,NULL,'Synthetic unknown'),
        (11,'historical','mixed','${steam}','2025-01-01',1,1,1,'Synthetic old snapshot');
      INSERT INTO perf_fixture.gameplay_events(snapshot_id,event_id,demo_id,actor_steam_id,target_steam_id,recorded_at,source_ordinal,demo_time_ms,kind,participants) VALUES
        (12,'event-1','event-only',NULL,'${steam}','2025-12-31',1,NULL,'dynamic_target','[]'),
        (12,'assist-only','assist',NULL,NULL,'2025-12-30',1,20,'dynamic_assist','[{"steam_id":"${steam}","role":"assist"}]'),
        (12,'event-z','mixed','${steam}',NULL,'2026-01-02',50,5000,'dynamic_50','[]'),
        (12,'event-Å','mixed','${steam}',NULL,'2026-01-02',50,5000,'dynamic_50','[]'),
        (12,'early-event','mixed','${other}',NULL,'2025-12-29',0,0,'dynamic_early','[]');
      INSERT INTO perf_fixture.player_chat(snapshot_id,chat_id,demo_id,steam_id,recorded_at,source_ordinal,demo_time_ms,text,handle,channel) VALUES
        (12,'chat-only','chat-only','${steam}','2025-12-28',1,NULL,'Synthetic independent','Synthetic','team');
      INSERT INTO perf_fixture.gameplay_events(snapshot_id,event_id,demo_id,source_ordinal,demo_time_ms,kind,recorded_at)
        SELECT 12,'filler-'||i,'unrelated-'||(i%100),i,i,'filler','2024-01-01' FROM generate_series(1,10000) i;
      CREATE INDEX ON perf_fixture.gameplay_events(snapshot_id,demo_id); CREATE INDEX ON perf_fixture.clips(snapshot_id,demo_id); CREATE INDEX ON perf_fixture.player_chat(snapshot_id,demo_id);
      CREATE ROLE screenplay_performance_reader; GRANT USAGE ON SCHEMA serve TO screenplay_performance_reader; GRANT SELECT ON ALL TABLES IN SCHEMA serve TO screenplay_performance_reader;
      SET LOCAL ROLE screenplay_performance_reader;
    `);
    assert.equal((await db.query('SELECT current_user AS role')).rows[0].role,'screenplay_performance_reader');
    const catalog=new PgScreenplayCatalog(reader as any, reader.query);
    const page=(scope:TranscriptScope,key?:PageKey,reverse=false,showEvents=true,limit=100)=>(catalog as any).page('12',scope,key,reverse,limit,'screenplay',showEvents);
    for (const scope of [{demoId:'mixed'},{day:'2026-01-02'},{steamId:steam,sides:true},
      {demoId:'mixed',steamId:steam,sides:true},{day:'2026-01-01',steamId:steam,sides:true},
      {demoId:'event-only'},{demoId:'chat-only'},{demoId:'unknown'},{demoId:'collision-a',steamId:steam,sides:true}]) {
      for(const showEvents of [true,false]) {
        const expected=await legacy(db,scope,undefined,false,showEvents);
        const actual=await page(scope,undefined,false,showEvents);
        assert.deepEqual(actual,expected);
        for(const key of [actual[0],actual.at(-1)].filter(Boolean)) for(const reverse of [false,true]) {
          const reference=await legacy(db,scope,key,reverse,showEvents,true,3);
          assert.deepEqual(await page(scope,key,reverse,showEvents,3),reference);
          sqls.length=0;
          assert.equal(await catalog.exists('12',scope,key,reverse,showEvents),reference.length>0);
          assert.ok(sqls.every(sql=>!sql.includes('serve.words')&&!sql.includes('gameplay_map_context')&&!sql.includes('ordered AS')));
        }
      }
    }
    for (const scope of [{steamId:steam},{demoId:'mixed',day:'2026-01-02'},{day:'2026-01-01',steamId:steam,sides:true},{demoId:'unknown'}]) {
      const expected = await legacy(db,scope,undefined,false,false,false);
      const actual = await catalog.texts('12',scope,undefined,100);
      const keys = (rows:any[]) => rows.map(({session,demo,time,ordinal,type,id}:any)=>({session,demo,time,ordinal,type,id}));
      assert.deepEqual(actual.map(row=>row.key),keys(expected));
      if(actual.length) {
        const key = actual[0].key;
        assert.deepEqual((await catalog.texts('12',scope,key,100)).map(row=>row.key),keys(await legacy(db,scope,key,false,false,false)));
      }
      assert.ok(actual.every(row=>row.transcript.startsWith('Synthetic')));
    }
    // Cloud traversal is intentionally independent of session order. It must
    // visit the identical own-line set, including repeated IDs in other demos,
    // through bounded pages without touching words, events, chats or sessions.
    for (const scope of [{steamId:steam},{demoId:'mixed',day:'2026-01-02'},
      {day:'2026-01-01',steamId:steam},{demoId:'unknown'}]) {
      const expected = await catalog.texts('12',scope,undefined,1000);
      const actual = [];
      let key: PageKey | undefined;
      sqls.length=0;
      for(let page=0;page<100;page++) {
        const batch=await catalog.cloudTexts('12',scope,key,3);
        if(!batch.length)break;
        actual.push(...batch);
        key=batch.at(-1)!.key;
      }
      const content=(rows:typeof expected)=>rows.map(row=>JSON.stringify([row.key.demo,row.clip_id,row.transcript])).sort();
      assert.deepEqual(content(actual),content(expected));
      assert.ok(sqls.every(sql=>sql.includes('FROM serve.clips c')&&!sql.includes('sessions')&&!sql.includes('serve.words')&&!sql.includes('serve.gameplay')&&!sql.includes('serve.player')));
    }
    const hydrated = await catalog.entries('12',{demoId:'mixed'},undefined,false,250);
    assert.equal(new Set(hydrated.filter(e=>e.type==='event').map(e=>e.type==='event'&&e.event.kind)).size,101,'100 dynamic kinds and the earlier event survive hydration');
    const day=await page({demoId:'mixed',day:'2026-01-02',steamId:steam,sides:true});
    assert.equal(day[0].session,'2025-12-29 00:00:00.000000','unselected other-kind timestamp starts the session');
    const cue=await catalog.entries('12',{demoId:'cross-day',day:'2026-01-01',steamId:steam,sides:true},undefined,false,100);
    assert.deepEqual(cue.map(e=>e.key.id),['cue-day'],'own line on another listing day still authorizes its cue');
    const scoped=await catalog.entries('12',{demoId:'mixed'},undefined,false,100);
    assert.equal(scoped.length,100);
    assert.deepEqual(new Set(scoped.map(e=>e.type)),new Set(['voice','chat','event']));
    const isolated=await catalog.entries('12',{demoId:'event-only'},undefined,false,100);
    assert.equal(isolated.length,1,'same event ID in another demo cannot leak hydration');
    assert.equal(isolated[0].key.demo,'event-only');
    const all=await page({demoId:'mixed'},undefined,false,true,250);
    assert.equal(new Set(all.map((r:any)=>JSON.stringify([r.type,r.id]))).size,all.length);
    const collected:any[]=[];let key:PageKey|undefined;
    for(let i=0;i<5;i++) {const rows=await page({demoId:'mixed'},key,false,true,100);if(!rows.length)break;collected.push(...rows);key=rows.at(-1);}
    assert.deepEqual(collected,all,'100 mixed entries page without loss or duplication');
    // Exact keys from the old SQL remain valid after deployment in both directions.
    const oldKeys=await legacy(db,{demoId:'mixed'},undefined,false,true,true,101);
    assert.deepEqual(await page({demoId:'mixed'},oldKeys[99],false,true,100),await legacy(db,{demoId:'mixed'},oldKeys[99],false,true,true,100));
    registerScreenplayRoutes(app,catalog,new PgTranscriptCatalog(reader as any),'synthetic-performance-secret-at-least-32-characters');
    sqls.length=0;
    const response=await app.inject('/api/screenplay?demoId=mixed&limit=100');
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().entries.length,100);
    assert.equal(sqls.filter(s=>s.includes('ordered AS')).length,1,'only delivery hydrates voice');
    assert.equal(sqls.filter(s=>s.includes('entries AS')).length,1,'navigation bounds and delivery share one key query');
    assert.equal(sqls.filter(s=>s.includes('SELECT event_id,demo_id')).length,1,'only delivery hydrates events');
    const directCloud=await app.inject(`/api/speakers/${steam}/words`);
    assert.equal(directCloud.statusCode,200,directCloud.body);
    const optimized=catalog.cloudTexts;
    let legacyCloud;
    try {
      catalog.cloudTexts=undefined as any;
      legacyCloud=await app.inject(`/api/speakers/${steam}/words`);
    } finally {catalog.cloudTexts=optimized;}
    assert.equal(legacyCloud.statusCode,200,legacyCloud.body);
    const counts=(response:any)=>{
      const {words,totalTokens,distinctTokens}=response.json();
      return {words,totalTokens,distinctTokens};
    };
    assert.deepEqual(counts(directCloud),counts(legacyCloud),'order-independent scan preserves exact full raw-token counts');
    const token=response.json().token;
    const cursor=response.json().next;
    assert.ok(cursor);
    const repeat=await app.inject({url:'/api/screenplay',query:{limit:'100',token,cursor}});
    assert.equal(repeat.statusCode,200,repeat.body);
    assert.ok(repeat.json().previous);
    // Compare cross-demo condition ordinals against each unchanged single-demo
    // query, including a demo whose only order witness belongs to another actor.
    await db.query(`RESET ROLE;
      INSERT INTO perf_fixture.gameplay_events(snapshot_id,event_id,demo_id,actor_steam_id,recorded_at,source_ordinal,demo_time_ms,kind)
        VALUES(12,'other-order','cross-day','${other}','2025-12-30',1,1,'synthetic');
      CREATE VIEW serve.gameplay_event_order AS
        SELECT snapshot_id,demo_id,event_id,source_ordinal::bigint*1048576+1 AS order_numerator
        FROM serve.gameplay_events WHERE (demo_id='mixed' AND event_id='event-1') OR event_id='other-order';
      GRANT SELECT ON serve.gameplay_event_order TO screenplay_performance_reader;
      SET LOCAL ROLE screenplay_performance_reader`);
    // Execute the previous whole-demo order shape against the SAME protected
    // views/role. Keep the extra demo parameter bound so the comparison covers
    // exact keys, strict navigation and hidden order witnesses independently.
    const previousQuery = async (sql:string, values:unknown[]) => {
      const demo = sql.match(/SELECT (\$\d+)::text AS demo_id WHERE CASE WHEN EXISTS/);
      if (demo) {
        const start=sql.indexOf(', condition_order AS MATERIALIZED (');
        const end=sql.indexOf(', sessions AS MATERIALIZED (',start);
        assert.ok(start>=0 && end>start);
        sql=sql.slice(0,start)+`, condition_order AS MATERIALIZED (
          SELECT demo_id,event_id,order_numerator FROM serve.gameplay_event_order
          WHERE snapshot_id=$1 AND demo_id=${demo[1]}
        ), condition_demos AS (SELECT DISTINCT demo_id FROM condition_order)`+sql.slice(end);
      }
      return reader.query(sql,values);
    };
    const previousCatalog=new PgScreenplayCatalog({query:previousQuery} as any,previousQuery);
    const orderedPage=(c:PgScreenplayCatalog,scope:TranscriptScope,key?:PageKey,reverse=false)=>(c as any).page('12',scope,key,reverse,3,'screenplay',true,true,false,true,undefined,true);
    for (const scope of [{demoId:'mixed'},{demoId:'cross-day',steamId:steam},
      {demoId:'cross-day',steamId:steam,sides:true},{demoId:'unknown'},{demoId:'missing'},
      {demoId:'mixed',day:'2026-01-02',steamId:steam}]) {
      const all=await page(scope,undefined,false,true,1000);
      for (const key of [undefined,...all.flatMap((r:PageKey)=>[r])]) for(const reverse of [false,true]) {
        assert.deepEqual(await orderedPage(catalog,scope,key,reverse),await orderedPage(previousCatalog,scope,key,reverse));
      }
    }
    const ownOnly=await page({demoId:'cross-day',steamId:steam});
    assert.ok(ownOnly.length && ownOnly.every((r:PageKey)=>r.ordinal>=1048576),
      'an order witness belonging only to an unselected actor still scales voice ordinals');
    const sides = {steamId:steam,sides:true};
    const ids = (await db.query(`SELECT demo_id FROM serve.clips UNION SELECT demo_id FROM serve.gameplay_events UNION SELECT demo_id FROM serve.player_chat`)).rows;
    const groups: PageKey[][] = [];
    for (const {demo_id} of ids) groups.push(await page({...sides,demoId:demo_id},undefined,false,true,1000));
    const compare = (a:PageKey,b:PageKey) => {
      for (const field of ['session','demo','time','ordinal','type','id'] as const) {
        if (a[field] < b[field]) return -1;
        if (a[field] > b[field]) return 1;
      }
      return 0;
    };
    const reference = groups.flat().sort(compare);
    assert.ok(reference.some(r=>r.demo==='cross-day' && r.ordinal>=1048576));
    for (const pivot of [undefined,...groups.filter(group=>group.length).flatMap(group=>[group[0],group.at(-1)!])]) {
      for (const reverse of [false,true]) {
        const expected=reference.filter(row=>!pivot || (reverse ? compare(row,pivot)<0 : compare(row,pivot)>0));
        if (reverse) expected.reverse();
        assert.deepEqual(await page(sides,pivot,reverse,true,3),expected.slice(0,3));
      }
    }
    await db.query('RESET ROLE; DROP VIEW serve.gameplay_event_order; SET LOCAL ROLE screenplay_performance_reader');
    await db.query(`RESET ROLE; INSERT INTO perf_fixture.excluded VALUES('${steam}'); UPDATE serve.policy SET epoch=2; SET LOCAL ROLE screenplay_performance_reader`);
    const revoked=await app.inject({url:'/api/screenplay',query:{limit:'100',token,cursor}});
    assert.equal(revoked.statusCode,409);
    assert.deepEqual(await catalog.cloudTexts('12',{steamId:steam},undefined,100),[]);
    assert.equal((await app.inject({url:`/api/speakers/${steam}/words`,query:{token:directCloud.json().token}})).statusCode,409);
    assert.deepEqual(await page({demoId:'mixed',steamId:steam,sides:true}),await legacy(db,{demoId:'mixed',steamId:steam,sides:true}));
    await db.query("RESET ROLE; INSERT INTO perf_fixture.withdrawn VALUES('mixed'); SET LOCAL ROLE screenplay_performance_reader");
    assert.deepEqual(await page({demoId:'mixed'}),[]);
    await db.query('RESET ROLE; REVOKE SELECT ON serve.player_chat FROM screenplay_performance_reader; SET LOCAL ROLE screenplay_performance_reader');
    assert.equal(await catalog.chatsAvailable(),false);
    assert.deepEqual(await page({steamId:steam}),await legacy(db,{steamId:steam},undefined,false,true,false));
    await db.query('RESET ROLE; DROP VIEW serve.player_chat; DROP VIEW serve.gameplay_events; SET LOCAL ROLE screenplay_performance_reader');
    assert.ok((await catalog.entries('12',{steamId:steam},undefined,false,100)).every(e=>e.type==='voice'));
  } finally {await app.close();await db.query('ROLLBACK');db.release();await pool.end();}
});

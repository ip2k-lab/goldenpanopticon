import {test} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {PgSessionCatalog} from '../src/sessions.js';
import {PgDemoCatalog} from '../src/demos.js';
const url=process.env.SESSIONS_TEST_DATABASE_URL;
test('Postgres directories include sealed event/chat-only sessions and fail closed on stale authority', {skip:!url}, async()=>{
  const admin=new pg.Pool({connectionString:url});
  await admin.query(`CREATE SCHEMA serve;
    CREATE TABLE public.authority(live boolean); INSERT INTO public.authority VALUES(true);
    CREATE TABLE public.publications(snapshot_id bigint,build_scope jsonb,schema_version integer DEFAULT 1);
    INSERT INTO public.publications(snapshot_id,build_scope) VALUES (17,'{"kind":"snapshot"}'),(18,'{"kind":"snapshot"}'),(19,'{"kind":"demo"}');
    CREATE TABLE public.fixture(snapshot_id bigint,demo_id text,recorded_at timestamptz,map text,active_players int,entry_count bigint,average_players int,lines bigint,hidden boolean,withdrawn boolean,PRIMARY KEY(snapshot_id,demo_id));
    INSERT INTO public.fixture SELECT 17,'demo-'||i,CASE WHEN i=104 THEN NULL ELSE '2026-01-01 UTC'::timestamptz+i*interval '1 hour' END,'map-'||i,NULL,1,NULL,i,false,false FROM generate_series(0,104) i;
    INSERT INTO public.fixture VALUES
      (17,'event-only','2026-01-02 UTC','cp_events',2,12,2,0,false,false),
      (17,'chat-only','2026-01-02 UTC','cp_chat',1,3,NULL,3,false,false),
      (17,'excluded','2026-02-01 UTC','private',5,1,40,1,true,false),
      (17,'withdrawn','2026-02-01 UTC','private',5,1,40,1,false,true),
      (17,'empty','2026-02-01 UTC','private',5,0,40,0,false,false),
      (17,'busiest','2025-01-01 UTC','cp_busy',30,9,22,9,false,false),
      (20,'other-snapshot','2026-02-01 UTC','private',5,1,40,1,false,false);
    CREATE VIEW serve.screenplay_publications WITH(security_barrier=true) AS SELECT p.* FROM public.publications p WHERE (SELECT live FROM public.authority);
    CREATE VIEW serve.screenplay_sessions WITH(security_barrier=true) AS SELECT snapshot_id,demo_id,recorded_at,map,active_players,entry_count,average_players,lines FROM public.fixture
      WHERE NOT hidden AND NOT withdrawn AND (SELECT live FROM public.authority);
    DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='sessions_reader') THEN CREATE ROLE sessions_reader; END IF; END $$;
    GRANT USAGE ON SCHEMA serve TO sessions_reader;
    GRANT SELECT ON serve.screenplay_publications,serve.screenplay_sessions TO sessions_reader;`);
  const pool=new pg.Pool({connectionString:url,options:'-c role=sessions_reader -c default_transaction_read_only=on -c statement_timeout=5000'});
  try {
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM serve.screenplay_sessions WHERE demo_id='empty'")).rows[0].n,1,
      'fixture exposes the empty row so the API must enforce entry_count > 0');
    const catalog=new PgSessionCatalog(pool);
    const pages=await Promise.all(Array.from({length:6},(_,i)=>catalog.list('17',{},i)));
    const all=pages.flatMap(page=>page.sessions);
    assert.equal(pages[0].total,108); assert.equal(pages[0].sessions.length,20); assert.equal(pages[5].sessions.length,8);
    assert.equal(new Set(all.map(s=>s.demo_id)).size,108);
    assert.equal(all.find(s=>s.demo_id==='event-only')?.active_players,2);
    assert.equal(all.find(s=>s.demo_id==='chat-only')?.active_players,1);
    assert.deepEqual([all.find(s=>s.demo_id==='event-only')?.average_players,all.find(s=>s.demo_id==='event-only')?.lines],[2,0]);
    assert.deepEqual([all.find(s=>s.demo_id==='chat-only')?.average_players,all.find(s=>s.demo_id==='chat-only')?.lines],[null,3]);
    assert.ok(pages.every(page=>page.players_scale===22),'every page shares the publication-wide scale; hidden rows do not count');
    const january=await catalog.list('17',{from:'2026-01-01',to:'2026-01-01'},0);
    assert.equal(january.players_scale,22,'a date filter that excludes the busiest session keeps its scale');
    assert.equal(all.at(-1)?.recorded_at,null);
    assert.equal(all[0].demo_id,'demo-103');
    for(const hidden of ['excluded','withdrawn','empty','other-snapshot']) assert.equal(all.some(s=>s.demo_id===hidden),false);
    const sameTime=all.filter(s=>['chat-only','event-only','demo-24'].includes(s.demo_id));
    assert.deepEqual(sameTime.map(s=>s.demo_id),['chat-only','demo-24','event-only']);
    assert.equal((await catalog.list('17',{from:'2026-01-01',to:'2026-01-01'},0)).total,24);
    assert.equal((await catalog.list('17',{from:'2026-01-01T08:00:00.000Z',to:'2026-01-02T07:00:00.000Z'},0)).total,25);
    assert.equal((await catalog.list('18',{},0)).total,0,'a sealed empty full publication is valid');
    for(const snapshot of ['19','20']) await assert.rejects(catalog.list(snapshot,{},0),{statusCode:503},'partial or absent publication is unavailable');
    await admin.query("INSERT INTO public.publications(snapshot_id,build_scope) VALUES (17,'{\"kind\":\"snapshot\"}')");
    await assert.rejects(catalog.list('17',{},0),{statusCode:503},'ambiguous full publications fail closed');
    await admin.query("DELETE FROM public.publications WHERE snapshot_id=17; INSERT INTO public.publications(snapshot_id,build_scope,schema_version) VALUES (17,'{\"kind\":\"snapshot\"}',2)");
    await assert.rejects(catalog.list('17',{},0),{statusCode:503},'wrong publication schema fails closed');
    await admin.query('UPDATE public.publications SET schema_version=1 WHERE snapshot_id=17');
    await admin.query("UPDATE public.fixture SET hidden=true WHERE demo_id='event-only'");
    assert.equal((await catalog.list('17',{},0)).total,107,'current filtered projection changes every read');
    await admin.query('UPDATE public.authority SET live=false');
    await assert.rejects(catalog.list('17',{},0),{statusCode:503},'superseded policy cannot return stale sessions');
    await admin.query('UPDATE public.authority SET live=true');
    await pool.query('SELECT * FROM public.fixture').then(()=>assert.fail('raw metadata readable'),error=>assert.equal(error.code,'42501'));
    await admin.query('REVOKE SELECT ON serve.screenplay_sessions FROM sessions_reader');
    await assert.rejects(catalog.list('17',{},0),{statusCode:503});
    await admin.query('GRANT SELECT ON serve.screenplay_sessions TO sessions_reader; DROP VIEW serve.screenplay_sessions');
    await assert.rejects(catalog.list('17',{},0),{statusCode:503});
  } finally {await pool.end();await admin.end();}
});
test('Postgres demo authority: only a session of the one current full publication, re-read on every request', {skip:!url}, async()=>{
  // PgDemoCatalog.session is the demo routes' authority predicate.
  const admin=new pg.Pool({connectionString:url});
  const listed='a'.repeat(64), blocked='b'.repeat(64), empty='c'.repeat(64), elsewhere='d'.repeat(64);
  await admin.query(`DROP SCHEMA IF EXISTS serve CASCADE; DROP TABLE IF EXISTS public.authority,public.publications,public.fixture CASCADE;
    CREATE SCHEMA serve;
    CREATE TABLE public.authority(live boolean); INSERT INTO public.authority VALUES(true);
    CREATE TABLE public.publications(snapshot_id bigint,build_scope jsonb,schema_version integer DEFAULT 1);
    INSERT INTO public.publications(snapshot_id,build_scope) VALUES (17,'{"kind":"snapshot"}'),(19,'{"kind":"demo"}');
    CREATE TABLE public.fixture(snapshot_id bigint,demo_id text,recorded_at timestamptz,map text,active_players int,entry_count bigint,average_players int,lines bigint,blocked boolean);
    INSERT INTO public.fixture VALUES (17,'${listed}','2026-01-02 03:04:05 UTC','cp_synthetic',2,5,2,1,false),
      (17,'${blocked}','2026-01-02 UTC','cp_synthetic',2,5,2,1,false),(17,'${empty}','2026-01-02 UTC','cp_synthetic',2,0,2,0,false),
      (19,'${elsewhere}','2026-01-02 UTC','cp_synthetic',2,5,2,1,false);
    CREATE VIEW serve.screenplay_publications WITH(security_barrier=true) AS SELECT p.* FROM public.publications p WHERE (SELECT live FROM public.authority);
    CREATE VIEW serve.screenplay_sessions WITH(security_barrier=true) AS SELECT snapshot_id,demo_id,recorded_at,map,active_players,entry_count,average_players,lines FROM public.fixture
      WHERE NOT blocked AND (SELECT live FROM public.authority);
    DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='sessions_reader') THEN CREATE ROLE sessions_reader; END IF; END $$;
    GRANT USAGE ON SCHEMA serve TO sessions_reader;
    GRANT SELECT ON serve.screenplay_publications,serve.screenplay_sessions TO sessions_reader;`);
  const pool=new pg.Pool({connectionString:url,options:'-c role=sessions_reader -c default_transaction_read_only=on -c statement_timeout=5000'});
  try {
    const catalog=new PgDemoCatalog(pool);
    const session=await catalog.session('17',listed);
    assert.deepEqual({...session,recorded_at:new Date(session!.recorded_at!).toISOString()},{demo_id:listed,recorded_at:'2026-01-02T03:04:05.000Z',map:'cp_synthetic'});
    assert.equal(await catalog.session('17',empty),undefined,'a session without entries is not listed, so not watchable');
    assert.equal(await catalog.session('17',elsewhere),undefined,'another snapshot');
    assert.equal(await catalog.session('17','e'.repeat(64)),undefined,'never published');
    await admin.query(`UPDATE public.fixture SET blocked=true WHERE demo_id='${blocked}'`);
    assert.equal(await catalog.session('17',blocked),undefined,'a block applied by the receiver removes it on the next read');
    await assert.rejects(catalog.session('19',elsewhere),{statusCode:503},'a demo-scope publication is not the full one');
    await admin.query('UPDATE public.authority SET live=false');
    await assert.rejects(catalog.session('17',listed),{statusCode:503},'a superseded policy serves nothing');
    await admin.query('UPDATE public.authority SET live=true');
    await admin.query('REVOKE SELECT ON serve.screenplay_sessions FROM sessions_reader');
    await assert.rejects(catalog.session('17',listed),{statusCode:503},'missing grants fail closed');
  } finally {await pool.end();await admin.end();}
});

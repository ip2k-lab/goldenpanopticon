import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import pg from 'pg';
import {directoryObservations,publishedPlayerDirectory} from '../src/player-directory.js';
import {DIRECTORY_MAX_BYTES,directoryFailure,generateDirectory,installDirectory,validateDirectory,type DirectoryInventory,type DirectoryPayload} from '../src/player-directory-publish.js';
import {PgCatalog} from '../src/catalog.js';
import {PgRemixCatalog} from '../src/remix-catalog.js';
import {playerObservations,queryPlayerDirectory} from '../src/player-presence.js';
import {ensureSharedRoles} from './shared-roles.js';
const url=process.env.PROFILE_TEST_DATABASE_URL;
const voice='76561197960265729',silent='76561197960265730';
const a='a'.repeat(64),b='b'.repeat(64),c='c'.repeat(64),empty='e'.repeat(64),dump='d'.repeat(64);
const encode=(p:DirectoryPayload)=>Buffer.from(JSON.stringify(p)+'\n');
const sha=(body:Buffer)=>createHash('sha256').update(body).digest('hex');
test('directory capture and atomic import preserve source counts, current authority and aliases',{skip:!url},async()=>{
 const root=new pg.Pool({connectionString:url});
 const name='directory_'+randomBytes(6).toString('hex'),role=name+'_reader';
 await ensureSharedRoles(root,'tf2_api','tf2_db_owner');
 await root.query(`CREATE DATABASE ${name}`);
 const target=new URL(url!);target.pathname='/'+name;
 const admin=new pg.Pool({connectionString:target.toString()});
 const sourceAdmin=new pg.Pool({connectionString:target.toString(),max:1});let reader:pg.Pool|undefined;
 try{
  await admin.query(`GRANT CREATE ON DATABASE ${name} TO tf2_db_owner;
   CREATE SCHEMA catalog AUTHORIZATION tf2_db_owner;CREATE SCHEMA origin_base AUTHORIZATION tf2_db_owner;
   CREATE SCHEMA serve AUTHORIZATION tf2_db_owner;
   CREATE TABLE public.authority(live boolean,expires_at timestamptz);INSERT INTO public.authority VALUES(true,clock_timestamp()+interval '1hour');
   CREATE TABLE public.clips(snapshot_id bigint,demo_id text,steam_id text,map text,recorded_at timestamptz,speaker_name text,speaker_first_seen_handle text,speaker_first_seen_steam_id text,source_ordinal bigint,clip_id text,audio_bytes bigint NOT NULL DEFAULT 100);
   CREATE TABLE public.roster(snapshot_id bigint,demo_id text,steam_id text,first_seen_handle text);
   CREATE TABLE public.excluded(steam_id text);
   CREATE TABLE public.publications(publication_id text,snapshot_id bigint,build_scope jsonb,authority_sha256 text);
   CREATE TABLE public.demos(publication_id text,variant int,demo_id text);
   CREATE VIEW serve.clips WITH(security_barrier=true) AS SELECT c.* FROM public.clips c WHERE NOT EXISTS(SELECT FROM public.excluded) OR (c.steam_id IS NOT NULL AND NOT EXISTS(SELECT FROM public.excluded e WHERE e.steam_id=c.steam_id));
   CREATE VIEW serve.session_roster WITH(security_barrier=true) AS SELECT r.* FROM public.roster r WHERE NOT EXISTS(SELECT FROM public.excluded e WHERE e.steam_id=r.steam_id) AND (r.demo_id='${c}' OR EXISTS(SELECT FROM serve.clips v WHERE v.snapshot_id=r.snapshot_id AND v.demo_id=r.demo_id));
   CREATE VIEW serve.player_events AS SELECT 17::bigint snapshot_id,'${c}'::text demo_id;
   CREATE VIEW serve.gameplay_events AS SELECT 17::bigint snapshot_id,''::text demo_id WHERE false;
   CREATE VIEW serve.player_chat AS SELECT * FROM serve.gameplay_events;
   CREATE VIEW serve.policy AS SELECT 7::bigint epoch;
   CREATE VIEW serve.snapshots AS SELECT 17::bigint snapshot_id FROM public.authority WHERE live AND expires_at>clock_timestamp();
   CREATE VIEW serve.screenplay_current_authority WITH(security_barrier=true) AS SELECT '${dump}'::text dump_sha256,
    encode(sha256(convert_to(jsonb_build_array('screenplay-authority-v2','${dump}'::text,
     (SELECT coalesce(jsonb_agg(steam_id ORDER BY steam_id),'[]'::jsonb) FROM public.excluded),
     '[]'::jsonb,'[]'::jsonb,jsonb_build_array('17'::text,NULL))::text,'UTF8')),'hex') authority_sha256
    FROM public.authority WHERE live AND expires_at>clock_timestamp();
   CREATE VIEW serve.screenplay_publications WITH(security_barrier=true) AS SELECT p.* FROM public.publications p
    JOIN serve.screenplay_current_authority a USING(authority_sha256) WHERE has_table_privilege('tf2_api','serve.screenplay_publications','SELECT');
   CREATE VIEW serve.screenplay_demos WITH(security_barrier=true) AS SELECT d.* FROM public.demos d JOIN serve.screenplay_publications p USING(publication_id);
   INSERT INTO public.publications SELECT 'local-publication',17,'{"kind":"snapshot"}',authority_sha256 FROM serve.screenplay_current_authority;
   INSERT INTO public.demos SELECT 'local-publication',0,d FROM unnest(ARRAY['${a}','${b}','${c}']) d;
   CREATE ROLE ${role};GRANT USAGE ON SCHEMA serve TO ${role},tf2_api;GRANT SELECT ON ALL TABLES IN SCHEMA serve TO ${role},tf2_api,tf2_db_owner;
   INSERT INTO public.clips VALUES
    (17,'${a}','${voice}','map','2026-01-01T00:00:00.000002Z','Second','First','${voice}',2,'v2'),
    (17,'${b}','${voice}','map','2026-01-01T00:00:00.000001Z','Earlier alias','Earliest','${voice}',1,'v1'),
    (17,'${b}','${voice}','map','2026-01-01T00:00:00.000001Z','Earlier alias','Earliest','${voice}',3,'v3'),
    (17,'${b}','${voice}','map','2026-01-02T00:00:00Z','Wide ordinal','Earliest','${voice}',9007199254740993,'v4'),
    (17,'${b}','${voice}','map','2026-01-02T00:00:00Z','Lower wide ordinal','Earliest','${voice}',9007199254740992,'zz');
   INSERT INTO public.clips VALUES (17,'${b}',NULL,'map','2026-01-02T00:00:00Z','Unknown','Unknown',NULL,4,'unknown',11);
   INSERT INTO public.roster VALUES(17,'${a}','${voice}','First'),(17,'${b}','${voice}','Earliest'),
    (17,'${a}','${silent}','Silent%_\\name'),(17,'${b}','${silent}','Other alias'),(17,'${c}','${silent}','Event alias');`);
  reader=new pg.Pool({connectionString:target.toString(),options:`-c role=${role} -c default_transaction_read_only=on -c statement_timeout=5000`});
  async function capture(boundDump=dump){
   const holder=await admin.connect();
   try{
    await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const exported=(await holder.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot;
    const excluded=(await holder.query('SELECT steam_id FROM public.excluded ORDER BY steam_id')).rows.map(r=>r.steam_id);
    const inventory:DirectoryInventory={snapshot_id:'17',policy_epoch:'7',candidates:[a,b,c,empty],policy_inputs:{excluded,blocked:[],bindings:[],snapshot:['17',null]}};
    const source={connect:async()=>{const db=await sourceAdmin.connect();await db.query('SET SESSION AUTHORIZATION tf2_api');return db}} as pg.Pool;
    const result=await generateDirectory(source,inventory,exported,boundDump);assert.equal(result.dump_sha256,null);
    await holder.query('COMMIT');return {...result,dump_sha256:dump};
   }finally{await holder.query('ROLLBACK');holder.release()}
  }
  async function install(p:DirectoryPayload){const body=encode(p);return installDirectory(admin,body,sha(body))}
  async function reference(){return (await queryPlayerDirectory(reader!,`${playerObservations(false)}
    SELECT steam_id AS steamid,name,clip_count FROM (
     SELECT DISTINCT ON(steam_id) steam_id,first_name AS name,(sum(clip_count) OVER(PARTITION BY steam_id))::int AS clip_count
     FROM observations WHERE steam_id IS NOT NULL ORDER BY steam_id,recorded_at ASC NULLS LAST,demo_id,ordinal,tie
    ) p ORDER BY lower(name),steam_id`,['17'])).rows}
  await assert.rejects(capture('f'.repeat(64)),/Source directory authority mismatch/,'retained source validates semantic authority in its exported snapshot');
  const payload=await capture();assert.deepEqual(payload.search_summary,{count:6,bytes:511},'unidentified visible recording contributes to exact totals');assert.deepEqual(payload.demos,[a,b,c],'empty candidate omitted; silent native demo retained');
  await admin.query(`UPDATE public.publications SET build_scope='{"kind":"demo"}'`);
  assert.deepEqual(await capture(),payload,'retained source need not carry the full target publication');
  await admin.query(`UPDATE public.publications SET build_scope='{"kind":"snapshot"}'`);
  assert.equal(payload.players[0].profile.latest_name,'Wide ordinal','bigint last ordinal wins before clip identity');
  assert.equal(payload.players[0].profile.first_seen.recorded_at,'2026-01-01T00:00:00.000001+00:00');
  const expected=await reference();
  async function rawSummary(){return (await admin.query('SELECT count(*)::integer AS count,coalesce(sum(audio_bytes),0)::float8 AS bytes FROM serve.clips WHERE snapshot_id=17')).rows[0]}
  assert.deepEqual(payload.search_summary,await rawSummary());
  const receipt=await install(payload);assert.equal(receipt.players,2);assert.equal(receipt.demos,3);
  async function checkOwnerAndRepairAccess(){
   assert.deepEqual((await admin.query("SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid IN('origin_private.player_directory'::regclass,'serve.player_directory'::regclass)")).rows.map(r=>r.owner),['tf2_db_owner','tf2_db_owner']);
   // Exact schema-wide revoke that failed in normal receiver private_access_sql.
   const owner=await admin.connect();try{
    await owner.query('BEGIN; SET LOCAL ROLE tf2_db_owner');
    await owner.query('REVOKE ALL ON ALL TABLES IN SCHEMA catalog,origin_base,origin_private FROM PUBLIC,tf2_api');
    await owner.query('REVOKE ALL ON serve.player_directory FROM PUBLIC; GRANT SELECT ON serve.player_directory TO tf2_api');
    await owner.query('COMMIT');
   }finally{await owner.query('ROLLBACK');owner.release()}
   const access=(await admin.query("SELECT has_table_privilege('tf2_api','origin_private.player_directory','SELECT') AS raw,has_table_privilege('tf2_api','serve.player_directory','SELECT') AS visible,'security_barrier=true'=ANY(reloptions) AS barrier FROM pg_class WHERE oid='serve.player_directory'::regclass")).rows[0];
   assert.deepEqual(access,{raw:false,visible:true,barrier:true});
  }
  await checkOwnerAndRepairAccess();
  await admin.query('ALTER TABLE origin_private.player_directory OWNER TO postgres; ALTER VIEW serve.player_directory OWNER TO postgres');
  await install(payload);await checkOwnerAndRepairAccess();
  await admin.query(`GRANT SELECT ON serve.player_directory TO ${role};REVOKE SELECT ON serve.clips,serve.session_roster FROM ${role}`);
  const catalog=new PgRemixCatalog(reader);
  const search=new PgCatalog(reader);
  assert.deepEqual(await search.summary('17',{}),await rawSummary(),'metadata read succeeds without source clips grant');
  await assert.rejects(search.summary('18',{}),/unavailable/);
  for(const bad of [{count:-1,bytes:0},{count:1,bytes:Number.MAX_SAFE_INTEGER+1}])await assert.rejects(install({...payload,search_summary:bad}),/Invalid search summary/);
  const all=await catalog.speakers('17','',100,'directory');assert.deepEqual(all,expected);
  assert.deepEqual(all,[{steamid:voice,name:'Earliest',clip_count:5},{steamid:silent,name:'Other alias',clip_count:0}]);
  for(const q of ['Second','Earlier alias','First',voice])assert.deepEqual(await catalog.speakers('17',q,100,'directory'),[all[0]]);
  for(const q of ['Event alias','Silent%_\\name',silent])assert.deepEqual(await catalog.speakers('17',q,100,'directory'),[all[1]]);
  assert.deepEqual(await catalog.speakers('17','Silent_',100,'directory'),[],'wildcards literal');
  assert.deepEqual(await catalog.speakers('17','',1,'directory',1),[all[1]]);
  await assert.rejects(publishedPlayerDirectory(reader,'18','',100,0),/unavailable/);
  const before=(await admin.query('SELECT xmin::text FROM origin_private.player_directory')).rows[0].xmin;
  const activeReader=await reader.connect();
  try{
   await activeReader.query('BEGIN READ ONLY');await activeReader.query('SELECT count(*) FROM serve.player_directory');
   // Keep the reader's AccessShare lock while another connection retries.
   // Any CREATE OR REPLACE VIEW/GRANT would block and hit the five-second cap.
   await install(payload);
   assert.equal((await admin.query('SELECT xmin::text FROM origin_private.player_directory')).rows[0].xmin,before,'same inventory retry does not rewrite data');
  }finally{await activeReader.query('ROLLBACK');activeReader.release()}
  // Existing singleton moves to the current projection once, atomically.
  await admin.query('DROP VIEW serve.player_directory; ALTER TABLE origin_private.player_directory DROP COLUMN search_summary');
  await admin.query(`CREATE VIEW serve.player_directory WITH(security_barrier=true) AS SELECT d.publication_id,p.snapshot_id,d.players FROM origin_private.player_directory d JOIN serve.screenplay_publications p USING(publication_id); ALTER VIEW serve.player_directory OWNER TO tf2_db_owner`);
  await assert.rejects(install({...payload,dump_sha256:'f'.repeat(64)}));
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid='origin_private.player_directory'::regclass AND attname='search_summary' AND NOT attisdropped")).rows[0].n,0,'failed binding rolls back schema addition');
  await install(payload);await checkOwnerAndRepairAccess();
  await admin.query(`GRANT SELECT ON serve.player_directory TO ${role}`);
  assert.deepEqual(await search.summary('17',{}),await rawSummary());
  await admin.query('DROP VIEW serve.player_directory');await assert.rejects(install(payload),/Partial directory schema/);
  await admin.query(`CREATE VIEW serve.player_directory WITH(security_barrier=true) AS SELECT d.publication_id,p.snapshot_id,d.players,d.search_summary FROM origin_private.player_directory d JOIN serve.screenplay_publications p USING(publication_id) WHERE d.singleton AND p.build_scope->>'kind'='snapshot';GRANT SELECT ON serve.player_directory TO tf2_api,${role}`);
  for(const invalid of [{...payload,dump_sha256:'f'.repeat(64)},{...payload,demos:[a,b]},{...payload,snapshot_id:'18',policy_inputs:{...payload.policy_inputs,snapshot:['18',null]}}])await assert.rejects(install(invalid as DirectoryPayload));
  for(const bad of [undefined,{...payload.players[0].profile,clip_count:999},{...payload.players[0].profile,first_seen:{...payload.players[0].profile.first_seen,demo_id:empty}}]){
   await assert.rejects(install({...payload,players:[{...payload.players[0],profile:bad},payload.players[1]]} as DirectoryPayload),'invalid current profile metadata is rejected before installation');
  }
  await assert.rejects(installDirectory(admin,encode(payload),'0'.repeat(64)),/digest mismatch/);
  await assert.rejects(install({...payload,policy_inputs:{...payload.policy_inputs,bindings:[['1'.repeat(64),'2'.repeat(64),'1',true]]}}),/mismatch/);
  await assert.rejects(install({...payload,policy_inputs:{...payload.policy_inputs,snapshot:['17','2027-01-01T00:00:00.000000Z']}}),/mismatch/);
  assert.deepEqual(await catalog.speakers('17','',100,'directory'),all,'rejected intake preserves selected directory');
  await admin.query(`UPDATE public.publications SET build_scope='{"kind":"demo"}'`);await assert.rejects(catalog.speakers('17','',100,'directory'),/unavailable/);
  await admin.query(`UPDATE public.publications SET build_scope='{"kind":"snapshot"}';UPDATE public.authority SET expires_at=clock_timestamp()-interval '1second'`);
  await assert.rejects(catalog.speakers('17','',100,'directory'),/unavailable/,'expired lease hides already-installed aliases');
  await assert.rejects(search.summary('17',{}),/unavailable/,'expired lease hides totals');
  await admin.query("UPDATE public.authority SET expires_at=clock_timestamp()+interval '1hour'");assert.deepEqual(await catalog.speakers('17','',100,'directory'),all,'equivalent renewal preserves stable publication');
  await admin.query(`INSERT INTO public.excluded VALUES('${voice}')`);
  await assert.rejects(catalog.speakers('17','',100,'directory'),/unavailable/,'later exclusion immediately hides stale directory');
  await assert.rejects(search.summary('17',{}),/unavailable/,'later exclusion hides stale totals');
  await assert.rejects(install(payload),'stale policy cannot reinstall');
  await admin.query(`UPDATE public.publications SET publication_id='tightened',authority_sha256=(SELECT authority_sha256 FROM serve.screenplay_current_authority);UPDATE public.demos SET publication_id='tightened';DELETE FROM public.demos WHERE demo_id<>'${c}';GRANT SELECT ON serve.clips,serve.session_roster TO ${role}`);
  await assert.rejects(catalog.speakers('17','',100,'directory'),/unavailable/,'new parent requires its own directory');
  const regenerated=await capture();await install(regenerated);
  assert.deepEqual(await catalog.speakers('17','',100,'directory'),await reference());assert.equal(regenerated.players.length,1);
  assert.deepEqual(await search.summary('17',{}),{count:0,bytes:0},'empty visible clip population has exact zero totals');
  assert.deepEqual(regenerated.search_summary,await rawSummary());
  await admin.query(`DELETE FROM public.excluded;UPDATE public.publications SET publication_id='loosened',authority_sha256=(SELECT authority_sha256 FROM serve.screenplay_current_authority);UPDATE public.demos SET publication_id='loosened';INSERT INTO public.demos VALUES('loosened',0,'${a}'),('loosened',0,'${b}')`);
  await install(await capture());assert.deepEqual(await catalog.speakers('17','',100,'directory'),all);
  await admin.query(`REVOKE SELECT ON serve.player_directory FROM ${role}`);await assert.rejects(catalog.speakers('17','',100,'directory'),/permission denied/);
  await admin.query('REVOKE SELECT ON serve.screenplay_publications FROM tf2_api');await assert.rejects(install(payload),/permission denied/);
  await admin.query(`GRANT SELECT ON serve.player_directory TO ${role}`);await assert.rejects(catalog.speakers('17','',100,'directory'),/unavailable/,'parent grant revocation also hides already-installed directory');
 }finally{
  await reader?.end();await sourceAdmin.end();await admin.end();await root.query(`DROP DATABASE ${name}`);await root.query(`DROP ROLE IF EXISTS ${role}`);await root.end();
 }
});
// Regression for the 2026-12-11 catalog freeze: the summed observations of the
// visible demos passed 16 MiB while the aggregated payload stayed well under it.
const demoCount=28,clipsPerDemo=2000;
test('directory generation accepts observations above the payload bound when the payload fits',{skip:!url},async()=>{
 const root=new pg.Pool({connectionString:url});
 const name='directory_bound_'+randomBytes(6).toString('hex');
 await ensureSharedRoles(root,'tf2_api');
 await root.query(`CREATE DATABASE ${name}`);
 const target=new URL(url!);target.pathname='/'+name;
 const admin=new pg.Pool({connectionString:target.toString()});
 const sourceAdmin=new pg.Pool({connectionString:target.toString(),max:1});
 try{
  await admin.query(`CREATE SCHEMA serve;
   CREATE TABLE public.clips(snapshot_id bigint,demo_id text,steam_id text,map text,recorded_at timestamptz,speaker_name text,speaker_first_seen_handle text,speaker_first_seen_steam_id text,source_ordinal bigint,clip_id text,audio_bytes bigint NOT NULL DEFAULT 100);
   CREATE TABLE public.roster(snapshot_id bigint,demo_id text,steam_id text,first_seen_handle text);
   CREATE VIEW serve.clips AS SELECT * FROM public.clips;
   CREATE VIEW serve.session_roster AS SELECT * FROM public.roster;
   CREATE VIEW serve.player_events AS SELECT 17::bigint snapshot_id,''::text demo_id WHERE false;
   CREATE VIEW serve.gameplay_events AS SELECT * FROM serve.player_events;
   CREATE VIEW serve.player_chat AS SELECT * FROM serve.player_events;
   CREATE VIEW serve.policy AS SELECT 7::bigint epoch;
   CREATE VIEW serve.snapshots AS SELECT 17::bigint snapshot_id;
   GRANT USAGE ON SCHEMA serve TO tf2_api;GRANT SELECT ON ALL TABLES IN SCHEMA serve TO tf2_api;
   -- One player per demo, one observation per clip (distinct recorded_at), each
   -- demo under the 1 MiB per-demo bound, the sum over DIRECTORY_MAX_BYTES.
   INSERT INTO public.clips(snapshot_id,demo_id,steam_id,map,recorded_at,speaker_name,speaker_first_seen_handle,speaker_first_seen_steam_id,source_ordinal,clip_id)
    SELECT 17,encode(sha256(convert_to('demo'||d,'UTF8')),'hex'),'${voice}','map',
     timestamptz '2026-01-01T00:00:00Z'+d*interval '1 day'+c*interval '1 microsecond','Name','First','${voice}',c,
     encode(sha256(convert_to(d||'-'||c,'UTF8')),'hex')
    FROM generate_series(1,${demoCount}) d,generate_series(1,${clipsPerDemo}) c;`);
  const candidates=(await admin.query('SELECT demo_id FROM public.clips GROUP BY demo_id ORDER BY demo_id COLLATE "C"')).rows.map(r=>r.demo_id as string);
  let observationBytes=0;
  for(const demo of candidates)observationBytes+=Buffer.byteLength(JSON.stringify({demo_id:demo,observations:await directoryObservations(admin,'17',demo,[])}));
  assert.ok(observationBytes>DIRECTORY_MAX_BYTES,`fixture observations ${observationBytes} B must exceed the payload bound`);
  const holder=await admin.connect();
  try{
   await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const exported=(await holder.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot;
   const inventory:DirectoryInventory={snapshot_id:'17',policy_epoch:'7',candidates,policy_inputs:{excluded:[],blocked:[],bindings:[],snapshot:['17',null]}};
   const source={connect:async()=>{const db=await sourceAdmin.connect();await db.query('SET SESSION AUTHORIZATION tf2_api');return db}} as pg.Pool;
   const result=await generateDirectory(source,inventory,exported);
   const bound={...result,dump_sha256:'d'.repeat(64)};validateDirectory(bound);
   assert.ok(Buffer.byteLength(JSON.stringify(bound))<DIRECTORY_MAX_BYTES);
   assert.deepEqual(result.demos,candidates);
   assert.equal(result.players.length,1);
   assert.equal(result.players[0].clip_count,demoCount*clipsPerDemo);
   assert.equal(result.players[0].profile.session_count,demoCount);
   assert.deepEqual(result.search_summary,{count:demoCount*clipsPerDemo,bytes:demoCount*clipsPerDemo*100});
   // The observation bound still fails closed: one byte under this fixture's
   // summed observations refuses with the production observation_bound.
   let failure:unknown;
   try{await generateDirectory(source,inventory,exported,undefined,observationBytes-1)}catch(error){failure=error}
   assert.deepEqual(directoryFailure(failure,'generate'),{error:'player_directory_failed',stage:'generate',invariant:'observation_bound'});
   assert.deepEqual(await generateDirectory(source,inventory,exported,undefined,observationBytes),result);
  }finally{await holder.query('ROLLBACK');holder.release()}
 }finally{
  await sourceAdmin.end();await admin.end();await root.query(`DROP DATABASE ${name}`);await root.end();
 }
});

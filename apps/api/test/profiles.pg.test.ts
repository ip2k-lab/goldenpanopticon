import {syntheticFixtureAuthority} from './synthetic-fixture-authority.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import Fastify from 'fastify';
import {PgProfileCatalog,registerProfiles,steamProfileUrl} from '../src/profiles.js';
import {playerObservations} from '../src/player-presence.js';
import {directoryObservations} from '../src/player-directory.js';
import {aggregateDirectory} from '../src/player-directory-publish.js';
const url=process.env.PROFILE_TEST_DATABASE_URL;
const voice='76561197960265729',silent='76561197960265730',hidden='76561197960265731',missing='76561197960265732',undated='76561197960265733',micro='76561197960265734';

test('published profiles preserve source semantics, paging and current authority without source scans',{skip:!url},async()=>{
 const admin=new pg.Pool({connectionString:url});
 await admin.query(`CREATE SCHEMA serve;
  CREATE TABLE public.policy(epoch bigint);INSERT INTO public.policy VALUES(0);
  CREATE TABLE public.snapshots(snapshot_id bigint,expires_at timestamptz);INSERT INTO public.snapshots VALUES(17,NULL),(16,NULL);
  CREATE TABLE public.exclusions(steam_id text PRIMARY KEY);
  CREATE TABLE public.clips(snapshot_id bigint,demo_id text,steam_id text,speaker_name text,speaker_first_seen_handle text,speaker_first_seen_steam_id text,recorded_at timestamptz,map text,source_ordinal bigint,clip_id text);
  CREATE TABLE public.roster(snapshot_id bigint,demo_id text,steam_id text,first_seen_handle text);
  CREATE TABLE public.profile_publication(enabled boolean,scope text);INSERT INTO public.profile_publication VALUES(true,'snapshot');
  CREATE TABLE public.profile_metadata(players jsonb,excluded jsonb);
  CREATE TABLE public.profile_demos(demo_id text,variant smallint,credits jsonb,excluded jsonb);
  CREATE VIEW serve.policy AS SELECT * FROM public.policy;
  CREATE VIEW serve.snapshots AS SELECT * FROM public.snapshots WHERE expires_at IS NULL OR expires_at>clock_timestamp();
  CREATE VIEW serve.clips WITH(security_barrier=true) AS SELECT c.* FROM public.clips c WHERE NOT EXISTS(SELECT FROM public.exclusions e WHERE e.steam_id=c.steam_id);
  CREATE VIEW serve.session_roster WITH(security_barrier=true) AS SELECT r.* FROM public.roster r WHERE NOT EXISTS(SELECT FROM public.exclusions e WHERE e.steam_id=r.steam_id)
   AND EXISTS(SELECT FROM serve.clips c WHERE c.snapshot_id=r.snapshot_id AND c.demo_id=r.demo_id);
  CREATE VIEW serve.screenplay_publications WITH(security_barrier=true) AS SELECT 'synthetic-publication'::text publication_id,s.snapshot_id,jsonb_build_object('kind',p.scope) build_scope
   FROM public.profile_publication p JOIN serve.snapshots s ON s.snapshot_id=17 WHERE p.enabled;
  CREATE VIEW serve.player_directory WITH(security_barrier=true) AS SELECT p.publication_id,p.snapshot_id,m.players
   FROM public.profile_metadata m CROSS JOIN serve.screenplay_publications p WHERE p.build_scope->>'kind'='snapshot'
   AND m.excluded=(SELECT coalesce(jsonb_agg(steam_id ORDER BY steam_id),'[]'::jsonb) FROM public.exclusions);
  CREATE VIEW serve.screenplay_demos WITH(security_barrier=true) AS SELECT p.publication_id,d.variant,d.demo_id,d.credits
   FROM public.profile_demos d CROSS JOIN serve.screenplay_publications p
   WHERE d.excluded=(SELECT coalesce(jsonb_agg(steam_id ORDER BY steam_id),'[]'::jsonb) FROM public.exclusions);
  INSERT INTO public.clips VALUES
   (17,'demo-a','${voice}','Voice alias','Original voice','${voice}','2026-01-02 UTC','map-a',1,'a'),
   (17,'demo-b','${voice}','Tie a','Original voice','${voice}','2026-02-02 UTC','map-b',2,'tie-a'),
   (17,'demo-b','${voice}','Tie z','Original voice','${voice}','2026-02-02 UTC','map-b',2,'tie-z'),
   (17,'demo-b','${voice}','','Original voice','${voice}','2026-03-02 UTC','map-b',3,'empty-name'),
   (17,'micro-a','${voice}','Micro voice','Original voice','${voice}','2026-01-05 00:00:00.000001 UTC','map-m',1,'micro-a'),
   (17,'micro-z','${voice}','Micro voice','Original voice','${voice}','2026-01-05 UTC','map-m',1,'micro-z'),
   (17,'undated','${voice}','Undated voice','Original voice','${voice}',NULL,'map-u',1,'undated'),
   (16,'old','${voice}','Historical','Historical','${voice}',NULL,'map-old',1,'old');
  INSERT INTO public.roster VALUES
   (17,'demo-a','${voice}','Original voice'),(17,'demo-b','${voice}','Newest roster'),
   (17,'demo-a','${silent}','Silent original'),(17,'demo-b','${silent}','Silent newest'),
   (17,'demo-a','${hidden}','Secret'),(17,'unpublished','${missing}','Unpublished'),
   (17,'undated','${undated}','Undated original'),(17,'micro-a','${micro}','Micro a'),(17,'micro-z','${micro}','Micro z');
  INSERT INTO public.exclusions VALUES('${hidden}');
  CREATE ROLE profile_reader;GRANT USAGE ON SCHEMA serve TO profile_reader;GRANT SELECT ON ALL TABLES IN SCHEMA serve TO profile_reader`);
 const pool=new pg.Pool({connectionString:url,options:'-c role=profile_reader -c default_transaction_read_only=on'});
 const queries:string[]=[];pool.on('connect',client=>{const query=client.query.bind(client);client.query=((...args:any[])=>{queries.push(String(args[0]));return(query as any)(...args)}) as typeof client.query});
 async function publish(){
  const demos=(await admin.query('SELECT DISTINCT demo_id FROM serve.session_roster WHERE snapshot_id=17 ORDER BY demo_id')).rows;
  const inputs=[];for(const {demo_id} of demos){const roster=(await admin.query('SELECT steam_id,first_seen_handle FROM serve.session_roster WHERE snapshot_id=17 AND demo_id=$1',[demo_id])).rows;inputs.push({demo_id,observations:await directoryObservations(admin,'17',demo_id,roster)})}
  const players=await aggregateDirectory(admin,inputs);
  await admin.query('TRUNCATE public.profile_metadata');
  await admin.query("INSERT INTO public.profile_metadata SELECT $1::jsonb,(SELECT coalesce(jsonb_agg(steam_id ORDER BY steam_id),'[]'::jsonb) FROM public.exclusions)",[JSON.stringify(players)]);
  // The screenplay builder copies each visible demo's roster into its credits cast; variant 1 is a decoy.
  await admin.query(`TRUNCATE public.profile_demos;INSERT INTO public.profile_demos
   SELECT demo_id,v,jsonb_build_object('cast',jsonb_agg(jsonb_build_object('steam_id',CASE WHEN v=0 THEN steam_id ELSE '${missing}' END,'name',first_seen_handle) ORDER BY steam_id)),
    (SELECT coalesce(jsonb_agg(steam_id ORDER BY steam_id),'[]'::jsonb) FROM public.exclusions)
   FROM serve.session_roster CROSS JOIN (VALUES(0::smallint),(1::smallint)) x(v) WHERE snapshot_id=17 GROUP BY demo_id,v`);
 }
 // Independent original live-view profile oracle, retained only in this test.
 async function reference(id:string,offset=0,aliasOffset=0){
  const {rows}=await pool.query(`${playerObservations(true)},
   aliases AS(SELECT name,sum(clip_count)::int clip_count,count(DISTINCT demo_id)::int session_count FROM observations GROUP BY name),
   sessions AS(SELECT demo_id,min(map) map,min(recorded_at) recorded_at,sum(clip_count)::int clip_count FROM observations GROUP BY demo_id)
   SELECT sum(clip_count)::int clip_count,count(DISTINCT demo_id)::int session_count,(SELECT count(*)::int FROM aliases) alias_count,
    (SELECT row_to_json(f) FROM(SELECT first_name name,first_steam_id steam_id,demo_id,recorded_at FROM observations ORDER BY recorded_at ASC NULLS LAST,demo_id,ordinal,tie LIMIT 1)f) first_seen,
    (SELECT name FROM observations WHERE recorded_at IS NOT NULL AND name<>'Unknown speaker' ORDER BY recorded_at DESC,demo_id DESC,last_ordinal DESC,last_tie DESC LIMIT 1) latest_name,
    (SELECT coalesce(json_agg(a),'[]'::json) FROM(SELECT * FROM aliases ORDER BY clip_count DESC,name LIMIT 26 OFFSET $3)a) aliases,
    (SELECT coalesce(json_agg(s),'[]'::json) FROM(SELECT * FROM sessions ORDER BY recorded_at DESC NULLS LAST,demo_id LIMIT 51 OFFSET $4)s) sessions
   FROM observations HAVING count(*)>0`,['17',id,aliasOffset,offset]);
  const row=rows[0];if(!row)return undefined;
  return {...row,steam_id:id,steam_url:steamProfileUrl(id),avatar_url:`/api/speakers/${id}/avatar`,snapshot:'17',
   first_seen:{...row.first_seen,basis:row.first_seen.recorded_at?'earliest_known_session':'session_date_unknown'},latest_name:row.latest_name||row.first_seen.name,
   alias_offset:aliasOffset,next_alias_offset:row.aliases.length>25?aliasOffset+25:null,aliases:row.aliases.slice(0,25),offset,next_offset:row.sessions.length>50?offset+50:null,
   sessions:row.sessions.slice(0,50).map((s:any)=>({...s,transcript_href:`#transcript?${new URLSearchParams({demoId:s.demo_id,highlightSteamId:id})}`}))};
 }
 try{
  await publish();const profiles=new PgProfileCatalog(pool,syntheticFixtureAuthority(pool));
  const ids=[voice,silent,hidden,missing,undated,micro];
  const expected=await Promise.all(ids.map(id=>reference(id)));
  queries.length=0;assert.deepEqual(await Promise.all(ids.map(id=>profiles.profile(id,0))),expected);
  assert.equal(queries.some(q=>q.includes('serve.clips')||q.includes('serve.session_roster')),false,'profile rendering never scans source views or probes their grants');
  assert.equal(expected[0]?.latest_name,'Tie z');assert.equal(expected[0]?.first_seen.name,'Original voice');
  assert.equal(expected[4]?.latest_name,'Undated original');assert.equal(expected[5]?.latest_name,'Micro a','PostgreSQL microsecond ordering survives publication');
  assert.equal(expected[1]?.clip_count,0);assert.equal(expected[1]?.sessions[0].map,'map-b');
  const app=Fastify();registerProfiles(app,profiles);try{assert.equal((await app.inject(`/api/speakers/${silent}`)).statusCode,200);assert.equal((await app.inject(`/api/speakers/${hidden}`)).statusCode,404)}finally{await app.close()}
  await assert.rejects(profiles.profile(voice,0,0,'16'),/snapshot expired/,'only the current published profile snapshot is served');
  // Avatar membership equals the live clips-or-roster oracle. A current publication answers without the roster view.
  const live=async(id:string)=>!!(await pool.query('SELECT 1 FROM serve.clips WHERE snapshot_id=17 AND steam_id=$1 UNION ALL SELECT 1 FROM serve.session_roster WHERE snapshot_id=17 AND steam_id=$1 LIMIT 1',[id])).rowCount;
  const oracle=await Promise.all(ids.map(live));assert.deepEqual(oracle,[true,true,false,false,true,true]);
  queries.length=0;assert.deepEqual(await Promise.all(ids.map(id=>profiles.exists(id))),oracle);
  assert.equal(queries.some(q=>q.includes('FROM serve.session_roster')),false,'a current publication answers roster membership');
  assert.ok(queries.some(q=>q.includes('FROM serve.screenplay_demos')));
  await admin.query(`INSERT INTO public.exclusions VALUES('${silent}')`);
  assert.equal(await profiles.exists(silent),false,'tightening hides the stale cast; no stale positive');
  await admin.query('DELETE FROM public.exclusions WHERE steam_id=$1',[silent]);
  await admin.query('UPDATE public.profile_publication SET enabled=false');
  queries.length=0;assert.deepEqual(await Promise.all(ids.map(id=>profiles.exists(id))),oracle,'without a publication the live views give the same answer');
  assert.ok(queries.some(q=>q.includes('FROM serve.session_roster')));
  await admin.query('UPDATE public.profile_publication SET enabled=true');
  await admin.query('REVOKE SELECT ON serve.screenplay_demos FROM profile_reader');
  queries.length=0;assert.deepEqual(await Promise.all(ids.map(id=>profiles.exists(id))),oracle,'a revoked publication grant falls back to the live views');
  assert.equal(queries.some(q=>q.includes('FROM serve.screenplay_demos')),false);
  await admin.query('GRANT SELECT ON serve.screenplay_demos TO profile_reader');
  await admin.query('REVOKE SELECT ON serve.screenplay_publications FROM profile_reader');
  assert.deepEqual(await Promise.all(ids.map(id=>profiles.exists(id))),oracle,'a revoked publication view grant falls back to the live views');
  await admin.query('GRANT SELECT ON serve.screenplay_publications TO profile_reader');
  await admin.query("UPDATE public.profile_publication SET scope='demo'");
  queries.length=0;assert.deepEqual(await Promise.all(ids.map(id=>profiles.exists(id))),oracle,'a demo-scoped publication never answers for the whole roster');
  assert.ok(queries.some(q=>q.includes('FROM serve.session_roster')));
  await admin.query("UPDATE public.profile_publication SET scope='snapshot';UPDATE public.snapshots SET expires_at=clock_timestamp() WHERE snapshot_id=17");
  const older=async(id:string)=>!!(await pool.query('SELECT 1 FROM serve.clips WHERE snapshot_id=16 AND steam_id=$1 UNION ALL SELECT 1 FROM serve.session_roster WHERE snapshot_id=16 AND steam_id=$1 LIMIT 1',[id])).rowCount;
  queries.length=0;assert.deepEqual(await Promise.all(ids.map(id=>profiles.exists(id))),await Promise.all(ids.map(older)),'a publication of another snapshot never answers');
  assert.ok(queries.some(q=>q.includes('FROM serve.session_roster')),'the older snapshot is answered by the live views');
  await admin.query('UPDATE public.snapshots SET expires_at=NULL WHERE snapshot_id=17');
  await admin.query(`INSERT INTO public.clips SELECT 17,'more-'||i,'${voice}','Additional','Additional','${voice}','2026-04-01 UTC','more-map',i,'more-'||i FROM generate_series(1,51)i;
   INSERT INTO public.roster SELECT 17,'more-'||i,'${silent}','Alias '||i FROM generate_series(1,51)i`);
  await publish();for(const id of[voice,silent])for(const [offset,aliasOffset]of[[0,0],[50,25],[0,50]])assert.deepEqual(await profiles.profile(id,offset,aliasOffset,'17'),await reference(id,offset,aliasOffset));
  const before=await profiles.profile(silent,0);assert.equal(before?.sessions.length,50);assert.equal(before?.aliases.length,25);
  await admin.query('REVOKE SELECT ON serve.clips,serve.session_roster FROM profile_reader');assert.deepEqual(await profiles.profile(silent,0),before,'source grants are unnecessary for published profile reads');
  await assert.rejects(pool.query('SELECT * FROM public.roster'),/permission denied/);
  await admin.query('UPDATE public.profile_publication SET enabled=false');await assert.rejects(profiles.profile(silent,0),/publication unavailable/);
  await admin.query("UPDATE public.profile_publication SET enabled=true,scope='demo'");await assert.rejects(profiles.profile(silent,0),/publication unavailable/);
  await admin.query("UPDATE public.profile_publication SET scope='snapshot';UPDATE public.snapshots SET expires_at=clock_timestamp() WHERE snapshot_id=17");await assert.rejects(profiles.profile(silent,0),/publication unavailable/);
  await admin.query('UPDATE public.snapshots SET expires_at=NULL WHERE snapshot_id=17');
  await admin.query(`INSERT INTO public.exclusions VALUES('${silent}')`);await assert.rejects(profiles.profile(silent,0),/publication unavailable/,'tightening hides all stale profile metadata immediately');
  await admin.query('DELETE FROM public.exclusions WHERE steam_id=$1',[silent]);assert.deepEqual(await profiles.profile(silent,0),before);
  await admin.query('REVOKE SELECT ON serve.player_directory FROM profile_reader');await assert.rejects(profiles.profile(silent,0),/permission denied/);
 }finally{
  await pool.end();await admin.query('DROP SCHEMA serve CASCADE;DROP TABLE public.profile_metadata,public.profile_demos,public.profile_publication,public.clips,public.roster,public.snapshots,public.exclusions,public.policy;DROP ROLE profile_reader');await admin.end();
 }
});

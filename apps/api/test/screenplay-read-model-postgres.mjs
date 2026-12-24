// Explicit disposable current-schema PG proof; not a default test-glob target.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const {Pool}=createRequire(process.env.API_PACKAGE??'/app/apps/api/package.json')('pg');
const {modelKeys,PgScreenplayReadModel}=await import('../dist/screenplay-read-model.js');
const {PgScreenplayProjectionCatalog}=await import('../dist/screenplay-read-model-catalog.js');
const {ActorRanker}=await import('../dist/screenplay-read-model-actors.js');
const {averagePlayers}=await import('../dist/screenplay-occupancy.js');
const {registerScreenplayRoutes}=await import('../dist/screenplay.js');
const {HttpError}=await import('../dist/catalog.js');
const Fastify=createRequire(process.env.API_PACKAGE??'/app/apps/api/package.json')('fastify');
process.env.SCREENPLAY_MANIFEST_SQL_FILE=process.env.MODEL_TEST_SCHEMA.replace(/021_screenplay_read_model.sql$/,'screenplay_manifest.sql');
const {projectionManifest}=await import('../dist/screenplay-read-model-manifest.js');
const admin=new Pool({connectionString:process.env.MODEL_TEST_ADMIN,max:1});
const pub='a'.repeat(64),actor='76561198000000000',other='76561198000000001';
const setup=await admin.connect();
try{
 await setup.query(`CREATE SCHEMA catalog;CREATE SCHEMA serve;CREATE TABLE catalog.migrations(version integer PRIMARY KEY);CREATE TABLE catalog.snapshots(snapshot_id bigint PRIMARY KEY,expires_at timestamptz);INSERT INTO catalog.snapshots VALUES(1,now()+interval '1 day');CREATE VIEW serve.snapshots AS SELECT * FROM catalog.snapshots WHERE expires_at>clock_timestamp();`);
 await setup.query(`CREATE TABLE catalog.revisions(revision_id bigint PRIMARY KEY,demo_id text,valid_from bigint,valid_to bigint,manifest jsonb);CREATE TABLE catalog.session_roster(revision_id bigint,steam_id text,first_seen_handle text);CREATE TABLE catalog.excluded_speakers(steam_id text);CREATE VIEW serve.clips AS SELECT 1::bigint AS snapshot_id,''::text AS demo_id WHERE false;CREATE VIEW serve.gameplay_events AS SELECT * FROM serve.clips;CREATE VIEW serve.player_events AS SELECT * FROM serve.clips;CREATE VIEW serve.player_chat AS SELECT * FROM serve.clips;`);
 await setup.query(`CREATE TABLE catalog.gameplay_revisions(demo_id text,valid_from bigint,valid_to bigint);CREATE TABLE catalog.player_event_revisions(demo_id text,valid_from bigint,valid_to bigint);CREATE TABLE catalog.player_chat_revisions(demo_id text,valid_from bigint,valid_to bigint)`);
 await setup.query(fs.readFileSync(process.env.MODEL_TEST_SCHEMA,'utf8'));
 await setup.query(`INSERT INTO catalog.revisions(revision_id,demo_id,valid_from,valid_to) VALUES(1,'speech',1,NULL),(2,'expired',0,1);INSERT INTO catalog.gameplay_revisions VALUES('gameplay',1,NULL),('speech',1,NULL);INSERT INTO catalog.player_event_revisions VALUES('native',1,NULL);INSERT INTO catalog.player_chat_revisions VALUES('chat',1,NULL)`);
 assert.deepEqual((await setup.query(`SELECT demo_id FROM catalog.screenplay_demo_candidates_builder WHERE snapshot_id=1 ORDER BY demo_id`)).rows.map(r=>r.demo_id),['chat','gameplay','native','speech']);
 await setup.query(`CREATE OR REPLACE VIEW serve.screenplay_current_authority AS SELECT repeat('a',64)::text AS dump_sha256,repeat('a',64)::text AS authority_sha256,repeat('a',64)::text AS content_authority_sha256,1::bigint AS policy_epoch,clock_timestamp()+interval '1 hour' AS fresh_until,clock_timestamp() AS observed_at`);
 await setup.query(`INSERT INTO catalog.screenplay_publications(publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256) VALUES($1,1,$1,$1,$1,'synthetic-v1','{"kind":"snapshot"}',3,$1)`,[pub]);
 const keysByVariant=[[],[]],rankers=[new ActorRanker(),new ActorRanker()];let entries=0,members=0;
 for(const demo of ['alpha','beta','event-only']){
  const demoKey=(await setup.query('INSERT INTO catalog.screenplay_demo_ids(publication_key,demo_id) VALUES(1,$1) RETURNING id',[demo])).rows[0].id;
  const input={demo,voice:[],chat:[],event:[],player_event:[],source_order:[]};
  for(let i=0;i<(demo==='event-only'?3:2000);i++){
   const voice=demo!=='event-only'&&i%3===0,id=demo+'-'+i,kind=voice?'voice':'event';
   input[kind].push({id,demo_time_ms:i*10,source_ordinal:2000-i,stamp:'2026-01-01',round_number:1,steam_id:i%7===0?other:actor,actor_steam_id:actor,target_steam_id:other,participants:[{steam_id:actor,role:'assist'}]});
   input.source_order.push({family:voice?'voice':'gameplay',persisted_id:id,source_event_order:(i+1)*2});
  }
  for(const variant of [0,1]){
   const keys=modelKeys(input,!!variant),first=keysByVariant[variant].length+1;
   for(const r of keys){
    const n=keysByVariant[variant].length+1;keysByVariant[variant].push(r.key);entries++;
    const payload=r.key.type==='voice'?{key:r.key,type:'voice',role:'own',line:{clip_id:r.key.id,demo_id:demo,steam_id:r.members.find(m=>m.roles.includes('own')).steam_id,transcript:'synthetic',words:[]}}:{key:r.key,type:'event',event:{kind:'death',event_id:r.key.id,demo_id:demo,participants:[]}};
    await setup.query('INSERT INTO catalog.screenplay_entries_store(publication_key,variant,entry_no,source_event_order,session_order,demo_key,time_ms,ordinal,entry_type,entry_id,recorded_at,payload) VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[variant,n,r.source_event_order,r.key.session,demoKey,r.key.time,r.key.ordinal,r.key.type,r.key.id,'2026-01-01',payload]);
    for(const m of r.members){const rank=rankers[variant].add(m,demo);members++;await setup.query('INSERT INTO catalog.screenplay_members_store(publication_key,variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no) VALUES(1,$1,$2::bigint,$3,$4,$5,$6,$7,$8,$9,$10)',[variant,m.steam_id,n,demoKey,m.requires_sides,m.roles,rank.actor_no,rank.own_no,rank.demo_actor_no,rank.demo_own_no]);}
   }
   const counts={voice:input.voice.length,gameplay:input.event.length,native:0,chat:0};
   await setup.query(`INSERT INTO catalog.screenplay_demos VALUES($1,$2,$3,$4,$5,$6,1,$1,'complete',NULL,NULL,'[]','2026-01-01','synthetic',2,$7,$8)`,[pub,variant,demo,keys.length?first:null,keys.length?keysByVariant[variant].length:null,keys.length,counts,averagePlayers(input,new Set([actor,other]))]);
  }
 }
 for(const variant of [0,1])for(const r of rankers[variant].scopes())await setup.query('INSERT INTO catalog.screenplay_actors VALUES($1,$2,$3,$4,$5,$6)',[pub,variant,r.steam_id,r.demo_id,r.sides_count,r.own_count]);
 await setup.query('UPDATE catalog.screenplay_publications SET entry_count=$2,member_count=$3 WHERE publication_id=$1',[pub,entries,members]);
 // Lines must be the served clips: a voice count that disagrees refuses the seal.
 await setup.query(`UPDATE catalog.screenplay_demos SET family_counts=jsonb_set(family_counts,'{voice}',to_jsonb((family_counts->>'voice')::int+1)) WHERE demo_id='alpha' AND variant=1`);
 await assert.rejects(setup.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$1,state='sealed'",[pub]),/Screenplay mode coverage/);
 await setup.query(`UPDATE catalog.screenplay_demos SET family_counts=jsonb_set(family_counts,'{voice}',to_jsonb((family_counts->>'voice')::int-1)) WHERE demo_id='alpha' AND variant=1`);
 await setup.query("UPDATE catalog.screenplay_demos SET average_players=1 WHERE demo_id='alpha' AND variant=0");
 await assert.rejects(setup.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$1,state='sealed'",[pub]),/Presentation modes disagree/);
 await setup.query("UPDATE catalog.screenplay_demos SET average_players=2 WHERE demo_id='alpha' AND variant=0");
 await assert.rejects(setup.query("UPDATE catalog.screenplay_demos SET average_players=3 WHERE demo_id='alpha'"),/check constraint/,'more players at once than on the roster');
 await setup.query("UPDATE catalog.screenplay_actors SET sides_count=sides_count+1 WHERE demo_id='' AND variant=1");
 await assert.rejects(setup.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$1,state='sealed'",[pub]),/Actor counts/);
 await setup.query("UPDATE catalog.screenplay_actors SET sides_count=sides_count-1 WHERE demo_id='' AND variant=1");
 // Keep counts, uniqueness and dense ranks intact while reversing chronology
 // independently in every actor scope. The seal must reject each corruption.
 for(const rank of ['actor_no','own_no','demo_actor_no','demo_own_no']){
  await setup.query('BEGIN');
  try{
   const rows=(await setup.query(`SELECT m.entry_no,m.${rank} AS rank FROM catalog.screenplay_members_store m JOIN catalog.screenplay_demo_ids d ON d.id=m.demo_key WHERE m.variant=1 AND m.steam_id=$1::bigint AND d.demo_id='alpha' AND m.${rank} IS NOT NULL ORDER BY m.${rank} LIMIT 2`,[actor])).rows;
   assert.equal(rows.length,2);
   const spare=(await setup.query(`SELECT max(${rank})+1 AS rank FROM catalog.screenplay_members_store`)).rows[0].rank;
   const replace=async(entry,value)=>setup.query(`UPDATE catalog.screenplay_members_store SET ${rank}=$1 WHERE variant=1 AND steam_id=$2::bigint AND entry_no=$3`,[value,actor,entry]);
   await replace(rows[0].entry_no,spare);await replace(rows[1].entry_no,rows[0].rank);await replace(rows[0].entry_no,rows[1].rank);
   await assert.rejects(setup.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$1,state='sealed'",[pub]),/Actor rank reverses visible chronology/,rank);
  }finally{await setup.query('ROLLBACK');}
 }
 // One isolated corruption per remaining seal guarantee, each rolled back.
 const sealed=extra=>setup.query(`UPDATE catalog.screenplay_publications SET manifest_sha256=$1,state='sealed'${extra}`,[pub]);
 const refused=async(label,pattern,corrupt,extra='')=>{
  await setup.query('BEGIN');
  try{await corrupt();await assert.rejects(sealed(extra),pattern,label)}finally{await setup.query('ROLLBACK')}
 };
 const demoKey=async demo=>(await setup.query('SELECT id FROM catalog.screenplay_demo_ids WHERE demo_id=$1',[demo])).rows[0].id;
 const alphaKey=await demoKey('alpha'),betaKey=await demoKey('beta');
 await refused('scope count',/publication scope is incomplete/,async()=>{},',expected_demo_count=4');
 await refused('both modes per demo',/mode coverage or ranges/,()=>setup.query("DELETE FROM catalog.screenplay_demos WHERE demo_id='event-only' AND variant=0"));
 await refused('demo range',/mode coverage or ranges/,()=>setup.query("UPDATE catalog.screenplay_demos SET last_entry_no=last_entry_no-1,entry_count=entry_count-1 WHERE demo_id='alpha' AND variant=1"));
 // Every demos row still matches its entries; only the mode's ranks start at 2.
 await refused('dense mode ranks',/mode coverage or ranges/,async()=>{
  await setup.query('DELETE FROM catalog.screenplay_entries_store WHERE variant=0 AND entry_no=1');
  await setup.query(`UPDATE catalog.screenplay_demos SET first_entry_no=2,entry_count=entry_count-1,family_counts=jsonb_set(family_counts,'{voice}',to_jsonb((family_counts->>'voice')::int-1)) WHERE demo_id='alpha' AND variant=0`);
 });
 // An event exists only in the events mode, so this isolates within-demo order.
 await refused('within-demo source order',/Visible rank reverses authoritative source order/,()=>setup.query(`UPDATE catalog.screenplay_entries_store SET source_event_order=1 WHERE variant=1 AND entry_no=(
  SELECT entry_no FROM catalog.screenplay_entries_store WHERE variant=1 AND demo_key=$1 AND entry_type='event' ORDER BY entry_no OFFSET 1 LIMIT 1)`,[alphaKey]));
 // Odd values are unused and still ascend within the voice-only mode.
 await refused('cross-mode source order',/Producer source order differs/,()=>setup.query(`UPDATE catalog.screenplay_entries_store SET source_event_order=source_event_order+1 WHERE variant=0 AND entry_no=(
  SELECT entry_no FROM catalog.screenplay_entries_store WHERE variant=0 AND demo_key=$1 ORDER BY entry_no LIMIT 1)`,[alphaKey]));
 await refused('entry count',/manifest counts or membership mismatch/,async()=>{},',entry_count=entry_count+1');
 await refused('member count',/manifest counts or membership mismatch/,async()=>{},',member_count=member_count+1');
 // A self-consistent actor whose membership names beta on an alpha entry.
 const stray='76561198000000002';
 await refused('member demo',/manifest counts or membership mismatch/,async()=>{
  await setup.query(`INSERT INTO catalog.screenplay_members_store(variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no)
   SELECT 1,$1::bigint,min(entry_no),$3,false,ARRAY['assist'],1,1,1,1 FROM catalog.screenplay_entries_store WHERE variant=1 AND demo_key=$2`,[stray,alphaKey,betaKey]);
  await setup.query(`INSERT INTO catalog.screenplay_actors VALUES($1,1,$2,'',1,1),($1,1,$2,'beta',1,1)`,[pub,stray]);
 },',member_count=member_count+1');
 // The same stray on a demo with no voice-mode range at all.
 await refused('member demo without range',/manifest counts or membership mismatch/,async()=>{
  await setup.query(`INSERT INTO catalog.screenplay_members_store(variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no)
   SELECT 0,$1::bigint,min(entry_no),$3,false,ARRAY['assist'],1,1,1,1 FROM catalog.screenplay_entries_store WHERE variant=0 AND demo_key=$2`,[stray,alphaKey,await demoKey('event-only')]);
  await setup.query(`INSERT INTO catalog.screenplay_actors VALUES($1,0,$2,'',1,1),($1,0,$2,'event-only',1,1)`,[pub,stray]);
 },',member_count=member_count+1');
 // A beta entry whose stray member names alpha, the demo before it.
 await refused('member demo above range',/manifest counts or membership mismatch/,async()=>{
  await setup.query(`INSERT INTO catalog.screenplay_members_store(variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no)
   SELECT 1,$1::bigint,min(entry_no),$3,false,ARRAY['assist'],1,1,1,1 FROM catalog.screenplay_entries_store WHERE variant=1 AND demo_key=$2`,[stray,betaKey,alphaKey]);
  await setup.query(`INSERT INTO catalog.screenplay_actors VALUES($1,1,$2,'',1,1),($1,1,$2,'alpha',1,1)`,[pub,stray]);
 },',member_count=member_count+1');
 // Entries outside every demos range are refused even when the counts agree.
 await refused('orphan entries',/mode coverage or ranges/,async()=>{
  const orphan=(await setup.query("INSERT INTO catalog.screenplay_demo_ids(demo_id) VALUES('orphan') RETURNING id")).rows[0].id;
  await setup.query(`INSERT INTO catalog.screenplay_entries_store(variant,entry_no,source_event_order,session_order,demo_key,time_ms,ordinal,entry_type,entry_id,payload)
   SELECT 1,max(entry_no)+1,2,'2026-01-01',$1,0,0,'event','orphan-0','{}' FROM catalog.screenplay_entries_store WHERE variant=1`,[orphan]);
 },',entry_count=entry_count+1');
 await setup.query('BEGIN');const manifest=await projectionManifest(setup,pub);await setup.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$2,state='sealed' WHERE publication_id=$1",[pub,manifest]);await setup.query('COMMIT');
 await assert.rejects(setup.query("UPDATE catalog.screenplay_entries_store SET payload='{}' WHERE entry_no=1"),/immutable/);
 await setup.query(`CREATE ROLE model_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;ALTER ROLE model_reader SET default_transaction_read_only=on;REVOKE ALL ON DATABASE tf2 FROM PUBLIC;GRANT CONNECT ON DATABASE tf2 TO model_reader;GRANT USAGE ON SCHEMA serve TO model_reader;GRANT SELECT ON serve.screenplay_publications,serve.screenplay_entries,serve.screenplay_members,serve.screenplay_entry_keys,serve.screenplay_entry_keys_reverse,serve.screenplay_demo_entry_keys,serve.screenplay_demo_entry_keys_reverse,serve.screenplay_member_keys,serve.screenplay_member_keys_reverse,serve.screenplay_demo_member_keys,serve.screenplay_demo_member_keys_reverse,serve.screenplay_demos,serve.screenplay_actors,serve.screenplay_sessions TO model_reader;ANALYZE catalog.screenplay_entries_store;ANALYZE catalog.screenplay_members_store;ANALYZE catalog.screenplay_actors;`);
 const reader=new Pool({connectionString:process.env.MODEL_TEST_READER,max:1,options:'-c statement_timeout=5000 -c jit=off'});
 await assert.rejects(reader.query('SELECT * FROM catalog.screenplay_demo_candidates_builder'),/permission denied/);
 try{
  await assert.rejects(reader.query('SELECT * FROM catalog.screenplay_entries'),/permission denied/);
  assert.equal((await reader.query("SELECT count(*)::integer AS n FROM serve.screenplay_publications WHERE snapshot_id=1 AND build_scope->>'kind'='snapshot'")).rows[0].n,1);
  const sessions=(await reader.query('SELECT * FROM serve.screenplay_sessions ORDER BY demo_id')).rows;
  assert.equal(sessions.length,3);assert.ok(sessions.every(r=>r.snapshot_id==='1'&&r.map==='synthetic'&&r.active_players===2&&Number(r.entry_count)===(r.demo_id==='event-only'?3:2000)));
  assert.deepEqual(sessions.map(r=>[r.demo_id,r.average_players,Number(r.lines)]),[['alpha',2,667],['beta',2,667],['event-only',2,0]]);
  const served=(await reader.query("SELECT d.demo_id,count(*) FILTER(WHERE e.entry_type='voice')::int AS n FROM serve.screenplay_demos d JOIN serve.screenplay_entries e ON e.publication_id=d.publication_id AND e.variant=d.variant AND e.demo_id=d.demo_id WHERE d.variant=1 GROUP BY d.demo_id ORDER BY d.demo_id")).rows;
  assert.deepEqual(served.map(r=>r.n),sessions.map(r=>Number(r.lines)),'Lines equals the voice entries the reader serves');
  let acquisitions=0;const queries=[];const wrapped={query:async(sql,values)=>{if(sql.startsWith('SELECT')||sql.startsWith('WITH selected'))queries.push([sql,values]);return reader.query(sql,values)},connect:async()=>{acquisitions++;const client=await reader.connect();return {query:async(sql,values)=>{if(sql.startsWith('SELECT')||sql.startsWith('WITH selected'))queries.push([sql,values]);return client.query(sql,values)},release:()=>client.release()}}};
  const model=new PgScreenplayReadModel(wrapped);let comparisons=0;
  const adapter=new PgScreenplayProjectionCatalog(wrapped,{current:async()=>'opaque-test-incarnation'});
  const located=await adapter.locateClip('1',{demoId:'alpha'},'alpha-300',100,true);
  assert.equal(located.page_index,3);
  const locatedPage=await adapter.entriesPage('1',{demoId:'alpha'},located.key,false,100,true);
  assert.equal(locatedPage.entries[0].key.id,'alpha-300');
  assert.equal((await adapter.entries('1',{steamId:actor},undefined,false,10,true)).length,10);
  assert.equal((await adapter.texts('1',{steamId:actor},undefined,10)).length,10);
  for(const scope of [{steamId:actor},{steamId:actor,demoId:'alpha'},{steamId:actor,demoId:'alpha',day:'2026-01-01'}]){
   const expected=(await setup.query(`SELECT e.payload FROM catalog.screenplay_entries e JOIN catalog.screenplay_members m USING(publication_id,variant,entry_no) WHERE e.variant=0 AND e.entry_type='voice' AND m.steam_id=$1 AND m.roles @> ARRAY['own']::text[] ${scope.demoId?'AND e.demo_id=$2':''} ORDER BY e.entry_no DESC LIMIT 20`,scope.demoId?[actor,scope.demoId]:[actor])).rows.map(r=>r.payload.key);
   queries.length=0;acquisitions=0;
   const recentPage=await adapter.recentEntriesPage('1',scope,undefined,false,10);
   assert.equal(acquisitions,1,'recent page owns one pool acquisition');
   assert.equal(queries.length,2,'initial recent page reads one parent and one bounded voice page');
   assert.deepEqual(recentPage.entries.map(e=>e.key),expected.slice(0,10));
   assert.equal(recentPage.previous,false);assert.equal(recentPage.next,true);
   await recentPage.publication.assertCurrent();
   const recentNext=await adapter.recentEntriesPage('1',scope,recentPage.entries.at(-1).key,false,10);
   assert.deepEqual(recentNext.entries.map(e=>e.key),expected.slice(10,20));
   assert.equal(recentNext.previous,true);assert.equal(recentNext.next,true);
   const recentPrevious=await adapter.recentEntriesPage('1',scope,recentNext.entries[0].key,true,10);
   assert.deepEqual(recentPrevious.entries.map(e=>e.key),expected.slice(0,10));
   assert.equal(recentPrevious.previous,false);assert.equal(recentPrevious.next,true);
   const actual=await adapter.entries('1',scope,undefined,false,10,true);
   assert.deepEqual(actual.map(e=>e.key),expected.slice(0,10));
   const next=await adapter.entries('1',scope,actual.at(-1).key,false,10,true);
   assert.deepEqual(next.map(e=>e.key),expected.slice(10,20));
   const previous=await adapter.entries('1',scope,next[0].key,true,10,true);
   assert.deepEqual(previous.map(e=>e.key).reverse(),expected.slice(0,10));
  }
  for(const scope of [{},{demoId:'alpha'},{demoId:'alpha',day:'2026-01-01'}]){
   const expected=(await setup.query(`SELECT e.payload FROM catalog.screenplay_entries e WHERE e.variant=0 AND e.entry_type='voice' ${scope.demoId?'AND e.demo_id=$1':''} ORDER BY e.entry_no DESC LIMIT 20`,scope.demoId?[scope.demoId]:[])).rows.map(r=>r.payload.key);
   queries.length=0;acquisitions=0;
   const recentPage=await adapter.recentEntriesPage('1',scope,undefined,false,10);
   assert.equal(acquisitions,1,'recent page owns one pool acquisition');
   assert.equal(queries.length,2,'initial recent page reads one parent and one bounded voice page');
   assert.deepEqual(recentPage.entries.map(e=>e.key),expected.slice(0,10));
   assert.equal(recentPage.previous,false);assert.equal(recentPage.next,true);
   await recentPage.publication.assertCurrent();
   const recentNext=await adapter.recentEntriesPage('1',scope,recentPage.entries.at(-1).key,false,10);
   assert.deepEqual(recentNext.entries.map(e=>e.key),expected.slice(10,20));
   assert.equal(recentNext.previous,true);assert.equal(recentNext.next,true);
   const recentPrevious=await adapter.recentEntriesPage('1',scope,recentNext.entries[0].key,true,10);
   assert.deepEqual(recentPrevious.entries.map(e=>e.key),expected.slice(0,10));
   assert.equal(recentPrevious.previous,false);assert.equal(recentPrevious.next,true);
   const actual=await adapter.entries('1',scope,undefined,false,10,true);
   assert.deepEqual(actual.map(e=>e.key),expected.slice(0,10));
   const next=await adapter.entries('1',scope,actual.at(-1).key,false,10,true);
   assert.deepEqual(next.map(e=>e.key),expected.slice(10,20));
   const previous=await adapter.entries('1',scope,next[0].key,true,10,true);
   assert.deepEqual(previous.map(e=>e.key).reverse(),expected.slice(0,10));
  }
  const emptyRecent=await adapter.recentEntriesPage('1',{steamId:actor,day:'2026-01-02'},undefined,false,10);
  assert.deepEqual(emptyRecent.entries,[]);assert.equal(emptyRecent.previous,false);assert.equal(emptyRecent.next,false);
  assert.deepEqual(await adapter.texts('1',{steamId:actor,day:'2026-01-02'},undefined,10),[]);
  assert.equal(await adapter.contentAuthority(),'opaque-test-incarnation');
  const app=Fastify({ajv:{customOptions:{removeAdditional:false}}});
  app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof HttpError?error.statusCode:500).send({error:error.message}));
  registerScreenplayRoutes(app,adapter,{snapshot:async()=>({snapshot_id:'1',expires_at:new Date(Date.now()+3600000).toISOString()}),policy:async()=>'1'},'synthetic-secret-at-least-thirty-two-characters');
  try{
   for(const events of ['0','1']){
    const page=await app.inject(`/api/screenplay?demoId=alpha&steamId=${actor}&showEvents=${events}&limit=2`);
    assert.equal(page.statusCode,200,page.body);
    assert.equal(page.json().entries.length,2);
    for(const entry of page.json().entries.filter(e=>e.type==='voice')){
     assert.ok([actor,other].includes(entry.line.steam_id));
     assert.equal(entry.role,entry.line.steam_id===actor?'own':'cue');
    }
    assert.ok(page.json().next);
    const next=await app.inject(`/api/screenplay?token=${encodeURIComponent(page.json().token)}&cursor=${encodeURIComponent(page.json().next)}&limit=2`);
    assert.equal(next.statusCode,200,next.body);assert.equal(next.json().entries.length,2);
    assert.notDeepEqual(next.json().entries,page.json().entries);
    const absent=await app.inject(`/api/screenplay?demoId=absent&steamId=${actor}&showEvents=${events}&limit=2`);
    assert.equal(absent.statusCode,200,absent.body);assert.equal(absent.json().entries.length,0);
   }
   const invalid=await app.inject('/api/screenplay?steamId=99999999999999999&limit=2');
   assert.equal(invalid.statusCode,400,invalid.body);
  }finally{await app.close()}

  for(const events of [false,true])for(const scope of [{},{day:'2026-01-01'},{steamId:actor,day:'2026-01-01'},{steamId:actor,sides:true,day:'2026-01-01'},{demoId:'event-only'},{demoId:'alpha'},{steamId:actor},{steamId:actor,sides:true},{demoId:'beta',steamId:actor,sides:true}]){
   let key,all=[],allEntries=[],page;do{page=await model.page(pub,events,scope,key,false,100);all.push(...page.entries.map(e=>e.key));allEntries.push(...page.entries);key=page.entries.at(-1)?.key;if(page.next)assert.ok(key);}while(page.next);
   const expected=(await setup.query(`SELECT e.payload->'key' AS key FROM catalog.screenplay_entries e WHERE e.variant=$1 ${scope.demoId?'AND e.demo_id=$2':''} ${scope.steamId?`AND EXISTS(SELECT FROM catalog.screenplay_members m WHERE m.publication_id=e.publication_id AND m.variant=e.variant AND m.entry_no=e.entry_no AND m.steam_id='${actor}' ${scope.sides?'':'AND NOT m.requires_sides'})`:''} ORDER BY e.entry_no`,scope.demoId?[events?1:0,scope.demoId]:[events?1:0])).rows.map(r=>r.key);
   assert.deepEqual(all,expected,'independent stored membership oracle');
   if(Object.keys(scope).length){assert.deepEqual(await model.document('1',events,scope),allEntries,'whole document equals every typed paginated entry');comparisons++;}
   assert.equal(all.length,page.total);assert.equal(new Set(all.map(k=>JSON.stringify(k))).size,all.length);
   if(all.length>100){const previous=await model.page(pub,events,scope,all[100],true,100);assert.deepEqual(previous.entries.map(e=>e.key),all.slice(0,100));comparisons++;}
   const last=await model.page(pub,events,scope,undefined,true,250);assert.deepEqual(last.entries.map(e=>e.key),all.slice(-250));comparisons++;
  }
  for(const events of [false,true]){
   for(const scope of [{demoId:'absent'},{steamId:'76561198000000002'},{demoId:'alpha',steamId:'76561198000000002'},{demoId:'absent',steamId:actor}]){
    const page=await model.page(pub,events,scope,undefined,false,10);
    assert.deepEqual(page.entries,[]);assert.equal(page.total,0);assert.equal(page.next,false);assert.equal(page.previous,false);
   }
   const beta=(await model.page(pub,events,{demoId:'beta'},undefined,false,1)).entries[0];
   await assert.rejects(model.page(pub,events,{demoId:'alpha'},beta.key,false,10),/outside demo scope/);
   await assert.rejects(model.page(pub,events,{demoId:'alpha',steamId:actor,sides:true},beta.key,false,10),/outside demo scope/);
  }
  await assert.rejects(model.page(pub,true,{steamId:'99999999999999999'},undefined),/Invalid Steam ID/);
  assert.equal(await adapter.locateClip('1',{demoId:'absent'},'absent-voice',100,true),undefined);
  await assert.rejects(model.page(pub,true,{demoId:'alpha'},{session:'bad',demo:'alpha',time:1,ordinal:0,type:'voice',id:'missing'}),/Cursor/);
  assert.ok(!queries.some(([sql])=>sql.includes('count(*)')),'reader must use stored counts');
  const plans=[];
  for(const [sql,values] of queries.filter(([sql])=>!sql.startsWith('DECLARE ')).filter(([sql])=>sql.includes(' BETWEEN ')||sql.includes('source_event_order')||sql.includes("e.entry_type='voice'")).filter(([sql],i,rows)=>rows.findIndex(([other])=>other===sql)===i)){
   const plan=(await reader.query('EXPLAIN (ANALYZE,BUFFERS,TIMING OFF,FORMAT JSON) '+sql,values)).rows[0]['QUERY PLAN'][0];
   const nodes=[];const visit=n=>{nodes.push({type:n['Node Type'],rows:n['Actual Rows'],loops:n['Actual Loops'],removed:n['Rows Removed by Filter']??0,index:n['Index Name']??null,index_condition:n['Index Cond']??null,sort_key:n['Sort Key']??null,shared_hits:n['Shared Hit Blocks']??0,shared_reads:n['Shared Read Blocks']??0});for(const child of n.Plans??[])visit(child)};visit(plan.Plan);plans.push({kind:sql.includes("e.entry_type='voice'")?'voice':'page',actor:sql.includes('steam_id_key='),demo:sql.includes('demo_key='),execution_ms:plan['Execution Time'],nodes});
   if(sql.includes('demo_key=')&&sql.includes(' BETWEEN ')){
    const expectedIndex=sql.includes('steam_id_key=')?'screenplay_actor_demo_':'screenplay_demo_page';
    const index=nodes.find(n=>n.index?.startsWith(expectedIndex));
    assert.ok(index,`expected bounded compact index ${expectedIndex}`);
    assert.ok(index.rows*index.loops<=101,'scoped index reads at most one page plus lookahead');
   }
  }
  const pendingRecent=await adapter.recentEntriesPage('1',{steamId:actor},undefined,false,10);
  await setup.query(`CREATE OR REPLACE VIEW serve.screenplay_current_authority AS SELECT repeat('a',64)::text AS dump_sha256,repeat('a',64)::text AS authority_sha256,repeat('a',64)::text AS content_authority_sha256,1::bigint AS policy_epoch,clock_timestamp()-interval '1 second' AS fresh_until,clock_timestamp() AS observed_at`);
  await assert.rejects(pendingRecent.publication.assertCurrent(),/expired/);
  await assert.rejects(adapter.recentEntriesPage('1',{steamId:actor},undefined,false,10),/not ready/);
  await assert.rejects(model.page(pub,true,{demoId:'alpha'},undefined),/authorized/);
  await assert.rejects(model.document('1',true,{demoId:'alpha'}),/not ready/);
  assert.equal((await reader.query('SELECT * FROM serve.screenplay_publications')).rowCount,0);
  assert.equal((await reader.query('SELECT * FROM serve.screenplay_sessions')).rowCount,0);
  // A normally sealed single-demo parent may serve only its own demo, including
  // a signed first page/credits/document; it cannot masquerade as all sessions.
  await setup.query('TRUNCATE catalog.screenplay_publications CASCADE');
  const scoped='b'.repeat(64);
  await setup.query(`INSERT INTO catalog.screenplay_publications(publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256) VALUES($1,1,$1,$1,$1,'synthetic-v1','{"kind":"demo","demoId":"scoped"}',1,$1)`,[scoped]);
  const scopedKey=(await setup.query('SELECT publication_key FROM catalog.screenplay_publications WHERE publication_id=$1',[scoped])).rows[0].publication_key;
  const scopedDemo=(await setup.query("INSERT INTO catalog.screenplay_demo_ids(publication_key,demo_id) VALUES($1,'scoped') RETURNING id",[scopedKey])).rows[0].id;
  const payload={key:{session:'2026-01-01',demo:'scoped',time:1,ordinal:0,type:'voice',id:'scoped-voice'},type:'voice',role:'own',line:{clip_id:'scoped-voice',demo_id:'scoped',steam_id:actor,transcript:'scoped synthetic',words:[]}};
  for(const variant of [0,1]){
   await setup.query("INSERT INTO catalog.screenplay_entries_store(publication_key,variant,entry_no,source_event_order,session_order,demo_key,time_ms,ordinal,entry_type,entry_id,recorded_at,payload) VALUES($1,$2,1,1,'2026-01-01',$3,1,0,'voice','scoped-voice','2026-01-01',$4)",[scopedKey,variant,scopedDemo,payload]);
   await setup.query("INSERT INTO catalog.screenplay_demos VALUES($1,$2,'scoped',1,1,1,1,$1,'complete',NULL,'{\"cast\":[]}','[]','2026-01-01','synthetic',0,'{\"voice\":1}')",[scoped,variant]);
  }
  await setup.query('UPDATE catalog.screenplay_publications SET entry_count=2 WHERE publication_id=$1',[scoped]);
  await setup.query('BEGIN');const scopedManifest=await projectionManifest(setup,scoped);await setup.query("UPDATE catalog.screenplay_publications SET manifest_sha256=$2,state='sealed' WHERE publication_id=$1",[scoped,scopedManifest]);await setup.query('COMMIT');
  await setup.query(`CREATE OR REPLACE VIEW serve.screenplay_current_authority AS SELECT repeat('b',64)::text AS dump_sha256,repeat('b',64)::text AS authority_sha256,repeat('b',64)::text AS content_authority_sha256,1::bigint AS policy_epoch,clock_timestamp()+interval '1 hour' AS fresh_until,clock_timestamp() AS observed_at`);
  const scopedApp=Fastify({ajv:{customOptions:{removeAdditional:false}}});
  scopedApp.setErrorHandler((error,_req,reply)=>reply.code(error instanceof HttpError?error.statusCode:500).send({error:error.message}));
  registerScreenplayRoutes(scopedApp,adapter,{snapshot:async()=>({snapshot_id:'1',expires_at:new Date(Date.now()+3600000).toISOString()}),policy:async()=>'1'},'synthetic-secret-at-least-thirty-two-characters');
  try{
   queries.length=0;
   const first=await scopedApp.inject('/api/screenplay?demoId=scoped');assert.equal(first.statusCode,200,first.body);
   assert.equal(queries.filter(([sql])=>sql.includes('WHERE ($1::bigint IS NULL OR snapshot_id=$1)')).length,1,'one parent lookup for page and all family capabilities');
   assert.equal(queries.filter(([sql])=>sql==='SELECT 1 FROM serve.screenplay_publications WHERE publication_id=$1').length,2,'model and final response both recheck the exact parent');
   const token=encodeURIComponent(first.json().token);
   assert.equal((await scopedApp.inject('/api/screenplay/credits?token='+token)).statusCode,200);
   const doc=await scopedApp.inject('/api/screenplay/document?token='+token);assert.equal(doc.statusCode,200,doc.body);assert.equal(doc.json().total_entries,1);
   assert.equal((await scopedApp.inject('/api/screenplay?demoId=alpha')).statusCode,400);
   assert.equal((await scopedApp.inject('/api/screenplay?steamId='+actor)).statusCode,400);
   await assert.rejects(model.document('1',true,{demoId:'alpha'}),/Scope exceeds/);
   const page=await adapter.entriesPage('1',{demoId:'scoped'},undefined,false,100,true);
   await setup.query('REVOKE SELECT ON serve.screenplay_publications FROM model_reader');
   await assert.rejects(page.publication.assertCurrent(),/permission denied/);
   assert.equal((await scopedApp.inject('/api/screenplay?demoId=scoped')).statusCode,500);
   await setup.query('GRANT SELECT ON serve.screenplay_publications TO model_reader');
  }finally{await scopedApp.close()}
  console.log(JSON.stringify({schema:1,synthetic:true,entries,members,comparisons,manifest_verified:true,private_denied:true,expired_refused:true,plans}));
 }finally{await reader.end()}
}finally{setup.release();await admin.end()}

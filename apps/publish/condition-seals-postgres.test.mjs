// Source-only fixture. Requires an EMPTY disposable PostgreSQL database named
// condition_rises and a superuser for synthetic source-owner/API role creation.
// Commits are necessary for races. Finally drops ONLY its newly created schemas
// and random roles; refuses any preexisting catalog/serve schema before writes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cleanupFixture} from './condition-seals-fixture-cleanup.mjs';
import pg from 'pg';
import {conditionPolicySha256,approveConditionPublisher,finalizeConditionRevision} from './gameplay-conditions.mjs';
import {publishGameplay} from './gameplay.mjs';
const url=process.env.CONDITION_RISES_TEST_DATABASE_URL;
if(process.argv.includes('--require-pg')&&!url)throw Error('CONDITION_RISES_TEST_DATABASE_URL required; explicit fixture mode cannot skip');
const parser='b'.repeat(64),subject='76561197960265729',other='76561197960265730';
const hex=n=>BigInt(n).toString(16).padStart(64,'0');
const hash=s=>createHash('sha256').update(s).digest('hex');
const directory=new URL('../../db/',import.meta.url);

test('016 PostgreSQL: immutable authorization, epochs, races and source reader ACL', {skip:!url,timeout:120000},async t=>{
 const admin=new pg.Client({connectionString:url});let connected=false;
 const suffix=randomBytes(6).toString('hex'),owner=`seal_ingest_${suffix}`,reader=`seal_api_${suffix}`,group=`seal_default_${suffix}`;
 const connections=[],createdRoles=new Set(),defaults={tables:false,functions:false};let schemaIds=null,scratch,serial=100,legacyPublished;
 const client=async()=>{const c=new pg.Client({connectionString:url});connections.push(c);await c.connect();await c.query(`SET ROLE ${owner}`);await c.query("SET statement_timeout='8s'; SET lock_timeout='5s'");return c;};
 const epoch=async(c=admin)=>BigInt((await c.query('SELECT epoch FROM catalog.privacy_policy WHERE singleton')).rows[0].epoch);
 // Same statement and snapshot as the sender's projection; this fixture does
 // not implement or substitute for its transport overflow logic.
 const policy=async(c=admin)=>(await c.query(`SELECT jsonb_build_object('generation',p.epoch::text,
   'steam_ids',coalesce((SELECT jsonb_agg(steam_id ORDER BY steam_id COLLATE "C") FROM catalog.excluded_speakers),'[]'::jsonb),
   'blocked_demo_ids',coalesce((SELECT jsonb_agg(demo_id ORDER BY demo_id COLLATE "C") FROM
     (SELECT DISTINCT r.demo_id FROM catalog.revisions r JOIN catalog.clips c USING(revision_id) LEFT JOIN catalog.withdrawals w USING(clip_id) WHERE c.withdrawn OR w.clip_id IS NOT NULL) blocked),'[]'::jsonb),
   'condition_revision_bindings',coalesce((SELECT jsonb_agg(jsonb_build_array(digest,binding_sha256) ORDER BY digest COLLATE "C",binding_sha256 COLLATE "C") FROM catalog.authorized_condition_revisions),'[]'::jsonb)) AS p
   FROM catalog.privacy_policy p WHERE singleton`)).rows[0].p;
 const claims=async(c=admin)=>(await policy(c)).condition_revision_bindings;
 const ticketCount=async()=>Number((await admin.query('SELECT count(*) n FROM catalog.condition_revision_tickets')).rows[0].n);
 const apply=async name=>admin.query((await readFile(new URL(name,directory),'utf8')).replace(/^BEGIN;\s*/,'').replace(/COMMIT;\s*$/,''));
 const denied=async(c,sql,pattern)=>{
  await c.query('SAVEPOINT denied');await assert.rejects(c.query(sql),pattern);await c.query('ROLLBACK TO SAVEPOINT denied');await c.query('RELEASE SAVEPOINT denied');
 };
 const rollbackCase=async fn=>{await admin.query('BEGIN');try{await fn();}finally{await admin.query('ROLLBACK');}};
 // Structural trigger seeds deliberately exercise SQL changes a validating
 // publisher would refuse. The separate real publishGameplay case covers entry.
 const seed=async(c=admin,{count=1,seal=true,legacy=false,ids,proof=true,ordering=true}={})=>{
  const n=++serial,demo=hex(n),digest=hex(n+10000);
  const sid=(await c.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
  const speech=(await c.query("INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,'{}') RETURNING revision_id",[demo,hex(n+20000),sid])).rows[0].revision_id;
  const rid=(await c.query('INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,$3,$4,1,$5) RETURNING gameplay_revision_id',[demo,digest,sid,parser,speech])).rows[0].gameplay_revision_id;
  const eventIds=ids??Array.from({length:count},(_,i)=>`${rid}_event_${i}`);
  await c.query(`INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,demo_tick,demo_time_ms,time_basis,actor_steam_id,actor_identity_status)
    SELECT $1,e,ord,CASE WHEN $4 THEN 'player_spawn' ELSE 'condition_invulnerable' END,100,1500,'server_info_interval_per_tick',$3,'corroborated' FROM unnest($2::text[]) WITH ORDINALITY AS x(e,ord)`,[rid,eventIds,subject,legacy]);
  if(!legacy){
   await c.query('INSERT INTO catalog.gameplay_condition_revisions VALUES($1,$2)',[rid,conditionPolicySha256]);
   if(ordering)await c.query('INSERT INTO catalog.gameplay_event_order SELECT $1,e,ord FROM unnest($2::text[]) WITH ORDINALITY AS x(e,ord)',[rid,eventIds]);
   if(proof)await c.query(`INSERT INTO catalog.gameplay_condition_sources SELECT $1,e,'condition_invulnerable',$3,ord,1,7,2,99,100,$4,0.015 FROM unnest($2::text[]) WITH ORDINALITY AS x(e,ord)`,[rid,eventIds,conditionPolicySha256,subject]);
   if(seal)await finalizeConditionRevision(c,rid);
  }
  return {rid,speech,sid,demo,digest,eventIds};
 };
 const waitForLock=async c=>{
  const pid=c.processID;
  for(let i=0;i<60;i++){
   const q=await admin.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid]);
   if(q.rows[0]?.blocked)return;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.fail('expected concurrent statement to wait on a database lock');
 };
 try {
  await admin.connect();connected=true;
  const identity=(await admin.query('SELECT current_database() name,current_setting(\'server_version_num\')::int version,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) super')).rows[0];
  assert.equal(identity.name,'condition_rises');
  assert.ok(identity.version >= 160000, 'PostgreSQL 16 or newer required');
  assert.equal(identity.super,true,'disposable fixture requires superuser');
  const spaces=(await admin.query("SELECT to_regnamespace('catalog') c,to_regnamespace('serve') s")).rows[0];assert.equal(spaces.c,null);assert.equal(spaces.s,null);
  for(const role of [owner,reader,group]){await admin.query(`CREATE ROLE ${role} NOLOGIN`);createdRoles.add(role);}
  await admin.query(`GRANT ${group} TO ${reader}; GRANT CREATE ON DATABASE condition_rises TO ${owner}`);
  // Claim the two empty schema names transactionally; CREATE (without IF NOT
  // EXISTS) fails if another session wins the race after the preflight check.
  await admin.query('BEGIN');
  await admin.query(`CREATE SCHEMA catalog AUTHORIZATION ${owner}; CREATE SCHEMA serve AUTHORIZATION ${owner}`);
  const schemas=await admin.query("SELECT nspname,oid::text AS oid FROM pg_namespace WHERE nspname IN ('catalog','serve')");
  await admin.query('COMMIT');schemaIds=Object.fromEntries(schemas.rows.map(row=>[row.nspname,row.oid]));
  await admin.query(`SET ROLE ${owner}`);
  // Model existing inherited defaults, not just PUBLIC. Migration must strip
  // these even if the normal source access.sql is rerun later.
  await admin.query(`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${group}`);defaults.tables=true;
  await admin.query(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${group}`);defaults.functions=true;
  await admin.query('BEGIN');
  for(const name of (await readdir(directory)).filter(n=>/^00[1-9]_.*\.sql$/.test(n)).sort())await apply(name);
  for(const name of ['011_player_chat.sql','012_player_events.sql','013_controlpoint_touches.sql','015_condition_rises.sql'])await apply(name);
  await admin.query('COMMIT');
  await admin.query('INSERT INTO catalog.condition_extractors VALUES($1,$2,true)',[parser,conditionPolicySha256]);
  const old=await seed(admin,{seal:false}); // exists before 016, no birth ticket
  await assert.rejects(finalizeConditionRevision(admin,old.rid),/incomplete condition seal migration/);
  const viewShape=async()=> (await admin.query(`SELECT c.relname,a.attname,a.atttypid::regtype::text AS type,a.attnum FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped WHERE n.nspname='serve' AND c.relname=ANY($1::text[]) ORDER BY c.relname,a.attnum`,[['gameplay_events','gameplay_event_order','gameplay_map_context']])).rows;
  await admin.query(`GRANT SELECT ON serve.gameplay_events,serve.gameplay_event_order,serve.gameplay_map_context TO ${reader}`);
  const shape=await viewShape();
  const publicRows=async(rev,relation='gameplay_events')=>(await admin.query(`SELECT event_id FROM serve.${relation} WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY event_id`,[rev.sid,rev.demo])).rows.map(row=>row.event_id);
  assert.equal((await publicRows(old)).length,1,'015 permits a valid unsealed legacy condition revision');
  const beforeMigration=await epoch();await apply('016_condition_revision_seals.sql');assert.equal(await epoch(),beforeMigration+1n);
  assert.deepEqual(await viewShape(),shape,'existing public view columns and dependent geometry shape stay unchanged');
  // The current publisher writes the additive 019 combat columns.
  // Both files start with comments before BEGIN; commit their explicit transactions.
  await apply('019_combat_round_projection.sql'); await admin.query('COMMIT');
  await apply('020_combat_weapons.sql');
  for(const name of ['022_partial_demo_provenance.sql','023_map_context_generation.sql','024_screenplay_source_order.sql'])await apply(name); await admin.query('COMMIT');
  // Upgrade an actual sealed 024 receipt with no gameplay finality proof.
  // 025 must revoke it rather than manufacture proof from its prior selection.
  await admin.query('BEGIN');
  await admin.query('INSERT INTO catalog.screenplay_order_extractors VALUES($1,true)',[parser]);
  const oldOrder=(await admin.query(`INSERT INTO catalog.screenplay_order_revisions
    (demo_id,packet_sha256,manifest_sha256,speech_revision_id,gameplay_revision_id,completeness,order_extractor_sha256)
    VALUES($1,$2,$3,$4,$5,'complete',$6) RETURNING order_revision_id`,[old.demo,hex(90000),hex(90001),old.speech,old.rid,parser])).rows[0].order_revision_id;
  await admin.query('INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES($1,0,$2)',[oldOrder,hash('')]);
  assert.equal((await admin.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1',[old.demo])).rows[0].n,1);
  const beforeFinalityMigration=await epoch();await apply('025_gameplay_source_finality.sql');
  assert.equal((await admin.query('SELECT valid FROM catalog.screenplay_order_seals WHERE order_revision_id=$1',[oldOrder])).rows[0].valid,false);
  assert.equal((await admin.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1',[old.demo])).rows[0].n,0);
  assert.equal(await epoch(),beforeFinalityMigration+1n,'revocation advances policy epoch');
  // Discard only this upgrade fixture before the independent TRUNCATE cases.
  await admin.query('ROLLBACK');await apply('025_gameplay_source_finality.sql');await apply('026_checkpoint_labels.sql');await apply('027_capture_participants.sql');await admin.query('COMMIT');
  for(const relation of ['gameplay_events','gameplay_event_order','gameplay_map_context'])assert.equal((await admin.query(`SELECT has_table_privilege($1,$2,'SELECT') ok`,[reader,`serve.${relation}`])).rows[0].ok,true,'existing SELECT grant preserved');

  await t.test('public serving requires a valid seal for conditions and schema-2 order',async()=>{
   assert.deepEqual(await publicRows(old),[],'015 condition rows have no implicit 016 seal');
   assert.deepEqual(await publicRows(old,'gameplay_event_order'),[]);
   await rollbackCase(async()=>{
    const legacy=await seed(admin,{legacy:true});
    await admin.query("UPDATE catalog.gameplay_events SET x=1,y=2,z=3,location_basis='player_entity_sendprops' WHERE gameplay_revision_id=$1",[legacy.rid]);
    const context=(await admin.query(`INSERT INTO catalog.map_context_revisions(demo_id,digest,context_generation,gameplay_revision_id,valid_from,method_revision,manifest_sha256,bsp_sha256,map_hash_hex,entity_lump_sha256,bsp_version,map_revision)
     VALUES($1,repeat('d',64),1,$2,$3,'bsp-world-rays-v1',repeat('e',64),repeat('f',64),repeat('a',32),repeat('b',64),20,1) RETURNING context_revision_id`,[legacy.demo,legacy.rid,legacy.sid])).rows[0].context_revision_id;
    await admin.query(`INSERT INTO catalog.map_context_events(context_revision_id,gameplay_revision_id,event_id,environment_value,environment_confidence,evidence_rule,sky_rays,blocked_rays,missing_rays,floor_distance_units)
     VALUES($1,$2,$3,'EXT',0.8,'direct_overhead_sky',9,0,0,10)`,[context,legacy.rid,legacy.eventIds[0]]);
    assert.deepEqual(await publicRows(legacy),legacy.eventIds);
    assert.deepEqual(await publicRows(legacy,'gameplay_map_context'),legacy.eventIds,'009 still derives geometry from protected gameplay rows');
    await admin.query('INSERT INTO catalog.excluded_speakers VALUES($1)',[subject]);
    assert.deepEqual(await publicRows(legacy),[]);assert.deepEqual(await publicRows(legacy,'gameplay_map_context'),[]);
    await admin.query('DELETE FROM catalog.excluded_speakers');
    const rev=await seed(admin,{seal:false}),native=`${rev.rid}_native`;
    await admin.query("INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,actor_steam_id,actor_identity_status,x,y,z,location_basis) VALUES($1,$2,99,'player_spawn',$3,'corroborated',1,2,3,'player_entity_sendprops')",[rev.rid,native,subject]);
    await admin.query('INSERT INTO catalog.gameplay_event_order VALUES($1,$2,99)',[rev.rid,native]);
    const nativeContext=(await admin.query(`INSERT INTO catalog.map_context_revisions(demo_id,digest,context_generation,gameplay_revision_id,valid_from,method_revision,manifest_sha256,bsp_sha256,map_hash_hex,entity_lump_sha256,bsp_version,map_revision)
     VALUES($1,repeat('d',64),1,$2,$3,'bsp-world-rays-v1',repeat('e',64),repeat('f',64),repeat('a',32),repeat('b',64),20,1) RETURNING context_revision_id`,[rev.demo,rev.rid,rev.sid])).rows[0].context_revision_id;
    await admin.query(`INSERT INTO catalog.map_context_events(context_revision_id,gameplay_revision_id,event_id,environment_value,environment_confidence,evidence_rule,sky_rays,blocked_rays,missing_rays,floor_distance_units)
     VALUES($1,$2,$3,'EXT',0.8,'direct_overhead_sky',9,0,0,10)`,[nativeContext,rev.rid,native]);
    assert.deepEqual(await publicRows(rev),[native],'unsealed schema-2 retains native gameplay only');
    assert.deepEqual(await publicRows(rev,'gameplay_event_order'),[]);
    await finalizeConditionRevision(admin,rev.rid);
    assert.deepEqual((await publicRows(rev)).sort(),[...rev.eventIds,native].sort());
    assert.equal((await publicRows(rev,'gameplay_event_order')).length,2);
    const next=(await admin.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await admin.query('UPDATE catalog.gameplay_revisions SET valid_to=$1 WHERE gameplay_revision_id=$2',[next,rev.rid]);
    assert.equal((await publicRows(rev)).length,2,'retained snapshot remains eligible after normal closure');
    await admin.query('SAVEPOINT after_seal');
    await admin.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2 AND event_id=$3',[other,rev.rid,rev.eventIds[0]]);
    await admin.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2 AND event_id=$3',[subject,rev.rid,rev.eventIds[0]]);
    assert.deepEqual(await publicRows(rev),[native],'restored actor cannot revive a condition');
    assert.deepEqual(await publicRows(rev,'gameplay_event_order'),[],'invalidated binding hides all its positions');
    await admin.query('DELETE FROM catalog.gameplay_event_order WHERE gameplay_revision_id=$1 AND event_id=$2',[rev.rid,native]);
    assert.deepEqual(await publicRows(rev),[native],'native survives loss of schema-2 order');
    assert.deepEqual(await publicRows(rev,'gameplay_map_context'),[native],'geometry remains joined to the surviving protected native row');
    await admin.query('ROLLBACK TO SAVEPOINT after_seal');await admin.query('RELEASE SAVEPOINT after_seal');
    await admin.query('UPDATE catalog.gameplay_condition_sources SET previous_tick=98 WHERE gameplay_revision_id=$1',[rev.rid]);
    await admin.query('UPDATE catalog.gameplay_condition_sources SET previous_tick=99 WHERE gameplay_revision_id=$1',[rev.rid]);
    assert.deepEqual(await publicRows(rev),[native],'restored proof cannot revive a condition');
    assert.deepEqual(await publicRows(rev,'gameplay_event_order'),[]);
   });
  });

  await t.test('no retroseal, no legacy or abandoned ticket leak, and no implicit authority',async()=>{
   assert.deepEqual(await claims(),[]);assert.equal(await ticketCount(),0);
   await rollbackCase(async()=>{
    await admin.query('UPDATE catalog.gameplay_revisions SET generation=2 WHERE gameplay_revision_id=$1',[old.rid]);
    await denied(admin,`SELECT catalog.seal_condition_revision(${old.rid})`,/new approved/);
   });
   await admin.query('BEGIN');const abandoned=await seed(admin,{seal:false});assert.equal(await ticketCount(),1);await admin.query('COMMIT');assert.equal(await ticketCount(),0);
   await rollbackCase(async()=>denied(admin,`SELECT catalog.seal_condition_revision(${abandoned.rid})`,/new approved/));
   await admin.query('BEGIN');legacyPublished=await seed(admin,{legacy:true});await admin.query('COMMIT');assert.equal(await ticketCount(),0);
   // Attaching 015 metadata to a parent inserted in an earlier transaction is
   // not a new trusted publication, even when that old parent is updated now.
   await rollbackCase(async()=>{
    const parent=await seed(admin,{legacy:true});await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    await admin.query('INSERT INTO catalog.gameplay_condition_revisions VALUES($1,$2)',[parent.rid,conditionPolicySha256]);
    await denied(admin,`SELECT catalog.seal_condition_revision(${parent.rid})`,/new approved/);
   });
  });

  await t.test('bulk import is quiet until seal; each actual set change is versioned once per statement and rolls back',async()=>{
   await rollbackCase(async()=>{
    const start=await epoch(),rev=await seed(admin,{count:50,seal:false});assert.equal(await epoch(),start);
    await finalizeConditionRevision(admin,rev.rid);assert.equal(await epoch(),start+1n);assert.equal((await claims()).length,1);
    await admin.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2',[other,rev.rid]);
    assert.equal(await epoch(),start+2n);assert.deepEqual(await claims(),[]);
    await admin.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2',[subject,rev.rid]);assert.equal(await epoch(),start+2n);
    await denied(admin,`SELECT catalog.seal_condition_revision(${rev.rid})`,/new approved/);
   });
   assert.deepEqual(await claims(),[]);
  });

  await admin.query('BEGIN');const published=await seed(admin,{count:3});await admin.query('COMMIT');
  await t.test('all event/proof/order/marker/parent mutations remove claims with a newer epoch',async()=>{
   const statements=[
    ['actor',`UPDATE catalog.gameplay_events SET actor_steam_id='${other}' WHERE gameplay_revision_id=${published.rid}`],
    ['event insertion',`INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind) VALUES(${published.rid},'inserted',99,'player_spawn')`],
    ['event deletion',`DELETE FROM catalog.gameplay_events WHERE gameplay_revision_id=${published.rid}`],
    ['proof identity',`UPDATE catalog.gameplay_condition_sources SET subject_steam_id='${other}' WHERE gameplay_revision_id=${published.rid}`],
    ['proof epoch',`UPDATE catalog.gameplay_condition_sources SET identity_epoch=3 WHERE gameplay_revision_id=${published.rid}`],
    ['proof deletion',`DELETE FROM catalog.gameplay_condition_sources WHERE gameplay_revision_id=${published.rid}`],
    ['order numerator',`UPDATE catalog.gameplay_event_order SET order_numerator=order_numerator+100 WHERE gameplay_revision_id=${published.rid}`],
    ['order deletion',`DELETE FROM catalog.gameplay_event_order WHERE gameplay_revision_id=${published.rid}`],
    ['marker deletion',`DELETE FROM catalog.gameplay_condition_revisions WHERE gameplay_revision_id=${published.rid}`],
    ['revision identity',`UPDATE catalog.gameplay_revisions SET generation=2 WHERE gameplay_revision_id=${published.rid}`],
    ['speech rebinding',`UPDATE catalog.gameplay_revisions SET speech_revision_id=${old.speech} WHERE gameplay_revision_id=${published.rid}`],
    ['valid_from',`UPDATE catalog.gameplay_revisions SET valid_from=${old.sid} WHERE gameplay_revision_id=${published.rid}`],
    ['speech digest',`UPDATE catalog.revisions SET digest=repeat('f',64) WHERE revision_id=${published.speech}`],
    ['speech manifest',`UPDATE catalog.revisions SET manifest='{"changed":true}' WHERE revision_id=${published.speech}`]
   ];
   for(const [label,sql] of statements)await rollbackCase(async()=>{
    const before=await policy();await admin.query(sql);const after=await policy();assert.ok(BigInt(after.generation)>BigInt(before.generation),label);assert.deepEqual(after.condition_revision_bindings,[],label);
    if(label==='actor')assert.equal(BigInt(after.generation)-BigInt(before.generation),1n,'50 or 3 events still one bump');
    if(label==='order numerator'||label==='proof epoch')assert.equal(BigInt(after.generation)-BigInt(before.generation),2n,'015 statement bump plus one seal-set bump');
   });
  });

  await t.test('postpublication proof/order insertion cannot bless missing evidence',async()=>{
   for(const table of ['gameplay_condition_sources','gameplay_event_order'])await rollbackCase(async()=>{
    const rev=await seed(admin,{proof:false,ordering:false}),before=await epoch();
    if(table==='gameplay_event_order')await admin.query('INSERT INTO catalog.gameplay_event_order VALUES($1,$2,1)',[rev.rid,rev.eventIds[0]]);
    else await admin.query("INSERT INTO catalog.gameplay_condition_sources VALUES($1,$2,'condition_invulnerable',$3,1,1,7,2,99,100,$4,0.015)",[rev.rid,rev.eventIds[0],conditionPolicySha256,subject]);
    assert.equal(await epoch(),before+1n);
    assert.equal((await admin.query('SELECT valid FROM catalog.condition_revision_seals WHERE gameplay_revision_id=$1',[rev.rid])).rows[0].valid,false);
   });
  });

  await t.test('both parents invalidate on event, proof and order moves',async()=>{
   for(const table of ['gameplay_events','gameplay_condition_sources','gameplay_event_order'])await rollbackCase(async()=>{
    // Structural seeds provide free destination keys for child moves. Such
    // malformed input cannot enter through publishGameplay, but owner DML must
    // still revoke both previously sealed parents.
    const a=await seed(admin,{ids:['move']}),b=await seed(admin,{ids:table==='gameplay_events'?[]:['move'],proof:false,ordering:false});
    if(table==='gameplay_events'){
     await admin.query('DELETE FROM catalog.gameplay_condition_sources WHERE gameplay_revision_id=$1',[a.rid]);
     await admin.query('DELETE FROM catalog.gameplay_event_order WHERE gameplay_revision_id=$1',[a.rid]);
     // Start again with no dependent rows so the FK permits an actual move.
     const c=await seed(admin,{ids:['loose'],proof:false,ordering:false});
     const before=await epoch();await admin.query(`UPDATE catalog.${table} SET gameplay_revision_id=$1 WHERE gameplay_revision_id=$2`,[b.rid,c.rid]);
     assert.ok(await epoch()>before);
     assert.equal((await admin.query('SELECT count(*) n FROM catalog.condition_revision_seals WHERE valid AND gameplay_revision_id=ANY($1::bigint[])',[[b.rid,c.rid]])).rows[0].n,'0');
    }else{
     const before=await epoch();await admin.query(`UPDATE catalog.${table} SET gameplay_revision_id=$1 WHERE gameplay_revision_id=$2`,[b.rid,a.rid]);assert.ok(await epoch()>before);
     assert.equal((await admin.query('SELECT count(*) n FROM catalog.condition_revision_seals WHERE valid AND gameplay_revision_id=ANY($1::bigint[])',[[a.rid,b.rid]])).rows[0].n,'0');
    }
   });
  });

  await t.test('compact archived claims: no snapshot multiplication or wallclock mutation; abnormal status is versioned',async()=>{
   const original=await policy();
   await rollbackCase(async()=>{
    await admin.query("INSERT INTO catalog.snapshots(expires_at) SELECT now()-interval '1 day' FROM generate_series(1,10000)");assert.deepEqual(await policy(),original);
    const next=(await admin.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await admin.query('UPDATE catalog.gameplay_revisions SET valid_to=$1 WHERE gameplay_revision_id=$2',[next,published.rid]);assert.deepEqual(await policy(),original);
    await admin.query('UPDATE catalog.snapshots SET expires_at=now()-interval \'1 day\'');assert.deepEqual(await policy(),original);
    await admin.query('UPDATE catalog.gameplay_revisions SET valid_to=NULL WHERE gameplay_revision_id=$1',[published.rid]);assert.ok(await epoch()>BigInt(original.generation));assert.deepEqual(await claims(),[]);
   });
   await admin.query("INSERT INTO catalog.snapshots(expires_at) VALUES(now()-interval '1 day')");
   await rollbackCase(async()=>{
    const existing=(await admin.query('SELECT max(snapshot_id) sid FROM catalog.snapshots')).rows[0].sid;
    await admin.query('UPDATE catalog.snapshots SET created_at=now() WHERE snapshot_id=$1',[existing]);
    await admin.query('UPDATE catalog.gameplay_revisions SET valid_to=$1 WHERE gameplay_revision_id=$2',[existing,published.rid]);
    assert.deepEqual(await claims(),[],'updated old snapshot cannot counterfeit a birth ticket');
   });
   const g=(await admin.query('SELECT g.*,r.digest speech_digest,cr.policy_sha256 FROM catalog.gameplay_revisions g JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id JOIN catalog.gameplay_condition_revisions cr USING(gameplay_revision_id) WHERE gameplay_revision_id=$1',[published.rid])).rows[0];
   const binding=hash(['tf2-condition-binding-v1',g.gameplay_revision_id,g.demo_id,g.digest,g.parser_revision,g.generation,g.speech_revision_id,g.speech_digest,g.valid_from,g.policy_sha256].join('\n'));
   assert.deepEqual(original.condition_revision_bindings,[[g.digest,binding]],'wire binding matches independently encoded original record');
   // Origin comparison of its immutable archived record. All local serving
   // predicates (including validity at that archived snapshot) remain required.
   const eligible=p=>p.condition_revision_bindings.some(([digest,key])=>digest===g.digest&&key===binding);
   assert.equal(eligible(original),true);assert.equal(eligible({...original,condition_revision_bindings:[]}),false);
   assert.equal(eligible({...original,condition_revision_bindings:[[g.digest,hex(0)]]}),false);
   assert.equal(eligible({...original,condition_revision_bindings:[[hex(0),binding]]}),false);
  });

  await t.test('TRUNCATE invalidates atomically or refuses sealed-order cascade; immutable seals cannot revive',async()=>{
   for(const table of ['gameplay_events','gameplay_condition_sources','gameplay_event_order','gameplay_condition_revisions','gameplay_revisions','revisions','condition_extractors'])await rollbackCase(async()=>{
    const before=await epoch();
    if(['gameplay_revisions','revisions'].includes(table)) {
     const original=await claims();
     await denied(admin,`TRUNCATE catalog.${table} CASCADE`,/screenplay order seal is immutable/);
     assert.deepEqual(await claims(),original,'024 refuses destructive cascade atomically');assert.equal(await epoch(),before);
    } else {
     await admin.query(`TRUNCATE catalog.${table} CASCADE`);assert.deepEqual(await claims(),[]);assert.equal(await epoch(),before+1n,table);
    }
   });
   await rollbackCase(async()=>{
    await admin.query('UPDATE catalog.gameplay_events SET actor_identity_status=\'userinfo_only\' WHERE gameplay_revision_id=$1',[published.rid]);
    await denied(admin,'UPDATE catalog.condition_revision_seals SET valid=true',/immutable/);
    await denied(admin,"UPDATE catalog.condition_revision_seals SET binding_sha256=repeat('f',64)",/immutable/);
    await denied(admin,'DELETE FROM catalog.condition_revision_seals',/cannot be removed/);
    await denied(admin,'TRUNCATE catalog.condition_revision_seals',/cannot be removed/);
    const before=await epoch();await admin.query('UPDATE catalog.condition_revision_seals SET valid=false');assert.equal(await epoch(),before);
    await admin.query('UPDATE catalog.condition_extractors SET enabled=false');await admin.query('UPDATE catalog.condition_extractors SET enabled=true');assert.deepEqual(await claims(),[]);
   });
  });

  await t.test('concurrent committed actor/proof edits serialize policy content with its generation',async()=>{
   const a=await client(),b=await client(),before=await policy();
   await a.query('BEGIN');await b.query('BEGIN');
   await a.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2',[other,published.rid]);
   assert.deepEqual(await policy(),before,'uncommitted content and epoch invisible together');
   const pending=b.query('UPDATE catalog.gameplay_condition_sources SET subject_steam_id=$1 WHERE gameplay_revision_id=$2',[other,published.rid]);
   // Attach a handler immediately so a lock timeout cannot be unhandled.
   const settled=pending.then(()=>null,error=>error);
   try {await waitForLock(b);}finally{await a.query('COMMIT');}
   const error=await settled;if(error)throw error;await b.query('COMMIT');
   assert.deepEqual(await claims(),[]);assert.ok(await epoch()>BigInt(before.generation));
   await admin.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2',[subject,published.rid]);
   await admin.query('UPDATE catalog.gameplay_condition_sources SET subject_steam_id=$1 WHERE gameplay_revision_id=$2',[subject,published.rid]);assert.deepEqual(await claims(),[],'restore original rows does not resurrect');
  });

  await t.test('a stale repeatable-read writer cannot miss a committed revocation',async()=>{
   await admin.query('BEGIN');const rev=await seed();await admin.query('COMMIT');
   const stale=await client();await stale.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await policy(stale);
   await admin.query('UPDATE catalog.gameplay_events SET actor_steam_id=$1 WHERE gameplay_revision_id=$2',[other,rev.rid]);
   await assert.rejects(stale.query('UPDATE catalog.gameplay_condition_sources SET identity_epoch=3 WHERE gameplay_revision_id=$1',[rev.rid]),e=>e.code==='40001');
   await stale.query('ROLLBACK');assert.deepEqual(await claims(),[]);
  });

  await t.test('concurrent producer revocation after initial sealing sees and invalidates the new seal',async()=>{
   const a=await client(),b=await client();await a.query('BEGIN');await b.query('BEGIN');await approveConditionPublisher(a,parser);
   const rev=await seed(a,{seal:false}),before=await epoch();
   const pending=b.query('UPDATE catalog.condition_extractors SET enabled=false WHERE parser_revision=$1',[parser]).then(()=>null,error=>error);
   try {await waitForLock(b);await finalizeConditionRevision(a,rev.rid);}finally{await a.query('COMMIT');}
   const error=await pending;if(error)throw error;await b.query('COMMIT');assert.deepEqual(await claims(),[]);assert.ok(await epoch()>before);
   await admin.query('UPDATE catalog.condition_extractors SET enabled=true WHERE parser_revision=$1',[parser]);assert.deepEqual(await claims(),[]);
  });

  await t.test('new matching claims apply to archived records, real publisher retry cannot reseal',async()=>{
   scratch=await mkdtemp(join(tmpdir(),'condition-seal-fixture-'));
   const demo=hex(++serial),kind='condition_invulnerable',event_id=hash(`${demo}:30:1:7:${kind}:condition_rise_v1`);
   const sidecar={schema_version:2,source:{sha256:demo,parser_revision:parser,generation:1,condition_policy_sha256:conditionPolicySha256,ordering:'native-game-event-gap-1048576-v1',completeness:'complete',last_certain_tick:null},condition_summary:{native_messages:30,native_game_events:0,native_jump_family_present:false,counts:{emitted_rises:1}},events:[{event_id,source_ordinal:1,ordinal:1,kind,demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',actor:{steam_id:subject,identity_status:'corroborated',handle:null},target:null,actor_is_world:false,participants:[],evidence:{policy_sha256:conditionPolicySha256,native_message_ordinal:30,entity_index:1,serial_number:7,identity_epoch:2,previous_tick:99,interval_per_tick:0.015}}],event_order:[{event_id,order_numerator:1}]};
   const sid=(await admin.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
   await admin.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[demo,hex(serial+20000),sid,{source:{sha256:demo,incomplete:false,interval_per_tick:0.015}}]);
   const path=join(scratch,'gameplay.json');await writeFile(path,JSON.stringify(sidecar));const before=await policy();
   // New clients connect as fixture superuser then SET ROLE via connection options;
   // publishGameplay owns its own transaction and performs actual validation.
   const publisherUrl=new URL(url);publisherUrl.searchParams.set('options',`-c role=${owner}`);
   const args={sidecarPath:path,databaseUrl:publisherUrl.toString(),conditionParserRevision:parser};
   const result=await publishGameplay(args);assert.equal(result.events,1);const approved=await policy();assert.ok(BigInt(approved.generation)>BigInt(before.generation));assert.equal(approved.condition_revision_bindings.length,before.condition_revision_bindings.length+1);
   const added=approved.condition_revision_bindings.filter(x=>!before.condition_revision_bindings.some(y=>x[0]===y[0]&&x[1]===y[1]));
   assert.equal(added.length,1);const binding=added[0];assert.equal(binding[0],hash(JSON.stringify(sidecar)));
   assert.equal((await publishGameplay(args)).unchanged,true);assert.deepEqual(await policy(),approved);
   await admin.query('UPDATE catalog.gameplay_event_order SET order_numerator=2 WHERE gameplay_revision_id IN(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1)',[demo]);const revoked=await policy();assert.deepEqual(revoked.condition_revision_bindings,before.condition_revision_bindings);
   assert.equal((await publishGameplay(args)).unchanged,true);assert.deepEqual(await policy(),revoked);
   assert.equal(await ticketCount(),0);
  });

  await t.test('read-only API cannot inspect/grant/call private objects despite inherited default ACLs',async()=>{
   const access=(await readFile(new URL('access.sql',directory),'utf8')).replaceAll(':"reader"',reader);await admin.query(access);
   // Prove table/function ACL denial even with schema USAGE accidentally granted.
   await admin.query(`GRANT USAGE ON SCHEMA catalog TO ${reader}`);
   await admin.query('BEGIN');const visible=await seed(admin);await admin.query('COMMIT');
   const r=await client();await r.query('RESET ROLE');await r.query(`SET ROLE ${reader}`);await r.query('BEGIN READ ONLY');
   await r.query('SELECT * FROM serve.policy');
   const readerRows=async(rev,relation)=>(await r.query(`SELECT event_id FROM serve.${relation} WHERE snapshot_id=$1 AND demo_id=$2`,[rev.sid,rev.demo])).rows.map(row=>row.event_id);
   assert.deepEqual(await readerRows(old,'gameplay_events'),[]);assert.deepEqual(await readerRows(old,'gameplay_event_order'),[]);
   assert.deepEqual(await readerRows(legacyPublished,'gameplay_events'),legacyPublished.eventIds);
   assert.deepEqual(await readerRows(visible,'gameplay_events'),visible.eventIds);
   assert.deepEqual(await readerRows(visible,'gameplay_event_order'),visible.eventIds);
   assert.deepEqual(await readerRows(published,'gameplay_events'),[]);
   const row=(await r.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[visible.sid,visible.demo])).rows[0];
   for(const field of ['gameplay_revision_id','binding_sha256','policy_sha256','subject_steam_id','previous_tick','identity_epoch'])assert.equal(Object.hasOwn(row,field),false);
   for(const relation of ['condition_revision_seals','condition_revision_tickets','condition_snapshot_tickets','authorized_condition_revisions','valid_condition_revisions'])await denied(r,`SELECT * FROM catalog.${relation}`,e=>e.code==='42501');
   for(const sql of ['SELECT catalog.seal_condition_revision(1)','SELECT catalog.condition_revision_binding(1)'])await denied(r,sql,e=>e.code==='42501');
   await denied(r,`GRANT SELECT ON catalog.condition_revision_seals TO ${reader}`,e=>['42501','25006'].includes(e.code));
   await r.query('ROLLBACK');
   assert.equal((await admin.query("SELECT has_table_privilege($1,'catalog.condition_revision_seals','SELECT') ok",[group])).rows[0].ok,false);
   assert.equal((await admin.query("SELECT has_function_privilege($1,'catalog.seal_condition_revision(bigint)','EXECUTE') ok",[group])).rows[0].ok,false);
  });

  await t.test('source publication continues past 16,000 transport bindings',async()=>{
   await rollbackCase(async()=>{
    await admin.query(`INSERT INTO catalog.condition_revision_seals(gameplay_revision_id,digest,binding_sha256,parser_revision,speech_revision_id)
      SELECT 100000+i,lpad(i::text,64,'0'),lpad(i::text,64,'0'),$1,1 FROM generate_series(1,20001) i`,[parser]);
    const before=(await policy()).condition_revision_bindings.length;assert.ok(before>=20001);
    const rev=await seed(admin,{seal:false});await finalizeConditionRevision(admin,rev.rid);
    assert.equal((await policy()).condition_revision_bindings.length,before+1);
   });
  });
 } finally {
  if(connected)await cleanupFixture({admin,connections,owner,reader,group,createdRoles,schemaIds,defaults,scratch,remove:rm});
  else await admin.end();
 }
});

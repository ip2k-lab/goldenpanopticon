import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile,readdir} from 'node:fs/promises';
import {randomBytes,createHash} from 'node:crypto';
import {publishChat} from './chat.mjs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {preparePlayerEvents,publishPlayerEvents,playerEventId} from './player-events.mjs';
import {registry,descriptors,descriptorFingerprint,registrySha256,registrySql} from './player-event-registry.mjs';
const demo='a'.repeat(64), binary='b'.repeat(64), digest='d'.repeat(64);
const a='76561197960265729', b='76561197960265730';
const pins={expectedDemoSha256:demo,expectedExtractorSha256:binary};
const fixture=()=>({schema_version:1,source:{sha256:demo,generation:1,extractor_revision:'sha256:'+binary,completeness:'complete',last_certain_tick:null},census:[...descriptors.map(d=>({descriptor_sha256:d.descriptor_sha256,native_name:d.native_name,observed_count:1,unresolved_count:0})),{descriptor_sha256:'f'.repeat(64),native_name:'unfamiliar_native_synthetic',observed_count:2,unresolved_count:2},{descriptor_sha256:'1'.repeat(64),native_name:'player_death',observed_count:3,unresolved_count:0}],events:descriptors.map((d,i)=>({event_id:playerEventId(demo,i+1,d.descriptor_sha256),source_ordinal:i+1,descriptor_sha256:d.descriptor_sha256,demo_tick:100+i,demo_time_ms:1500+i,time_basis:'server_info_interval_per_tick',participants_complete:true,participants:d.roles.map((r,j)=>({role:r.role,steam_id:j?a:b,identity_status:'corroborated'}))}))});
const prepare=p=>preparePlayerEvents(p,digest,pins);

test('pinned registry seeds exact source-controlled shapes with schema1 non-overlap',async()=>{
 const sql=await readFile(new URL('../../db/013_controlpoint_touches.sql',import.meta.url),'utf8');
 assert.ok(sql.includes(registrySql()),'Migration registry block must be regenerated from manifest');
 const lock=await readFile(new URL('../../extractor/Cargo.lock',import.meta.url),'utf8');
 assert.ok(lock.includes(`name = "tf-demo-parser"\nversion = "${registry.provenance.version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${registry.provenance.crate_sha256}"`));
 assert.equal(new Set(descriptors.map(d=>d.descriptor_sha256)).size,9);
 for (const d of descriptors) {
  assert.ok(!registry.schema1_names.includes(d.native_name));
  assert.equal(descriptorFingerprint(d.native_name,[...d.fields].reverse()),d.descriptor_sha256);
  assert.ok(d.fields.every(f=>['Short','Byte','Boolean','Float'].includes(f.kind)));
  assert.ok(d.roles.every(r=>d.fields.some(f=>f.name===r.field && f.kind==='Short')));
 }
 const existing=await readFile(new URL('./gameplay.mjs',import.meta.url),'utf8');
 const names=[...existing.matchAll(/const kinds = new Set\(\[([^\]]+)\]/g)][0][1].match(/'[^']+'/g).map(n=>n.slice(1,-1));
 assert.deepEqual([...registry.schema1_names].sort(),names.sort());
});

test('packet validates independent provenance, complete roles, clocks, stable IDs and census',()=>{
 assert.equal(prepare(fixture()).events.length,9);
 assert.throws(()=>preparePlayerEvents(fixture(),digest),/independent/);
 assert.throws(()=>preparePlayerEvents(fixture(),digest,{...pins,expectedDemoSha256:'e'.repeat(64)}),/pin mismatch/);
 assert.throws(()=>preparePlayerEvents(fixture(),digest,{...pins,expectedExtractorSha256:'e'.repeat(64)}),/pin mismatch/);
 for (const mutate of [
  p=>p.events[0].participants_complete=false,
  p=>p.events[0].participants.pop(),
  p=>p.events[0].participants.reverse(),
  p=>p.events[0].participants.push({...p.events[0].participants[0]}),
  p=>p.events[0].participants[0].identity_status='unresolved',
  p=>p.events[0].participants[0].ip='synthetic',
  p=>p.events[0].participants[0].metadata={text:'synthetic'},
  p=>p.events[0].location={x:1,y:2,z:3},
  p=>p.events[0].event_id='0'.repeat(64),
  p=>p.events[0].demo_tick=null,
  p=>p.events[0].demo_time_ms=null,
  p=>p.events[0].time_basis='synthetic-private-string',
  p=>p.census[0].native_name='synthetic-private-string',
  p=>p.census[0].observed_count++,
  p=>p.events[0].descriptor_sha256='f'.repeat(64),
  p=>p.source.extractor_revision='mutable-revision',
 ]) {const p=fixture();mutate(p);assert.throws(()=>prepare(p));}
 const p=fixture();p.events[0].participants[1].steam_id=p.events[0].participants[0].steam_id;
 assert.equal(prepare(p).events[0].participants.length,2,'Same person in different semantic roles is retained');
 const next=fixture();next.source.generation++;
 assert.deepEqual(prepare(next).events.map(e=>e.event_id),prepare(fixture()).events.map(e=>e.event_id));
});

// Every run creates its own template0 database, applies numbered migrations and
// drops it. TEST_DATABASE_URL is only an admin endpoint fallback for normal CI;
// no shared publisher schema or fixture data is read or changed.
async function disposableDatabase(run) {
 const endpoint=process.env.PLAYER_EVENTS_TEST_DATABASE_URL??process.env.TEST_DATABASE_URL;
 const url=new URL(endpoint), name='tf2_player_events_'+process.pid+'_'+randomBytes(5).toString('hex');
 const reader=name+'_reader';
 url.pathname='/postgres'; const admin=new pg.Client({connectionString:url.href});await admin.connect();
 let db;
 try {
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  url.pathname='/'+name;db=new pg.Client({connectionString:url.href});await db.connect();
  const migrations=new URL('../../db/',import.meta.url);
  for (const f of (await readdir(migrations)).filter(f=>/^\d{3}_.*\.sql$/.test(f)).sort()) await db.query(await readFile(new URL(f,migrations),'utf8'));
  await run(db,url.href,reader);
 } finally {
  if (db) await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS ${reader}`);
  await admin.end();
 }
}

test('real PostgreSQL: automated registry, isolated replay, non-speakers and every participant opt-out', {skip:!(process.env.PLAYER_EVENTS_TEST_DATABASE_URL??process.env.TEST_DATABASE_URL)},async()=>{
 await disposableDatabase(async(db,url,reader)=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'player-events-')),file=path.join(dir,'packet.json');
  const save=async p=>writeFile(file,JSON.stringify(p));
  const publish=()=>publishPlayerEvents({packetPath:file,databaseUrl:url,...pins});
  const rows=async snapshot=>(await db.query('SELECT * FROM serve.player_events WHERE snapshot_id=$1 ORDER BY source_ordinal',[snapshot])).rows;
  try {
   const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
   const speech=(await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4) RETURNING revision_id',[demo,'e'.repeat(64),sid,{source:{sha256:demo,session_at:'2026-01-01T00:00:00Z'},clips:[]}])).rows[0].revision_id;
   assert.equal((await db.query('SELECT * FROM catalog.clips')).rowCount,0,'No participant has to speak');
   assert.equal((await db.query('SELECT * FROM catalog.player_event_descriptors WHERE reviewed')).rowCount,9,'Migration automatically registers reviewed source mappings');
   const p=fixture();await save(p);
   await db.query('UPDATE catalog.revisions SET manifest=$1 WHERE revision_id=$2',[{source:{sha256:'f'.repeat(64)}},speech]);
   await assert.rejects(publish(),/speech source pin mismatch/);
   await db.query('UPDATE catalog.revisions SET manifest=$1 WHERE revision_id=$2',[{source:{sha256:demo,session_at:'2026-01-01T00:00:00Z'}},speech]);
   const concurrent=await Promise.all([publish(),publish()]);
   assert.equal(concurrent.filter(x=>x.unchanged).length,1);
   const first=concurrent.find(x=>!x.unchanged);
   const original=await rows(first.snapshot_id);assert.equal(original.length,9);
   const finalityRows=async snapshot=>(await db.query('SELECT source_kind,completeness,last_certain_tick FROM serve.player_event_source_finality WHERE snapshot_id=$1 AND demo_id=$2',[snapshot,demo])).rows;
   assert.deepEqual(await finalityRows(first.snapshot_id),[{source_kind:'native',completeness:'complete',last_certain_tick:null}]);
   const chat={schema_version:1,demo_sha256:demo,parser_revision:binary,generation:1,completeness:'truncated',last_certain_tick:38762,entries:[]};
   const chatRaw=JSON.stringify(chat),chatFile=path.join(dir,'chat.json');await writeFile(chatFile,chatRaw);
   const chatResult=await publishChat({sidecarPath:chatFile,databaseUrl:url,expectedSidecarSha256:createHash('sha256').update(chatRaw).digest('hex'),expectedParserRevision:binary});
   const sources=await finalityRows(chatResult.snapshot_id);
   assert.deepEqual(sources.sort((x,y)=>x.source_kind.localeCompare(y.source_kind)),[
    {source_kind:'chat',completeness:'truncated',last_certain_tick:'38762'},
    {source_kind:'native',completeness:'complete',last_certain_tick:null}
   ]);
   assert.equal(original[0].recorded_at.toISOString(),'2026-01-01T00:00:00.000Z');
   assert.equal(original[0].recorded_at_basis,'source.session_at_listing');
   assert.deepEqual(original[0].participants,p.events[0].participants.map(({role,steam_id})=>({role,steam_id})));
   assert.deepEqual(Object.keys(original[0]).sort(),['snapshot_id','demo_id','event_id','source_ordinal','native_name','demo_tick','demo_time_ms','time_basis','recorded_at','recorded_at_basis','participants'].sort());
   assert.equal((await db.query('SELECT * FROM catalog.player_event_census WHERE native_name=$1',['unfamiliar_native_synthetic'])).rowCount,1);
   assert.equal((await db.query('SELECT extractor_sha256,registry_sha256 FROM catalog.player_event_revisions')).rows[0].registry_sha256,registrySha256);
   await db.query(`CREATE ROLE ${reader} NOLOGIN`);
   await db.query(`GRANT USAGE ON SCHEMA serve TO ${reader}; GRANT SELECT ON serve.player_events,serve.player_event_source_finality TO ${reader}`);
   await db.query(`SET ROLE ${reader}`);assert.equal((await rows(first.snapshot_id)).length,9);assert.equal((await finalityRows(first.snapshot_id)).length,1);
   assert.deepEqual(await finalityRows(chatResult.snapshot_id),[{source_kind:'native',completeness:'complete',last_certain_tick:null}]);
   await db.query('RESET ROLE');
   await db.query(`REVOKE SELECT ON serve.player_events FROM ${reader}`);
   await db.query(`SET ROLE ${reader}`);
   assert.equal((await finalityRows(first.snapshot_id)).length,0);
   assert.equal((await finalityRows(chatResult.snapshot_id)).length,0);
   await db.query('RESET ROLE');
   await db.query(`GRANT SELECT (snapshot_id,demo_id) ON serve.player_events TO ${reader}`);
   await db.query(`SET ROLE ${reader}`);
   assert.equal((await db.query('SELECT snapshot_id,demo_id FROM serve.player_events WHERE snapshot_id=$1',[first.snapshot_id])).rowCount,9);
   assert.equal((await finalityRows(first.snapshot_id)).length,0,'column-only source grant does not enable finality');
   await db.query('RESET ROLE');
   await db.query(`REVOKE SELECT (snapshot_id,demo_id) ON serve.player_events FROM ${reader}`);
   await db.query(`GRANT SELECT ON serve.player_chat TO ${reader}`);
   await db.query(`SET ROLE ${reader}`);
   assert.equal((await finalityRows(chatResult.snapshot_id)).length,0,'empty chat has no permitted visibility witness');
   await db.query('RESET ROLE');
   await db.query(`GRANT SELECT ON serve.player_events TO ${reader}`);
   await db.query(`SET ROLE ${reader}`);
   assert.equal((await finalityRows(chatResult.snapshot_id)).length,2);
   await assert.rejects(db.query('SELECT * FROM catalog.player_event_census'),{code:'42501'});
   await db.query('RESET ROLE');
   p.source.generation=2;p.source.completeness='truncated';p.source.last_certain_tick=1;await save(p);const second=await publish();
   const finality=(await db.query('SELECT completeness,last_certain_tick FROM catalog.player_event_revisions ORDER BY generation')).rows;
   assert.deepEqual(finality,[{completeness:'complete',last_certain_tick:null},{completeness:'truncated',last_certain_tick:'1'}]);
   await assert.rejects(db.query("UPDATE catalog.player_event_revisions SET last_certain_tick=NULL WHERE generation=2"),{code:'23514'});
   await assert.rejects(db.query("UPDATE catalog.player_event_revisions SET last_certain_tick=4294967296 WHERE generation=2"),{code:'23514'});
   assert.deepEqual((await rows(second.snapshot_id)).map(e=>e.event_id),original.map(e=>e.event_id));
   p.source.generation=1;await save(p);await assert.rejects(publish(),/stale/);
   p.source.generation=2;p.census.at(-1).observed_count++;await save(p);await assert.rejects(publish(),/conflicting/);
   p.census.at(-1).observed_count--;await save(p);
   const speechSid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
   await db.query('UPDATE catalog.revisions SET valid_to=$1 WHERE revision_id=$2',[speechSid,speech]);
   await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[demo,'0'.repeat(64),speechSid,{source:{sha256:demo,session_at:'2026-01-01T00:00:00Z'},clips:[]}]);
   assert.equal((await rows(speechSid)).length,0);
   const rebound=await publish();assert.equal((await rows(rebound.snapshot_id)).length,9);
   const snapshots=[first.snapshot_id,second.snapshot_id,rebound.snapshot_id];
   for (const id of [a,b]) {
    await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[id]);
    for (const snapshot of snapshots) {
     const visible=await rows(snapshot);
     assert.ok(visible.every(e=>e.participants.every(p=>p.steam_id!==id)));
     if (!visible.length) assert.equal((await finalityRows(snapshot)).length,0);
     assert.equal(visible.filter(e=>e.native_name==='player_healed').length,0,'Either human role suppresses the entire event');
    }
    await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id=$1',[id]);
   }
   const rid=(await db.query('SELECT player_event_revision_id FROM catalog.player_event_revisions WHERE valid_to IS NULL')).rows[0].player_event_revision_id;
   const healed=p.events[0];
   for (const participants of [healed.participants.slice(0,1),[healed.participants[0],{...healed.participants[1],identity_status:'unresolved'}],{},null]) {
    await db.query('UPDATE catalog.player_events SET participants=$1::jsonb WHERE player_event_revision_id=$2 AND event_id=$3',[JSON.stringify(participants),rid,healed.event_id]);
    assert.equal((await rows(rebound.snapshot_id)).filter(e=>e.event_id===healed.event_id).length,0);
   }
   await db.query('UPDATE catalog.player_events SET participants=$1::jsonb WHERE player_event_revision_id=$2 AND event_id=$3',[JSON.stringify(healed.participants.map(p=>({...p,metadata:{ip:'synthetic-private'}}))),rid,healed.event_id]);
   assert.ok(!JSON.stringify(await rows(rebound.snapshot_id)).includes('synthetic-private'));
   const epoch=(await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch;
   await db.query('UPDATE catalog.player_event_descriptors SET reviewed=false WHERE descriptor_sha256=$1',[healed.descriptor_sha256]);
   assert.ok(BigInt((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch)>BigInt(epoch));
   for (const snapshot of snapshots) assert.equal((await rows(snapshot)).filter(e=>e.event_id===healed.event_id).length,0);
   await assert.rejects(publish(),/revoked/);
   await db.query('UPDATE catalog.player_event_descriptors SET reviewed=true,native_name=$2 WHERE descriptor_sha256=$1',[healed.descriptor_sha256,'synthetic_private_name']);
   assert.equal((await rows(rebound.snapshot_id)).filter(e=>e.event_id===healed.event_id).length,0);
   await db.query('UPDATE catalog.player_event_descriptors SET native_name=$2 WHERE descriptor_sha256=$1',[healed.descriptor_sha256,'player_healed']);
   await db.query("INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source,withdrawn) VALUES($1,'synthetic-withdrawal','synthetic',1,1,$2,'{}',true)",[speech,'1'.repeat(64)]);
   assert.equal((await db.query('SELECT * FROM serve.player_events')).rowCount,0,'Historical speech withdrawal suppresses all generations');
   await db.query(`DROP OWNED BY ${reader}; DROP ROLE ${reader}`);
  } finally {await rm(dir,{recursive:true,force:true});}
 });
});

test('requires explicit packet finality without treating the tick as a maximum',()=>{
 const p=fixture();
 assert.equal(prepare(p).completeness,'complete');
 p.source.completeness='truncated';p.source.last_certain_tick=1;
 assert.equal(prepare(p).lastCertainTick,1);
 for(const value of [null,-1,4294967296,1.5,'1']) {p.source.last_certain_tick=value;assert.throws(()=>prepare(p));}
 p.source.completeness='complete';p.source.last_certain_tick=1;assert.throws(()=>prepare(p));
 delete p.source.last_certain_tick;assert.throws(()=>prepare(p));
});

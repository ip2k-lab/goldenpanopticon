import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir,mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import {descriptors,descriptorFingerprint,descriptorByHash,registrySha256,legacyRegistrySha256,legacyDescriptorSha256s,registrySql,registryProvenanceSql} from './player-event-registry.mjs';
import {preparePlayerEvents,publishPlayerEvents,playerEventId} from './player-events.mjs';

const expectedTouches=[
 ['controlpoint_starttouch','59586b8c2f1ddd9bce99e253d972cd039615b8987bd7fbc425676b2819269f1e'],
 ['controlpoint_endtouch','511bff916255a44932f658092b485e21537dbd286f08838ab226f80a8dea78f2'],
];
const demo='a'.repeat(64),binary='b'.repeat(64),a='76561197960265729',b='76561197960265730';
const pins={expectedDemoSha256:demo,expectedExtractorSha256:binary};
const digest='d'.repeat(64);
const packet=()=>({schema_version:1,source:{sha256:demo,generation:3,extractor_revision:'sha256:'+binary,completeness:'complete',last_certain_tick:null},census:expectedTouches.map(([native_name,descriptor_sha256])=>({native_name,descriptor_sha256,observed_count:1,unresolved_count:0})),events:expectedTouches.map(([,descriptor_sha256],i)=>({event_id:playerEventId(demo,101+i,descriptor_sha256),source_ordinal:101+i,descriptor_sha256,demo_tick:1001+i,demo_time_ms:15015+i,time_basis:'server_info_interval_per_tick',participants_complete:true,participants:[{role:'subject',steam_id:i?b:a,identity_status:'corroborated'}]}))});
const prepare=p=>preparePlayerEvents(p,digest,pins);
const sql012=()=>readFile(new URL('../../db/012_player_events.sql',import.meta.url),'utf8');
const sql013=()=>readFile(new URL('../../db/013_controlpoint_touches.sql',import.meta.url),'utf8');

test('touch fingerprints and entity basis are exact; historical trust is closed per descriptor',()=>{
 assert.equal(descriptors.length,9);
 assert.equal(registrySha256,'359323a1d06a9e4fea3e70c24019514869b87b6bca49fe4417591890afa5e232');
 assert.equal(legacyRegistrySha256,'2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3');
 assert.equal(legacyDescriptorSha256s.length,7);
 assert.deepEqual(descriptors.filter(d=>!legacyDescriptorSha256s.includes(d.descriptor_sha256)).map(d=>d.native_name),expectedTouches.map(([name])=>name));
 for (const [name,hash] of expectedTouches) {
  assert.equal(descriptorFingerprint(name,[{name:'player',kind:'Short'},{name:'area',kind:'Short'}]),hash);
  assert.deepEqual(descriptorByHash.get(hash).roles,[{field:'player',role:'subject',id_basis:'one_based_entity_slot'}]);
 }
});

test('013 preserves immutable012 and its full serving/grant gates plus exact provenance',async()=>{
 const old=await sql012(),upgrade=await sql013();
 assert.equal(createHash('sha256').update(old).digest('hex'),'8f2d22862f7163aa7d935ceb92f6f2bf04c2032ff5ad02cdbd48ae7721ebc6dd');
 assert.ok(upgrade.includes(registrySql()));assert.ok(upgrade.includes(registryProvenanceSql()));
 const addedGate='\nAND EXISTS (SELECT 1 FROM catalog.player_event_registry_provenance provenance\n WHERE provenance.registry_sha256=g.registry_sha256 AND provenance.descriptor_sha256=e.descriptor_sha256)';
 const originalView=old.slice(old.indexOf('CREATE VIEW serve.player_events AS'),old.indexOf('REVOKE ALL ON catalog.player_event_registry'));
 const updatedView=upgrade.slice(upgrade.indexOf('CREATE OR REPLACE VIEW serve.player_events AS'),upgrade.indexOf('REVOKE ALL ON catalog.player_event_registry_provenance'));
 assert.equal(updatedView.replace('CREATE OR REPLACE VIEW','CREATE VIEW').replace(addedGate,''),originalView);
 assert.ok(!/\b(GRANT|DROP VIEW|DELETE FROM catalog\.player_event|UPDATE catalog\.player_event_(?:events|revisions|descriptors))\b/i.test(upgrade));
 assert.ok(!/max\s*\(\s*version/i.test(upgrade));
});

test('touch DTO accepts only complete subject/account rows; unknown shapes/scalars stay private',()=>{
 const result=prepare(packet());assert.equal(result.events.length,2);
 assert.deepEqual(result.events[0].participants,[{role:'subject',steam_id:a,identity_status:'corroborated'}]);
 for (const mutate of [
  p=>p.events[0].participants=[],
  p=>p.events[0].participants[0].role='attacker',
  p=>p.events[0].participants.push({...p.events[0].participants[0]}),
  p=>p.events[0].participants[0].identity_status='unresolved',
  p=>p.events[0].participants[0].steam_id='1',
  p=>p.events[0].participants[0].entity_index=1,
  p=>p.events[0].area=1,
  p=>p.events[0].player=1,
  p=>p.events[0].context={area:1},
  p=>p.census[0].native_name='synthetic_unreviewed_name',
  p=>p.events[0].participants_complete=false,
 ]) {const p=packet();mutate(p);assert.throws(()=>prepare(p));}
 const alteredShapes=[
  [{name:'player',kind:'Byte'},{name:'area',kind:'Short'}],
  [{name:'player',kind:'Short'},{name:'area',kind:'String'}],
  [{name:'player',kind:'Short'}],
  [{name:'player',kind:'Short'},{name:'player',kind:'Short'},{name:'area',kind:'Short'}],
  [{name:'player',kind:'Short'},{name:'area',kind:'Short'},{name:'userid',kind:'Short'}],
 ];
 for (const fields of alteredShapes) {
  const p=packet(),hash=descriptorFingerprint('controlpoint_starttouch',fields);
  p.census[0].descriptor_sha256=hash;p.events[0].descriptor_sha256=hash;p.events[0].event_id=playerEventId(demo,101,hash);
  assert.throws(()=>prepare(p),/unregistered/);
  p.events.shift();p.census[0].unresolved_count=1;
  assert.equal(prepare(p).census[0].descriptor_sha256,hash,'Unknown observation remains private census');
 }
});

const endpoint=process.env.PLAYER_EVENTS_TEST_DATABASE_URL??process.env.TEST_DATABASE_URL;
if (process.env.PLAYER_EVENTS_TOUCH_REQUIRE_PG==='1' && !endpoint) throw Error('Explicit disposable PostgreSQL endpoint required; no skipped acceptance');

// This fixture is intentionally run by root only when headroom clears. An
// independent login session, not SET ROLE, exercises the actual reader grants.
test('PostgreSQL: 012 registry7 history upgrades idempotently to013 registry9 with exact provenance and reader gates',{skip:!endpoint},async()=>{
 const token=randomBytes(5).toString('hex'),name=`tf2_touch_${process.pid}_${token}`,reader=name+'_reader';
 const adminUrl=new URL(endpoint);adminUrl.pathname='/postgres';
 const admin=new pg.Client({connectionString:adminUrl.href});await admin.connect();
 let db,readOnly;let scratch;
 try {
  const version=Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num);
  if (process.env.PLAYER_EVENTS_TOUCH_REQUIRE_PG18==='1') assert.ok(version>=180000 && version<190000,'This acceptance requires PostgreSQL18');
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  const url=new URL(adminUrl);url.pathname='/'+name;db=new pg.Client({connectionString:url.href});await db.connect();
  const migrations=new URL('../../db/',import.meta.url);
  for (const f of (await readdir(migrations)).filter(f=>/^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0,3))<=12).sort()) await db.query(await readFile(new URL(f,migrations),'utf8'));
  await db.query(await readFile(new URL('022_partial_demo_provenance.sql',migrations),'utf8'));
  assert.equal((await db.query('SELECT * FROM catalog.player_event_registry')).rowCount,7);
  const sid1=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
  const sid2=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
  const speech=(await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4) RETURNING revision_id',[demo,'c'.repeat(64),sid1,{source:{sha256:demo,session_at:'2026-01-01T00:00:00Z'}}])).rows[0].revision_id;
  const hurt=descriptors.find(d=>d.native_name==='player_hurt'),oldEvent=playerEventId(demo,1,hurt.descriptor_sha256);
  const oldParticipants=[{role:'attacker',steam_id:a,identity_status:'corroborated'},{role:'victim',steam_id:b,identity_status:'corroborated'}];
  for (const [generation,from,to] of [[1,sid1,sid2],[2,sid2,null]]) {
   const rid=(await db.query('INSERT INTO catalog.player_event_revisions(demo_id,digest,generation,extractor_revision,extractor_sha256,registry_sha256,speech_revision_id,valid_from,valid_to,completeness) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING player_event_revision_id',[demo,String(generation).repeat(64),generation,'sha256:'+binary,binary,legacyRegistrySha256,speech,from,to,'complete'])).rows[0].player_event_revision_id;
   await db.query('INSERT INTO catalog.player_events(player_event_revision_id,event_id,source_ordinal,descriptor_sha256,demo_tick,demo_time_ms,time_basis,participants) VALUES($1,$2,1,$3,100,1500,$4,$5)',[rid,oldEvent,hurt.descriptor_sha256,'server_info_interval_per_tick',JSON.stringify(oldParticipants)]);
  }
  const oldRows=(await db.query('SELECT * FROM catalog.player_event_revisions ORDER BY generation')).rows;
  const oldEvents=(await db.query('SELECT * FROM catalog.player_events ORDER BY player_event_revision_id')).rows;
  const unused=descriptors.find(d=>d.native_name==='player_builtobject');
  await db.query('UPDATE catalog.player_event_descriptors SET reviewed=false WHERE descriptor_sha256=$1',[unused.descriptor_sha256]);
  const password=randomBytes(24).toString('hex');
  await admin.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
  await db.query(`GRANT USAGE ON SCHEMA serve TO ${reader}; GRANT SELECT ON serve.player_events TO ${reader}`);
  const readUrl=new URL(url);readUrl.username=reader;readUrl.password=password;
  readOnly=new pg.Client({connectionString:readUrl.href});await readOnly.connect();
  assert.equal((await readOnly.query('SELECT current_user')).rows[0].current_user,reader);
  const visible=async snapshot=>(await readOnly.query('SELECT * FROM serve.player_events WHERE snapshot_id=$1 ORDER BY source_ordinal',[snapshot])).rows;
  assert.equal((await visible(sid1)).length,1);assert.equal((await visible(sid2)).length,1);
  const scratchRoot=new URL('../../.touch-registry-work/',import.meta.url);await mkdir(scratchRoot,{recursive:true});
  scratch=await mkdtemp(new URL('fixture-',scratchRoot).pathname);
  const packetPath=path.join(scratch,'synthetic-packet.json');const p=packet();
  const save=()=>writeFile(packetPath,JSON.stringify(p));await save();
  const publish=()=>publishPlayerEvents({packetPath,databaseUrl:url.href,...pins});
  await assert.rejects(publish(),/SQL registry pin mismatch/,'Registry9 publisher must not write against registry7 SQL');
  const upgrade=await sql013();const epoch=(await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch;
  await db.query(upgrade);
  assert.equal((await db.query('SELECT * FROM catalog.player_event_registry')).rowCount,9);
  assert.equal((await db.query('SELECT * FROM catalog.player_event_registry_provenance')).rowCount,16);
  assert.deepEqual((await db.query('SELECT * FROM catalog.player_event_revisions ORDER BY generation')).rows,oldRows);
  assert.deepEqual((await db.query('SELECT * FROM catalog.player_events ORDER BY player_event_revision_id')).rows,oldEvents);
  assert.equal((await db.query('SELECT reviewed FROM catalog.player_event_descriptors WHERE descriptor_sha256=$1',[unused.descriptor_sha256])).rows[0].reviewed,false);
  assert.ok(BigInt((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch)>BigInt(epoch));
  const epochAfter=(await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch;
  await db.query(upgrade);
  assert.equal((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch,epochAfter,'Second013 application does not change epoch or review state');
  for (const snapshot of [sid1,sid2]) assert.equal((await visible(snapshot))[0].event_id,oldEvent);
  await assert.rejects(readOnly.query('SELECT * FROM catalog.player_event_registry_provenance'),{code:'42501'});
  await assert.rejects(readOnly.query('SELECT * FROM catalog.player_event_census'),{code:'42501'});
  assert.equal((await readOnly.query("SELECT has_table_privilege(current_user,'serve.player_events','INSERT,UPDATE,DELETE') AS writable")).rows[0].writable,false);
  await assert.rejects(readOnly.query('UPDATE catalog.player_event_descriptors SET reviewed=false'),{code:'42501'});
  const third=await publish();assert.equal(third.events,2);assert.equal((await publish()).unchanged,true);
  const current=(await db.query('SELECT * FROM catalog.player_event_revisions WHERE valid_to IS NULL')).rows[0];
  assert.equal(current.registry_sha256,registrySha256);assert.equal(current.generation,'3');
  assert.deepEqual((await visible(third.snapshot_id)).map(e=>e.native_name),expectedTouches.map(([n])=>n));
  assert.deepEqual((await visible(third.snapshot_id))[0].participants,[{role:'subject',steam_id:a}]);
  assert.ok(!(await visible(third.snapshot_id)).some(e=>'area' in e || 'player' in e || 'context' in e));
  for (const id of [a,b]) {
   await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[id]);
   for (const snapshot of [sid1,sid2,third.snapshot_id]) assert.ok((await visible(snapshot)).every(e=>e.participants.every(p=>p.steam_id!==id)));
   for (const snapshot of [sid1,sid2]) assert.equal((await visible(snapshot)).length,0,'Either historical participant opts out whole event');
   assert.equal((await visible(third.snapshot_id)).length,1,'Other allowed touch remains visible');
   await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id=$1',[id]);
  }
  for (const untrusted of [legacyRegistrySha256,'e'.repeat(64)]) {
   await db.query('UPDATE catalog.player_event_revisions SET registry_sha256=$1 WHERE player_event_revision_id=$2',[untrusted,current.player_event_revision_id]);
   assert.equal((await visible(third.snapshot_id)).length,0,'Oldhash+touch and arbitrary hash are not approved provenance');
   assert.equal((await visible(sid1)).length,1,'Legitimate registry7 history survives');
  }
  await db.query('UPDATE catalog.player_event_revisions SET registry_sha256=$1 WHERE player_event_revision_id=$2',[registrySha256,current.player_event_revision_id]);
  const subject=p.events[0];
  for (const participants of [[],[{...subject.participants[0],role:'attacker'}],[{...subject.participants[0],identity_status:'unresolved'}]]) {
   await db.query('UPDATE catalog.player_events SET participants=$1 WHERE player_event_revision_id=$2 AND event_id=$3',[JSON.stringify(participants),current.player_event_revision_id,subject.event_id]);
   assert.ok((await visible(third.snapshot_id)).every(e=>e.event_id!==subject.event_id));
  }
  await db.query('UPDATE catalog.player_events SET participants=$1 WHERE player_event_revision_id=$2 AND event_id=$3',[JSON.stringify(subject.participants),current.player_event_revision_id,subject.event_id]);
  await db.query('UPDATE catalog.player_event_descriptors SET reviewed=false WHERE descriptor_sha256=$1',[subject.descriptor_sha256]);
  const revokedEpoch=(await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch;
  await db.query(upgrade);assert.equal((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch,revokedEpoch);
  await assert.rejects(publish(),/revoked/);assert.equal((await visible(third.snapshot_id)).length,1);
  await db.query('UPDATE catalog.player_event_descriptors SET reviewed=true WHERE descriptor_sha256=$1',[subject.descriptor_sha256]);
  for (const generation of [2,3]) {
   p.source.generation=generation;if (generation===3) p.events[0].demo_time_ms++;
   await save();await assert.rejects(publish(),/stale or conflicting/);
  }
  p.events[0].demo_time_ms--;p.source.generation=3;await save();
  await db.query(registrySql().replaceAll(registrySha256,'e'.repeat(64)));
  await assert.rejects(publish(),/SQL registry pin mismatch/);
  await db.query(upgrade);
  await db.query("INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,'synthetic-touch-withdrawal','synthetic',1,1,$2,'{}')",[speech,'f'.repeat(64)]);
  await db.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('synthetic-touch-withdrawal')");
  for (const snapshot of [sid1,sid2,third.snapshot_id]) assert.equal((await visible(snapshot)).length,0);
  await db.query("DELETE FROM catalog.withdrawals WHERE clip_id='synthetic-touch-withdrawal'");
  await db.query("UPDATE catalog.clips SET withdrawn=true WHERE clip_id='synthetic-touch-withdrawal'");
  for (const snapshot of [sid1,sid2,third.snapshot_id]) assert.equal((await visible(snapshot)).length,0);
  await db.query("UPDATE catalog.clips SET withdrawn=false WHERE clip_id='synthetic-touch-withdrawal'");
  const speechSnapshot=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
  await db.query('UPDATE catalog.revisions SET valid_to=$1 WHERE revision_id=$2',[speechSnapshot,speech]);
  await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[demo,'9'.repeat(64),speechSnapshot,{source:{sha256:demo,session_at:'2026-01-02T00:00:00Z'}}]);
  assert.equal((await visible(speechSnapshot)).length,0,'Speech binding still hides stale current clocks');
  const rebound=await publish();assert.deepEqual((await visible(rebound.snapshot_id)).map(e=>e.event_id),p.events.map(e=>e.event_id));
  for (const snapshot of [sid1,sid2]) assert.equal((await visible(snapshot))[0].event_id,oldEvent);
  assert.equal((await db.query('SELECT registry_sha256 FROM catalog.player_event_revisions WHERE generation<3')).rows.every(r=>r.registry_sha256===legacyRegistrySha256),true);
 } finally {
  if (readOnly) await readOnly.end();if (db) await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);await admin.query(`DROP ROLE IF EXISTS ${reader}`);await admin.end();
  if (scratch) await rm(scratch,{recursive:true,force:true});
 }
});

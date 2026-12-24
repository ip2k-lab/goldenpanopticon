// Requires an EMPTY isolated database named condition_rises. No container/service creation.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import pg from 'pg';
import {conditionPolicySha256,conditionKinds,insertConditionSources,insertConditionOrdering} from './gameplay-conditions.mjs';
import {prepareGameplay} from './gameplay.mjs';
const url=process.env.CONDITION_RISES_TEST_DATABASE_URL;
const steam='76561197960265729',other='76561197960265730',demo='a'.repeat(64),revision='b'.repeat(64),digest='c'.repeat(64);
const sidecar=()=>{const value=({schema_version:2,source:{sha256:demo,parser_revision:revision,generation:1,condition_policy_sha256:conditionPolicySha256,ordering:'native-game-event-gap-1048576-v1',completeness:'complete',last_certain_tick:null},condition_summary:{native_messages:40,native_game_events:2,native_jump_family_present:false,counts:{emitted_rises:3}},events:conditionKinds.map((kind,i)=>({event_id:createHash('sha256').update(`${demo}:30:1:7:${kind}:condition_rise_v1`).digest('hex'),source_ordinal:i+1,ordinal:i+1,kind,demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',actor:{steam_id:steam,identity_status:'corroborated',handle:null},target:null,actor_is_world:false,participants:[],evidence:{policy_sha256:conditionPolicySha256,native_message_ordinal:30,entity_index:1,serial_number:7,identity_epoch:2,previous_tick:99,interval_per_tick:0.015}}))});value.event_order=value.events.map((e,i)=>({event_id:e.event_id,order_numerator:1048576+i+1}));return value;};

test('actual015: proof pins, opt-outs, retained snapshots, rejection, policy epoch, no duplicate jump and private reader', {skip:!url,timeout:30000},async()=>{
 const db=new pg.Client({connectionString:url});await db.connect();
 try{
  assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'condition_rises');
  const spaces=await db.query("SELECT to_regnamespace('catalog') AS catalog,to_regnamespace('serve') AS serve");assert.equal(spaces.rows[0].catalog,null);assert.equal(spaces.rows[0].serve,null);
  await db.query('BEGIN');await db.query("SET LOCAL statement_timeout='5s';SET LOCAL max_parallel_workers_per_gather=0;SET LOCAL TIME ZONE 'UTC'");
  const dir=new URL('../../db/',import.meta.url);
  for(const name of (await readdir(dir)).filter(n=>/^00[1-9]_.*\.sql$/.test(n)).sort()){
   const sql=await readFile(new URL(name,dir),'utf8');await db.query(sql.replace(/^BEGIN;\s*/,'').replace(/COMMIT;\s*$/,''));
  }
  for(const name of ['012_player_events.sql','013_controlpoint_touches.sql']){const sql=await readFile(new URL(name,dir),'utf8');await db.query(sql.replace(/^BEGIN;\s*/,'').replace(/COMMIT;\s*$/,''));}
  const migration=await readFile(new URL('015_condition_rises.sql',dir),'utf8');await db.query(migration.replace(/^BEGIN;\s*/,'').replace(/COMMIT;\s*$/,''));
  await db.query('INSERT INTO catalog.snapshots(snapshot_id,expires_at) OVERRIDING SYSTEM VALUE VALUES(11,NULL),(12,NULL)');
  await db.query("INSERT INTO catalog.revisions(revision_id,demo_id,digest,valid_from,manifest) OVERRIDING SYSTEM VALUE VALUES(1,$1,'synthetic',11,'{}')",[demo]);
  await db.query("INSERT INTO catalog.gameplay_revisions(gameplay_revision_id,demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) OVERRIDING SYSTEM VALUE VALUES(1,$1,$2,11,$3,1,1)",[demo,digest,revision]);
  const prepared=prepareGameplay(sidecar(),digest,{source:{sha256:demo,incomplete:false,interval_per_tick:0.015}},{conditionParserRevision:revision});
  for(const e of prepared.events)await db.query('INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,demo_time_ms,demo_tick,time_basis,actor_steam_id,actor_identity_status,actor_is_world,participants) VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8,false,$9)',[e.event_id,e.source_ordinal,e.kind,e.demo_time_ms,e.demo_tick,e.time_basis,e.actor_steam_id,e.actor_identity_status,JSON.stringify(e.participants)]);
  await insertConditionOrdering(db,1,prepared.eventOrder);
  await insertConditionSources(db,1,prepared.conditionSources);
  await db.query("INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,actor_steam_id,actor_identity_status) VALUES(1,'legacy',4,'player_spawn',$1,'corroborated')",[steam]);
  await db.query("INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,actor_steam_id,actor_identity_status,demo_tick,demo_time_ms,time_basis) VALUES(1,'unproved',5,'condition_invulnerable',$1,'corroborated',100,1500,'server_info_interval_per_tick')",[steam]);
  await db.query("INSERT INTO catalog.gameplay_event_order VALUES(1,'legacy',1048576)");
  await db.query("UPDATE catalog.gameplay_events SET demo_time_ms=1500,demo_tick=100,time_basis='server_info_interval_per_tick' WHERE event_id='legacy'");
  const rows=async(s=11)=>(await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal',[s,demo])).rows;
  const epoch=async()=>Number((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch);
  assert.deepEqual((await rows()).map(r=>r.event_id),['legacy']);
  let before=await epoch();await db.query('INSERT INTO catalog.condition_extractors VALUES($1,$2,false)',[revision,conditionPolicySha256]);assert.ok(await epoch()>before);assert.equal((await rows()).length,1);
  before=await epoch();await db.query('UPDATE catalog.condition_extractors SET enabled=true');assert.ok(await epoch()>before);
  assert.equal((await rows()).length,4);assert.equal((await rows(12)).length,4);
  const descriptor=(await db.query("SELECT descriptor_sha256,registry_sha256 FROM catalog.player_event_registry WHERE native_name='player_builtobject' LIMIT 1")).rows[0];
  await db.query("INSERT INTO catalog.player_event_revisions(player_event_revision_id,demo_id,digest,generation,extractor_revision,extractor_sha256,registry_sha256,speech_revision_id,valid_from) OVERRIDING SYSTEM VALUE VALUES(1,$1,repeat('d',64),1,'sha256:'||$2,$2,$3,1,11)",[demo,revision,descriptor.registry_sha256]);
  await db.query("INSERT INTO catalog.player_events VALUES(1,repeat('e',64),2,$1,100,1500,'server_info_interval_per_tick',$2)",[descriptor.descriptor_sha256,JSON.stringify([{role:'subject',steam_id:steam,identity_status:'corroborated'}])]);
  const mixed=await db.query(`SELECT id FROM (
     SELECT e.event_id AS id,e.demo_time_ms,coalesce(o.order_numerator,e.source_ordinal::bigint) AS rank FROM serve.gameplay_events e LEFT JOIN serve.gameplay_event_order o USING(snapshot_id,demo_id,event_id) WHERE snapshot_id=11 AND demo_id=$1
     UNION ALL SELECT n.event_id,n.demo_time_ms,n.source_ordinal::bigint*1048576 FROM serve.player_events n WHERE snapshot_id=11 AND demo_id=$1
   ) entries ORDER BY demo_time_ms,rank,id`,[demo]);
  assert.deepEqual(mixed.rows.map(r=>r.id),['legacy',...prepared.events.map(e=>e.event_id),'e'.repeat(64)]);
  const ranks=(await db.query('SELECT order_numerator FROM serve.gameplay_event_order WHERE snapshot_id=11 AND demo_id=$1 ORDER BY order_numerator',[demo])).rows.map(r=>Number(r.order_numerator));
  assert.deepEqual(ranks,[1048576,1048577,1048578,1048579]);
  assert.deepEqual(ranks.filter(r=>r>1048577),[1048578,1048579]); // exact integer cursor round trip
assert.ok((await rows()).every(r=>!('previous_tick'in r)&&!('identity_epoch'in r)));
  const conditionLabels = async () => (await rows()).filter(row => conditionKinds.includes(row.kind)).map(row => row.actor_handle);
  assert.deepEqual(await conditionLabels(), [null, null, null]);
  await db.query(`INSERT INTO catalog.clips
    (revision_id,clip_id,speaker_name,steam_id,demo_time_ms,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source)
    SELECT 1,id,label,subject,ms,state,'synthetic.wav',10,44,repeat('a',64),'{}'::jsonb
    FROM (VALUES ('earlier','First alias',$1::text,10,'corroborated'),
                 ('recent','Observed alias',$1,50,'corroborated'),
                 ('another','Different player',$2,55,'corroborated'),
                 ('unknown','Unverified alias',$1,60,'userinfo_only'),
                 ('future','Later alias',$1,999999,'corroborated')) AS fixture(id,label,subject,ms,state)`, [steam,other]);
  assert.deepEqual(await conditionLabels(), ['Observed alias','Observed alias','Observed alias']);
  await db.query('INSERT INTO catalog.excluded_speakers VALUES($1)',[other]);assert.equal((await rows()).length,4);
  await db.query('INSERT INTO catalog.excluded_speakers VALUES($1)',[steam]);assert.equal((await rows()).length,0);assert.equal((await rows(12)).length,0);
  await db.query('DELETE FROM catalog.excluded_speakers');assert.equal((await rows()).length,4);
  const first=prepared.events[0].event_id;
  await db.query('SAVEPOINT missing_order');await db.query('DELETE FROM catalog.gameplay_event_order WHERE event_id=$1',[first]);assert.equal((await rows()).length,3);await db.query('ROLLBACK TO SAVEPOINT missing_order');await db.query('RELEASE SAVEPOINT missing_order');
  for(const [column,value]of [['actor_handle','invented'],['actor_identity_status','userinfo_only'],['actor_steam_id','malformed'],['player_class','soldier'],['target_steam_id',other]]){
   await db.query('SAVEPOINT inject');await db.query(`UPDATE catalog.gameplay_events SET ${column}=$1 WHERE event_id=$2`,[value,first]);assert.equal((await rows()).length,3);await db.query('ROLLBACK TO SAVEPOINT inject');await db.query('RELEASE SAVEPOINT inject');
  }
  await db.query('SAVEPOINT invalid_source');await assert.rejects(db.query('UPDATE catalog.gameplay_condition_sources SET previous_tick=100 WHERE event_id=$1',[first]));await db.query('ROLLBACK TO SAVEPOINT invalid_source');await db.query('RELEASE SAVEPOINT invalid_source');
  await db.query("INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,actor_steam_id,actor_identity_status) VALUES(1,'native-jump',6,'rocket_jump',$1,'corroborated')",[steam]);
  assert.equal((await rows()).filter(r=>r.kind==='condition_blast_jump').length,0);await db.query("DELETE FROM catalog.gameplay_events WHERE event_id='native-jump'");
  before=await epoch();await db.query('UPDATE catalog.condition_extractors SET enabled=false');assert.ok(await epoch()>before);assert.equal((await rows()).length,1);assert.equal((await rows(12)).length,1);await db.query('UPDATE catalog.condition_extractors SET enabled=true');
  const role='condition_reader_'+randomBytes(6).toString('hex');await db.query(`CREATE ROLE ${role} NOLOGIN;GRANT USAGE ON SCHEMA serve TO ${role};GRANT SELECT ON serve.gameplay_events,serve.gameplay_event_order,serve.policy TO ${role}`);
  await db.query(`SET LOCAL ROLE ${role}`);assert.equal((await rows()).length,4);
  await db.query('SAVEPOINT private_access');await assert.rejects(db.query('SELECT * FROM catalog.gameplay_condition_sources'),error=>error.code==='42501');await db.query('ROLLBACK TO SAVEPOINT private_access');await db.query('RELEASE SAVEPOINT private_access');
  await db.query('RESET ROLE');
  await db.query("UPDATE catalog.snapshots SET expires_at=now()-interval '1 second' WHERE snapshot_id=11");assert.equal((await rows()).length,0);assert.equal((await rows(12)).length,4);
  await db.query("INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,audio_path,duration_ms,audio_bytes,audio_sha256,withdrawn,source) VALUES(1,'withdrawn','Synthetic','synthetic.wav',1000,44,repeat('a',64),true,'{}')");
  assert.equal((await rows(12)).length,0);
 }finally{await db.query('ROLLBACK').catch(()=>{});await db.end();}
});

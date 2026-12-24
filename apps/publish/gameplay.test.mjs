import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import pg from 'pg';
import {publishGameplay,prepareGameplay} from './gameplay.mjs';

const demo='a'.repeat(64), digest='b'.repeat(64), id='c'.repeat(64);
const actor={steam_id:'76561197960265729',identity_status:'corroborated',handle:'synthetic'};
const manifest={source:{sha256:demo,map:'pl_test',interval_per_tick:0.015,session_at:'2024-01-01T00:00:00Z'},round_intervals:[{ordinal:1,start_ms:1000,end_ms:3000,start_kind:'round_active'}]};
const fixture=()=>({schema_version:1,source:{sha256:demo,parser_revision:'synthetic@1',generation:1},map:'pl_test',events:[{event_id:id,source_ordinal:1,kind:'player_death',assist_status:'none',demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',actor:{...actor},target:{...actor},team:'red',player_class:'scout',actor_context_basis:'game_event',location:null,callout:null}]});

test('consecutive spawn context is closed to identified playable spawns',()=>{
  const spawn=()=>{
    const input=fixture();
    Object.assign(input.events[0],{kind:'player_spawn',target:null,assist_status:null,actor_context_basis:'consecutive_spawn_events'});
    return input;
  };
  const valid=spawn(), row=prepareGameplay(valid,digest,manifest).events[0];
  assert.equal(row.kind,'player_spawn'); assert.equal(row.actor_context_basis,'consecutive_spawn_events');
  assert.equal(row.source_ordinal,1); assert.equal(row.actor_steam_id,actor.steam_id);
  for(const change of [
    {kind:'player_changeclass'}, {kind:'player_team'}, {kind:'rocket_jump'},
    {actor:{steam_id:null,identity_status:'userinfo_only',handle:'synthetic'}},
    {actor:{steam_id:null,identity_status:'unresolved',handle:null}},
    {actor:{...actor,steam_id:'76561197960265728'}},
    {actor:{...actor,handle:'bad\nactor'}}, {demo_time_ms:-1},
    {actor_is_world:true}, {target:{...actor}}, {team:null}, {team:'spectator'}, {team:'unassigned'},
    {player_class:null}, {player_class:'invented'}, {demo_tick:null},
    {demo_time_ms:null,time_basis:null}, {actor_context_basis:'consecutive_spawn_event'},
  ]) {
    const input=spawn(); Object.assign(input.events[0],change);
    assert.throws(()=>prepareGameplay(input,digest,manifest));
  }
  for(const basis of ['game_event','userinfo','entity_property']) {
    const input=spawn(); input.events[0].actor_context_basis=basis;
    assert.equal(prepareGameplay(input,digest,manifest).events[0].actor_context_basis,basis);
  }
  // Page boundaries never require the publisher to find the previous spawn.
  valid.events.push({...valid.events[0],event_id:'d'.repeat(64),source_ordinal:2,demo_time_ms:2000});
  const rows=prepareGameplay(valid,digest,manifest).events;
  assert.equal(rows.length,2); assert.deepEqual(rows.map(e=>e.source_ordinal),[1,2]);
  assert.deepEqual(rows.map(e=>e.event_id),valid.events.map(e=>digest+'_'+e.event_id));
});

test('validates bounded facts and refuses unknown geography',()=>{
  const data=fixture();
  const row=prepareGameplay(data,digest,manifest).events[0];
  assert.equal(row.round_time_ms,500); assert.equal(row.recorded_at_basis,'source.session_at_listing');
  delete data.events[0].assist_status; assert.throws(()=>prepareGameplay(data,digest,manifest),/assist status/); data.events[0].assist_status='none';
  data.events[0].actor.role='assist'; assert.throws(()=>prepareGameplay(data,digest,manifest),/participant field/); delete data.events[0].actor.role;
  data.events[0].actor.assister='unexpected'; assert.throws(()=>prepareGameplay(data,digest,manifest),/participant field/); delete data.events[0].actor.assister;
  data.events[0].location={x:1,y:2,z:3,basis:'player_entity_sendprops',xy_tick:90,z_tick:95};
  assert.equal(prepareGameplay(data,digest,manifest).events[0].location_xy_tick,90);
  data.events[0].location.xy_tick=1; assert.throws(()=>prepareGameplay(data,digest,manifest),/unverified gameplay location/);
  data.events[0].location=null;
  data.events[0].actor=null; assert.throws(()=>prepareGameplay(data,digest,manifest),/missing gameplay death participant/);
  data.events[0].actor_is_world=true; assert.equal(prepareGameplay(data,digest,manifest).events[0].actor_is_world,true);
  data.events[0].actor={...actor}; data.events[0].actor_is_world=false;
  data.events[0].callout='invented'; assert.throws(()=>prepareGameplay(data,digest,manifest),/mapping not verified/);
  data.events[0].callout=null; data.events[0].time_basis='private-name'; assert.throws(()=>prepareGameplay(data,digest,manifest),/invalid gameplay time basis/); data.events[0].time_basis='server_info_interval_per_tick';
  const global=fixture(); Object.assign(global.events[0],{kind:'teamplay_round_start',assist_status:null,actor:null,target:null}); assert.throws(()=>prepareGameplay(global,digest,manifest),/global gameplay actor context/);
  data.events[0].actor.identity_status='unresolved'; assert.throws(()=>prepareGameplay(data,digest,manifest),/unverified gameplay SteamID/);
});

test('capture participants require a complete bounded event-time list',()=>{
  const input=fixture(), e=input.events[0];
  Object.assign(e,{kind:'teamplay_point_captured',assist_status:null,actor:null,target:null,team:'red',player_class:null,actor_context_basis:'game_event',capture_participant_status:'complete',capture_participant_reason:'native_capture_list_complete',participants:[{...actor,handle:null,role:'capper'}]});
  assert.equal(prepareGameplay(input,digest,manifest).events[0].capture_participant_status,'complete');
  for(const mutation of [
    {capture_participant_status:'unknown'}, {capture_participant_reason:'capture_list_saturated'}, {participants:[]},
    {participants:[{...actor,role:'assist'}]},
    {participants:[{role:'capper',steam_id:null,identity_status:'unresolved',handle:null}]},
    {participants:Array.from({length:8},()=>({...actor,role:'capper'}))},
    {participants:[{...actor,role:'capper'},{...actor,role:'capper'}]},
  ]) { const item=structuredClone(input); Object.assign(item.events[0],mutation); assert.throws(()=>prepareGameplay(item,digest,manifest)); }
  e.capture_participant_status='unknown'; e.capture_participant_reason='capture_participant_unresolved';
  e.participants=[{role:'capper',steam_id:null,identity_status:'unresolved',handle:null}];
  assert.equal(prepareGameplay(input,digest,manifest).events[0].capture_participant_status,'unknown');
  e.capture_participant_reason='capture_list_invalid'; e.participants=[];
  assert.equal(prepareGameplay(input,digest,manifest).events[0].capture_participant_reason,'capture_list_invalid');
});

test('gameplay revisions are snapshot consistent and exclusion safe', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'tf2-gameplay-'));
  const file=path.join(root,'gameplay.json'),url=process.env.TEST_DATABASE_URL;
  const db=new pg.Client({connectionString:url}); await db.connect();
  try {
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[demo,'d'.repeat(64),sid,manifest]);
    const input=fixture(); Object.assign(input.events[0],{death_flags_known:true,kill_detail:'backstab',weapon_log_classname:'bat',weapon_icon:'bat',weapon_def_index:0}); input.events[0].location={x:1,y:2,z:3,basis:'player_entity_sendprops',xy_tick:90,z_tick:95}; await writeFile(file,JSON.stringify(input));
    input.events[0].assist_status='present'; input.events[0].participants=[{role:'assist',steam_id:'76561197960265731',identity_status:'corroborated',handle:'assist'}]; await writeFile(file,JSON.stringify(input));
    const first=await publishGameplay({sidecarPath:file,databaseUrl:url});
    assert.equal(first.events,1);
    assert.deepEqual((await db.query('SELECT kill_detail,death_flags_known FROM serve.gameplay_kill_details WHERE snapshot_id=$1 AND demo_id=$2',[first.snapshot_id,demo])).rows,[{kill_detail:'backstab',death_flags_known:true}]);
    assert.deepEqual((await db.query('SELECT weapon_log_classname,weapon_icon,weapon_def_index FROM serve.gameplay_weapon_details WHERE snapshot_id=$1 AND demo_id=$2',[first.snapshot_id,demo])).rows,[{weapon_log_classname:'bat',weapon_icon:'bat',weapon_def_index:0}]);
    const row=(await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[first.snapshot_id,demo])).rows[0];
    assert.equal(row.round_time_ms,'500'); assert.equal(row.actor_handle,'synthetic'); assert.equal(row.location_basis,'player_entity_sendprops'); assert.equal(row.location_xy_tick,'90');
    assert.equal((await publishGameplay({sidecarPath:file,databaseUrl:url})).unchanged,true);
    const speechSnapshot=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('UPDATE catalog.revisions SET valid_to=$1 WHERE demo_id=$2 AND valid_to IS NULL',[speechSnapshot,demo]);
    const nextManifest=structuredClone(manifest); nextManifest.round_intervals[0].start_ms=1200;
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[demo,'e'.repeat(64),speechSnapshot,nextManifest]);
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[speechSnapshot,demo])).rowCount,0);
    const rebound=await publishGameplay({sidecarPath:file,databaseUrl:url});
    assert.equal((await db.query('SELECT round_time_ms FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[rebound.snapshot_id,demo])).rows[0].round_time_ms,'300');
    const stale=fixture(); stale.source.generation=0; await writeFile(file,JSON.stringify(stale));
    await assert.rejects(publishGameplay({sidecarPath:file,databaseUrl:url}),/invalid gameplay generation/);
    await writeFile(file,JSON.stringify(input));
    input.source.generation++; input.events[0].kind='player_feign_death'; await writeFile(file,JSON.stringify(input));
    const second=await publishGameplay({sidecarPath:file,databaseUrl:url});
    assert.equal((await db.query('SELECT kind FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[first.snapshot_id,demo])).rows[0].kind,'player_death');
    assert.equal((await db.query('SELECT kind FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[second.snapshot_id,demo])).rows[0].kind,'player_feign_death');
    const older=structuredClone(input); older.source.generation=1; older.source.parser_revision='older-unseen';
    await writeFile(file,JSON.stringify(older)); await assert.rejects(publishGameplay({sidecarPath:file,databaseUrl:url}),/stale or conflicting gameplay generation/);
    const conflict=structuredClone(input); conflict.source.parser_revision='conflicting';
    await writeFile(file,JSON.stringify(conflict)); await assert.rejects(publishGameplay({sidecarPath:file,databaseUrl:url}),/stale or conflicting gameplay generation/);
    await writeFile(file,JSON.stringify(input));
    await db.query("INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind) SELECT gameplay_revision_id,'synthetic-capture',99,'teamplay_point_captured' FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL",[demo]);
    await db.query("UPDATE catalog.gameplay_events SET assist_status='unknown',participants='[]' WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL)",[demo]);
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265732')");
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[second.snapshot_id,demo])).rowCount,0);
    assert.equal((await db.query('SELECT * FROM serve.gameplay_kill_details WHERE snapshot_id=$1 AND demo_id=$2',[second.snapshot_id,demo])).rowCount,0);
    assert.equal((await db.query('SELECT * FROM serve.gameplay_weapon_details WHERE snapshot_id=$1 AND demo_id=$2',[second.snapshot_id,demo])).rowCount,0);
    await db.query('DELETE FROM catalog.excluded_speakers');
    await db.query("UPDATE catalog.gameplay_events SET assist_status='present',participants=$2 WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL)",[demo,JSON.stringify(input.events[0].participants)]);
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265731')");
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE demo_id=$1',[demo])).rowCount,0);
    await db.query('DELETE FROM catalog.excluded_speakers');
    await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[actor.steam_id]);
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE demo_id=$1',[demo])).rowCount,0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM catalog.gameplay_events')).rows[0].n,4);
    await db.query('DELETE FROM catalog.excluded_speakers');
    input.source.generation++; input.events[0].actor={steam_id:null,identity_status:'userinfo_only',handle:'synthetic'};
    await writeFile(file,JSON.stringify(input)); const third=await publishGameplay({sidecarPath:file,databaseUrl:url});
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265730')");
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[third.snapshot_id,demo])).rowCount,0);
    await db.query("UPDATE catalog.gameplay_events SET actor_identity_status=NULL WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL)",[demo]);
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[third.snapshot_id,demo])).rowCount,0);
    await db.query('DELETE FROM catalog.excluded_speakers');
    input.source.generation++; input.events[0].actor = {steam_id:'76561197960265730',identity_status:'corroborated',handle:'allowed'};
    input.events[0].target = {...actor};
    await writeFile(file,JSON.stringify(input)); const fourth=await publishGameplay({sidecarPath:file,databaseUrl:url});
    await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[actor.steam_id]);
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2',[fourth.snapshot_id,demo])).rowCount,0);
    await db.query('DELETE FROM catalog.excluded_speakers');
    await db.query("UPDATE catalog.gameplay_events SET kind='object_destroyed',kill_detail=NULL,death_flags_known=NULL,weapon_log_classname=NULL,weapon_icon=NULL,weapon_def_index=NULL,assist_status='none',participants='[]',target_status='unknown',target_steam_id=NULL,target_identity_status=NULL,target_handle=NULL WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL) AND source_ordinal=1",[demo]);
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265732')");
    assert.equal((await db.query("SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2 AND kind='object_destroyed'",[fourth.snapshot_id,demo])).rowCount,0);
    await db.query("UPDATE catalog.gameplay_events SET target_status='none' WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL) AND source_ordinal=1",[demo]);
    assert.equal((await db.query("SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2 AND kind='object_destroyed'",[fourth.snapshot_id,demo])).rowCount,1);
    await db.query("UPDATE catalog.gameplay_events SET target_status='present',target_steam_id='76561197960265732',target_identity_status='corroborated',target_handle='hidden' WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL) AND source_ordinal=1",[demo]);
    assert.equal((await db.query("SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2 AND kind='object_destroyed'",[fourth.snapshot_id,demo])).rowCount,0);
    await db.query("UPDATE catalog.gameplay_events SET kind='teamplay_capture_blocked',target_status='unknown',target_steam_id=NULL,target_identity_status=NULL,target_handle=NULL,assist_status=NULL WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL) AND source_ordinal=1",[demo]);
    assert.equal((await db.query("SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2 AND kind='teamplay_capture_blocked'",[fourth.snapshot_id,demo])).rowCount,0);
    await db.query('DELETE FROM catalog.excluded_speakers');
    const rid=(await db.query('SELECT revision_id FROM catalog.revisions WHERE demo_id=$1 AND valid_to IS NULL',[demo])).rows[0].revision_id;
    await db.query("INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,'withdraw-fixture','synthetic',1,1,'synthetic','{}')",[rid]);
    await db.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('withdraw-fixture')");
    assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE demo_id=$1',[demo])).rowCount,0);
  } finally { await db.end(); await rm(root,{recursive:true,force:true}); }
});

test('action participant completeness and object type are explicit',()=>{
  const data=fixture(), event=data.events[0];
  Object.assign(event,{kind:'object_destroyed',assist_status:'none',target_status:'present',object_type:'sentrygun'});
  assert.equal(prepareGameplay(data,digest,manifest).events[0].object_type,'sentrygun');
  delete event.target_status; assert.throws(()=>prepareGameplay(data,digest,manifest),/target status/);
  event.target_status='none'; assert.throws(()=>prepareGameplay(data,digest,manifest),/action roles/);
  event.target=null; assert.equal(prepareGameplay(data,digest,manifest).events[0].target_status,'none');
  event.object_type='other'; assert.throws(()=>prepareGameplay(data,digest,manifest),/object type/);
  Object.assign(event,{kind:'teamplay_capture_blocked',assist_status:null,target_status:'unknown',object_type:null});
  assert.equal(prepareGameplay(data,digest,manifest).events[0].target_status,'unknown');
});

test('combat provenance remains unknown for legacy rows and rejects invalid facts', () => {
  const input = fixture();
  const legacy = prepareGameplay(input,digest,manifest).events[0];
  assert.equal(legacy.kill_detail,null);
  assert.equal(legacy.death_flags_known,null);
  Object.assign(input.events[0],{death_flags_known:true,kill_detail:'backstab'});
  const valid = prepareGameplay(input,digest,manifest).events[0];
  assert.equal(valid.death_flags_known,true);
  assert.equal(valid.kill_detail,'backstab');
  input.events[0].death_flags_known='true';
  assert.throws(()=>prepareGameplay(input,digest,manifest),/combat provenance/);
  input.events[0].death_flags_known=false;
  input.events[0].kill_detail='decapitation';
  assert.throws(()=>prepareGameplay(input,digest,manifest),/combat provenance/);
  Object.assign(input.events[0],{kind:'player_spawn',target:null,assist_status:null,kill_detail:'headshot'});
  assert.throws(()=>prepareGameplay(input,digest,manifest),/combat provenance/);
});

test('recorded weapon descriptors are bounded, death-only and never inferred', () => {
  const input=fixture(), event=input.events[0];
  assert.equal(prepareGameplay(input,digest,manifest).events[0].weapon_log_classname,null);
  Object.assign(event,{weapon_log_classname:'awper_hand',weapon_icon:'sniperrifle',weapon_def_index:851});
  const row=prepareGameplay(input,digest,manifest).events[0];
  assert.equal(row.weapon_log_classname,'awper_hand'); assert.equal(row.weapon_icon,'sniperrifle'); assert.equal(row.weapon_def_index,851);
  for(const bad of ['', 'a'.repeat(97), '../private', '😀']) { event.weapon_icon=bad; assert.throws(()=>prepareGameplay(input,digest,manifest),/weapon descriptor/); }
  event.weapon_icon=null;
  event.weapon_def_index=0; assert.equal(prepareGameplay(input,digest,manifest).events[0].weapon_def_index,0);
  for(const bad of [65535,-1,65536,2147483648,1.5,'851']) { event.weapon_def_index=bad; assert.throws(()=>prepareGameplay(input,digest,manifest),/weapon descriptor/); }
  event.weapon_def_index=null; event.kind='player_spawn'; event.target=null; event.assist_status=null;
  assert.throws(()=>prepareGameplay(input,digest,manifest),/weapon descriptor/);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {prepareMapContext,publishMapContext,boundedRead} from './map-context.mjs';
import {publishGameplay} from './gameplay.mjs';
import {conditionPolicySha256} from './gameplay-conditions.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const encode=v=>Buffer.from(JSON.stringify(v));
const actor={steam_id:'76561197960265729',identity_status:'corroborated',handle:'synthetic'};
const pin='a'.repeat(64);
function fixture() {
  const manifest={source:{sha256:'1'.repeat(64),map:'pl_synthetic',interval_per_tick:0.015}};
  const event={event_id:'2'.repeat(64),source_ordinal:1,kind:'object_destroyed',actor:{...actor},target:{...actor,steam_id:'76561197960265730'},target_status:'present',assist_status:'present',participants:[{role:'assist',...actor,steam_id:'76561197960265731'}],object_type:'sentrygun',actor_is_world:false,demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',location:{x:10,y:20,z:5,basis:'player_entity_sendprops',xy_tick:99,z_tick:100}};
  const gameplay={schema_version:1,source:{sha256:manifest.source.sha256,parser_revision:'synthetic',generation:1},map:manifest.source.map,map_observations:[{map:manifest.source.map,map_hash_basis:'server_info_opaque_16_bytes',map_hash_hex:'3'.repeat(32)}],events:[event]};
  const context={schema_version:1,method_revision:'bsp-world-rays-v1',source:{sha256:manifest.source.sha256,gameplay_generation:1,gameplay_sha256:hash(encode(gameplay)),manifest_sha256:hash(encode(manifest))},
    asset:{map:manifest.source.map,bsp_sha256:'4'.repeat(64),bsp_version:20,map_revision:1,map_hash_hex:'3'.repeat(32),map_hash_algorithm:'source_lumps_1_63_md5_empirical',asset_match:'geometry_hash_match',entity_lump_sha256:'5'.repeat(64),entity_lump_authenticated:false},
    events:[{event_id:event.event_id,demo_tick:100,location:{...event.location},environment:{value:'EXT',basis:'actor_bsp_geometry',confidence:0.85},landmark:{kind:'control_point',index:0,basis:'actor_bsp_landmark',distance_units:120,confidence:0.55,line_of_sight:true,entity_lump_authenticated:false},evidence:{status:'estimated',rule:'direct_overhead_sky',sky_rays:9,blocked_rays:0,missing_rays:0,floor_distance_units:48,eye_height_units:48,trace_scope:'static_world_brushes'}}],summary:{}};
  return {manifest,gameplay,context};
}
const prepare=f=>prepareMapContext(f.context,encode(f.gameplay),encode(f.manifest));
function rebind(f) {f.context.source.gameplay_sha256=hash(encode(f.gameplay));f.context.source.manifest_sha256=hash(encode(f.manifest));}
function mixedFixture() {
  const f=fixture();f.manifest.source.incomplete=false;f.manifest.source.sha256='8'.repeat(64);f.gameplay.source.sha256=f.manifest.source.sha256;f.context.source.sha256=f.manifest.source.sha256;
  const native=f.gameplay.events[0], demo=f.gameplay.source.sha256, kind='condition_invulnerable';
  Object.assign(native,{ordinal:1,evidence:{native_message_ordinal:1}});
  const event_id=hash(`${demo}:30:1:7:${kind}:condition_rise_v1`);
  const condition={event_id,source_ordinal:2,ordinal:2,kind,demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',actor:{steam_id:actor.steam_id,identity_status:'corroborated',handle:null},target:null,actor_is_world:false,participants:[],evidence:{policy_sha256:conditionPolicySha256,native_message_ordinal:30,entity_index:1,serial_number:7,identity_epoch:2,previous_tick:99,interval_per_tick:0.015}};
  Object.assign(f.gameplay,{schema_version:2,source:{sha256:demo,parser_revision:pin,generation:1,condition_policy_sha256:conditionPolicySha256,ordering:'native-game-event-gap-1048576-v1',completeness:'complete',last_certain_tick:null},condition_summary:{native_messages:30,native_game_events:1,native_jump_family_present:false,counts:{emitted_rises:1}},event_order:[{event_id:native.event_id,order_numerator:1048576},{event_id,order_numerator:1048577}]});
  f.gameplay.events.push(condition);
  f.context.events.push({event_id,demo_tick:100,location:null,environment:null,landmark:null,evidence:{status:'location_missing'}});
  rebind(f);return f;
}
const prepareMixed=(f,p=pin)=>prepareMapContext(f.context,encode(f.gameplay),encode(f.manifest),{conditionParserRevision:p});
test('schema 2 requires the exact parser pin and refuses condition context or invalid proof and ordering',()=>{
  const f=mixedFixture();assert.equal(prepareMixed(f).rows.length,1);
  assert.throws(()=>prepareMixed(f,null));assert.throws(()=>prepareMixed(f,'b'.repeat(64)));
  for(const mutate of [s=>s.gameplay.events[1].location={x:1,y:2,z:3},s=>s.gameplay.events[1].actor.handle='invented',s=>s.gameplay.events[1].evidence.previous_tick=100,s=>s.gameplay.event_order.pop(),s=>s.gameplay.source.condition_policy_sha256='b'.repeat(64),s=>{s.context.events[1].environment={value:'EXT',basis:'actor_bsp_geometry',confidence:0.85};s.context.events[1].evidence={status:'estimated',rule:'direct_overhead_sky',sky_rays:9,blocked_rays:0,missing_rays:0,floor_distance_units:48,eye_height_units:48,trace_scope:'static_world_brushes'};}]) {
    const bad=mixedFixture();mutate(bad);rebind(bad);assert.throws(()=>prepareMixed(bad));
  }
  assert.equal(prepare(fixture()).rows.length,1);
});
test('schema 2 publication binds the approved revision and keeps revoked rows hidden',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  const dir=await mkdtemp(path.join(process.cwd(),'tf2-map-condition-'));
  const url=process.env.TEST_DATABASE_URL,db=new pg.Client({connectionString:url});await db.connect();
  const f=mixedFixture(),manifestPath=path.join(dir,'manifest.json'),gameplayPath=path.join(dir,'gameplay.json'),sidecarPath=path.join(dir,'context.json');
  const publish=()=>publishMapContext({sidecarPath,gameplayPath,manifestPath,databaseUrl:url,contextGeneration:1,conditionParserRevision:pin});
  try {
    await writeFile(manifestPath,encode(f.manifest));await writeFile(gameplayPath,encode(f.gameplay));await writeFile(sidecarPath,encode(f.context));
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[f.gameplay.source.sha256,'6'.repeat(64),sid,f.manifest]);
    await db.query('INSERT INTO catalog.condition_extractors(parser_revision,policy_sha256,enabled) VALUES($1,$2,true)',[pin,conditionPolicySha256]);
    await publishGameplay({sidecarPath:gameplayPath,databaseUrl:url,conditionParserRevision:pin});
    const result=await publish();assert.equal(result.events,1);
    const {rows:[{sealed}]}=await db.query('SELECT EXISTS(SELECT FROM catalog.migrations WHERE version=16) AS sealed');
    const ids=f.gameplay.events.map(e=>hash(encode(f.gameplay))+'_'+e.event_id);
    const visible=async view=>(await db.query(`SELECT event_id FROM serve.${view} WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY event_id`,[result.snapshot_id,f.gameplay.source.sha256])).rows.map(r=>r.event_id);
    assert.deepEqual(await visible('gameplay_events'),[...ids].sort());
    await db.query('UPDATE catalog.gameplay_revisions SET parser_revision=$1 WHERE demo_id=$2 AND valid_to IS NULL',['b'.repeat(64),f.gameplay.source.sha256]);
    await assert.rejects(publish());
    await db.query('UPDATE catalog.gameplay_revisions SET parser_revision=$1 WHERE demo_id=$2 AND valid_to IS NULL',[pin,f.gameplay.source.sha256]);
    assert.deepEqual(await visible('gameplay_map_context'),[ids[0]]);
    // Installing 016 makes a prior mutation irrevocable, even after restoring the pin.
    assert.deepEqual(await visible('gameplay_events'),sealed ? [ids[0]] : [...ids].sort());
    await db.query('UPDATE catalog.condition_extractors SET enabled=false WHERE parser_revision=$1',[pin]);
    await assert.rejects(publish());assert.deepEqual(await visible('gameplay_events'),[ids[0]]);assert.deepEqual(await visible('gameplay_map_context'),[ids[0]]);
    await db.query('UPDATE catalog.condition_extractors SET enabled=true WHERE parser_revision=$1',[pin]);
    await db.query('DELETE FROM catalog.gameplay_condition_sources WHERE event_id=$1',[ids[1]]);
    assert.deepEqual(await visible('gameplay_events'),[ids[0]]);assert.deepEqual(await visible('gameplay_map_context'),[ids[0]]);
    await db.query('DELETE FROM catalog.gameplay_event_order WHERE event_id=$1',[ids[0]]);
    assert.deepEqual(await visible('gameplay_map_context'),sealed ? [ids[0]] : []);
    await db.query('DELETE FROM catalog.gameplay_condition_revisions WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL)',[f.gameplay.source.sha256]);
    await assert.rejects(publish());
  } finally {await db.end();await rm(dir,{recursive:true,force:true});}
});
test('map context accepts exact typed geometry, and abstains without a matched asset',()=>{
  const f=fixture(),row=prepare(f).rows[0];
  assert.equal(row.landmark_index,0);assert.equal(row.environment_value,'EXT');
  assert.equal(row.event_id,hash(encode(f.gameplay))+'_'+f.gameplay.events[0].event_id);
  f.context.asset=null; Object.assign(f.context.events[0],{environment:null,landmark:null,evidence:{status:'asset_missing'}});
  assert.equal(prepare(f).rows.length,0);
});
test('rejects mismatched input bytes, generation, event, map, location and unsupported method',()=>{
  const mutations=[f=>f.context.source.gameplay_generation++,f=>f.context.source.gameplay_sha256='0'.repeat(64),f=>f.context.source.manifest_sha256='0'.repeat(64),f=>f.context.source.sha256='0'.repeat(64),f=>f.context.events[0].event_id='0'.repeat(64),f=>f.context.events[0].demo_tick++,f=>f.context.events[0].location.x++,f=>f.context.asset.map='pl_other',f=>f.context.asset.map_hash_hex='0'.repeat(32),f=>f.context.asset.entity_lump_authenticated=true,f=>f.context.method_revision='unknown',f=>f.context.events.push(f.context.events[0])];
  for(const change of mutations) {const f=fixture();change(f);assert.throws(()=>prepare(f),/map context/);}
  const f=fixture();f.gameplay.map_observations.push({...f.gameplay.map_observations[0],map_hash_hex:'9'.repeat(32)});rebind(f);assert.throws(()=>prepare(f),/map context/);
});
test('refuses private labels, malformed evidence, stale positions and landmark overclaims',()=>{
  const mutations=[f=>f.context.events[0].landmark.unreviewed_field='private name',f=>f.context.events[0].landmark.index=8,f=>f.context.events[0].landmark.line_of_sight=false,f=>f.context.events[0].landmark.confidence=0.56,f=>f.context.events[0].landmark.distance_units=385,f=>f.context.events[0].landmark.entity_lump_authenticated=true,f=>f.context.events[0].environment.confidence='0.85',f=>f.context.events[0].evidence.rule='free text',f=>f.context.events[0].evidence.sky_rays=10,f=>f.context.events[0].evidence.floor_distance_units=305,f=>f.context.events[0].environment.value='OUTSIDE',f=>f.context.events[0].evidence.trace_scope='camera',f=>f.context.events[0].location.xy_tick=101];
  for(const change of mutations) {const f=fixture();change(f);assert.throws(()=>prepare(f));}
  const f=fixture();f.gameplay.events[0].location.xy_tick=0;f.context.events[0].location.xy_tick=0;rebind(f);assert.throws(()=>prepare(f));
  const unknown=fixture();Object.assign(unknown.context.events[0],{environment:null,landmark:null,evidence:{status:'invented'}});assert.throws(()=>prepare(unknown));
});
test('bounded read rejects oversized inputs',async()=>{
  const dir=await mkdtemp(path.join(process.cwd(),'tf2-map-bound-'));
  try {const file=path.join(dir,'synthetic');await writeFile(file,'12345');await assert.rejects(boundedRead(file,4));assert.equal((await boundedRead(file,5)).length,5);} finally {await rm(dir,{recursive:true,force:true});}
});
test('map context snapshots inherit all gameplay privacy gates and deny base-table reads',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  const dir=await mkdtemp(path.join(process.cwd(),'tf2-map-publish-'));
  const url=process.env.TEST_DATABASE_URL, db=new pg.Client({connectionString:url});await db.connect();
  const f=fixture(),manifestPath=path.join(dir,'manifest.json'),gameplayPath=path.join(dir,'gameplay.json'),sidecarPath=path.join(dir,'map_context.json');
  const save=async()=>{rebind(f);await writeFile(manifestPath,encode(f.manifest));await writeFile(gameplayPath,encode(f.gameplay));await writeFile(sidecarPath,encode(f.context));};
  const publish=gen=>publishMapContext({sidecarPath,gameplayPath,manifestPath,databaseUrl:url,contextGeneration:gen});
  try {
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[f.gameplay.source.sha256,'6'.repeat(64),sid,f.manifest]);
    await save();await publishGameplay({sidecarPath:gameplayPath,databaseUrl:url});
    const first=await publish(1);assert.equal(first.events,1);
    assert.equal((await publish(1)).unchanged,true);
    const count=async snapshot=>(await db.query('SELECT count(*)::int n FROM serve.gameplay_map_context WHERE snapshot_id=$1 AND demo_id=$2',[snapshot,f.gameplay.source.sha256])).rows[0].n;
    assert.equal(await count(first.snapshot_id),1);
    for(const id of [actor.steam_id,'76561197960265730','76561197960265731']) {
      await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[id]);assert.equal(await count(first.snapshot_id),0);await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id=$1',[id]);
    }
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265732')");
    for(const statement of ["actor_identity_status='userinfo_only',actor_steam_id=NULL","target_status='unknown',target_identity_status=NULL,target_steam_id=NULL,target_handle=NULL","assist_status='unknown',participants='[]'::jsonb"]) {
      await db.query('BEGIN');await db.query('UPDATE catalog.gameplay_events SET '+statement+' WHERE event_id=$1',[hash(encode(f.gameplay))+'_'+f.gameplay.events[0].event_id]);assert.equal(await count(first.snapshot_id),0);await db.query('ROLLBACK');
    }
    await db.query("DELETE FROM catalog.excluded_speakers WHERE steam_id='76561197960265732'");
    f.context.events[0].landmark.index=1;f.context.events[0].landmark.name='Outer Yard';await save();await assert.rejects(publish(1));
    const second=await publish(2);
    assert.equal((await db.query('SELECT landmark_name FROM serve.gameplay_map_context WHERE snapshot_id=$1 AND demo_id=$2',[second.snapshot_id,f.gameplay.source.sha256])).rows[0].landmark_name,'Outer Yard');
    const index=async snapshot=>(await db.query('SELECT landmark_index FROM serve.gameplay_map_context WHERE snapshot_id=$1 AND demo_id=$2',[snapshot,f.gameplay.source.sha256])).rows[0].landmark_index;
    assert.equal(await index(first.snapshot_id),0);assert.equal(await index(second.snapshot_id),1);
    await assert.rejects(publish(1));
    const parallel=await Promise.all([publish(2),publish(2)]);assert.ok(parallel.every(v=>v.unchanged));
    await db.query('BEGIN');await db.query('CREATE ROLE tf2_map_reader_synthetic');
    const access=await boundedRead(new URL('../../db/access.sql',import.meta.url));
    await db.query(access.toString().replaceAll(':"reader"','"tf2_map_reader_synthetic"'));
    assert.equal((await db.query("SELECT has_table_privilege('tf2_map_reader_synthetic','serve.gameplay_map_context','SELECT') ok")).rows[0].ok,true);
    assert.equal((await db.query("SELECT has_table_privilege('tf2_map_reader_synthetic','catalog.map_context_events','SELECT') ok")).rows[0].ok,false);
    await db.query('SET LOCAL ROLE tf2_map_reader_synthetic');assert.equal(await count(second.snapshot_id),1);await db.query('ROLLBACK');
    // New gameplay generation cannot accidentally reuse context from the old one.
    f.gameplay.source.generation++;await save();await publishGameplay({sidecarPath:gameplayPath,databaseUrl:url});
    const latest=(await db.query('SELECT max(snapshot_id) id FROM catalog.snapshots')).rows[0].id;
    assert.equal(await count(latest),0);assert.equal(await count(first.snapshot_id),1);
    await assert.rejects(publish(3)); // context still names the old generation
    f.context.source.gameplay_generation=2;await save();const third=await publish(3);assert.equal(await count(third.snapshot_id),1);
    // Return to exact earlier bytes at a newer generation without losing history.
    f.context.events[0].landmark.index=0;await save();const middle=await publish(4);
    f.context.events[0].landmark.index=1;await save();const advanced=await publish(5);
    assert.equal(await index(third.snapshot_id),1);assert.equal(await index(middle.snapshot_id),0);assert.equal(await index(advanced.snapshot_id),1);
    const ids=await db.query('SELECT context_revision_id FROM catalog.map_context_revisions WHERE demo_id=$1 AND context_generation IN (3,4,5)',[f.gameplay.source.sha256]);
    assert.equal(new Set(ids.rows.map(r=>String(r.context_revision_id))).size,3);
    assert.equal((await publish(5)).unchanged,true);
    await assert.rejects(publish(3));
    // A speech replacement hides both gameplay and context until explicit rebinding.
    const speech=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('UPDATE catalog.revisions SET valid_to=$1 WHERE demo_id=$2 AND valid_to IS NULL',[speech,f.gameplay.source.sha256]);
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[f.gameplay.source.sha256,'7'.repeat(64),speech,f.manifest]);
    assert.equal(await count(speech),0);await assert.rejects(publish(5));
    await publishGameplay({sidecarPath:gameplayPath,databaseUrl:url});const rebound=await publish(5);assert.equal(await count(rebound.snapshot_id),1);
    const rid=(await db.query('SELECT revision_id FROM catalog.revisions WHERE demo_id=$1 AND valid_to IS NULL',[f.gameplay.source.sha256])).rows[0].revision_id;
    await db.query("INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,'map-withdraw-synthetic','synthetic',1,1,'synthetic','{}')",[rid]);
    await db.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('map-withdraw-synthetic')");assert.equal(await count(rebound.snapshot_id),0);assert.equal(await count(first.snapshot_id),0);
  } finally {await db.end();await rm(dir,{recursive:true,force:true});}
});

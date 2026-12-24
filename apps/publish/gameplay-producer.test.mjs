// Optional private-fixture integration. Inputs stay outside Git; diagnostics are counts only.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import pg from 'pg';
import {boundedRead} from './map-context.mjs';
import {prepareGameplay,publishGameplay} from './gameplay.mjs';
const enabled=process.env.TEST_DATABASE_URL && process.env.TEST_GAMEPLAY_SIDECAR && process.env.TEST_GAMEPLAY_MANIFEST;
test('private 008 producer fixture obeys all-role exclusion and unknown gates',{skip:!enabled},async()=>{
  const raw=await boundedRead(process.env.TEST_GAMEPLAY_SIDECAR),sidecar=JSON.parse(raw);
  const manifest=JSON.parse(await boundedRead(process.env.TEST_GAMEPLAY_MANIFEST));
  assert.ok(sidecar.source.parser_revision===process.env.TEST_GAMEPLAY_PARSER_REVISION,'exact binary allowlist required');
  const prepared=prepareGameplay(sidecar,createHash('sha256').update(raw).digest('hex'),manifest,{conditionParserRevision:process.env.TEST_GAMEPLAY_PARSER_REVISION});
  const db=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await db.connect();
  const scratch=await mkdtemp(path.join(os.tmpdir(),'tf2-008-private-'));
  try {
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)',[sidecar.source.sha256,'8'.repeat(64),sid,manifest]);
    const result=await publishGameplay({sidecarPath:process.env.TEST_GAMEPLAY_SIDECAR,databaseUrl:process.env.TEST_DATABASE_URL});
    assert.ok(result.events===68);
    const rows=async snapshot=>(await db.query('SELECT * FROM serve.gameplay_events WHERE demo_id=$1 AND snapshot_id=$2',[sidecar.source.sha256,snapshot])).rows;
    assert.ok((await rows(result.snapshot_id)).length===68);
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265732')");
    const visible=await rows(result.snapshot_id);
    assert.ok(visible.every(e=>!e.actor_identity_status || e.actor_identity_status==='corroborated'));
    assert.ok(visible.every(e=>!e.target_identity_status || e.target_identity_status==='corroborated'));
    assert.ok(visible.every(e=>!['object_destroyed','teamplay_capture_blocked'].includes(e.kind) || ['none','present'].includes(e.target_status)));
    assert.ok(visible.every(e=>!['object_destroyed','player_death','player_feign_death'].includes(e.kind) || ['none','present'].includes(e.assist_status)));
    assert.ok(!visible.some(e=>e.kind==='teamplay_point_captured'));
    await db.query("DELETE FROM catalog.excluded_speakers WHERE steam_id='76561197960265732'");
    // Exercise opt-out for every represented actual actor, target and assist.
    const identities=new Set(prepared.events.flatMap(e=>[e.actor_steam_id,e.target_steam_id,...e.participants.map(p=>p.steam_id)]).filter(Boolean));
    for(const identity of identities) {
      await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[identity]);
      assert.ok((await rows(result.snapshot_id)).every(e=>e.actor_steam_id!==identity && e.target_steam_id!==identity && !e.participants.some(p=>p.steam_id===identity)),'represented participant leaked');
      await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id=$1',[identity]);
    }
    // Real pilot has no represented assists and no unknown targets: synthesize
    // those missing cases in an isolated copy and never touch the source sidecar.
    const candidate=structuredClone(sidecar),event=candidate.events.find(e=>e.kind==='object_destroyed');
    candidate.events=[event];candidate.source.generation++;
    const participant=id=>({steam_id:id,identity_status:'corroborated',handle:'synthetic'});
    event.actor=participant('76561197960265729');event.target=participant('76561197960265730');event.target_status='present';event.assist_status='present';event.participants=[{role:'assist',...participant('76561197960265731')}];
    const file=path.join(scratch,'gameplay.json');
    await writeFile(file,JSON.stringify(candidate));const synthetic=await publishGameplay({sidecarPath:file,databaseUrl:process.env.TEST_DATABASE_URL});
    assert.ok((await rows(synthetic.snapshot_id)).length===1);
    for(const id of ['76561197960265729','76561197960265730','76561197960265731']) {
      await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[id]);assert.ok((await rows(synthetic.snapshot_id)).length===0);await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id=$1',[id]);
    }
    await db.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561197960265732')");
    for(const change of ["target_status='unknown',target_steam_id=NULL,target_identity_status=NULL,target_handle=NULL","assist_status='unknown',participants='[]'::jsonb","actor_identity_status='unresolved',actor_steam_id=NULL"]) {
      await db.query('BEGIN');await db.query('UPDATE catalog.gameplay_events SET '+change+' WHERE gameplay_revision_id=(SELECT gameplay_revision_id FROM catalog.gameplay_revisions WHERE demo_id=$1 AND valid_to IS NULL)',[sidecar.source.sha256]);assert.ok((await rows(synthetic.snapshot_id)).length===0);await db.query('ROLLBACK');
    }
    await db.query("DELETE FROM catalog.excluded_speakers WHERE steam_id='76561197960265732'");
    await db.query('BEGIN');await db.query('SET LOCAL enable_seqscan=off');
    const plan=(await db.query(`EXPLAIN (FORMAT JSON) SELECT event_id FROM catalog.gameplay_events WHERE participants @> $1::jsonb`,[JSON.stringify([{role:'assist',steam_id:'76561197960265731'}])])).rows[0]['QUERY PLAN'];
    assert.ok(JSON.stringify(plan).includes('gameplay_events_participants_gin'));
    await db.query('ROLLBACK');
    await db.query('BEGIN');await db.query('CREATE ROLE tf2_action_reader_synthetic');
    const access=(await boundedRead(new URL('../../db/access.sql',import.meta.url))).toString().replaceAll(':"reader"','"tf2_action_reader_synthetic"');await db.query(access);
    assert.ok((await db.query("SELECT has_table_privilege('tf2_action_reader_synthetic','serve.gameplay_events','SELECT') ok")).rows[0].ok);
    assert.ok(!(await db.query("SELECT has_table_privilege('tf2_action_reader_synthetic','catalog.gameplay_events','SELECT') ok")).rows[0].ok);
    await db.query('SET LOCAL ROLE tf2_action_reader_synthetic');await rows(synthetic.snapshot_id);await db.query('ROLLBACK');
    console.log(JSON.stringify({events:68,actions:14,real_opt_out_identities_checked:identities.size,synthetic_actor_target_assist_unknown_gates:true,gin_plan:true,reader_grants:true}));
  } finally {await db.end();await rm(scratch,{recursive:true,force:true});}
});

// Run only against an empty disposable database named capture_participant_test.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
const url=process.env.CAPTURE_TEST_DATABASE_URL;
if(process.argv.includes('--require-pg')&&!url) throw Error('CAPTURE_TEST_DATABASE_URL required');

test('capture visibility checks every participant even without an exclusion list', {skip:!url,timeout:60000}, async()=>{
  const db=new pg.Client({connectionString:url}); await db.connect();
  try {
    assert.equal((await db.query('SELECT current_database() n')).rows[0].n,'capture_participant_test');
    assert.equal((await db.query("SELECT to_regnamespace('catalog') n")).rows[0].n,null);
    const directory=new URL('../../db/',import.meta.url);
    for(const file of (await readdir(directory)).filter(n=>/^0[0-2][0-9]_.*\.sql$/.test(n)).sort())
      await db.query(await readFile(new URL(file,directory),'utf8'));
    await db.query('CREATE ROLE capture_test_reader NOLOGIN');
    await db.query('GRANT USAGE ON SCHEMA serve TO capture_test_reader; GRANT SELECT ON serve.gameplay_events TO capture_test_reader');
    const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
    const demo='a'.repeat(64);
    const speech=(await db.query("INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,'{}') RETURNING revision_id",[demo,'b'.repeat(64),sid])).rows[0].revision_id;
    const revision=(await db.query("INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,$3,'test',1,$4) RETURNING gameplay_revision_id",[demo,'c'.repeat(64),sid,speech])).rows[0].gameplay_revision_id;
    const ids=['76561197960265729','76561197960265730'];
    const participants=ids.map(steam_id=>({role:'capper',steam_id,identity_status:'corroborated',handle:null}));
    await db.query("INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,participants,capture_participant_status,capture_participant_reason) VALUES($1,'proved',1,'teamplay_point_captured',$2,'complete','native_capture_list_complete'),($1,'unknown',2,'teamplay_point_captured','[]','unknown','capture_list_invalid'),($1,'old',3,'teamplay_point_captured','[]',NULL,NULL)",[revision,JSON.stringify(participants)]);
    const visible=async()=>{await db.query('SET ROLE capture_test_reader');try{return (await db.query('SELECT event_id FROM serve.gameplay_events WHERE snapshot_id=$1 ORDER BY event_id',[sid])).rows.map(r=>r.event_id)}finally{await db.query('RESET ROLE')}};
    assert.deepEqual(await visible(),['proved']);
    await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[ids[1]]);
    assert.deepEqual(await visible(),[]);
    await db.query('DELETE FROM catalog.excluded_speakers');
    assert.deepEqual(await visible(),['proved']);
    await db.query("UPDATE catalog.gameplay_events SET participants=$2 WHERE gameplay_revision_id=$1 AND event_id='proved'",[revision,JSON.stringify([participants[0],participants[0]])]);
    assert.deepEqual(await visible(),[]);
    for(const malformed of [{},[...participants,{...participants[0]}],[{...participants[0],role:'assist'}],[{role:'capper',steam_id:null,identity_status:'unresolved',handle:null}]]) {
      await db.query("UPDATE catalog.gameplay_events SET participants=$2 WHERE gameplay_revision_id=$1 AND event_id='proved'",[revision,JSON.stringify(malformed)]);
      assert.deepEqual(await visible(),[]);
    }
  } finally {await db.end();}
});

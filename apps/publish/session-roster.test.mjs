import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import pg from 'pg';

const endpoint=process.env.TEST_DATABASE_URL;
const one='76561197960265729', two='76561197960265730';
test('LAN roster backfill, revisions, grants, exclusions and withdrawal', {skip:!endpoint}, async()=>{
 const name='tf2_roster_'+process.pid+'_'+randomBytes(4).toString('hex'), role=name+'_reader';
 const url=new URL(endpoint);url.pathname='/postgres';const admin=new pg.Client({connectionString:url.href});await admin.connect();let db;
 try {
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);url.pathname='/'+name;
  db=new pg.Client({connectionString:url.href});await db.connect();
  const dir=new URL('../../db/',import.meta.url);
  const files=(await readdir(dir)).filter(f=>/^\d{3}_.*\.sql$/.test(f)).sort();
  for(const f of files.filter(f=>Number(f.slice(0,3))<18)) await db.query(await readFile(new URL(f,dir),'utf8'));
  const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
  const demo='a'.repeat(64), manifest={round_intervals:[{ordinal:1,start_kind:'round_start',end_kind:'next_round_start',complete_boundaries:false,start_ms:0,end_ms:10},{ordinal:2,start_kind:'round_start',end_kind:'round_win',complete_boundaries:true,start_ms:10,end_ms:20}],speakers:[{steam_id:one,first_seen_handle:'first'},{steam_id:one,first_seen_handle:'duplicate'},{steam_id:two,first_seen_handle:'silent'},{steam_id:'123',first_seen_handle:'invalid'}]};
  const rev=(await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4) RETURNING revision_id',[demo,'b'.repeat(64),sid,manifest])).rows[0].revision_id;
  await db.query("INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,'clip','x',1,1,$2,'{}')",[rev,'c'.repeat(64)]);
  const sql=await readFile(new URL('018_session_roster.sql',dir),'utf8');await db.query(sql);await db.query(sql);
  for(const f of files.filter(f=>Number(f.slice(0,3))>18)) await db.query(await readFile(new URL(f,dir),'utf8'));
  await db.query(`CREATE ROLE ${role} NOLOGIN`);
  await db.query((await readFile(new URL('access.sql',dir),'utf8')).replaceAll(':"reader"',role));
  await db.query(`SET ROLE ${role}`);
  const roster=()=>db.query('SELECT steam_id,first_seen_handle FROM serve.session_roster WHERE snapshot_id=$1 ORDER BY steam_id',[sid]);
  assert.deepEqual((await db.query('SELECT round_number,start_ms,end_ms,is_complete,start_kind FROM serve.session_round_intervals WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY round_number',[sid,demo])).rows,[{round_number:1,start_ms:'0',end_ms:'10',is_complete:false,start_kind:'round_start'},{round_number:2,start_ms:'10',end_ms:'20',is_complete:true,start_kind:'round_start'}]);
  await db.query('RESET ROLE');
  await db.query('UPDATE catalog.revisions SET manifest=$1 WHERE revision_id=$2',[{...manifest,round_intervals:[...manifest.round_intervals,{ordinal:'bad',start_kind:'round_start',end_kind:'round_win',complete_boundaries:true,start_ms:'bad',end_ms:30}]},rev]);
  await db.query(`SET ROLE ${role}`);
  assert.equal((await db.query('SELECT * FROM serve.session_round_intervals WHERE snapshot_id=$1',[sid])).rowCount,0);
  await db.query('RESET ROLE');await db.query('UPDATE catalog.revisions SET manifest=$1 WHERE revision_id=$2',[manifest,rev]);await db.query(`SET ROLE ${role}`);
  assert.deepEqual((await roster()).rows,[{steam_id:one,first_seen_handle:'first'},{steam_id:two,first_seen_handle:'silent'}]);
  await assert.rejects(db.query('SELECT * FROM catalog.session_roster'),e=>e.code==='42501');
  await db.query('RESET ROLE');await db.query('INSERT INTO catalog.excluded_speakers VALUES($1)',[two]);
  await db.query(`SET ROLE ${role}`);assert.deepEqual((await roster()).rows,[]); // Clip lacks corroborated identity, so no visible clip remains.
  assert.equal((await db.query('SELECT * FROM serve.session_round_intervals WHERE snapshot_id=$1',[sid])).rowCount,0);
  await db.query('RESET ROLE');await db.query('DELETE FROM catalog.excluded_speakers');
  await db.query('UPDATE catalog.revisions SET manifest=$1 WHERE revision_id=$2',[{speakers:[{steam_id:two,first_seen_handle:'new'}]},rev]);
  await db.query(`SET ROLE ${role}`);assert.deepEqual((await roster()).rows,[{steam_id:two,first_seen_handle:'new'}]);
  await db.query('RESET ROLE');
  const next=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
  const nextDemo='d'.repeat(64);
  const nextRev=(await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4) RETURNING revision_id',[nextDemo,'e'.repeat(64),next,{speakers:[{steam_id:one,first_seen_handle:'new revision'}]}])).rows[0].revision_id;
  await db.query(`SET ROLE ${role}`);
  assert.equal((await db.query('SELECT * FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2',[next,nextDemo])).rowCount,0);
  await db.query('RESET ROLE');
  await db.query("INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,'next-clip','x',1,1,$2,'{}')",[nextRev,'f'.repeat(64)]);
  await db.query(`SET ROLE ${role}`);
  assert.equal((await db.query('SELECT * FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2',[next,nextDemo])).rowCount,1);
  await db.query('RESET ROLE');await db.query("UPDATE catalog.snapshots SET expires_at=clock_timestamp()-interval '1 second' WHERE snapshot_id=$1",[next]);
  await db.query(`SET ROLE ${role}`);
  assert.equal((await db.query('SELECT * FROM serve.session_roster WHERE snapshot_id=$1',[next])).rowCount,0);
  await db.query('RESET ROLE');await db.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('clip')");
  await db.query(`SET ROLE ${role}`);assert.equal((await roster()).rowCount,0);await db.query('RESET ROLE');
 } finally {if(db) await db.end();await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);await admin.query(`DROP ROLE IF EXISTS ${role}`);await admin.end();}
});

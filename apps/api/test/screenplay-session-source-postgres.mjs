// Explicit disposable current-migration source test; no real captures.
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
const {Client}=createRequire(process.env.API_PACKAGE??'/app/apps/api/package.json')('pg');
const {credits}=await import('../dist/screenplay-credits.js');
const url=new URL(process.env.MODEL_TEST_ADMIN),name='session_source_proof';url.pathname='/postgres';
const admin=new Client({connectionString:url.href});await admin.connect();let db;
const one='76561197960265729',two='76561197960265730',denied='76561197960265731';
try{
 await admin.query('CREATE DATABASE '+name+' TEMPLATE template0');url.pathname='/'+name;
 db=new Client({connectionString:url.href});await db.connect();
 const dir=new URL('../db/',new URL('file://'+process.env.MODEL_TEST_SCHEMA));
 for(const f of (await readdir(dir)).filter(f=>/^\d{3}_.*\.sql$/.test(f)&&Number(f.slice(0,3))<=21).sort())await db.query(await readFile(new URL(f,dir),'utf8'));
 const sid=(await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id;
 await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)',[denied]);
 const metadata=new Map();
 for(const [i,demo] of ['event-only','chat-only','hidden-only'].entries()){
  const manifest={source:{session_at:'2026-01-02T03:04:05Z',session_at_basis:'replay_listing_data_ts',map:'source_map'},speakers:[one,two,denied].map((steam_id,n)=>({steam_id,first_seen_handle:'synthetic-'+n}))};
  const rid=(await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4) RETURNING revision_id',[demo,String(i+1).repeat(64),sid,manifest])).rows[0].revision_id;
  metadata.set(demo,rid);
  if(demo==='event-only'){
   const gid=(await db.query('INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,$3,$4,1,$5) RETURNING gameplay_revision_id',[demo,'4'.repeat(64),sid,'synthetic',rid])).rows[0].gameplay_revision_id;
   await db.query(`INSERT INTO catalog.gameplay_events(gameplay_revision_id,event_id,source_ordinal,kind,actor_steam_id,actor_identity_status,actor_handle,participants,recorded_at,map,player_class,target_steam_id,target_identity_status,target_handle,assist_status) VALUES($1,'visible',1,'player_spawn',$2,'corroborated','synthetic','[]','2026-01-02T03:14:05Z','wrong_event_map','medic',NULL,NULL,NULL,NULL),($1,'mixed-hidden',2,'player_death',$2,'corroborated','synthetic',$3,'2026-01-02T03:15:05Z','wrong_event_map',NULL,$4,'corroborated','synthetic','present')`,[gid,one,JSON.stringify([{role:'assist',steam_id:denied,identity_status:'corroborated'}]),two]);
  }else{
   const cid=(await db.query('INSERT INTO catalog.player_chat_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,$3,$4,1,$5) RETURNING chat_revision_id',[demo,'5'.repeat(64),sid,'synthetic',rid])).rows[0].chat_revision_id;
   await db.query(`INSERT INTO catalog.player_chat_entries(chat_revision_id,chat_id,source_ordinal,steam_id,channel,text,recorded_at,map) VALUES($1,'chat',1,$2,'global','synthetic','2026-01-02T03:14:05Z','wrong_chat_map')`,[cid,demo==='hidden-only'?denied:two]);
  }
 }
 await db.query('CREATE ROLE source_proof_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE');
 const access=await readFile(new URL('access.sql',dir),'utf8');await db.query(access.replaceAll(':"reader"','source_proof_reader'));
 await db.query('SET ROLE source_proof_reader');
 assert.equal((await db.query('SELECT * FROM serve.clips WHERE snapshot_id=$1',[sid])).rowCount,0);
 assert.equal((await db.query('SELECT * FROM serve.gameplay_events WHERE snapshot_id=$1',[sid])).rowCount,1,'mixed excluded role hides full event');
 assert.equal((await db.query('SELECT * FROM serve.player_chat WHERE snapshot_id=$1',[sid])).rowCount,1);
 for(const demo of ['event-only','chat-only']){
  const roster=(await db.query('SELECT steam_id FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY steam_id',[sid,demo])).rows;
  assert.deepEqual(roster.map(r=>r.steam_id),[one,two]);
  const cast=await credits({query:(sql,args)=>db.query(sql,args)},String(sid),demo);
  assert.equal(cast.cast.length,2);assert.ok(cast.cast.every(p=>!p.has_voice));
 }
 assert.equal((await db.query('SELECT * FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2',[sid,'hidden-only'])).rowCount,0);
 await assert.rejects(db.query('SELECT * FROM catalog.screenplay_demo_metadata_builder'),/permission denied/);
 await db.query('RESET ROLE');await db.query('REVOKE SELECT ON serve.gameplay_events FROM source_proof_reader');await db.query('SET ROLE source_proof_reader');
 assert.equal((await db.query('SELECT * FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2',[sid,'event-only'])).rowCount,0,'a revoked family cannot witness roster visibility');
 assert.equal((await db.query('SELECT * FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2',[sid,'chat-only'])).rowCount,2);

 await db.query('RESET ROLE');
 const rows=(await db.query('SELECT demo_id,speech_revision_id,map,session_at FROM catalog.screenplay_demo_metadata_builder WHERE snapshot_id=$1',[sid])).rows;
 assert.equal(rows.length,3);assert.ok(rows.every(r=>r.map==='source_map'&&r.session_at==='2026-01-02T03:04:05Z'&&metadata.get(r.demo_id)===r.speech_revision_id));
 console.log(JSON.stringify({current_migrations:true,no_voice:true,visible_event:1,visible_chat:1,roster_counts:[2,2],hidden_roster:0,cast_links:4,metadata_manifest_exact:true,private_metadata_denied:true}));
}finally{if(db)await db.end();await admin.query('DROP DATABASE IF EXISTS '+name+' WITH(FORCE)');await admin.query('DROP ROLE IF EXISTS source_proof_reader');await admin.end()}

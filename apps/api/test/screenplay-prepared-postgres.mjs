// Explicit disposable compact-schema PG proof; not in the default test glob.
// Set PREPARED_TEST_ADMIN to a dedicated empty cluster and MODEL_TEST_SCHEMA to
// the exact current 021 file. All databases/roles created here are removed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';
const {Pool}=createRequire(import.meta.url)('pg');
const {exportPreparedRows,importPreparedRows}=await import('../dist/screenplay-prepared.js');
const {projectionManifest}=await import('../dist/screenplay-read-model-manifest.js');
const {modelDigest}=await import('../dist/screenplay-read-model.js');
const origin='tf2_prepared_origin',target='tf2_prepared_target';
const roles=['prepared_source','prepared_writer'];
const root=new Pool({connectionString:process.env.PREPARED_TEST_ADMIN,max:1});
const url=new URL(process.env.PREPARED_TEST_ADMIN);
const pool=(db,role)=>{const u=new URL(url);u.pathname='/'+db;if(role){u.username=role;u.password='fixture-only'}return new Pool({connectionString:u.toString(),max:1})};
const originals=pool(origin),destination=pool(target),source=pool(target,roles[0]),writer=pool(target,roles[1]);
const hash=x=>x.repeat(64),revision='f'.repeat(40),demoSha=modelDigest(['alpha','empty']);
const binding={snapshot_id:'1',dump_sha256:hash('a'),authority_sha256:hash('b'),content_authority_sha256:hash('d')};
let admin;const createdDatabases=[],createdRoles=[];
async function* lines(rows){yield* rows}
async function setup(db,content){
 await db.query(`CREATE SCHEMA catalog;CREATE SCHEMA serve;CREATE TABLE catalog.migrations(version integer PRIMARY KEY);CREATE TABLE catalog.snapshots(snapshot_id bigint PRIMARY KEY,expires_at timestamptz);INSERT INTO catalog.snapshots VALUES(1,now()+interval '1 day');CREATE VIEW serve.snapshots AS SELECT * FROM catalog.snapshots WHERE expires_at>clock_timestamp();
 CREATE TABLE catalog.revisions(revision_id bigint PRIMARY KEY,demo_id text,valid_from bigint,valid_to bigint,manifest jsonb);CREATE TABLE catalog.session_roster(revision_id bigint,steam_id text,first_seen_handle text);CREATE TABLE catalog.excluded_speakers(steam_id text);
 CREATE TABLE catalog.gameplay_revisions(demo_id text,valid_from bigint,valid_to bigint);CREATE TABLE catalog.player_event_revisions(demo_id text,valid_from bigint,valid_to bigint);CREATE TABLE catalog.player_chat_revisions(demo_id text,valid_from bigint,valid_to bigint);
 CREATE VIEW serve.clips AS SELECT 1::bigint AS snapshot_id,''::text AS demo_id WHERE false;CREATE VIEW serve.gameplay_events AS SELECT * FROM serve.clips;CREATE VIEW serve.player_events AS SELECT * FROM serve.clips;CREATE VIEW serve.player_chat AS SELECT * FROM serve.clips;`);
 const schema=fs.readFileSync(process.env.MODEL_TEST_SCHEMA,'utf8');assert.ok(schema.includes('CREATE TABLE catalog.screenplay_entries_store'),'Exact compact schema required');await db.query(schema);
 await db.query(`CREATE OR REPLACE VIEW serve.screenplay_current_authority AS SELECT '${hash('a')}'::text AS dump_sha256,'${hash('b')}'::text AS authority_sha256,'${content}'::text AS content_authority_sha256,1::bigint AS policy_epoch,clock_timestamp()+interval '1 hour' AS fresh_until,clock_timestamp() AS observed_at`);
}
try{
 assert.equal((await root.query("SELECT count(*)::int AS n FROM pg_database WHERE datname=ANY($1)",[[origin,target]])).rows[0].n,0,'Refuse existing fixture databases');
 assert.equal((await root.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname=ANY($1)',[roles])).rows[0].n,0,'Refuse existing fixture roles');
 for(const db of [origin,target]){await root.query('CREATE DATABASE '+db);createdDatabases.push(db)}
 for(const role of roles){await root.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD 'fixture-only'`);createdRoles.push(role)}
 await root.query(`ALTER ROLE ${roles[0]} SET default_transaction_read_only=on`);
 await setup(originals,hash('c'));await setup(destination,hash('d'));admin=await originals.connect();
 const pub=modelDigest({schema:1,snapshot:'1',dump:hash('a'),authority:hash('b'),content:hash('c'),formatterRevision:revision,scope:{kind:'snapshot'},expected_demo_sha256:demoSha});
 await admin.query(`INSERT INTO catalog.screenplay_publications(publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256) VALUES($1,1,$2,$3,$4,$5,'{"kind":"snapshot"}',2,$6)`,[pub,hash('a'),hash('b'),hash('c'),revision,demoSha]);
 await admin.query("INSERT INTO catalog.screenplay_demo_ids(demo_id) VALUES('alpha'),('empty')");
 const actor='76561198000000001',perVariant=2001,total=perVariant*2;
 for(const variant of [0,1]){
  const payload={key:{session:'2026-11-17',demo:'alpha',time:0,ordinal:0,type:'voice',id:'synthetic'},type:'voice',role:'own',line:{clip_id:'synthetic',demo_id:'alpha',steam_id:actor,transcript:'Héllo',words:[],recorded_at:'2026-11-17T00:00:00.123456Z'}};
  await admin.query(`INSERT INTO catalog.screenplay_entries_store(variant,entry_no,source_event_order,session_order,demo_key,time_ms,ordinal,entry_type,entry_id,recorded_at,payload) SELECT $1::smallint,i,8+i,'2026-11-17',id,0,i-1,'voice','synthetic-'||i,'2026-11-17T00:00:00.123456Z',jsonb_set(jsonb_set(jsonb_set(jsonb_set($2::jsonb,'{key,id}',to_jsonb('synthetic-'||i)),'{key,ordinal}',to_jsonb(i-1)),'{line,clip_id}',to_jsonb('synthetic-'||i)),'{line,transcript}',to_jsonb(CASE WHEN $1::smallint=1 AND i%100=0 THEN repeat('é',300000) ELSE 'Héllo' END)) FROM catalog.screenplay_demo_ids CROSS JOIN generate_series(1,$3::int) i WHERE demo_id='alpha'`,[variant,payload,perVariant]);
  await admin.query(`INSERT INTO catalog.screenplay_members_store(variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no) SELECT $1,$2,i,id,false,ARRAY['own'],i,i,i,i FROM catalog.screenplay_demo_ids CROSS JOIN generate_series(1,$3::int) i WHERE demo_id='alpha'`,[variant,actor,perVariant]);
  await admin.query(`INSERT INTO catalog.screenplay_actors VALUES($1,$2,$3,'',$4,$4),($1,$2,$3,'alpha',$4,$4)`,[pub,variant,actor,perVariant]);
  for(const demo of ['alpha','empty'])await admin.query(`INSERT INTO catalog.screenplay_demos VALUES($1,$2,$3,$4,$7,$5,1,$6,'truncated',0,$8,'[]','2026-11-17T00:00:00.123456Z','synthetic',1,$9,$10)`,[pub,variant,demo,demo==='alpha'?1:null,demo==='alpha'?perVariant:0,hash('e'),demo==='alpha'?perVariant:null,{cast:[]},{voice:demo==='alpha'?perVariant:0},demo==='alpha'?1:null]);
 }
 await admin.query('UPDATE catalog.screenplay_publications SET entry_count=$1,member_count=$1',[total]);
 await admin.query('BEGIN');const manifest=await projectionManifest(admin,pub);await admin.query("UPDATE catalog.screenplay_publications SET state='sealed',manifest_sha256=$1",[manifest]);await admin.query('COMMIT');
 const rows=[],started=performance.now();const measured=await exportPreparedRows(admin,pub,manifest,async line=>rows.push(line.slice(0,-1)));
 await destination.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${target} FROM PUBLIC;GRANT CONNECT ON DATABASE ${target} TO ${roles.join(',')};GRANT USAGE ON SCHEMA serve TO ${roles[0]};GRANT SELECT ON serve.snapshots,serve.screenplay_current_authority TO ${roles[0]};GRANT USAGE ON SCHEMA catalog TO ${roles[1]};GRANT SELECT ON catalog.screenplay_publications,catalog.screenplay_entries,catalog.screenplay_members,catalog.screenplay_actors,catalog.screenplay_demos,catalog.screenplay_demo_ids,catalog.screenplay_entries_store,catalog.screenplay_members_store TO ${roles[1]};GRANT INSERT(publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256),UPDATE(entry_count,member_count,manifest_sha256) ON catalog.screenplay_publications TO ${roles[1]};GRANT INSERT ON catalog.screenplay_demo_ids,catalog.screenplay_entries_store,catalog.screenplay_members_store,catalog.screenplay_actors,catalog.screenplay_demos TO ${roles[1]};GRANT USAGE,SELECT ON SEQUENCE catalog.screenplay_demo_ids_id_seq TO ${roles[1]};`);
 for(const relation of ['serve.clips','catalog.screenplay_entries','catalog.screenplay_entries_store'])await assert.rejects(source.query('SELECT * FROM '+relation),/permission denied/);
 await assert.rejects(writer.query('SELECT * FROM serve.clips'),/permission denied/);
 await assert.rejects(writer.query("UPDATE catalog.screenplay_publications SET state='sealed'"),/permission denied/);
 const {header,...counts}=measured,expect={...counts,snapshot_id:'1',dump_sha256:hash('a'),authority_sha256:hash('b'),source_content_authority_sha256:hash('c'),formatter_revision:revision,expected_demo_count:2,expected_demo_sha256:demoSha};
 await assert.rejects(importPreparedRows(source,writer,binding,{...expect,body_sha256:hash('0')},lines(rows)));
 assert.equal((await destination.query('SELECT count(*)::int AS n FROM catalog.screenplay_publications')).rows[0].n,0,'Failed import rolls back all rows');
 const batches=[];const connect=writer.connect.bind(writer);writer.connect=async()=>{const client=await connect();const query=client.query.bind(client);client.query=(...args)=>{if(String(args[0]).startsWith('INSERT')&&typeof args[1]?.[1]==='string'&&args[1][1].startsWith('[')){const rows=JSON.parse(args[1][1]);batches.push({rows:rows.length,bytes:Buffer.byteLength(args[1][1]),kind:rows[0][0]})}return query(...args)};return client};
 const result=await importPreparedRows(source,writer,binding,expect,lines(rows));assert.notEqual(result.publication_id,pub,'Local content authority rebinds parent');
 assert.ok(batches.some(b=>b.rows===1000),'row ceiling exercised');assert.ok(batches.every(b=>b.rows<=1000&&b.bytes<=4*1024*1024),'row and byte budgets preserved');assert.ok(batches.some(b=>b.kind==='entry'&&b.rows<1000&&b.bytes>3*1024*1024),'wide Unicode rows flush at byte bound');
 const imported=[];await destination.query('BEGIN');
 const {MODEL_MANIFEST_QUERIES}=await import('../dist/screenplay-read-model-manifest.js');
 for(const sql of MODEL_MANIFEST_QUERIES.slice(1))for(const row of (await destination.query(sql,[result.publication_id])).rows)imported.push(row.line);
 await destination.query('COMMIT');assert.deepEqual(imported,rows.slice(1),'Exact PG canonical body, including microseconds/Unicode/zero demo');
 await assert.rejects(importPreparedRows(source,writer,binding,expect,lines(rows)),/empty current model/);
 await destination.query("UPDATE catalog.screenplay_publications SET state='sealed'");
 assert.equal((await destination.query('SELECT count(*)::int AS n FROM serve.screenplay_entries')).rows[0].n,total);
 await destination.query(`CREATE OR REPLACE VIEW serve.screenplay_current_authority AS SELECT '${hash('a')}'::text AS dump_sha256,'${hash('b')}'::text AS authority_sha256,'${hash('d')}'::text AS content_authority_sha256,2::bigint AS policy_epoch,clock_timestamp()-interval '1 second' AS fresh_until,clock_timestamp() AS observed_at`);
 assert.equal((await destination.query('SELECT count(*)::int AS n FROM serve.screenplay_entries')).rows[0].n,0,'Authority expiry closes projection visibility');
 await assert.rejects(importPreparedRows(source,writer,binding,expect,lines(rows)),/expired/);
 console.log(JSON.stringify({synthetic:true,compact:true,rows:counts.rows,entries:total,members:total,batch_bounds:true,zero_entry_demo:true,truncated_tick_zero:true,body_parity:true,source_hydration_denied:true,writer_seal_denied:true,rollback:true,local_authority_rebound:true,expiry_denied:true,elapsed_ms:performance.now()-started}));
}finally{
 if(admin)admin.release();await Promise.all([originals.end(),destination.end(),source.end(),writer.end()]);
 // Only remove objects after this run proved their names absent initially.
 for(const db of createdDatabases)await root.query('DROP DATABASE '+db+' WITH (FORCE)');
 for(const role of createdRoles)await root.query('DROP ROLE '+role);
 await root.end();
}

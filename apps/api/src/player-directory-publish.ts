import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {directoryObservations,type PublishedProfile} from './player-directory.js';

export const DIRECTORY_MAX_BYTES=16*1024*1024;
/** Bound on the generator's intermediate input: the summed JSON bytes of every
 * visible demo's observations, which aggregateDirectory sends to PostgreSQL in
 * one parameter. It is not the payload bound: observations cost about 2.4x the
 * aggregated payload, so DIRECTORY_MAX_BYTES must not be applied here (the
 * catalog passed it at 846 visible demos; at 891 the payload was 7.5 MB). Sized
 * by running this generator in the sender's 512 MB container (Node heap limit
 * 259 MB) on a synthetic catalog with multi-byte names: at 32 MiB of
 * observations, peak heap 175 MB and the aggregate statement 2.5 s of its 5 s
 * timeout; at 47.5 MiB, 249 MB and 3.4 s, too close to both limits. Timing was
 * measured on an idle disposable PostgreSQL; in production the generator reads
 * the live catalogue database while the export runs, so recheck the aggregate
 * time there as the catalog nears this bound. Raising it needs a larger
 * container, measured again. */
export const DIRECTORY_OBSERVATION_MAX_BYTES=32*1024*1024;
export type PolicyInputs={excluded:string[];blocked:string[];bindings:[string,string,string,boolean][];snapshot:[string,string|null]};
export type DirectoryPlayer={steamid:string;name:string;clip_count:number;aliases:string[];profile:PublishedProfile};
export type DirectoryInventory={snapshot_id:string;policy_epoch:string;candidates:string[];policy_inputs:PolicyInputs};
export type DirectoryPayload={format:'tf2-player-directory-v3';snapshot_id:string;dump_sha256:string|null;policy_inputs:PolicyInputs;demos:string[];players:DirectoryPlayer[];search_summary:{count:number;bytes:number}};
const hex=/^[a-f0-9]{64}$/;
const decimal=/^(0|[1-9][0-9]{0,18})$/;
const player=(v:unknown):v is string=>typeof v==='string'&&/^76561[0-9]{12}$/.test(v)&&v>='76561197960265729'&&v<='76561202255233023';
const ordered=(items:string[])=>items.every((v,i)=>typeof v==='string'&&v.length>0&&(i===0||Buffer.compare(Buffer.from(items[i-1]),Buffer.from(v))<0));
export function validatePolicy(p:PolicyInputs,snapshot:string){
 assert.ok(p&&Array.isArray(p.excluded)&&p.excluded.length<=100000&&p.excluded.every(player)&&ordered(p.excluded));
 assert.ok(Array.isArray(p.blocked)&&p.blocked.length<=100000&&p.blocked.every(v=>hex.test(v))&&ordered(p.blocked));
 assert.ok(Array.isArray(p.bindings)&&p.bindings.length<=16000);
 for(const b of p.bindings)assert.ok(Array.isArray(b)&&b.length===4&&hex.test(b[0])&&hex.test(b[1])&&typeof b[2]==='string'&&decimal.test(b[2])&&typeof b[3]==='boolean');
 assert.equal(new Set(p.bindings.map(b=>JSON.stringify(b))).size,p.bindings.length);
 assert.ok(Array.isArray(p.snapshot)&&p.snapshot.length===2&&p.snapshot[0]===snapshot&&(p.snapshot[1]===null||typeof p.snapshot[1]==='string'));
}
export function validateDirectory(value:unknown):asserts value is DirectoryPayload{
 const p=value as DirectoryPayload;
 assert.ok(p&&p.format==='tf2-player-directory-v3'&&typeof p.snapshot_id==='string'&&decimal.test(p.snapshot_id)&&typeof p.dump_sha256==='string'&&hex.test(p.dump_sha256));
 validatePolicy(p.policy_inputs,p.snapshot_id);
 assert.ok(p.search_summary&&Number.isSafeInteger(p.search_summary.count)&&p.search_summary.count>=0&&p.search_summary.count<=2147483647&&Number.isSafeInteger(p.search_summary.bytes)&&p.search_summary.bytes>=0,'Invalid search summary');
 assert.ok(Array.isArray(p.demos)&&p.demos.length<=10000&&p.demos.every(v=>hex.test(v))&&ordered(p.demos));
 assert.ok(p.demos.every(d=>!p.policy_inputs.blocked.includes(d)),'Blocked demo in directory');
 assert.ok(Array.isArray(p.players)&&p.players.length<=100000&&ordered(p.players.map(r=>r.steamid)));
 for(const r of p.players){
  assert.ok(player(r.steamid)&&typeof r.name==='string'&&r.name.length>0&&Number.isSafeInteger(r.clip_count)&&r.clip_count>=0&&r.clip_count<=2147483647);
  assert.ok(Array.isArray(r.aliases)&&r.aliases.length<=100000&&ordered(r.aliases)&&r.aliases.includes(r.name));
  assert.ok(!p.policy_inputs.excluded.includes(r.steamid),'Excluded player in directory');
  const f=r.profile;
  assert.ok(f&&f.clip_count===r.clip_count&&typeof f.latest_name==='string'&&f.latest_name.length>0);
  assert.ok(f.first_seen&&typeof f.first_seen.name==='string'&&f.first_seen.name.length>0&&p.demos.includes(f.first_seen.demo_id));
  assert.ok(f.first_seen.steam_id===null||player(f.first_seen.steam_id));
  assert.ok(f.first_seen.recorded_at===null||Number.isFinite(Date.parse(f.first_seen.recorded_at)));
  assert.equal(f.first_seen.basis,f.first_seen.recorded_at===null?'session_date_unknown':'earliest_known_session');
  assert.ok(Array.isArray(f.aliases)&&f.aliases.length===f.alias_count&&f.alias_count>0&&f.alias_count<=100000);
  assert.ok(Array.isArray(f.sessions)&&f.sessions.length===f.session_count&&f.session_count>0&&f.session_count<=10000);
  for(const a of f.aliases)assert.ok(typeof a.name==='string'&&a.name.length>0&&Number.isSafeInteger(a.clip_count)&&a.clip_count>=0&&Number.isSafeInteger(a.session_count)&&a.session_count>0);
  for(const s of f.sessions)assert.ok(p.demos.includes(s.demo_id)&&(s.map===null||typeof s.map==='string')&&(s.recorded_at===null||Number.isFinite(Date.parse(s.recorded_at)))&&Number.isSafeInteger(s.clip_count)&&s.clip_count>=0);
  assert.equal(new Set(f.aliases.map(a=>a.name)).size,f.alias_count);
  assert.equal(new Set(f.sessions.map(s=>s.demo_id)).size,f.session_count);
  assert.equal(f.aliases.reduce((sum,a)=>sum+a.clip_count,0),f.clip_count);
  assert.equal(f.sessions.reduce((sum,s)=>sum+s.clip_count,0),f.clip_count);
 }
 assert.ok(Buffer.byteLength(JSON.stringify(p))<=DIRECTORY_MAX_BYTES,'Directory byte bound exceeded');
}

/** Collapse source observations once at publication time, retaining PostgreSQL
 * microseconds, bigint ordering and every searchable alias. */
export async function aggregateDirectory(db:Pick<PoolClient,'query'>,demos:{demo_id:string;observations:unknown[]}[]):Promise<DirectoryPlayer[]>{
 const {rows}=await db.query(`WITH observations AS MATERIALIZED (
  SELECT d->>'demo_id' AS demo_id,o.* FROM jsonb_array_elements($1::jsonb) d
  CROSS JOIN LATERAL jsonb_to_recordset(d->'observations') o(steam_id text,map text,recorded_at timestamptz,name text,first_name text,first_steam_id text,clip_count int,ordinal bigint,tie text,last_ordinal bigint,last_tie text)
 ), players AS (
  SELECT DISTINCT ON(steam_id) steam_id,first_name AS name,(sum(clip_count) OVER(PARTITION BY steam_id))::int AS clip_count
  FROM observations ORDER BY steam_id,recorded_at ASC NULLS LAST,demo_id,ordinal,tie
 ), firsts AS (
  SELECT DISTINCT ON(steam_id) steam_id,first_name AS name,first_steam_id AS first_steam_id,demo_id,recorded_at
  FROM observations ORDER BY steam_id,recorded_at ASC NULLS LAST,demo_id,ordinal,tie
 ), latest AS (
  SELECT DISTINCT ON(steam_id) steam_id,name FROM observations WHERE recorded_at IS NOT NULL AND name<>'Unknown speaker'
  ORDER BY steam_id,recorded_at DESC,demo_id DESC,last_ordinal DESC,last_tie DESC
 ), profile_aliases AS (
  SELECT steam_id,name,sum(clip_count)::int AS clip_count,count(DISTINCT demo_id)::int AS session_count
  FROM observations GROUP BY steam_id,name
 ), alias_lists AS (
  SELECT steam_id,count(*)::int AS alias_count,jsonb_agg(jsonb_build_object('name',name,'clip_count',clip_count,'session_count',session_count) ORDER BY clip_count DESC,name) AS aliases
  FROM profile_aliases GROUP BY steam_id
 ), profile_sessions AS (
  SELECT steam_id,demo_id,min(map) AS map,min(recorded_at) AS recorded_at,sum(clip_count)::int AS clip_count
  FROM observations GROUP BY steam_id,demo_id
 ), session_lists AS (
  SELECT steam_id,count(*)::int AS session_count,jsonb_agg(jsonb_build_object('demo_id',demo_id,'map',map,'recorded_at',recorded_at,'clip_count',clip_count) ORDER BY recorded_at DESC NULLS LAST,demo_id) AS sessions
  FROM profile_sessions GROUP BY steam_id
 ), aliases AS (
  SELECT steam_id,array_agg(DISTINCT a.name COLLATE "C" ORDER BY a.name COLLATE "C") AS aliases
  FROM observations CROSS JOIN LATERAL (VALUES(name),(first_name)) a(name) GROUP BY steam_id
 ) SELECT p.steam_id AS steamid,p.name,p.clip_count,a.aliases,
  jsonb_build_object('clip_count',p.clip_count,'session_count',s.session_count,'alias_count',al.alias_count,
   'first_seen',jsonb_build_object('name',f.name,'steam_id',f.first_steam_id,'demo_id',f.demo_id,'recorded_at',f.recorded_at,
    'basis',CASE WHEN f.recorded_at IS NULL THEN 'session_date_unknown' ELSE 'earliest_known_session' END),
   'latest_name',coalesce(l.name,f.name),'aliases',al.aliases,'sessions',s.sessions) AS profile
 FROM players p JOIN aliases a USING(steam_id) JOIN firsts f USING(steam_id)
 LEFT JOIN latest l USING(steam_id) JOIN alias_lists al USING(steam_id) JOIN session_lists s USING(steam_id)
 ORDER BY p.steam_id COLLATE "C" LIMIT 100001`,[JSON.stringify(demos)]);
 assert.ok(rows.length<=100000,'Directory player bound exceeded');return rows;
}

/** Inventory and connection must belong to the same capture-owned snapshot.
 * The capture attaches its completed dump digest afterwards and retains bytes. */
export async function generateDirectory(pool:Pool,inventory:DirectoryInventory,exportedSnapshot:string,boundDump?:string,observationLimit=DIRECTORY_OBSERVATION_MAX_BYTES):Promise<DirectoryPayload>{
 assert.ok(/^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$/.test(exportedSnapshot),'Invalid exported snapshot');
 assert.ok(decimal.test(inventory.snapshot_id)&&decimal.test(inventory.policy_epoch));validatePolicy(inventory.policy_inputs,inventory.snapshot_id);
 assert.ok(Array.isArray(inventory.candidates)&&inventory.candidates.length<=10000&&inventory.candidates.every(v=>hex.test(v))&&ordered(inventory.candidates));
 const db=await pool.connect();let discard=false;
 try{
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await db.query(`SET TRANSACTION SNAPSHOT '${exportedSnapshot}'`);
  await db.query("SET LOCAL statement_timeout='5s'");await db.query('SET LOCAL jit=off');
  const identity=(await db.query('SELECT current_user,session_user')).rows[0];
  assert.equal(identity.current_user,'tf2_api','Source role is not tf2_api');assert.equal(identity.session_user,'tf2_api','Source role is not tf2_api');
  assert.equal(String((await db.query('SELECT epoch::text FROM serve.policy')).rows[0]?.epoch),inventory.policy_epoch,'Source policy changed');
  assert.equal((await db.query('SELECT snapshot_id FROM serve.snapshots WHERE snapshot_id=$1',[inventory.snapshot_id])).rows.length,1,'Source snapshot unavailable');
  // A retained published source must prove the same semantic policy/dump
  // binding inside this exported snapshot. Epochs alone are not that proof.
  if(boundDump)assert.match(boundDump,hex);
  const sourceAuthority=boundDump ? await sourceDirectoryAuthority(db,{...inventory,dump_sha256:boundDump}) : undefined;
  const demos:{demo_id:string;observations:unknown[]}[]=[];let bytes=0;
  for(const demo of inventory.candidates){
   if(inventory.policy_inputs.blocked.includes(demo))continue;
   const visible=(await db.query(`SELECT EXISTS(SELECT FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2)
    OR EXISTS(SELECT FROM serve.player_chat WHERE snapshot_id=$1 AND demo_id=$2)
    OR EXISTS(SELECT FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2)
    OR EXISTS(SELECT FROM serve.player_events WHERE snapshot_id=$1 AND demo_id=$2) AS visible`,[inventory.snapshot_id,demo])).rows[0]?.visible;
   assert.equal(typeof visible,'boolean');if(!visible)continue;
   assert.ok(!inventory.policy_inputs.blocked.includes(demo),'Blocked demo in directory');
   const roster=(await db.query('SELECT steam_id,first_seen_handle FROM serve.session_roster WHERE snapshot_id=$1 AND demo_id=$2 LIMIT 4097',[inventory.snapshot_id,demo])).rows;
   assert.ok(roster.length<=4096,'Roster bound exceeded');
   const item={demo_id:demo,observations:await directoryObservations(db,inventory.snapshot_id,demo,roster)};
   bytes+=Buffer.byteLength(JSON.stringify(item));assert.ok(bytes<=observationLimit,'Directory observations bound exceeded');demos.push(item);
  }
  const players=await aggregateDirectory(db,demos);
  // Count every visible recording, including unidentified speakers omitted from
  // the player directory. Apply the same capture's allowed demo population.
  const search_summary=(await db.query(`SELECT count(*)::integer AS count,coalesce(sum(audio_bytes),0)::float8 AS bytes
   FROM serve.clips WHERE snapshot_id=$1 AND demo_id=ANY($2::text[])`,[inventory.snapshot_id,demos.map(d=>d.demo_id)])).rows[0];
  assert.equal(String((await db.query('SELECT epoch::text FROM serve.policy')).rows[0]?.epoch),inventory.policy_epoch);
  assert.equal((await db.query('SELECT snapshot_id FROM serve.snapshots WHERE snapshot_id=$1',[inventory.snapshot_id])).rows.length,1);
  const result:DirectoryPayload={format:'tf2-player-directory-v3',snapshot_id:inventory.snapshot_id,dump_sha256:null,policy_inputs:inventory.policy_inputs,demos:demos.map(d=>d.demo_id),players,search_summary};
  validateDirectory({...result,dump_sha256:'0'.repeat(64)});
  if(boundDump)assert.equal(await sourceDirectoryAuthority(db,{...inventory,dump_sha256:boundDump}),sourceAuthority,'Source directory authority mismatch');
  await db.query('COMMIT');return result;
 }catch(error){try{await db.query('ROLLBACK')}catch{discard=true}throw error}finally{db.release(discard)}
}

const DIRECTORY_VIEW_SQL=`CREATE OR REPLACE VIEW serve.player_directory WITH(security_barrier=true) AS
 SELECT d.publication_id,p.snapshot_id,d.players,d.search_summary FROM origin_private.player_directory d
 JOIN serve.screenplay_publications p USING(publication_id) WHERE d.singleton AND p.build_scope->>'kind'='snapshot';
REVOKE ALL ON serve.player_directory FROM PUBLIC;
GRANT SELECT ON serve.player_directory TO tf2_api;`;
export const DIRECTORY_SCHEMA_SQL=`CREATE SCHEMA IF NOT EXISTS origin_private;
CREATE TABLE IF NOT EXISTS origin_private.player_directory (
 singleton boolean PRIMARY KEY CHECK(singleton),publication_id text NOT NULL,payload_sha256 text NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}$'),
 players jsonb NOT NULL CHECK(jsonb_typeof(players)='array'),search_summary jsonb NOT NULL CHECK(jsonb_typeof(search_summary)='object'));
REVOKE ALL ON origin_private.player_directory FROM PUBLIC,tf2_api;
${DIRECTORY_VIEW_SQL}`;

const DIRECTORY_AUTHORITY_SQL=`WITH policy AS (
  SELECT $2::jsonb AS p
 ), positive AS (
  SELECT b->>0 AS digest,b->>1 AS binding,(b->>2)::bigint AS revision,(b->>3)::boolean AS valid
  FROM policy,jsonb_array_elements(p->'bindings') b
 ), expected AS (
  SELECT encode(sha256(convert_to(jsonb_build_array('screenplay-authority-v2',$3::text,p->'excluded',p->'blocked',
   (SELECT coalesce(jsonb_agg(jsonb_build_array(digest,binding,revision,valid) ORDER BY digest COLLATE "C",binding COLLATE "C",revision,valid),'[]'::jsonb) FROM positive),p->'snapshot')::text,'UTF8')),'hex') AS authority FROM policy
 ) `;

export async function sourceDirectoryAuthority(db:PoolClient,p:Pick<DirectoryPayload,'snapshot_id'|'policy_inputs'|'dump_sha256'>){
 const {rows}=await db.query(`${DIRECTORY_AUTHORITY_SQL}
 SELECT a.authority_sha256 FROM serve.screenplay_current_authority a CROSS JOIN expected e
 WHERE a.dump_sha256=$3 AND a.authority_sha256=e.authority
 AND EXISTS(SELECT FROM serve.snapshots s WHERE s.snapshot_id=$1::bigint)`,[p.snapshot_id,JSON.stringify(p.policy_inputs),p.dump_sha256]);
 assert.equal(rows.length,1,'Source directory authority mismatch');return rows[0].authority_sha256 as string;
}

async function directoryPublication(db:PoolClient,p:Pick<DirectoryPayload,'snapshot_id'|'policy_inputs'|'dump_sha256'>){
 const {rows}=await db.query(`${DIRECTORY_AUTHORITY_SQL}SELECT p.publication_id FROM serve.screenplay_publications p CROSS JOIN serve.screenplay_current_authority a CROSS JOIN expected e
 WHERE p.snapshot_id=$1 AND p.build_scope->>'kind'='snapshot' AND a.dump_sha256=$3 AND a.authority_sha256=e.authority`,[p.snapshot_id,JSON.stringify(p.policy_inputs),p.dump_sha256]);
 assert.equal(rows.length,1,'Directory dataset/policy publication mismatch');
 return rows[0].publication_id as string;
}

export async function targetBinding(db:PoolClient,p:Pick<DirectoryPayload,'snapshot_id'|'policy_inputs'|'dump_sha256'|'demos'>){
 const publication=await directoryPublication(db,p);
 const demos=(await db.query('SELECT demo_id FROM serve.screenplay_demos WHERE publication_id=$1 AND variant=0 ORDER BY demo_id COLLATE "C" LIMIT 10001',[publication])).rows.map(r=>r.demo_id);
 assert.deepEqual(demos,p.demos,'Directory demo coverage mismatch');return publication as string;
}

/** Only the authenticated local receiver invokes this with its selected DB.
 * The transport hash detects corruption; it is not source authentication. */
export async function installDirectory(pool:Pool,body:Buffer,expectedSha:string){
 assert.ok(body.length<=DIRECTORY_MAX_BYTES&&hex.test(expectedSha));
 assert.equal(createHash('sha256').update(body).digest('hex'),expectedSha,'Directory digest mismatch');
 const payload:unknown=JSON.parse(body.toString('utf8'));validateDirectory(payload);
 const db=await pool.connect();let discard=false;
 try{
  await db.query('BEGIN');await db.query("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='5s'; SET LOCAL jit=off");
  await db.query("SELECT pg_advisory_xact_lock(hashtext('tf2-player-directory'))");
  const schema=(await db.query("SELECT to_regclass('origin_private.player_directory') IS NOT NULL AS storage,to_regclass('serve.player_directory') IS NOT NULL AS reader,(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid=to_regclass('origin_private.player_directory')) AS storage_owner,(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid=to_regclass('serve.player_directory')) AS reader_owner,EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('origin_private.player_directory') AND attname='search_summary' AND NOT attisdropped) AS summary_column")).rows[0];
  assert.equal(schema.storage,schema.reader,'Partial directory schema requires repair');
  // Replacing a view or repeating GRANT would take an AccessExclusive lock
  // during live reads. The current schema is installed only once.
  if(!schema.storage){
   await db.query('SET LOCAL ROLE tf2_db_owner');await db.query(DIRECTORY_SCHEMA_SQL);await db.query('RESET ROLE');
  }else{
   // Repair objects from the faulty installer once; normal retries remain DML-only.
   if(schema.storage_owner!=='tf2_db_owner')await db.query('ALTER TABLE origin_private.player_directory OWNER TO tf2_db_owner');
   if(schema.reader_owner!=='tf2_db_owner')await db.query('ALTER VIEW serve.player_directory OWNER TO tf2_db_owner');
   if(!schema.summary_column){
    await db.query('SET LOCAL ROLE tf2_db_owner');
    await db.query("ALTER TABLE origin_private.player_directory ADD COLUMN search_summary jsonb CHECK(jsonb_typeof(search_summary)='object')");
    await db.query(DIRECTORY_VIEW_SQL);await db.query('RESET ROLE');
   }
  }
  await db.query('SET LOCAL ROLE tf2_api');const publication=await targetBinding(db,payload);await db.query('SET LOCAL ROLE tf2_db_owner');
  await db.query(`INSERT INTO origin_private.player_directory(singleton,publication_id,payload_sha256,players,search_summary) VALUES(true,$1,$2,$3,$4)
   ON CONFLICT(singleton) DO UPDATE SET publication_id=excluded.publication_id,payload_sha256=excluded.payload_sha256,players=excluded.players,search_summary=excluded.search_summary
   WHERE (player_directory.publication_id,player_directory.payload_sha256,player_directory.search_summary) IS DISTINCT FROM (excluded.publication_id,excluded.payload_sha256,excluded.search_summary)`,[publication,expectedSha,JSON.stringify(payload.players),JSON.stringify(payload.search_summary)]);
  if(schema.storage&&!schema.summary_column)await db.query('ALTER TABLE origin_private.player_directory ALTER COLUMN search_summary SET NOT NULL');
  await db.query('SET LOCAL ROLE tf2_api');assert.equal(await targetBinding(db,payload),publication);await db.query('RESET ROLE');
  await db.query('COMMIT');return {ok:true,directory_sha256:expectedSha,publication_id:publication,snapshot_id:payload.snapshot_id,players:payload.players.length,demos:payload.demos.length,bytes:body.length};
 }catch(error){try{await db.query('ROLLBACK')}catch{discard=true}throw error}finally{db.release(discard)}
}

/** Private operational stderr intentionally omits values, SQL, paths and stacks. */
export function directoryFailure(error:unknown,stage:string){
 const e=error as {code?:unknown;message?:unknown};
 const names:Record<string,string>={
  'Directory dataset/policy publication mismatch':'dataset_policy_publication',
  'Directory demo coverage mismatch':'demo_coverage',
  'Invalid search summary':'search_summary',
  'Directory digest mismatch':'digest',
  'Partial directory schema requires repair':'partial_schema',
  'Source policy changed':'source_policy',
  'Source directory authority mismatch':'source_authority',
  'Source snapshot unavailable':'source_snapshot',
  'Source role is not tf2_api':'source_role',
  'Invalid exported snapshot':'exported_snapshot',
  'Directory byte bound exceeded':'payload_bound',
  'Directory observations bound exceeded':'observation_bound',
  'Directory player bound exceeded':'player_bound',
  'Roster bound exceeded':'roster_bound',
  'Blocked demo in directory':'blocked_demo',
  'Excluded player in directory':'excluded_player',
 };
 const code=typeof e?.code==='string'?e.code:'';
 const message=typeof e?.message==='string'?e.message.split('\n',1)[0]:'';
 return {error:'player_directory_failed',stage,
  ...(/^[0-9A-Z]{5}$/.test(code)?{sqlstate:code}:{}),
  ...(code==='ERR_ASSERTION'?{invariant:names[message]??'validation'}:{}),
  ...(['ENOENT','EACCES','ECONNREFUSED','ETIMEDOUT'].includes(code)?{io_error:code}:{}),
 };
}

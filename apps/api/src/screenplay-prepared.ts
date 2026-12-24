/** Fixed current-schema prepared projection transport. The trusted LAN controller
 * admits the verifier receipt; these codecs do not authenticate caller metadata.
 * No source hydration, ticket minting, DDL or seal transition belongs here. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {projectionManifest,scanProjectionRows} from './screenplay-read-model-manifest.js';
import {modelDigest} from './screenplay-read-model.js';
import {assertProjectionBinding,type ProjectionBinding} from './screenplay-read-model-build.js';

const hex=/^[a-f0-9]{64}$/;
const kinds=['entry','member','actor','demo'] as const;
/** Record arity per kind; must match db/screenplay_manifest.sql (tested). */
export const PREPARED_ROW_LENGTHS={entry:12,member:11,actor:6,demo:17} as const;
const lengths=PREPARED_ROW_LENGTHS;
export type PreparedRows={sha256:string;body_sha256:string;bytes:number;rows:number;entries:number;members:number};
export type PreparedExpectation=PreparedRows & {
 snapshot_id:string;dump_sha256:string;authority_sha256:string;
 source_content_authority_sha256:string;formatter_revision:string;
 expected_demo_count:number;expected_demo_sha256:string;
};
type RecordRow=unknown[];
const integer=(n:unknown,min=0):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=min;
function header(row:RecordRow){
 assert.equal(row.length,13);assert.equal(row[0],'screenplay-v1');assert.equal(row[1],'header');
 for(const n of [2,4,5,6,10])assert.ok(typeof row[n]==='string'&&hex.test(row[n] as string));
 assert.ok(integer(row[3],1));assert.match(String(row[7]),/^[a-f0-9]{40}$/);
 assert.deepEqual(row[8],{kind:'snapshot'});
 for(const n of [9,11,12])assert.ok(integer(row[n]));
}
function rowShape(row:RecordRow){
 const kind=row[0];assert.ok(typeof kind==='string'&&Object.hasOwn(lengths,kind));
 assert.equal(row.length,lengths[kind as keyof typeof lengths]);assert.ok(row[1]===0||row[1]===1);
 // Numeric cells are canonical PostgreSQL JSON numbers. Refuse values JS cannot
 // round-trip; the raw PostgreSQL stream remains the hashing authority.
 const positive=kind==='entry'?[2,3]:kind==='member'?[3,7,9]:kind==='actor'?[4]:[];
 for(const n of positive)assert.ok(integer(row[n],1));
 if(kind==='entry'){
  assert.ok(typeof row[4]==='string'&&typeof row[5]==='string');
  assert.ok(integer(row[6])&&integer(row[7]));assert.ok(['voice','event','player_event','chat'].includes(String(row[8])));
  assert.ok(typeof row[9]==='string'&&row[9].length>0);
  assert.ok(row[10]===null||typeof row[10]==='string');assert.ok(row[11]&&typeof row[11]==='object'&&!Array.isArray(row[11]));
 }
 if(kind==='member'||kind==='actor'){
  assert.match(String(row[2]),/^[1-9][0-9]{16}$/);
  assert.ok(BigInt(String(row[2]))>=76561197960265729n&&BigInt(String(row[2]))<=76561202255233023n);
 }
 if(kind==='member'){
  assert.equal(typeof row[4],'string');assert.equal(typeof row[5],'boolean');assert.ok(Array.isArray(row[6]));
  for(const n of [8,10])assert.ok(row[n]===null||integer(row[n],1));
 }
 if(kind==='actor'){assert.equal(typeof row[3],'string');assert.ok(integer(row[5]));}
 if(kind==='demo'){
  assert.equal(typeof row[2],'string');assert.ok(integer(row[5]));assert.ok(integer(row[6],1));assert.match(String(row[7]),hex);
  assert.ok(row[8]==='complete'||row[8]==='truncated');
  assert.ok(row[8]==='complete'?row[9]===null:integer(row[9])&&(row[9] as number)<=4294967295);
  assert.ok(integer(row[14]));assert.ok(row[16]===null||integer(row[16])&&(row[16] as number)<=(row[14] as number),'Invalid average players');
 }
}
class Meter {
 private full=createHash('sha256');private body=createHash('sha256');
 private count=0;private size=0;private section=-1;private entryCount=0;private memberCount=0;
 first?:RecordRow;
 add(line:string){
  assert.ok(Buffer.byteLength(line,'utf8')<=2*1024*1024&&!line.includes('\n')&&!line.includes('\r'));
  const row:unknown=JSON.parse(line);assert.ok(Array.isArray(row));
  if(this.count===0){header(row);this.first=row;}else{
   rowShape(row);const section=kinds.indexOf(row[0] as typeof kinds[number]);assert.ok(section>=this.section,'Prepared sections out of order');this.section=section;
   if(row[0]==='entry')this.entryCount++;if(row[0]==='member')this.memberCount++;
   this.body.update(line+'\n','utf8');
  }
  this.full.update(line+'\n','utf8');this.size+=Buffer.byteLength(line,'utf8')+1;this.count++;
  return row;
 }
 finish():PreparedRows{
  assert.ok(this.first);assert.equal(this.entryCount,this.first[11]);assert.equal(this.memberCount,this.first[12]);
  return {sha256:this.full.digest('hex'),body_sha256:this.body.digest('hex'),bytes:this.size,rows:this.count,entries:this.entryCount,members:this.memberCount};
 }
}
/** Accept UTF-8 chunks with a final LF, with bounded memory even for bad input. */
export async function* preparedLines(chunks:AsyncIterable<Uint8Array>){
 // A single fixed buffer avoids quadratic rescans/concatenations when a bad
 // producer sends an oversized record one byte at a time.
 const pending=Buffer.allocUnsafe(2*1024*1024),decoder=new TextDecoder('utf-8',{fatal:true});let used=0;
 for await(const chunk of chunks){
  const bytes=Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength);let start=0;
  while(start<bytes.length){
   const newline=bytes.indexOf(10,start),end=newline<0?bytes.length:newline;
   assert.ok(used+end-start<=pending.length,'Oversized prepared record');
   bytes.copy(pending,used,start,end);used+=end-start;
   if(newline<0)break;
   yield decoder.decode(pending.subarray(0,used));used=0;start=newline+1;
  }
 }
 assert.equal(used,0,'Missing final prepared newline');
}
export async function inspectPreparedRows(lines:AsyncIterable<string>){const meter=new Meter();for await(const line of lines)meter.add(line);return {header:meter.first!,...meter.finish()};}
/** Caller must first validate its root-owned, current independent verifier receipt.
 * Output goes only to a private staging file renamed after this resolves. */
export async function exportPreparedRows(db:PoolClient,publication:string,expectedManifest:string,emit:(line:string)=>Promise<void>){
 assert.match(publication,hex);assert.match(expectedManifest,hex);const meter=new Meter();let open=false;
 try{
  await db.query('BEGIN');open=true;
  assert.equal((await db.query("SELECT state FROM catalog.screenplay_publications WHERE publication_id=$1 FOR UPDATE",[publication])).rows[0]?.state,'sealed');
  await scanProjectionRows(db,publication,async lines=>{
   for(const line of lines){meter.add(line);await emit(line+'\n')}
  });
  const result=meter.finish();assert.equal(result.sha256,expectedManifest);
  await db.query('COMMIT');open=false;return {header:meter.first!,...result};
 }catch(error){if(open)await db.query('ROLLBACK').catch(()=>{});throw error}
}
const arrayRows='jsonb_array_elements($2::jsonb) r(value)';
async function insertRows(db:PoolClient,publication:string,kind:string,rows:RecordRow[]){
 const args=[publication,JSON.stringify(rows)];
 if(kind==='entry'){
  await db.query(`INSERT INTO catalog.screenplay_demo_ids(publication_key,demo_id) SELECT DISTINCT p.publication_key,r.value->>5 FROM catalog.screenplay_publications p CROSS JOIN ${arrayRows} WHERE p.publication_id=$1 ON CONFLICT(demo_id) DO NOTHING`,args);
  await db.query(`INSERT INTO catalog.screenplay_entries_store(publication_key,variant,entry_no,source_event_order,session_order,demo_key,time_ms,ordinal,entry_type,entry_id,recorded_at,payload)
   SELECT p.publication_key,(r.value->>1)::smallint,(r.value->>2)::bigint,(r.value->>3)::bigint,r.value->>4,d.id,(r.value->>6)::bigint,(r.value->>7)::bigint,r.value->>8,r.value->>9,(r.value->>10)::timestamp AT TIME ZONE 'UTC',r.value->11 FROM catalog.screenplay_publications p CROSS JOIN ${arrayRows} JOIN catalog.screenplay_demo_ids d ON d.demo_id=r.value->>5 WHERE p.publication_id=$1`,args);
 }else if(kind==='member'){
  await db.query(`INSERT INTO catalog.screenplay_members_store(publication_key,variant,steam_id,entry_no,demo_key,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no)
   SELECT p.publication_key,(r.value->>1)::smallint,(r.value->>2)::bigint,(r.value->>3)::bigint,d.id,(r.value->>5)::boolean,ARRAY(SELECT jsonb_array_elements_text(r.value->6)),(r.value->>7)::bigint,(r.value->>8)::bigint,(r.value->>9)::bigint,(r.value->>10)::bigint FROM catalog.screenplay_publications p CROSS JOIN ${arrayRows} JOIN catalog.screenplay_demo_ids d ON d.demo_id=r.value->>4 WHERE p.publication_id=$1`,args);
 }else if(kind==='actor'){
  await db.query(`INSERT INTO catalog.screenplay_actors(publication_id,variant,steam_id,demo_id,sides_count,own_count) SELECT $1,(r.value->>1)::smallint,r.value->>2,r.value->>3,(r.value->>4)::bigint,(r.value->>5)::bigint FROM ${arrayRows}`,args);
 }else if(kind==='demo'){
  await db.query(`INSERT INTO catalog.screenplay_demo_ids(publication_key,demo_id) SELECT DISTINCT p.publication_key,r.value->>2 FROM catalog.screenplay_publications p CROSS JOIN ${arrayRows} WHERE p.publication_id=$1 ON CONFLICT(demo_id) DO NOTHING`,args);
  await db.query(`INSERT INTO catalog.screenplay_demos(publication_id,variant,demo_id,first_entry_no,last_entry_no,entry_count,order_revision_id,order_digest,source_completeness,last_certain_tick,credits,finality,recorded_at,map,active_players,family_counts,average_players)
   SELECT $1,(r.value->>1)::smallint,r.value->>2,(r.value->>3)::bigint,(r.value->>4)::bigint,(r.value->>5)::bigint,(r.value->>6)::bigint,r.value->>7,r.value->>8,(r.value->>9)::bigint,nullif(r.value->10,'null'::jsonb),r.value->11,(r.value->>12)::timestamp AT TIME ZONE 'UTC',r.value->>13,(r.value->>14)::integer,r.value->15,(r.value->>16)::integer FROM ${arrayRows}`,args);
 }else throw Error('Unknown prepared section');
}
/** Import only the compact CURRENT physical schema. No fallback layouts. The
 * expectation is supplied by the fixed trusted receiver, never an HTTP client.
 * source needs only fresh authority + snapshot access: hydration is impossible. */
export async function importPreparedRows(source:Pool,target:Pool,binding:ProjectionBinding,expected:PreparedExpectation,lines:AsyncIterable<string>){
 for(const k of ['sha256','body_sha256','dump_sha256','authority_sha256','source_content_authority_sha256','expected_demo_sha256'] as const)assert.match(expected[k],hex);
 assert.equal(binding.dump_sha256,expected.dump_sha256);assert.equal(binding.authority_sha256,expected.authority_sha256);assert.equal(binding.snapshot_id,expected.snapshot_id);
 assert.match(expected.formatter_revision,/^[a-f0-9]{40}$/);await assertProjectionBinding(source,binding);
 const publication=modelDigest({schema:1,snapshot:binding.snapshot_id,dump:binding.dump_sha256,authority:binding.authority_sha256,content:binding.content_authority_sha256,formatterRevision:expected.formatter_revision,scope:{kind:'snapshot'},expected_demo_sha256:expected.expected_demo_sha256});
 const db=await target.connect();let open=false;const meter=new Meter();let batch:RecordRow[]=[];let batchBytes=0;let kind='';
 const flush=async()=>{if(batch.length){await insertRows(db,publication,kind,batch);batch=[];batchBytes=0}};
 try{
  await db.query('BEGIN');open=true;
  assert.equal(Number((await db.query('SELECT count(*) AS n FROM catalog.screenplay_publications')).rows[0].n),0,'Prepared import requires empty current model');
  for await(const line of lines){
   const row=meter.add(line);
   if(!kind){
    assert.deepEqual(row.slice(3,11),[Number(expected.snapshot_id),expected.dump_sha256,expected.authority_sha256,expected.source_content_authority_sha256,expected.formatter_revision,{kind:'snapshot'},expected.expected_demo_count,expected.expected_demo_sha256]);
    assert.equal(row[11],expected.entries);assert.equal(row[12],expected.members);
    await db.query('INSERT INTO catalog.screenplay_publications(publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[publication,binding.snapshot_id,binding.dump_sha256,binding.authority_sha256,binding.content_authority_sha256,expected.formatter_revision,{kind:'snapshot'},expected.expected_demo_count,expected.expected_demo_sha256]);
    kind='header';continue;
   }
   if(kind!==row[0]){await flush();kind=String(row[0]);}
   const bytes=Buffer.byteLength(line,'utf8');
   if(batchBytes+bytes>4*1024*1024)await flush();
   batch.push(row);batchBytes+=bytes;if(batch.length===1000)await flush();
  }
  await flush();assert.deepEqual(meter.finish(),{sha256:expected.sha256,body_sha256:expected.body_sha256,bytes:expected.bytes,rows:expected.rows,entries:expected.entries,members:expected.members});
  await db.query('UPDATE catalog.screenplay_publications SET entry_count=$2,member_count=$3 WHERE publication_id=$1',[publication,expected.entries,expected.members]);
  // Re-encode every imported logical row through PostgreSQL. JSON round-trip,
  // join omissions or representation differences cannot pass an artifact hash.
  await assertProjectionBinding(source,binding);
  const manifest=await projectionManifest(db,publication,expected.body_sha256);await db.query('UPDATE catalog.screenplay_publications SET manifest_sha256=$2 WHERE publication_id=$1',[publication,manifest]);
  await assertProjectionBinding(source,binding);await db.query('COMMIT');open=false;
  return {publication_id:publication,manifest_sha256:manifest,entry_count:expected.entries,member_count:expected.members};
 }catch(error){if(open)await db.query('ROLLBACK').catch(()=>{});throw error}finally{db.release()}
}

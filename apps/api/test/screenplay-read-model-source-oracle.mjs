// Receiver-invoked private renderer. Source/order credentials only; no candidate
// connection, input records, remote URLs or caller-selected output destination.
// stdout is protected data, consumed as an unchanged byte stream by the receiver.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {assertNoModelAccess} from './screenplay-oracle-access.mjs';
const {Pool}=createRequire(new URL('../package.json',import.meta.url))('pg');
const {renderAuthorizedDemo,authorizedDemoSet,assertProjectionBinding}=await import('../dist/screenplay-read-model-build.js');
const {ActorRanker}=await import('../dist/screenplay-read-model-actors.js');
const {modelDigest}=await import('../dist/screenplay-read-model.js');
const {unsignedEntry}=await import('../dist/screenplay-read-model-payload.js');
const {assertOracleDatabaseBinding}=await import('../dist/oracle-database-binding.js');
const source=new Pool({max:1,connectionString:fs.readFileSync(process.env.SERVING_DATABASE_URL_FILE,'utf8').trim(),options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c jit=off'});
const order=new Pool({max:1,connectionString:fs.readFileSync(process.env.ORDER_DATABASE_URL_FILE,'utf8').trim(),options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c jit=off'});
const byteOrder=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
async function emit(records){
 // PostgreSQL owns canonical JSON number/string/null encoding on both sides.
 const result=await source.query('SELECT value::text AS line FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY items(value,n) ORDER BY n',[JSON.stringify(records)]);
 for(const row of result.rows)if(!process.stdout.write(row.line+'\n','utf8'))await once(process.stdout,'drain');
}
try{
 await assertOracleDatabaseBinding(source,order,process.env.EXPECTED_DATABASE);
 assert.ok(!process.env.PROJECTION_DATABASE_URL_FILE&&!process.env.PROJECTION_BINDING_FILE&&!process.env.FIXTURE_ORIGIN,'Source oracle accepts no candidate connection or records');
 const pin=process.env.FORMATTER_REVISION;assert.match(pin??'',/^[a-f0-9]{40}$/);
 const who=(await source.query("SELECT current_user,session_user,current_setting('transaction_read_only') AS ro")).rows[0];
 assert.equal(who.current_user,process.env.EXPECTED_SOURCE_ROLE);assert.equal(who.session_user,who.current_user);assert.equal(who.ro,'on');
 for(const connection of [source,order])await assertNoModelAccess(connection);
 const observation=(await source.query('SELECT * FROM serve.screenplay_current_authority WHERE fresh_until>observed_at')).rows;assert.equal(observation.length,1);
 const binding={...observation[0],snapshot_id:process.env.EXPECTED_SNAPSHOT};assert.match(binding.snapshot_id??'',/^[1-9][0-9]*$/);
 await assertProjectionBinding(source,binding);
 const demos=await authorizedDemoSet(source,binding.snapshot_id,order);
 await emit([['tf2-screenplay-source-oracle-v1',pin,binding.snapshot_id,binding.dump_sha256,binding.authority_sha256,binding.content_authority_sha256,demos.length,modelDigest([...demos].sort(byteOrder))]]);
 const offsets=[0,0],rankers=[new ActorRanker(),new ActorRanker()];
 for(const demo of demos){
  await assertProjectionBinding(source,binding);
  const rendered=await renderAuthorizedDemo(source,binding,demo,order);
  await emit([['receipt',demo,rendered.receipt]]);
  for(const variant of rendered.variants){
   const ranker=rankers[variant.variant],offset=offsets[variant.variant];
   await emit([['mode',variant.variant,demo,variant.keys.length,variant.keys.length?String(offset+1):null,variant.keys.length?String(offset+variant.keys.length):null,rendered.metadata,rendered.cast??null,rendered.finality]]);
   for(let n=0;n<variant.keys.length;n+=100){
    const records=variant.keys.slice(n,n+100).map((row,i)=>['entry',variant.variant,demo,String(offset+n+i+1),row.key.type,row.key.id,String(row.source_event_order),row.key,rendered.metadata.recorded_at,unsignedEntry(variant.entries[n+i]),row.members.map(member=>{const rank=ranker.add(member,demo);return [member.steam_id,member.requires_sides,[...member.roles].sort(byteOrder),String(rank.actor_no),rank.own_no===null?null:String(rank.own_no),String(rank.demo_actor_no),rank.demo_own_no===null?null:String(rank.demo_own_no)]}).sort((a,b)=>byteOrder(a[0],b[0]))]);
    await emit(records);
   }
   await emit(ranker.takeDemo(demo).filter(r=>r.demo_id!=='').sort((a,b)=>byteOrder(a.steam_id,b.steam_id)).map(r=>['actor',variant.variant,r.steam_id,r.demo_id,String(r.sides_count),String(r.own_count)]));
   offsets[variant.variant]+=variant.keys.length;
  }
  await assertProjectionBinding(source,binding);
 }
 assert.deepEqual(await authorizedDemoSet(source,binding.snapshot_id,order),demos,'Authorized coverage changed');await assertProjectionBinding(source,binding);
 for(const variant of [0,1])await emit(rankers[variant].scopes().sort((a,b)=>byteOrder(a.steam_id,b.steam_id)).map(r=>['actor',variant,r.steam_id,r.demo_id,String(r.sides_count),String(r.own_count)]));
 await emit([['complete',demos.length,offsets.map(String)]]);
}catch(error){
 // Assertion details/SQL errors can contain protected identities or values. The
 // receiver discards the partial stdout stream and records only this safe code.
 const code=typeof error?.code==='string'&&/^[0-9A-Z]{5}$/.test(error.code)?error.code:'REFUSED';
 process.stderr.write(JSON.stringify({name:'SourceOracleRefusal',code})+'\n');process.exitCode=1;
}finally{await Promise.all([source.end(),order.end()])}

import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {renderAuthorizedDemo,sourceHydrationBatches} from '../src/screenplay-read-model-build.js';

// A legitimately empty admitted demo still traverses the source/receipt gates.
// Timing output must remain separate from canonical metadata and row content.
test('empty admitted demo reports bounded phases without identities or content',async()=>{
 const demo='private-fixture-identity';let released=false;
 const query=async(sql:string)=>{
  if(sql.includes('current_setting'))return {rows:[{enabled:'off'}]};
  if(sql.includes('FROM serve.policy'))return {rows:[{epoch:'7'}]};
  if(sql.includes('FROM serve.snapshots'))return {rows:[{snapshot_id:'1'}]};
  return {rows:[]};
 };
 const source={connect:async()=>({query,release:()=>{released=true}})} as unknown as Pool;
 const receipt={order_revision_id:'1',order_digest:'a'.repeat(64),manifest_sha256:'b'.repeat(64),completeness:'complete',last_certain_tick:null,speech_revision_id:'1'};
 const order={query:async(sql:string)=>({rows:sql.includes('source_order_receipts')?[receipt]:sql.includes('metadata_builder')?[{map:null,session_at:null}]:[]})} as unknown as Pool;
 const result=await renderAuthorizedDemo(source,{snapshot_id:'1',dump_sha256:'a'.repeat(64),authority_sha256:'b'.repeat(64),content_authority_sha256:'c'.repeat(64),policy_epoch:'7'},demo,order);
 assert.equal(released,true);
 assert.deepEqual(result.variants.map(v=>v.keys.length),[0,0]);
 const t=result.timings;
 assert.equal(t.hydration_batches,0);
 for(const [name,value] of Object.entries(t)){assert.equal(typeof value,'number',name);assert.ok(Number.isFinite(value)&&value>=0,name)}
 const parts=t.source_collection_ms+t.order_metadata_ms+t.roster_cast_finality_ms+t.hydration_ms+t.projection_and_guard_ms;
 assert.ok(Math.abs(parts-t.total_ms)<0.01);
 assert.ok(!JSON.stringify(t).includes(demo));
 assert.ok(!('timings' in result.metadata));
});


test('ten thousand demos retain totals and bounded samples within native aggregate limit',async()=>{
 const {ProjectionTimings}=await import('../src/screenplay-build-timings.js');
 const t=new ProjectionTimings();
 for(let i=0;i<10000;i++)t.record({source:{source_collection_ms:1,order_metadata_ms:2,roster_cast_finality_ms:3,hydration_ms:4,projection_and_guard_ms:5,total_ms:15,hydration_batches:1},writes:[0,1].map(variant=>({variant,entries_members_ms:i,actor_summaries_ms:1,marker_ms:1})),target_commit_ms:1});
 const result=t.summary();
 assert.equal(result.built_demo_count,10000);
 assert.equal(result.source_totals.hydration_batches,10000);
 assert.equal(result.source_totals.total_ms,150000);
 assert.equal(result.slowest_demos.length,6);
 assert.deepEqual(result.slowest_demos.map(s=>s.demo_index),[10000,9999,9998,9997,9996,9995]);
 assert.ok(Buffer.byteLength(JSON.stringify(result))<7000,'leave room for fixed normal build aggregate');
});

// Mixed event-heavy demos must preserve every key and its exact order while
// reducing round trips; dense voice keeps the transcript word safety bound.
test('offline hydration batches preserve mixed keys and voice resource bounds',()=>{
 const keys=Array.from({length:3501},(_,i)=>({key:{type:i%7===0?'voice':i%3===0?'chat':'player_event',id:String(i)}}));
 const batches=[...sourceHydrationBatches(keys)];
 assert.deepEqual(batches.flat(),keys);
 assert.ok(batches.length<Math.ceil(keys.length/100));
 assert.ok(batches.every(b=>b.length<=1000&&b.filter(r=>r.key.type==='voice').length<=100));
 const voice=Array.from({length:201},(_,i)=>({key:{type:'voice',id:String(i)}}));
 assert.deepEqual([...sourceHydrationBatches(voice)].map(b=>b.length),[100,100,1]);
 const events=Array.from({length:2001},(_,i)=>({key:{type:'event',id:String(i)}}));
 assert.deepEqual([...sourceHydrationBatches(events)].map(b=>b.length),[1000,1000,1]);
 assert.deepEqual([...sourceHydrationBatches([])],[]);
});

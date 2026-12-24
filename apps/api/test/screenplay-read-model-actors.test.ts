import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ActorRanker} from '../src/screenplay-read-model-actors.js';
test('busy cross-demo actor ranks/counts are dense independently with and without cues',()=>{
 const ranker=new ActorRanker(),own={steam_id:'76561198000000000',requires_sides:false,roles:['own']};
 for(let i=0;i<300;i++){
  const cue=i%7===0,demo=i<120?'first':'second';
  const row=ranker.add({...own,requires_sides:cue},demo);
  assert.equal(row.actor_no,i+1);assert.equal(row.demo_actor_no,i<120?i+1:i-119);
  assert.equal(row.own_no,cue?null:i+1-(Math.floor(i/7)+1));
  if(!cue)assert.ok(row.demo_own_no!>0);
 }
 const counts=ranker.scopes();assert.equal(counts.length,3);
 assert.equal(counts.find(x=>x.demo_id==='')!.sides_count,300);
 assert.equal(counts.find(x=>x.demo_id==='')!.own_count,257);
 assert.equal(counts.find(x=>x.demo_id==='first')!.sides_count,120);
 assert.equal(counts.find(x=>x.demo_id==='second')!.sides_count,180);
});
test('completed demos flush only touched actors without rewriting unrelated global counts',()=>{
 const seed=Array.from({length:1000},(_,i)=>({steam_id:String(76561197960265729n+BigInt(i)),sides_count:10,own_count:8}));
 const ranker=new ActorRanker(seed),member={steam_id:seed[0].steam_id,requires_sides:false,roles:['own']};
 for(let d=0;d<100;d++){
  const rank=ranker.add(member,'demo-'+d);assert.equal(rank.actor_no,11+d);assert.equal(rank.demo_actor_no,1);
  const rows=ranker.takeDemo('demo-'+d);assert.equal(rows.length,2);assert.ok(rows.every(r=>r.steam_id===member.steam_id));
  assert.equal(rows.find(r=>r.demo_id==='')!.sides_count,11+d);
  assert.equal(ranker.takeDemo('demo-'+d).length,0);
 }
 assert.equal(ranker.scopes().length,1000,'completed demo maps are discarded');
});

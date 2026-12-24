import {test} from 'node:test';
import assert from 'node:assert/strict';
import {modelKeys,requireSteamId,type ModelInput} from '../src/screenplay-read-model.js';
const a='76561198000000000',b='76561198000000001';
test('numeric database keys preserve canonical Steam IDs as exact strings',()=>{
 assert.equal(requireSteamId(a),a);assert.equal(requireSteamId(b),b);
 for(const invalid of ['','99999999999999999','00000000000000000','7656119800000000','76561198000000000x'])assert.throws(()=>requireSteamId(invalid),/Invalid Steam ID/);
});
const fixture=():ModelInput=>({demo:'synthetic',voice:[
 {id:'before',demo_time_ms:10,source_ordinal:99,steam_id:b,round_number:1,stamp:'2026-01-01'},
 {id:'own',demo_time_ms:10,source_ordinal:1,steam_id:a,round_number:1,stamp:'2026-01-02'},
 {id:'clockless',demo_time_ms:null,source_ordinal:2,steam_id:b,round_number:1,stamp:null},
 {id:'same',demo_time_ms:11,source_ordinal:3,steam_id:a,round_number:1,stamp:null}],chat:[],
 event:[{id:'overlap',demo_time_ms:999999,source_ordinal:400,actor_steam_id:a,target_steam_id:a,participants:[{steam_id:a,role:'assist'}],stamp:'2025-12-31'}],
 player_event:[{id:'native',demo_time_ms:0,source_ordinal:1,native_name:'player_healed',participants:[{steam_id:a,role:'patient'},{steam_id:b,role:'healer'}],stamp:null}],
 source_order:[{family:'voice',persisted_id:'before',source_event_order:1},{family:'gameplay',persisted_id:'overlap',source_event_order:3},{family:'voice',persisted_id:'own',source_event_order:4},{family:'native',persisted_id:'native',source_event_order:5},{family:'voice',persisted_id:'clockless',source_event_order:8},{family:'voice',persisted_id:'same',source_event_order:9}]});
test('authoritative source order controls interleaving, preserving nullable acoustic time and role overlap',()=>{
 const input=fixture(),keys=modelKeys(input,true);assert.deepEqual(keys.map(r=>r.key.id),['before','overlap','own','native','clockless','same']);
 assert.deepEqual(keys.map(r=>r.key.time),[1,2,3,4,5,6]);assert.ok(keys.every(k=>k.key.session==='2025-12-31'));
 assert.equal(input.voice[2].demo_time_ms,null);
 assert.deepEqual(keys[1].members,[{steam_id:a,requires_sides:false,roles:['actor','assist','target']}]);
 assert.deepEqual(keys[0].members,[{steam_id:a,requires_sides:true,roles:['cue']},{steam_id:b,requires_sides:false,roles:['own']}]);
 assert.equal(keys[4].members.length,1,'clockless predecessor must not establish cue');
 assert.equal(keys[0].source_event_order,1);assert.equal(keys[1].source_event_order,3);
});
test('event toggles preserve supplied relative order and assign only dense eligible display ranks',()=>{
 const on=modelKeys(fixture(),true),off=modelKeys(fixture(),false);
 assert.deepEqual(off.map(k=>k.key.id),['before','own','clockless','same']);assert.deepEqual(off.map(k=>k.key.time),[1,2,3,4]);
 for(const row of off)assert.equal(row.source_event_order,on.find(x=>x.key.id===row.key.id)!.source_event_order);
 assert.ok(off.every(k=>k.key.session===on[0].key.session));
});
test('missing/duplicate unsafe order refuses; filtered private source positions can have gaps',()=>{
 const missing=fixture();missing.source_order.pop();assert.throws(()=>modelKeys(missing,true),/lacks authoritative/);
 const duplicate=fixture();duplicate.source_order[1].source_event_order=1;assert.throws(()=>modelKeys(duplicate,true),/duplicate authoritative/);
 const unsafe=fixture();unsafe.source_order[0].source_event_order='9007199254740992';assert.throws(()=>modelKeys(unsafe,true),/authoritative/);
 const hidden=fixture();hidden.source_order.push({family:'native',persisted_id:'excluded',source_event_order:2});assert.equal(modelKeys(hidden,true).length,6);
});
test('cue uses immediate source predecessor and requires comparable nonnegative thirty-second same-round interval',()=>{
 const input=fixture();input.voice=input.voice.slice(0,2);input.voice[0].demo_time_ms=0;input.voice[1].demo_time_ms=30000;
 assert.ok(modelKeys(input,false)[0].members.some(m=>m.requires_sides));input.voice[1].demo_time_ms=30001;
 assert.ok(!modelKeys(input,false)[0].members.some(m=>m.requires_sides));input.voice[1].demo_time_ms=-1;
 assert.ok(!modelKeys(input,false)[0].members.some(m=>m.requires_sides));input.voice[1].round_number=null;
 assert.ok(!modelKeys(input,false)[0].members.some(m=>m.requires_sides));
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {prepareGameplay} from './gameplay.mjs';
import {conditionPolicySha256,conditionKinds,approveConditionPublisher,finalizeConditionRevision} from './gameplay-conditions.mjs';
const revision='a'.repeat(64),demo='b'.repeat(64),digest='c'.repeat(64);
const manifest={source:{sha256:demo,incomplete:false,map:'cp_synthetic',interval_per_tick:0.015}};
function fixture(kind='condition_blast_jump'){
 const evidence={policy_sha256:conditionPolicySha256,native_message_ordinal:30,entity_index:1,serial_number:7,identity_epoch:2,previous_tick:99,interval_per_tick:0.015};
 const event_id=createHash('sha256').update(`${demo}:30:1:7:${kind}:condition_rise_v1`).digest('hex');
 const event={event_id,source_ordinal:1,ordinal:1,kind,demo_tick:100,demo_time_ms:1500,time_basis:'server_info_interval_per_tick',actor:{steam_id:'76561197960265729',identity_status:'corroborated',handle:null},target:null,actor_is_world:false,participants:[],evidence};
 return {schema_version:2,source:{sha256:demo,parser_revision:revision,generation:1,condition_policy_sha256:conditionPolicySha256,ordering:'native-game-event-gap-1048576-v1',completeness:'complete',last_certain_tick:null},map:'cp_synthetic',condition_summary:{native_messages:30,native_game_events:0,native_jump_family_present:false,counts:{emitted_rises:1}},events:[event],event_order:[{event_id,order_numerator:1}]};
}
const prepare=data=>prepareGameplay(data,digest,manifest,{conditionParserRevision:revision});
test('prefix finality preserves observed rises, terminal clock regressions and unknown ordinary clocks',()=>{
 const s=fixture();Object.assign(s.source,{completeness:'truncated',last_certain_tick:42});
 const partialManifest={source:{...manifest.source,incomplete:true}};
 const result=prepareGameplay(s,digest,partialManifest,{conditionParserRevision:revision});
 assert.deepEqual(result.finality,{completeness:'truncated',last_certain_tick:42});
 assert.equal(result.events[0].demo_tick,100,'terminal command tick is not the maximum tick');
 assert.throws(()=>prepare(s),/speech source/);
 delete s.source.last_certain_tick;assert.throws(()=>prepareGameplay(s,digest,partialManifest,{conditionParserRevision:revision}));
 s.source.last_certain_tick=42;s.condition_summary.native_game_events=1;s.condition_summary.counts.emitted_rises=0;
 s.events=[{event_id:'d'.repeat(64),ordinal:1,source_ordinal:1,kind:'teamplay_round_start',demo_tick:null,demo_time_ms:null,time_basis:null,actor:null,target:null,evidence:{native_message_ordinal:30}}];
 s.event_order=[{event_id:s.events[0].event_id,order_numerator:1048576}];
 const ordinary=prepareGameplay(s,digest,partialManifest,{conditionParserRevision:revision}).events[0];
 assert.equal(ordinary.demo_tick,null);assert.equal(ordinary.demo_time_ms,null);assert.equal(ordinary.time_basis,null);
});
test('all closed condition rows use separate source proofs and ordinary actor privacy fields',()=>{
 assert.equal(createHash('sha256').update(readFileSync(new URL('../../extractor/condition-policy.json',import.meta.url))).digest('hex'),conditionPolicySha256);
 for(const kind of conditionKinds){const result=prepare(fixture(kind));assert.equal(result.events[0].kind,kind);assert.equal(result.events[0].actor_steam_id,'76561197960265729');assert.equal(result.conditionSources[0].kind,kind);assert.ok(!('evidence'in result.events[0]));assert.equal(result.events[0].player_class,null);}
});
test('schema/binary/policy/order gates reject accidental old runtime and injected assertions',()=>{
 for(const mutate of [s=>s.schema_version=1,s=>s.source.parser_revision='d'.repeat(64),s=>s.source.condition_policy_sha256='d'.repeat(64),s=>s.source.ordering='native_guess',s=>s.events[0].source_ordinal=2,s=>s.events[0].ordinal=2,s=>s.condition_summary.counts.emitted_rises=0,s=>s.events[0].evidence.native_message_ordinal=31,s=>s.source.provider='invented',s=>s.event_order[0].order_numerator=1048576,s=>s.event_order[0].event_id='d'.repeat(64),s=>s.event_order=[]]){const s=fixture();mutate(s);assert.throws(()=>prepare(s));}
 assert.throws(()=>prepareGameplay(fixture(),digest,manifest),/revision not approved/);
});
test('enter, invalid identity, weapon/provider, unbounded clocks and malformed proofs are rejected',()=>{
 for(const mutate of [e=>e.evidence.previous_tick=100,e=>e.evidence.previous_tick=0,e=>e.evidence.interval_per_tick=NaN,e=>e.evidence.interval_per_tick=Infinity,e=>e.evidence.entity_index=0,e=>e.evidence.serial_number=1024,e=>e.evidence.identity_epoch=0,e=>e.evidence.identity_epoch=Number.MAX_SAFE_INTEGER+1,e=>e.event_id='e'.repeat(64),e=>e.demo_time_ms++,e=>e.time_basis='header_duration_over_ticks_estimate',e=>e.actor.identity_status='userinfo_only',e=>e.actor.steam_id='76561197960265728',e=>e.actor.handle='injected',e=>e.target={steam_id:null,identity_status:'unresolved'},e=>e.participants=[{role:'healer'}],e=>e.actor_is_world=true,e=>e.player_class='soldier',e=>e.evidence.weapon='rocketlauncher',e=>e.environment={value:'EXT',basis:'actor_bsp_geometry',confidence:1},e=>e.headshot=true]){const s=fixture();mutate(s.events[0]);assert.throws(()=>prepare(s));}
});
test('same-message duplicate or duplicate native jump family is rejected',()=>{
 const repeated=fixture();repeated.events.push({...structuredClone(repeated.events[0]),source_ordinal:2,ordinal:2});repeated.condition_summary.counts.emitted_rises=2;repeated.event_order.push({event_id:repeated.events[1].event_id,order_numerator:2});assert.throws(()=>prepare(repeated),/ordering collision/);
 const native=fixture();native.condition_summary.native_jump_family_present=true;native.condition_summary.native_game_events=1;native.events.push({kind:'rocket_jump',source_ordinal:2,ordinal:2,evidence:{native_message_ordinal:31}});native.condition_summary.native_messages=31;native.event_order.push({event_id:undefined,order_numerator:1048576});native.events[1].event_id="d".repeat(64);native.event_order[1].event_id=native.events[1].event_id;assert.throws(()=>prepare(native),/jump family/);
});
test('new schema requires actual database migration and enabled immutable producer pin',async()=>{
 await assert.rejects(approveConditionPublisher({query:async()=>({rows:[{ready:false}]})},revision),/migration required/);
 let calls=0;await assert.rejects(approveConditionPublisher({query:async()=>++calls===1?{rows:[{ready:true}]}:{rowCount:0}},revision),/pin not approved/);
 calls=0;await approveConditionPublisher({query:async()=>++calls===1?{rows:[{ready:true}]}:{rowCount:1}},revision);
});

test('finalizer requires the current seal migration and never hides seal errors',async()=>{
 await assert.rejects(finalizeConditionRevision({query:async()=>({rows:[{installed:false,callable:false}]})},123),/incomplete condition seal migration/);
 for(const installed of [true,false]){
  await assert.rejects(finalizeConditionRevision({query:async()=>({rows:[{installed,callable:!installed}]})},123),/incomplete condition seal migration/);
 }
 const installed=[];
 await finalizeConditionRevision({query:async(sql,args)=>{installed.push([sql,args]);return {rows:[{installed:true,callable:true}]};}},123);
 assert.equal(installed.length,2);assert.deepEqual(installed[1][1],[123]);
 let n=0;await assert.rejects(finalizeConditionRevision({query:async()=>{if(++n===1)return {rows:[{installed:true,callable:true}]};throw Error('invalidated revision');}},123),/invalidated revision/);
});

test('checkpoint objective uses descriptor evidence from its approved native event', () => {
 const s=fixture();
 s.condition_summary.native_game_events=1;
 s.condition_summary.counts.emitted_rises=0;
 s.event_order[0].order_numerator=1048576;
 const event=s.events[0];
 event.kind='teamplay_capture_blocked';
 event.target_status='none';
 event.evidence={native_message_ordinal:30,event:event.kind,point_index:0,point_name:'Quarry Gate'};
 assert.equal(prepare(s).events[0].objective_name,null, 'a supplied name and number alone do not attest descriptor types');
 event.evidence.point_name_basis='game_event_descriptor';
 assert.equal(prepare(s).events[0].objective_name,'Quarry Gate');
 for(const name of ['#LOC','point','A','A  B','A\nB','A<script>',7]) {
   event.evidence.point_name=name;
   assert.equal(prepare(s).events[0].objective_name,null);
 }
 event.evidence.point_name='Quarry Gate';
 event.evidence.point_index='0';
 assert.equal(prepare(s).events[0].objective_name,null);
 event.evidence.point_index=0;
 event.evidence.event='different';
 assert.equal(prepare(s).events[0].objective_name,null);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {unsignedEntry} from '../src/screenplay-read-model-payload.js';
import {publicVoice,compactVoice,publicEvent,publicChat} from '../src/screenplay.js';
import type {Entry} from '../src/screenplay-catalog.js';
const key={session:'2026-01-01',demo:'synthetic',time:1,ordinal:1,type:'voice',id:'synthetic'};
test('unsigned voice preserves current public rendering without media/session or arbitrary extras',()=>{
 const entry={key,type:'voice',role:'own',line:{clip_id:'synthetic',demo_id:'synthetic',steam_id:null,transcript:'synthetic',recorded_at:null,audio_path:'/private/blob',session_order:'private',audio_url:'signed-secret',private_payload:'secret',words:[{clip_id:'synthetic',word_index:0,text:'synthetic',start_sample:0,end_sample:10,sample_rate:100,frame_count:10,alignment_status:'aligned',demo_time_ms:null,recorded_at:null,round_time_ms:null,private_payload:'secret'}]}} as unknown as Entry;
 const safe=unsignedEntry(entry);assert.equal(safe.type,'voice');if(safe.type!=='voice')return;
 assert.ok(!JSON.stringify(safe).includes('private'));assert.ok(!JSON.stringify(safe).includes('signed-secret'));
 const clean=structuredClone(entry);if(clean.type!=='voice')return;delete (clean.line as any).audio_url;delete (clean.line as any).private_payload;delete (clean.line.words[0] as any).private_payload;
 assert.deepEqual(publicVoice(safe.line as any,'fresh'),publicVoice(clean.line,'fresh'));
 assert.match(publicVoice(safe.line as any,'fresh').audio_url,/token=fresh$/);
});
test('events and chat use bounded nested DTOs without arbitrary extras',()=>{
 const event={key,type:'event',event:{event_id:'synthetic',demo_id:'synthetic',kind:'death',participants:[{role:'assist',steam_id:null,identity_status:'unknown',handle:null,private_payload:'secret'}],map_context:null,private_payload:'secret'}} as unknown as Entry;
 const safe=unsignedEntry(event);assert.equal(safe.type,'event');assert.ok(!JSON.stringify(safe).includes('secret'));
 if(safe.type==='event')assert.deepEqual(publicEvent(safe.event,true),safe.event);
 const chat={key,type:'chat',chat:{chat_id:'synthetic',demo_id:'synthetic',text:'synthetic',private_payload:'secret'}} as unknown as Entry;
 const c=unsignedEntry(chat);assert.ok(!JSON.stringify(c).includes('secret'));if(c.type==='chat')assert.deepEqual(publicChat(c.chat),c.chat);
});
test('unsigned native DTO preserves role order and round provenance through the ordinary renderer',()=>{
 const action={event_id:'a'.repeat(64),demo_id:'synthetic',source_ordinal:1,kind:'player_hurt',demo_tick:10,demo_time_ms:150,time_basis:'server_info_interval_per_tick',recorded_at:null,recorded_at_basis:null,round_number:2,round_time_ms:40,round_time_basis:'round_intervals.round_start',participants:[{role:'attacker',steam_id:'76561197960265729',handle:'synthetic'},{role:'victim',steam_id:'76561197960265729',handle:'synthetic'}]};
 const original={key:{...key,type:'player_event',id:action.event_id},type:'event',event:{...action,private_payload:'secret'}} as unknown as Entry;
 const safe=unsignedEntry(original);assert.equal(safe.type,'event');if(safe.type!=='event')return;
 assert.deepEqual(safe.event,publicEvent(action as any,true));assert.ok(!JSON.stringify(safe).includes('secret'));
 assert.equal(safe.event.participants.length,2);assert.equal(safe.event.round_time_basis,'round_intervals.round_start');
});
test('voice keeps the arrival-anchored start for full lines and drops it from the compact projection',()=>{
 const line={clip_id:'synthetic',demo_id:'synthetic',steam_id:null,transcript:'synthetic',recorded_at:null,quality:'timing_uncertain_missing_sequence',demo_time_ms:null,demo_start_sample:null,pcm_sample_rate:24000,arrival_start_sample:1500120,arrival_start_basis:'first_packet_arrival_tick',words:[]};
 const safe=unsignedEntry({key,type:'voice',role:'own',line} as unknown as Entry);if(safe.type!=='voice')return assert.fail('voice');
 assert.equal((safe.line as any).arrival_start_sample,1500120);
 assert.equal((safe.line as any).arrival_start_basis,'first_packet_arrival_tick');
 const full=publicVoice(safe.line as any,'fresh') as any;
 assert.equal(full.arrival_start_sample,1500120);assert.equal(full.arrival_start_basis,'first_packet_arrival_tick');assert.equal(full.demo_start_sample,null);
 const compact=compactVoice(safe.line as any,'fresh') as any;
 assert.ok(!('arrival_start_sample' in compact)&&!('demo_start_sample' in compact));
});

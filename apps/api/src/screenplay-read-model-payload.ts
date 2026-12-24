import type {Entry, GameplayEvent} from './screenplay-catalog.js';
import type {TranscriptLine} from './transcript-catalog.js';
import {publicChat,publicEvent} from './screenplay.js';
import {mapContext} from './screenplay-map-context.js';

/** Unsigned rendering input. Media paths and request/session credentials never
 * belong in the public chronology; current responses mint their own tickets. */
export type UnsignedEntry = Exclude<Entry,{type:'voice'}> | {
 key:Entry['key'];type:'voice';role:'own'|'cue';line:Omit<TranscriptLine,'audio_path'|'session_order'>;
};
const pick=(value:object,keys:readonly string[])=>Object.fromEntries(keys.filter(k=>Object.hasOwn(value,k)).map(k=>[k,(value as Record<string,unknown>)[k]]));
const voiceFields=['snapshot_id','clip_id','speaker_name','steam_id','recorded_at','round_time_ms','transcript','duration_ms','audio_bytes','audio_sha256','demo_id','map','round_number','demo_time_ms','identity_state','quality','source_ordinal','recorded_at_basis','round_time_basis','speaker_first_seen_handle','speaker_first_seen_steam_id','demo_start_sample','pcm_sample_rate','pcm_frame_count','arrival_start_sample','arrival_start_basis'] as const;
const wordFields=['clip_id','word_index','text','start_ms','end_ms','start_sample','end_sample','sample_rate','frame_count','alignment_status','demo_time_ms','recorded_at','round_time_ms'] as const;
const eventFields=['event_id','demo_id','source_ordinal','kind','demo_time_ms','demo_tick','time_basis','round_number','round_time_ms','round_time_basis','recorded_at','recorded_at_basis','map','actor_steam_id','actor_handle','actor_identity_status','target_steam_id','target_handle','target_identity_status','team','player_class','actor_context_basis','x','y','z','callout','callout_basis','objective_name','actor_is_world','environment_value','environment_basis','environment_confidence','headshot','death_flags_known','kill_detail','weapon_log_classname','weapon_icon','weapon_def_index','target_status','object_type','location_basis','location_xy_tick','location_z_tick'] as const;
export function unsignedEntry(entry:Entry):UnsignedEntry {
 const key={session:entry.key.session,demo:entry.key.demo,time:entry.key.time,ordinal:entry.key.ordinal,type:entry.key.type,id:entry.key.id};
 if(entry.type==='voice')return {key,type:'voice',role:entry.role,line:{...pick(entry.line,voiceFields),words:entry.line.words.map(w=>pick(w,wordFields))} as Omit<TranscriptLine,'audio_path'|'session_order'>};
 if(entry.type==='chat')return {key,type:'chat',chat:publicChat(entry.chat)};
 const event={...pick(entry.event,eventFields),participants:entry.event.participants.map(p=>pick(p,['role','steam_id','identity_status','handle'])),map_context:'map_context' in entry.event&&entry.event.map_context?mapContext(entry.event.map_context):null} as GameplayEvent;
 return {key,type:'event',event:publicEvent(event,true)};
}

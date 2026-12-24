import type {GameplayEvent} from './screenplay-catalog.js';
const names = new Set(['condition_blast_jump','condition_invulnerable','condition_critical_boost']);
export const isConditionGameplayKind = (kind: string): boolean => names.has(kind);
const safeInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
/** Reconstruct only the public actor assertion; private proofs or cause metadata never cross the API. */
export function publicConditionEvent(row: GameplayEvent): GameplayEvent {
  const steam = row.actor_steam_id;
  if (!isConditionGameplayKind(row.kind) || !safeInteger(row.source_ordinal,1,100000) ||
      !safeInteger(row.demo_tick,1,4294967295) || !safeInteger(row.demo_time_ms,0,Number.MAX_SAFE_INTEGER) ||
      row.time_basis !== 'server_info_interval_per_tick' || row.actor_identity_status !== 'corroborated' ||
      typeof steam !== 'string' || !/^[1-9][0-9]{16}$/.test(steam) || BigInt(steam)<76561197960265729n || BigInt(steam)>76561202255233023n ||
      (row.actor_handle != null && (typeof row.actor_handle !== 'string' || !row.actor_handle.trim())) || row.target_steam_id != null || row.target_handle != null || row.target_identity_status != null ||
      row.actor_is_world !== false || !Array.isArray(row.participants) || row.participants.length !== 0) throw Error('invalid condition serving row');
  for (const key of ['team','player_class','actor_context_basis','x','y','z','location_basis','location_xy_tick','location_z_tick','callout','callout_basis','objective_name','environment_value','environment_basis','environment_confidence','headshot','target_status','object_type'] as const)
    if (row[key] != null) throw Error('condition serving row contains unsupported cause/context');
  const date = row.recorded_at == null ? null : new Date(row.recorded_at);
  const recorded = date && Number.isFinite(date.valueOf()) ? date.toISOString() : null;
  return { event_id:row.event_id,demo_id:row.demo_id,source_ordinal:row.source_ordinal,kind:row.kind,
    demo_tick:row.demo_tick,demo_time_ms:row.demo_time_ms,time_basis:row.time_basis,
    recorded_at:recorded,recorded_at_basis:recorded?'source.session_at_listing':null,
    round_number:row.round_number,round_time_ms:row.round_time_ms,round_time_basis:row.round_time_basis,
    map:row.map,actor_steam_id:steam,actor_identity_status:'corroborated',actor_handle:row.actor_handle,
    target_steam_id:null,target_handle:null,target_identity_status:null,actor_is_world:false,participants:[],
    team:null,player_class:null,actor_context_basis:null,x:null,y:null,z:null,callout:null,callout_basis:null,
    location_basis:null,location_xy_tick:null,location_z_tick:null,environment_value:null,environment_basis:null,
    environment_confidence:null,headshot:null,target_status:null,object_type:null,map_context:null };
}

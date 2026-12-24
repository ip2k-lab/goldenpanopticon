/** Migrations 012–013's reviewed native meanings. Schema 1 gameplay stays in its rich lane. */
export const playerActionRoles = {
  player_healed: ['patient', 'healer'],
  player_hurt: ['attacker', 'victim'],
  player_builtobject: ['subject'],
  player_carryobject: ['subject'],
  player_dropobject: ['subject'],
  player_teleported: ['traveller', 'builder'],
  player_stunned: ['stunner', 'victim'],
  controlpoint_starttouch: ['subject'],
  controlpoint_endtouch: ['subject'],
} as const;
export type PlayerActionName = keyof typeof playerActionRoles;
export type PlayerActionRole = (typeof playerActionRoles)[PlayerActionName][number];
export type PlayerAction = {
  event_id: string;
  demo_id: string;
  source_ordinal: number;
  kind: PlayerActionName;
  demo_tick: number;
  demo_time_ms: number;
  time_basis: 'server_info_interval_per_tick' | 'header_duration_over_ticks_estimate';
  recorded_at: string | null;
  recorded_at_basis: 'source.session_at_listing' | null;
  participants: { role: PlayerActionRole; steam_id: string; handle: string | null }[];
  round_number?: number;
  round_time_ms?: number;
  round_time_basis?: 'round_intervals.round_start' | 'round_intervals.round_active';
};
export function isPlayerAction(event: { kind: string }): event is PlayerAction {
  return Object.hasOwn(playerActionRoles, event.kind);
}
function integer(value: unknown, max: number): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (typeof value === 'string' && !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= max ? n : undefined;
}
/** Reconstruct the serving DTO. No stored payload, evidence or caller extras cross this boundary. */
export function playerAction(row: Record<string, any>): PlayerAction | undefined {
  const kind = row.native_name ?? row.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(playerActionRoles, kind)) return undefined;
  const roles = playerActionRoles[kind as PlayerActionName];
  const ordinal = integer(row.source_ordinal, 5000000);
  const tick = integer(row.demo_tick, 4294967295);
  const time = integer(row.demo_time_ms, Number.MAX_SAFE_INTEGER);
  if (typeof row.event_id !== 'string' || !/^[a-f0-9]{64}$/.test(row.event_id) || typeof row.demo_id !== 'string' || !row.demo_id ||
      ordinal === undefined || ordinal < 1 || tick === undefined || time === undefined ||
      !['server_info_interval_per_tick', 'header_duration_over_ticks_estimate'].includes(row.time_basis) ||
      !Array.isArray(row.participants) || row.participants.length !== roles.length) return undefined;
  const participants: PlayerAction['participants'] = [];
  for (const [i, p] of row.participants.entries()) {
    if (!p || p.role !== roles[i] || typeof p.steam_id !== 'string' ||
        !/^[1-9][0-9]{16}$/.test(p.steam_id) ||
        BigInt(p.steam_id) < 76561197960265729n || BigInt(p.steam_id) > 76561202255233023n) return undefined;
    participants.push({ role: p.role, steam_id: p.steam_id,
      handle: typeof p.handle === 'string' && p.handle.trim() ? p.handle : null });
  }
  let recorded: string | null = null;
  if (row.recorded_at != null) {
    if (row.recorded_at_basis !== 'source.session_at_listing' ||
        !(row.recorded_at instanceof Date || typeof row.recorded_at === 'string')) return undefined;
    const date = new Date(row.recorded_at);
    if (!Number.isFinite(date.valueOf())) return undefined;
    recorded = date.toISOString();
  } else if (row.recorded_at_basis != null) return undefined;
  const roundNumber=integer(row.round_number,100000), roundTime=integer(row.round_time_ms,Number.MAX_SAFE_INTEGER);
  const hasRound=roundNumber !== undefined && roundNumber>0 && roundTime !== undefined &&
    ['round_intervals.round_start','round_intervals.round_active'].includes(row.round_time_basis);
  return { event_id: row.event_id, demo_id: row.demo_id, source_ordinal: ordinal,
    kind: kind as PlayerActionName, demo_tick: tick, demo_time_ms: time, time_basis: row.time_basis,
    recorded_at: recorded, recorded_at_basis: recorded ? 'source.session_at_listing' : null, participants,
    ...(hasRound ? {round_number:roundNumber,round_time_ms:roundTime,round_time_basis:row.round_time_basis} : {}) };
}

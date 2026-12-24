import { advanceScene, type SceneContext, type ScreenplayEntry } from './screenplay-state.ts';
import { isPublicPlayerId } from './screenplay-player-events.ts';

export const maxScreenplayBurst = 100;

/** Count adjacent, positively identified actions only; underlying entries remain intact. */
export function screenplayBurst(entries: readonly ScreenplayEntry[], start: number, scene: SceneContext, openRoundStart?: number): number {
  const first = entries[start];
  if (!first || first.type !== 'event') return start;
  const event = first.event;
  const roles = event.kind === 'player_hurt' ? ['attacker', 'victim'] :
    event.kind === 'player_healed' ? ['patient', 'healer'] : null;
  if (!roles || typeof event.demo_time_ms !== 'number' || !Number.isFinite(event.demo_time_ms)) return start;
  const damage = event.kind === 'player_hurt';
  // A tick is the source identity boundary for damage; an estimated clock or
  // missing round anchor alone cannot establish that two callbacks coincide.
  if (damage && (!Number.isSafeInteger(event.demo_tick) || event.demo_tick! < 0)) return start;
  const numbered = Number.isInteger(event.round_number) && event.round_number! >= 0;
  if (!damage && !numbered && (event.round_number != null || openRoundStart === undefined || event.demo_time_ms <= openRoundStart)) return start;
  const startTime = event.demo_time_ms;
  const ids = (entry: typeof event): string[] | null => {
    const people = entry.participants;
    if (!Array.isArray(people) || people.length !== 2 || people.some((p, i) =>
      !p || p.role !== roles[i] || !isPublicPlayerId(p.steam_id))) return null;
    return people.map(p => p.steam_id!);
  };
  const pair = ids(event);
  if (!pair) return start;
  if (damage && (typeof event.event_id !== 'string' || !event.event_id)) return start;
  const seen = new Set([event.event_id]);
  let end = start, previous = startTime;
  for (let i = start + 1; i < entries.length && i - start < maxScreenplayBurst; i++) {
    const next = entries[i];
    if (next.type !== 'event') break;
    const candidate = next.event, time = candidate.demo_time_ms, candidateIds = ids(candidate);
    if (candidate.kind !== event.kind || candidate.demo_id !== event.demo_id ||
        candidate.round_number !== event.round_number || !candidateIds ||
        candidateIds.some((id, n) => id !== pair[n]) || typeof time !== 'number' || !Number.isFinite(time) ||
        (damage ? candidate.demo_tick !== event.demo_tick || time !== startTime :
          time < previous || time - previous > 1000 || time - startTime > 2000)) break;
    if (damage && (!candidate.event_id || seen.has(candidate.event_id))) break;
    if (damage && ((['weapon_log_classname', 'weapon_icon', 'weapon_def_index', 'headshot', 'kill_detail', 'target_status', 'object_type', 'round_time_ms', 'round_time_basis', 'recorded_at'] as const).some(k => candidate[k] !== event[k]) ||
        candidate.participants!.some((p, n) => p.handle !== event.participants![n].handle))) break;
    const nextScene = advanceScene(next, scene);
    if (nextScene.label !== scene.label || nextScene.provenance !== scene.provenance ||
        nextScene.estimated !== scene.estimated) break;
    end = i;
    if (damage) seen.add(candidate.event_id);
    previous = time;
  }
  return end;
}

import { playerLabel } from './screenplay-player-events.ts';
/** Closed source-state assertions only; returned text is rendered by Vue interpolation. */
export function conditionAction(event: { kind: string; actor_handle?: string | null; actor_steam_id?: string | null; actor_identity_status?: string | null }): string | null {
  const subject = playerLabel(event.actor_handle, event.actor_identity_status === 'corroborated' ? event.actor_steam_id : null) ?? 'The player';
  switch (event.kind) {
    case 'condition_blast_jump': return `${subject} blast-jumps.`;
    case 'condition_invulnerable': return `${subject} becomes invulnerable.`;
    case 'condition_critical_boost': return `${subject} gains a critical boost.`;
    default: return null;
  }
}

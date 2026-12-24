type Person = { role: string; steam_id: string | null; handle?: string | null };
type NativeEvent = { kind: string; participants?: Person[] };
/** Shared public account check; the serving/publisher layers own eligibility. */
export function isPublicPlayerId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{16}$/.test(value) &&
    BigInt(value) >= 76561197960265729n && BigInt(value) <= 76561202255233023n;
}
/** Display only a public identity already admitted by the serving layer. */
export function playerLabel(handle: unknown, id: unknown): string | null {
  if (typeof handle === 'string' && handle.trim()) return handle;
  return isPublicPlayerId(id) ? `Player ${id}` : null;
}
const roles: Record<string, readonly string[]> = {
  player_healed: ['patient', 'healer'], player_hurt: ['attacker', 'victim'],
  player_builtobject: ['subject'], player_carryobject: ['subject'], player_dropobject: ['subject'],
  player_teleported: ['traveller', 'builder'], player_stunned: ['stunner', 'victim'],
  controlpoint_starttouch: ['subject'], controlpoint_endtouch: ['subject'],
};
/** Closed dispatch seam for callers: rejected native input must not become rich gameplay. */
export function isNativePlayerActionKind(kind: string): boolean {
  return Object.hasOwn(roles, kind);
}
/** Return plain text for Vue interpolation. Never infer classes, weapons or object kinds. */
export function nativePlayerAction(event: NativeEvent): string | null {
  if (!isNativePlayerActionKind(event.kind)) return null;
  const expected = roles[event.kind];
  const people = event.participants ?? [];
  // Rendering never establishes eligibility: the serving view owns that decision.
  // Reject malformed public identities rather than naming an unverified/missing actor.
  if (!Array.isArray(people) || people.length !== expected.length || people.some((p, i) =>
    !p || p.role !== expected[i] || !isPublicPlayerId(p.steam_id))) return null;
  const name = (role: string) => {
    const player = people[expected.indexOf(role)];
    return playerLabel(player.handle, player.steam_id);
  };
  switch (event.kind) {
    case 'player_healed': return `${name('healer')} heals ${name('patient')}.`;
    case 'player_hurt': return `${name('attacker')} hurts ${name('victim')}.`;
    case 'player_builtobject': return `${name('subject')} builds a building.`;
    case 'player_carryobject': return `${name('subject')} picks up a building.`;
    case 'player_dropobject': return `${name('subject')} puts down a building.`;
    case 'player_teleported': return `${name('traveller')} uses a teleporter built by ${name('builder')}.`;
    case 'controlpoint_starttouch': return `${name('subject')} enters a capture area.`;
    case 'controlpoint_endtouch': return `${name('subject')} leaves a capture area.`;
    case 'player_stunned': return `${name('stunner')} stuns ${name('victim')}.`;
    default: return null;
  }
}

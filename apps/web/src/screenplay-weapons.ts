import { weaponLogNames, weaponBaseNames } from './screenplay-weapon-names.ts';

type WeaponEvidence = {
  weapon_log_classname?: string | null;
  weapon_icon?: string | null;
  weapon_def_index?: number | null;
  kill_detail?: 'headshot' | 'backstab' | null;
};
type Weapon = readonly [name: string, family: string, headshot?: boolean];
// Explicit base-class and projectile aliases from Valve's GetKillingWeaponName;
// these identify a family, never a decorated item or currently equipped weapon.
const aliases: Readonly<Record<string, string>> = {
  tf_projectile_rocket: 'rocketlauncher', tf_projectile_pipe: 'grenadelauncher',
  tf_projectile_pipe_remote: 'pipebomblauncher',
  shotgun_primary: 'shotgun', shotgun_soldier: 'shotgun', shotgun_hwg: 'shotgun', shotgun_pyro: 'shotgun',
  pistol_scout: 'pistol',
};
const buildings: Readonly<Record<string, Weapon>> = {
  obj_sentrygun: ['Sentry Gun', 'sentry'], obj_sentrygun2: ['Sentry Gun', 'sentry'],
  obj_sentrygun3: ['Sentry Gun', 'sentry'], obj_minisentry: ['Sentry Gun', 'sentry'],
  tf_projectile_sentryrocket: ['Sentry Gun', 'sentry'],
  // The icon proves a sentry, not which cosmetic controller the scorer holds.
  wrangler_kill: ['Sentry Gun', 'sentry'],
};
function token(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,96}$/.test(value) ? value : null;
}
function lookup(value: string | null): Weapon | null {
  if (!value) return null;
  if (Object.hasOwn(weaponLogNames, value)) return weaponLogNames[value]!;
  const family = Object.hasOwn(aliases, value) ? aliases[value]! : value;
  return Object.hasOwn(weaponBaseNames, family) ? weaponBaseNames[family]! :
    Object.hasOwn(buildings, value) ? buildings[value]! : null;
}
/** A readable name only when recorded source tokens establish it. No item-index inference. */
export function killWeaponName(event: WeaponEvidence): string | null {
  const log = token(event.weapon_log_classname), icon = token(event.weapon_icon);
  // World/unknown sources never acquire a weapon through a fallback held-item index.
  if (log === 'world' || icon === 'world') return null;
  // Prefer the log: AWPer Hand intentionally shares the Sniper Rifle death icon.
  // Unrecognized nonempty logs do not get silently reinterpreted as another item.
  const weapon = lookup(log ?? icon);
  if (!weapon) return null;
  // Damage classification and source evidence must not produce impossible wording.
  // Headshot capability comes from the shipped item tags, never from its name.
  if (event.kill_detail === 'headshot' && weapon[2] !== true) return null;
  if (event.kill_detail === 'backstab' && weapon[1] !== 'knife') return null;
  return weapon[0];
}

// Valve GetKillingWeaponName custom-damage tokens establish these non-player
// causes. Keep this closed: a stock weapon or held item cannot identify a world
// attacker. Generic world log names may accompany a specific damage icon.
const worldCauses: Readonly<Record<string, string>> = {
  eyeball_rocket: 'an eyeball rocket', spellbook_skeleton: 'a skeleton',
  crocodile: 'a crocodile', shark: 'a shark', piranha: 'a piranha',
};
/** A recorded non-player damage cause, never an inferred player or item owner. */
export function worldDeathCause(event: WeaponEvidence): string | null {
  const log = token(event.weapon_log_classname), icon = token(event.weapon_icon);
  const generic = (value: string | null) => value === null || value === 'world' || value === 'worldspawn';
  if (!generic(log) && !generic(icon) && log !== icon) return null;
  const source = generic(log) ? icon : log;
  // Reuse the shipped item label for the boss's explicit headtaker damage token.
  if (source === 'headtaker') {
    const weapon = lookup(source);
    return weapon ? 'the ' + weapon[0] : null;
  }
  return source && Object.hasOwn(worldCauses, source) ? worldCauses[source]! : null;
}

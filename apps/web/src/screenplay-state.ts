import { killWeaponName, worldDeathCause } from "./screenplay-weapons.ts";
import { conditionAction } from "./screenplay-conditions.ts";
import { isNativePlayerActionKind, isPublicPlayerId, nativePlayerAction, playerLabel } from "./screenplay-player-events.ts";
import type { TranscriptLine, TranscriptPage } from "./transcript-state";
export type GameplayEvent = {
  event_id: string;
  demo_id: string;
  source_ordinal?: number;
  demo_tick?: number;
  kind: string;
  demo_time_ms: number | null;
  round_number?: number | null;
  round_time_ms?: number | null;
  round_time_basis?: string | null;
  recorded_at?: string | null;
  recorded_at_basis?: string | null;
  map?: string | null;
  actor_steam_id?: string | null;
  actor_handle?: string | null;
  actor_identity_status?: string | null;
  target_steam_id?: string | null;
  target_handle?: string | null;
  target_identity_status?: string | null;
  team?: string | null;
  player_class?: string | null;
  actor_context_basis?: string | null;
  x?: number | null;
  y?: number | null;
  z?: number | null;
  callout?: string | null;
  callout_basis?: string | null;
  objective_name?: string | null;
  map_context?: {
    method_revision: string;
    context_status: string;
    entity_lump_authenticated: boolean;
    landmark_kind: string | null;
    landmark_index: number | null;
    landmark_name?: string | null;
    landmark_basis: string | null;
    landmark_distance_units: number | null;
    landmark_confidence: number | null;
    landmark_line_of_sight: boolean | null;
  } | null;
  environment_value?: "INT" | "EXT" | null;
  environment_basis?: string | null;
  environment_confidence?: number | null;
  actor_is_world?: boolean;
  headshot?: boolean | null;
  /** Exact native death-flags descriptor observed; absent legacy flags are unknown. */
  death_flags_known?: boolean | null;
  kill_detail?: "headshot" | "backstab" | null;
  /** Independently recorded typed native descriptors; old events remain unknown. */
  weapon_log_classname?: string | null;
  weapon_icon?: string | null;
  weapon_def_index?: number | null;
  target_status?: "present" | "none" | "unknown" | null;
  object_type?: "dispenser" | "teleporter" | "sentrygun" | "sapper" | null;
  participants?: {
    role: string;
    steam_id: string | null;
    identity_status?: string;
    handle: string | null;
  }[];
};
/** Literal, bounded source names only; localization keys need a trusted translation. */
function checkpointName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 96 ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9'().-]| (?! )){0,94}[A-Za-z0-9)]$/.test(value) ||
      ['point', 'checkpoint', 'control point'].includes(value.toLowerCase())) return null;
  return value;
}
/** Typed messages are immutable sender rows, never audio clips. */
export type ChatMessage = {
  chat_id: string;
  demo_id: string;
  source_ordinal: number;
  demo_tick: number;
  demo_time_ms: number | null;
  round_number: number | null;
  round_time_ms: number | null;
  steam_id: string | null;
  handle: string;
  channel: string;
  is_dead: boolean | null;
  text: string;
  map?: string | null;
  recorded_at?: string | null;
};
export function chatMarker(chat: ChatMessage): string {
  return chat.channel === "team" ? "team chat" : "text chat";
}
export const eventPreferenceKey = "panopticon.showPlayerEvents.v1";
export function readEventPreference(): boolean {
  try { return localStorage.getItem(eventPreferenceKey) !== "0"; }
  catch { return true; }
}
export type ScreenplayEntry =
  | { type: "voice"; line: TranscriptLine; role?: "cue" | "own" }
  | { type: "event"; event: GameplayEvent }
  | { type: "chat"; chat: ChatMessage };
export function featuresPlayer(entry: ScreenplayEntry, steamId?: string): boolean {
  if (!steamId) return false;
  if (entry.type === "voice") return entry.line.steam_id === steamId;
  if (entry.type === "chat") return entry.chat.steam_id === steamId;
  const event = entry.event;
  return event.actor_steam_id === steamId || event.target_steam_id === steamId ||
    (Array.isArray(event.participants) && event.participants.some(person => person?.steam_id === steamId));
}
export type ScreenplayPage = TranscriptPage & {
  total_entries?: number;
  entries?: ScreenplayEntry[];
  events?: GameplayEvent[];
  events_available?: boolean;
};
export function entriesFor(page: ScreenplayPage): ScreenplayEntry[] {
  return page.entries ?? page.lines.map((line) => ({ type: "voice", line }));
}
export function entryDemo(entry: ScreenplayEntry): string {
  return entry.type === "voice" ? entry.line.demo_id : entry.type === "chat" ? entry.chat.demo_id : entry.event.demo_id;
}
export type SceneContext = {
  demo: string;
  map: string;
  label: string;
  provenance: string | null;
  estimated: boolean;
};
/** Speech is global voice chat, so it cannot move the scene to another player's location. */
export function advanceScene(
  entry: ScreenplayEntry,
  previous?: SceneContext,
): SceneContext {
  const demo = entryDemo(entry),
    map =
      (entry.type === "voice" ? entry.line.map : entry.type === "chat" ? entry.chat.map : entry.event.map) ||
      (previous?.demo === demo ? previous.map : "LOCATION UNRECORDED");
  const prior =
    previous?.demo === demo && previous.map === map ? previous : undefined;
  if (
    entry.type === "event" &&
    (entry.event.actor_handle || entry.event.actor_steam_id)
  ) {
    const event = entry.event,
      hasEnvironment = !!event.environment_value && !!event.environment_basis,
      context = event.map_context,
      checkpoint = context?.method_revision === "bsp-world-rays-v1" &&
        context.context_status === "estimated" && context.entity_lump_authenticated === false &&
        context.landmark_kind === "control_point" && context.landmark_basis === "actor_bsp_landmark" &&
        context.landmark_line_of_sight === true && Number.isInteger(context.landmark_index) &&
        context.landmark_index !== null && context.landmark_index >= 0 && context.landmark_index <= 7 &&
        typeof context.landmark_distance_units === "number" && Number.isFinite(context.landmark_distance_units) &&
        context.landmark_distance_units >= 0 && context.landmark_distance_units <= 384 &&
        typeof context.landmark_confidence === "number" && Number.isFinite(context.landmark_confidence) &&
        context.landmark_confidence >= 0 && context.landmark_confidence <= 0.55 ? context : null;
    if ((event.callout && event.callout_basis) || hasEnvironment || checkpoint) {
      const label = (
        (hasEnvironment ? event.environment_value + ". " : "") +
        map +
        (event.callout && event.callout_basis ? " — " + event.callout : "") +
        (checkpoint ? " — near " + (checkpointName(checkpoint.landmark_name) ?? "a checkpoint") : "")
      ).toUpperCase();
      const confidence =
        typeof event.environment_confidence === "number" &&
        event.environment_confidence >= 0 &&
        event.environment_confidence <= 1
          ? " · confidence " +
            Math.round(event.environment_confidence * 100) +
            "%"
          : "";
      return {
        demo,
        map,
        label,
        estimated: hasEnvironment || !!checkpoint,
        provenance:
          [
            event.callout_basis,
            context?.method_revision === "bsp-world-rays-v1" && context.context_status === "estimated"
              ? "Estimated map context · bsp-world-rays-v1 · static world brushes" : null,
            checkpoint ? "Estimated near " + (checkpointName(checkpoint.landmark_name) ?? "a checkpoint") +
              " · confidence " + Math.round(checkpoint.landmark_confidence! * 100) +
              "% · static map control point, entity lump unauthenticated" : null,
            hasEnvironment
              ? "Estimated interior/exterior from " +
                ({
                  actor_bsp_geometry: "actor map geometry",
                  actor_soundscape: "actor soundscape",
                }[event.environment_basis ?? ""] ??
                  event.environment_basis?.replaceAll("_", " ")) +
                confidence
              : null,
          ]
            .filter(Boolean)
            .join(" · ") || null,
      };
    }
  }
  return (
    prior ?? {
      demo,
      map,
      label: map.toUpperCase(),
      provenance: null,
      estimated: false,
    }
  );
}
const classNames: Record<string, string> = {
  scout: "Scout", soldier: "Soldier", pyro: "Pyro", demoman: "Demoman", heavy: "Heavy",
  engineer: "Engineer", medic: "Medic", sniper: "Sniper", spy: "Spy",
};
// The typed upstream event validates clocks, text lengths and native facts.
// Display checks only the explicit observation and coherent identified subject.
function observedOutfit(event: GameplayEvent, playerClass: string | null): boolean {
  return event.actor_context_basis === "consecutive_spawn_events" &&
    event.actor_identity_status === "corroborated" && isPublicPlayerId(event.actor_steam_id) &&
    (event.actor_handle == null || typeof event.actor_handle === "string") &&
    !event.actor_is_world &&
    [event.target_steam_id, event.target_identity_status, event.target_handle].every(value => value == null) &&
    (event.participants == null || (Array.isArray(event.participants) && event.participants.length === 0)) &&
    (event.team === "red" || event.team === "blue") && playerClass !== null;
}
/** Only validated API event kinds become action; no free-form producer prose is trusted. */
export function eventAction(event: GameplayEvent): string | null {
  const condition = conditionAction(event);
  if (condition !== null) return condition;
  if (isNativePlayerActionKind(event.kind)) return nativePlayerAction(event);
  const namedActor = playerLabel(event.actor_handle, event.actor_identity_status === 'corroborated' && !event.actor_is_world ? event.actor_steam_id : null);
  const namedTarget = playerLabel(event.target_handle, event.target_identity_status === 'corroborated' ? event.target_steam_id : null);
  const actor = namedActor ?? "An unidentified player";
  const target = namedTarget ?? "an unidentified player";
  const playerClass = typeof event.player_class === "string" && Object.hasOwn(classNames, event.player_class)
    ? classNames[event.player_class]
    : null;
  const assistants = [
    ...new Set(
      (Array.isArray(event.participants) ? event.participants : [])
        .filter((person) => person && person.role === "assist" && typeof person.handle === "string" && person.handle)
        .map((person) => person.handle!),
    ),
  ];
  const assist = assistants.length
    ? " " +
      assistants.join(", ") +
      (assistants.length > 1 ? " assist." : " assists.")
    : "";
  switch (event.kind) {
    case "object_destroyed": {
      const object = event.object_type
        ? {
            dispenser: "Dispenser",
            teleporter: "Teleporter",
            sentrygun: "Sentry Gun",
            sapper: "Sapper",
          }[event.object_type]
        : "building";
      const owner =
        event.target_status === "present" && namedTarget
          ? namedTarget + "’s "
          : "a ";
      return `${actor} destroys ${owner}${object}.${assist}`;
    }
    case "teamplay_capture_blocked":
      return `${actor} blocks a capture${checkpointName(event.objective_name) ? " at " + checkpointName(event.objective_name) : ""}${event.target_status === "present" && namedTarget ? " by " + namedTarget : ""}.`;
    case "player_death":
    case "player_feign_death": {
      const victim = namedTarget ?? "An unidentified player";
      const attacker = event.actor_is_world ? null : namedActor;
      // Older callbacks do not prove whether a death was real or feigned.
      // The legacy headshot boolean also lacks typed descriptor provenance.
      if (event.death_flags_known !== true) {
        return `A death event is recorded for ${namedTarget ?? "an unidentified player"}${attacker ? ", involving " + attacker : ""}.${assist}`;
      }
      const selfInflicted = !event.actor_is_world &&
        event.actor_identity_status === "corroborated" && event.target_identity_status === "corroborated" &&
        isPublicPlayerId(event.actor_steam_id) && event.actor_steam_id === event.target_steam_id;
      // Feign status takes precedence over the callback's damage classification.
      if (event.kind === "player_feign_death") {
        const worldCause = event.actor_is_world === true ? worldDeathCause(event) : null;
        const cause = selfInflicted ? " after self-inflicted damage" : attacker ? " after an attack by " + attacker : worldCause ? " after damage from " + worldCause : "";
        return `${victim} feigns death${cause}.${assist}`;
      }
      if (selfInflicted) return `${victim} dies from self-inflicted damage.${assist}`;
      if (!attacker) {
        const cause = event.actor_is_world === true ? worldDeathCause(event) : null;
        return `${victim} dies${cause ? " from " + cause : ""}.${assist}`;
      }
      const weapon = killWeaponName(event);
      const verb = event.kill_detail === "headshot" ? "headshots" :
        event.kill_detail === "backstab" ? "backstabs" : weapon ? "frags" : "kills";
      return `${attacker} ${verb} ${target}${weapon ? " with the " + weapon : ""}.${assist}`;
    }
    case "player_spawn":
      if (observedOutfit(event, playerClass)) {
        return `${actor} enters, now wearing a ${event.team} ${playerClass}’s outfit.`;
      }
      return `${actor.toUpperCase()}${playerClass ? ", a " + [event.team, playerClass].filter(Boolean).join(" ") + "," : ""} enters.`;
    case "player_changeclass":
      if (event.actor_context_basis === "consecutive_spawn_events") return null;
      return event.player_class
        ? `${actor} enters, now wearing ${event.team ? "a " + event.team : "a"} ${playerClass}’s outfit.`
        : null;
    case "player_team":
      return event.team ? `${actor} joins ${event.team}.` : null;
    case "rocket_jump":
      return `${actor} rocket-jumps.`;
    case "rocket_jump_landed":
      return `${actor} lands after a rocket jump.`;
    case "sticky_jump":
      return `${actor} sticky-jumps.`;
    case "sticky_jump_landed":
      return `${actor} lands after a sticky jump.`;
    case "player_chargedeployed":
      return `${actor} deploys a charge (type unrecorded).`;
    case "teamplay_point_captured":
      return checkpointName(event.objective_name) ? `${checkpointName(event.objective_name)} is captured.` : "A control point is captured.";
    case "teamplay_round_start":
      return "The round begins.";
    case "teamplay_round_win":
      return "The round ends.";
    default:
      return null;
  }
}

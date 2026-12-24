// A jump to a Contents stop (round, capture, map) while the demo viewer is open: the page turns to the
// stop and the viewer seeks to it, keeping its followed player and its playing or paused state.
// Until the viewer gets there its reports still carry the old time, and a line that began before the
// stop can still be in the air when it does; either would turn the page away from the stop, so the
// jump hides those lines from the highlight.
//
// State \ event  | index arrives       | viewer report, target pending | report at the stop or later | report over 1 s before | newer target | viewer closed
// waiting (t ==  | seek: seeking, or   | stay (`before` is an older    | stay                        | stay                   | drop         | drop
//   null)        | drop if no time     | click's target, not newer)    |                             |                        |              |
// seeking        | ignored (has time)  | hide every line               | landed                      | drop (viewer reloaded  | drop         | drop
//                |                     |                               |                             | or was scrubbed)       |              |
// landed         | ignored (has time)  | impossible (no target)        | hide lines begun before t   | drop (scrubbed back)   | drop         | drop
//
// The stop marked as current in Contents and the menu follows the demo (`stopAt`):
// no jump  | the last stop in the list whose time has come; before the first one, the list's head (the map)
// waiting  | the list's own rule marks the chosen stop (there are no times yet)
// seeking  | the chosen stop, wherever the old reports are
// landed   | the chosen stop, until the demo reaches a stop with a later time. A viewer a moment short of its
//          | target, and other stops at the same time (a last capture and its round's end), do not take the mark.
import type { Phase, SyncState } from './sync-controller.ts';

/** A Contents item; `entryIndex` is its place in the document. */
export type Stop = { readonly entryIndex: number };
/** `t`: the stop's demo time in seconds, null until the sync index arrives. `before`: the target that was already pending when the stop was chosen. */
export type StopJump = { stop: Stop; t: number | null; before: number | null };

/** A viewer may land on the tick or second just before its target. */
const SLACK_S = 1;

/** The jump after the controller's next state, or undefined once something newer has replaced it. */
export function keepJump(jump: StopJump | undefined, state: SyncState): StopJump | undefined {
  if (!jump || !state.intent) return undefined;
  if (state.intent.t !== null) return state.intent.t === (jump.t ?? jump.before) ? jump : undefined;
  return jump.t !== null && state.display && state.display.t < jump.t - SLACK_S ? undefined : jump;
}

/** Whether the jump keeps a line that starts at `start` from being highlighted (and followed). */
export function jumpHides(jump: StopJump | undefined, state: SyncState, start: number): boolean {
  if (!jump || jump.t === null) return false;
  return state.intent?.t === jump.t || start < jump.t;
}

/** The phases in which the viewer has the demo and its reports say where it is. */
const RUNNING: readonly Phase[] = ['PAUSED', 'PLAYING', 'SEEK', 'LOST'];

/**
 * The demo's place in the list of stops, or undefined while the viewer is closed, loading or failed.
 * `moments` is every document entry's demo time (`SyncIndex.moments`), which need not rise with the list.
 */
export function stopAt(stops: readonly Stop[], moments: readonly (number | null)[], state: SyncState, jump: StopJump | undefined): number | undefined {
  const shown = state.display;
  if (!stops.length || !RUNNING.includes(state.phase) || !state.intent || !shown || shown.demo !== state.intent.demo) return undefined;
  const chosen = jump && jump.t !== null ? stops.indexOf(jump.stop) : -1;
  if (chosen >= 0 && state.intent.t === jump!.t) return chosen;
  for (let i = stops.length - 1; i >= 0; i--) {
    const t = moments[stops[i].entryIndex] ?? null;
    if (t !== null && t <= shown.t && (chosen < 0 || t > jump!.t!)) return i;
  }
  return Math.max(0, chosen);
}

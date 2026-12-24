// Screenplay <-> demo viewer sync, host side: the pure reducer of the sync
// table, built on protocol v1 of the demo viewer. `reduce(state, event)` returns the next state and a list of
// effects; it holds no timers, sockets or DOM. The driver (sync-driver.ts) runs
// the effects. Every `state` message from the viewer is classified into exactly
// one of six events (S-OTHER, S-LOADING, S-FAILED, S-ENDED, S-ACK, S-READY) by
// `classify` before it reaches the reducer.
//
// Conventions of the table: `int` = update intent only and send nothing; `ign` =
// ignored (no change, no effect); `x` = impossible (no change, one `impossible`
// effect for the log).
//
// Notes on the table:
// - S-READY in PAUSED/PLAYING takes the viewer's `playing` into the phase and the
//   intent whatever the cause (a late acknowledgement after LOST adoption would
//   otherwise leave the host PAUSED over a playing viewer); `t` is mirrored only for
//   `cause: user`. (Amended again by the model check, below: fresh reports only, and
//   `follow` for any cause.)
// - The host is never PLAYING while hidden: a report of a playing viewer while
//   hidden (S-READY, LOST adoption) answers with `pause` and stays PAUSED. HIDDEN and
//   user PAUSE in PAUSED send `pause` when the viewer last reported playing.
// - S-ENDED in LOAD or SEEK counts as the landing only when `applied` equals the
//   outstanding command; otherwise the host keeps waiting for the acknowledgement.
// - S-ENDED in LOST replays a queued click like S-READY and S-ACK in LOST; only with nothing
//   queued does it adopt PAUSED at the end. With no target, a Play clicked while the viewer was
//   already at the end is Play from the end (`seek(0, play)`); otherwise the replay is in place
//   at the end, paused (the demo ended while LOST).
// - The Watch toggle also needs the operator's `watch_link` switch (DEMO_WATCH_LINK), read from
//   `GET /api/sessions` (watch-link.ts `watchLinkEnabled`); `/api/demos/:id` is unchanged.
//
// Amendments, 2026-12-09 round-1 review and model check (test-sync-model.ts drives this reducer
// against a table-iii fake viewer with latency, viewer users, reloads, stalls and hiding):
// - Freshness. A report is fresh when its `applied` has reached `fresh`: the last play, pause or
//   follow sent with nothing outstanding, or the highest `applied` reported, if higher. In PAUSED/PLAYING only a fresh S-READY moves the
//   phase or the intent (its `playing` and `follow`, whatever the cause); a stale one only updates
//   the display. LOST with nothing outstanding adopts only a fresh report and otherwise waits.
// - LOST with a seek outstanding never adopts: S-READY and a non-acknowledging S-ENDED go back to
//   SEEK (sending a newer target first); the late acknowledgement is S-ACK and settles. Play,
//   Pause and Unfollow pressed during the seek are no longer lost when its ack outlives the
//   5 s watchdog.
// - `dirty`: play, pause or follow changed while a load or seek was outstanding (`int`, or a pause
//   sent then). The settle sends the play state and follow even when the ack agrees.
// - S-ENDED acknowledging the outstanding command in LOAD, SEEK or LOST settles (intent paused),
//   so a follow change made meanwhile is sent. S-ENDED in PAUSED/PLAYING mirrors a fresh follow.
// - `resumeT`: the viewer's last on-demo time from a ready or ended report (not one from a reloaded
//   document that has taken none of our commands). A reloaded viewer
//   (S-OTHER idle) is loaded at it, however many idle or loading reports come first; another
//   demo clears it.
// - LOAD x S-LOADING without a `pct` advance, or from a new document (`applied` null after an
//   ack), sends `load` again: a viewer that reloaded mid-load dropped ours.
// - HIDDEN in LOAD, SEEK, LOST and PAUSED always sends `pause` (the viewer's user may have
//   pressed play in a report not yet taken in).
// - FAIL ignores the viewer, but a playing report stops LinePlayer.
//
// Amendments, 2026-12-09 round-2 review (a reloaded viewer whose first report is `ready` or `ended`: table iii
// does not promise idle or loading first, since L1 is `<= 4 Hz`, a cap):
// - One predicate, `fromNewDocument`: a report with `applied` null once `fresh` > 0, or with `applied` past the
//   outstanding load or seek (a later play, pause or follow taken, the load or seek never: a reload dropped it).
//   LOAD x S-LOADING resends on it. `ownClock`: a report of the document that took our commands (not new, `applied`
//   set); only its `t` goes into `resumeT` or is sent as "here" (another report's only while `resumeT` is unknown),
//   so CONN after Retry seeks to `resumeT`, not to the remounted document's 0.
// - `classify` (outside CONN): such a `ready` or `ended` report on the intent's demo is S-OTHER (load `resumeT`)
//   unless it may be the new document applying the outstanding command (`applied` null, the command sent at or after
//   `docFrom`): then an ordinary report, waited on as below (no resend per heartbeat).
// - LOAD x S-READY and a non-acknowledging S-ENDED: wait as in SEEK (`awaitSeek`; a newer target is sent first).
//   A viewer ready on the demo applies a same-demo load as a seek (table iii M1), so LOAD's 60 s is not needed.
// - `waits`: SEEK watchdogs the outstanding command has outlived. LOST from SEEK resends it (`seek`, new id) with
//   exponential backoff: after 1, 3, 7, 15, ... of them on a report with `applied` null (a document that has taken
//   nothing: a reload may have dropped the command undetectably, before any acknowledgement or on a second reload),
//   after 2, 4, 8, ... otherwise. Nothing is waited on forever, and a slow seek is not restarted every heartbeat.
// - LOST with nothing outstanding: a stale report keeps LOST without re-arming; LOST's watchdog bounds the wait.
// - PAUSED/PLAYING x S-ENDED: only a fresh report goes PAUSED at the end; a stale one updates the display (a play
//   sent after it restarts an ended viewer from tick 1, table iii M3).
// - `docFrom`: the first command id sent after the host knew of the current new document (a mount, or a reload seen
//   in a report); null once an established document reports.
// - No watchdog runs while hidden, so a wait only a watchdog can end lasts until the page is visible again.
// - Not detectable in protocol v1 (no document identity): a new document that applies a direct play, pause or
//   follow before its first report looks fresh; it is adopted where it is (t not resumed).
//
// Amendments, 2026-12-09 round-3 review (a click queued in LOST was replayed as `seek(t = hereT)`, even on a stale report,
// moving the viewer back to that report's time and undoing its own user's scrub; CR:7.3 "no jump"):
// - LOST with nothing outstanding x S-READY / S-ENDED: a queued target (line or word click, Play from the end) is replayed
//   as `seek` on any report (its time is the click's). Everything else needs a fresh report; a stale one keeps LOST
//   without re-arming, queued or not (S-ENDED too: it was adopted or replayed). On a fresh report a queued Play, Pause,
//   Unfollow or hide without a target settles with direct `play`/`pause` and `follow` (`dirty`), which carry no time.
// - Named, not handled: the backoff resend (`awaitSeek`) re-applies the outstanding command's own target; if the original
//   lands late and the viewer's user scrubs before the resend lands, the resend moves it back (13 of 400,000 model walks).
//
// Amendments, 2026-12-15 (dock controls: first, rewind, stop and mute):
// - First and rewind are the SEEK row: first is a click on the first spoken line (`line: true`), rewind a seek that
//   keeps the play state (`line: false`), to the line the screenplay player would go to (viewer-transport.ts).
// - STOP: seek, paused, to where Play starts over (the first spoken line), in every phase. `stopped` keeps that target
//   until the demo plays or leaves it; while it is set the page has no spoken line, like the stopped screenplay player.
// - MUTE is outside the phases (`mute`, `sendMute`, `hearMute`). `on` is the site-wide preference. Each viewer document
//   is told once, in the same step as the first load or seek sent to it and after that command, so before it can play,
//   then on every change, also in FAIL (the viewer may still be playing). It never counts towards `fresh`, `dirty` or
//   `outstanding`: a viewer that does not know the command never acknowledges it, and must stay followed.
// - A mute sent during a load or seek may be acknowledged by that command (as play, pause and follow are) or, since it
//   takes effect at once, by its own id before the load or seek lands. The second would read as a reload
//   (`fromNewDocument`); `sansMuteAck` removes it before classification.
// - LOAD x S-LOADING with `cause: cmd` and no `pct` advance sends nothing: it answers the mute (or the load) itself. So a
//   viewer may report a command at once, as the real one does, but must then say `cmd`: one that answers every `load`
//   with `cause: clock` and no progress would be sent `load` for as long as it does.
// - LOAD x S-LOADING after a Retry: a `pct` advance from the remounted document, which has acknowledged nothing but was
//   sent this load (`sentToNewDocument`), counts as progress, as on the first open. It was answered with another `load`,
//   for ever if the viewer reported on that at once, and left the watchdog running: a retried load failed at 60 s.
// - A viewer report's `muted` counts only once it has seen the last change sent (`hearMute`); the viewer's own control
//   moved off the preference while its document loads counts at once. Then a user's change becomes the
//   preference, and any other difference is answered with the preference. A report without `muted` (a viewer that does
//   not know the command) says nothing.
//
// Amendment, 2026-12-22 (game/voice balance): MIX is outside the phases like MUTE, and goes where a mute goes: to each
// document after its first mute, then on every change (`sendMix`). It is sent only to a viewer whose reports have `mix`
// (`known`), and its id is kept with the mutes' (`since`), as it is acknowledged like one. The embedded viewer has no
// balance control of its own, so its reports never change the preference: one that has seen the last mix sent and still
// differs (a document that reloaded during a load) is told again.
//
// Identifiers: a demo is its 64-hex id, compared only for equality; a player is
// a SteamID64, always a 17-digit string (it exceeds 2^53, so never a Number).

export const STEAM_ID64 = /^[0-9]{17}$/;
export const DEMO_ID = /^[a-f0-9]{64}$/;

export type Phase = 'OFF' | 'CONN' | 'LOAD' | 'PAUSED' | 'PLAYING' | 'SEEK' | 'LOST' | 'FAIL';
export const PHASES: readonly Phase[] = ['OFF', 'CONN', 'LOAD', 'PAUSED', 'PLAYING', 'SEEK', 'LOST', 'FAIL'];

/** Watchdog per phase, in ms (table iv, row "timeout"). */
export const TIMEOUT_MS: Partial<Record<Phase, number>> = {
  CONN: 5_000, LOAD: 60_000, PAUSED: 3_000, PLAYING: 1_500, SEEK: 5_000, LOST: 10_000,
};

/**
 * What the host wants. `t` is a pending time target in seconds on the demo-file
 * axis, or null for "wherever the viewer's clock is". It is cleared when the
 * command that carried it is acknowledged, and adopting the viewer's clock
 * after LOST sets it to null.
 */
export type Intent = { demo: string; t: number | null; playing: boolean; follow: string | null };

export type ViewerPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'ended';
export type ViewerCause = 'user' | 'cmd' | 'clock';
/** Viewer -> host, protocol v1. */
export type ViewerState = {
  v: 1; type: 'state'; demo: string | null; phase: ViewerPhase; pct?: number; error?: string;
  t: number; playing: boolean; rate: number; duration?: number; exact?: boolean;
  follow: string | null; followOk: boolean; audio: unknown; applied: number | null; cause: ViewerCause;
  /** Absent from a viewer that does not know the mute command. */
  muted?: boolean;
  /** -3 game only ... 3 voice only. Absent from a viewer that does not know the mix command. */
  mix?: number;
};

/** Host -> viewer, protocol v1. */
export type Command =
  | { v: 1; type: 'load'; id: number; demo: string; t?: number; play?: boolean; follow?: string | null }
  | { v: 1; type: 'seek'; id: number; t: number; play?: boolean; follow?: string | null }
  | { v: 1; type: 'play'; id: number }
  | { v: 1; type: 'pause'; id: number }
  | { v: 1; type: 'follow'; id: number; steamId64: string | null }
  | { v: 1; type: 'mute'; id: number; muted: boolean }
  | { v: 1; type: 'mix'; id: number; mix: number };

/** The viewer's last report, for display only. `exact` is never kept. */
export type Display = {
  demo: string | null; t: number; playing: boolean; rate: number; duration: number | null;
  follow: string | null; followOk: boolean; ended: boolean; pct: number | null; audio: unknown;
};

export type Mute = {
  /** The site-wide preference. */
  on: boolean;
  /** The last mute sent to the current viewer document; null: it has not been told yet. */
  id: number | null;
  /** That mute is not known to have arrived: a new document was told it, or the preference changed. */
  pending: 'told' | 'changed' | null;
  /** The load or seek that was outstanding when it was sent: its acknowledgement may cover the mute. */
  during: number | null;
  /** The viewer document's last reported `muted`. */
  seen: boolean | null;
  /** Every mute and mix sent since the last load or seek. */
  since: number[];
};

export type SyncState = {
  phase: Phase;
  intent: Intent | null;
  /** A user command arrived while LOST (table iv). */
  queued: boolean;
  /** Id of the next command; ids are positive integers. */
  nextId: number;
  /** Id of the load or seek awaiting its acknowledgement (`state.applied`). */
  outstanding: number | null;
  /** The target the outstanding command carried. */
  sentT: number | null;
  /** Watchdog token: a `TIMEOUT` with another token is stale. */
  timer: number;
  hidden: boolean;
  /** Bumped on every (re)mount; the iframe is keyed on it. */
  mount: number;
  display: Display | null;
  /**
   * The viewer's last reported time on the intent's demo, from a `ready` or `ended` report: where a
   * reloaded viewer is loaded again. Kept through idle and loading reports and through Retry; cleared
   * when the demo changes.
   */
  resumeT: number | null;
  /**
   * A report has seen every command the host sent when its `applied` is at least this id: the last
   * play, pause or follow sent with nothing outstanding, or the highest `applied` reported (commands
   * sent while a load or seek was outstanding may be folded into it, table iii `pending`). 0 until the
   * first.
   */
  fresh: number;
  /**
   * Play, pause or follow changed while a load or seek was outstanding (an `int` change, or a pause sent
   * then): the next settle sends them even when the acknowledgement already agrees, because the viewer
   * may change after it (its own user, or that pause landing late). A load or seek carries the whole
   * intent and clears it.
   */
  dirty: boolean;
  /**
   * SEEK watchdogs the outstanding load or seek has outlived. LOST resends it with exponential backoff
   * (`awaitSeek`). A new load or seek starts it at 0; a resend keeps counting.
   */
  waits: number;
  /**
   * A new viewer document was seen (a (re)mount, or a reload in a report) and has not yet reported an `applied`:
   * commands with an id at or above this were sent after the host knew of it, so it receives them. Null once a
   * report of an established document (`applied` set, not new) arrives.
   */
  docFrom: number | null;
  mute: Mute;
  /** The site-wide balance, and whether this viewer has one. */
  mix: { value: number; known: boolean; /** The last mix sent to this document. */ id: number | null };
  /** Stop's target while the demo rests there (2026-12-15): there is no spoken line, as after the screenplay player's Stop. */
  stopped: number | null;
  /** Messages dropped for a bad origin, source, version or schema. */
  bad: number;
};

export type ClassifiedKind = 'S-OTHER' | 'S-LOADING' | 'S-FAILED' | 'S-ACK' | 'S-READY' | 'S-ENDED';

export type SyncEvent =
  /** Enter the synced view, or the user's Retry. `watchable` is checked by the caller (watchableDemo). */
  | { type: 'ENTER'; demo: string; watchable: boolean }
  | { type: 'RETRY' }
  | { type: ClassifiedKind; msg: ViewerState }
  | { type: 'PLAY' }
  | { type: 'PAUSE' }
  /** A timed line (`line: true`, plays and follows) or word (`line: false`). */
  | { type: 'SEEK'; demo: string; t: number; follow?: string | null; line: boolean }
  /** Stop, paused at `t`, where a later Play starts over. */
  | { type: 'STOP'; t: number; follow?: string | null }
  /** The site-wide mute preference. */
  | { type: 'MUTE'; muted: boolean }
  /** The site-wide game/voice balance. */
  | { type: 'MIX'; mix: number }
  | { type: 'UNTIMED'; demo: string; clipId: string }
  | { type: 'FOLLOW'; steamId: string | null }
  | { type: 'TIMEOUT'; token: number }
  | { type: 'HIDDEN' }
  | { type: 'VISIBLE' }
  | { type: 'BAD_MESSAGE' }
  /** The page refetched its own screenplay data after a 409 or 410 (a new token). */
  | { type: 'DATA_REFETCHED' }
  | { type: 'LEAVE' };

export type Effect =
  | { type: 'send'; msg: Command }
  | { type: 'timer'; ms: number; token: number }
  | { type: 'clearTimer' }
  | { type: 'mount' }
  | { type: 'remount' }
  | { type: 'unmount' }
  /** Stop ScreenplayPlayback and LinePlayer (ENTER). */
  | { type: 'stopHostPlayers' }
  /** Stop LinePlayer: precedes anything that lets the viewer play. */
  | { type: 'stopLinePlayer' }
  | { type: 'playClip'; clipId: string }
  | { type: 'fetchIndex' }
  /** The viewer's own mute control was used: it becomes the site-wide preference. */
  | { type: 'muted'; muted: boolean }
  /** The page does what it does without sync (OFF). */
  | { type: 'classic' }
  | { type: 'impossible'; phase: Phase; event: SyncEvent['type'] };

export type Step = { state: SyncState; effects: Effect[] };

export function initialSyncState(): SyncState {
  return { phase: 'OFF', intent: null, queued: false, nextId: 1, outstanding: null, sentT: null,
    timer: 0, hidden: false, mount: 0, display: null, resumeT: null, fresh: 0, dirty: false, waits: 0, docFrom: null, bad: 0,
    mute: { on: false, id: null, pending: null, during: null, seen: null, since: [] }, mix: { value: 0, known: false, id: null }, stopped: null };
}

/** The viewer URL embedded by the dock: same origin, the GP demo contract's `?demo=<id>`. */
export function watchEmbedUrl(demo: string): string {
  if (!DEMO_ID.test(demo)) throw new Error('Not a demo id');
  return `/watch/?embed=1&demo=${demo}`;
}

/**
 * Whether `/api/demos/:id`'s record makes the demo watchable: `watchable === true`, and its `url` passes the same
 * check as the sessions table's Watch link (watch-link.ts): a same-origin path or an https URL ending in `<id>.dem`.
 * The operator's switch is separate (watch-link.ts `watchLinkEnabled`); the toggle needs both.
 */
export function watchableDemo(demo: string, record: unknown,
  check: (row: { demo_id: string; demo_url?: unknown }) => string | undefined): boolean {
  if (!DEMO_ID.test(demo) || !record || typeof record !== 'object') return false;
  const value = record as { id?: unknown; watchable?: unknown; url?: unknown };
  return value.watchable === true && (value.id === undefined || value.id === demo) &&
    check({ demo_id: demo, demo_url: value.url }) !== undefined;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const PHASE_SET = new Set<ViewerPhase>(['idle', 'loading', 'ready', 'failed', 'ended']);
const CAUSES = new Set<ViewerCause>(['user', 'cmd', 'clock']);

/** A protocol-v1 `state` message, or null for anything else (row "bad message"). */
export function parseViewerState(raw: unknown): ViewerState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.v !== 1 || m.type !== 'state') return null;
  if (m.demo !== null && typeof m.demo !== 'string') return null;
  if (typeof m.phase !== 'string' || !PHASE_SET.has(m.phase as ViewerPhase)) return null;
  if (!finite(m.t) || m.t < 0 || typeof m.playing !== 'boolean' || !finite(m.rate)) return null;
  if (m.follow !== null && (typeof m.follow !== 'string' || !STEAM_ID64.test(m.follow))) return null;
  if (typeof m.followOk !== 'boolean') return null;
  if (m.applied !== null && (!Number.isSafeInteger(m.applied) || (m.applied as number) < 1)) return null;
  if (typeof m.cause !== 'string' || !CAUSES.has(m.cause as ViewerCause)) return null;
  if (m.pct !== undefined && (!finite(m.pct) || m.pct < 0)) return null;
  if (m.duration !== undefined && (!finite(m.duration) || m.duration < 0)) return null;
  if (m.muted !== undefined && typeof m.muted !== 'boolean') return null;
  if (m.mix !== undefined && (!Number.isInteger(m.mix) || Math.abs(m.mix as number) > 3)) return null;
  if (m.exact !== undefined && typeof m.exact !== 'boolean') return null;
  if (m.error !== undefined && typeof m.error !== 'string') return null;
  return {
    v: 1, type: 'state', demo: m.demo as string | null, phase: m.phase as ViewerPhase,
    ...(m.pct !== undefined ? { pct: m.pct as number } : {}),
    ...(m.error !== undefined ? { error: m.error as string } : {}),
    t: m.t, playing: m.playing, rate: m.rate,
    ...(m.duration !== undefined ? { duration: m.duration as number } : {}),
    ...(m.exact !== undefined ? { exact: m.exact as boolean } : {}),
    follow: m.follow as string | null, followOk: m.followOk, audio: m.audio,
    applied: m.applied as number | null, cause: m.cause as ViewerCause,
    ...(m.muted !== undefined ? { muted: m.muted as boolean } : {}),
    ...(m.mix !== undefined ? { mix: m.mix as number } : {}),
  };
}

/**
 * Whether a report comes from a viewer document other than the one that took the host's commands: `applied` null
 * once a report or direct command raised `fresh` (a document's `applied` never goes back), or `applied` past the
 * outstanding load or seek (the document took a later play, pause or follow but never that command: a reload
 * dropped it; ids rise and both channels are FIFO, and table iii folds a play, pause or follow sent during a load
 * or seek into its `pending` without moving `applied`). PAUSED and PLAYING are reached only through an
 * acknowledgement, so `fresh` > 0 there comes from a real `applied`. Amendment 2026-12-09 (round-2 review).
 */
export function fromNewDocument(state: SyncState, msg: ViewerState): boolean {
  if (msg.applied === null) return state.fresh > 0;
  return state.outstanding !== null && msg.applied > state.outstanding;
}

/** Whether a new document's report may come from the one that was sent the outstanding load or seek (`docFrom`). */
function sentToNewDocument(state: SyncState, msg: ViewerState): boolean {
  return msg.applied === null && state.outstanding !== null && state.docFrom !== null && state.outstanding >= state.docFrom;
}

/**
 * Whether the report's `t` is where the host's commands put the viewer: a report on the intent's demo, ready or
 * ended, from the document that took them (`applied` set, not a new document). Any other report's `t` is that
 * document's own clock (a reload's own load reports 0), used only while `resumeT` is unknown.
 */
function ownClock(state: SyncState, msg: ViewerState): boolean {
  return msg.applied !== null && !fromNewDocument(state, msg);
}
const onIntentDemo = (state: SyncState, msg: ViewerState) =>
  msg.demo === state.intent?.demo && (msg.phase === 'ready' || msg.phase === 'ended');

/**
 * The first matching rule wins (D7:709-715). Amendment 2026-12-09 (round-2 review): a `ready` or `ended` report
 * from a new document (`fromNewDocument`, outside CONN) is S-OTHER (a reload: load the intent) unless it may be
 * that document applying the outstanding command: `applied` null and the command sent after the host knew of
 * the document (`docFrom`). Then it stays an ordinary report, so a slow apply is not restarted every heartbeat.
 */
export function classify(state: SyncState, msg: ViewerState): ClassifiedKind {
  if (!state.intent || msg.demo !== state.intent.demo || msg.phase === 'idle') return 'S-OTHER';
  if (msg.phase === 'loading') return 'S-LOADING';
  if (msg.phase === 'failed') return 'S-FAILED';
  if (state.phase !== 'CONN' && fromNewDocument(state, msg) && !sentToNewDocument(state, msg)) return 'S-OTHER';
  if (msg.phase === 'ended') return 'S-ENDED';
  if (state.outstanding !== null && msg.applied === state.outstanding) return 'S-ACK';
  return 'S-READY';
}

/** Parse, classify and reduce one message that passed the dock's origin and source check. */
export function receive(state: SyncState, raw: unknown): Step {
  const msg = parseViewerState(raw);
  if (!msg) return reduce(state, { type: 'BAD_MESSAGE' });
  const effects: Effect[] = [];
  const known = state.phase !== 'OFF' && msg.mix !== undefined;
  const heard = hearMix(hearMute(known === state.mix.known ? state : { ...state, mix: { ...state.mix, known } }, msg, effects), msg, effects), report = sansMuteAck(state, msg);
  const step = reduce(heard, { type: classify(heard, report), msg: report });
  return effects.length ? { state: step.state, effects: [...effects, ...step.effects] } : step;
}

/**
 * The report without the acknowledgement of a mute sent after the outstanding load or seek, which says nothing about
 * that command (see the 2026-12-15 amendments): `applied` is what the document had acknowledged before, or null for a
 * new document, which has acknowledged nothing else.
 */
export function sansMuteAck(state: SyncState, msg: ViewerState): ViewerState {
  if (state.outstanding === null || msg.applied === null || !state.mute.since.includes(msg.applied)) return msg;
  return { ...msg, applied: state.docFrom === null ? state.fresh || null : null };
}

/** Take in a report's `muted` (the 2026-12-15 amendments). `msg.applied` is as the viewer sent it. */
function hearMute(from: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  const told = from.mute.id;
  if (from.phase === 'OFF' || msg.muted === undefined || told === null) return from;
  const state: SyncState = { ...from, mute: { ...from.mute, seen: msg.muted } }, { mute } = state;
  let next = state;
  if (mute.pending) {
    if (msg.applied === null || msg.applied < told) {
      // The viewer's own control, turned away from the preference since the document was told: newer than it.
      const own = mute.pending === 'told' && msg.cause === 'user' && from.mute.seen === mute.on && msg.muted !== mute.on;
      const covered = msg.applied !== null && mute.during !== null && msg.applied >= mute.during;
      if (!own && !covered) return state;
      // Covered, but perhaps still on its way: a changed preference is sent again and waits for its own id.
      if (!own && (mute.pending === 'changed' || msg.muted !== mute.on))
        return sendMute(state, effects, 'changed', state.outstanding !== null && msg.applied! < state.outstanding ? state.outstanding : null);
    }
    next = { ...state, mute: { ...mute, pending: null } };
  } else if (msg.applied === null) return state;
  if (msg.muted === mute.on) return next;
  if (msg.cause !== 'user') return sendMute(next, effects, 'changed');
  effects.push({ type: 'muted', muted: msg.muted });
  return { ...next, mute: { ...next.mute, on: msg.muted } };
}

/** Send the preference. Not through `send`: a mute moves neither `fresh` nor `dirty`. */
function sendMute(state: SyncState, effects: Effect[], pending: 'told' | 'changed', during = state.outstanding): SyncState {
  const id = state.nextId, { mute } = state;
  effects.push({ type: 'send', msg: { v: 1, type: 'mute', id, muted: mute.on } });
  return { ...state, nextId: id + 1, mute: { ...mute, id, pending, during, since: [...mute.since, id] } };
}

/** Send the balance, to a viewer that has one. Like a mute, it moves neither `fresh` nor `dirty`. */
function sendMix(state: SyncState, effects: Effect[]): SyncState {
  if (!state.mix.known) return state;
  const id = state.nextId;
  effects.push({ type: 'send', msg: { v: 1, type: 'mix', id, mix: state.mix.value } });
  return { ...state, nextId: id + 1, mix: { ...state.mix, id }, mute: { ...state.mute, since: [...state.mute.since, id] } };
}
function hearMix(state: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  const { value, id } = state.mix;
  if (msg.mix === undefined || msg.mix === value || state.mute.id === null) return state;
  return id === null || (msg.applied !== null && msg.applied >= id) ? sendMix(state, effects) : state;
}

/** A report from a document that has taken none of our commands: the next load or seek tells it the preference. */
function untold(state: SyncState, msg: ViewerState): SyncState {
  return state.mute.id !== null && (msg.applied === null || fromNewDocument(state, msg)) ? { ...state, mute: { ...state.mute, id: null, seen: null } } : state;
}

/** Stop's target is kept while the viewer rests there. */
function resting(state: SyncState, msg: ViewerState): number | null {
  return state.stopped === null || msg.playing || Math.abs(msg.t - state.stopped) > 1 ? null : state.stopped;
}

// --- helpers -----------------------------------------------------------------

const same = (state: SyncState): Step => ({ state, effects: [] });
/**
 * FAIL ignores the viewer, except that a playing viewer still stops LinePlayer: a page clip must not
 * play over it (the iframe stays mounted under Retry). Amendment 2026-12-09 (model check).
 */
const failed = (state: SyncState, msg: ViewerState): Step =>
  ({ state, effects: msg.playing ? [{ type: 'stopLinePlayer' }] : [] });
const impossible = (state: SyncState, event: SyncEvent): Step =>
  ({ state, effects: [{ type: 'impossible', phase: state.phase, event: event.type }] });

/** Arm the phase's watchdog (never while hidden). */
function arm(state: SyncState, effects: Effect[]): SyncState {
  const ms = TIMEOUT_MS[state.phase];
  const token = state.timer + 1;
  if (ms === undefined || state.hidden) { effects.push({ type: 'clearTimer' }); return { ...state, timer: token }; }
  effects.push({ type: 'timer', ms, token });
  return { ...state, timer: token };
}

function disarm(state: SyncState, effects: Effect[]): SyncState {
  effects.push({ type: 'clearTimer' });
  return { ...state, timer: state.timer + 1 };
}

/** Enter `phase`, arming its watchdog. */
function go(state: SyncState, phase: Phase, effects: Effect[]): SyncState {
  return arm({ ...state, phase, queued: phase === 'LOST' ? state.queued : false }, effects);
}

function displayOf(msg: ViewerState): Display {
  return { demo: msg.demo, t: msg.t, playing: msg.playing, rate: msg.rate, duration: msg.duration ?? null,
    follow: msg.follow, followOk: msg.followOk, ended: msg.phase === 'ended', pct: msg.pct ?? null, audio: msg.audio };
}

/**
 * Record the viewer's report. When it starts playing, LinePlayer stops (never double audio). `fresh`
 * rises to the report's `applied` (a document's `applied` never goes back), so a later report with
 * `applied` null comes from a new document (a reload) even before the first acknowledgement.
 */
function observe(state: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  if (msg.playing && !state.display?.playing) effects.push({ type: 'stopLinePlayer' });
  // A reloaded (or remounted) document's own load reports t 0 before it takes ours: it must not overwrite where
  // the viewer was (`ownClock`). Any report of the document that took our commands does, stale or not (its time
  // is real, e.g. a scrub before it took a later pause).
  const onDemo = onIntentDemo(state, msg) && (ownClock(state, msg) || state.resumeT === null);
  return { ...state, display: displayOf(msg), resumeT: onDemo ? msg.t : state.resumeT,
    fresh: Math.max(state.fresh, msg.applied ?? 0), docFrom: ownClock(state, msg) ? null : state.docFrom };
}

/**
 * The time to send when no target is pending: the viewer's clock, if it is on this demo and the report comes from
 * the document that took our commands (`ownClock`); else where it last was (`resumeT`), or, unknown, the
 * report's own clock.
 */
function hereT(state: SyncState, msg?: ViewerState): number | undefined {
  if (msg && onIntentDemo(state, msg) && (ownClock(state, msg) || state.resumeT === null)) return msg.t;
  return state.resumeT ?? undefined;
}

/** Send a command; a command that can make the viewer play is preceded by stopLinePlayer. */
function send(state: SyncState, effects: Effect[], build: (id: number) => Command, resend = false): SyncState {
  const msg = build(state.nextId);
  const plays = msg.type === 'play' || ((msg.type === 'load' || msg.type === 'seek') && msg.play === true);
  if (plays && !effects.some(effect => effect.type === 'stopLinePlayer')) effects.push({ type: 'stopLinePlayer' });
  effects.push({ type: 'send', msg });
  // A play, pause or follow sent with nothing outstanding lands on a settled viewer: later reports must
  // reach it. Sent while a load or seek is outstanding, it may be folded into that command or land after
  // its acknowledgement: the settle sends the play state and follow again (`dirty`).
  const direct = msg.type !== 'load' && msg.type !== 'seek';
  const next = { ...state, nextId: state.nextId + 1,
    fresh: direct && state.outstanding === null ? msg.id : state.fresh,
    dirty: state.dirty || (direct && state.outstanding !== null) };
  if (msg.type === 'load' || msg.type === 'seek') {
    const asked: SyncState = { ...next, outstanding: msg.id, sentT: msg.t ?? null, dirty: false, waits: resend ? state.waits : 0,
      mute: { ...next.mute, since: [] } };
    return asked.mute.id === null ? sendMix(sendMute(asked, effects, state.mute.pending ?? 'told'), effects) : asked;
  }
  return next;
}

function sendLoad(state: SyncState, effects: Effect[], msg?: ViewerState): SyncState {
  const intent = state.intent!;
  const t = intent.t ?? hereT(state, msg);
  return send(state, effects, id => ({ v: 1, type: 'load', id, demo: intent.demo,
    ...(t !== undefined ? { t } : {}), play: intent.playing, follow: intent.follow }));
}

function sendSeek(state: SyncState, effects: Effect[], msg?: ViewerState, resend = false): SyncState {
  const intent = state.intent!;
  // A resend goes back to the outstanding command's own target when no newer one is pending.
  const t = intent.t ?? (resend ? state.sentT ?? undefined : undefined) ?? hereT(state, msg) ?? 0;
  return send(state, effects, id => ({ v: 1, type: 'seek', id, t, play: intent.playing, follow: intent.follow }), resend);
}

const withIntent = (state: SyncState, change: Partial<Intent>): SyncState =>
  ({ ...state, intent: { ...state.intent!, ...change } });

/**
 * Settle in PLAYING or PAUSED after an acknowledgement, sending what still differs from intent, and the
 * play state and follow whatever the report says when they changed while the command was outstanding
 * (`dirty`).
 */
function settle(state: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  const dirty = state.dirty;
  let next: SyncState = { ...state, outstanding: null, sentT: null, dirty: false };
  const intent = next.intent!;
  if (msg.playing !== intent.playing || dirty)
    next = send(next, effects, id => intent.playing ? { v: 1, type: 'play', id } : { v: 1, type: 'pause', id });
  if (msg.follow !== intent.follow || dirty)
    next = send(next, effects, id => ({ v: 1, type: 'follow', id, steamId64: intent.follow }));
  return go(next, intent.playing ? 'PLAYING' : 'PAUSED', effects);
}

/**
 * The acknowledged command's target is applied: drop it unless a newer one replaced it. Later reports
 * must reach the acknowledgement to count as fresh.
 */
function applied(state: SyncState, msg: ViewerState): SyncState {
  const intent = state.intent!;
  const next = { ...state, fresh: Math.max(state.fresh, msg.applied ?? 0) };
  return intent.t !== null && state.sentT === intent.t ? withIntent(next, { t: null }) : next;
}

/**
 * Whether a report reflects every command the host has sent (`applied` reached `fresh`). A stale report
 * (sent before the viewer took in a play, pause or follow, or by a reloaded document) only updates the
 * display: taking its play state or follow into the intent would undo the user's command.
 */
function isFresh(state: SyncState, msg: ViewerState): boolean {
  return msg.applied === null ? state.fresh === 0 : msg.applied >= state.fresh;
}

/**
 * Take the viewer's reported play state into the intent and the phase. Never PLAYING
 * while the page is hidden: a playing viewer is told to pause and the host stays PAUSED.
 */
function adopt(state: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  if (msg.playing && state.hidden) {
    const next = send(withIntent(state, { playing: false }), effects, id => ({ v: 1, type: 'pause', id }));
    return go({ ...next, stopped: null }, 'PAUSED', effects);
  }
  return go(withIntent({ ...state, stopped: resting(state, msg) }, { playing: msg.playing }), msg.playing ? 'PLAYING' : 'PAUSED', effects);
}

/**
 * After LOST with nothing outstanding (it went LOST from PAUSED or PLAYING). A queued target (a line or word
 * click, Play from the end) is replayed as `seek`: its time is the click's, nothing comes from the report. A
 * stale report does nothing else: it keeps LOST and its running watchdog. On a fresh report, a queued Play,
 * Pause, Unfollow or hide (no target) is settled with direct commands, which carry no time, so the viewer's
 * clock and its own user's scrubs stand (amendment 2026-12-09, round 3: it was replayed as `seek(t = hereT)`,
 * even on a stale report, moving the viewer back to that report's time); with nothing queued, the fresh report's
 * clock, play state and follow are adopted (sending nothing unless hidden).
 */
function recover(state: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  if (state.queued && state.intent!.t !== null) return go(sendSeek({ ...state, queued: false }, effects, msg), 'SEEK', effects);
  // Stay LOST until the viewer has taken in the commands; the watchdog is not re-armed, so a viewer that never
  // does ends in FAIL (Retry) rather than LOST for ever (amendment 2026-12-09, round-2 review).
  if (!isFresh(state, msg)) return state;
  // The play state and follow are sent whatever the report says (`dirty`): the click is newer than the report.
  if (state.queued) return settle({ ...state, queued: false, dirty: true }, msg, effects);
  if (msg.playing && !effects.some(effect => effect.type === 'stopLinePlayer')) effects.push({ type: 'stopLinePlayer' });
  return adopt(withIntent({ ...state, outstanding: null, sentT: null, queued: false }, { t: null, follow: msg.follow }), msg, effects);
}

/**
 * LOST with a seek still unacknowledged (it went LOST from SEEK), or LOAD on a ready report, on a report that
 * does not acknowledge it: never adopt. A newer target clicked meanwhile is sent; otherwise the host goes back
 * to waiting in SEEK, and the acknowledgement settles every change made since (play, pause, follow) as SEEK x
 * S-ACK does. The command is sent again (`seek`, new id) after SEEK watchdogs (`waits`) with exponential backoff:
 * after 1, 3, 7, 15, ... when the report comes from a document that has taken none of the commands (`applied`
 * null: a reload may have dropped it where no report can show it, before any acknowledgement or on a second
 * reload before the first new document acknowledged anything), and after 2, 4, 8, ... otherwise (that document
 * receives it in order, and a reload would show as `applied` null; this only bounds the wait). Amendment
 * 2026-12-09 (round-2 review).
 */
function awaitSeek(state: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  const intent = state.intent!;
  const next = { ...state, queued: false };
  if (intent.t !== null && intent.t !== state.sentT) return go(sendSeek(next, effects, msg), 'SEEK', effects);
  const due = state.waits + (msg.applied === null ? 1 : 0);
  if (state.phase === 'LOST' && due >= 2 && (due & (due - 1)) === 0) return go(sendSeek(untold(next, msg), effects, msg, true), 'SEEK', effects);
  return go(next, 'SEEK', effects);
}

const sameDemo = (state: SyncState, demo: string) => state.intent !== null && state.intent.demo === demo;

// --- the table ---------------------------------------------------------------

export function reduce(state: SyncState, event: SyncEvent): Step {
  const phase = state.phase;
  const effects: Effect[] = [];
  const done = (next: SyncState): Step => ({ state: next, effects });

  switch (event.type) {
    case 'ENTER':
    case 'RETRY': {
      const watchable = event.type === 'RETRY' || event.watchable;
      if (!watchable) return phase === 'OFF' ? same(state) : impossible(state, event);
      if (event.type === 'RETRY' && !state.intent) return impossible(state, event);
      if (phase === 'OFF') {
        if (event.type !== 'ENTER') return impossible(state, event);
        effects.push({ type: 'stopHostPlayers' }, { type: 'fetchIndex' }, { type: 'mount' });
        const next: SyncState = { ...initialSyncState(), timer: state.timer, hidden: state.hidden,
          mount: state.mount + 1, intent: { demo: event.demo, t: null, playing: false, follow: null }, docFrom: 1,
          mute: { ...initialSyncState().mute, on: state.mute.on }, mix: { value: state.mix.value, known: false, id: null } };
        return done(go(next, 'CONN', effects));
      }
      if (phase === 'LOST' || phase === 'FAIL') {
        effects.push({ type: 'remount' });
        return done(go({ ...state, mount: state.mount + 1, outstanding: null, sentT: null, display: null, docFrom: state.nextId,
          mute: { ...state.mute, id: null, seen: null, since: [] } }, 'CONN', effects));
      }
      return same(state);
    }

    case 'S-OTHER': {
      if (phase === 'OFF') return impossible(state, event);
      if (phase === 'FAIL') return same(state);
      // Resume where the viewer last was (a reload). A new document seen in a ready or ended report receives
      // this load and everything after it (`docFrom`).
      const reload = fromNewDocument(state, event.msg) && (event.msg.phase === 'ready' || event.msg.phase === 'ended');
      const observed = observe(state, event.msg, effects);
      const next = { ...sendLoad(untold(observed, event.msg), effects, event.msg), docFrom: reload ? observed.docFrom ?? observed.nextId : observed.docFrom };
      return done(phase === 'LOAD' ? next : go(next, 'LOAD', effects));
    }

    case 'S-LOADING': {
      if (phase === 'OFF') return impossible(state, event);
      if (phase === 'FAIL') return same(state);
      const pct = event.msg.pct ?? null;
      const before = state.display?.pct ?? null;
      // A new document receives this load and everything after it (`docFrom`), as in S-OTHER.
      const docFrom = fromNewDocument(state, event.msg) ? state.docFrom ?? state.nextId : state.docFrom;
      const reload = () => observe({ ...sendLoad(untold(state, event.msg), effects, event.msg), docFrom }, event.msg, effects);
      if (phase === 'LOAD') {
        // An advance in `pct` restarts the 60 s watchdog. Any other report (the first since LOAD began, a
        // `pct` not above the last, or one from a document that was not sent the outstanding load) may be a load
        // the viewer started on its own after a reload dropped ours: send `load` again, which a loading viewer
        // takes as `pending` without restarting.
        if (pct !== null && before !== null && pct > before && (!fromNewDocument(state, event.msg) || sentToNewDocument(state, event.msg))) return done(arm(observe(state, event.msg, effects), effects));
        // A report our own command caused: the document has taken the load sent before it. Answering would never end,
        // since the viewer reports a mute at once (2026-12-15). Its `pct` is not kept: the next report is compared as before.
        if (event.msg.cause === 'cmd') return done(state);
        return done(reload());
      }
      // The viewer is (re)loading on its own (the iframe URL, or a reload): send `load`
      // so the load has an id to acknowledge; table iii takes it as `pending`.
      return done(go(reload(), 'LOAD', effects));
    }

    case 'S-FAILED': {
      if (phase === 'OFF') return impossible(state, event);
      if (phase === 'FAIL') return same(state);
      const next = observe(state, event.msg, effects);
      return done(disarm({ ...next, phase: 'FAIL', outstanding: null, sentT: null, queued: false }, effects));
    }

    case 'S-ACK': {
      const msg = event.msg;
      if (phase === 'FAIL') return failed(state, msg);
      if (phase !== 'LOAD' && phase !== 'SEEK' && phase !== 'LOST') return impossible(state, event);
      let next = applied(observe(state, msg, effects), msg);
      if ((phase === 'LOAD' || phase === 'LOST') && next.intent!.t !== null) {
        next = sendSeek({ ...next, outstanding: null }, effects, msg);
        return done(go(next, 'SEEK', effects));
      }
      return done(settle(next, msg, effects));
    }

    case 'S-READY': {
      const msg = event.msg;
      if (phase === 'OFF') return impossible(state, event);
      if (phase === 'FAIL') return failed(state, msg);
      let next = observe(state, msg, effects);
      switch (phase) {
        case 'CONN': return done(go(sendSeek(next, effects, msg), 'SEEK', effects));
        // LOAD: a viewer ready on the demo applies the load as a seek (table iii M1): wait as in SEEK.
        case 'LOAD': return done(awaitSeek(next, msg, effects));
        case 'SEEK': return done(next); // awaiting the acknowledgement
        case 'LOST': return done(next.outstanding !== null ? awaitSeek(next, msg, effects) : recover(next, msg, effects));
        default: { // PAUSED, PLAYING: a fresh report's play state and follow; a user's time
          if (!isFresh(next, msg)) return done(arm(next, effects));
          next = withIntent(next, msg.cause === 'user' ? { t: null, follow: msg.follow } : { follow: msg.follow });
          return done(adopt(next, msg, effects));
        }
      }
    }

    case 'S-ENDED': {
      const msg = event.msg;
      if (phase === 'OFF') return impossible(state, event);
      if (phase === 'FAIL') return same(state);
      let next = observe(state, msg, effects);
      switch (phase) {
        case 'CONN': return done(go(sendSeek(next, effects, msg), 'SEEK', effects));
        case 'LOAD': case 'SEEK': case 'LOST': {
          if (phase === 'LOST' && state.outstanding === null) return done(endedLost(state, next, msg, effects));
          // The command landed at or past the end only if this report acknowledges it; an earlier
          // `ended` report (Play from the end, a line click) keeps waiting, in SEEK when it was LOST or LOAD.
          if (msg.applied === null || msg.applied !== state.outstanding)
            return done(phase === 'SEEK' ? next : awaitSeek(next, msg, effects));
          next = applied(next, msg);
          if (next.intent!.t !== null) return done(go(sendSeek({ ...next, outstanding: null }, effects, msg), 'SEEK', effects));
          // Paused at the end; a follow change made meanwhile is still sent.
          return done(settle(withIntent(next, { playing: false }), msg, effects));
        }
        default: // PAUSED, PLAYING: a fresh report: paused at the end, never load another demo, its follow
          // A stale `ended` (sent before the viewer took a later play, e.g. the settle's after a seek that landed
          // near the end) only updates the display, as a stale S-READY: the play restarts the viewer from tick 1
          // (table iii M3), so going PAUSED would leave the host paused over a playing viewer, and the next word
          // click would pause it. Amendment 2026-12-09 (round-2 soak).
          if (!isFresh(next, msg)) return done(arm(next, effects));
          next = withIntent({ ...next, outstanding: null, sentT: null, stopped: resting(next, msg) }, { playing: false, follow: msg.follow });
          return done(go(next, 'PAUSED', effects));
      }
    }

    case 'PLAY':
    case 'PAUSE': {
      const play = event.type === 'PLAY';
      if (phase === 'OFF') return { state, effects: [{ type: 'classic' }] };
      if (play && state.stopped !== null) return reduce({ ...state, stopped: null }, event);
      if (phase === 'PAUSED') {
        // The viewer may still be playing (a report not yet taken in): tell it again.
        if (!play) return state.display?.playing ? done(send(state, effects, id => ({ v: 1, type: 'pause', id }))) : same(state);
        let next = withIntent(state, { playing: true });
        if (state.display?.ended) {
          next = withIntent(next, { t: 0 });
          return done(go(sendSeek(next, effects), 'SEEK', effects));
        }
        next = send(next, effects, id => ({ v: 1, type: 'play', id }));
        return done(go(next, 'PLAYING', effects));
      }
      if (phase === 'PLAYING') {
        if (play) return same(state);
        const next = send(withIntent(state, { playing: false }), effects, id => ({ v: 1, type: 'pause', id }));
        return done(go(next, 'PAUSED', effects));
      }
      const next = { ...withIntent(state, { playing: play }), dirty: true };
      return done(phase === 'LOST' ? { ...next, queued: true } : next);
    }

    case 'SEEK': {
      if (phase === 'OFF') return { state, effects: [{ type: 'classic' }] };
      if (!sameDemo(state, event.demo)) return otherDemo(state, event.demo, event.t, event.follow, event.line);
      const change: Partial<Intent> = { t: Math.max(0, event.t) };
      if (event.follow !== undefined) change.follow = event.follow;
      if (event.line) change.playing = true;
      else if (phase === 'PAUSED') change.playing = false;
      else if (phase === 'PLAYING') change.playing = true;
      const next = withIntent({ ...state, stopped: null }, change);
      switch (phase) {
        case 'PAUSED': case 'PLAYING': case 'SEEK':
          return done(go(sendSeek(next, effects), 'SEEK', effects));
        case 'LOST': return done({ ...next, queued: true });
        default: return done(next); // CONN, LOAD, FAIL: int (latest wins)
      }
    }

    case 'STOP': {
      if (phase === 'OFF') return { state, effects: [{ type: 'classic' }] };
      const t = Math.max(0, event.t);
      const next = withIntent({ ...state, stopped: t }, { t, playing: false, ...(event.follow !== undefined ? { follow: event.follow } : {}) });
      switch (phase) {
        case 'PAUSED': case 'PLAYING': case 'SEEK': return done(go(sendSeek(next, effects), 'SEEK', effects));
        case 'LOST': return done({ ...next, queued: true });
        default: return done(next); // CONN, LOAD, FAIL: int (latest wins)
      }
    }

    case 'MUTE': {
      if (event.muted === state.mute.on) return same(state);
      const next = { ...state, mute: { ...state.mute, on: event.muted } };
      // Not told yet (OFF, CONN): the first load or seek carries the preference along.
      return done(state.mute.id === null ? next : sendMute(next, effects, 'changed'));
    }

    case 'MIX': {
      if (event.mix === state.mix.value) return same(state);
      const next = { ...state, mix: { ...state.mix, value: event.mix } };
      return done(state.mute.id === null ? next : sendMix(next, effects));
    }

    case 'UNTIMED': {
      if (phase === 'OFF') return { state, effects: [{ type: 'classic' }] };
      if (phase === 'FAIL') return same(state);
      if (!sameDemo(state, event.demo)) return otherDemo(state, event.demo, null, undefined, false);
      let next = withIntent(state, { playing: false });
      // Pause the viewer first, then play the one clip on the page: no auto-advance, no follow.
      if (phase === 'PAUSED' || phase === 'PLAYING' || phase === 'SEEK' || phase === 'LOAD' || phase === 'LOST')
        next = send(next, effects, id => ({ v: 1, type: 'pause', id }));
      effects.push({ type: 'playClip', clipId: event.clipId });
      if (phase === 'PLAYING') return done(go(next, 'PAUSED', effects));
      if (phase === 'LOST') return done({ ...next, queued: true });
      return done(next);
    }

    case 'FOLLOW': {
      if (event.steamId !== null && !STEAM_ID64.test(event.steamId)) return same(state);
      if (phase === 'OFF') return same(state);
      const next = withIntent(state, { follow: event.steamId });
      if (phase === 'PAUSED' || phase === 'PLAYING')
        return done(send(next, effects, id => ({ v: 1, type: 'follow', id, steamId64: event.steamId })));
      return done(phase === 'LOST' ? { ...next, queued: true, dirty: true } : { ...next, dirty: true });
    }

    case 'TIMEOUT': {
      if (phase === 'OFF') return impossible(state, event);
      if (phase === 'FAIL' || event.token !== state.timer) return same(state); // stale or ignored
      switch (phase) {
        case 'CONN': case 'LOAD': case 'LOST':
          return done(disarm({ ...state, phase: 'FAIL', outstanding: null, sentT: null, queued: false }, effects));
        default: // PAUSED, PLAYING, SEEK; SEEK counts the watchdogs its command has outlived (`waits`)
          return done(go({ ...state, queued: false, waits: phase === 'SEEK' ? state.waits + 1 : state.waits }, 'LOST', effects));
      }
    }

    case 'HIDDEN': {
      if (phase === 'OFF' || phase === 'FAIL') return same({ ...state, hidden: true });
      // Timers stop, and nothing plays in a hidden tab: the intent becomes paused in
      // every phase (never auto-resume), and a viewer that has a demo is told so even when
      // it last reported paused (its user may have pressed play in a report not yet taken in).
      const wasPlaying = state.intent!.playing || state.display?.playing === true;
      let next = withIntent(disarm({ ...state, hidden: true }, effects), { playing: false });
      if (phase === 'PLAYING') {
        next = send(next, effects, id => ({ v: 1, type: 'pause', id }));
        return done({ ...next, phase: 'PAUSED' });
      }
      if (phase === 'LOAD' || phase === 'SEEK' || phase === 'LOST' || phase === 'PAUSED')
        next = send(next, effects, id => ({ v: 1, type: 'pause', id }));
      return done(phase === 'LOST' && wasPlaying ? { ...next, queued: true } : next);
    }

    case 'VISIBLE': {
      if (phase === 'OFF' || phase === 'FAIL') return same({ ...state, hidden: false });
      // PLAYING is never left hidden (HIDDEN pauses, adopt refuses); arm its watchdog anyway.
      if (phase === 'PLAYING') effects.push({ type: 'impossible', phase, event: event.type });
      return done(arm({ ...state, hidden: false }, effects));
    }

    case 'BAD_MESSAGE':
      return phase === 'OFF' ? same(state) : same({ ...state, bad: state.bad + 1 });

    case 'DATA_REFETCHED':
      if (phase === 'PAUSED' || phase === 'PLAYING') return { state, effects: [{ type: 'fetchIndex' }] };
      return same(state);

    case 'LEAVE': {
      if (phase === 'OFF') return same(state);
      effects.push({ type: 'clearTimer' }, { type: 'unmount' });
      return done({ ...initialSyncState(), timer: state.timer + 1, hidden: state.hidden, mount: state.mount, bad: 0,
        mute: { ...initialSyncState().mute, on: state.mute.on }, mix: { value: state.mix.value, known: false, id: null } });
    }
  }
}

/**
 * S-ENDED in LOST with nothing outstanding. A click made while LOST is replayed, as in S-READY and S-ACK
 * (7.4, D7): a queued target on any report (`recover`). Everything else needs a fresh report; a stale one keeps
 * LOST without re-arming, as S-READY does (amendment 2026-12-09, round 3: a stale `ended` was adopted, or
 * replayed in place at its time). With no target: a Play clicked when the viewer was already at the end is Play
 * from the end, seek(0, play), as PAUSED x PLAY; anything else (the demo ended while LOST) is settled at the
 * end, paused, with direct commands (`recover`). Nothing queued: adopt PAUSED at the end.
 */
function endedLost(state: SyncState, observed: SyncState, msg: ViewerState, effects: Effect[]): SyncState {
  let next = observed;
  if (next.queued && next.intent!.t !== null) return recover(next, msg, effects);
  if (!isFresh(next, msg)) return next;
  if (next.queued) {
    if (next.intent!.t === null)
      next = withIntent(next, state.display?.ended && next.intent!.playing ? { t: 0 } : { playing: false });
    return recover(next, msg, effects);
  }
  next = withIntent(next, { t: null, playing: false });
  return go({ ...next, outstanding: null, sentT: null }, 'PAUSED', effects);
}

/** Row "line from another demo". */
function otherDemo(state: SyncState, demo: string, t: number | null, follow: string | null | undefined, line: boolean): Step {
  const effects: Effect[] = [];
  const intent: Intent = { demo, t: t === null ? null : Math.max(0, t), playing: line,
    follow: follow === undefined ? null : follow };
  const next: SyncState = { ...state, intent, display: null, resumeT: null, stopped: null };
  switch (state.phase) {
    case 'CONN': return { state: next, effects };
    case 'LOST': return { state: { ...next, queued: true }, effects };
    case 'LOAD': return { state: sendLoad(next, effects), effects };
    default: { // PAUSED, PLAYING, SEEK, FAIL
      const loaded = sendLoad(next, effects);
      return { state: go(loaded, 'LOAD', effects), effects };
    }
  }
}

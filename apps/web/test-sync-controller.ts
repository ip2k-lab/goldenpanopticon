// Host SyncController (item-3 design, table iv): one named case per cell
// (state x event), then traces, invariants and the message parser.
// Synthetic identifiers only: SteamID64s are built from the 76561197960265728
// base with non-zero low bits, as strings; demo ids are repeated hex.
import assert from 'node:assert/strict';
import {
  PHASES, classify, initialSyncState, parseViewerState, receive, reduce, watchEmbedUrl, watchableDemo,
  type Display, type Effect, type Phase, type Step, type SyncEvent, type SyncState, type ViewerState,
} from './src/sync-controller.ts';
import { SyncDriver } from './src/sync-driver.ts';
import { watchHref } from './src/watch-link.ts';

const BASE = 76561197960265728n;
const A = (BASE + 1001n).toString();
const B = (BASE + 2002n).toString();
const DEMO = 'ab'.repeat(32), OTHER = 'cd'.repeat(32);

function disp(over: Partial<Display> = {}): Display {
  return { demo: DEMO, t: 30, playing: false, rate: 1, duration: 100, follow: null, followOk: false, ended: false, pct: null, audio: 'on', ...over };
}
/**
 * A representative state in each phase: LOAD and SEEK await command 7; LOST came from SEEK (command 7 is
 * still outstanding; `lostIdle` is LOST from PAUSED or PLAYING, nothing outstanding).
 */
function make(phase: Phase, over: Partial<SyncState> = {}): SyncState {
  const base = initialSyncState();
  if (phase === 'OFF') return { ...base, mount: 1, timer: 5, ...over };
  const playing = phase === 'PLAYING';
  const pendingSeek = phase === 'SEEK' || phase === 'LOST';
  return {
    ...base, phase, mount: 1, timer: 5, nextId: 10,
    outstanding: phase === 'LOAD' || pendingSeek ? 7 : null, sentT: pendingSeek ? 12 : null,
    intent: { demo: DEMO, t: pendingSeek ? 12 : null, playing, follow: null },
    display: ['PAUSED', 'PLAYING', 'SEEK', 'LOST'].includes(phase) ? disp({ playing }) : null,
    resumeT: ['PAUSED', 'PLAYING', 'SEEK', 'LOST'].includes(phase) ? 30 : null,
    // The document has been told the mute preference, except in CONN (nothing is sent before the first report).
    mute: { on: false, id: phase === 'CONN' ? null : 1, pending: null, during: null, seen: null, since: [] },
    ...over,
  };
}
/** LOST from PAUSED or PLAYING: nothing outstanding. */
const lostIdle = (over: Partial<SyncState> = {}) =>
  make('LOST', { outstanding: null, sentT: null, intent: { demo: DEMO, t: null, playing: false, follow: null }, ...over });
function st(over: Partial<ViewerState> = {}): ViewerState {
  return { v: 1, type: 'state', demo: DEMO, phase: 'ready', t: 20, playing: false, rate: 1, duration: 100,
    follow: null, followOk: false, audio: 'on', applied: null, cause: 'clock', ...over };
}
const fx = (effects: Effect[]) => effects.map(e => e.type === 'send' ? 'send:' + e.msg.type : e.type);
/** What was sent, without mutes and balances: they are outside the phases and have their own section below. */
const sent = (step: Step) => step.effects.flatMap(e => e.type === 'send' && e.msg.type !== 'mute' && e.msg.type !== 'mix' ? [e.msg] : []);
const mutes = (step: Step) => step.effects.flatMap(e => e.type === 'send' && e.msg.type === 'mute' ? [e.msg] : []);

const mixes = (step: Step) => step.effects.flatMap(e => e.type === 'send' && e.msg.type === 'mix' ? [e.msg] : []);

type Row = typeof ROWS[number];
const ROWS = ['ENTER/Retry', 'ENTER non-watchable', 'S-OTHER', 'S-LOADING', 'S-FAILED', 'S-ACK', 'S-READY', 'S-ENDED',
  'user PLAY', 'user PAUSE', 'SEEK timed same demo', 'untimed line same demo', 'line from another demo', 'follow changed',
  'user STOP', 'mute changed', 'balance changed', 'timeout', 'page hidden', 'page visible', 'bad origin or source', 'screenplay data refetched', 'ACK exact:false', 'LEAVE'] as const;

const EVENTS: Record<Row, (s: SyncState) => SyncEvent> = {
  'ENTER/Retry': () => ({ type: 'ENTER', demo: DEMO, watchable: true }),
  'ENTER non-watchable': () => ({ type: 'ENTER', demo: DEMO, watchable: false }),
  'S-OTHER': () => ({ type: 'S-OTHER', msg: st({ phase: 'idle', demo: null, t: 0 }) }),
  'S-LOADING': () => ({ type: 'S-LOADING', msg: st({ phase: 'loading', pct: 10, t: 0 }) }),
  'S-FAILED': () => ({ type: 'S-FAILED', msg: st({ phase: 'failed', error: 'network' }) }),
  'S-ACK': () => ({ type: 'S-ACK', msg: st({ applied: 7, cause: 'cmd' }) }),
  'S-READY': s => ({ type: 'S-READY', msg: st({ playing: s.phase === 'PLAYING' }) }),
  'S-ENDED': () => ({ type: 'S-ENDED', msg: st({ phase: 'ended', t: 100 }) }),
  'user PLAY': () => ({ type: 'PLAY' }),
  'user PAUSE': () => ({ type: 'PAUSE' }),
  'SEEK timed same demo': () => ({ type: 'SEEK', demo: DEMO, t: 41, follow: A, line: true }),
  'untimed line same demo': () => ({ type: 'UNTIMED', demo: DEMO, clipId: 'clip-untimed' }),
  'line from another demo': () => ({ type: 'SEEK', demo: OTHER, t: 5, follow: B, line: true }),
  'follow changed': () => ({ type: 'FOLLOW', steamId: A }),
  'user STOP': () => ({ type: 'STOP', t: 41, follow: A }),
  'mute changed': () => ({ type: 'MUTE', muted: true }),
  'balance changed': () => ({ type: 'MIX', mix: 2 }),
  'timeout': s => ({ type: 'TIMEOUT', token: s.timer }),
  'page hidden': () => ({ type: 'HIDDEN' }),
  'page visible': () => ({ type: 'VISIBLE' }),
  'bad origin or source': () => ({ type: 'BAD_MESSAGE' }),
  'screenplay data refetched': () => ({ type: 'DATA_REFETCHED' }),
  'ACK exact:false': () => ({ type: 'S-ACK', msg: st({ applied: 7, cause: 'cmd', exact: false }) }),
  'LEAVE': () => ({ type: 'LEAVE' }),
};

type Cell = { to?: Phase; fx?: string[]; kind?: 'x' | 'ign' | 'int'; from?: Partial<SyncState>; check?: (out: Step, before: SyncState) => void };
const X: Cell = { kind: 'x' }, IGN: Cell = { kind: 'ign' };
const int = (check: (out: Step, before: SyncState) => void): Cell => ({ kind: 'int', check });
/** An `int` cell whose intent was playing before the event. */
const playingInt = (check: (out: Step, before: SyncState) => void): Cell =>
  ({ kind: 'int', from: { intent: { demo: DEMO, t: null, playing: true, follow: null } }, check });
const intent = (out: Step) => out.state.intent!;
const lastSend = (out: Step) => sent(out).at(-1)!;
const stopInt = (o: Step, _b: SyncState) => {
  assert.deepEqual(intent(o), { demo: DEMO, t: 41, playing: false, follow: A }); assert.equal(o.state.stopped, 41);
};
const stopSeek = (o: Step, b: SyncState) => {
  stopInt(o, b); assert.deepEqual(lastSend(o), { v: 1, type: 'seek', id: 10, t: 41, play: false, follow: A });
};

const TABLE: Record<Row, Record<Phase, Cell>> = {
  'ENTER/Retry': {
    OFF: { to: 'CONN', fx: ['stopHostPlayers', 'fetchIndex', 'mount', 'timer'], check: (o, b) => {
      assert.equal(o.state.mount, b.mount + 1); assert.deepEqual(intent(o), { demo: DEMO, t: null, playing: false, follow: null });
      assert.deepEqual(o.effects.at(-1), { type: 'timer', ms: 5000, token: o.state.timer }); } },
    CONN: IGN, LOAD: IGN, PAUSED: IGN, PLAYING: IGN, SEEK: IGN,
    LOST: { to: 'CONN', fx: ['remount', 'timer'], check: (o, b) => { assert.equal(o.state.mount, b.mount + 1); assert.deepEqual(intent(o), b.intent); } },
    FAIL: { to: 'CONN', fx: ['remount', 'timer'], check: (o, b) => assert.equal(o.state.mount, b.mount + 1) },
  },
  'ENTER non-watchable': {
    OFF: { to: 'OFF', fx: [], check: (o, b) => assert.equal(o.state, b) },
    CONN: X, LOAD: X, PAUSED: X, PLAYING: X, SEEK: X, LOST: X, FAIL: X,
  },
  // These two reports come from a document that has taken nothing (`applied` null): it is told the mute preference too.
  'S-OTHER': {
    OFF: X,
    CONN: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'], check: o => assert.deepEqual(lastSend(o), { v: 1, type: 'load', id: 10, demo: DEMO, play: false, follow: null }) },
    LOAD: { to: 'LOAD', fx: ['send:load', 'send:mute'], check: o => assert.equal(o.state.outstanding, 10) },
    PAUSED: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'], check: o => assert.equal((lastSend(o) as { t?: number }).t, 30, 'a reloaded viewer resumes where it was') },
    PLAYING: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load', 'send:mute', 'timer'], check: o => assert.equal((lastSend(o) as { play?: boolean }).play, true) },
    SEEK: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'], check: o => assert.equal((lastSend(o) as { t?: number }).t, 12) },
    LOST: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'] },
    FAIL: IGN,
  },
  'S-LOADING': {
    OFF: X,
    CONN: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'], check: o => assert.equal(o.state.outstanding, 10, 'the self-started load gets an id to acknowledge') },
    // An advance in `pct` restarts the watchdog; anything else resends `load` (below, "LOAD + S-LOADING").
    LOAD: { from: { display: { ...disp({ playing: false }), pct: 5 } }, to: 'LOAD', fx: ['timer'],
      check: o => assert.deepEqual(o.effects[0], { type: 'timer', ms: 60_000, token: o.state.timer }) },
    PAUSED: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'] },
    PLAYING: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load', 'send:mute', 'timer'] },
    SEEK: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'] },
    LOST: { to: 'LOAD', fx: ['send:load', 'send:mute', 'timer'] },
    FAIL: IGN,
  },
  'S-FAILED': {
    OFF: X,
    CONN: { to: 'FAIL', fx: ['clearTimer'] }, LOAD: { to: 'FAIL', fx: ['clearTimer'] }, PAUSED: { to: 'FAIL', fx: ['clearTimer'] },
    PLAYING: { to: 'FAIL', fx: ['clearTimer'] }, SEEK: { to: 'FAIL', fx: ['clearTimer'], check: o => assert.equal(o.state.outstanding, null) },
    LOST: { to: 'FAIL', fx: ['clearTimer'] }, FAIL: IGN,
  },
  'S-ACK': {
    OFF: X, CONN: X,
    LOAD: { to: 'PAUSED', fx: ['timer'], check: o => { assert.equal(o.state.outstanding, null); assert.equal(intent(o).t, null); } },
    PAUSED: X, PLAYING: X,
    SEEK: { to: 'PAUSED', fx: ['timer'], check: o => { assert.equal(intent(o).t, null, 'the applied target is dropped'); assert.equal(o.state.outstanding, null); } },
    // LOST from SEEK: the outstanding seek's acknowledgement settles as SEEK x S-ACK (amendment 2026-12-09, model check).
    LOST: { to: 'PAUSED', fx: ['timer'], check: o => { assert.equal(sent(o).length, 0, 'nothing differs'); assert.equal(o.state.outstanding, null); assert.equal(intent(o).t, null); } },
    FAIL: IGN,
  },
  'S-READY': {
    OFF: X,
    CONN: { to: 'SEEK', fx: ['send:seek', 'send:mute', 'timer'], check: o => assert.deepEqual(lastSend(o), { v: 1, type: 'seek', id: 10, t: 20, play: false, follow: null }) },
    // A viewer ready on the demo applies the load as a seek: wait as in SEEK (amendment 2026-12-09, round 2; was "stay").
    LOAD: { to: 'SEEK', fx: ['timer'], check: o => { assert.equal(o.state.outstanding, 7); assert.equal(sent(o).length, 0); } },
    PAUSED: { to: 'PAUSED', fx: ['timer'], check: o => assert.equal(o.state.display!.t, 20) },
    PLAYING: { to: 'PLAYING', fx: ['timer'], check: o => assert.deepEqual(o.effects[0], { type: 'timer', ms: 1500, token: o.state.timer }) },
    SEEK: { to: 'SEEK', fx: [] },
    // LOST from SEEK, a report that does not acknowledge the seek: never adopt; wait in SEEK (amendment 2026-12-09).
    // LOST from PAUSED or PLAYING adopts (below, "LOST with nothing outstanding").
    LOST: { to: 'SEEK', fx: ['timer'], check: o => { assert.equal(sent(o).length, 0); assert.equal(o.state.outstanding, 7); assert.equal(intent(o).t, 12); } },
    FAIL: IGN,
  },
  'S-ENDED': {
    OFF: X,
    CONN: { to: 'SEEK', fx: ['send:seek', 'send:mute', 'timer'] },
    // Not acknowledging the load: wait as in SEEK (amendment 2026-12-09, round 2; was "stay").
    LOAD: { to: 'SEEK', fx: ['timer'], check: o => assert.equal(o.state.outstanding, 7) },
    PAUSED: { to: 'PAUSED', fx: ['timer'], check: o => assert.equal(o.state.display!.ended, true) },
    PLAYING: { to: 'PAUSED', fx: ['timer'], check: o => { assert.equal(intent(o).playing, false); assert.equal(sent(o).length, 0, 'never auto-load'); } },
    // An `ended` report that does not acknowledge the outstanding seek (applied null here) keeps waiting;
    // the acknowledging case is below ("S-ENDED acknowledging").
    SEEK: { to: 'SEEK', fx: [], check: o => assert.equal(o.state.outstanding, 7) },
    // LOST from SEEK, the `ended` report does not acknowledge the seek: wait in SEEK (amendment 2026-12-09).
    // LOST with nothing outstanding adopts PAUSED at the end or replays a queued click (below).
    LOST: { to: 'SEEK', fx: ['timer'], check: o => { assert.equal(o.state.outstanding, 7); assert.equal(sent(o).length, 0); } },
    FAIL: IGN,
  },
  'user PLAY': {
    OFF: { to: 'OFF', fx: ['classic'] },
    CONN: int(o => assert.equal(intent(o).playing, true)), LOAD: int(o => assert.equal(intent(o).playing, true)),
    PAUSED: { to: 'PLAYING', fx: ['stopLinePlayer', 'send:play', 'timer'] },
    PLAYING: IGN,
    SEEK: int(o => assert.equal(intent(o).playing, true)),
    LOST: int(o => { assert.equal(intent(o).playing, true); assert.equal(o.state.queued, true); }),
    FAIL: int(o => assert.equal(intent(o).playing, true)),
  },
  'user PAUSE': {
    OFF: { to: 'OFF', fx: ['classic'] },
    CONN: playingInt(o => assert.equal(intent(o).playing, false)), LOAD: playingInt(o => assert.equal(intent(o).playing, false)),
    PAUSED: IGN,
    PLAYING: { to: 'PAUSED', fx: ['send:pause', 'timer'], check: o => assert.equal(intent(o).playing, false) },
    SEEK: playingInt(o => assert.equal(intent(o).playing, false)),
    LOST: playingInt(o => { assert.equal(intent(o).playing, false); assert.equal(o.state.queued, true); }),
    FAIL: playingInt(o => assert.equal(intent(o).playing, false)),
  },
  'SEEK timed same demo': {
    OFF: { to: 'OFF', fx: ['classic'] },
    CONN: int(o => assert.deepEqual(intent(o), { demo: DEMO, t: 41, playing: true, follow: A })),
    LOAD: int(o => assert.equal(intent(o).t, 41)),
    PAUSED: { to: 'SEEK', fx: ['stopLinePlayer', 'send:seek', 'timer'], check: o => assert.deepEqual(lastSend(o), { v: 1, type: 'seek', id: 10, t: 41, play: true, follow: A }) },
    PLAYING: { to: 'SEEK', fx: ['stopLinePlayer', 'send:seek', 'timer'] },
    SEEK: { to: 'SEEK', fx: ['stopLinePlayer', 'send:seek', 'timer'], check: o => assert.equal(o.state.outstanding, 10, 'a new id supersedes') },
    LOST: int(o => { assert.equal(intent(o).t, 41); assert.equal(o.state.queued, true); }),
    FAIL: int(o => assert.equal(intent(o).t, 41)),
  },
  'untimed line same demo': {
    OFF: { to: 'OFF', fx: ['classic'] },
    CONN: { to: 'CONN', fx: ['playClip'], check: o => assert.equal(intent(o).playing, false) },
    LOAD: { to: 'LOAD', fx: ['send:pause', 'playClip'] },
    PAUSED: { to: 'PAUSED', fx: ['send:pause', 'playClip'] },
    PLAYING: { to: 'PAUSED', fx: ['send:pause', 'playClip', 'timer'], check: o => assert.equal(intent(o).follow, null) },
    SEEK: { to: 'SEEK', fx: ['send:pause', 'playClip'], check: o => assert.equal(o.state.outstanding, 7) },
    LOST: { to: 'LOST', fx: ['send:pause', 'playClip'], check: o => assert.equal(o.state.queued, true) },
    FAIL: IGN,
  },
  'line from another demo': {
    OFF: { to: 'OFF', fx: ['classic'] },
    CONN: int(o => assert.deepEqual(intent(o), { demo: OTHER, t: 5, playing: true, follow: B })),
    LOAD: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load'], check: o => assert.equal((lastSend(o) as { demo: string }).demo, OTHER) },
    PAUSED: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load', 'timer'] },
    PLAYING: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load', 'timer'] },
    SEEK: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load', 'timer'] },
    LOST: int(o => { assert.equal(intent(o).demo, OTHER); assert.equal(o.state.queued, true); }),
    FAIL: { to: 'LOAD', fx: ['stopLinePlayer', 'send:load', 'timer'] },
  },
  'follow changed': {
    OFF: IGN,
    CONN: int(o => assert.equal(intent(o).follow, A)), LOAD: int(o => assert.equal(intent(o).follow, A)),
    PAUSED: { to: 'PAUSED', fx: ['send:follow'], check: o => assert.deepEqual(lastSend(o), { v: 1, type: 'follow', id: 10, steamId64: A }) },
    PLAYING: { to: 'PLAYING', fx: ['send:follow'] },
    SEEK: int(o => assert.equal(intent(o).follow, A)),
    LOST: int(o => assert.equal(o.state.queued, true)),
    FAIL: int(o => assert.equal(intent(o).follow, A)),
  },
  // Stop (2026-12-15): paused, on its way to where Play starts over; `stopped` says there is no spoken line.
  'user STOP': {
    OFF: { to: 'OFF', fx: ['classic'] },
    CONN: playingInt(stopInt), LOAD: playingInt(stopInt),
    PAUSED: { to: 'SEEK', fx: ['send:seek', 'timer'], check: stopSeek },
    PLAYING: { to: 'SEEK', fx: ['send:seek', 'timer'], check: stopSeek },
    SEEK: { to: 'SEEK', fx: ['send:seek', 'timer'], check: stopSeek },
    LOST: playingInt((o, b) => { stopInt(o, b); assert.equal(o.state.queued, true); }),
    FAIL: playingInt(stopInt),
  },
  // Mute (2026-12-15) changes no phase, timer, intent, `fresh` or `dirty`. A document not told yet (CONN, OFF) gets the
  // preference with its first load or seek.
  'mute changed': Object.fromEntries(PHASES.map(phase => [phase, { to: phase, fx: phase === 'OFF' || phase === 'CONN' ? [] : ['send:mute'],
    check: (o: Step, b: SyncState) => {
      assert.equal(o.state.mute.on, true);
      assert.deepEqual({ ...o.state, mute: null, nextId: 0 }, { ...b, mute: null, nextId: 0 });
      if (phase !== 'OFF' && phase !== 'CONN') assert.deepEqual(mutes(o), [{ v: 1, type: 'mute', id: 10, muted: true }]);
    } }])) as Record<Phase, Cell>,
  // The balance (2026-12-22) goes where a mute goes.
  'balance changed': Object.fromEntries(PHASES.map(phase => [phase, { to: phase, fx: phase === 'OFF' || phase === 'CONN' ? [] : ['send:mix'],
    check: (o: Step, b: SyncState) => {
      assert.equal(o.state.mix.value, 2);
      const told = phase !== 'OFF' && phase !== 'CONN';
      assert.deepEqual({ ...o.state, mix: null, nextId: 0 }, { ...b, mix: null, nextId: 0, mute: { ...b.mute, since: told ? [10] : [] } });
      if (told) assert.deepEqual(mixes(o), [{ v: 1, type: 'mix', id: 10, mix: 2 }]);
    } }])) as Record<Phase, Cell>,
  'timeout': {
    OFF: X,
    CONN: { to: 'FAIL', fx: ['clearTimer'] }, LOAD: { to: 'FAIL', fx: ['clearTimer'] },
    PAUSED: { to: 'LOST', fx: ['timer'], check: o => assert.deepEqual(o.effects[0], { type: 'timer', ms: 10_000, token: o.state.timer }) },
    PLAYING: { to: 'LOST', fx: ['timer'] }, SEEK: { to: 'LOST', fx: ['timer'], check: o => assert.equal(o.state.outstanding, 7) },
    LOST: { to: 'FAIL', fx: ['clearTimer'] }, FAIL: IGN,
  },
  'page hidden': {
    OFF: { to: 'OFF', fx: [], check: o => assert.equal(o.state.hidden, true) },
    CONN: { from: { intent: { demo: DEMO, t: 41, playing: true, follow: null } }, to: 'CONN', fx: ['clearTimer'], check: o => assert.equal(intent(o).playing, false) },
    LOAD: { from: { intent: { demo: DEMO, t: null, playing: true, follow: null } }, to: 'LOAD', fx: ['clearTimer', 'send:pause'], check: o => assert.equal(intent(o).playing, false) },
    // The viewer is told to pause even when it last reported paused: its user may have pressed play in a
    // report not yet taken in (amendment 2026-12-09, model check).
    PAUSED: { to: 'PAUSED', fx: ['clearTimer', 'send:pause'] },
    PLAYING: { to: 'PAUSED', fx: ['clearTimer', 'send:pause'], check: o => assert.equal(intent(o).playing, false) },
    SEEK: { from: { intent: { demo: DEMO, t: 12, playing: true, follow: null } }, to: 'SEEK', fx: ['clearTimer', 'send:pause'], check: o => { assert.equal(intent(o).playing, false); assert.equal(o.state.outstanding, 7); } },
    LOST: { from: { intent: { demo: DEMO, t: 12, playing: true, follow: null } }, to: 'LOST', fx: ['clearTimer', 'send:pause'], check: o => assert.equal(o.state.queued, true) },
    FAIL: { to: 'FAIL', fx: [], check: o => assert.equal(o.state.hidden, true) },
  },
  'page visible': {
    OFF: { from: { hidden: true }, to: 'OFF', fx: [], check: o => assert.equal(o.state.hidden, false) },
    CONN: { from: { hidden: true }, to: 'CONN', fx: ['timer'] }, LOAD: { from: { hidden: true }, to: 'LOAD', fx: ['timer'] },
    PAUSED: { from: { hidden: true }, to: 'PAUSED', fx: ['timer'] },
    PLAYING: { from: { hidden: true }, to: 'PLAYING', fx: ['impossible', 'timer'] },
    SEEK: { from: { hidden: true }, to: 'SEEK', fx: ['timer'] }, LOST: { from: { hidden: true }, to: 'LOST', fx: ['timer'] },
    FAIL: { from: { hidden: true }, to: 'FAIL', fx: [] },
  },
  'bad origin or source': Object.fromEntries(PHASES.map(phase => [phase, phase === 'OFF' ? IGN
    : { to: phase, fx: [], check: (o: Step, b: SyncState) => assert.equal(o.state.bad, b.bad + 1) }])) as Record<Phase, Cell>,
  'screenplay data refetched': {
    OFF: IGN, CONN: IGN, LOAD: IGN, PAUSED: { to: 'PAUSED', fx: ['fetchIndex'] }, PLAYING: { to: 'PLAYING', fx: ['fetchIndex'] },
    SEEK: IGN, LOST: IGN, FAIL: IGN,
  },
  // Table iv marks LOST and FAIL `x` in this row; an acknowledgement there follows the S-ACK row
  // (LOST adopts, FAIL ignores). `exact` itself never changes what is displayed.
  'ACK exact:false': {
    OFF: X, CONN: X,
    LOAD: { to: 'PAUSED', fx: ['timer'], check: o => assert.equal('exact' in o.state.display!, false) },
    PAUSED: X, PLAYING: X,
    SEEK: { to: 'PAUSED', fx: ['timer'], check: o => assert.equal('exact' in o.state.display!, false) },
    LOST: { to: 'PAUSED', fx: ['timer'], check: o => assert.equal('exact' in o.state.display!, false) },
    FAIL: IGN,
  },
  'LEAVE': Object.fromEntries(PHASES.map(phase => [phase, phase === 'OFF' ? IGN
    : { to: 'OFF', fx: ['clearTimer', 'unmount'], check: (o: Step) => { assert.equal(o.state.intent, null); assert.equal(o.state.display, null); } }])) as Record<Phase, Cell>,
};

let cells = 0;
const mapping: string[] = [];
for (const row of ROWS) {
  for (const phase of PHASES) {
    const cell = TABLE[row]?.[phase];
    assert.ok(cell, `missing case: ${phase} x ${row}`);
    const name = `${phase} x ${row}`;
    // Only the balance's own row needs a viewer that has one.
    const before = make(phase, row === 'balance changed' && phase !== 'OFF' && phase !== 'CONN' ? { mix: { value: 0, known: true, id: 1 } } : cell.from);
    const out = reduce(before, EVENTS[row](before));
    try {
      if (cell.kind === 'x') {
        assert.equal(out.state, before); assert.deepEqual(fx(out.effects), ['impossible']);
      } else if (cell.kind === 'ign') {
        assert.deepEqual(out.state, before); assert.deepEqual(out.effects, []);
      } else if (cell.kind === 'int') {
        assert.equal(out.state.phase, phase); assert.deepEqual(out.effects, []);
        assert.notDeepEqual(out.state.intent, before.intent);
      } else {
        assert.equal(out.state.phase, cell.to); assert.deepEqual(fx(out.effects), cell.fx);
      }
      cell.check?.(out, before);
    } catch (error) { console.error(`failed: ${name}`); throw error; }
    cells++;
    mapping.push(`| ${phase} | ${row} | \`${name}\` | ${cell.kind ?? cell.to} |`);
  }
}
assert.equal(cells, ROWS.length * PHASES.length);
if (process.env.SYNC_CELL_TABLE) console.log(mapping.join('\n'));

// --- Cells that depend on more than the phase ------------------------------------------------
{
  // LOAD + S-ACK with a newer target than the load carried: replay it as a seek.
  const before = make('LOAD', { intent: { demo: DEMO, t: 50, playing: true, follow: A }, sentT: 12 });
  const out = reduce(before, { type: 'S-ACK', msg: st({ applied: 7 }) });
  assert.equal(out.state.phase, 'SEEK');
  assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: 10, t: 50, play: true, follow: A }]);
  assert.deepEqual(fx(out.effects), ['stopLinePlayer', 'send:seek', 'timer']);
}
{
  // LOAD + S-ACK, target applied, intent playing: settle in PLAYING, sending play only if the viewer is not.
  const before = make('LOAD', { intent: { demo: DEMO, t: 12, playing: true, follow: A }, sentT: 12 });
  const playing = reduce(before, { type: 'S-ACK', msg: st({ applied: 7, playing: true, follow: A }) });
  assert.equal(playing.state.phase, 'PLAYING'); assert.equal(sent(playing).length, 0);
  const stopped = reduce(before, { type: 'S-ACK', msg: st({ applied: 7, playing: false, follow: null }) });
  assert.deepEqual(fx(stopped.effects), ['stopLinePlayer', 'send:play', 'send:follow', 'timer']);
}
{
  // SEEK + S-ACK: send what still differs (the page was hidden mid-seek, so intent is paused).
  const before = make('SEEK', { intent: { demo: DEMO, t: 12, playing: false, follow: null } });
  const out = reduce(before, { type: 'S-ACK', msg: st({ applied: 7, playing: true }) });
  assert.equal(out.state.phase, 'PAUSED'); assert.deepEqual(fx(out.effects), ['stopLinePlayer', 'send:pause', 'timer']);
}
{
  // LOST + S-READY with a queued pause: settled with direct commands, which carry no time (amended 2026-12-09,
  // round 3; was a seek in place at the report's t, which raced the viewer's clock and its user's scrubs).
  let s = make('LOST', { intent: { demo: DEMO, t: null, playing: true, follow: null }, outstanding: null, sentT: null, fresh: 6 });
  s = reduce(s, { type: 'PAUSE' }).state;
  const out = reduce(s, { type: 'S-READY', msg: st({ t: 55, playing: true, applied: 6 }) });
  assert.equal(out.state.phase, 'PAUSED');
  assert.deepEqual(sent(out), [{ v: 1, type: 'pause', id: 10 }, { v: 1, type: 'follow', id: 11, steamId64: null }]);
  assert.equal(out.state.queued, false); assert.equal(out.state.fresh, 11); assert.equal(out.state.dirty, false);
}
{
  // LOST + S-ACK with a queued line click: replay it.
  let s = make('LOST');
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 70, follow: A, line: true }).state;
  const out = reduce(s, { type: 'S-ACK', msg: st({ applied: 7 }) });
  assert.equal(out.state.phase, 'SEEK'); assert.equal((sent(out)[0] as { t: number }).t, 70);
}
{
  // LOST with nothing outstanding + S-READY, adopting a playing viewer: LinePlayer stops, nothing is sent.
  const out = reduce(lostIdle(), { type: 'S-READY', msg: st({ playing: true, t: 33 }) });
  assert.equal(out.state.phase, 'PLAYING'); assert.deepEqual(fx(out.effects), ['stopLinePlayer', 'timer']);
  assert.deepEqual(out.state.intent, { demo: DEMO, t: null, playing: true, follow: null });
  // The same report in LOST from SEEK is not adopted: the host waits for the seek's acknowledgement.
  const fromSeek = reduce(make('LOST'), { type: 'S-READY', msg: st({ playing: true, t: 33 }) });
  assert.equal(fromSeek.state.phase, 'SEEK'); assert.equal(fromSeek.state.intent!.t, 12); assert.equal(sent(fromSeek).length, 0);
}
{
  // PAUSED + S-READY with a user change: mirror it, send nothing back.
  const out = reduce(make('PAUSED'), { type: 'S-READY', msg: st({ playing: true, t: 44, cause: 'user', follow: A }) });
  assert.equal(out.state.phase, 'PLAYING'); assert.deepEqual(fx(out.effects), ['stopLinePlayer', 'timer']);
  assert.deepEqual(out.state.intent, { demo: DEMO, t: null, playing: true, follow: A });
  const paused = reduce(make('PLAYING'), { type: 'S-READY', msg: st({ playing: false, t: 46, cause: 'user' }) });
  assert.equal(paused.state.phase, 'PAUSED'); assert.equal(sent(paused).length, 0);
}
{
  // PAUSED at the end + user PLAY: seek(0, play).
  const out = reduce(make('PAUSED', { display: disp({ ended: true, t: 100 }) }), { type: 'PLAY' });
  assert.equal(out.state.phase, 'SEEK');
  assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: 10, t: 0, play: true, follow: null }]);
}
{
  // A word click keeps the play state; a line click plays and follows. Negative starts clamp to 0.
  const word = reduce(make('PAUSED'), { type: 'SEEK', demo: DEMO, t: 8.25, line: false });
  assert.deepEqual(sent(word), [{ v: 1, type: 'seek', id: 10, t: 8.25, play: false, follow: null }]);
  assert.deepEqual(fx(word.effects), ['send:seek', 'timer']);
  const early = reduce(make('PLAYING'), { type: 'SEEK', demo: DEMO, t: -1, follow: A, line: true });
  assert.equal((sent(early)[0] as { t: number }).t, 0);
}
{
  // A document mounted by Retry, or one that reloaded itself, has acknowledged nothing but was sent the load: its progress
  // is progress, as on the first open. It was answered with another load, for ever when the viewer reported on that at
  // once, and did not restart the watchdog, so a retried load failed at 60 s however well it went (2026-12-15).
  for (const again of ['Retry', 'reload'] as const) {
    let s: SyncState = make('PAUSED', { fresh: 7, docFrom: null, outstanding: null });
    if (again === 'Retry') s = reduce(receive(s, st({ phase: 'failed', applied: 7 })).state, { type: 'RETRY' }).state;
    const first = receive(s, st({ phase: 'loading', pct: 0, t: 0, applied: null }));
    assert.equal(first.state.phase, 'LOAD', again);
    assert.deepEqual(sent(first).map(msg => msg.type), ['load'], again);
    s = first.state;
    for (const pct of [10, 50, 90]) {
      const step = receive(s, st({ phase: 'loading', pct, t: 0, applied: null }));
      assert.deepEqual(fx(step.effects), ['timer'], `${again}: ${pct}% restarts the watchdog and sends nothing`);
      s = step.state;
    }
    assert.deepEqual(sent(receive(s, st({ phase: 'loading', pct: 0, t: 0, applied: null }))).map(msg => msg.type), ['load'], again + ': a load that starts over is told again');
  }
}
{
  // LOAD + S-LOADING without a `pct` advance (or the first since LOAD began): no restart of the watchdog;
  // `load` is sent again, in case the viewer reloaded and is loading on its own (a loading viewer takes
  // it as `pending` without restarting). Amendment 2026-12-09 (model check).
  const s = make('LOAD', { display: { ...disp(), pct: 50 }, intent: { demo: DEMO, t: 12, playing: false, follow: null } });
  const same = reduce(s, { type: 'S-LOADING', msg: st({ phase: 'loading', pct: 50, t: 0 }) });
  assert.deepEqual(fx(same.effects), ['send:load', 'send:mute']); assert.equal(same.state.outstanding, 10);
  assert.deepEqual(sent(same), [{ v: 1, type: 'load', id: 10, demo: DEMO, t: 12, play: false, follow: null }]);
  // A document that has taken none of the host's commands (`applied` null after the first ack) is a reload:
  // resend even on an advance.
  const reloaded = reduce({ ...s, fresh: 7 }, { type: 'S-LOADING', msg: st({ phase: 'loading', pct: 60, t: 0, applied: null }) });
  assert.deepEqual(fx(reloaded.effects), ['send:load', 'send:mute']);
  const advance = reduce({ ...s, fresh: 7 }, { type: 'S-LOADING', msg: st({ phase: 'loading', pct: 60, t: 0, applied: 3 }) });
  assert.deepEqual(fx(advance.effects), ['timer']);
  // Before any acknowledgement: a non-ack report's `applied` raises `fresh` (model check), so the reloaded
  // document's first report (`applied` null, `pct` advancing) still resends `load`.
  let pre = receive(s, st({ phase: 'loading', pct: 55, t: 0, applied: 3 })).state;
  assert.equal(pre.fresh, 3);
  const reload = receive(pre, st({ phase: 'loading', pct: 60, t: 0, applied: null }));
  assert.deepEqual(fx(reload.effects), ['send:load', 'send:mute']);
}
{
  // A stale timer is ignored in every phase.
  for (const phase of PHASES.filter(p => p !== 'OFF')) {
    const s = make(phase);
    const out = reduce(s, { type: 'TIMEOUT', token: s.timer - 1 });
    assert.equal(out.state, s, phase); assert.deepEqual(out.effects, []);
  }
}
{
  // RETRY from FAIL remounts with the same intent; an invalid follow id is refused.
  const s = make('FAIL', { intent: { demo: DEMO, t: 9, playing: true, follow: A } });
  const out = reduce(s, { type: 'RETRY' });
  assert.equal(out.state.phase, 'CONN'); assert.deepEqual(out.state.intent, s.intent);
  assert.equal(reduce(make('PAUSED'), { type: 'FOLLOW', steamId: '7656119' }).effects.length, 0);
  assert.equal(reduce(make('OFF'), { type: 'RETRY' }).effects[0].type, 'impossible');
}
{
  // While hidden no watchdog is armed, even on state messages.
  const s = make('PAUSED', { hidden: true });
  assert.deepEqual(fx(reduce(s, { type: 'S-READY', msg: st() }).effects), ['clearTimer']);
}

{
  // Hidden while loading with a queued line click: the acknowledgement never starts playback.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'idle', demo: null })).state;
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 30, follow: A, line: true }).state;
  s = reduce(s, { type: 'HIDDEN' }).state;
  const ack = receive(s, st({ applied: s.outstanding, t: 0 }));
  assert.ok(sent(ack).every(cmd => !('play' in cmd) || cmd.play === false), 'no play while hidden');
  assert.ok(sent(ack).every(cmd => cmd.type !== 'play'));
  // CONN: the first seek after a hidden ENTER-and-click is paused.
  let c = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  c = reduce(c, { type: 'SEEK', demo: DEMO, t: 30, line: true }).state;
  c = reduce(c, { type: 'HIDDEN' }).state;
  assert.equal((sent(receive(c, st())).at(-1) as { play?: boolean }).play, false);
  // LOST while playing, then hidden: recovery settles paused with direct commands.
  // (Amended 2026-12-09, round 2: the document has applied command 9; a report with `applied` null would now be
  // a reloaded document, since PAUSED and PLAYING are only reached through an acknowledgement. Amended again,
  // round 3: hidden's `pause` (10) was sent with nothing outstanding, so a report from before it is stale and
  // keeps LOST; the report that has taken it settles with `pause` and `follow`, not a seek in place at its t.)
  const lost = reduce(make('LOST', { intent: { demo: DEMO, t: null, playing: true, follow: null }, outstanding: null, sentT: null, fresh: 9 }), { type: 'HIDDEN' });
  const early = receive(lost.state, st({ playing: true, t: 77, applied: 9 }));
  assert.equal(early.state.phase, 'LOST'); assert.deepEqual(sent(early), []);
  const back = receive(early.state, st({ playing: false, t: 78, applied: 10, cause: 'cmd' }));
  assert.equal(back.state.phase, 'PAUSED');
  assert.deepEqual(sent(back), [{ v: 1, type: 'pause', id: 11 }, { v: 1, type: 'follow', id: 12, steamId64: null }]);
}

// --- Review fixes (2026-12-09): the host phase agrees with what the viewer reports -----------
{
  // The reviewer's trace: a seek outlives SEEK's watchdog and a pre-seek heartbeat arrives in LOST.
  // Amended 2026-12-09 (model check): the heartbeat is not adopted; the host waits in SEEK, and the late
  // acknowledgement settles it in PLAYING.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'idle', demo: null, t: 0 })).state; // load #1, mute #2
  s = receive(s, st({ applied: 1, t: 0 })).state;
  assert.equal(s.phase, 'PAUSED');
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 60, follow: A, line: true }).state;
  assert.equal(s.phase, 'SEEK'); assert.equal(s.outstanding, 3);
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  assert.equal(s.phase, 'LOST');
  s = receive(s, st({ applied: 1, t: 0, playing: false })).state;
  assert.equal(s.phase, 'SEEK'); assert.equal(s.intent!.playing, true); assert.equal(s.outstanding, 3);
  let out = receive(s, st({ applied: 3, t: 60, playing: true, follow: A, followOk: true, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(out.state.intent!.playing, true);
  assert.deepEqual(fx(out.effects), ['stopLinePlayer', 'timer'], 'LinePlayer stops; nothing is sent back');
  // Now page hidden and user PAUSE both reach the viewer.
  const hidden = reduce(out.state, { type: 'HIDDEN' });
  assert.deepEqual(sent(hidden).map(m => m.type), ['pause']); assert.equal(hidden.state.phase, 'PAUSED');
  out = reduce(out.state, { type: 'PAUSE' });
  assert.deepEqual(sent(out).map(m => m.type), ['pause']); assert.equal(out.state.phase, 'PAUSED');
}
{
  // Review 2026-12-09 (round 1): Play, Pause or Unfollow pressed while a seek is outstanding (int only)
  // survive the seek's watchdog. The late acknowledgement (or a non-acknowledging report first) never
  // adopts the viewer's report over them; the settle sends them (`dirty`).
  const lineThenTimeout = () => {
    let s = make('PAUSED', { nextId: 2, fresh: 1 });
    s = reduce(s, { type: 'SEEK', demo: DEMO, t: 60, follow: A, line: true }).state;   // seek #2, play: true
    return s;
  };
  // Pause during the seek; 5 s without the ack; LOST; the late ack reports playing.
  let s = reduce(lineThenTimeout(), { type: 'PAUSE' }).state;
  assert.equal(s.dirty, true); assert.equal(s.intent!.playing, false);
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  assert.equal(s.phase, 'LOST'); assert.equal(s.outstanding, 2);
  let out = receive(s, st({ applied: 2, t: 60, playing: true, follow: A, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PAUSED', 'the Pause is not lost');
  assert.deepEqual(sent(out).map(m => m.type), ['pause', 'follow'], 'dirty: the play state and follow are both sent');
  // A stale playing heartbeat after that is ignored (it predates the pause); the pause's report settles it.
  out = receive(out.state, st({ applied: 2, t: 60.2, playing: true, follow: A }));
  assert.equal(out.state.phase, 'PAUSED'); assert.equal(sent(out).length, 0);
  // The same with a pre-seek heartbeat in LOST first: back to SEEK, then the ack.
  s = reduce(reduce(lineThenTimeout(), { type: 'PAUSE' }).state, { type: 'TIMEOUT', token: 0 }).state;
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  s = receive(s, st({ applied: 1, t: 30, playing: false })).state;
  assert.equal(s.phase, 'SEEK');
  out = receive(s, st({ applied: 2, t: 60, playing: true, follow: A, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PAUSED'); assert.deepEqual(sent(out).map(m => m.type), ['pause', 'follow']);
  // Play during a word click's seek (play: false), and Unfollow during a line click's seek.
  s = reduce(make('PAUSED', { nextId: 2, fresh: 1 }), { type: 'SEEK', demo: DEMO, t: 40, line: false }).state;
  s = reduce(s, { type: 'PLAY' }).state;
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  out = receive(s, st({ applied: 2, t: 40, playing: false, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.deepEqual(sent(out).map(m => m.type), ['play', 'follow']);
  s = reduce(lineThenTimeout(), { type: 'FOLLOW', steamId: null }).state;
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  out = receive(s, st({ applied: 2, t: 60, playing: true, follow: A, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(out.state.intent!.follow, null);
  assert.deepEqual(sent(out), [{ v: 1, type: 'play', id: 3 }, { v: 1, type: 'follow', id: 4, steamId64: null }]);
}
{
  // Stale reports (sent before the viewer took in a play, pause or follow) only update the display.
  let s = reduce(make('PLAYING', { display: disp({ playing: true }), fresh: 9, nextId: 10 }), { type: 'FOLLOW', steamId: null }).state;
  // A viewer user's play report that predates the Unfollow does not bring the old follow back.
  let out = receive(s, st({ playing: true, follow: A, applied: 9, cause: 'user' }));
  assert.equal(out.state.intent!.follow, null); assert.equal(out.state.phase, 'PLAYING');
  out = receive(out.state, st({ playing: true, follow: null, applied: 10, cause: 'cmd' }));
  assert.equal(out.state.intent!.follow, null);
  // A fresh report's follow is taken whatever the cause (a camera change, or the viewer's own).
  out = receive(out.state, st({ playing: true, follow: B, applied: 10, cause: 'clock' }));
  assert.equal(out.state.intent!.follow, B);
  // LOST from PLAYING: a stale report keeps LOST (amended 2026-12-09, round 2: without re-arming, so LOST's
  // watchdog bounds the wait); the fresh one is adopted.
  s = reduce(make('PLAYING', { display: disp({ playing: true }), fresh: 9, nextId: 10 }), { type: 'PAUSE' }).state;
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  assert.equal(s.phase, 'LOST');
  out = receive(s, st({ playing: true, applied: 9 }));
  assert.equal(out.state.phase, 'LOST'); assert.deepEqual(fx(out.effects), []);
  out = receive(out.state, st({ playing: false, applied: 10, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PAUSED'); assert.equal(out.state.intent!.playing, false);
  // A new document (`applied` null after the first ack) never moves the intent in PAUSED and PLAYING (amended
  // 2026-12-09, round 2: it is a reload, S-OTHER, and is loaded where the viewer was).
  out = receive(make('PAUSED', { fresh: 4 }), st({ playing: true, applied: null }));
  assert.equal(out.state.phase, 'LOAD'); assert.equal(out.state.intent!.playing, false);
  assert.equal((sent(out).at(-1) as { t?: number }).t, 30);
}
{
  // Review 2026-12-09 (round 1, finding 2): a seek that lands at the end settles, so a follow change made
  // during it is still sent.
  let s = make('PAUSED', { nextId: 2, fresh: 1, intent: { demo: DEMO, t: null, playing: false, follow: A } });
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 101, line: false }).state;
  s = reduce(s, { type: 'FOLLOW', steamId: null }).state;
  const out = receive(s, st({ phase: 'ended', t: 100, applied: 2, follow: A, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PAUSED'); assert.equal(out.state.intent!.follow, null);
  assert.deepEqual(sent(out).map(m => m.type), ['pause', 'follow']);
}
{
  // Review 2026-12-09 (round 1, finding 3): a reloaded viewer is loaded where it last was, even after a
  // second idle report (or a loading one with t 0) before the first load is taken in.
  let s = make('PAUSED', { resumeT: 55, display: disp({ t: 55 }) });
  let out = receive(s, st({ phase: 'idle', demo: null, t: 0 }));
  assert.equal((sent(out)[0] as { t?: number }).t, 55);
  out = receive(out.state, st({ phase: 'idle', demo: null, t: 0 }));
  assert.equal((sent(out)[0] as { t?: number }).t, 55, 'the second idle report keeps the time');
  out = receive(out.state, st({ phase: 'loading', pct: 10, t: 0 }));
  out = receive(out.state, st({ phase: 'idle', demo: null, t: 0 }));
  assert.equal((sent(out)[0] as { t?: number }).t, 55, 'a loading report does not reset it');
  // Nor does the reloaded document's own ready report at t 0 before it takes our load (stale: `applied` null).
  const own = receive({ ...out.state, fresh: 9 }, st({ t: 0, applied: null }));
  assert.equal(own.state.resumeT, 55);
  // A report of the document that took our commands moves it even when stale (a scrub before a pause).
  assert.equal(receive(make('PAUSED', { fresh: 9, resumeT: 55 }), st({ t: 42, applied: 8, playing: true })).state.resumeT, 42);
  // Retry keeps it; another demo clears it.
  const retried = reduce(reduce(out.state, { type: 'TIMEOUT', token: out.state.timer }).state, { type: 'RETRY' }).state;
  assert.equal(retried.resumeT, 55);
  assert.equal(reduce(make('PAUSED', { resumeT: 55 }), { type: 'SEEK', demo: OTHER, t: 5, line: true }).state.resumeT, null);
}
{
  // FAIL ignores the viewer, but a playing viewer (its own user's play under Retry) still stops LinePlayer
  // (amendment 2026-12-09, model check: an untimed clip played over it).
  const s = make('FAIL');
  for (const raw of [st({ playing: true, cause: 'user' }), st({ playing: true, applied: 7, cause: 'cmd' })]) {
    const out = receive(s, raw);
    assert.equal(out.state, s); assert.deepEqual(fx(out.effects), ['stopLinePlayer']);
  }
  assert.deepEqual(receive(s, st({ playing: false })).effects, []);
}
{
  // PAUSED, TIMEOUT -> LOST, HIDDEN, then a heartbeat of a playing viewer: never PLAYING while hidden.
  let s = make('PAUSED');
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  s = reduce(s, { type: 'HIDDEN' }).state;
  assert.equal(s.fresh, 10, 'HIDDEN sent pause #10');
  // A report that predates the pause is stale: LOST stays, nothing is sent, no watchdog while hidden.
  const stale = receive(s, st({ playing: true, t: 31, applied: 9 }));
  assert.equal(stale.state.phase, 'LOST'); assert.equal(sent(stale).length, 0);
  assert.ok(!fx(stale.effects).includes('timer'), 'no watchdog while hidden');
  // A fresh report of a playing viewer (after the pause) is adopted as PAUSED and told to pause again.
  const out = receive(stale.state, st({ playing: true, t: 31, applied: 10 }));
  assert.equal(out.state.phase, 'PAUSED'); assert.equal(out.state.intent!.playing, false);
  assert.deepEqual(sent(out).map(m => m.type), ['pause']);
  assert.ok(!fx(out.effects).includes('timer'), 'no watchdog while hidden');
  // And S-READY in PAUSED while hidden does the same.
  const again = receive(make('PAUSED', { hidden: true }), st({ playing: true }));
  assert.equal(again.state.phase, 'PAUSED'); assert.deepEqual(sent(again).map(m => m.type), ['pause']);
}
{
  // PAUSED with the viewer last reported playing: HIDDEN and user PAUSE send `pause`.
  const s = make('PAUSED', { display: disp({ playing: true }) });
  assert.deepEqual(fx(reduce(s, { type: 'HIDDEN' }).effects), ['clearTimer', 'send:pause']);
  const pause = reduce(s, { type: 'PAUSE' });
  assert.deepEqual(fx(pause.effects), ['send:pause']); assert.equal(pause.state.phase, 'PAUSED');
}
{
  // S-READY in PAUSED/PLAYING: a fresh report's `playing` and follow whatever the cause (amended
  // 2026-12-09, model check: follow was mirrored only for cause user); t only for cause user.
  const clock = reduce(make('PAUSED'), { type: 'S-READY', msg: st({ playing: true, cause: 'clock', follow: A }) });
  assert.equal(clock.state.phase, 'PLAYING'); assert.equal(clock.state.intent!.playing, true);
  assert.equal(clock.state.intent!.follow, A);
  const cmd = reduce(make('PLAYING'), { type: 'S-READY', msg: st({ playing: false, cause: 'cmd' }) });
  assert.equal(cmd.state.phase, 'PAUSED'); assert.equal(sent(cmd).length, 0);
}
{
  // A stale heartbeat after a user PAUSE no longer flips the phase (amended 2026-12-09, model check: it
  // predates the pause, `applied` < `fresh`); the pause's own report settles it.
  let s = reduce(make('PLAYING', { display: disp({ playing: true }) }), { type: 'PAUSE' }).state;
  assert.equal(s.fresh, 10);
  s = receive(s, st({ playing: true, t: 31, applied: 9 })).state;
  assert.equal(s.phase, 'PAUSED'); assert.equal(s.intent!.playing, false);
  s = receive(s, st({ playing: false, t: 31, applied: 10, cause: 'cmd' })).state;
  assert.equal(s.phase, 'PAUSED'); assert.equal(s.intent!.playing, false);
  // UNTIMED from PLAYING, then a stale playing heartbeat: the page clip is not stopped.
  const untimed = reduce(make('PLAYING', { display: disp({ playing: true }) }), { type: 'UNTIMED', demo: DEMO, clipId: 'c' });
  const stale = receive(untimed.state, st({ playing: true, t: 32 }));
  assert.ok(!fx(stale.effects).includes('stopLinePlayer'), 'the clip keeps playing');
}
{
  // Play from the end: a stale `ended` report keeps SEEK; the acknowledgement settles in PLAYING.
  let s = make('PAUSED', { display: disp({ ended: true, t: 100 }), nextId: 2 });
  s = reduce(s, { type: 'PLAY' }).state;
  assert.equal(s.phase, 'SEEK'); assert.equal(s.outstanding, 2);
  let out = receive(s, st({ phase: 'ended', t: 100, applied: 1 }));
  assert.equal(out.state.phase, 'SEEK'); assert.equal(out.state.outstanding, 2); assert.equal(sent(out).length, 0);
  out = receive(out.state, st({ applied: 2, t: 0, playing: true, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(sent(out).length, 0);
}
{
  // S-ENDED acknowledging the outstanding command: SEEK and LOAD land PAUSED at the end.
  for (const phase of ['SEEK', 'LOAD'] as const) {
    const before = make(phase, { intent: { demo: DEMO, t: phase === 'SEEK' ? 12 : null, playing: true, follow: null } });
    const out = reduce(before, { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 7 }) });
    assert.equal(out.state.phase, 'PAUSED', phase); assert.equal(out.state.outstanding, null);
    assert.equal(out.state.intent!.playing, false); assert.equal(out.state.intent!.t, null);
    assert.equal(sent(out).length, 0, 'never auto-load or restart');
  }
  // LOAD with a newer target than the load carried: replay it as a seek.
  const newer = reduce(make('LOAD', { intent: { demo: DEMO, t: 50, playing: false, follow: null }, sentT: 12 }),
    { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 7 }) });
  assert.equal(newer.state.phase, 'SEEK'); assert.equal((sent(newer)[0] as { t: number }).t, 50);
}
{
  // From the end, a line click whose seek outlives the watchdog: the stale `ended` in LOST is not adopted
  // (amended 2026-12-09: the host waits in SEEK), and the late acknowledgement settles it in PLAYING.
  let s = make('PAUSED', { display: disp({ ended: true, t: 100 }), nextId: 2 });
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 40, follow: A, line: true }).state;
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  assert.equal(s.phase, 'LOST');
  s = receive(s, st({ phase: 'ended', t: 100, applied: 1 })).state;
  assert.equal(s.phase, 'SEEK'); assert.equal(s.outstanding, 2);
  const out = receive(s, st({ applied: 2, t: 40, playing: true, follow: A, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(fx(out.effects)[0], 'stopLinePlayer');
}
{
  // Review 2026-12-09: LOST + S-ENDED with a click queued while disconnected replays it (7.4, D7),
  // like S-READY and S-ACK in LOST. The reviewer's trace: line A's seek times out, line B is clicked
  // in LOST, an `ended` heartbeat arrives, then A's late acknowledgement.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'idle', demo: null, t: 0 })).state;
  s = receive(s, st({ phase: 'ended', t: 100, applied: 1 })).state;
  assert.equal(s.phase, 'PAUSED'); assert.equal(s.display!.ended, true);
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 30, follow: A, line: true }).state;
  assert.equal(s.outstanding, 3);
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  assert.equal(s.phase, 'LOST');
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 90, follow: null, line: true }).state;
  assert.equal(s.queued, true);
  let out = receive(s, st({ phase: 'ended', t: 100, applied: 1 }));
  assert.equal(out.state.phase, 'SEEK', 'the queued click is replayed, not dropped');
  assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: 4, t: 90, play: true, follow: null }]);
  assert.equal(out.state.queued, false); assert.equal(out.state.outstanding, 4);
  // Line A's late acknowledgement is superseded: the host keeps waiting for line B's.
  out = receive(out.state, st({ applied: 3, t: 29, playing: true, follow: A, followOk: true, cause: 'cmd' }));
  assert.equal(out.state.phase, 'SEEK'); assert.equal(out.state.intent!.follow, null); assert.equal(sent(out).length, 0);
  out = receive(out.state, st({ applied: 4, t: 90, playing: true, follow: null, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(sent(out).length, 0);
  assert.deepEqual(out.state.intent, { demo: DEMO, t: null, playing: true, follow: null });
}
{
  // LOST + S-ENDED, PLAY queued while the viewer was at the end, no target: Play from the end,
  // as PAUSED x PLAY: seek(0, play).
  // (Amended 2026-12-09, round 2: the reports come from the document that took command 6.)
  let s = make('LOST', { intent: { demo: DEMO, t: null, playing: false, follow: null }, outstanding: null, sentT: null,
    display: disp({ ended: true, t: 100 }) });
  s = reduce(s, { type: 'PLAY' }).state;
  const play = reduce(s, { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 6 }) });
  assert.equal(play.state.phase, 'SEEK');
  assert.deepEqual(sent(play), [{ v: 1, type: 'seek', id: 10, t: 0, play: true, follow: null }]);
  // A queued follow change with no target: settled at the end, paused, with direct commands (amended 2026-12-09,
  // round 3; was a seek in place at the report's t).
  s = make('LOST', { intent: { demo: DEMO, t: null, playing: false, follow: null }, outstanding: null, sentT: null });
  s = reduce(s, { type: 'FOLLOW', steamId: A }).state;
  const follow = reduce(s, { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 6 }) });
  assert.equal(follow.state.phase, 'PAUSED');
  assert.deepEqual(sent(follow), [{ v: 1, type: 'pause', id: 10 }, { v: 1, type: 'follow', id: 11, steamId64: A }]);
  // Playing when LOST, and the demo ended meanwhile: a queued non-Play click (follow; pause then play)
  // is settled at the end, paused. Only a Play clicked at a known end restarts from 0.
  for (const clicks of [[{ type: 'FOLLOW', steamId: A }], [{ type: 'PAUSE' }, { type: 'PLAY' }]] as SyncEvent[][]) {
    s = make('PLAYING', { display: disp({ playing: true, t: 98 }) });
    s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
    for (const click of clicks) s = reduce(s, click).state;
    const ended = reduce(s, { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 6 }) });
    assert.equal(ended.state.phase, 'PAUSED', clicks[0].type);
    assert.deepEqual(sent(ended), [{ v: 1, type: 'pause', id: 10 }, { v: 1, type: 'follow', id: 11, steamId64: s.intent!.follow }], clicks[0].type);
    assert.ok(!fx(ended.effects).includes('stopLinePlayer'), 'nothing play-capable is sent');
  }
  // Nothing queued and nothing outstanding: adopt PAUSED at the end, send nothing. (LOST from SEEK waits in
  // SEEK instead: the table cell above.)
  const idle = reduce(lostIdle(), { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 6 }) });
  assert.equal(idle.state.phase, 'PAUSED'); assert.equal(sent(idle).length, 0);
}

// --- Round-3 review (2026-12-09): a click queued in LOST is never replayed as a seek at a report's time ----
{
  // The reviewer's sequence: PAUSE sent (3), the watchdog fires with nothing outstanding, Play is queued. A report
  // the viewer sent before it took the pause (stale: applied 2 < 3) arrives first: it changes nothing (was: seek
  // to its t 41, moving the viewer back 34 s and undoing its user's scrub). The report that has taken the pause
  // settles the queued Play with a direct `play` (no time); the scrub report, sent before that play, is stale.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  const all: Step[] = [];
  const step = (out: Step) => { all.push(out); s = out.state; return out; };
  step(receive(s, st({ t: 0 })));
  step(receive(s, st({ t: 0, applied: 1, cause: 'cmd' })));
  assert.equal(s.phase, 'PAUSED');
  step(reduce(s, { type: 'PLAY' }));
  step(receive(s, st({ t: 0, playing: true, applied: 3, cause: 'cmd' })));
  step(receive(s, st({ t: 40, playing: true, applied: 3 })));
  step(reduce(s, { type: 'PAUSE' }));
  assert.equal(s.fresh, 4);
  step(reduce(s, { type: 'TIMEOUT', token: s.timer }));
  assert.equal(s.phase, 'LOST'); assert.equal(s.outstanding, null);
  step(reduce(s, { type: 'PLAY' }));
  assert.equal(s.queued, true);
  const stale = step(receive(s, st({ t: 41, playing: true, applied: 3 })));
  assert.equal(s.phase, 'LOST', 'a stale report changes nothing'); assert.deepEqual(stale.effects, []);
  assert.equal(s.queued, true);
  const took = step(receive(s, st({ t: 43, playing: false, applied: 4, cause: 'cmd' })));
  assert.equal(s.phase, 'PLAYING');
  assert.deepEqual(sent(took), [{ v: 1, type: 'play', id: 5 }, { v: 1, type: 'follow', id: 6, steamId64: null }]);
  step(receive(s, st({ t: 75, playing: false, applied: 4, cause: 'user' })));
  assert.equal(s.phase, 'PLAYING', 'the scrub report predates the play: display only');
  assert.equal(s.resumeT, 75, 'where the viewer is');
  assert.ok(all.slice(2).every(out => sent(out).every(m => m.type !== 'seek')), 'no seek at a report time');
}
{
  // A stale `ended` in LOST with nothing outstanding changes nothing, queued click or not (was: adopted PAUSED, or
  // the queued click replayed in place at its t). No re-arm: LOST's watchdog bounds the wait.
  const base = lostIdle({ fresh: 8, nextId: 9, display: disp({ playing: true, t: 60 }) });
  const idle = reduce(base, { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 7 }) });
  assert.equal(idle.state.phase, 'LOST'); assert.deepEqual(idle.effects, []); assert.equal(idle.state.display!.ended, true);
  for (const click of [{ type: 'PLAY' }, { type: 'PAUSE' }, { type: 'FOLLOW', steamId: A }] as SyncEvent[]) {
    const q = reduce(base, click).state;
    const out = reduce(q, { type: 'S-ENDED', msg: st({ phase: 'ended', t: 100, applied: 7 }) });
    assert.equal(out.state.phase, 'LOST', click.type); assert.deepEqual(out.effects, [], click.type);
    assert.equal(out.state.queued, true); assert.deepEqual(out.state.intent, q.intent, 'the queued click is kept');
  }
  // A queued target (a line or word click) is still replayed on any report: its time is the click's.
  const target = reduce(base, { type: 'SEEK', demo: DEMO, t: 22, line: false }).state;
  for (const msg of [st({ phase: 'ended', t: 100, applied: 7 }), st({ t: 61, applied: 7 })]) {
    const out = receive(target, msg);
    assert.equal(out.state.phase, 'SEEK', msg.phase);
    assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: 9, t: 22, play: false, follow: null }], msg.phase);
  }
}

// --- Round-2 review (2026-12-09): a reloaded viewer whose first report is ready or ended --------
// Table iii does not promise a new document's first report is idle or loading (L1 is `<= 4 Hz`, a cap; T1 is
// 1 Hz), so a document that loads the iframe URL's demo on its own can report `ready` with `applied` null first.
{
  // The reviewer's sequence (1): PLAYING, following A, at 39; the viewer reloads and its own fast load reports
  // ready at 0, `applied` null, three times. The first is a reload: `load` at 39, playing, following A. The rest
  // come from the document applying that load: no `load` per heartbeat (a slow apply would never finish).
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'loading', pct: 10, t: 0 })).state;
  assert.equal(s.phase, 'LOAD'); assert.equal(s.outstanding, 1);
  s = receive(s, st({ applied: 1, t: 0, cause: 'cmd' })).state;
  assert.equal(s.phase, 'PAUSED');
  s = reduce(s, { type: 'SEEK', demo: DEMO, t: 39, follow: A, line: true }).state;
  s = receive(s, st({ applied: 3, t: 39, playing: true, follow: A, followOk: true, cause: 'cmd' })).state;
  assert.equal(s.phase, 'PLAYING'); assert.equal(s.resumeT, 39);
  const own = st({ t: 0, playing: false, follow: null, applied: null });
  assert.equal(classify(s, own), 'S-OTHER', 'a document that has taken none of the commands');
  let out = receive(s, own);
  assert.equal(out.state.phase, 'LOAD');
  assert.deepEqual(sent(out), [{ v: 1, type: 'load', id: 4, demo: DEMO, t: 39, play: true, follow: A }]);
  assert.equal(out.state.resumeT, 39, 'the new document t 0 is not where the viewer was');
  for (let i = 0; i < 2; i++) {
    out = receive(out.state, own);
    assert.deepEqual(sent(out), [], 'no resend per heartbeat while the load may be applying');
    assert.equal(out.state.outstanding, 4); assert.equal(out.state.intent!.playing, true); assert.equal(out.state.intent!.follow, A);
  }
  out = receive(out.state, st({ applied: 4, t: 39, playing: true, follow: A, followOk: true, cause: 'cmd' }));
  assert.equal(out.state.phase, 'PLAYING'); assert.deepEqual(sent(out), []);
}
{
  // The same in PAUSED, LOST with nothing outstanding (it no longer re-arms forever), and an `ended` first report.
  for (const before of [make('PAUSED', { fresh: 9 }), lostIdle({ fresh: 9 })]) {
    for (const msg of [st({ t: 0, applied: null }), st({ phase: 'ended', t: 100, applied: null })]) {
      const out = receive(before, msg);
      assert.equal(out.state.phase, 'LOAD', `${before.phase} ${msg.phase}`);
      assert.deepEqual(sent(out), [{ v: 1, type: 'load', id: 10, demo: DEMO, t: 30, play: false, follow: null }]);
    }
  }
}
{
  // The reviewer's sequence (2): FAIL with resumeT 73, Retry, the remounted document reports ready at 0.
  // CONN x S-READY seeks to 73 (Retry keeps it), not to the report's 0: every report in CONN comes from a new
  // document, whatever `fresh` says (also before anything was ever applied, `fresh` 0).
  for (const fresh of [5, 0]) {
    const retried = reduce(make('FAIL', { resumeT: 73, fresh }), { type: 'RETRY' }).state;
    assert.equal(retried.phase, 'CONN');
    const out = receive(retried, st({ t: 0, applied: null }));
    assert.equal(out.state.phase, 'SEEK');
    assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: 10, t: 73, play: false, follow: null }], `fresh ${fresh}`);
    assert.equal(out.state.resumeT, 73);
    // Its later heartbeats (the seek may be applying) neither resend nor move resumeT; the ack settles.
    const beat = receive(out.state, st({ t: 0, applied: null }));
    assert.deepEqual(sent(beat), []); assert.equal(beat.state.resumeT, 73);
    assert.equal(receive(beat.state, st({ t: 73, applied: 10, cause: 'cmd' })).state.phase, 'PAUSED');
  }
  // At the first ENTER there is no resumeT: the viewer's own clock.
  const first = receive(reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state, st({ t: 8, applied: null }));
  assert.equal((sent(first)[0] as { t: number }).t, 8);
}
{
  // A report whose `applied` passed the outstanding load or seek: the document took a later play, pause or
  // follow but never the load or seek (a reload dropped it; ids rise and both channels are FIFO). Resend
  // `load(intent)` in LOAD, SEEK and LOST from SEEK; it never acknowledges.
  for (const phase of ['LOAD', 'SEEK', 'LOST'] as const) {
    const before = make(phase, { fresh: 6, resumeT: 30, intent: { demo: DEMO, t: phase === 'LOAD' ? null : 12, playing: false, follow: A }, dirty: true });
    const msg = st({ t: 0, applied: 9, cause: 'cmd' });
    assert.equal(classify(before, msg), 'S-OTHER', phase);
    const out = receive(before, msg);
    assert.equal(out.state.phase, 'LOAD', phase); assert.equal(out.state.outstanding, 10);
    assert.deepEqual(sent(out), [{ v: 1, type: 'load', id: 10, demo: DEMO, t: phase === 'LOAD' ? 30 : 12, play: false, follow: A }], phase);
    assert.equal(out.state.resumeT, 30, `${phase}: the new document's t is not where the viewer was`);
    const ended = receive(before, st({ phase: 'ended', t: 100, applied: 9 }));
    assert.equal(ended.state.phase, 'LOAD', `${phase} ended`);
  }
  // `applied` null with a load or seek outstanding that was sent before the host knew of the new document
  // (`docFrom` null: the last report came from an established one): it was sent to the old document, so the
  // reload dropped it. Resend `load` once; the new document's later heartbeats wait for that load.
  const established = make('SEEK', { fresh: 6, resumeT: 30, intent: { demo: DEMO, t: 12, playing: true, follow: A } });
  let reloaded = receive(established, st({ t: 0, applied: null }));
  assert.equal(reloaded.state.phase, 'LOAD');
  assert.deepEqual(sent(reloaded), [{ v: 1, type: 'load', id: 10, demo: DEMO, t: 12, play: true, follow: A }]);
  assert.equal(reloaded.state.docFrom, 10);
  reloaded = receive(reloaded.state, st({ t: 0, applied: null }));
  assert.deepEqual(sent(reloaded), []); assert.equal(reloaded.state.phase, 'SEEK');
  reloaded = receive(reloaded.state, st({ t: 12, applied: 10, playing: true, follow: A, cause: 'cmd' }));
  assert.equal(reloaded.state.phase, 'PLAYING'); assert.equal(reloaded.state.docFrom, null, 'established again');
  // `applied` below the outstanding command stays an ordinary report.
  assert.equal(classify(make('SEEK', { fresh: 6 }), st({ applied: 6 })), 'S-READY');
}
{
  // Before any acknowledgement (`fresh` 0) a reload cannot be told from a document still applying the first
  // seek: both report ready with `applied` null. The host waits as in SEEK, and a seek that has outlived SEEK's
  // watchdog is sent again (after 1, 3, 7, ... watchdogs: the gap doubles), so it neither ping-pongs SEEK/LOST
  // forever nor restarts a slow seek on every heartbeat.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ t: 0, applied: null })).state;
  assert.equal(s.phase, 'SEEK'); assert.equal(s.outstanding, 1);
  s = reduce(s, { type: 'PAUSE' }).state; // an int change while the seek is outstanding
  s = reduce(s, { type: 'FOLLOW', steamId: A }).state;
  const resent: number[] = [];
  for (let round = 1; round <= 8; round++) {
    s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
    assert.equal(s.phase, 'LOST', `round ${round}`);
    const out = receive(s, st({ t: 0, applied: null }));
    assert.equal(out.state.phase, 'SEEK', `round ${round}`);
    if (sent(out).length) {
      resent.push(round);
      assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: out.state.outstanding!, t: 0, play: false, follow: A }], `round ${round}`);
    }
    s = out.state;
  }
  assert.deepEqual(resent, [1, 3, 7], 'resent with exponential backoff, carrying the int changes');
  const ack = receive(s, st({ applied: s.outstanding, t: 0, follow: A, cause: 'cmd' }));
  assert.equal(ack.state.phase, 'PAUSED'); assert.equal(ack.state.intent!.follow, A);
  // A new command starts the count again.
  const clicked = reduce(s, { type: 'SEEK', demo: DEMO, t: 50, line: false }).state;
  assert.equal(clicked.waits, 0);
  // Reports of an established document (`applied` set, below the seek) only bound the wait: it receives the seek
  // in order, and a reload would show as `applied` null. Resent after 2, 4, 8 watchdogs; round 1's slow-seek
  // traces (the late acknowledgement after one watchdog) are unchanged.
  let e = reduce(make('PAUSED', { nextId: 2, fresh: 1 }), { type: 'SEEK', demo: DEMO, t: 60, line: false }).state;
  const again: number[] = [];
  for (let round = 1; round <= 8; round++) {
    e = reduce(e, { type: 'TIMEOUT', token: e.timer }).state;
    const out = receive(e, st({ t: 30, applied: 1 }));
    if (sent(out).length) { again.push(round); assert.equal((sent(out)[0] as { t: number }).t, 60); }
    e = out.state;
  }
  assert.deepEqual(again, [2, 4, 8]);
}
{
  // Before any acknowledgement, a load dropped by a reload: the new document reports ready on the demo with
  // `applied` null. LOAD no longer waits 60 s for FAIL: a ready report means the load now applies as a seek
  // would (table iii M1, same demo), so the host waits as in SEEK, retrying as above.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'loading', pct: 10, t: 0 })).state;
  assert.equal(s.phase, 'LOAD'); assert.equal(s.outstanding, 1);
  s = receive(s, st({ t: 0, applied: null })).state;
  assert.equal(s.phase, 'SEEK'); assert.equal(s.outstanding, 1);
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  const resend = receive(s, st({ t: 0, applied: null }));
  assert.deepEqual(sent(resend), [{ v: 1, type: 'seek', id: 3, t: 0, play: false, follow: null }], 'resent after one watchdog');
  s = resend.state; assert.equal(s.outstanding, 3);
  // A click made during LOAD (int) is sent as soon as the host waits as in SEEK.
  let c = receive(reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state, st({ phase: 'loading', pct: 10, t: 0 })).state;
  c = reduce(c, { type: 'SEEK', demo: DEMO, t: 44, follow: B, line: true }).state;
  const click = receive(c, st({ t: 0, applied: null }));
  assert.equal(click.state.phase, 'SEEK');
  assert.deepEqual(sent(click), [{ v: 1, type: 'seek', id: 3, t: 44, play: true, follow: B }]);
}
{
  // Round-2 soak (seeds 9025761, 60141574 at 150,000 walks): a stale `ended` in PLAYING. Play pressed during a
  // line click's seek that lands near the end; the settle sends `play` (dirty) and the viewer, already ended,
  // restarts from tick 1 (table iii M3). The `ended` report sent before it took that play must not make the host
  // PAUSED over a playing viewer (the next word click then paused it): it only updates the display.
  const s = make('PLAYING', { fresh: 8, display: disp({ playing: true }) });
  const stale = receive(s, st({ phase: 'ended', t: 100, applied: 6 }));
  assert.equal(stale.state.phase, 'PLAYING'); assert.equal(stale.state.intent!.playing, true);
  assert.equal(stale.state.display!.ended, true); assert.deepEqual(fx(stale.effects), ['timer']);
  const fresh = receive(stale.state, st({ phase: 'ended', t: 100, applied: 8, follow: A }));
  assert.equal(fresh.state.phase, 'PAUSED'); assert.equal(fresh.state.intent!.playing, false); assert.equal(fresh.state.intent!.follow, A);
}
{
  // LOST with nothing outstanding and only stale reports (applied below `fresh`): stay LOST without re-arming,
  // so LOST's watchdog bounds the wait (FAIL, Retry) instead of every report extending it.
  const s = lostIdle({ fresh: 9 });
  const out = receive(s, st({ applied: 8 }));
  assert.equal(out.state.phase, 'LOST'); assert.deepEqual(out.effects, []); assert.equal(out.state.timer, s.timer);
}

// --- Dock controls (2026-12-15): Stop ---------------------------------------------------------------
{
  // Stop, the seek's acknowledgement, then a camera change by the viewer's user: still stopped, and Play starts there.
  let s = reduce(make('PLAYING', { fresh: 9 }), { type: 'STOP', t: 41, follow: A }).state;
  s = receive(s, st({ applied: 10, t: 41.01, follow: A, cause: 'cmd' })).state;
  assert.equal(s.phase, 'PAUSED'); assert.equal(s.stopped, 41);
  s = receive(s, st({ applied: 10, t: 41.01, follow: null, cause: 'user' })).state;
  assert.equal(s.stopped, 41, 'turning the camera leaves it stopped');
  const play = reduce(s, { type: 'PLAY' });
  assert.equal(play.state.stopped, null); assert.deepEqual(sent(play), [{ v: 1, type: 'play', id: 11 }]);
  // The viewer's own play, its own scrub, a line and a word all end it; pausing or a hidden page does not.
  assert.equal(receive(s, st({ applied: 10, t: 41.2, playing: true, cause: 'user' })).state.stopped, null);
  assert.equal(receive(s, st({ applied: 10, t: 70, cause: 'user' })).state.stopped, null);
  assert.equal(receive(s, st({ phase: 'ended', applied: 10, t: 100, cause: 'user' })).state.stopped, null);
  assert.equal(reduce(s, { type: 'SEEK', demo: DEMO, t: 3, line: false }).state.stopped, null);
  assert.equal(reduce(s, { type: 'SEEK', demo: OTHER, t: 3, line: true }).state.stopped, null);
  assert.equal(reduce(reduce(s, { type: 'HIDDEN' }).state, { type: 'VISIBLE' }).state.stopped, 41);
  assert.equal(reduce(s, { type: 'LEAVE' }).state.stopped, null);
  // Stop while a playing load is on its way: the load's acknowledgement is answered with the paused seek.
  const loading = reduce(make('LOAD', { intent: { demo: DEMO, t: null, playing: true, follow: null } }), { type: 'STOP', t: 5 }).state;
  assert.deepEqual(sent(receive(loading, st({ applied: 7, playing: true }))), [{ v: 1, type: 'seek', id: 10, t: 5, play: false, follow: null }]);
  // Play pressed while the Stop's seek is outstanding wins.
  const back = reduce(reduce(make('PLAYING'), { type: 'STOP', t: 5 }).state, { type: 'PLAY' }).state;
  assert.equal(back.stopped, null);
  assert.deepEqual(sent(receive(back, st({ applied: 10, t: 5 }))).map(m => m.type), ['play', 'follow']);
}

// --- Balance (2026-12-22) -----------------------------------------------------------------------------
{
  // Chosen before opening: told after the first load or seek and its mute, once, and again to a new document.
  let s = reduce(initialSyncState(), { type: 'MIX', mix: -2 }).state;
  s = reduce(s, { type: 'ENTER', demo: DEMO, watchable: true }).state;
  assert.deepEqual(s.mix, { value: -2, known: false, id: null });
  let out = receive(s, st({ t: 0, muted: false, mix: 0 }));
  assert.deepEqual(fx(out.effects), ['send:seek', 'send:mute', 'send:mix', 'timer']);
  assert.deepEqual(mixes(out), [{ v: 1, type: 'mix', id: 3, mix: -2 }]); assert.equal(out.state.mix.known, true);
  out = receive(out.state, st({ t: 0, applied: 1, cause: 'cmd', muted: false, mix: 0 }));
  assert.equal(out.state.phase, 'PAUSED'); assert.deepEqual(mixes(out), []);
  assert.deepEqual(reduce(out.state, { type: 'MIX', mix: -2 }), { state: out.state, effects: [] }, 'no change, nothing sent');
  // A viewer's report never changes the preference: an embed has no control of its own.
  out = receive(out.state, st({ t: 0, applied: 3, cause: 'user', muted: false, mix: 3 }));
  assert.equal(out.state.mix.value, -2);
  assert.deepEqual(mixes(out).map(m => m.mix), [-2], 'one that saw the last mix and differs is told again');
  assert.deepEqual(mixes(receive(out.state, st({ t: 0, applied: 3, muted: false, mix: 3 }))), [], 'once, until that one is seen');
  out = receive(out.state, st({ t: 0, applied: null, muted: false, mix: 0 }));
  assert.deepEqual(mixes(out).map(m => m.mix), [-2], 'the reloaded document is told');
  s = reduce(out.state, { type: 'LEAVE' }).state; assert.deepEqual(s.mix, { value: -2, known: false, id: null });
}
{
  // A viewer that does not know the command is never sent it, and shows no slider (`known`).
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  const out = receive(s, st({ t: 0, muted: false }));
  assert.deepEqual(mixes(out), []); assert.equal(out.state.mix.known, false);
  s = receive(out.state, st({ t: 0, applied: 1, cause: 'cmd', muted: false })).state;
  const later = reduce(s, { type: 'MIX', mix: 1 }); assert.deepEqual(later.effects, []); assert.equal(later.state.mix.value, 1);
}
{
  // Acknowledged by its own id before the outstanding seek lands: neither the seek's acknowledgement nor a reload.
  const s = reduce(make('SEEK', { fresh: 6, mix: { value: 0, known: true, id: 1 } }), { type: 'MIX', mix: 1 }).state; // mix #10 after seek #7
  const early = receive(s, st({ applied: 10, t: 30, cause: 'cmd', muted: false, mix: 1 }));
  assert.equal(early.state.phase, 'SEEK'); assert.equal(early.state.outstanding, 7); assert.deepEqual(early.effects, []);
  assert.equal(receive(early.state, st({ applied: 7, t: 12, cause: 'cmd', muted: false, mix: 1 })).state.phase, 'PAUSED');
}
for (const mix of [-3, 0, 3]) assert.equal(parseViewerState(st({ mix }))?.mix, mix);
for (const mix of [-4, 4, .5, NaN, '1', null]) assert.equal(parseViewerState({ ...st(), mix }), null);
assert.equal('mix' in parseViewerState(st())!, false);

// --- Mute (2026-12-15) --------------------------------------------------------------------------------
{
  // The preference set before opening goes to the viewer in the same step as the first command, after it.
  let s = reduce(initialSyncState(), { type: 'MUTE', muted: true }).state;
  s = reduce(s, { type: 'ENTER', demo: DEMO, watchable: true }).state;
  let out = receive(s, st({ t: 0, muted: false }));
  assert.deepEqual(fx(out.effects), ['send:seek', 'send:mute', 'timer']);
  assert.deepEqual(mutes(out), [{ v: 1, type: 'mute', id: 2, muted: true }]);
  // Covered by the seek's acknowledgement, as a play or pause sent meanwhile would be.
  out = receive(out.state, st({ t: 0, applied: 1, cause: 'cmd', muted: true }));
  assert.equal(out.state.phase, 'PAUSED'); assert.equal(out.state.mute.pending, null); assert.deepEqual(mutes(out), []);
  // The viewer's own control becomes the preference; the page's echo of it sends nothing.
  out = receive(out.state, st({ t: 0, applied: 1, cause: 'user', muted: false }));
  assert.deepEqual(fx(out.effects), ['muted', 'timer']); assert.equal(out.state.mute.on, false);
  assert.deepEqual(reduce(out.state, { type: 'MUTE', muted: false }), { state: out.state, effects: [] });
  // LEAVE and a new ENTER keep the preference; the new document is told again.
  s = reduce(reduce(out.state, { type: 'MUTE', muted: true }).state, { type: 'LEAVE' }).state;
  assert.equal(s.mute.on, true); assert.equal(s.mute.id, null);
}
{
  // A report that left before the last mute arrived never overrules it, whatever its cause.
  const s = reduce(make('PLAYING', { fresh: 9 }), { type: 'MUTE', muted: true }).state; // mute #10
  const early = receive(s, st({ applied: 9, playing: true, cause: 'user', muted: false }));
  assert.deepEqual(fx(early.effects), ['timer']); assert.equal(early.state.mute.on, true);
  const seen = receive(early.state, st({ applied: 10, playing: true, cause: 'cmd', muted: true }));
  assert.equal(seen.state.mute.pending, null); assert.equal(seen.state.phase, 'PLAYING');
  // A report that has seen it and still differs without a user's cause is told the preference again.
  assert.deepEqual(mutes(receive(seen.state, st({ applied: 10, playing: true, muted: false }))), [{ v: 1, type: 'mute', id: 11, muted: true }]);
}
{
  // Acknowledged by its own id before the outstanding seek lands: neither the seek's acknowledgement nor a reload.
  const s = reduce(make('SEEK', { fresh: 6 }), { type: 'MUTE', muted: true }).state; // mute #10 after seek #7
  const jumped = receive(s, st({ applied: 10, t: 30, cause: 'cmd', muted: true }));
  assert.equal(jumped.state.phase, 'SEEK'); assert.equal(jumped.state.outstanding, 7); assert.deepEqual(jumped.effects, []);
  assert.equal(jumped.state.fresh, 6); assert.equal(jumped.state.mute.pending, null);
  assert.equal(receive(jumped.state, st({ applied: 7, t: 12, cause: 'cmd', muted: true })).state.phase, 'PAUSED');
  // From a new document it does not make that document look like the one that took the load: where the viewer was stands.
  let r = receive(make('PLAYING', { fresh: 9, resumeT: 39 }), st({ t: 0 })).state; // load #10, mute #11
  assert.equal(r.phase, 'LOAD');
  r = receive(r, st({ t: 0, applied: 11, cause: 'cmd', muted: false })).state;
  assert.equal(r.resumeT, 39); assert.equal(r.outstanding, 10); assert.equal(r.docFrom, 10);
}
{
  // The viewer's own control used while the demo loads counts at once, though nothing is acknowledged yet.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'loading', pct: 10, t: 0, muted: false })).state;
  s = receive(s, st({ phase: 'loading', pct: 15, t: 0, muted: false })).state;
  const own = receive(s, st({ phase: 'loading', pct: 20, t: 0, muted: true, cause: 'user' }));
  assert.equal(own.state.mute.on, true); assert.equal(own.effects[0].type, 'muted'); assert.deepEqual(mutes(own), []);
  // But not while the document has only its own default: the page is muted and the mute has not arrived yet.
  let quiet = reduce(reduce(initialSyncState(), { type: 'MUTE', muted: true }).state, { type: 'ENTER', demo: DEMO, watchable: true }).state;
  quiet = receive(receive(quiet, st({ t: 0, muted: false })).state, st({ t: 0, muted: false })).state;
  assert.equal(receive(quiet, st({ t: 9, muted: false, cause: 'user' })).state.mute.on, true, 'a scrub does not unmute the site');
  // A change made on the page during a seek, covered by the seek's acknowledgement, is sent again on its own: the
  // acknowledgement does not say whether it had arrived.
  const sure = receive(reduce(make('SEEK'), { type: 'MUTE', muted: true }).state, st({ applied: 7, t: 12, cause: 'cmd', muted: true }));
  assert.deepEqual(mutes(sure), [{ v: 1, type: 'mute', id: 11, muted: true }]); assert.equal(sure.state.mute.during, null);
}
{
  // A viewer that does not know the command: no `muted`, no acknowledgement. It is followed as before.
  let s = reduce(make('PLAYING', { fresh: 9 }), { type: 'MUTE', muted: true }).state;
  const out = receive(s, st({ applied: 9, t: 50, playing: false, cause: 'user' }));
  assert.equal(out.state.phase, 'PAUSED'); assert.deepEqual(mutes(out), []); assert.equal(out.state.mute.on, true);
  s = reduce(out.state, { type: 'PLAY' }).state;
  assert.equal(receive(s, st({ applied: 11, playing: true, cause: 'cmd' })).state.phase, 'PLAYING');
}
{
  // The viewer reports a mute at once, while it loads too, with the old `applied` and the same `pct`.
  // The host does not answer that with another load and mute: one round, not a storm.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state, sends = 0;
  const viewer = { muted: false, queue: [st({ phase: 'loading', pct: 10, t: 0, muted: false })] };
  const hear = () => { for (let n = 0; viewer.queue.length && n < 1000; n++) for (const effect of (() => { const out = receive(s, viewer.queue.shift()!); s = out.state; return out.effects; })())
    if (effect.type === 'send') { sends++; if (effect.msg.type === 'mute') { viewer.muted = effect.msg.muted; viewer.queue.push(st({ phase: 'loading', pct: 10, t: 0, muted: viewer.muted, cause: 'cmd' })); } } };
  hear(); assert.equal(sends, 2, 'load, mute'); assert.equal(s.phase, 'LOAD');
  // A heartbeat without an advance still has the load sent again (a reload may have dropped it): one round more.
  viewer.queue.push(st({ phase: 'loading', pct: 10, t: 0, muted: false })); hear(); assert.equal(sends, 4);
}
{
  // Retry: the remounted document is told again.
  const s = reduce(make('FAIL', { mute: { on: true, id: 3, pending: null, during: null, seen: null, since: [] } }), { type: 'RETRY' }).state;
  assert.deepEqual(mutes(receive(s, st({ t: 0 }))), [{ v: 1, type: 'mute', id: 11, muted: true }]);
}

// --- Classification ------------------------------------------------------------------------------
{
  const s = make('SEEK');
  assert.equal(classify(s, st({ demo: OTHER })), 'S-OTHER');
  assert.equal(classify(s, st({ phase: 'idle' })), 'S-OTHER');
  assert.equal(classify(s, st({ phase: 'loading' })), 'S-LOADING');
  assert.equal(classify(s, st({ phase: 'failed' })), 'S-FAILED');
  assert.equal(classify(s, st({ phase: 'ended', applied: 7 })), 'S-ENDED');
  assert.equal(classify(s, st({ applied: 7 })), 'S-ACK');
  assert.equal(classify(s, st({ applied: 6 })), 'S-READY');
  assert.equal(classify(make('PAUSED'), st({ applied: 7 })), 'S-READY', 'nothing outstanding');
  assert.equal(classify(initialSyncState(), st()), 'S-OTHER');
}

// --- Message parsing (row "bad origin, source, version or schema") --------------------------------
{
  const good = st({ follow: A, pct: 5, exact: true });
  assert.deepEqual(parseViewerState(JSON.parse(JSON.stringify(good))), good);
  for (const bad of [null, 'state', [], { ...good, v: 2 }, { ...good, type: 'ping' }, { ...good, phase: 'paused' },
    { ...good, follow: Number(A) }, { ...good, follow: A.slice(1) }, { ...good, follow: A + '0' }, { ...good, t: Number.NaN },
    { ...good, t: -1 }, { ...good, applied: 0 }, { ...good, applied: 1.5 }, { ...good, cause: 'bot' }, { ...good, playing: 'yes' },
    { ...good, demo: 42 }, { ...good, exact: 'no' }, { ...good, muted: 1 }, { ...good, followOk: undefined }])
    assert.equal(parseViewerState(bad), null, JSON.stringify(bad));
  const s = make('PAUSED');
  assert.equal(receive(s, { ...good, follow: Number(A) }).state.bad, 1, 'a numeric SteamID64 is a bad message');
  assert.equal(receive(s, st({ cause: 'user', playing: true })).state.phase, 'PLAYING');
  assert.equal(JSON.stringify(st({ follow: A })).includes(`"follow":"${A}"`), true, 'SteamID64 stays a string on the wire');
}

// --- Embed URL and watchability ------------------------------------------------------------------
{
  assert.equal(watchEmbedUrl(DEMO), `/watch/?embed=1&demo=${DEMO}`);
  assert.throws(() => watchEmbedUrl('../x'));
  // The deployed record carries no switch; the operator's switch is watch-link.ts `watchLinkEnabled` (test-watch-link.ts).
  const record = { id: DEMO, name: 'synthetic.dem', map: 'test_map', recorded_at: null, watchable: true, url: `https://demos.example.test/${DEMO}.dem`, bytes: 1 };
  assert.equal(watchableDemo(DEMO, record, watchHref), true);
  assert.equal(watchableDemo(DEMO, { ...record, watchable: false }, watchHref), false);
  assert.equal(watchableDemo(DEMO, { ...record, url: `https://demos.example.test/${OTHER}.dem` }, watchHref), false);
  assert.equal(watchableDemo(DEMO, { ...record, id: OTHER }, watchHref), false);
  assert.equal(watchableDemo(DEMO, { ...record, url: undefined }, watchHref), false);
  assert.equal(watchableDemo(DEMO, null, watchHref), false);
}

// --- Traces through a minimal fake viewer (table iii behaviour) ----------------------------------
{
  // Cold start: the iframe URL already loads the demo; the controller must not sit in LOAD.
  let s = reduce(initialSyncState(), { type: 'ENTER', demo: DEMO, watchable: true }).state;
  s = receive(s, st({ phase: 'idle', demo: null, t: 0 })).state;                       // S-OTHER: load #1, mute #2
  assert.equal(s.phase, 'LOAD'); assert.equal(s.outstanding, 1);
  s = receive(s, st({ phase: 'loading', pct: 40, t: 0 })).state;                        // first progress: load #3 (pending), mute #4
  assert.equal(s.outstanding, 3);
  s = receive(s, st({ phase: 'loading', pct: 80, t: 0 })).state;                        // an advance: no resend
  assert.equal(s.outstanding, 3);
  s = receive(s, st({ phase: 'ready', applied: 3, t: 0 })).state;                       // S-ACK
  assert.equal(s.phase, 'PAUSED');
  // Line click: seek 1 s before the line, playing, following its speaker.
  let out = reduce(s, { type: 'SEEK', demo: DEMO, t: 61 - 1, follow: A, line: true });
  assert.deepEqual(sent(out), [{ v: 1, type: 'seek', id: 5, t: 60, play: true, follow: A }]);
  s = out.state;
  s = receive(s, st({ applied: 3, t: 50 })).state;                                      // heartbeat: still SEEK
  assert.equal(s.phase, 'SEEK');
  out = receive(s, st({ applied: 5, t: 60, playing: true, follow: A, followOk: true }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(sent(out).length, 0);
  s = out.state;
  // A two-second viewer stall: LOST, then the viewer's clock is adopted with no host seek.
  s = reduce(s, { type: 'TIMEOUT', token: s.timer }).state;
  assert.equal(s.phase, 'LOST');
  out = receive(s, st({ applied: 5, t: 62.4, playing: true, follow: A, followOk: true }));
  assert.equal(out.state.phase, 'PLAYING'); assert.equal(sent(out).length, 0);
  s = out.state;
  // An untimed line while playing: pause first, then the clip; then the viewer's play stops LinePlayer.
  out = reduce(s, { type: 'UNTIMED', demo: DEMO, clipId: 'clip-untimed' });
  assert.deepEqual(fx(out.effects).slice(0, 2), ['send:pause', 'playClip']);
  s = receive(out.state, st({ t: 63, playing: false, applied: 7 })).state;
  out = receive(s, st({ t: 63, playing: true, cause: 'user', applied: 7 }));
  assert.equal(out.effects[0].type, 'stopLinePlayer'); assert.equal(out.state.phase, 'PLAYING');
}

// --- Invariants over random walks ----------------------------------------------------------------
{
  let seed = 0x5eed;
  const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  // The viewer reports the demo the host asked for (after a "line from another demo" too), or another one.
  const messages = (s: SyncState): unknown[] => {
    const demo = s.intent?.demo ?? DEMO, other = demo === DEMO ? OTHER : DEMO;
    return [
      st({ phase: 'idle', demo: null }), st({ demo, phase: 'loading', pct: Math.floor(random() * 100) }), st({ demo, phase: 'failed' }),
      st({ demo, phase: 'ended', t: 100, applied: pick([null, s.outstanding]) }),
      st({ demo, applied: s.outstanding, playing: random() < 0.5, t: random() * 100 }),
      st({ demo, playing: random() < 0.5, cause: pick(['user', 'clock', 'cmd'] as const), follow: pick([null, A, B]),
        applied: pick([null, s.fresh || null, s.nextId - 1 || null]) }),
      st({ demo, playing: random() < 0.5, applied: pick([null, 1, s.fresh || null]) }),
      // Reports that have seen every command (fresh), weighted up: only they move PAUSED and PLAYING.
      ...[0, 1, 2].map(() => st({ demo, playing: random() < 0.5, applied: Math.max(s.fresh, s.nextId - 1) || null,
        cause: pick(['clock', 'cmd', 'user'] as const), follow: pick([null, A, B]) })),
      st({ demo: other }), { v: 1, type: 'state', follow: Number(A) }];
  };
  const events = (s: SyncState): SyncEvent[] => [
    { type: 'ENTER', demo: DEMO, watchable: true }, { type: 'RETRY' }, { type: 'PLAY' }, { type: 'PAUSE' },
    { type: 'SEEK', demo: DEMO, t: random() * 100, follow: pick([A, B, null]), line: random() < 0.5 },
    { type: 'SEEK', demo: pick([DEMO, OTHER]), t: random() * 100, line: true },
    { type: 'UNTIMED', demo: DEMO, clipId: 'c' }, { type: 'FOLLOW', steamId: pick([A, null]) },
    { type: 'STOP', t: random() * 100 }, { type: 'MUTE', muted: random() < 0.5 },
    { type: 'TIMEOUT', token: s.timer }, { type: 'HIDDEN' }, { type: 'VISIBLE' }, { type: 'DATA_REFETCHED' }, { type: 'LEAVE' }];
  // While the page is hidden nobody can click it, its timers are stopped and the
  // viewer reports no user action; only viewer messages, VISIBLE, LEAVE and refetches occur.
  const hiddenEvents: SyncEvent[] = [{ type: 'VISIBLE' }, { type: 'LEAVE' }, { type: 'DATA_REFETCHED' }, { type: 'HIDDEN' }];
  let steps = 0, hiddenSteps = 0, agreeChecks = 0, hiddenAgreeChecks = 0;
  for (let walk = 0; walk < 1200; walk++) {
    // Half the walks start cold; the others start in a live phase, possibly hidden, with the viewer
    // last reported playing or not, so the agreement invariants below see many hidden reports.
    let s = walk % 2 === 0 ? initialSyncState() : (() => {
      const phase = pick(PHASES.filter(p => p !== 'OFF'));
      const hidden = random() < 0.5;
      const start = make(phase, { display: phase === 'CONN' ? null : disp({ playing: random() < 0.5 }) });
      return hidden ? reduce(start, { type: 'HIDDEN' }).state : start;
    })();
    for (let i = 0; i < 60; i++) {
      const message = () => { let m = pick(messages(s)) as { cause?: string }; if (s.hidden && m.cause === 'user') m = { ...m, cause: 'clock' }; return m; };
      const isMessage = random() < 0.45;
      const raw = isMessage ? message() : undefined;
      const out = isMessage ? receive(s, raw) : reduce(s, pick(s.hidden ? hiddenEvents : events(s)));
      // The host phase agrees with the viewer's report: S-READY in PAUSED/PLAYING takes a fresh report's
      // `playing`, except that a hidden page never plays (it pauses the viewer instead); a stale report
      // (`applied` below `fresh`) changes nothing.
      const parsed = raw === undefined ? null : parseViewerState(raw);
      const fresh = parsed !== null && (parsed.applied === null ? s.fresh === 0 : parsed.applied >= s.fresh);
      if (parsed && !fresh && (s.phase === 'PAUSED' || s.phase === 'PLAYING') && classify(s, parsed) === 'S-READY')
        assert.equal(out.state.phase, s.phase, 'a stale report changes nothing');

      if (parsed && fresh && (s.phase === 'PAUSED' || s.phase === 'PLAYING') && classify(s, parsed) === 'S-READY') {
        agreeChecks++; if (s.hidden) hiddenAgreeChecks++;
        if (!s.hidden) assert.equal(out.state.phase, parsed.playing ? 'PLAYING' : 'PAUSED', 'phase follows the viewer');
        else {
          assert.equal(out.state.phase, 'PAUSED');
          if (parsed.playing) assert.ok(sent(out).some(m => m.type === 'pause'), 'a playing viewer is paused while hidden');
        }
      }
      assert.ok(!(out.state.hidden && out.state.phase === 'PLAYING'), 'never PLAYING while hidden');
      if (s.hidden) hiddenSteps++;
      const kinds = fx(out.effects);
      for (const [index, effect] of out.effects.entries()) {
        if (effect.type !== 'send') continue;
        const msg = effect.msg as Record<string, unknown>;
        const plays = msg.type === 'play' || ((msg.type === 'load' || msg.type === 'seek') && msg.play === true);
        if (plays) assert.ok(kinds.slice(0, index).includes('stopLinePlayer'), 'LinePlayer stops before the viewer may play');
        if (plays) assert.ok(!out.state.hidden, 'nothing is told to play while the page is hidden');
        for (const key of ['follow', 'steamId64'] as const)
          if (key in msg) assert.ok(msg[key] === null || (typeof msg[key] === 'string' && /^[0-9]{17}$/.test(msg[key] as string)));
        if ('t' in msg) assert.ok(Number.isFinite(msg.t) && (msg.t as number) >= 0);
        assert.ok(Number.isSafeInteger(msg.id) && (msg.id as number) >= 1);
        if (out.state.phase === 'OFF') assert.fail('nothing is sent from OFF');
      }
      if (out.state.phase === 'OFF' || out.state.phase === 'FAIL') assert.ok(!kinds.includes('timer'), 'no watchdog in OFF or FAIL');
      if (out.state.hidden) assert.ok(!kinds.includes('timer'), 'no watchdog while hidden');
      if (out.state.phase !== 'OFF') assert.ok(out.state.intent && out.state.mount >= 1);
      if (out.state.phase !== 'LOST') assert.equal(out.state.queued, false);
      if (out.state.stopped !== null) assert.equal(out.state.intent!.playing, false, 'a stopped demo is not playing');
      s = out.state; steps++;
    }
  }
  assert.equal(steps, 72_000);
  assert.ok(hiddenSteps > 1000, 'the walk spends time hidden');
  assert.ok(agreeChecks > 100, `the agreement invariant is exercised (${agreeChecks})`);
  if (process.env.SYNC_WALK_STATS) console.log(`walk: ${steps} steps, ${hiddenSteps} hidden, ${agreeChecks} agreement checks (${hiddenAgreeChecks} hidden)`);

  // A focused walk in the settled phases: ready reports of every cause (weighted to fresh ones: only they
  // move the phase), late and stale acknowledgements,
  // play, pause, line clicks, timeouts and visibility. The phase must always agree with the last report
  // (PAUSED while hidden, with the viewer told to pause), and the host is never PLAYING while hidden.
  let focused = 0, focusedHidden = 0;
  // 280 walks (was 200; amended 2026-12-09, round 2): a report with `applied` null after an acknowledgement is now
  // a reload (S-OTHER, LOAD), which ends more of these walks' time in the settled phases. 360 (2026-12-15): the new
  // rows above moved the random sequence, and this one spent less time hidden.
  for (let walk = 0; walk < 360; walk++) {
    let s = make(pick(['PAUSED', 'PLAYING'] as const), { display: disp({ playing: random() < 0.5 }) });
    if (random() < 0.5) s = reduce(s, { type: 'HIDDEN' }).state;
    for (let i = 0; i < 50; i++) {
      const r = random();
      if (r < 0.6) {
        // The newest command that says where the viewer is: a mute follows the load or seek that told a new document.
        const newest = s.outstanding ?? s.nextId - 1;
        const raw = st({ playing: random() < 0.5, t: random() * 100, applied: pick([null, 1, s.outstanding, newest, newest, newest]),
          cause: s.hidden ? pick(['clock', 'cmd'] as const) : pick(['user', 'clock', 'cmd'] as const) });
        const kind = classify(s, raw);
        const out = receive(s, raw);
        const fresh = raw.applied === null ? s.fresh === 0 : raw.applied >= s.fresh;
        if (kind === 'S-READY' && !fresh && (s.phase === 'PAUSED' || s.phase === 'PLAYING')) assert.equal(out.state.phase, s.phase);
        if (kind === 'S-READY' && fresh && (s.phase === 'PAUSED' || s.phase === 'PLAYING')) {
          focused++;
          if (s.hidden) {
            focusedHidden++;
            assert.equal(out.state.phase, 'PAUSED');
            if (raw.playing) assert.ok(sent(out).some(m => m.type === 'pause'));
          } else assert.equal(out.state.phase, raw.playing ? 'PLAYING' : 'PAUSED');
        }
        s = out.state;
      } else {
        const visible: SyncEvent[] = [{ type: 'PLAY' }, { type: 'PAUSE' }, { type: 'SEEK', demo: DEMO, t: random() * 100, follow: A, line: true },
          { type: 'UNTIMED', demo: DEMO, clipId: 'c' }, { type: 'TIMEOUT', token: s.timer }, { type: 'HIDDEN' }];
        s = reduce(s, pick(s.hidden ? [{ type: 'VISIBLE' }, { type: 'TIMEOUT', token: s.timer }] as SyncEvent[] : visible)).state;
      }
      assert.ok(!(s.hidden && s.phase === 'PLAYING'), 'never PLAYING while hidden');
      if (s.phase === 'FAIL') break;
    }
  }
  assert.ok(focused > 1000 && focusedHidden > 200, `focused walk exercised (${focused}, ${focusedHidden} hidden)`);
  if (process.env.SYNC_WALK_STATS) console.log(`focused walk: ${focused} agreement checks, ${focusedHidden} hidden`);

  // Round 3 (2026-12-09): LOST with nothing outstanding, clicks queued or not, then ready and ended reports, stale
  // (from before the last direct command) or fresh. A stale report changes nothing unless a queued target is
  // replayed; a queued click without a target is settled with direct commands; no seek ever carries a report's t.
  let lostStale = 0, lostSettled = 0;
  for (let walk = 0; walk < 600; walk++) {
    const fresh = 2 + Math.floor(random() * 6);
    let s = lostIdle({ fresh, nextId: fresh + 1, intent: { demo: DEMO, t: null, playing: random() < 0.5, follow: pick([null, A]) },
      display: disp({ playing: random() < 0.5, t: random() * 100 }) });
    const clicks: SyncEvent[] = [{ type: 'PLAY' }, { type: 'PAUSE' }, { type: 'FOLLOW', steamId: pick([A, B, null]) },
      { type: 'UNTIMED', demo: DEMO, clipId: 'c' }, { type: 'HIDDEN' }, { type: 'SEEK', demo: DEMO, t: random() * 100, line: random() < 0.5 }];
    // Nobody clicks a hidden page: HIDDEN ends the clicks.
    for (let n = Math.floor(random() * 3); n > 0 && !s.hidden; n--) s = reduce(s, pick(clicks)).state;
    for (let i = 0; i < 8 && s.phase === 'LOST'; i++) {
      const stale = random() < 0.6;
      const msg = st({ phase: random() < 0.3 ? 'ended' : 'ready', t: random() * 100, playing: random() < 0.5, follow: pick([null, A, B]),
        applied: stale ? 1 + Math.floor(random() * (s.fresh - 1)) : s.fresh + Math.floor(random() * 2), cause: pick(['clock', 'cmd', 'user'] as const) });
      if (msg.applied! >= s.nextId) msg.applied = s.fresh;
      const target = s.queued && s.intent!.t !== null;
      const out = receive(s, msg);
      const seeks = sent(out).filter(m => m.type === 'seek') as { t: number }[];
      if (target) assert.ok(seeks.length === 1 && seeks[0].t === s.intent!.t, 'a queued target is replayed at its own time');
      else assert.deepEqual(seeks, [], 'no seek at a report time');
      assert.ok(!(out.state.hidden && out.state.phase === 'PLAYING'), 'never PLAYING while hidden');
      if (!target && stale) {
        lostStale++;
        assert.equal(out.state.phase, 'LOST'); assert.deepEqual(sent(out), []);
        assert.deepEqual(out.state.intent, s.intent); assert.equal(out.state.queued, s.queued);
      }
      if (!target && !stale && s.queued) {
        lostSettled++;
        assert.ok(out.state.phase === 'PAUSED' || out.state.phase === 'PLAYING');
        const kinds = sent(out).map(m => m.type);
        assert.ok(kinds.includes('follow') && (kinds.includes('play') || kinds.includes('pause')), 'the settle sends play state and follow');
      }
      s = out.state;
    }
  }
  assert.ok(lostStale > 300 && lostSettled > 100, `LOST walk exercised (${lostStale} stale, ${lostSettled} settled)`);
  if (process.env.SYNC_WALK_STATS) console.log(`LOST walk: ${lostStale} stale reports, ${lostSettled} queued settles`);
}

// --- The driver: one watchdog, effects in order ---------------------------------------------------
{
  const timers = new Map<number, () => void>();
  let handle = 0;
  const log: string[] = [];
  const driver = new SyncDriver({
    post: msg => log.push('post:' + msg.type), stopHostPlayers: () => log.push('stopHost'), stopLinePlayer: () => log.push('stopLine'),
    playClip: id => log.push('clip:' + id), fetchIndex: () => log.push('index'), setMuted: muted => log.push('muted:' + muted), changed: () => {},
    setTimeout: (run) => { timers.set(++handle, run); return handle; }, clearTimeout: id => { timers.delete(id as number); },
  });
  driver.dispatch({ type: 'ENTER', demo: DEMO, watchable: true });
  assert.deepEqual(log, ['stopHost', 'index']); assert.equal(timers.size, 1);
  driver.receive(st({ phase: 'idle', demo: null }));
  assert.equal(timers.size, 1, 'one watchdog at a time');
  driver.receive(st({ applied: 1 }));
  assert.equal(driver.state.phase, 'PAUSED');
  const [[fired, run]] = [...timers.entries()];
  timers.delete(fired); run();
  assert.equal(driver.state.phase, 'LOST');
  driver.receive({ v: 1, type: 'state', follow: 1 });
  assert.equal(driver.state.bad, 1);
  driver.receive(st({ applied: 2, muted: true, cause: 'user' }));
  assert.equal(log.pop(), 'muted:true');
  driver.dispatch({ type: 'LEAVE' });
  assert.equal(timers.size, 0); assert.equal(driver.state.phase, 'OFF');
  assert.deepEqual(log, ['stopHost', 'index', 'post:load', 'post:mute']);
}

console.log(`sync controller ok: ${cells} table cells, ${ROWS.length} rows x ${PHASES.length} states`);

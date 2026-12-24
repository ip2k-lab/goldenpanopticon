// Model check of the host sync reducer (sync-controller.ts, table iv of the item-3 design) against a
// fake viewer built from table iii, on a virtual clock. The real SyncDriver runs the real watchdogs.
// Each walk enters the synced view, then alternates an active stretch (host clicks offered by the dock,
// viewer-side user actions, random message latency, viewer stalls, slow seeks, iframe reloads, page
// hidden/visible) with a settle stretch (no user, no stall, short latency). At the first quiescent point
// of every settle stretch it asserts:
// - progress: the host is PAUSED or PLAYING (never stuck in CONN, LOAD, SEEK or LOST); a page still hidden with
//   the host waiting is made visible first (no watchdog runs while hidden; see settle);
// - agreement: the host's phase and intent agree with the viewer on playing, follow and demo;
// - the ledger: every host command (Play, Pause, Unfollow, line click, word click, another demo) is
//   reflected in the viewer unless a later host command, a later viewer-side user action, the clock
//   reaching the end or the page going hidden superseded it (a supersede voids, it never sets);
// - resume: a reloaded viewer resumes near where it was, not at 0;
// - never double audio: at quiescence, and whenever the viewer reports playing after it has seen every
//   command sent before the page's LinePlayer started;
// - no jump (round 3, 2026-12-09): a `seek` sent with no host target pending (`intent.t` null: "in place", at the
//   viewer's clock) must not move an established viewer document. Two buckets, judged when the viewer takes the
//   command: `stale-seek`, one issued while handling a stale report (`applied` below `fresh`; no threshold), and
//   `jump`, one more than 5 s from where the viewer is (its user's scrub, or its clock, since that report).
//   Not judged (disclosed): the backoff resend of an unacknowledged load or seek in LOST (`awaitSeek`), whose `t`
//   is the outstanding command's own, not a report's. If the original lands late and the viewer's user scrubs
//   before the resend lands, the resend moves it back; counted as coverage `resend-jump` (13 of 400,000 soak walks).
// Deterministic: walk i uses seed SEED + i (SYNC_MODEL_SEED changes the base; 10,000 walks take ~4 s).
// SYNC_MODEL_WALKS=n changes the count, SYNC_MODEL_REPORT=1 prints violation counts per class instead
// of failing, SYNC_MODEL_TRACE=<seed> (with SYNC_MODEL_SEED=<seed> SYNC_MODEL_WALKS=1) prints that
// walk's log. 2026-12-15: the page's Stop and mute, and the viewer's own mute control, join the actions, drawn from a
// second generator. Each walk's viewer takes a mute in one of three ways: acknowledged by the load or seek it arrives
// during (as play, pause and follow are), acknowledged at once by its own id, or not known at all (no effect, no
// `muted` or `mix` in its reports), as the viewer deployed before the command. At quiescence the preference and the viewer agree
// on mute (`agree-muted`), and a host mute is not lost unless the viewer's user changed it since (`ledger-muted`).
// Some loads fail, so walks go through FAIL and Retry, and each walk's viewer answers a `load` at once with progress, at
// once as the answer to a command (the real one, for a load it starts), or with its next report. A command, the viewer's
// answer at once, the command that answer causes, and so on, must end (`echo`: never more than ten in a row).
// One documented choice is in the oracle: a seek that lands at the end ends paused even
// if Play was pressed while it was outstanding (only a Play clicked at a known end restarts from 0).
// Synthetic identifiers only.
import assert from 'node:assert/strict';
import { classify, parseViewerState, sansMuteAck, type Command, type SyncEvent, type SyncState, type ViewerState } from './src/sync-controller.ts';
import { SyncDriver } from './src/sync-driver.ts';

const BASE = 76561197960265728n;
const A = (BASE + 1001n).toString(), B = (BASE + 2002n).toString();
const DEMO = 'ab'.repeat(32), OTHER = 'cd'.repeat(32);
const DURATION = 100;
const SEED = Number(process.env.SYNC_MODEL_SEED ?? 0x51c0de);
const WALKS = Number(process.env.SYNC_MODEL_WALKS ?? 10000);
const ROUNDS = 2;
const REPORT = process.env.SYNC_MODEL_REPORT === '1';
const TRACE = process.env.SYNC_MODEL_TRACE !== undefined ? Number(process.env.SYNC_MODEL_TRACE) : null;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- virtual clock ---------------------------------------------------------------------------------
type Job = { at: number; seq: number; run: () => void; dead: boolean };
type Handle = { dead: boolean };
class Clock {
  now = 0;
  private seq = 0;
  private jobs: Job[] = [];
  after(delay: number, run: () => void): Job {
    const job: Job = { at: this.now + Math.max(0, delay), seq: this.seq++, run, dead: false };
    let lo = 0, hi = this.jobs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const other = this.jobs[mid];
      if (other.at < job.at || (other.at === job.at && other.seq < job.seq)) lo = mid + 1; else hi = mid;
    }
    this.jobs.splice(lo, 0, job);
    return job;
  }
  step(): boolean {
    while (this.jobs.length) {
      const job = this.jobs.shift()!;
      if (job.dead) continue;
      this.now = job.at;
      job.run();
      return true;
    }
    return false;
  }
}

// --- the fake viewer (table iii) -------------------------------------------------------------------
type VPhase = 'W_WAIT' | 'W_LOADING' | 'W_PAUSED' | 'W_PLAYING' | 'W_SEEKING' | 'W_ENDED' | 'W_FAILED';
type Pending = { id?: number; t?: number; play?: boolean; follow?: string | null; placed?: boolean };
type UserAction = 'play' | 'pause' | 'scrub' | 'camera' | 'mute';

type Bucket = 'stuck' | 'agree-playing' | 'agree-follow' | 'agree-demo' | 'ledger-playing' | 'ledger-follow'
  | 'ledger-target' | 'ledger-demo' | 'agree-muted' | 'agree-mix' | 'ledger-muted' | 'resume' | 'double-audio' | 'no-quiescence' | 'stale-seek' | 'jump' | 'echo';

class World {
  readonly rand: () => number;
  /** For the 2026-12-15 actions, so they do not consume the first generator's draws. */
  readonly rand2: () => number;
  readonly muteMode: 'folded' | 'at-once' | 'unknown';
  readonly loadMode: 'progress' | 'cmd' | 'later';
  /** How many commands in a row each answered an answer, for the report being handled and the command being handled. */
  private heard = 0;
  private answering = 0;
  readonly clock = new Clock();
  readonly log: string[] = [];
  mode: 'active' | 'settle' = 'active';
  readonly driver: SyncDriver;
  /** The iframe element generation (the dock is keyed on `state.mount`); null when no dock. */
  gen: number | null = null;
  viewer: ViewerModel | null = null;
  // FIFO channels with random latency.
  private h2v: { echo: number; seq: number; msg: Command; gen: number; doc: number; ready: number }[] = [];
  private h2vLast = 0;
  private h2vPump: Job | null = null;
  private v2h: { echo: number; msg: ViewerState; gen: number; horizon: number; audible: boolean; ready: number }[] = [];
  private v2hLast = 0;
  private v2hPump: Job | null = null;
  h2vSeq = 0;
  // The page's LinePlayer.
  line = { playing: false, startSeq: 0, job: null as Job | null };
  // The oracle: what host commands still require of the viewer (null = nothing, or voided).
  ledger = {
    playing: null as boolean | null,
    /** The load or seek outstanding when `playing` was last set by a click (null: none). */
    playingDuring: null as number | null,
    follow: undefined as string | null | undefined,
    target: null as { t: number; demo: string; done: boolean } | null,
    demo: DEMO,
    muted: null as boolean | null,
  };
  /** A reload's resume obligation: the viewer's time before the reload. */
  resume: { t: number } | null = null;
  violations: { bucket: Bucket; detail: string; flags: string }[] = [];
  // Coverage, per walk.
  flags = new Set<string>();
  intInSeek = false;
  /** In-place seeks (sent with `intent.t` null), by id: whether the report being handled when it was sent was stale. */
  inPlace = new Map<number, { stale: boolean; resend: boolean }>();
  /** The report the host is handling (set around `receive`), for `inPlace`. */
  handling: { msg: ViewerState; before: SyncState } | null = null;

  constructor(seed: number) {
    this.rand = mulberry32(seed);
    this.rand2 = mulberry32(seed ^ 0x6d757465);
    const mode = this.rand2();
    this.muteMode = mode < 0.45 ? 'folded' : mode < 0.75 ? 'at-once' : 'unknown';
    this.flags.add('mute-' + this.muteMode);
    this.loadMode = (['progress', 'cmd', 'later'] as const)[Math.floor(this.rand2() * 3)];
    this.flags.add('load-' + this.loadMode);
    const world = this;
    class Probe extends SyncDriver {
      dispatch(event: SyncEvent): void {
        const before = this.state;
        super.dispatch(event);
        world.observeHost(before, event, this.state);
      }
    }
    this.driver = new Probe({
      post: msg => this.post(msg),
      stopHostPlayers: () => {},
      stopLinePlayer: () => this.stopLine(),
      playClip: () => this.startLine(),
      fetchIndex: () => {},
      // The page's preference: its echo comes back as a MUTE event, as from the page's watcher.
      setMuted: muted => { this.flags.add('viewer-mute-adopted'); this.driver.dispatch({ type: 'MUTE', muted }); },
      changed: state => this.changed(state),
      setTimeout: (run, ms) => this.clock.after(ms / 1000, run),
      clearTimeout: handle => { (handle as Job).dead = true; },
    });
  }

  trace(line: string) { if (TRACE !== null) this.log.push(`${this.clock.now.toFixed(3)} ${line}`); }
  pick<T>(items: readonly T[]): T { return items[Math.floor(this.rand() * items.length)]; }
  between(lo: number, hi: number) { return lo + this.rand() * (hi - lo); }

  latency(): number {
    if (this.mode === 'settle') return this.between(0.002, 0.03);
    const r = this.rand();
    if (r < 0.06) return this.between(0.3, 2.5);
    return this.between(0.003, 0.08);
  }

  // --- host -> viewer
  post(msg: Command) {
    if (this.gen === null || !this.viewer) return;
    const echo = this.handling ? this.heard + 1 : 0;
    if (echo === 11) this.violate('echo', `${msg.type} #${msg.id} answers an answer, ten in a row`);
    const seq = ++this.h2vSeq;
    const ready = Math.max(this.h2vLast, this.clock.now + this.latency());
    this.h2vLast = ready;
    this.h2v.push({ echo, seq, msg, gen: this.gen, doc: this.viewer.doc, ready });
    // The driver has already taken the reducer's next state when it runs the effects.
    if (msg.type === 'seek' && this.driver.state.intent?.t == null) {
      const h = this.handling;
      const stale = h !== null && (h.msg.applied === null ? h.before.fresh > 0 : h.msg.applied < h.before.fresh);
      // LOST with a command outstanding and no target sends only the backoff resend (`awaitSeek`): its `t` is the
      // outstanding command's own, not the report's.
      const resend = h !== null && h.before.phase === 'LOST' && h.before.outstanding !== null;
      this.inPlace.set(msg.id, { stale, resend });
    }
    this.trace(`host -> ${JSON.stringify(msg)}`);
    this.pumpH2V();
  }
  pumpH2V() {
    if (this.h2vPump || !this.h2v.length) return;
    const head = this.h2v[0];
    const busy = this.viewer?.busyUntil ?? 0;
    const at = Math.max(head.ready, busy);
    this.h2vPump = this.clock.after(at - this.clock.now, () => {
      this.h2vPump = null;
      const viewer = this.viewer;
      if (viewer && this.clock.now < viewer.busyUntil) { this.pumpH2V(); return; }
      const item = this.h2v.shift()!;
      if (viewer) viewer.horizon = Math.max(viewer.horizon, item.seq);
      if (viewer && item.gen === this.gen && item.doc === viewer.doc) { this.answering = item.echo; viewer.handle(item.msg); this.answering = 0; }
      else this.trace(`dropped ${item.msg.type} #${item.msg.id}`);
      this.pumpH2V();
    });
  }

  // --- viewer -> host
  report(msg: ViewerState, horizon: number, audible: boolean) {
    if (this.gen === null) return;
    const ready = Math.max(this.v2hLast, this.clock.now + this.latency());
    this.v2hLast = ready;
    this.v2h.push({ echo: this.answering, msg, gen: this.gen, horizon, audible, ready });
    this.pumpV2H();
  }
  pumpV2H() {
    if (this.v2hPump || !this.v2h.length) return;
    this.v2hPump = this.clock.after(this.v2h[0].ready - this.clock.now, () => {
      this.v2hPump = null;
      const item = this.v2h.shift()!;
      this.heard = item.echo;
      this.deliver(item.msg, item.gen, item.horizon, item.audible);
      this.pumpV2H();
    });
  }
  deliver(msg: ViewerState, gen: number, horizon: number, audible: boolean) {
    if (this.gen === null) return; // no dock, no listener
    if (gen !== this.gen) { this.driver.dispatch({ type: 'BAD_MESSAGE' }); return; } // a removed iframe
    const before = this.driver.state;
    const kind = before.intent ? classify(before, sansMuteAck(before, msg)) : 'S-OTHER';
    this.trace(`viewer -> ${kind} ${msg.phase} t=${msg.t.toFixed(2)} playing=${msg.playing} follow=${msg.follow ? msg.follow.slice(-4) : null} applied=${msg.applied} cause=${msg.cause}${msg.muted === undefined ? '' : ` muted=${msg.muted}`}`);
    // Documented choice (table iv, S-ENDED in LOAD/SEEK/LOST): a seek that lands at the end ends paused,
    // even when Play was pressed while it was outstanding (only a Play pressed at a known end restarts).
    if (kind === 'S-ENDED' && msg.applied !== null && msg.applied === before.outstanding && this.ledger.playing
      && this.ledger.playingDuring === before.outstanding) { this.voidPlaying(); this.flags.add('play-while-seeking-to-end'); }
    this.handling = { msg, before };
    this.driver.receive(JSON.parse(JSON.stringify(msg)));
    this.handling = null;
    this.observeHost(before, { type: kind, msg } as SyncEvent, this.driver.state);
    // Never double audio: a viewer that has seen every command sent before the LinePlayer started and
    // still reports playing must have stopped the LinePlayer.
    if (audible && this.line.playing && horizon >= this.line.startSeq && this.driver.state.phase !== 'OFF')
      this.violate('double-audio', `viewer playing after it saw every command (horizon ${horizon} >= ${this.line.startSeq})`);
  }

  // --- the dock (the iframe follows `state.mount` and whether the dock is shown)
  changed(state: SyncState) {
    const shown = state.phase !== 'OFF' && state.intent !== null;
    if (!shown) { if (this.gen !== null) this.unmountViewer(); return; }
    if (this.gen !== state.mount) this.mountViewer(state.intent!.demo, state.mount);
  }
  mountViewer(urlDemo: string, mount: number) {
    this.viewer?.dispose();
    this.gen = mount;
    this.viewer = new ViewerModel(this, urlDemo);
    this.trace(`mount #${mount}`);
  }
  unmountViewer() {
    this.viewer?.dispose();
    this.viewer = null;
    this.gen = null;
  }

  startLine() {
    this.line.playing = true;
    this.line.startSeq = this.h2vSeq;
    if (this.line.job) this.line.job.dead = true;
    this.line.job = this.clock.after(3, () => { this.line.playing = false; this.line.job = null; });
  }
  stopLine() {
    this.line.playing = false;
    if (this.line.job) { this.line.job.dead = true; this.line.job = null; }
  }

  observeHost(before: SyncState, event: SyncEvent, after: SyncState) {
    if (event.type === 'PLAY' || event.type === 'PAUSE' || event.type === 'FOLLOW') {
      if (before.phase === 'SEEK') this.intInSeek = true;
    }
    if (before.phase === 'SEEK' && after.phase === 'LOST') {
      this.flags.add('seek->lost');
      if (this.intInSeek) this.flags.add('int-in-seek->lost');
    }
    if (after.phase !== 'SEEK' && after.phase !== 'LOST') this.intInSeek = false;
    if (before.phase === 'LOST' && after.phase === 'SEEK' && before.waits >= 1 && after.outstanding !== before.outstanding
      && !(before.intent?.t != null && before.intent.t !== before.sentT)) this.flags.add('backoff-resend');
    if (before.phase !== after.phase) this.trace(`host ${before.phase} -> ${after.phase} (${event.type})`);
    // A click queued in LOST with nothing outstanding and no target, met by a ready or ended report (round 3).
    if (before.phase === 'LOST' && before.outstanding === null && before.queued && before.intent?.t === null
      && (event.type === 'S-READY' || event.type === 'S-ENDED')) {
      this.flags.add('lost-queued-in-place');
      const msg = event.msg;
      if (msg.applied === null ? before.fresh > 0 : msg.applied < before.fresh) this.flags.add('lost-queued-stale');
    }
  }

  violate(bucket: Bucket, detail: string) {
    this.violations.push({ bucket, detail, flags: [...this.flags].sort().join(',') });
    this.trace(`VIOLATION ${bucket}: ${detail}`);
  }

  // --- host user actions (only what the dock and the page offer)
  hostAction() {
    const s = this.driver.state;
    if (s.phase === 'OFF' || s.hidden) return;
    const intent = s.intent!;
    const r = this.rand();
    const target = () => this.rand() < 0.08 ? this.between(99.5, 102) : this.between(0, 99);
    const dispatch = (event: SyncEvent) => { this.trace(`user: ${JSON.stringify(event)}`); this.driver.dispatch(event); };
    const extra = this.rand2();
    if (extra < 0.12) {
      this.ledger.muted = !s.mute.on;
      this.flags.add(s.outstanding !== null ? 'mute-while-outstanding' : 'mute');
      dispatch({ type: 'MUTE', muted: !s.mute.on });
      return;
    }
    if (extra >= 0.9) {
      const mix = Math.floor(this.rand2() * 7) - 3;
      this.flags.add(s.outstanding !== null ? 'mix-while-outstanding' : 'mix');
      dispatch({ type: 'MIX', mix });
      return;
    }
    if (extra < 0.18 && s.phase !== 'FAIL') {
      const t = this.rand2() * 99, follow = this.rand2() < 0.5 ? A : null;
      this.ledger.playing = false; this.ledger.playingDuring = null; this.ledger.follow = follow;
      this.ledger.target = { t, demo: intent.demo, done: false };
      this.resume = null;
      this.flags.add('stop');
      dispatch({ type: 'STOP', t, follow });
      return;
    }
    if (s.phase === 'FAIL' && r < 0.5) { dispatch({ type: 'RETRY' }); return; }
    if (r < 0.28 && s.phase !== 'FAIL') {
      const play = !intent.playing; // the toggle follows intent.playing
      this.ledger.playing = play;
      if (play && s.display?.ended && s.phase === 'PAUSED') this.resume = null; // Play at a known end restarts at 0
      dispatch({ type: play ? 'PLAY' : 'PAUSE' });
      this.ledger.playingDuring = this.driver.state.outstanding;
    } else if (r < 0.36 && s.phase !== 'FAIL' && intent.follow !== null) {
      this.ledger.follow = null;
      dispatch({ type: 'FOLLOW', steamId: null });
    } else if (r < 0.62) {
      const t = target(), follow = this.pick([A, B, null]);
      this.ledger.playing = true; this.ledger.playingDuring = null; this.ledger.follow = follow; this.ledger.target = { t: Math.max(0, t), demo: intent.demo, done: false };
      this.resume = null;
      dispatch({ type: 'SEEK', demo: intent.demo, t, follow, line: true });
    } else if (r < 0.82) {
      const t = target();
      this.ledger.target = { t, demo: intent.demo, done: false };
      this.resume = null;
      dispatch({ type: 'SEEK', demo: intent.demo, t, line: false });
    } else if (r < 0.88) {
      if (s.phase !== 'FAIL') { this.ledger.playing = false; this.ledger.playingDuring = null; }
      dispatch({ type: 'UNTIMED', demo: intent.demo, clipId: 'clip-untimed' });
    } else if (r < 0.91) {
      const demo = intent.demo === DEMO ? OTHER : DEMO, t = this.between(0, 99), follow = this.pick([A, B, null]);
      this.ledger = { playing: true, playingDuring: null, follow, target: { t, demo, done: false }, demo, muted: this.ledger.muted };
      this.resume = null;
      dispatch({ type: 'SEEK', demo, t, follow, line: true });
    } else if (r < 0.97) {
      this.hide();
    }
  }
  hide() {
    const s = this.driver.state;
    if (s.phase !== 'OFF' && s.phase !== 'FAIL') { this.ledger.playing = false; this.ledger.playingDuring = null; } // never auto-resume
    this.flags.add('hidden');
    this.trace('page hidden');
    this.driver.dispatch({ type: 'HIDDEN' });
  }
  show() { this.trace('page visible'); this.driver.dispatch({ type: 'VISIBLE' }); }

  // --- one walk
  run(): void {
    this.driver.dispatch({ type: 'ENTER', demo: DEMO, watchable: true });
    for (let round = 0; round < ROUNDS; round++) {
      this.active(this.between(15, 40));
      this.settle();
    }
    this.driver.dispatch({ type: 'LEAVE' });
  }

  active(seconds: number) {
    this.mode = 'active';
    const end = this.clock.now + seconds;
    let nextHost = this.clock.now + this.between(0.1, 2);
    let nextViewer = this.clock.now + this.between(1, 6);
    let nextStall = this.clock.now + this.between(2, 20);
    let nextReload = this.clock.now + this.between(5, 60);
    let visibleAt = Infinity;
    // Interleave the scripted actions with the world's own jobs on the one clock.
    const schedule = (at: number, run: () => void) => this.clock.after(at - this.clock.now, run);
    let stop = false;
    schedule(end, () => { stop = true; });
    const hostTick = () => {
      if (this.driver.state.hidden) {
        if (this.clock.now >= visibleAt) { visibleAt = Infinity; this.show(); }
      } else {
        const wasHidden = this.driver.state.hidden;
        this.hostAction();
        if (!wasHidden && this.driver.state.hidden) visibleAt = this.clock.now + this.between(0.5, 8);
      }
      nextHost = this.clock.now + (this.driver.state.hidden ? Math.min(visibleAt - this.clock.now, 1) : this.between(0.15, 2.5));
      if (nextHost < end) schedule(nextHost, hostTick);
    };
    schedule(nextHost, hostTick);
    const viewerTick = () => {
      if (!this.driver.state.hidden) this.viewer?.userAction(this.pick(['play', 'pause', 'scrub', 'camera'] as const));
      if (!this.driver.state.hidden && this.muteMode !== 'unknown' && this.rand2() < 0.2) this.viewer?.userAction('mute');
      nextViewer = this.clock.now + this.between(1, 8);
      if (nextViewer < end) schedule(nextViewer, viewerTick);
    };
    schedule(nextViewer, viewerTick);
    const stallTick = () => {
      const v = this.viewer;
      if (v) {
        const long = this.rand() < 0.5;
        v.busyUntil = Math.max(v.busyUntil, this.clock.now + (long ? this.between(4, 9) : this.between(0.3, 2)));
        this.flags.add('stall');
        this.trace(`viewer stalls until ${v.busyUntil.toFixed(3)}`);
      }
      nextStall = this.clock.now + this.between(3, 20);
      if (nextStall < end) schedule(nextStall, stallTick);
    };
    schedule(nextStall, stallTick);
    const reloadTick = () => {
      if (this.viewer && this.clock.now >= this.viewer.busyUntil) this.viewer.reload();
      nextReload = this.clock.now + this.between(10, 60);
      if (nextReload < end) schedule(nextReload, reloadTick);
    };
    if (nextReload < end) schedule(nextReload, reloadTick);
    while (!stop && this.clock.step()) { /* run */ }
    if (this.driver.state.hidden && visibleAt !== Infinity && this.rand() < 0.5) this.show();
  }

  settle() {
    this.mode = 'settle';
    const start = this.clock.now;
    let retried = 0, shownAt = -Infinity;
    for (;;) {
      if (!this.clock.step()) break;
      const s = this.driver.state;
      if (s.phase === 'FAIL' && retried < 3 && this.clock.now - start > retried * 15) {
        if (s.hidden) this.show();
        retried++;
        this.trace('user: Retry');
        this.driver.dispatch({ type: 'RETRY' });
        continue;
      }
      if (this.clock.now - start < 10 || this.clock.now - shownAt < 10) continue;
      // The host runs no watchdog while the page is hidden (table iv), so a wait only a watchdog can end (a
      // command dropped by a reload that no report can show: before any acknowledgement, or a second reload
      // before the first new document acknowledged anything) lasts until the page is visible. The person comes
      // back, and the check below then wants progress as before. Oracle change 2026-12-09 (round 2), disclosed.
      if (this.quiescent() && s.hidden && s.phase !== 'PAUSED' && s.phase !== 'PLAYING' && s.phase !== 'FAIL') {
        this.flags.add('hidden-wait');
        this.show();
        shownAt = this.clock.now;
        continue;
      }
      // A Retry whose viewer stalled past CONN's watchdog is back in FAIL: the person presses it again (loads that fail
      // made this reachable, 2026-12-15).
      if (s.phase === 'FAIL' && retried < 3) continue;
      if (this.quiescent()) { this.check(); return; }
      if (this.clock.now - start > 85) {
        this.violate('no-quiescence', `host ${s.phase}, viewer ${this.viewer?.phase}`);
        return;
      }
    }
  }

  quiescent(): boolean {
    const v = this.viewer;
    // The host has heard from the viewer since its last stall, and nothing is in flight either way.
    if (!v || this.h2v.length || this.v2h.length || this.clock.now < v.busyUntil || v.lastSend < v.busyUntil) return false;
    return v.pending === null && (v.phase === 'W_PAUSED' || v.phase === 'W_PLAYING' || v.phase === 'W_ENDED' || v.phase === 'W_FAILED');
  }

  check() {
    const s = this.driver.state;
    const v = this.viewer!;
    const audible = v.phase === 'W_PLAYING';
    this.trace(`check: host ${s.phase} ${JSON.stringify(s.intent)} hidden=${s.hidden}; viewer ${v.phase} t=${v.t.toFixed(2)} follow=${v.follow}`);
    if (s.phase !== 'PAUSED' && s.phase !== 'PLAYING') { this.violate('stuck', `host ${s.phase}, outstanding ${s.outstanding}, viewer ${v.phase}`); return; }
    const intent = s.intent!;
    if (intent.demo !== v.demo) this.violate('agree-demo', `host ${intent.demo.slice(0, 4)} viewer ${v.demo?.slice(0, 4)}`);
    if ((s.phase === 'PLAYING') !== audible || intent.playing !== audible)
      this.violate('agree-playing', `host ${s.phase} intent.playing ${intent.playing}, viewer ${v.phase}`);
    if (intent.follow !== v.follow) this.violate('agree-follow', `host ${intent.follow} viewer ${v.follow}`);
    if (s.hidden && audible) this.violate('agree-playing', 'viewer plays while the page is hidden');
    if (this.ledger.demo !== v.demo) this.violate('ledger-demo', `wanted ${this.ledger.demo.slice(0, 4)}`);
    if (this.ledger.playing !== null && this.ledger.playing !== audible)
      this.violate('ledger-playing', `wanted playing=${this.ledger.playing}, viewer ${v.phase}`);
    if (this.ledger.follow !== undefined && this.ledger.follow !== v.follow)
      this.violate('ledger-follow', `wanted follow=${this.ledger.follow}, viewer ${v.follow}`);
    if (this.ledger.target && !this.ledger.target.done)
      this.violate('ledger-target', `target ${this.ledger.target.t.toFixed(2)} never applied`);
    if (this.muteMode !== 'unknown') {
      if (s.mute.on !== v.muted) this.violate('agree-muted', `preference ${s.mute.on}, viewer ${v.muted}`);
      if (s.mix.value !== v.mix) this.violate('agree-mix', `preference ${s.mix.value}, viewer ${v.mix}`);
      if (this.ledger.muted !== null && this.ledger.muted !== v.muted) this.violate('ledger-muted', `wanted muted=${this.ledger.muted}`);
    }
    if (s.stopped !== null && (intent.playing || Math.abs(v.t - s.stopped) > 1)) this.violate('agree-playing', `stopped at ${s.stopped}, viewer ${v.phase} at ${v.t}`);
    if (this.line.playing && audible) this.violate('double-audio', 'LinePlayer and the viewer both play at quiescence');
    // Obligations met; a new round starts with none.
    this.ledger = { playing: null, playingDuring: null, follow: undefined, target: null, demo: this.ledger.demo, muted: null };
    this.resume = null;
  }

  // Viewer-side events that void ledger entries.
  voidPlaying() { this.ledger.playing = null; this.ledger.playingDuring = null; }
  voidFollow() { this.ledger.follow = undefined; }
  voidTarget() { this.ledger.target = null; this.resume = null; }
  applied(t: number, demo: string | null) {
    const target = this.ledger.target;
    if (target && !target.done && demo === target.demo && Math.abs(target.t - t) < 1e-9) target.done = true;
  }
  landed(viewer: ViewerModel) {
    // A reloaded viewer resumes near where it was (the host sends `load` with the last t it saw).
    if (!this.resume || viewer.demo !== this.ledger.demo) return;
    if (this.resume.t > 20 && viewer.t < 5) this.violate('resume', `was at ${this.resume.t.toFixed(2)}, resumed at ${viewer.t.toFixed(2)}`);
    this.resume = null;
  }
}

class ViewerModel {
  phase: VPhase = 'W_WAIT';
  demo: string | null = null;
  t = 0;
  follow: string | null = null;
  applied: number | null = null;
  muted = false;
  mix = 0;
  pending: Pending | null = null;
  wasPlaying = false;
  pct = 0;
  epoch = 0;
  doc = 0;
  horizon = 0;
  busyUntil = 0;
  lastSend = 0;
  private afterSeek: UserAction[] = [];
  private applyJob: Handle | null = null;
  private tickJob: Handle | null = null;
  private loadJobs: Handle[] = [];
  private ticks = 0;
  private reported = false;
  private disposed = false;
  private readonly world: World;
  private readonly urlDemo: string;

  constructor(world: World, urlDemo: string) {
    this.world = world;
    this.urlDemo = urlDemo;
    this.boot();
  }

  /**
   * A fresh document: idle until told, or loading the demo of the iframe URL on its own. Half of those own
   * loads finish before the first progress report (L1 is a cap, `<= 4 Hz`, not a promise of one report), so
   * a reloaded document's first report can be `ready` (or `ended`) with `applied` null (round-2 finding).
   */
  private boot() {
    this.phase = 'W_WAIT'; this.demo = null; this.t = 0; this.follow = null; this.applied = null; this.pending = null; this.muted = false; this.mix = 0;
    this.wasPlaying = false; this.afterSeek = []; this.reported = false;
    if (this.world.rand() < 0.5) this.startLoad(this.urlDemo, null, this.world.rand() < 0.5);
    this.tick();
  }

  dispose() {
    this.disposed = true;
    for (const job of [this.applyJob, this.tickJob, ...this.loadJobs]) if (job) job.dead = true;
  }

  reload() {
    this.world.flags.add('reload');
    if (this.demo !== null && (this.phase === 'W_PAUSED' || this.phase === 'W_PLAYING' || this.phase === 'W_SEEKING' || this.phase === 'W_ENDED')
      && this.demo === this.world.ledger.demo && this.phase !== 'W_ENDED' && !(this.world.ledger.target && !this.world.ledger.target.done)
      && this.world.driver.state.outstanding === null // no click or Play from the end on its way
      && this.world.driver.state.intent?.t == null) // nor one queued in LOST (replayed after a viewer user's scrub)
      this.world.resume = { t: this.t };
    this.world.trace(`viewer reloads (was ${this.phase} t=${this.t.toFixed(2)})`);
    this.dispose();
    this.disposed = false;
    this.doc++;
    this.loadJobs = [];
    this.boot();
  }

  /** Run `job` on the viewer's thread: never while stalled, never after the document is gone. */
  private later(delay: number, job: () => void): Handle {
    const doc = this.doc;
    const handle: Handle = { dead: false };
    const run = () => {
      if (handle.dead || this.disposed || doc !== this.doc) return;
      if (this.world.clock.now < this.busyUntil) { this.world.clock.after(this.busyUntil - this.world.clock.now, run); return; }
      job();
    };
    this.world.clock.after(delay, run);
    return handle;
  }

  private send(cause: 'user' | 'cmd' | 'clock') {
    const phase = this.phase === 'W_WAIT' ? 'idle' : this.phase === 'W_LOADING' ? 'loading' : this.phase === 'W_FAILED' ? 'failed'
      : this.phase === 'W_ENDED' ? 'ended' : 'ready';
    const playing = this.phase === 'W_PLAYING' || (this.phase === 'W_SEEKING' && this.wasPlaying);
    const msg: ViewerState = {
      v: 1, type: 'state', demo: this.phase === 'W_WAIT' ? null : this.demo, phase,
      ...(this.phase === 'W_LOADING' ? { pct: this.pct } : {}),
      t: this.phase === 'W_LOADING' ? 0 : this.t, playing, rate: 1, duration: DURATION,
      follow: this.follow, followOk: this.follow !== null, audio: 'on', applied: this.applied, cause,
      ...(this.world.muteMode !== 'unknown' ? { muted: this.muted, mix: this.mix } : {}),
    };
    assert.ok(parseViewerState(msg), 'the fake viewer speaks protocol v1');
    if (!this.reported && this.doc > 0 && (phase === 'ready' || phase === 'ended')) this.world.flags.add('ready-first-reload');
    this.reported = true;
    this.lastSend = this.world.clock.now;
    this.world.report(msg, this.horizon, this.phase === 'W_PLAYING');
  }

  /** T1 (heartbeat) and the clock: 5 Hz while playing, 1 Hz otherwise. */
  private tick() {
    this.tickJob = this.later(0.2, () => {
      this.ticks++;
      if (this.phase === 'W_PLAYING') {
        this.t = Math.min(DURATION, this.t + 0.2);
        if (this.t >= DURATION) { this.phase = 'W_ENDED'; this.world.voidPlaying(); this.send('clock'); } // C1
        else this.send('clock');
      } else if (this.ticks % 5 === 0) this.send('clock');
      this.tick();
    });
  }

  private startLoad(demo: string, pending: Pending | null, fast = false) {
    this.epoch++;
    const epoch = this.epoch;
    for (const job of this.loadJobs) job.dead = true;
    if (this.applyJob) { this.applyJob.dead = true; this.applyJob = null; }
    this.loadJobs = [];
    this.phase = 'W_LOADING'; this.demo = demo; this.t = 0; this.follow = null; this.pending = pending; this.pct = 0;
    this.wasPlaying = false; this.afterSeek = [];
    const total = fast ? this.world.between(0.02, 0.2) : this.world.mode === 'settle' ? this.world.between(0.1, 0.5) : this.world.between(0.3, 2.5);
    for (let at = 0.25; at < total; at += 0.25)
      this.loadJobs.push(this.later(at, () => { if (epoch === this.epoch) { this.pct = Math.round(100 * at / total); this.send('clock'); } }));
    this.loadJobs.push(this.later(total, () => { if (epoch === this.epoch) this.loadDone(); })); // L2
  }

  private loadDone() {
    this.t = 0;
    if (this.world.mode === 'active' && this.world.rand2() < 0.06) { // L3
      this.pending = null; this.phase = 'W_FAILED'; this.world.flags.add('load-failed');
      this.send('clock');
      return;
    }
    const p = this.pending;
    if (p && (p.t !== undefined || p.follow !== undefined)) { this.wasPlaying = false; this.phase = 'W_SEEKING'; this.scheduleApply(); return; }
    this.pending = null;
    if (p?.id !== undefined) this.applied = p.id;
    this.phase = p?.play ? 'W_PLAYING' : 'W_PAUSED';
    this.send(p ? 'cmd' : 'clock');
    // No resume check: a host `load` always carries `follow`, so this is the viewer's own load (the iframe URL).
  }

  private beginSeek(p: Pending) {
    this.wasPlaying = this.phase === 'W_PLAYING';
    this.phase = 'W_SEEKING';
    this.pending = p;
    this.scheduleApply();
  }

  /** A seek takes time; sometimes longer than the host's 5 s watchdog. A new seek restarts it. */
  private scheduleApply() {
    if (this.applyJob) this.applyJob.dead = true;
    const slow = this.world.mode === 'active' && this.world.rand() < 0.15;
    if (slow) this.world.flags.add('slow-seek');
    const delay = slow ? this.world.between(4, 8) : this.world.between(0.03, 0.3);
    this.applyJob = this.later(delay, () => { this.applyJob = null; this.applySeek(); }); // A1
  }

  private applySeek() {
    const p = this.pending!;
    this.pending = null;
    if (p.t !== undefined) { this.t = Math.min(Math.max(p.t, 0), DURATION); this.world.applied(p.t, this.demo); }
    if (p.follow !== undefined) this.follow = p.follow;
    if (p.id !== undefined) this.applied = p.id;
    const play = p.play ?? this.wasPlaying;
    if (this.t >= DURATION) { this.phase = 'W_ENDED'; this.world.voidPlaying(); this.world.flags.add('seek-to-end'); }
    else this.phase = play ? 'W_PLAYING' : 'W_PAUSED';
    this.send('cmd');
    if (p.placed) this.world.landed(this); // a host load or seek put it here
    const queued = this.afterSeek;
    this.afterSeek = [];
    for (const action of queued) this.applyUser(action);
  }

  handle(cmd: Command) {
    const merge = (change: Pending) => { this.pending = { ...(this.pending ?? {}), ...change }; };
    switch (cmd.type) {
      case 'load': {
        const p: Pending = { id: cmd.id, t: cmd.t, play: cmd.play, follow: cmd.follow, placed: true };
        if (this.phase === 'W_WAIT' || this.phase === 'W_FAILED' || cmd.demo !== this.demo) this.startLoad(cmd.demo, p); // M1 other demo
        else if (this.phase === 'W_LOADING') this.pending = p;
        if (this.phase === 'W_LOADING' && this.world.loadMode !== 'later') {
          if (this.world.loadMode === 'progress') this.pct++;
          this.send(this.world.loadMode === 'cmd' ? 'cmd' : 'clock');
          return;
        }
        if (this.phase === 'W_LOADING') return;
        if (this.phase === 'W_SEEKING') { this.pending = p; this.scheduleApply(); }
        else this.beginSeek(p);
        return;
      }
      case 'seek': {
        const p: Pending = { id: cmd.id, t: cmd.t, play: cmd.play, follow: cmd.follow, placed: true };
        const inPlace = this.world.inPlace.get(cmd.id);
        if (inPlace && this.applied !== null && (this.phase === 'W_PAUSED' || this.phase === 'W_PLAYING' || this.phase === 'W_ENDED')) {
          if (inPlace.resend) { if (Math.abs(cmd.t - this.t) > 5) this.world.flags.add('resend-jump'); }
          else if (inPlace.stale) this.world.violate('stale-seek', `seek #${cmd.id} t=${cmd.t.toFixed(2)} sent on a stale report; viewer at ${this.t.toFixed(2)}`);
          else if (Math.abs(cmd.t - this.t) > 5) this.world.violate('jump', `seek #${cmd.id} t=${cmd.t.toFixed(2)} in place; viewer at ${this.t.toFixed(2)}`);
        }
        if (this.phase === 'W_WAIT' || this.phase === 'W_FAILED') return; // ign
        if (this.phase === 'W_LOADING') { this.pending = p; return; }
        if (this.phase === 'W_SEEKING') { this.pending = p; this.scheduleApply(); return; } // supersede
        this.beginSeek(p);
        return;
      }
      case 'play': case 'pause': {
        const play = cmd.type === 'play';
        if (this.phase === 'W_WAIT' || this.phase === 'W_LOADING' || this.phase === 'W_SEEKING') { merge({ play }); return; }
        if (this.phase === 'W_FAILED') return;
        if (this.phase === 'W_ENDED' && play) this.t = 0; // from tick 1
        if (this.phase === 'W_ENDED' && !play) { this.applied = cmd.id; this.send('cmd'); return; }
        this.phase = play ? 'W_PLAYING' : 'W_PAUSED';
        this.applied = cmd.id;
        this.send('cmd');
        return;
      }
      case 'mute': case 'mix': {
        // Every phase: the effect is at once and survives a later load; only the acknowledgement differs.
        assert.ok(cmd.type === 'mute' || this.world.muteMode !== 'unknown', 'a viewer without the mix command is never sent it');
        if (this.world.muteMode === 'unknown') return;
        if (cmd.type === 'mute') this.muted = cmd.muted; else this.mix = cmd.mix;
        const held = this.phase === 'W_WAIT' || this.phase === 'W_LOADING' || this.phase === 'W_SEEKING';
        if (!held || this.world.muteMode === 'at-once') this.applied = cmd.id;
        this.send('cmd');
        return;
      }
      case 'follow': {
        if (this.phase === 'W_WAIT' || this.phase === 'W_LOADING' || this.phase === 'W_SEEKING') { merge({ follow: cmd.steamId64 }); return; }
        if (this.phase === 'W_FAILED') return;
        this.follow = cmd.steamId64;
        this.applied = cmd.id;
        this.send('cmd');
        return;
      }
    }
  }

  /** U1 and U2: the person uses the viewer's own controls. */
  userAction(action: UserAction) {
    if (this.world.clock.now < this.busyUntil) return;
    if (action === 'mute') {
      this.world.ledger.muted = null;
      this.muted = !this.muted;
      this.world.flags.add('viewer-mute');
      this.send('user');
      return;
    }
    if (this.phase !== 'W_PAUSED' && this.phase !== 'W_PLAYING' && this.phase !== 'W_ENDED' && this.phase !== 'W_SEEKING') return;
    this.world.trace(`viewer user: ${action}`);
    this.world.flags.add('viewer-user');
    if (this.phase === 'W_SEEKING') { this.afterSeek.push(action); return; } // after A1
    this.applyUser(action);
  }

  /** The user's action supersedes host commands when it takes effect (after A1 if the viewer was seeking). */
  private applyUser(action: UserAction) {
    if (action === 'play' || action === 'pause') this.world.voidPlaying();
    if (action === 'camera') this.world.voidFollow();
    if (action === 'scrub') this.world.voidTarget();
    switch (action) {
      case 'play':
        if (this.phase === 'W_ENDED') this.t = 0;
        this.phase = 'W_PLAYING';
        break;
      case 'pause':
        if (this.phase === 'W_PLAYING') this.phase = 'W_PAUSED';
        break;
      case 'scrub':
        this.t = this.world.between(0, 99);
        if (this.phase === 'W_ENDED') this.phase = 'W_PAUSED';
        break;
      case 'camera':
        this.follow = null;
        break;
    }
    this.send('user');
  }
}

// --- the walks ---------------------------------------------------------------------------------------
const started = performance.now();
const counts = new Map<Bucket, number>();
const firstSeed = new Map<Bucket, number>();
const coverage = new Map<string, number>();
const classFlags = new Map<Bucket, Map<string, number>>();
let failedWalks = 0;
for (let walk = 0; walk < WALKS; walk++) {
  const seed = SEED + walk;
  const world = new World(seed);
  world.run();
  for (const flag of world.flags) coverage.set(flag, (coverage.get(flag) ?? 0) + 1);
  if (world.violations.length) failedWalks++;
  for (const v of new Map(world.violations.map(v => [v.bucket, v])).values()) {
    counts.set(v.bucket, (counts.get(v.bucket) ?? 0) + 1);
    if (!firstSeed.has(v.bucket)) firstSeed.set(v.bucket, seed);
    const byFlag = classFlags.get(v.bucket) ?? new Map<string, number>();
    const key = v.flags.includes('int-in-seek->lost') ? 'int-in-seek->lost' : v.flags.includes('seek->lost') ? 'seek->lost' : 'other';
    byFlag.set(key, (byFlag.get(key) ?? 0) + 1);
    classFlags.set(v.bucket, byFlag);
  }
  if (TRACE === seed) { console.log(world.log.join('\n')); console.log(world.violations); }
  if (process.env.SYNC_MODEL_LIST) for (const v of world.violations) console.log(`${seed} ${v.bucket}: ${v.detail} [${v.flags}]`);
}
const seconds = (performance.now() - started) / 1000;
const summary = [...counts.entries()].map(([bucket, n]) =>
  `  ${bucket}: ${n}/${WALKS} walks (first seed ${firstSeed.get(bucket)}; ${[...classFlags.get(bucket)!.entries()].map(([k, c]) => `${k} ${c}`).join(', ')})`);
const cover = [...coverage.entries()].sort().map(([k, n]) => `${k} ${n}`).join(', ');
if (REPORT || failedWalks) {
  console.log(`sync model: ${WALKS} walks x ${ROUNDS} rounds in ${seconds.toFixed(1)} s; ${failedWalks} walks with violations`);
  if (summary.length) console.log(summary.join('\n'));
  console.log(`coverage (walks): ${cover}`);
}
if (!REPORT) {
  assert.equal(failedWalks, 0, 'every walk keeps the invariants');
  // The model must reach the class it guards, or a pass means nothing.
  for (const [flag, least] of [['seek->lost', WALKS / 10], ['int-in-seek->lost', WALKS / 50], ['reload', WALKS / 5],
    ['hidden', WALKS / 2], ['stall', WALKS / 2], ['slow-seek', WALKS / 2], ['viewer-user', WALKS / 2], ['seek-to-end', WALKS / 20],
    ['ready-first-reload', WALKS / 20], ['lost-queued-in-place', WALKS / 20], ['lost-queued-stale', WALKS / 40],
    ['mute', WALKS / 2], ['mute-while-outstanding', WALKS / 5], ['viewer-mute-adopted', WALKS / 5], ['mix', WALKS / 2], ['mix-while-outstanding', WALKS / 8], ['stop', WALKS / 2],
    ['load-failed', WALKS / 10], ['load-progress', WALKS / 4], ['load-cmd', WALKS / 4], ['load-later', WALKS / 4],
    ['mute-folded', WALKS / 4], ['mute-at-once', WALKS / 5], ['mute-unknown', WALKS / 5]] as const)
    assert.ok((coverage.get(flag) ?? 0) >= least, `coverage: ${flag} in ${coverage.get(flag) ?? 0} walks, want >= ${least}`);
  console.log(`sync model ok: ${WALKS} walks x ${ROUNDS} rounds in ${seconds.toFixed(1)} s (${cover})`);
}

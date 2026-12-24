// The demo viewer's five transport controls, as the screenplay player's. Each one is an event of
// the sync controller's table (sync-controller.ts); this module only finds the line and time it carries.
//
//   first   SEEK, line: true    the first spoken line, playing, following its speaker: a click on that line
//   rewind  SEEK, line: false   the line half a page back, keeping the play state and the followed player
//   toggle  PLAY / PAUSE
//   stop    STOP                paused at the first spoken line, with no current line: the screenplay player forgets its
//                               line on Stop, so its next Play starts at the first voice; so does the demo's
//   mute    the site-wide siteMuted, which the page sends on as MUTE
import { TABLE_REWIND_LINES, type PlaybackStatus } from './screenplay-playback.ts';
import { LINE_LEAD, type IndexEntry, type SyncIndex } from './sync-index.ts';
import type { SyncEvent, SyncState } from './sync-controller.ts';

/** Where the demo is, or is on its way to. */
const demoTime = (state: SyncState): number | null => state.intent?.t ?? (state.display?.demo === state.intent?.demo ? state.display?.t ?? null : null);

/** The last line begun (a line is sought `LINE_LEAD` before it starts), or none before the first. */
export function currentLine(index: SyncIndex, demo: string, t: number): IndexEntry | undefined {
  let found: IndexEntry | undefined;
  for (const entry of index.entries) {
    if (entry.start > t + LINE_LEAD) break;
    if (entry.demo_id === demo) found = entry;
  }
  return found;
}
/** The line itself, else the nearest one before it that has a demo time. */
function timedAt(index: SyncIndex, demo: string, position: number): IndexEntry | undefined {
  for (let i = position; i >= 0; i--) {
    const entry = index.spoken[i]?.entry;
    if (entry?.demo_id === demo) return entry;
  }
  return undefined;
}
export function firstLine(index: SyncIndex, demo: string): IndexEntry | undefined {
  return index.spoken.find(line => line.entry?.demo_id === demo)?.entry ?? undefined;
}
/** The table's rewind (screenplay-playback.ts): a fixed number of spoken lines back, in document order. */
export function rewindLine(index: SyncIndex, demo: string, clipId: string): IndexEntry | undefined {
  const at = index.spoken.findIndex(line => line.clip_id === clipId);
  return at < 0 ? undefined : timedAt(index, demo, Math.max(0, at - TABLE_REWIND_LINES)) ?? firstLine(index, demo);
}
/** A line the paper chose, when it has a demo time; otherwise the nearest one before it. */
export function indexedLine(index: SyncIndex, demo: string, clipId: string): IndexEntry | undefined {
  return timedAt(index, demo, index.spoken.findIndex(line => line.clip_id === clipId));
}
export const lead = (entry: IndexEntry) => Math.max(0, entry.start - LINE_LEAD);

export type ViewerTransportState = { status: PlaybackStatus; unavailable: ('first' | 'rewind' | 'stop')[] };
export function viewerTransportState(state: SyncState, index: SyncIndex | undefined): ViewerTransportState {
  const demo = state.intent?.demo, stopped = state.stopped !== null, t = demoTime(state);
  const unavailable: ViewerTransportState['unavailable'] = [];
  if (!index || !demo || !firstLine(index, demo)) unavailable.push('first');
  if (!index || !demo || stopped || t === null || !currentLine(index, demo, t)) unavailable.push('rewind');
  if (stopped) unavailable.push('stop');
  return { status: state.phase === 'FAIL' ? 'error' : stopped ? 'idle' : state.intent?.playing ? 'playing' : 'paused', unavailable };
}

type Options = {
  state: () => SyncState;
  index: () => SyncIndex | undefined;
  dispatch: (event: SyncEvent) => void;
  /** The clip half a page back on the displayed paper; undefined where there is no paper (the table). */
  paperRewind: (clipId: string, signal: AbortSignal) => Promise<string | undefined>;
};
export class ViewerTransport {
  private options: Options;
  private pending?: AbortController;
  constructor(options: Options) { this.options = options; }
  /** A rewind still looking for its line is dropped by every other control, and by leaving the viewer. */
  cancel() { this.pending?.abort(); this.pending = undefined; }
  first() {
    this.cancel();
    const demo = this.options.state().intent?.demo, index = this.options.index();
    const entry = demo && index && firstLine(index, demo);
    if (entry) this.options.dispatch({ type: 'SEEK', demo, t: lead(entry), follow: entry.steam_id, line: true });
  }
  toggle() {
    this.cancel();
    this.options.dispatch({ type: this.options.state().intent?.playing ? 'PAUSE' : 'PLAY' });
  }
  stop() {
    this.cancel();
    const demo = this.options.state().intent?.demo, index = this.options.index();
    const entry = demo && index ? firstLine(index, demo) : undefined;
    this.options.dispatch(entry ? { type: 'STOP', t: lead(entry), follow: entry.steam_id } : { type: 'STOP', t: 0 });
  }
  async rewind() {
    this.cancel();
    const state = this.options.state(), index = this.options.index(), demo = state.intent?.demo, t = demoTime(state);
    const from = index && demo && state.stopped === null && t !== null ? currentLine(index, demo, t) : undefined;
    if (!index || !demo || !from) return;
    const controller = this.pending = new AbortController();
    // A page that cannot be read falls back to the table's rule: rewinding never fails.
    const clip = await this.options.paperRewind(from.clip_id, controller.signal).catch(() => undefined);
    if (controller.signal.aborted || this.options.state().intent?.demo !== demo) return;
    this.pending = undefined;
    const entry = (clip && indexedLine(index, demo, clip)) || rewindLine(index, demo, from.clip_id);
    if (entry) this.options.dispatch({ type: 'SEEK', demo, t: lead(entry), line: false });
  }
}

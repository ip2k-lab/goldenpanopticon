// The demo viewer's transport controls against the sync controller (viewer-transport.ts). Synthetic data only.
import assert from 'node:assert/strict';
import { ScreenplayPlayback, TABLE_REWIND_LINES } from './src/screenplay-playback.ts';
import { buildSyncIndex } from './src/sync-index.ts';
import { initialSyncState, reduce, type SyncEvent, type SyncState } from './src/sync-controller.ts';
import { currentLine, firstLine, indexedLine, rewindLine, ViewerTransport, viewerTransportState } from './src/viewer-transport.ts';
import type { ScreenplayEntry, ScreenplayPage } from './src/screenplay-state.ts';
import type { TranscriptLine } from './src/transcript-state.ts';

const DEMO = 'ab'.repeat(32), A = (76561197960265728n + 11n).toString(), B = (76561197960265728n + 22n).toString();
const line = (n: number, ms: number | null): TranscriptLine => ({ clip_id: 'c' + n, speaker_name: 'Speaker', steam_id: n % 2 ? A : B, transcript: 'synthetic', demo_id: DEMO,
  recorded_at: null, round_time_ms: null, source_ordinal: n, audio_url: '/api/clips/c' + n + '/audio', words: [], demo_time_ms: ms, duration_ms: 2000 });
// 40 lines, 10 s apart. The first has no demo time, and neither has c20.
const lines = Array.from({ length: 40 }, (_, n) => line(n, n === 0 || n === 20 ? null : n * 10_000));
const entries: ScreenplayEntry[] = lines.map(item => ({ type: 'voice', line: item }));
const index = buildSyncIndex('tok', entries);

assert.equal(firstLine(index, DEMO)?.clip_id, 'c1', 'the first line with a demo time');
assert.equal(firstLine(index, 'cd'.repeat(32)), undefined);
assert.equal(currentLine(index, DEMO, 8.9), undefined, 'before the first line');
assert.equal(currentLine(index, DEMO, 9)?.clip_id, 'c1', 'a line is sought one second early');
assert.equal(currentLine(index, DEMO, 45)?.clip_id, 'c4', 'in the gap after a line');
assert.equal(indexedLine(index, DEMO, 'c7')?.clip_id, 'c7');
assert.equal(indexedLine(index, DEMO, 'c20')?.clip_id, 'c19', 'untimed: the nearest one before it');
assert.equal(indexedLine(index, DEMO, 'nope'), undefined);
assert.equal(rewindLine(index, DEMO, 'c32')?.clip_id, 'c19', 'twelve back is untimed');
assert.equal(rewindLine(index, DEMO, 'c3')?.clip_id, 'c1');

// The table's rewind is the screenplay player's, line for line.
{
  class FakeAudio extends EventTarget { src = ''; currentSrc = ''; currentTime = 0; duration = 2; paused = true; ended = false; muted = false; error = null;
    getAttribute() { return this.src; } removeAttribute() { this.src = ''; } load() {} pause() { this.paused = true; } play() { this.paused = false; this.dispatchEvent(new Event('playing')); return Promise.resolve(); } }
  const page = { token: 'tok', snapshot: 'snap', expires: new Date(Date.now() + 3_600_000).toISOString(), scope: {}, next: null, previous: null, lines, entries } as unknown as ScreenplayPage;
  const player = new ScreenplayPlayback({ audio: () => new FakeAudio() as unknown as HTMLAudioElement, url: item => item.audio_url!, page: () => page,
    fetchPage: async () => page, showPage: () => {}, beforePlay: () => {}, change: () => {} });
  for (const n of [1, 5, 12, 13, 14, 25, 39]) {
    player.play(lines[n], page);
    await player.rewind();
    const heard = player.state.line!.clip_id;
    assert.equal(rewindLine(index, DEMO, 'c' + n)?.clip_id, heard === 'c0' ? 'c1' : heard, `rewind from c${n}`);
  }
  assert.equal(TABLE_REWIND_LINES, 12);
}

// The controls through the real reducer.
function setup(phase: 'PAUSED' | 'PLAYING', t: number) {
  let state: SyncState = { ...initialSyncState(), phase, nextId: 5, fresh: 4, intent: { demo: DEMO, t: null, playing: phase === 'PLAYING', follow: B },
    display: { demo: DEMO, t, playing: phase === 'PLAYING', rate: 1, duration: 500, follow: B, followOk: true, ended: false, pct: null, audio: 'on' }, resumeT: t };
  const events: SyncEvent[] = [];
  let paper: (clip: string, signal: AbortSignal) => Promise<string | undefined> = async () => undefined;
  const transport = new ViewerTransport({ state: () => state, index: () => index, paperRewind: (clip, signal) => paper(clip, signal),
    dispatch: event => { events.push(event); state = reduce(state, event).state; } });
  return { transport, events, get state() { return state; }, set paper(value: typeof paper) { paper = value; } };
}
{
  const s = setup('PAUSED', 205);
  s.transport.first();
  assert.deepEqual(s.events, [{ type: 'SEEK', demo: DEMO, t: 9, follow: A, line: true }]);
  assert.equal(s.state.intent!.playing, true, 'first plays');
}
{
  // Rewind keeps the play state and the followed player, and counts from where a seek still on its way will land.
  for (const phase of ['PAUSED', 'PLAYING'] as const) {
    const s = setup(phase, 305);
    await s.transport.rewind();
    assert.deepEqual(s.events, [{ type: 'SEEK', demo: DEMO, t: 179, line: false }]);
    assert.equal(s.state.intent!.playing, phase === 'PLAYING'); assert.equal(s.state.intent!.follow, B);
    await s.transport.rewind();
    assert.equal((s.events[1] as { t: number }).t, 59, 'twelve more from line 18, not from the old time');
  }
  // The paper's own half page, and the table's rule when the page cannot be read.
  const s = setup('PLAYING', 305);
  s.paper = async clip => { assert.equal(clip, 'c30'); return 'c25'; };
  await s.transport.rewind();
  assert.equal((s.events[0] as { t: number }).t, 249);
  const failing = setup('PLAYING', 305);
  failing.paper = async () => { throw new Error('offline'); };
  await failing.transport.rewind();
  assert.equal((failing.events[0] as { t: number }).t, 179);
  // Another control pressed while the page is being read drops the rewind.
  const late = setup('PLAYING', 305);
  let answer!: (clip: string) => void;
  late.paper = () => new Promise(done => { answer = done; });
  const pending = late.transport.rewind();
  late.transport.toggle(); answer('c25'); await pending;
  assert.deepEqual(late.events, [{ type: 'PAUSE' }]);
}
{
  // Stop: paused where the next Play starts over, with no current line to rewind from, as the stopped screenplay player.
  const s = setup('PLAYING', 305);
  assert.deepEqual(viewerTransportState(s.state, index), { status: 'playing', unavailable: [] });
  s.transport.stop();
  assert.deepEqual(s.events, [{ type: 'STOP', t: 9, follow: A }]);
  assert.deepEqual(viewerTransportState(s.state, index), { status: 'idle', unavailable: ['rewind', 'stop'] });
  await s.transport.rewind();
  assert.equal(s.events.length, 1);
  s.transport.toggle();
  assert.deepEqual(s.events[1], { type: 'PLAY' });
  assert.equal(s.state.intent!.playing, true); assert.equal(s.state.stopped, null); assert.equal(s.state.intent!.t, 9, 'from the first line');
}
{
  // Before the index has come, or with nothing timed: play, pause and stop still work.
  const s = setup('PAUSED', 0);
  assert.deepEqual(viewerTransportState(s.state, undefined), { status: 'paused', unavailable: ['first', 'rewind'] });
  assert.deepEqual(viewerTransportState(s.state, index).unavailable, ['rewind'], 'before the first line');
  assert.equal(viewerTransportState({ ...s.state, phase: 'FAIL' }, index).status, 'error');
}
console.log('viewer transport ok');

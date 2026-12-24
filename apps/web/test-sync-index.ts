// Time -> line index for the synced screenplay (item-3 design 6.1). Synthetic data only.
import assert from 'node:assert/strict';
import { buildSyncIndex, fetchSyncIndex, lineAt, lineEnd, lineSeekTarget, lineStart, wordSeekTarget } from './src/sync-index.ts';
import { initialSyncState, type SyncState } from './src/sync-controller.ts';
import { jumpHides, keepJump, stopAt, type Stop, type StopJump } from './src/sync-stop.ts';
import { ScreenplayAuthorityError } from './src/screenplay-export.ts';
import type { ScreenplayEntry } from './src/screenplay-state.ts';
import type { TranscriptLine, TranscriptWord } from './src/transcript-state.ts';

const BASE = 76561197960265728n;
const A = (BASE + 11n).toString(), B = (BASE + 22n).toString();
const DEMO = 'ab'.repeat(32), OTHER = 'cd'.repeat(32);

function word(index: number, start: number | null, end: number | null, rate = 24000): TranscriptWord {
  return { word_index: index, text: 'w' + index, start_sample: start, end_sample: end, sample_rate: rate, playable: true,
    boundary_status: start === null ? 'unknown' : 'exact', start_seconds: start === null ? null : start / rate };
}
function line(clip: string, over: Partial<TranscriptLine> = {}): TranscriptLine {
  return { clip_id: clip, speaker_name: 'Speaker', steam_id: A, transcript: 'synthetic', demo_id: DEMO, recorded_at: null,
    round_time_ms: null, source_ordinal: 1, audio_url: '/api/clips/' + clip + '/audio?token=t', words: [], ...over };
}
const voice = (l: TranscriptLine): ScreenplayEntry => ({ type: 'voice', line: l });

// Start: samples over rate first, then milliseconds; nothing else is a time.
assert.equal(lineStart(line('a', { demo_start_sample: 240000, pcm_sample_rate: 24000, demo_time_ms: 9999 })), 10);
assert.equal(lineStart(line('a', { demo_time_ms: 12500 })), 12.5);
assert.equal(lineStart(line('a', { demo_start_sample: 240000, pcm_sample_rate: null, demo_time_ms: 3000 })), 3);
assert.equal(lineStart(line('a', { demo_start_sample: -1, pcm_sample_rate: 24000, demo_time_ms: null })), null);
assert.equal(lineStart(line('a', { demo_start_sample: 10, pcm_sample_rate: 7000 })), null, 'implausible rate');
assert.equal(lineStart(line('a', { demo_time_ms: null })), null);
assert.equal(lineStart(line('a')), null);
// End: duration, else the last timed word, else one second.
assert.equal(lineEnd(line('a', { duration_ms: 2500 }), 10), 12.5);
assert.equal(lineEnd(line('a', { words: [word(0, 0, 12000), word(1, 12000, 36000), word(2, null, null)] }), 10), 11.5);
assert.equal(lineEnd(line('a'), 10), 11);

// A line with no exact start falls back to its first voice packet's arrival (db/030), by the viewer's own rule:
// the same axis and rate, only for the known basis. An exact start always wins.
const ARRIVAL = { demo_time_ms: null, demo_start_sample: null, pcm_sample_rate: 24000, arrival_start_sample: 1_500_120, arrival_start_basis: 'first_packet_arrival_tick' };
assert.equal(lineStart(line('a', ARRIVAL)), 62.505);
assert.equal(lineStart(line('a', { ...ARRIVAL, arrival_start_sample: 0 })), 0);
assert.equal(lineStart(line('a', { ...ARRIVAL, demo_start_sample: 240_000 })), 10, 'exact samples win');
assert.equal(lineStart(line('a', { ...ARRIVAL, demo_time_ms: 9_000 })), 9, 'exact milliseconds win');
for (const over of [{ arrival_start_basis: 'something_else' }, { arrival_start_basis: null }, { arrival_start_sample: null }, { arrival_start_sample: -1 },
  { arrival_start_sample: 1.5 }, { pcm_sample_rate: null }, { pcm_sample_rate: 0 }])
  assert.equal(lineStart(line('a', { ...ARRIVAL, ...over })), null, JSON.stringify(over));

// Index: timed lines sorted by start, untimed flagged, events skipped, SteamID64 kept as a string.
const entries: ScreenplayEntry[] = [
  voice(line('c3', { demo_time_ms: 30_000, duration_ms: 4000, steam_id: B })),
  { type: 'event', event: { kind: 'synthetic' } } as unknown as ScreenplayEntry,
  voice(line('c1', { demo_start_sample: 240000, pcm_sample_rate: 24000, duration_ms: 10_000 })), // 10..20
  voice(line('c2', { demo_time_ms: 12_000, duration_ms: 2000 })),                                  // 12..14, inside c1
  voice(line('u1', { demo_time_ms: null })),
  voice(line('c4', { demo_time_ms: 30_000, duration_ms: 1000, steam_id: '123' })),                // same start as c3
  voice(line('o1', { demo_id: OTHER, demo_time_ms: 15_000, duration_ms: 1000 })),
];
const index = buildSyncIndex('token-1', entries);
assert.deepEqual(index.entries.map(e => e.clip_id), ['c1', 'c2', 'o1', 'c3', 'c4']);
assert.deepEqual([...index.untimed], ['u1']);
assert.equal(index.entries[0].steam_id, A); assert.equal(typeof index.entries[0].steam_id, 'string');
assert.equal(index.entries.find(e => e.clip_id === 'c4')!.steam_id, null, 'not a 17-digit SteamID64');
assert.deepEqual(index.maxEnd, [20, 20, 20, 34, 34]);

// Lookup: the covering line that started last; an earlier long line covers once a short one ends.
assert.equal(lineAt(index, DEMO, 9.99), undefined);
assert.equal(lineAt(index, DEMO, 10)?.clip_id, 'c1', 'start is inclusive');
assert.equal(lineAt(index, DEMO, 12.5)?.clip_id, 'c2', 'overlap: the later start wins');
assert.equal(lineAt(index, DEMO, 14)?.clip_id, 'c1', 'end is exclusive; the long line still covers');
assert.equal(lineAt(index, DEMO, 15.5)?.clip_id, 'c1', 'another demo never matches');
assert.equal(lineAt(index, OTHER, 15.5)?.clip_id, 'o1');
assert.equal(lineAt(index, DEMO, 20), undefined);
assert.equal(lineAt(index, DEMO, 30.5)?.clip_id, 'c4', 'same start: later in the document wins');
assert.equal(lineAt(index, DEMO, 32)?.clip_id, 'c3');
assert.equal(lineAt(buildSyncIndex('t', []), DEMO, 1), undefined);
// Large index: binary search agrees with a linear scan.
{
  const many = Array.from({ length: 2000 }, (_, i) => voice(line('m' + i, { demo_time_ms: (i * 7919) % 600_000, duration_ms: 500 + (i % 9) * 900 })));
  const big = buildSyncIndex('t', many);
  for (let t = 0; t < 600; t += 0.37) {
    let expected: string | undefined, best = -Infinity, order = -1;
    big.entries.forEach((e, i) => { if (e.start <= t && t < e.end && (e.start > best || (e.start === best && i > order))) { best = e.start; order = i; expected = e.clip_id; } });
    assert.equal(lineAt(big, DEMO, t)?.clip_id, expected, String(t));
  }
}

// Click targets: a line seeks 1 s early (never below 0) and follows its speaker; a word adds its offset.
assert.deepEqual(lineSeekTarget(line('a', { demo_time_ms: 12_000 })), { t: 11, follow: A });
assert.deepEqual(lineSeekTarget(line('a', { demo_time_ms: 400, steam_id: null })), { t: 0, follow: null });
assert.equal(lineSeekTarget(line('a')), null, 'untimed');
assert.equal(wordSeekTarget(line('a', { demo_time_ms: 12_000 }), word(3, 36000, 48000)), 13.5);
assert.equal(wordSeekTarget(line('a', { demo_time_ms: 12_000 }), word(3, null, null)), 12, 'untimed word: the line start');
assert.equal(wordSeekTarget(line('a'), word(3, 36000, 48000)), null);

// An arrival-timed line is indexed, highlighted and sought like any other; only a line with neither start is untimed.
{
  const timed = buildSyncIndex('t', [voice(line('exact', { demo_time_ms: 60_000, duration_ms: 3000, steam_id: B })),
    voice(line('arrival', { ...ARRIVAL, duration_ms: 4000 })), voice(line('neither', { demo_time_ms: null }))]);
  assert.deepEqual(timed.entries.map(e => [e.clip_id, e.start, e.end]), [['exact', 60, 63], ['arrival', 62.505, 66.505]]);
  assert.deepEqual([...timed.untimed], ['neither']);
  assert.equal(lineAt(timed, DEMO, 62.5)?.clip_id, 'exact'); assert.equal(lineAt(timed, DEMO, 62.51)?.clip_id, 'arrival');
  assert.deepEqual(lineSeekTarget(line('arrival', ARRIVAL)), { t: 61.505, follow: A });
  assert.equal(wordSeekTarget(line('arrival', ARRIVAL), word(3, 36000, 48000)), 64.005);
  // The table's compact lines omit every sample field: the index, built from the full document, has their start.
  const compact = line('arrival', { demo_time_ms: null });
  assert.equal(lineSeekTarget(compact), null, 'no index yet: no time');
  assert.deepEqual(lineSeekTarget(compact, timed), { t: 61.505, follow: A });
  assert.equal(wordSeekTarget(compact, word(3, 36000, 48000), timed), 64.005);
  assert.equal(wordSeekTarget(compact, word(3, null, null), timed), 62.505);
  assert.equal(lineSeekTarget(line('neither'), timed), null); assert.equal(wordSeekTarget(line('neither'), word(3, 36000, 48000), timed), null);
  assert.equal(lineSeekTarget(line('arrival', { demo_id: OTHER }), timed), null, 'another demo never matches');
  assert.deepEqual(lineSeekTarget(line('exact', { demo_time_ms: 50_000 }), timed), { t: 49, follow: A }, 'the line\'s own exact time wins');
}

// Fetch: the full projection without events, bound to the page's token and snapshot.
{
  const urls: string[] = [];
  const body = { token: 'tok', snapshot: 'snap', showEvents: false, scope: { demoId: DEMO }, expires: new Date(Date.now() + 3_600_000).toISOString(),
    entries: entries.filter(e => e.type === 'voice'), total_entries: 6 };
  // The token binds its event filter, so the page's own setting is sent; events are skipped when indexing.
  for (const showEvents of [false, true]) {
    const ok: typeof fetch = async input => { urls.push(String(input)); return new Response(JSON.stringify({ ...body, showEvents,
      entries: showEvents ? [{ type: 'event', event: { kind: 'synthetic' } }, ...body.entries] : body.entries, total_entries: showEvents ? 7 : 6 }), { status: 200 }); };
    const fetched = await fetchSyncIndex({ token: 'tok', snapshot: 'snap', showEvents }, '', new AbortController().signal, ok);
    assert.equal(fetched.token, 'tok'); assert.equal(fetched.entries.length, 5);
    const url = new URL(urls.at(-1)!, 'http://x');
    assert.equal(url.pathname, '/api/screenplay/document');
    assert.equal(url.searchParams.get('showEvents'), showEvents ? '1' : '0'); assert.equal(url.searchParams.get('token'), 'tok');
    assert.equal(url.searchParams.has('projection'), false);
  }
  for (const status of [403, 409, 410]) {
    const refused: typeof fetch = async () => new Response('{}', { status });
    await assert.rejects(fetchSyncIndex({ token: 'tok', snapshot: 'snap', showEvents: false }, '', new AbortController().signal, refused), ScreenplayAuthorityError);
  }
  const moved: typeof fetch = async () => new Response(JSON.stringify({ ...body, token: 'other' }), { status: 200 });
  await assert.rejects(fetchSyncIndex({ token: 'tok', snapshot: 'snap', showEvents: false }, '', new AbortController().signal, moved), ScreenplayAuthorityError);
  const mismatched: typeof fetch = async () => new Response(JSON.stringify({ ...body, showEvents: true }), { status: 200 });
  await assert.rejects(fetchSyncIndex({ token: 'tok', snapshot: 'snap', showEvents: false }, '', new AbortController().signal, mismatched), ScreenplayAuthorityError);
}

// Moments: an entry's own time, else the first timed line after it, else none. Positions are document order.
{
  const event = (demo_time_ms: number | null): ScreenplayEntry => ({ type: 'event', event: { kind: 'teamplay_round_start', demo_time_ms } } as unknown as ScreenplayEntry);
  const chat = (demo_time_ms: number | null): ScreenplayEntry => ({ type: 'chat', chat: { demo_time_ms } } as unknown as ScreenplayEntry);
  const { moments } = buildSyncIndex('t', [event(9500), event(null), chat(11_000), voice(line('u', { demo_time_ms: null })),
    voice(line('a', { demo_start_sample: 288000, pcm_sample_rate: 24000 })), chat(null), event(20_000), event(null)]);
  assert.deepEqual(moments, [9.5, 12, 11, 12, 12, null, 20, null], 'an untimed stop takes the next timed line, never the next event');
}

// The jump to a stop, every cell of the table in sync-stop.ts.
{
  const state = (t: number | null, shown: number | null): SyncState => ({ ...initialSyncState(), phase: t === null ? 'PLAYING' : 'SEEK',
    intent: { demo: DEMO, t, playing: true, follow: A }, display: shown === null ? null : { t: shown } as SyncState['display'] });
  const off = initialSyncState();
  const stop: Stop = { entryIndex: 4 };
  const waiting: StopJump = { stop, t: null, before: null }, after: StopJump = { stop, t: null, before: 60 };
  assert.equal(keepJump(undefined, state(null, 5)), undefined);
  assert.equal(keepJump(waiting, state(null, 5)), waiting);
  assert.equal(keepJump(after, state(60, 5)), after, 'an older click still on its way does not replace the stop');
  assert.equal(keepJump(after, state(null, 60)), after);
  assert.equal(keepJump(waiting, state(61, 5)), undefined, 'a newer click does');
  assert.equal(keepJump(waiting, off), undefined);
  assert.equal(jumpHides(waiting, state(null, 5), 4), false);
  const jump: StopJump = { stop, t: 100, before: null };
  // Seeking: whatever the viewer still reports, no line is highlighted.
  assert.equal(keepJump(jump, state(100, 5)), jump);
  assert.equal(jumpHides(jump, state(100, 5), 4), true); assert.equal(jumpHides(jump, state(100, 150), 149), true);
  assert.equal(keepJump(jump, state(70, 5)), undefined); assert.equal(keepJump(jump, off), undefined);
  // Landed: only lines from before the stop stay hidden, until the viewer is back before it.
  assert.equal(keepJump(jump, state(null, 99.98)), jump);
  assert.equal(jumpHides(jump, state(null, 100), 98), true); assert.equal(jumpHides(jump, state(null, 100), 100), false);
  assert.equal(keepJump(jump, state(null, 98)), undefined); assert.equal(keepJump(jump, state(130, 120)), undefined);
}
// The stop the demo is at.
{
  const state = (t: number | null, shown: number, over: Partial<SyncState> = {}): SyncState => ({ ...initialSyncState(), phase: t === null ? 'PLAYING' : 'SEEK',
    intent: { demo: DEMO, t, playing: true, follow: null }, display: { demo: DEMO, t: shown } as SyncState['display'], ...over });
  // The map and the first round share an entry; a capture and the round's end share a time; stop 5 has no time of its own
  // and takes a later line's, past stop 6; nothing timed follows stop 7.
  const stops: Stop[] = [0, 0, 2, 4, 5, 6, 7, 9].map(entryIndex => ({ entryIndex }));
  const moments = [10, 11, 20, 21, 30, 30, 50, 40, 50, null];
  const at = (s: SyncState, jump?: StopJump) => stopAt(stops, moments, s, jump);
  const jumpTo = (i: number): StopJump => ({ stop: stops[i], t: moments[stops[i].entryIndex], before: null });
  assert.equal(at(state(null, 5)), 0, 'before the first round: the map');
  assert.equal(at(state(null, 10)), 1); assert.equal(at(state(null, 29.9)), 2); assert.equal(at(state(null, 30)), 4);
  assert.equal(at(state(null, 45)), 6, 'times need not rise with the list'); assert.equal(at(state(null, 99)), 6);
  // No place: closed, loading, failed, another demo, no report, no stops.
  for (const over of [initialSyncState(), { phase: 'CONN' }, { phase: 'LOAD' }, { phase: 'FAIL' }, { display: null }, { display: { demo: OTHER, t: 30 } }] as Partial<SyncState>[])
    assert.equal(at(state(null, 30, over), jumpTo(2)), undefined);
  assert.equal(stopAt([], moments, state(null, 30), undefined), undefined);
  // Seeking: the chosen stop, whether the old reports are before or after it.
  assert.equal(at(state(20, 99), jumpTo(2)), 2); assert.equal(at(state(30, 5), jumpTo(3)), 3);
  // Landed: also just short of it, and among stops at its time; the next later stop takes over.
  assert.equal(at(state(null, 29.5), jumpTo(3)), 3); assert.equal(at(state(null, 35), jumpTo(3)), 3); assert.equal(at(state(null, 30), jumpTo(4)), 4);
  assert.equal(at(state(null, 10), jumpTo(0)), 0, 'the map, not the round at its entry'); assert.equal(at(state(null, 10), jumpTo(1)), 1);
  assert.equal(at(state(null, 40), jumpTo(3)), 6);
  assert.equal(at(state(null, 5), undefined), 0, 'scrubbed back: keepJump dropped the jump');
  assert.equal(at(state(null, 35), { stop: { entryIndex: 99 }, t: 30, before: null }), 4, 'a stop of another list');
}
console.log('sync index ok');

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScreenplayPlayback } from './src/screenplay-playback.ts';
import type { ScreenplayPage, ScreenplayEntry } from './src/screenplay-state.ts';
import type { TranscriptLine } from './src/transcript-state.ts';

const line = (id: string): TranscriptLine => ({
  clip_id: id, demo_id: 'synthetic-demo', speaker_name: 'Synthetic actor', steam_id: null,
  recorded_at: null, round_time_ms: null, source_ordinal: 0, transcript: id,
  audio_url: '/api/clips/' + id + '/audio?token=signed', words: [],
});
const a = line('a'), b = line('b'), c = line('c');
const voice = (line: TranscriptLine): ScreenplayEntry => ({ type: 'voice', line });
const event: ScreenplayEntry = { type: 'event', event: { event_id: 'event', demo_id: 'synthetic-demo', kind: 'teamplay_round_start', demo_time_ms: 0 } };
const chat: ScreenplayEntry = { type: 'chat', chat: { chat_id: 'chat', demo_id: 'synthetic-demo', source_ordinal: 0, demo_tick: 0, demo_time_ms: 0, round_number: null, round_time_ms: null, steam_id: null, handle: 'Synthetic actor', channel: 'all', is_dead: false, text: 'Synthetic chat' } };
const page = (entries: ScreenplayEntry[], extra: Partial<ScreenplayPage> = {}): ScreenplayPage => ({
  token: 'signed', snapshot: '1', expires: new Date(Date.now() + 60_000).toISOString(),
  scope: { demoId: 'synthetic-demo', steamId: 'synthetic-actor', sides: true },
  next: null, previous: null, lines: entries.flatMap(entry => entry.type === 'voice' ? [entry.line] : []), entries, ...extra,
});
class FakeAudio extends EventTarget {
  src = ''; currentSrc = ''; currentTime = 0; duration = 10; muted = false; ended = false; paused = true;
  plays: string[] = [];
  result?: () => Promise<void>;
  error: { code: number } | null = null;
  play() {
    this.plays.push(this.src); this.paused = false; this.ended = false;
    if (this.result) return this.result();
    this.dispatchEvent(new Event('playing'));
    return Promise.resolve();
  }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  getAttribute() { return this.src; }
  removeAttribute() { this.src = ''; this.currentSrc = ''; }
  load() {}
  end() { this.ended = true; this.paused = true; this.currentTime = this.duration; this.dispatchEvent(new Event('ended')); }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 12));
function setup(initial = page([voice(a), voice(b)]), fetcher?: (cursor?: string, signal?: AbortSignal) => Promise<ScreenplayPage>) {
  const audio = new FakeAudio();
  const shown: (string | undefined)[] = [];
  const requests: (string | undefined)[] = [];
  let currentPage = initial, created = 0;
  const controller = new ScreenplayPlayback({
    audio: () => { created++; return audio as unknown as HTMLAudioElement; },
    url: line => line.audio_url,
    page: () => currentPage,
    fetchPage: async (bound, cursor, signal) => {
      assert.equal(bound.token, initial.token); assert.equal(bound.snapshot, initial.snapshot);
      assert.deepEqual(bound.scope, initial.scope); requests.push(cursor);
      if (!fetcher) throw new Error('Unexpected fetch');
      return fetcher(cursor, signal);
    },
    showPage: (next, cursor) => { currentPage = next; shown.push(cursor); },
    beforePlay() {}, change() {}, delay: 5,
  });
  return { controller, audio, shown, requests, created: () => created };
}

test('Continue is on by default and a new controller waits for the next clip', async () => {
  const {controller, audio} = setup();
  controller.play(a, page([voice(a), voice(b)]));
  assert.equal(audio.plays.length, 1, 'play must run synchronously');
  audio.end();
  assert.equal(controller.state.status, 'waiting');
  controller.stop();
});
test('with Continue off it is one full clip and play uses the originating gesture stack', async () => {
  const {controller, audio} = setup();
  controller.setContinue(false);
  controller.play(a, page([voice(a), voice(b)]));
  assert.equal(audio.plays.length, 1, 'play must run synchronously');
  assert.equal(audio.currentTime, 0);
  audio.end(); await tick();
  assert.equal(audio.plays.length, 1); assert.equal(controller.state.status, 'idle');
});
test('Continue waits then follows voice order across chat/event-only signed pages', async () => {
  const first = page([voice(a), chat], { next: 'p2' });
  const middle = page([event, chat], { previous: 'p1', next: 'p3' });
  const last = page([event, voice(b), voice(c)], { previous: 'p2' });
  const {controller, audio, requests, shown, created} = setup(first, async cursor => cursor === 'p2' ? middle : last);
  controller.setContinue(true); controller.play(a, first); audio.end();
  assert.equal(controller.state.status, 'waiting'); assert.equal(requests.length, 0);
  await tick();
  assert.deepEqual(requests, ['p2', 'p3']); assert.deepEqual(shown, ['p2', 'p3']);
  assert.equal(controller.state.line?.clip_id, 'b'); assert.equal(created(), 1);
  audio.end(); await tick(); assert.equal(controller.state.line?.clip_id, 'c');
  audio.end(); await tick(); assert.equal(controller.state.status, 'idle');
  assert.match(controller.state.message, /End/);
});
test('first voice means start of signed scope, not first voice on the current page', async () => {
  const current = page([voice(c)], {previous: 'older'}), first = page([chat], {next: 'voice-page'});
  const {controller, audio, requests} = setup(current, async cursor => cursor ? page([voice(a)]) : first);
  await controller.first(); assert.deepEqual(requests, [undefined, 'voice-page']);
  assert.equal(controller.state.line?.clip_id, 'a'); assert.equal(audio.currentTime, 0);
});
test('first voice on initial page plays synchronously without an unnecessary fetch', () => {
  const {controller, audio} = setup(page([event, voice(a)]));
  void controller.first(); assert.equal(audio.plays.length, 1); controller.stop();
});
for (const action of ['stop', 'hidden', 'uncheck', 'new-line'] as const) {
  test(`${action} cancels the ended delay`, async () => {
    const initial = page([voice(a), voice(b)]), {controller, audio} = setup(initial);
    controller.setContinue(true); controller.play(a, initial); audio.end();
    if (action === 'uncheck') controller.setContinue(false);
    else if (action === 'new-line') controller.play(b, initial);
    else controller[action]();
    await tick(); assert.equal(audio.plays.length, action === 'new-line' ? 2 : 1);
    controller.stop();
  });
}
test('late page response after stop cannot show a page or restart playback', async () => {
  let resolve!: (page: ScreenplayPage) => void;
  let signal: AbortSignal | undefined;
  const initial = page([voice(a)], {next: 'pending'});
  const {controller, audio, shown} = setup(initial, (_, incoming) => { signal = incoming; return new Promise(r => { resolve = r; }); });
  controller.setContinue(true); controller.play(a, initial); audio.end(); await tick();
  controller.stop(); assert.equal(signal?.aborted, true);
  resolve(page([voice(b)])); await tick();
  assert.deepEqual(shown, []); assert.equal(audio.plays.length, 1); assert.equal(controller.state.status, 'idle');
});
test('late rejection and ended event from an earlier clip cannot affect a new clip', async () => {
  const initial = page([voice(a), voice(b)]), {controller, audio} = setup(initial);
  let reject!: (reason: Error) => void;
  audio.result = () => new Promise((_, r) => { reject = r; });
  controller.play(a, initial); audio.result = undefined; controller.play(b, initial);
  reject(new Error('old failure'));
  for (const name of ['ended','pause','error']) audio.dispatchEvent(new Event(name));
  await tick();
  assert.equal(controller.state.status, 'playing'); assert.equal(controller.state.line?.clip_id, 'b');
  controller.stop();
});
test('Safari gesture rejection retains the next clip; actual Play resumes it on the same element', async () => {
  const initial = page([voice(a), voice(b)]), {controller, audio, created} = setup(initial);
  controller.setContinue(true); controller.play(a, initial);
  audio.result = () => Promise.reject(Object.assign(new Error('gesture'), {name:'NotAllowedError'}));
  audio.end(); await tick();
  assert.equal(controller.state.status, 'blocked'); assert.equal(controller.state.line?.clip_id, 'b');
  assert.match(controller.state.message, /Press Play/);
  audio.result = undefined; controller.toggle();
  assert.equal(controller.state.status, 'playing'); assert.equal(created(), 1); controller.stop();
});
test('pause resumes at the same position; rewind selects an earlier line; mute survives clip changes', async () => {
  const initial = page([voice(a), voice(b)]), {controller, audio} = setup(initial);
  controller.play(a, initial); audio.currentTime = 8; controller.toggle();
  assert.equal(controller.state.status, 'paused'); controller.toggle(); assert.equal(audio.currentTime, 8);
  controller.play(b, initial); await controller.rewind();
  assert.equal(controller.state.line?.clip_id, 'a'); assert.equal(audio.currentTime, 0);
  controller.pause(); await controller.rewind(); assert.equal(controller.state.status, 'paused');
  controller.mute(); controller.play(b, initial); assert.equal(audio.muted, true); controller.mute(); assert.equal(audio.muted, false);
  controller.setContinue(true); audio.end(); await tick(); assert.equal(controller.state.status, 'idle');
});
for (const variant of ['expired', 'rebound', 'fetch-error', 'loop'] as const) {
  test(`${variant} page stops continuation rather than refreshing scope or skipping`, async () => {
    const initial = page([voice(a)], {next:'p2'});
    const {controller, audio} = setup(initial, async () => {
      if (variant === 'fetch-error') throw new Error('Could not continue this transcript.');
      return page(variant === 'loop' ? [event] : [voice(b)], variant === 'expired' ? {expires: '2000-01-01'} : variant === 'rebound' ? {token:'different'} : {next:'p2'});
    });
    controller.setContinue(true); controller.play(a, initial); audio.end(); await tick();
    assert.equal(controller.state.status, 'error'); assert.equal(audio.plays.length, 1);
  });
}
test('expired initial URL, stale inspector line and native media errors never advance', async () => {
  const {controller, audio} = setup();
  controller.play(a, page([voice(a)], {expires:'2000-01-01'})); assert.equal(audio.plays.length, 0);
  controller.play(c, page([voice(a)])); assert.equal(audio.plays.length, 0);
  controller.setContinue(true); controller.play(a, page([voice(a), voice(b)]));
  audio.error = {code: 2}; audio.dispatchEvent(new Event('error'));
  await tick(); assert.equal(audio.plays.length, 1); assert.equal(controller.state.status, 'error');
});
test('AbortError is recoverable only with another gesture and stop invalidates a pending play rejection', async () => {
  const {controller, audio} = setup();
  audio.result = () => Promise.reject(Object.assign(new Error('interrupted'), {name:'AbortError'}));
  controller.play(a, page([voice(a)])); await tick(); assert.equal(controller.state.status, 'paused');
  controller.play(a, page([voice(a)])); controller.stop(); await tick(); assert.equal(controller.state.status, 'idle');
});
test('unchecking Continue while a requested clip buffers does not cancel that clip', () => {
  const {controller, audio} = setup();
  audio.result = () => new Promise(() => {});
  controller.setContinue(true); controller.play(a, page([voice(a)]));
  controller.setContinue(false);
  assert.equal(controller.state.line?.clip_id, 'a'); assert.equal(audio.paused, false);
  controller.stop();
});

test('rewind traverses signed pages, including pages without voices, and preserves pause', async () => {
  const current = page([voice(c)], {previous:'empty'});
  const middle = page([event], {previous:'older'});
  const older = page([voice(a), voice(b)]);
  const {controller, audio, requests, shown} = setup(current, async cursor => cursor === 'empty' ? middle : older);
  controller.play(c, current); controller.pause(); controller.mute();
  await controller.rewind();
  assert.deepEqual(requests, ['empty', 'older']); assert.deepEqual(shown, ['older']);
  assert.equal(controller.state.line?.clip_id, 'a'); assert.equal(controller.state.status, 'paused');
  assert.equal(audio.muted, true); assert.equal(audio.plays.length, 1);
});
test('rewind ignores late responses after scope is stopped', async () => {
  let resolve!: (value: ScreenplayPage) => void;
  const current = page([voice(c)], {previous:'older'});
  const {controller, shown} = setup(current, () => new Promise(r => { resolve = r; }));
  controller.play(c, current); const pending = controller.rewind(); controller.stop();
  resolve(page([voice(a)])); await pending;
  assert.deepEqual(shown, []); assert.equal(controller.state.status, 'idle');
});

test('bounded physical rewind preserves pause and ignores a late destination after stop', async () => {
  const current = page([voice(c)]), prior = page([voice(a)]), audio = new FakeAudio();
  let resolve!: (value: { line: TranscriptLine; page: ScreenplayPage; select: () => void }) => void;
  let selected = 0;
  const controller = new ScreenplayPlayback({ audio: () => audio as unknown as HTMLAudioElement,
    url: line => line.audio_url, page: () => current, fetchPage: async () => { throw new Error('Unexpected cursor read'); },
    showPage() {}, beforePlay() {}, change() {}, rewindPage: async () => new Promise(r => resolve = r) });
  controller.play(c, current); controller.pause();
  const paused = controller.rewind(); resolve({ line: a, page: prior, select: () => selected++ }); await paused;
  assert.equal(controller.state.line?.clip_id, 'a'); assert.equal(controller.state.status, 'paused'); assert.equal(selected, 1);
  controller.play(c, current); const stopped = controller.rewind(); controller.stop();
  resolve({ line: a, page: prior, select: () => selected++ }); await stopped;
  assert.equal(controller.state.status, 'idle'); assert.equal(selected, 1); assert.equal(audio.plays.length, 2);
});

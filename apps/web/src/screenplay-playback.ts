import { entriesFor } from './screenplay-state.ts';
import type { ScreenplayPage } from './screenplay-state.ts';
import type { TranscriptLine } from './transcript-state.ts';

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'waiting' | 'blocked' | 'error';
export type PlaybackState = {
  status: PlaybackStatus;
  line?: TranscriptLine;
  muted: boolean;
  message: string;
  shortClip: boolean;
};
/** Table view has no physical layout: half a page is about this many spoken entries. */
export const TABLE_REWIND_LINES = 12;
type RewindTarget = { line: TranscriptLine; page: ScreenplayPage; select?: () => void };
type Options = {
  audio: () => HTMLAudioElement;
  url: (line: TranscriptLine) => string;
  page: () => ScreenplayPage | undefined;
  fetchPage: (page: ScreenplayPage, cursor: string | undefined, signal: AbortSignal) => Promise<ScreenplayPage>;
  showPage: (page: ScreenplayPage, cursor: string | undefined) => void;
  rewindTarget?: (line: TranscriptLine) => RewindTarget | null | undefined;
  rewindPage?: (line: TranscriptLine, page: ScreenplayPage, signal: AbortSignal) => Promise<RewindTarget | undefined>;
  beforePlay: () => void;
  change: (state: PlaybackState) => void;
  delay?: number;
};

/** One native element survives clip changes, preserving Safari's gesture permission.
 * Never await before play() for an already loaded line. A rejected continuation
 * stays on that line and asks for a real Play gesture; it never skips speech. */
export class ScreenplayPlayback {
  state: PlaybackState = { status: 'idle', muted: false, message: '', shortClip: false };
  private options: Options;
  private element?: HTMLAudioElement;
  private page?: ScreenplayPage;
  private generation = 0;
  private pending?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private unbind?: () => void;
  private continuing = true;

  constructor(options: Options) { this.options = options; }
  private update(patch: Partial<PlaybackState>) {
    this.state = { ...this.state, ...patch };
    this.options.change(this.state);
  }
  private cancel() {
    this.generation++;
    this.pending?.abort();
    this.pending = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  private valid(page: ScreenplayPage) {
    if (!Number.isFinite(Date.parse(page.expires)) || Date.parse(page.expires) <= Date.now())
      throw new Error('This transcript has expired. Reload the transcript to play.');
  }
  private fail(message = 'Could not play this clip. Reload the transcript and try again.') {
    this.cancel();
    this.unbind?.();
    this.element?.pause();
    this.update({ status: 'error', message });
  }
  setContinue(value: boolean) {
    this.continuing = value;
    if (!value && (this.state.status === 'waiting' || (this.pending && this.state.line))) this.stop();
  }
  play(line: TranscriptLine, page: ScreenplayPage, seconds = 0, autoplay = true) {
    this.cancel();
    this.unbind?.();
    this.page = page;
    this.update({ line, status: 'loading', message: '', shortClip: false });
    try {
      this.valid(page);
      if (!entriesFor(page).some(entry => entry.type === 'voice' && entry.line.clip_id === line.clip_id &&
          entry.line.demo_id === line.demo_id && entry.line.audio_url === line.audio_url))
        throw new Error('This line is no longer in the transcript. Reload it before playing.');
      if (!line.audio_url) throw new Error('This line has no playable recording.');
      const audio = this.element ??= this.options.audio();
      audio.pause();
      this.options.beforePlay();
      audio.muted = this.state.muted;
      // Assign directly before play, in the originating click/keyboard call stack.
      const url = this.options.url(line);
      if (audio.getAttribute('src') !== url) audio.src = url;
      audio.currentTime = seconds;
      const generation = this.generation;
      const expected = audio.src;
      const current = () => generation === this.generation && audio.src === expected &&
        (!audio.currentSrc || audio.currentSrc === expected);
      const handlers = {
        playing: () => { if (current() && !audio.paused) this.update({ status: 'playing', message: '' }); },
        pause: () => {
          if (current() && audio.paused && !audio.ended && ['playing', 'loading'].includes(this.state.status))
            this.update({ status: 'paused' });
        },
        loadedmetadata: () => {
          if (current()) this.update({ shortClip: Number.isFinite(audio.duration) && audio.duration <= 5 });
        },
        error: () => { if (current() && audio.error) this.fail(); },
        ended: () => {
          if (!current() || !audio.ended) return;
          if (!this.continuing) { this.stop(); return; }
          this.update({ status: 'waiting' });
          this.timer = setTimeout(() => {
            if (current() && this.continuing) void this.advance();
          }, this.options.delay ?? 300);
        },
      };
      for (const [name, handler] of Object.entries(handlers)) audio.addEventListener(name, handler);
      this.unbind = () => {
        for (const [name, handler] of Object.entries(handlers)) audio.removeEventListener(name, handler);
      };
      this.update({ shortClip: Number.isFinite(audio.duration) && audio.duration <= 5 });
      if (autoplay) this.attempt(generation);
      else this.update({ status: 'paused' });
    } catch (cause) { this.fail((cause as Error).message); }
  }
  private attempt(generation: number) {
    const audio = this.element!;
    try {
      // play may reject or throw synchronously on some browsers/devices.
      void Promise.resolve(audio.play()).catch(cause => {
        if (generation !== this.generation) return;
        if (cause?.name === 'NotAllowedError') {
          this.update({ status: 'blocked', message: 'Press Play to continue audio.' });
        } else if (cause?.name === 'AbortError') {
          this.update({ status: 'paused', message: 'Playback was interrupted. Press Play to resume.' });
        } else this.fail();
      });
    } catch (cause) {
      if ((cause as Error).name === 'NotAllowedError')
        this.update({ status: 'blocked', message: 'Press Play to continue audio.' });
      else this.fail();
    }
  }
  toggle() {
    if (['playing', 'loading', 'waiting'].includes(this.state.status)) { this.pause(); return; }
    if (!this.element || !this.state.line || !this.page) { void this.first(); return; }
    try {
      this.valid(this.page);
      this.play(this.state.line, this.page, this.element.ended ? 0 : this.element.currentTime);
    } catch (cause) { this.fail((cause as Error).message); }
  }
  pause() {
    // Invalidate pending play promises; resume rebinds this same native element.
    const line = this.state.line, page = this.page;
    this.cancel();
    this.unbind?.();
    this.element?.pause();
    this.update({ status: line && page ? 'paused' : 'idle', message: '' });
  }
  stop(message = '') {
    this.cancel();
    this.unbind?.();
    if (this.element) {
      this.element.pause();
      this.element.removeAttribute('src');
      this.element.load();
    }
    this.page = undefined;
    this.update({ status: 'idle', line: undefined, message, shortClip: false });
  }
  async rewind() {
    const line = this.state.line, page = this.page;
    if (!this.element || !line || !page) return;
    const resume = !['paused', 'blocked'].includes(this.state.status);
    if (this.options.rewindPage) {
      this.cancel();
      const generation = this.generation, controller = new AbortController();
      this.pending = controller;
      this.element.pause(); this.update({ status: 'loading', message: '' });
      try {
        const target = await this.options.rewindPage(line, page, controller.signal);
        if (controller.signal.aborted || generation !== this.generation) return;
        if (target && (target.page.token !== page.token || target.page.snapshot !== page.snapshot))
          throw new Error('The transcript changed. Reload it before continuing playback.');
        target?.select?.();
        this.play(target?.line ?? line, target?.page ?? page, 0, resume);
      } catch (cause) { if (!controller.signal.aborted && generation === this.generation) this.fail((cause as Error).message); }
      return;
    }
    const target = this.options.rewindTarget?.(line);
    if (target === null) {
      this.update({ message: 'Preparing the screenplay. Try rewind again shortly.' });
      return;
    }
    const jump = (entry: TranscriptLine, source: ScreenplayPage, select?: () => void) => {
      if (source.token !== page.token || source.snapshot !== page.snapshot) {
        this.fail('The transcript changed. Reload it before continuing playback.'); return;
      }
      try {
        this.valid(source);
        if (!entriesFor(source).some(item => item.type === 'voice' && item.line.clip_id === entry.clip_id &&
          item.line.demo_id === entry.demo_id && item.line.audio_url === entry.audio_url))
          throw new Error('This line is no longer in the transcript. Reload it before playing.');
      } catch (cause) { this.fail((cause as Error).message); return; }
      select?.();
      this.play(entry, source, 0, resume);
    };
    if (target) { jump(target.line, target.page, target.select); return; }
    // Table view: follow signed previous cursors if necessary.
    const voices = entriesFor(page).filter(entry => entry.type === 'voice');
    const index = voices.findIndex(entry => entry.type === 'voice' && entry.line.clip_id === line.clip_id);
    if (index < 0) { this.fail(); return; }
    if (index >= TABLE_REWIND_LINES || !page.previous) {
      const candidate = voices[Math.max(0, index - TABLE_REWIND_LINES)];
      if (candidate?.type === 'voice') jump(candidate.line, page);
      return;
    }
    this.cancel();
    const generation = this.generation, controller = new AbortController();
    this.pending = controller;
    this.element.pause();
    this.update({ status: 'loading', message: '' });
    try {
      let cursor: string | null = page.previous;
      let remaining = TABLE_REWIND_LINES - index;
      let candidate: TranscriptLine | undefined = index ? voices[0].line : undefined;
      let candidatePage = page, candidateCursor: string | undefined;
      const seen = new Set<string>();
      while (cursor) {
        if (seen.has(cursor) || seen.size >= 1000) throw new Error('Could not rewind this transcript. Reload it to try again.');
        seen.add(cursor);
        const previous = await this.options.fetchPage(page, cursor, controller.signal);
        if (controller.signal.aborted || generation !== this.generation) return;
        this.valid(previous);
        if (previous.token !== page.token || previous.snapshot !== page.snapshot)
          throw new Error('The transcript changed. Reload it before continuing playback.');
        const candidates = entriesFor(previous).filter(entry => entry.type === 'voice');
        if (candidates.length) {
          candidate = candidates[Math.max(0, candidates.length - remaining)].line;
          candidatePage = previous; candidateCursor = cursor;
          remaining -= candidates.length;
          if (remaining <= 0) break;
        }
        cursor = previous.previous;
      }
      if (!candidate) { jump(line, page); return; }
      if (candidatePage !== page) this.options.showPage(candidatePage, candidateCursor);
      jump(candidate, candidatePage);
    } catch (cause) {
      if (!controller.signal.aborted && generation === this.generation) this.fail((cause as Error).message);
    }
  }
  setMuted(muted: boolean) {
    if (this.element) this.element.muted = muted;
    this.update({ muted });
  }
  mute() { this.setMuted(!this.state.muted); }
  async first() {
    const page = this.options.page();
    if (!page) return;
    this.stop();
    this.update({ status: 'loading' });
    // Already at the start: retain the synchronous user gesture to play.
    if (!page.previous) { await this.find(page, undefined, 0); return; }
    await this.find(page, undefined, 0, true);
  }
  private async advance() {
    const page = this.page, line = this.state.line;
    if (!page || !line) return;
    const entries = entriesFor(page);
    const index = entries.findIndex(entry => entry.type === 'voice' && entry.line.clip_id === line.clip_id);
    if (index < 0) { this.fail(); return; }
    this.cancel();
    this.update({ status: 'loading' });
    await this.find(page, undefined, index + 1);
  }
  private async find(initial: ScreenplayPage, cursor: string | undefined, index: number, fetchFirst = false) {
    const generation = this.generation;
    const controller = new AbortController();
    this.pending = controller;
    let page = initial;
    const seen = new Set<string>();
    const current = () => generation === this.generation && !controller.signal.aborted;
    try {
      while (current()) {
        this.valid(page);
        if (fetchFirst) {
          const next = await this.options.fetchPage(initial, cursor, controller.signal);
          if (!current()) return;
          // Token is the signed scope/snapshot/event/opt-out binding. Never rebind
          // a continuation by dropping it or silently refreshing expired URLs.
          if (next.token !== initial.token || next.snapshot !== initial.snapshot)
            throw new Error('The transcript changed. Reload it before continuing playback.');
          this.valid(next);
          page = next;
          this.options.showPage(page, cursor);
        }
        const voice = entriesFor(page).slice(index).find(entry => entry.type === 'voice');
        if (voice?.type === 'voice') { this.play(voice.line, page); return; }
        if (!page.next) { this.stop('End of this transcript.'); return; }
        if (seen.has(page.next)) throw new Error('Could not continue this transcript. Reload it to try again.');
        seen.add(page.next);
        cursor = page.next;
        index = 0;
        fetchFirst = true;
      }
    } catch (cause) { if (current()) this.fail((cause as Error).message); }
  }
  /** Visibility and navigation never resume audio without another user action. */
  hidden() { if (['playing', 'loading', 'waiting'].includes(this.state.status)) this.pause(); }
}

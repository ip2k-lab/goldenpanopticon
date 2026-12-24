import { HttpError } from './catalog.js';
import { MediaError, mediaRef, type Media, type PooledBuffer } from './media-store.js';
import type { RemixWord } from './remix-catalog.js';
import type { RemixSources } from './remix-media.js';

type Entry = {
  bytes: number;
  held?: PooledBuffer;
  pending?: Promise<PooledBuffer>;
  controller?: AbortController;
};
const idle = new AbortController().signal;

/**
 * One request's verified sources for remix, reroll and transcript rendering.
 * Each source is fetched at most once while it stays cached. Resident buffers
 * are bounded by `capBytes` (least recently used first out); every buffer
 * comes from the bulk pool and goes back to it on eviction or `close()`.
 *
 * Budget charging is not done here: `readSlices` charges each distinct source
 * once per call whether or not it hits this cache.
 */
export class RequestMediaCache implements RemixSources {
  private readonly entries = new Map<string, Entry>();
  private resident = 0;
  private inflight = 0;
  private closed = false;
  constructor(
    private readonly media: Media,
    private readonly capBytes = 16 * 1024 * 1024,
    readonly window = 8,
  ) {}

  /** Resident bytes, for tests and diagnostics. */
  get residentBytes() { return this.resident; }
  get prefetching() { return this.inflight; }

  private key(word: RemixWord) {
    const ref = mediaRef(word);
    return { ref, key: ref.audio_sha256 + '@' + ref.audio_bytes };
  }

  private keep(key: string, entry: Entry, held: PooledBuffer) {
    if (this.closed || this.entries.get(key) !== entry) {
      held.release();
      return;
    }
    entry.held = held;
    entry.pending = undefined;
    entry.controller = undefined;
    this.resident += held.buffer.length;
    // Most recently used last; keep at least the newest source.
    this.entries.delete(key);
    this.entries.set(key, entry);
    for (const [old, candidate] of this.entries) {
      if (this.resident <= this.capBytes || old === key) break;
      if (!candidate.held) continue;
      this.entries.delete(old);
      this.resident -= candidate.held.buffer.length;
      candidate.held.release();
    }
  }

  async read(word: RemixWord, signal: AbortSignal = idle): Promise<Buffer> {
    if (this.closed) throw new Error('Request media cache is closed');
    const { ref, key } = this.key(word);
    if (!this.media.allowlist.has(ref.audio_sha256)) throw new HttpError(409, 'Source audio changed');
    const entry = this.entries.get(key);
    if (entry?.held) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry.held.buffer;
    }
    if (entry?.pending) {
      // A speculative read already in flight: use it if it succeeds, otherwise read for real.
      const held = await entry.pending.catch(() => undefined);
      if (held) return held.buffer;
    }
    signal.throwIfAborted();
    const own: Entry = { bytes: ref.audio_bytes };
    this.entries.set(key, own);
    try {
      const held = await this.media.store.read(ref, undefined, this.media.bulk, signal);
      this.keep(key, own, held);
      return held.buffer;
    } catch (error) {
      if (this.entries.get(key) === own) this.entries.delete(key);
      if (error instanceof MediaError && error.code === 'media_object_missing')
        throw new HttpError(409, 'Source audio changed');
      throw error;
    }
  }

  /**
   * Start reading up to `window` upcoming sources, as far as the bulk pool
   * allows without waiting. Prefetches are never charged to a budget; a failed
   * one is dropped and the later real read reports its own error.
   */
  prefetch(words: readonly RemixWord[]) {
    if (this.closed) return;
    for (const word of words) {
      if (this.inflight >= this.window) return;
      let found;
      try { found = this.key(word); } catch { continue; }
      const { ref, key } = found;
      if (this.entries.has(key) || !this.media.allowlist.has(ref.audio_sha256)) continue;
      const entry: Entry = { bytes: ref.audio_bytes, controller: new AbortController() };
      this.entries.set(key, entry);
      this.inflight++;
      entry.pending = this.media.store.read(ref, undefined, this.media.bulk.immediate(), entry.controller!.signal);
      entry.pending.then(
        (held) => { this.inflight--; this.keep(key, entry, held); },
        () => { this.inflight--; if (this.entries.get(key) === entry) this.entries.delete(key); },
      );
    }
  }

  /** Abort every speculative read still in flight; their buffers are released when they settle. */
  cancelPrefetch() {
    for (const [key, entry] of this.entries) {
      if (!entry.controller) continue;
      this.entries.delete(key);
      entry.controller.abort();
    }
  }

  /** End of request: abort prefetches and release every buffer. */
  close() {
    this.cancelPrefetch();
    this.closed = true;
    for (const entry of this.entries.values()) entry.held?.release();
    this.entries.clear();
    this.resident = 0;
  }
}

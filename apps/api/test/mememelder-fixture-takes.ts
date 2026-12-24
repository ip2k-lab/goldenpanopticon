import type { RemixCatalog } from '../src/remix-catalog.js';
import { normalizeRemixWord } from '../src/remix-tokenize.js';
import type { TakeKey } from '../src/mememelder-occurrences.js';

// Small synthetic browser/test recordings are already in memory.
export const fixtureTakes = {
  async occurrences(this: RemixCatalog, snapshot: string, steamid: string, word: string, limit: number, after?: TakeKey) {
    const rows = (await this.words(snapshot, steamid, [word])).filter((row) => normalizeRemixWord(row.text) === word);
    const start = after ? rows.findIndex((row) => row.audio_sha256 === after.audio_sha256 &&
      row.start_sample === after.start_sample && row.end_sample === after.end_sample && row.sample_rate === after.sample_rate) + 1 : 0;
    return rows.slice(start, start + limit).map((row) => ({ ...row, transcript: row.text, map: null, recorded_at: null }));
  },
  async selectedWords(this: RemixCatalog, snapshot: string, steamid: string, refs: { clip_id: string; word_index: number; word: string }[]) {
    const rows = await this.words(snapshot, steamid, refs.map((ref) => ref.word));
    return rows.filter((row) => refs.some((ref) => row.clip_id === ref.clip_id && row.word_index === ref.word_index));
  },
};

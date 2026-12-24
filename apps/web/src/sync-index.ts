// Time -> line index for the synced screenplay (item-3 design 6.1). Built once
// on ENTER from the demo's full document (`/api/screenplay/document?token=`, the
// full projection; the compact one has no `duration_ms`), and refetched
// when the page's own screenplay data is refetched after a 409 or 410. The
// highlight is found by time, never by clip id; the clip id kept beside each
// entry is used only to navigate the paper reader and to time a clicked line
// whose own row carries no start (the table's compact projection omits the
// sample fields), and only while the index's token is the page's current token.
import { collectScreenplay } from './screenplay-export.ts';
import type { ScreenplayEntry } from './screenplay-state.ts';
import { exactSeconds, type TranscriptLine, type TranscriptWord } from './transcript-state.ts';
import { STEAM_ID64 } from './sync-controller.ts';

export type IndexEntry = { start: number; end: number; steam_id: string | null; clip_id: string; demo_id: string };
export type SyncIndex = {
  token: string;
  /** Timed voice lines sorted by start (then document order). */
  entries: IndexEntry[];
  /** `maxEnd[i]` = the largest `end` among `entries[0..i]`, for overlap lookups. */
  maxEnd: number[];
  /** Clip ids of voice lines with no demo time: clickable, never highlighted by time. */
  untimed: Set<string>;
  /** Every voice line in document order, as the screenplay player plays them; `entry` is null when it has no demo time. */
  spoken: { clip_id: string; entry: IndexEntry | null }[];
  /**
   * For every document entry, in order (a Contents stop's `entryIndex`): the demo time to seek to for it.
   * That is the entry's own time, else the start of the first timed line after it, else null.
   */
  moments: (number | null)[];
};

/** A line is sought this many seconds before it starts. */
export const LINE_LEAD = 1;

const rate = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 8000 && (value as number) <= 192000;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const millis = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  return typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : null;
};

/** The only arrival basis the demo viewer places; the page must seek to the same start. */
const ARRIVAL_BASIS = 'first_packet_arrival_tick';

/**
 * A line's start in demo seconds: `demo_start_sample / pcm_sample_rate`, else `demo_time_ms / 1000`. A line with
 * no exact start has its first voice packet's arrival instead: `arrival_start_sample / pcm_sample_rate`.
 */
export function lineStart(line: TranscriptLine): number | null {
  if (count(line.demo_start_sample) && rate(line.pcm_sample_rate)) return line.demo_start_sample / line.pcm_sample_rate;
  const ms = millis(line.demo_time_ms);
  if (ms !== null) return ms / 1000;
  return line.arrival_start_basis === ARRIVAL_BASIS && count(line.arrival_start_sample) && rate(line.pcm_sample_rate)
    ? line.arrival_start_sample / line.pcm_sample_rate : null;
}

/** A clicked line's start: its own, else the one the index has for it from the full document. */
const clickStart = (line: TranscriptLine, index?: SyncIndex): number | null => lineStart(line) ??
  index?.entries.find(entry => entry.clip_id === line.clip_id && entry.demo_id === line.demo_id)?.start ?? null;

/** A line's end: start + `duration_ms`, else its last timed word, else start + 1 s. */
export function lineEnd(line: TranscriptLine, start: number): number {
  const duration = millis(line.duration_ms);
  if (duration !== null && duration > 0) return start + duration / 1000;
  let last = 0;
  for (const word of line.words ?? [])
    if (count(word.end_sample) && rate(word.sample_rate)) last = Math.max(last, word.end_sample / word.sample_rate);
  return start + (last > 0 ? last : 1);
}

export const steamId64 = (value: unknown): string | null => typeof value === 'string' && STEAM_ID64.test(value) ? value : null;

/** Build the index from the document's entries. Only voice lines are highlighted; `moments` covers every entry. */
export function buildSyncIndex(token: string, documentEntries: readonly ScreenplayEntry[]): SyncIndex {
  const timed: { entry: IndexEntry; order: number }[] = [];
  const untimed = new Set<string>();
  const spoken: SyncIndex['spoken'] = [];
  documentEntries.forEach((item, order) => {
    if (item.type !== 'voice' || typeof item.line?.clip_id !== 'string') return;
    const line = item.line;
    const start = lineStart(line);
    if (start === null) { untimed.add(line.clip_id); spoken.push({ clip_id: line.clip_id, entry: null }); return; }
    const entry: IndexEntry = { start, end: lineEnd(line, start), steam_id: steamId64(line.steam_id), clip_id: line.clip_id, demo_id: line.demo_id };
    timed.push({ entry, order }); spoken.push({ clip_id: line.clip_id, entry });
  });
  timed.sort((a, b) => a.entry.start - b.entry.start || a.order - b.order);
  const entries = timed.map(item => item.entry);
  const maxEnd: number[] = [];
  for (const entry of entries) maxEnd.push(Math.max(maxEnd.at(-1) ?? -Infinity, entry.end));
  const moments: (number | null)[] = new Array(documentEntries.length).fill(null);
  let nextLine: number | null = null;
  for (let i = documentEntries.length - 1; i >= 0; i--) {
    const entry = documentEntries[i];
    const own = entry.type === 'voice' ? lineStart(entry.line) : millis((entry.type === 'event' ? entry.event : entry.chat)?.demo_time_ms);
    if (entry.type === 'voice') { nextLine = own ?? nextLine; moments[i] = nextLine; }
    else moments[i] = own === null ? nextLine : own / 1000;
  }
  return { token, entries, maxEnd, untimed, spoken, moments };
}

/**
 * The line being spoken at demo time `t`: among this demo's lines with
 * start <= t < end, the one that started last (ties: later in the document).
 */
export function lineAt(index: SyncIndex, demo: string, t: number): IndexEntry | undefined {
  const { entries, maxEnd } = index;
  let low = 0, high = entries.length;
  while (low < high) { const mid = (low + high) >> 1; if (entries[mid].start <= t) low = mid + 1; else high = mid; }
  for (let i = low - 1; i >= 0 && maxEnd[i] > t; i--) {
    const entry = entries[i];
    if (entry.demo_id === demo && entry.end > t) return entry;
  }
  return undefined;
}

/** Where a line click seeks: 1 s before the line, playing, following its speaker. Null when untimed. */
export function lineSeekTarget(line: TranscriptLine, index?: SyncIndex): { t: number; follow: string | null } | null {
  const start = clickStart(line, index);
  return start === null ? null : { t: Math.max(0, start - LINE_LEAD), follow: steamId64(line.steam_id) };
}

/** Where a word click seeks: the line's start plus the word's offset (the line's start when the word has none). */
export function wordSeekTarget(line: TranscriptLine, word: TranscriptWord, index?: SyncIndex): number | null {
  const start = clickStart(line, index);
  if (start === null) return null;
  return start + (exactSeconds(word) ?? 0);
}

/**
 * Fetch the demo's full document and index it. The signed token binds its event
 * filter (the API answers 400 on a mismatch), so `showEvents` is the page's own;
 * events only give Contents stops their time. 403/409/410 reject with ScreenplayAuthorityError.
 */
export async function fetchSyncIndex(source: { token: string; snapshot: string; showEvents: boolean }, apiBase: string,
  signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<SyncIndex> {
  const entries = await collectScreenplay(source, apiBase, signal, () => {}, fetcher);
  return buildSyncIndex(source.token, entries);
}

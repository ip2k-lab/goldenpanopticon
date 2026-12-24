export type TranscriptFilters = {
  clipId?: string;
  highlightSteamId?: string;
  view?: "screenplay" | "table";
  demoId?: string;
  day?: string;
  steamId?: string;
  token?: string;
  cursor?: string;
};
export type TranscriptWord = {
  word_index: number;
  text: string;
  start_sample: number | null;
  end_sample: number | null;
  sample_rate: number;
  playable: boolean;
  boundary_status: string;
  alignment_status?: string;
  start_seconds: number | null;
};
export type TranscriptLine = {
  clip_id: string;
  speaker_name: string;
  steam_id: string | null;
  transcript: string;
  demo_id: string;
  recorded_at: string | null;
  demo_time_ms?: number | null;
  /** Full projections only (the paper reader and `/api/screenplay/document`); the compact one omits them. */
  duration_ms?: number | null;
  demo_start_sample?: number | null;
  pcm_sample_rate?: number | null;
  /** Only on a line with no exact start: where its first voice packet arrived, on the same axis (db/030). */
  arrival_start_sample?: number | null;
  arrival_start_basis?: string | null;
  round_time_ms: number | null;
  round_number?: number | null;
  round_time_basis?: string | null;
  source_ordinal: number | null;
  audio_url: string;
  words: TranscriptWord[];
  map?: string | null;
  context?: null;
  recorded_at_basis?: string;
  context_role?: "cue" | "featured";
};
export type TranscriptPage = {
  located_clip_id?: string;
  page_index?: number;
  entry_offset?: number;
  token: string;
  snapshot: string;
  expires: string;
  scope: unknown;
  next: string | null;
  previous: string | null;
  lines: TranscriptLine[];
};
export type SelectedWord = {
  clip_id: string;
  word_index: number;
  text: string;
};
export function wordKey(clipId: string, index: number): string {
  return `${clipId}:${index}`;
}
export function transcriptHref(filters: TranscriptFilters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters))
    if (value) params.set(key, value);
  return "#transcript?" + params;
}
/** View belongs to the browser; clip seek belongs only to the initial API request. */
export function transcriptQuery(filters: TranscriptFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value && key !== 'view' && key !== 'highlightSteamId') params.set(key, value);
  return params;
}
export function transcriptPageFilters(filters: TranscriptFilters, token: string, cursor: string, view: 'screenplay' | 'table'): TranscriptFilters {
  const {clipId: _clipId, ...scope} = filters;
  return {...scope, token, cursor, view};
}
export function exactSeconds(word: TranscriptWord): number | null {
  return word.playable &&
    word.boundary_status === "exact" &&
    Number.isSafeInteger(word.start_sample) &&
    word.start_sample! >= 0 &&
    Number.isSafeInteger(word.end_sample) &&
    word.end_sample! > word.start_sample! &&
    Number.isSafeInteger(word.sample_rate) &&
    word.sample_rate >= 8000 &&
    word.sample_rate <= 192000
    ? word.start_sample! / word.sample_rate
    : null;
}
/** The replay listing approximates recording start. Demo offsets follow its post-sync clock. */
export function estimatedSpeechUtc(listed: string | null, basis: string | undefined, offset: number | string | null | undefined): string | null {
  if ((basis !== 'source.session_at_listing' && basis !== 'demo_listing') || !listed || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(listed)) return null;
  const ms = typeof offset === 'string' && /^\d+$/.test(offset) ? Number(offset) : offset;
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0) return null;
  const instant = new Date(Date.parse(listed) + ms);
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : null;
}
export function timeLabel(value: number | string | null | undefined): string {
  const milliseconds = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds))
    return "Time unknown";
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
/** Only token spans participate, so dragging over headers omits metadata. */
export function selectedFromRange(root: HTMLElement, range: Range): string[] {
  if (range.collapsed) return [];
  return Array.from(root.querySelectorAll<HTMLElement>("[data-word-key]"))
    .filter((node) => {
      const contents = node.ownerDocument.createRange();
      contents.selectNodeContents(node);
      return (
        range.compareBoundaryPoints(Range.END_TO_START, contents) < 0 &&
        range.compareBoundaryPoints(Range.START_TO_END, contents) > 0
      );
    })
    .map((node) => node.dataset.wordKey!);
}
export function inclusiveRange(
  words: SelectedWord[],
  start: string,
  end: string,
): SelectedWord[] {
  const a = words.findIndex(
    (word) => wordKey(word.clip_id, word.word_index) === start,
  );
  const b = words.findIndex(
    (word) => wordKey(word.clip_id, word.word_index) === end,
  );
  return a < 0 || b < 0 ? [] : words.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** A plain table-row click starts audio. Controls and text selections keep their own actions. */
export function playsRecordingRow(event: MouseEvent): boolean {
  return !event.defaultPrevented && event.button === 0 &&
    !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey &&
    event.target instanceof Element &&
    !event.target.closest('a,button,input,select,textarea,summary,audio,[role="button"],[contenteditable="true"]') &&
    window.getSelection()?.isCollapsed !== false;
}

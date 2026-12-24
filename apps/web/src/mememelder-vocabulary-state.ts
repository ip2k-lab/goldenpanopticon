import { responseError } from './remix-state.ts';
export type WordChoice = { token: string; count: number };
export type Completion = {
  snapshot: string;
  steamid: string;
  text: string;
  replace: { start: number; end: number };
  prefix: string;
  context: string[];
  suggestions: WordChoice[];
};
const words = (text: string) =>
  text.match(/[\p{L}\p{M}\p{N}]+(?:['’‘ʼ＇][\p{L}\p{M}\p{N}]+)*/gu)?.length ?? 0;
/** Cloud clicks always append, regardless of the textarea's caret/selection. */
export function appendRecordedWord(text: string, token: string): string | undefined {
  const next = text + (text && !/\s$/u.test(text) ? ' ' : '') + token + ' ';
  return next.length <= 1000 && words(next) <= 100 ? next : undefined;
}
export function applyCompletion(
  text: string,
  completion: Completion,
  token: string,
): string | undefined {
  const { start, end } = completion.replace;
  if (
    completion.text !== text ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > end ||
    end !== text.length ||
    !completion.suggestions.some((word) => word.token === token)
  )
    return;
  if (!completion.prefix) return appendRecordedWord(text, token);
  // A prefix completion replaces the final whole token, using API UTF-16 offsets.
  const last = phraseTokenSpans(text).at(-1);
  if (last?.start !== start || last.end !== end) return;
  const next = text.slice(0, start) + token + ' ';
  return next.length <= 1000 && words(next) <= 100 ? next : undefined;
}

export type ExactPick = { position: number; occurrence_id: string };
export type Occurrence = {
  occurrence_id: string;
  clip_id: string;
  word_index: number;
  text: string;
  transcript: string | null;
  map: string | null;
  recorded_at: string | null;
  start_sample: number;
  end_sample: number;
  sample_rate: number;
};
export type OccurrencePage = {
  snapshot: string;
  word: string;
  occurrences: Occurrence[];
  next: string | null;
};
function phraseTokenSpans(text: string) {
  return Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’‘ʼ＇][\p{L}\p{M}\p{N}]+)*/gu), match => ({
    text: match[0], start: match.index!, end: match.index! + match[0].length,
  }));
}
export function phraseTokens(text: string): string[] {
  return phraseTokenSpans(text).map(token => token.text);
}
/** Known UI edits have an exact boundary; repeated tokens do not make them ambiguous. */
export function recordedWordEdit(
  text: string,
  picks: ExactPick[],
  token: string,
  completion?: Completion,
  occurrenceId?: string,
): { text: string; picks: ExactPick[] } | undefined {
  const next = completion ? applyCompletion(text, completion, token) : appendRecordedWord(text, token);
  if (next === undefined) return;
  const tokens = phraseTokenSpans(text);
  const retained = completion?.prefix
    ? picks.filter(pick => tokens[pick.position]?.end <= completion.replace.start)
    : picks;
  return {
    text: next,
    picks: occurrenceId
      ? [...retained, { position: phraseTokens(next).length - 1, occurrence_id: occurrenceId }]
      : [...retained],
  };
}
/** Keep only mandatory, unambiguous matches across every longest token edit mapping.
 * Repeated-word insertions/deletions cannot transfer a take to an arbitrary twin.
 * Exact original spelling is intentional: changing a token drops its pin.
 */
export function reconcilePicks(before: string, after: string, picks: ExactPick[]): ExactPick[] {
  if (!picks.length) return [];
  const a = phraseTokens(before), b = phraseTokens(after);
  if (a.length > 100 || b.length > 100) return [];
  const prefix = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  const suffix = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++)
    prefix[i + 1][j + 1] = a[i] === b[j] ? prefix[i][j] + 1 : Math.max(prefix[i][j + 1], prefix[i + 1][j]);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    suffix[i][j] = a[i] === b[j] ? suffix[i + 1][j + 1] + 1 : Math.max(suffix[i + 1][j], suffix[i][j + 1]);
  const best = suffix[0][0];
  return picks.flatMap(pick => {
    const i = pick.position;
    if (!Number.isInteger(i) || i < 0 || i >= a.length) return [];
    // An optimal path can skip this token: its identity is ambiguous.
    if (b.some((_, j) => prefix[i][j] + suffix[i + 1][j] === best) || prefix[i][b.length] === best) return [];
    const matches = b.flatMap((token, j) => a[i] === token && prefix[i][j] + 1 + suffix[i + 1][j + 1] === best ? [j] : []);
    return matches.length === 1 ? [{ ...pick, position: matches[0] }] : [];
  });
}
/** Validate the request identity before accepting even an otherwise well-formed page. */
export function occurrencePage(data: OccurrencePage, snapshot: string, word: string): OccurrencePage {
  if (data.snapshot !== snapshot || data.word !== word || !Array.isArray(data.occurrences) ||
      !(data.next === null || typeof data.next === 'string') ||
      data.occurrences.some(row => typeof row.occurrence_id !== 'string' || !row.occurrence_id || typeof row.text !== 'string'))
    throw new Error('Recordings changed. Reload the word.');
  return data;
}
export class ExactSelectionError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(status === 410
      ? 'This snapshot expired. Reload the archive before choosing recordings.'
      : 'A selected recording is invalid or no longer available. Choose it again or clear selected takes.');
    this.status = status;
  }
}
export async function exactResponse(response: Response): Promise<Response> {
  if ([400, 409, 410].includes(response.status))
    throw new ExactSelectionError(response.status);
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try { message = (await response.json()).error || message; } catch { /* Proxy response. */ }
    throw responseError(response, message);
  }
  return response;
}

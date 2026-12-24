/** Keep each occurrence and original UTF-16 offsets so UI marks the exact input. */
export type RemixToken = { text: string; normalized: string; start: number; end: number };
const apostrophes = /[’‘ʼ＇]/gu;
export function tokenizeRemix(text: string): RemixToken[] {
  const words = /[\p{L}\p{M}\p{N}]+(?:['’‘ʼ＇][\p{L}\p{M}\p{N}]+)*/gu;
  return Array.from(text.matchAll(words), (match) => ({
    text: match[0],
    normalized: match[0]
      .normalize('NFKC')
      .replace(apostrophes, "'")
      .toLowerCase()
      .replace(/ς/g, 'σ'),
    start: match.index!,
    end: match.index! + match[0].length,
  }));
}
export function normalizeRemixWord(text: string): string | undefined {
  const tokens = tokenizeRemix(text);
  return tokens.length === 1 ? tokens[0].normalized : undefined;
}
/** PostgreSQL UTF-8; JS validates the normalized result too before selecting audio. */
export const REMIX_NORMALIZED_SQL = `replace(lower(regexp_replace(translate(normalize(w.text,NFKC),'’‘ʼ＇',repeat(chr(39),4)),'^[^[:alnum:]]+|[^[:alnum:]]+$','','g')),'ς','σ')`;
/** Native PCM offsets are required: ASR millisecond estimates are never crop boundaries. */
export const REMIX_ELIGIBLE_SQL = `w.alignment_status = 'aligned' AND w.sample_rate > 0 AND w.start_sample >= 0 AND w.end_sample > w.start_sample AND w.end_sample <= w.frame_count`;

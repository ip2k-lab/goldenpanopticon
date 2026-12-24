import { HttpError } from './catalog.js';
import { renderNativeSlices, encodeRemixWav, type RemixSources } from './remix-media.js';
import type { RemixWord } from './remix-catalog.js';
import type { TranscriptLine, TranscriptWord } from './transcript-catalog.js';
export function boundaryStatus(word: TranscriptWord): 'exact' | 'unaligned' | 'invalid' {
  if (word.alignment_status !== 'aligned') return 'unaligned';
  const { start_sample: s, end_sample: e, sample_rate: r, frame_count: f } = word;
  return [s, e, r, f].every(Number.isSafeInteger) &&
    s! >= 0 &&
    e! > s! &&
    r! >= 8000 &&
    r! <= 192000 &&
    e! <= f!
    ? 'exact'
    : 'invalid';
}
export type WordReference = { clip_id: string; word_index: number };
/** Exact native crops first; only selected PCM is mixed. Sessions concatenate without invented silence. */
export async function renderTranscriptSelection(
  sources: RemixSources,
  lines: TranscriptLine[],
  refs: WordReference[],
  signal?: AbortSignal,
) {
  const selected = new Set(refs.map((r) => r.clip_id + ':' + r.word_index));
  const spans: {
    line: TranscriptLine;
    word: TranscriptWord;
    last: number;
    start: number;
    end: number;
  }[] = [];
  for (const line of lines)
    for (const word of line.words) {
      if (!selected.has(line.clip_id + ':' + word.word_index)) continue;
      if (boundaryStatus(word) !== 'exact')
        throw new HttpError(422, 'Selected word has no exact audio boundary');
      selected.delete(line.clip_id + ':' + word.word_index);
      const last = spans.at(-1);
      if (
        last &&
        last.line.clip_id === line.clip_id &&
        last.last + 1 === word.word_index &&
        word.start_sample! >= last.start &&
        word.end_sample! >= last.end
      ) {
        last.end = word.end_sample!;
        last.last = word.word_index;
      } else
        spans.push({
          line,
          word,
          last: word.word_index,
          start: word.start_sample!,
          end: word.end_sample!,
        });
    }
  if (selected.size) throw new HttpError(409, 'Selection contains unavailable words');
  const rate = 24000,
    segments = spans.map((s, index) => {
      const { demo_start_sample: origin, pcm_sample_rate: originRate } = s.line;
      // Millisecond clocks can collapse distinct clip origins onto the same instant.
      // Preserve the native origin, then add the selected word's clip-relative offset.
      const originSeconds =
        Number.isSafeInteger(origin) &&
        origin! >= 0 &&
        Number.isSafeInteger(originRate) &&
        originRate! > 0
          ? origin! / originRate!
          : s.line.demo_time_ms === null
            ? null
            : s.line.demo_time_ms / 1000;
      return {
        ...s,
        index,
        frames: Math.round(((s.end - s.start) * rate) / s.word.sample_rate!),
        at:
          originSeconds === null
            ? null
            : Math.round(originSeconds * rate + (s.start * rate) / s.word.sample_rate!),
      };
    });
  if (segments.some((s) => s.frames < 1))
    throw new HttpError(422, 'Selected boundary is shorter than one output sample');
  const sessions: { id: string; start: number; end: number; segments: typeof segments }[] = [];
  for (const segment of segments) {
    let session = sessions.at(-1);
    if (!session || session.id !== segment.line.demo_id || segment.at === null) {
      session = {
        id: segment.line.demo_id,
        start: segment.at ?? 0,
        end: segment.at ?? 0,
        segments: [],
      };
      sessions.push(session);
    }
    const at = segment.at ?? session.end;
    session.start = Math.min(session.start, at);
    session.end = Math.max(session.end, at + segment.frames);
    session.segments.push({ ...segment, at });
  }
  const frames = sessions.reduce((n, s) => n + s.end - s.start, 0);
  if (!Number.isSafeInteger(frames) || frames > rate * 120)
    throw new HttpError(413, 'Selection timeline exceeds 120 seconds');
  const words: RemixWord[] = segments.map((s) => ({
    ...s.line,
    ...s.word,
    clip_id: `span_${s.index}`,
    word_index: 0,
    start_sample: s.start,
    end_sample: s.end,
    sample_rate: s.word.sample_rate!,
    frame_count: s.word.frame_count!,
    alignment_status: 'aligned',
    alignment_confidence: null,
  }));
  const pieces = await renderNativeSlices(sources, words, signal);
  const pcm = Buffer.alloc(frames * 2);
  let offset = 0;
  for (const session of sessions) {
    const mix = new Int32Array(session.end - session.start);
    for (const s of session.segments) {
      const part = pieces[s.index];
      for (let i = 0; i < s.frames; i++) mix[s.at! - session.start + i] += part.readInt16LE(i * 2);
    }
    for (let i = 0; i < mix.length; i++)
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, mix[i])), (offset + i) * 2);
    offset += mix.length;
  }
  return encodeRemixWav(pcm);
}

import { createHash } from 'node:crypto';
import { HttpError } from './catalog.js';
import { mediaRef } from './media-store.js';
import type { RemixWord } from './remix-catalog.js';
const RATE = 24000,
  MAX_SOURCE_BYTES = 32 * 1024 * 1024,
  MAX_SOURCE_BUDGET = 128 * 1024 * 1024,
  MAX_SAMPLES = RATE * 120;
/** A copy of `length` bytes at `position`, so callers may change it freely. */
function readExact(source: Buffer, length: number, position: number) {
  if (position < 0 || length < 0 || position + length > source.length)
    throw new HttpError(409, 'Source audio changed or is truncated');
  return Buffer.from(source.subarray(position, position + length));
}
/** Parse bounded RIFF chunks rather than assuming a 44-byte WAV header. */
export function pcmLayout(file: Buffer) {
  const size = file.length;
  if (size < 44 || size > MAX_SOURCE_BYTES)
    throw new HttpError(422, 'Unsupported source WAV');
  const riff = readExact(file, 12, 0);
  if (
    riff.toString('ascii', 0, 4) !== 'RIFF' ||
    riff.toString('ascii', 8, 12) !== 'WAVE' ||
    riff.readUInt32LE(4) + 8 !== size
  )
    throw new HttpError(422, 'Unsupported source WAV');
  let format = false,
    rate = 0,
    data: { offset: number; length: number } | undefined,
    offset = 12;
  for (let chunks = 0; offset < size && chunks < 128; chunks++) {
    if (offset + 8 > size) throw new HttpError(422, 'Invalid WAV chunk');
    const header = readExact(file, 8, offset),
      length = header.readUInt32LE(4),
      id = header.toString('ascii', 0, 4);
    offset += 8;
    if (offset + length > size) throw new HttpError(422, 'Invalid WAV chunk');
    if (id === 'fmt ') {
      if (format || length < 16) throw new HttpError(422, 'Invalid WAV format');
      const fmt = readExact(file, 16, offset);
      if (
        fmt.readUInt16LE(0) !== 1 ||
        fmt.readUInt16LE(2) !== 1 ||
        fmt.readUInt32LE(4) < 8000 ||
        fmt.readUInt32LE(4) > 192000 ||
        fmt.readUInt32LE(8) !== fmt.readUInt32LE(4) * 2 ||
        fmt.readUInt16LE(12) !== 2 ||
        fmt.readUInt16LE(14) !== 16
      )
        throw new HttpError(422, 'Remix requires mono PCM16 audio');
      format = true;
      rate = fmt.readUInt32LE(4);
    }
    if (id === 'data') {
      if (data || length % 2) throw new HttpError(422, 'Invalid WAV PCM');
      data = { offset, length };
    }
    offset += length + (length % 2);
  }
  if (offset !== size || !format || !data) throw new HttpError(422, 'Invalid WAV layout');
  return { ...data, rate };
}
export function encodeRemixWav(pcm: Buffer) {
  if (pcm.length % 2 || pcm.length > MAX_SAMPLES * 2)
    throw new HttpError(413, 'Remix exceeds 120 seconds');
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
function fade(pcm: Buffer) {
  const count = pcm.length / 2,
    edge = Math.min(120, Math.floor(count / 2));
  for (let i = 0; i < edge; i++) {
    const gain = edge <= 1 ? 0 : i / (edge - 1);
    pcm.writeInt16LE(Math.round(pcm.readInt16LE(i * 2) * gain), i * 2);
    const end = (count - i - 1) * 2;
    pcm.writeInt16LE(Math.round(pcm.readInt16LE(end) * gain), end);
  }
}
function resample(native: Buffer, rate: number) {
  if (rate === RATE) return native;
  const frames = native.length / 2,
    out = Buffer.alloc(Math.round((frames * RATE) / rate) * 2);
  for (let i = 0; i < out.length / 2; i++) {
    const at = (i * rate) / RATE,
      left = Math.min(Math.floor(at), frames - 1),
      right = Math.min(left + 1, frames - 1),
      mix = at - left;
    out.writeInt16LE(
      Math.round(
        native.readInt16LE(left * 2) * (1 - mix) + native.readInt16LE(right * 2) * mix,
      ),
      i * 2,
    );
  }
  return out;
}
export type RemixReadBudget = { sourceBytes: number; pcmBytes: number };
/**
 * Verified, complete source WAVs. The API's implementation reads through the
 * media broker with a per-request cache (`RequestMediaCache`); the bytes it
 * returns have already matched the word's `audio_sha256` and `audio_bytes`.
 */
export interface RemixSources {
  read(word: RemixWord, signal?: AbortSignal): Promise<Buffer>;
}
async function readSlices(
  sources: RemixSources,
  words: RemixWord[],
  signal?: AbortSignal,
  fadeEdges = false,
  fingerprints = false,
  budget: RemixReadBudget = { sourceBytes: 0, pcmBytes: 0 },
) {
  const groups = words.map((word) => ({
    word,
    start: word.start_sample,
    end: word.end_sample,
  }));
  const total = groups.reduce(
    (n, g) => n + Math.round(((g.end - g.start) * RATE) / g.word.sample_rate),
    0,
  );
  if (!Number.isSafeInteger(total) || (!fingerprints && total > MAX_SAMPLES))
    throw new HttpError(413, 'Remix exceeds 120 seconds');
  // Pre-pass: the source count, per-source size and read budget are checked and
  // charged once per distinct source per call, before any fetch. A cache hit
  // is charged too, so the budget boundary does not depend on the cache.
  const distinct = new Set<string>();
  for (const { word } of groups) {
    const key = word.audio_sha256 + '@' + word.audio_bytes;
    if (distinct.has(key)) continue;
    if (distinct.size >= 128) throw new HttpError(413, 'Too many reroll source files');
    if (Number(word.audio_bytes) > MAX_SOURCE_BYTES)
      throw new HttpError(413, 'Source audio read budget exceeded');
    const ref = mediaRef(word);
    if ((budget.sourceBytes += ref.audio_bytes) > MAX_SOURCE_BUDGET)
      throw new HttpError(413, 'Source audio read budget exceeded');
    distinct.add(key);
  }
  const pieces: Buffer[] = [],
    layouts = new Map<string, ReturnType<typeof pcmLayout>>();
  for (const group of groups) {
    signal?.throwIfAborted();
    const key = group.word.audio_sha256 + '@' + group.word.audio_bytes;
    // The source is not held between words: the cache owns it, and every byte
    // used below is copied out before the next await.
    const file = await sources.read(group.word, signal);
    let data = layouts.get(key);
    if (!data) {
      data = pcmLayout(file);
      layouts.set(key, data);
    }
    if (
      data.rate !== group.word.sample_rate ||
      data.length / 2 !== group.word.frame_count
    )
      throw new HttpError(409, 'Alignment does not match source WAV');
    if (
      !Number.isSafeInteger(group.start) ||
      !Number.isSafeInteger(group.end) ||
      group.start < 0 ||
      group.end <= group.start ||
      group.end * 2 > data.length
    )
      throw new HttpError(422, 'Aligned word is outside source audio');
    budget.pcmBytes += Math.round(((group.end - group.start) * RATE) / data.rate) * 2;
    if (budget.pcmBytes > 64 * 1024 * 1024)
      throw new HttpError(413, 'Reroll candidate audio budget exceeded');
    const native = readExact(
      file,
      (group.end - group.start) * 2,
      data.offset + group.start * 2,
    );
    const pcm = resample(native, data.rate);
    if (fadeEdges) fade(pcm);
    pieces.push(fingerprints ? createHash('sha256').update(pcm).digest() : pcm);
  }
  signal?.throwIfAborted();
  return pieces;
}

/** Exact PCM equivalence, including WAVs with different headers/catalog IDs. */
export async function fingerprintNativeSlices(
  sources: RemixSources,
  words: RemixWord[],
  signal: AbortSignal,
  budget: RemixReadBudget,
) {
  if (words.length > 6400) throw new HttpError(413, 'Too many reroll candidates');
  return (await readSlices(sources, words, signal, true, true, budget)).map((hash) =>
    hash.toString('base64url'),
  );
}
export async function renderNativeSlices(
  sources: RemixSources,
  words: RemixWord[],
  signal?: AbortSignal,
  fadeEdges = false,
) {
  return readSlices(sources, words, signal, fadeEdges);
}

export async function renderRemix(
  sources: RemixSources,
  words: RemixWord[],
  signal?: AbortSignal,
  budget?: RemixReadBudget,
  isolated = new Set<number>(),
) {
  const groups: {
    word: RemixWord;
    start: number;
    end: number;
    lastIndex: number;
  }[] = [];
  for (const [position, word] of words.entries()) {
    const last = groups.at(-1);
    if (
      last && !isolated.has(position) && !isolated.has(position - 1) &&
      last.word.clip_id === word.clip_id &&
      word.word_index === last.lastIndex + 1 &&
      word.start_sample >= last.start &&
      word.sample_rate === last.word.sample_rate &&
      word.start_sample <= last.end + word.sample_rate / 4 &&
      word.end_sample >= last.end
    ) {
      last.end = word.end_sample;
      last.lastIndex = word.word_index;
    } else
      groups.push({
        word,
        start: word.start_sample,
        end: word.end_sample,
        lastIndex: word.word_index,
      });
  }
  return encodeRemixWav(
    Buffer.concat(
      await readSlices(
        sources,
        groups.map((group) => ({
          ...group.word,
          start_sample: group.start,
          end_sample: group.end,
        })),
        signal,
        true,
        false,
        budget,
      ),
    ),
  );
}

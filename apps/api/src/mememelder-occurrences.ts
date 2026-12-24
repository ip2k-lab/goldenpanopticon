import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { HttpError, NoCatalogError, tokens } from './catalog.js';
import type { RemixCatalog, RemixWord } from './remix-catalog.js';
import { normalizeRemixWord, type RemixToken } from './remix-tokenize.js';

export type TakeKey = Pick<RemixWord, 'audio_sha256' | 'start_sample' | 'end_sample' | 'sample_rate'>;
export type RecordedTake = RemixWord & { transcript: string | null; map: string | null; recorded_at: string | null };
export type WordPick = { position: number; occurrence_id: string };
type Bound = { snapshot: string; steamid: string; word: string; epoch: string };
type Cursor = Bound & TakeKey & { kind: 'more' };
type Reference = Bound & TakeKey & { kind: 'take'; clip_id: string; word_index: number };
const stale = () => new HttpError(409, 'The recorded occurrence changed. Choose it again.');

function takeKey(row: TakeKey): TakeKey {
  return { audio_sha256: row.audio_sha256, start_sample: row.start_sample,
    end_sample: row.end_sample, sample_rate: row.sample_rate };
}
function matches(ref: Reference, row: RemixWord) {
  return ref.clip_id === row.clip_id && ref.word_index === row.word_index &&
    ref.audio_sha256 === row.audio_sha256 && ref.start_sample === row.start_sample &&
    ref.end_sample === row.end_sample && ref.sample_rate === row.sample_rate &&
    ref.word === normalizeRemixWord(row.text);
}
export function registerRecordedTakes(
  app: FastifyInstance, catalog: RemixCatalog, secret = randomBytes(32).toString('hex'),
) {
  // Separate signing domain from clip downloads, cursors and other archive routes.
  const signed = tokens('mememelder-occurrences-v1:' + secret);
  app.get('/api/mememelder/occurrences', { schema: { querystring: {
    type: 'object', additionalProperties: false, required: ['steamid', 'word'],
    properties: {
      snapshot: { type: 'string', pattern: '^[1-9][0-9]{0,17}$' },
      steamid: { type: 'string', pattern: '^[0-9]{17}$' },
      word: { type: 'string', minLength: 1, maxLength: 256 },
      cursor: { type: 'string', maxLength: 4096 },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    },
  } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const q = req.query as { steamid: string; snapshot?: string; word: string; cursor?: string; limit: number };
    const word = normalizeRemixWord(q.word);
    if (!word) throw new HttpError(400, 'Choose a single word');
    const cursor = q.cursor ? signed.read<Cursor>(q.cursor) : undefined;
    const epoch = await catalog.policyEpoch();
    if (cursor && (cursor.kind !== 'more' || cursor.word !== word || cursor.steamid !== q.steamid ||
        cursor.epoch !== epoch || (q.snapshot && cursor.snapshot !== q.snapshot))) throw stale();
    const id = q.snapshot ?? cursor?.snapshot;
    const snapshot = (await catalog.snapshot(id))?.snapshot_id;
    if (!snapshot) throw id ? new HttpError(410, 'Snapshot expired') : new NoCatalogError();
    const bound: Bound = { snapshot, steamid: q.steamid, word, epoch };
    const rows = await catalog.occurrences(snapshot, q.steamid, word, q.limit + 1, cursor);
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    if (!(await catalog.snapshot(snapshot))) throw new HttpError(410, 'Snapshot expired');
    if (epoch !== await catalog.policyEpoch()) throw stale();
    return {
      snapshot, word,
      occurrences: page.map((row) => {
        const { clip_id, word_index, text, map, transcript, recorded_at, start_sample, end_sample, sample_rate } = row;
        return { occurrence_id: signed.sign({ kind: 'take', ...bound, clip_id, word_index, ...takeKey(row) }),
          clip_id, word_index, text, transcript, map, recorded_at, start_sample, end_sample, sample_rate };
      }),
      next: rows.length > q.limit && last ? signed.sign({ kind: 'more', ...bound, ...takeKey(last) }) : null,
    };
  });

  return async function resolve(picks: WordPick[], snapshot: string, steamid: string, epoch: string, words: RemixToken[]) {
    const positions = new Map<number, RemixWord>();
    if (!picks.length) return positions;
    const refs = picks.map((pick) => {
      const ref = signed.read<Reference>(pick.occurrence_id);
      if (ref.kind !== 'take' || ref.epoch !== epoch || ref.snapshot !== snapshot || ref.steamid !== steamid ||
          ref.word !== words[pick.position]?.normalized) throw stale();
      return ref;
    });
    const rows = await catalog.selectedWords(snapshot, steamid, refs);
    for (const [i, ref] of refs.entries()) {
      const row = rows.find((r) => matches(ref, r));
      if (!row || positions.has(picks[i].position)) throw stale();
      positions.set(picks[i].position, row);
    }
    return positions;
  };
}

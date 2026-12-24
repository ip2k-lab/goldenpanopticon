import { benchmarkLimitersDisabled } from './benchmark-limiters.js';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { ServingAuthority } from './serving-authority.js';
import { HttpError, NoCatalogError, type Snapshot } from './catalog.js';
import { PgRemixCatalog } from './remix-catalog.js';
import {
  REMIX_ELIGIBLE_SQL,
  REMIX_NORMALIZED_SQL,
  normalizeRemixWord,
  tokenizeRemix,
} from './remix-tokenize.js';

export type VocabularyWord = { token: string; count: number };
export interface MememelderVocabularyCatalog {
  policyEpoch(): Promise<string>;
  snapshot(id?: string): Promise<Snapshot | undefined>;
  vocabulary(
    snapshot: string,
    steamid: string,
    prefix: string,
    limit: number,
  ): Promise<VocabularyWord[]>;
  continuations(
    snapshot: string,
    steamid: string,
    context: string[],
    prefix: string,
    limit: number,
  ): Promise<VocabularyWord[]>;
}
// Match the renderer's usable native sample bounds, including its 15-second word cap.
const usable = (alias: string) => `${REMIX_ELIGIBLE_SQL.replaceAll('w.', alias + '.')}
 AND ${alias}.start_sample<=9007199254740991 AND ${alias}.end_sample<=9007199254740991 AND ${alias}.frame_count<=9007199254740991
 AND ${alias}.sample_rate BETWEEN 8000 AND 192000
 AND ${alias}.end_sample-${alias}.start_sample<=${alias}.sample_rate::bigint*15`;
export class PgMememelderVocabularyCatalog implements MememelderVocabularyCatalog {
  private base: PgRemixCatalog;
  constructor(private pool: Pool, authority?: ServingAuthority) {
    this.base = new PgRemixCatalog(pool, authority);
  }
  policyEpoch() {
    return this.base.policyEpoch();
  }
  snapshot(id?: string) {
    return this.base.snapshot(id);
  }
  private async query(
    snapshot: string,
    steamid: string,
    context: string[],
    prefix: string,
    limit: number,
  ) {
    // Keep the permitted, sample-bounded source rows identical for every mode.
    // OFFSET 0 preserves the per-clip serving-view correlation.
    const preceding = context.map((_word, index) => {
      const distance = context.length - index;
      return {
        lag: `lag(word_index,${distance}) OVER position_order AS i${index},lag(tokens,${distance}) OVER position_order AS t${index}`,
        matches: `p.i${index}=p.word_index-${distance} AND $${index + 6}=ANY(p.t${index})`,
        copies: `cardinality(array_positions(p.t${index},$${index + 6}))::numeric`,
      };
    });
    // A token multiset preserves legacy duplicate rows. Each current copy is
    // emitted by unnest; multiplying preceding-copy counts equals the original
    // self-join multiplicity. Exact index deltas prevent bridging unusable gaps.
    const counts = context.length
      ? `positions AS (
SELECT snapshot_id,clip_id,word_index,array_agg(token) AS tokens
FROM usable_words GROUP BY snapshot_id,clip_id,word_index
), edges AS (
SELECT *,${preceding.map((part) => part.lag).join(',')}
FROM positions WINDOW position_order AS (PARTITION BY snapshot_id,clip_id ORDER BY word_index)
), counts AS (
SELECT item.token,sum(${preceding.map((part) => part.copies).join('*')})::integer AS count
FROM edges p CROSS JOIN LATERAL unnest(p.tokens) AS item(token)
WHERE ${preceding.map((part) => part.matches).join(' AND ')}
AND left(item.token,char_length($3))=$3 GROUP BY item.token)`
      : `counts AS (
SELECT w.token,count(*)::integer AS count FROM usable_words w
WHERE left(w.token,char_length($3))=$3 GROUP BY w.token)`;
    const result = await this.pool.query(
      `WITH speaker_clips AS MATERIALIZED (
SELECT snapshot_id,clip_id FROM serve.clips
WHERE snapshot_id=$1 AND steam_id=$2 AND audio_bytes BETWEEN 44 AND 33554432
), speaker_words AS MATERIALIZED (
SELECT scoped.* FROM speaker_clips c CROSS JOIN LATERAL (
  SELECT w.* FROM serve.words w WHERE w.snapshot_id=c.snapshot_id AND w.clip_id=c.clip_id OFFSET 0
) scoped
), usable_words AS MATERIALIZED (
SELECT w.snapshot_id,w.clip_id,w.word_index,${REMIX_NORMALIZED_SQL} AS token
FROM speaker_words w WHERE ${usable('w')}
), ${counts}
SELECT token,count FROM counts ORDER BY count DESC,token COLLATE "C" LIMIT $4 OFFSET $5`,
      [snapshot, steamid, prefix, limit, 0, ...context],
    );
    return result.rows.map((row) => ({ token: row.token as string, count: Number(row.count) }));
  }
  vocabulary(snapshot: string, steamid: string, prefix: string, limit: number) {
    return this.query(snapshot, steamid, [], prefix, limit);
  }
  continuations(
    snapshot: string,
    steamid: string,
    context: string[],
    prefix: string,
    limit: number,
  ) {
    return this.query(snapshot, steamid, context, prefix, limit);
  }
}

/** UTF-16 offsets match the textarea and the existing phrase checker. */
export function completionInput(text: string) {
  const tokens = tokenizeRemix(text);
  const last = tokens.at(-1);
  const partial = last?.end === text.length;
  return {
    prefix: partial ? last.normalized : '',
    context: (partial ? tokens.slice(0, -1) : tokens)
      .slice(-3)
      .map((token) => token.normalized),
    replace: { start: partial ? last.start : text.length, end: text.length },
    tokenCount: tokens.length,
  };
}
function clean(rows: VocabularyWord[], limit: number) {
  return rows
    .filter(
      (row) =>
        normalizeRemixWord(row.token) === row.token &&
        Number.isSafeInteger(row.count) &&
        row.count > 0,
    )
    .slice(0, limit);
}
const identity = {
  steamid: { type: 'string', pattern: '^[0-9]{17}$' },
  snapshot: { type: 'string', pattern: '^[1-9][0-9]{0,17}$' },
};
export function registerMememelderVocabularyRoutes(
  app: FastifyInstance,
  catalog: MememelderVocabularyCatalog,
) {
  const limitsDisabled = benchmarkLimitersDisabled();
  let active = 0;
  const clients = new Map<string, number>();
  async function read<T>(
    id: string | undefined,
    client: string,
    action: (snapshot: string) => Promise<T>,
  ) {
    if (!limitsDisabled && (active >= 8 || (clients.get(client) ?? 0) >= 2))
      throw new HttpError(429, 'Word lookup busy; retry shortly');
    active++;
    clients.set(client, (clients.get(client) ?? 0) + 1);
    try {
      const epoch = await catalog.policyEpoch();
      const snapshot = await catalog.snapshot(id);
      if (!snapshot)
        throw id ? new HttpError(410, 'Snapshot expired; refresh the archive') : new NoCatalogError();
      const result = await action(snapshot.snapshot_id);
      if (!(await catalog.snapshot(snapshot.snapshot_id)))
        throw new HttpError(410, 'Snapshot expired; refresh the archive');
      if (epoch !== (await catalog.policyEpoch()))
        throw new HttpError(409, 'Archive policy changed; refresh the words');
      return { snapshot: snapshot.snapshot_id, ...result };
    } finally {
      active--;
      const count = (clients.get(client) ?? 1) - 1;
      if (count) clients.set(client, count);
      else clients.delete(client);
    }
  }
  app.get(
    '/api/mememelder/vocabulary',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['steamid'],
          properties: {
            ...identity,
            prefix: { type: 'string', maxLength: 80, default: '' },
            limit: { type: 'integer', minimum: 1, maximum: 60, default: 36 },
          },
        },
      },
    },
    async (req) => {
      const q = req.query as {
        snapshot?: string;
        steamid: string;
        prefix: string;
        limit: number;
      };
      const prefix = q.prefix ? normalizeRemixWord(q.prefix) : '';
      if (prefix === undefined) throw new HttpError(400, 'Filter with one word prefix');
      return read(q.snapshot, req.ip, async (snapshot) => {
        const rows = await catalog.vocabulary(snapshot, q.steamid, prefix, q.limit + 1);
        return {
          steamid: q.steamid,
          prefix: q.prefix,
          words: clean(rows, q.limit),
          has_more: rows.length > q.limit,
        };
      });
    },
  );
  app.post(
    '/api/mememelder/complete',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['steamid', 'text'],
          properties: {
            ...identity,
            text: { type: 'string', maxLength: 1000 },
          },
        },
      },
    },
    async (req) => {
      const body = req.body as { snapshot?: string; steamid: string; text: string };
      const input = completionInput(body.text);
      if (input.tokenCount > 100) throw new HttpError(413, 'Use at most 100 words');
      return read(body.snapshot, req.ip, async (snapshot) => {
        let words: VocabularyWord[] = [],
          context: string[] = [];
        // Prefer the longest observed suffix; fall back only to shorter observed contexts.
        for (
          let length = input.tokenCount === 100 && !input.prefix ? 0 : input.context.length;
          length > 0;
          length--
        ) {
          context = input.context.slice(-length);
          words = clean(
            await catalog.continuations(snapshot, body.steamid, context, input.prefix, 9),
            8,
          );
          if (words.length) break;
        }
        if (!input.context.length && input.prefix)
          words = clean(await catalog.vocabulary(snapshot, body.steamid, input.prefix, 9), 8);
        return {
          steamid: body.steamid,
          text: body.text,
          replace: input.replace,
          prefix: input.prefix,
          context,
          suggestions: words,
        };
      });
    },
  );
}

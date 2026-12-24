import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { servingAuthorityFromDatabase } from './serving-authority-db.js';
import type { ServingAuthority } from './serving-authority.js';
import { HttpError, type Snapshot } from './catalog.js';
import { tokenizeRemix, normalizeRemixWord, REMIX_ELIGIBLE_SQL } from './remix-tokenize.js';
export type CloudScope = 'speaker' | 'demo' | 'day';
export type WordCount = { text: string; occurrences: number };
export type Phrase = { clip_id: string; transcript: string };
export interface DiscoveryCatalog {
  policy(): Promise<string>;
  transcripts(snapshot: string, scope: CloudScope, value: string): AsyncIterable<string>;
  snapshot(id: string): Promise<Snapshot | undefined>;
  words(snapshot: string, scope: CloudScope, value: string): Promise<WordCount[]>;
  phrases(snapshot: string, steamid: string, query: string): Promise<Phrase[]>;
}
const TOKENIZER = 'remix-nfkc-unicode-v1';
function lexical(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function countVocabulary(rows: WordCount[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(Number(row.occurrences)) || Number(row.occurrences) < 0)
      throw new Error('Invalid vocabulary count');
    const token = normalizeRemixWord(row.text);
    if (token) counts.set(token, (counts.get(token) ?? 0) + Number(row.occurrences));
  }
  return [...counts]
    .map(([token, count]) => ({ token, count }))
    .sort((a, b) => b.count - a.count || lexical(a.token, b.token));
}
export async function countTranscriptTokens(transcripts: AsyncIterable<string>) {
  const counts = new Map<string, number>();
  for await (const text of transcripts) {
    for (const token of tokenizeRemix(text)) {
      counts.set(token.normalized, (counts.get(token.normalized) ?? 0) + 1);
      if (counts.size > 100000)
        throw new HttpError(422, 'Vocabulary too large; choose a narrower scope');
    }
  }
  return [...counts]
    .map(([token, count]) => ({ token, count }))
    .sort((a, b) => b.count - a.count || lexical(a.token, b.token));
}
export function rankPhrases(text: string, rows: Phrase[], vocabulary: Set<string>) {
  const wanted = tokenizeRemix(text).map((t) => t.normalized);
  const target = new Map<string, number>();
  for (const word of wanted) target.set(word, (target.get(word) ?? 0) + 1);
  const seen = new Set<string>();
  const ranked = [];
  for (const row of [...rows].sort((a, b) => lexical(a.clip_id, b.clip_id))) {
    const tokens = tokenizeRemix(row.transcript).map((t) => t.normalized);
    if (!tokens.length || tokens.length > 80 || tokens.some((t) => !vocabulary.has(t))) continue;
    const key = tokens.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = new Map<string, number>();
    for (const word of tokens) candidate.set(word, (candidate.get(word) ?? 0) + 1);
    let shared = 0;
    for (const [word, n] of target) shared += Math.min(n, candidate.get(word) ?? 0);
    if (!shared) continue;
    const score = shared / (tokens.length + wanted.length - shared);
    ranked.push({
      ...row,
      kind: 'recorded_quote' as const,
      score,
      sharedTokens: shared,
      tokenCount: tokens.length,
    });
  }
  return ranked
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.sharedTokens - a.sharedTokens ||
        a.tokenCount - b.tokenCount ||
        lexical(a.clip_id, b.clip_id),
    )
    .slice(0, 8);
}
export function scopeFilter(scope: CloudScope, value: string) {
  if (scope === 'speaker') {
    if (!/^\d{17}$/.test(value)) throw new HttpError(400, 'Speaker must be a SteamID64');
    return { sql: 'c.steam_id = $2', values: [value] };
  }
  if (scope === 'demo') return { sql: 'c.demo_id = $2', values: [value] };
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value
  )
    throw new HttpError(400, 'Day must be a valid UTC date');
  const next = new Date(Date.parse(value + 'T00:00:00Z') + 86400000).toISOString();
  return {
    sql: 'c.recorded_at >= $2::timestamptz AND c.recorded_at < $3::timestamptz',
    values: [value + 'T00:00:00Z', next],
  };
}
// Catalog views enforce withdrawal and snapshot retention; this adapter issues SELECT only.
export class PgDiscovery implements DiscoveryCatalog {
  constructor(private pool: Pool, private authority: ServingAuthority = servingAuthorityFromDatabase(pool)) {}
  async policy() {
    return this.authority.current();
  }
  async *transcripts(snapshot: string, scope: CloudScope, value: string) {
    const f = scopeFilter(scope, value);
    let after = '';
    for (;;) {
      const values: unknown[] = [snapshot, ...f.values, after];
      const result = await this.pool.query(
        `SELECT c.clip_id,c.transcript FROM serve.clips c WHERE c.snapshot_id=$1 AND ${f.sql} AND c.clip_id COLLATE "C">$${values.length} COLLATE "C" ORDER BY c.clip_id COLLATE "C" LIMIT 1000`,
        values,
      );
      if (!result.rows.length) return;
      for (const row of result.rows) yield row.transcript ?? '';
      after = result.rows.at(-1)!.clip_id;
    }
  }
  async snapshot(id: string) {
    return (
      await this.pool.query(
        'SELECT snapshot_id::text, coalesce(expires_at, now() + make_interval(hours => 1)) AS expires_at FROM serve.snapshots WHERE snapshot_id=$1 AND (expires_at IS NULL OR expires_at>now())',
        [id],
      )
    ).rows[0];
  }
  async words(snapshot: string, scope: CloudScope, value: string) {
    const f = scopeFilter(scope, value);
    const result = await this.pool.query(
      `SELECT w.text, count(*)::integer AS occurrences FROM serve.words w JOIN serve.clips c ON c.snapshot_id=w.snapshot_id AND c.clip_id=w.clip_id WHERE w.snapshot_id=$1 AND ${f.sql} AND ${REMIX_ELIGIBLE_SQL} GROUP BY w.text ORDER BY w.text COLLATE "C" LIMIT 100001`,
      [snapshot, ...f.values],
    );
    if (result.rows.length > 100000)
      throw new HttpError(422, 'Vocabulary too large; choose a narrower scope');
    return result.rows as WordCount[];
  }
  async phrases(snapshot: string, steamid: string, query: string) {
    return (
      await this.pool.query(
        `SELECT clip_id, transcript FROM serve.clips WHERE snapshot_id=$1 AND steam_id=$2 AND to_tsvector('simple',normalize(coalesce(transcript,''),NFKC)) @@ websearch_to_tsquery('simple',normalize($3,NFKC)) ORDER BY ts_rank(to_tsvector('simple',normalize(coalesce(transcript,''),NFKC)),websearch_to_tsquery('simple',normalize($3,NFKC))) DESC, clip_id COLLATE "C" LIMIT 500`,
        [snapshot, steamid, query],
      )
    ).rows as Phrase[];
  }
}
export function registerDiscoveryRoutes(app: FastifyInstance, catalog: DiscoveryCatalog) {
  async function check(snapshot: string) {
    const s = await catalog.snapshot(snapshot);
    if (!s || Date.parse(s.expires_at) <= Date.now())
      throw new HttpError(410, 'Snapshot expired; run a new search');
    return s;
  }
  app.get(
    '/api/cloud',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['snapshot', 'scope', 'value'],
          properties: {
            snapshot: { type: 'string', pattern: '^[0-9]{1,19}$' },
            scope: { enum: ['speaker', 'demo', 'day'] },
            value: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (req) => {
      const q = req.query as { snapshot: string; scope: CloudScope; value: string };
      scopeFilter(q.scope, q.value);
      const epoch = await catalog.policy();
      await check(q.snapshot);
      const words = await countTranscriptTokens(catalog.transcripts(q.snapshot, q.scope, q.value));
      await check(q.snapshot);
      if (epoch !== (await catalog.policy()))
        throw new HttpError(409, 'Archive policy changed; refresh the word cloud');
      return {
        snapshot: q.snapshot,
        scope: q.scope,
        value: q.value,
        epoch,
        tokenizer: TOKENIZER,
        totalTokens: words.reduce((n, w) => n + w.count, 0),
        distinctTokens: words.length,
        words: words.slice(0, 80),
        eligibleOnly: false,
      };
    },
  );
  app.post(
    '/api/phrases/suggest',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['snapshot', 'steamid', 'text'],
          properties: {
            snapshot: { type: 'string', pattern: '^[0-9]{1,19}$' },
            steamid: { type: 'string', pattern: '^[0-9]{17}$' },
            text: { type: 'string', minLength: 1, maxLength: 1000 },
          },
        },
      },
    },
    async (req) => {
      const q = req.body as { snapshot: string; steamid: string; text: string };
      const epoch = await catalog.policy();
      await check(q.snapshot);
      const target = tokenizeRemix(q.text);
      if (!target.length || target.length > 80)
        throw new HttpError(400, 'Enter between 1 and 80 words');
      const words = countVocabulary(await catalog.words(q.snapshot, 'speaker', q.steamid));
      const vocabulary = new Set(words.map((w) => w.token));
      const missing = [
        ...new Set(target.filter((t) => !vocabulary.has(t.normalized)).map((t) => t.normalized)),
      ];
      const query = [...new Set(target.map((t) => t.normalized))]
        .map((w) => '"' + w.replaceAll('"', '') + '"')
        .join(' OR ');
      const rows = await catalog.phrases(q.snapshot, q.steamid, query);
      await check(q.snapshot);
      if (epoch !== (await catalog.policy()))
        throw new HttpError(409, 'Archive policy changed; request new alternatives');
      return {
        epoch,
        snapshot: q.snapshot,
        steamid: q.steamid,
        tokenizer: TOKENIZER,
        missing,
        suggestions: rankPhrases(q.text, rows, vocabulary),
        candidateLimit: 500,
        notice:
          'Recorded transcript quotes with similar words. Meaning may differ; review before using. No speech is generated.',
      };
    },
  );
}

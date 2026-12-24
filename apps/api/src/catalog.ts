import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { servingAuthorityFromDatabase } from './serving-authority-db.js';
import type { ServingAuthority } from './serving-authority.js';
export type Filters = {
  q?: string;
  speaker?: string;
  steamId?: string;
  from?: string;
  to?: string;
  roundFrom?: number;
  roundTo?: number;
  map?: string;
  demoId?: string;
  unknownDate?: boolean;
};
export type SuggestionKind = 'speaker' | 'steamId' | 'demoId' | 'map';
export type Clip = {
  clip_id: string;
  speaker_name: string;
  steam_id: string | null;
  recorded_at: string | null;
  round_time_ms: number | null;
  transcript: string;
  audio_path: string;
  duration_ms: number;
  audio_bytes: number;
  audio_sha256: string;
  demo_id: string;
  map: string;
  round_number: number | null;
  demo_time_ms: number | null;
  identity_state: string;
  quality: string;
};
export type Snapshot = { snapshot_id: string; expires_at: string };
/** Opt-in result order. Absent means the archive's clip ID keyset order. */
export type SearchOrder = 'newest';
/**
 * Position after a newest-first row, as PostgreSQL text so no precision is
 * lost: `at` is the recorded instant (or `-infinity` for an unknown date),
 * `offset` the demo time in ms (or the bigint minimum when unknown).
 */
export type NewestKey = { at: string; offset: string; clip_id: string };
export type NewestRow = { clip: Clip; key: NewestKey };
export interface Catalog {
  /** policy() binds all historical clip inputs, so preflight rows remain valid. */
  readonly reusableExportSelection?: boolean;
  policy(): Promise<string>;
  snapshot(id?: string): Promise<Snapshot | undefined>;
  search(
    snapshot: string,
    filters: Filters,
    after: string,
    limit: number,
    ids?: string[],
  ): Promise<Clip[]>;
  /** Newest spoken line first; unknown dates and demo times sort last. */
  newest?(snapshot: string, filters: Filters, after: NewestKey | undefined, limit: number): Promise<NewestRow[]>;
  retainedClip?(snapshot: string, filters: Filters, id: string): Promise<Clip | undefined>;
  /** One text-only page with exact totals; undefined while no search index is published. */
  textPage?(snapshot: string, query: string, after: string, limit: number): Promise<{
    rows: Clip[]; count: number; bytes: number;
  } | undefined>;
  suggest?(snapshot: string, kind: SuggestionKind, prefix: string): Promise<string[]>;
  summary(
    snapshot: string,
    filters: Filters,
    ids?: string[],
  ): Promise<{ count: number; bytes: number }>;
}
export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
/** 503 before any catalog is published: expected, so telemetry tags it for alerts to exclude. */
export class NoCatalogError extends HttpError {
  readonly expected = 'no_catalog';
  constructor() {
    super(503, 'No published catalog');
  }
}
export function predicate(snapshot: string, f: Filters, after = '', ids?: string[]) {
  const values: unknown[] = [snapshot];
  const where = ['snapshot_id = $1'];
  const add = (sql: string, v: unknown) => {
    values.push(v);
    where.push(sql.replace('?', `$${values.length}`));
  };
  if (f.q)
    add(
      "to_tsvector('simple', normalize(coalesce(transcript,''),NFKC)) @@ websearch_to_tsquery('simple', normalize(?,NFKC))",
      f.q,
    );
  if (f.speaker)
    add("speaker_name ILIKE ? ESCAPE '\\'", `%${f.speaker.replace(/[\\%_]/g, '\\$&')}%`);
  if (f.steamId) add('steam_id = ?', f.steamId);
  if (f.from) add('recorded_at >= ?::timestamptz', f.from);
  if (f.to) add('recorded_at < ?::timestamptz', f.to);
  if (f.unknownDate) where.push('recorded_at IS NULL');
  if (f.roundFrom !== undefined) add('round_time_ms >= ?', f.roundFrom);
  if (f.roundTo !== undefined) add('round_time_ms < ?', f.roundTo);
  if (f.map) add('map = ?', f.map);
  if (f.demoId) add('demo_id = ?', f.demoId);
  if (after) add('clip_id > ?', after);
  if (ids) add('clip_id = ANY(?::text[])', ids);
  return { text: where.join(' AND '), values };
}
// NULLS LAST as NULL-free sentinels, so one row comparison is an index
// condition on catalog.clips_newest (db/029). These expressions must stay
// textually identical to the index definition.
export const NEWEST_AT = "coalesce(recorded_at,'-infinity'::timestamptz)";
export const NEWEST_OFFSET = "coalesce(demo_time_ms,'-9223372036854775808'::bigint)";
export const NEWEST_ORDER = `${NEWEST_AT} DESC, ${NEWEST_OFFSET} DESC, clip_id DESC`;
export function newestPredicate(snapshot: string, f: Filters, after?: NewestKey) {
  const p = predicate(snapshot, f);
  const add = (sql: string, ...v: unknown[]) => {
    p.values.push(...v);
    let n = p.values.length - v.length;
    p.text += ' AND ' + sql.replace(/\?/g, () => `$${++n}`);
  };
  // Redundant with predicate()'s recorded_at bounds, but expressed on the
  // index key so a date window is an index range rather than a filter.
  if (f.from) add(`${NEWEST_AT} >= ?::timestamptz`, f.from);
  if (f.to) add(`${NEWEST_AT} < ?::timestamptz`, f.to);
  if (after)
    add(`(${NEWEST_AT}, ${NEWEST_OFFSET}, clip_id) < (?::timestamptz, ?::bigint, ?)`,
      after.at, after.offset, after.clip_id);
  return p;
}
export class PgCatalog implements Catalog {
  constructor(private pool: Pool, private authority: ServingAuthority = servingAuthorityFromDatabase(pool)) {}
  get reusableExportSelection() { return this.authority.tracksClipContent; }
  async policy() {
    return this.authority.current();
  }
  async snapshot(id?: string) {
    const r = await this.pool.query(
      'SELECT snapshot_id::text, coalesce(expires_at, now() + make_interval(hours => 1)) AS expires_at FROM serve.snapshots WHERE (expires_at IS NULL OR expires_at > now()) AND ($1::bigint IS NULL OR snapshot_id=$1) ORDER BY serve.snapshots.snapshot_id DESC LIMIT 1',
      [id ?? null],
    );
    return r.rows[0];
  }
  async search(s: string, f: Filters, after: string, limit: number, ids?: string[]) {
    const p = predicate(s, f, after, ids);
    p.values.push(limit);
    const sql = `SELECT * FROM serve.clips WHERE ${p.text} ORDER BY clip_id LIMIT $${p.values.length}`;
    return (await this.plannedQuery(sql, p.values, f, ids, true)).rows;
  }
  async newest(s: string, f: Filters, after: NewestKey | undefined, limit: number): Promise<NewestRow[]> {
    const p = newestPredicate(s, f, after);
    p.values.push(limit);
    const sql = `SELECT *, to_json(${NEWEST_AT})#>>'{}' AS newest_at, ${NEWEST_OFFSET}::text AS newest_offset
      FROM serve.clips WHERE ${p.text} ORDER BY ${NEWEST_ORDER} LIMIT $${p.values.length}`;
    // Unfiltered and date-window pages are index walks that stop at LIMIT.
    // Other filters (a player, a phrase) keep the ordinary planner, which can
    // reach their few rows through their own indexes and sort them.
    const indexed = Object.keys(f).every((key) => key === 'from' || key === 'to');
    const result = indexed
      ? await this.readOnly(async (client) => {
        await client.query('SET LOCAL enable_sort = off');
        await client.query('SET LOCAL jit = off');
        return client.query(sql, p.values);
      })
      : await this.pool.query(sql, p.values);
    return (result.rows as (Clip & { newest_at: string; newest_offset: string })[]).map(
      ({ newest_at, newest_offset, ...clip }) => ({
        clip, key: { at: newest_at, offset: newest_offset, clip_id: clip.clip_id },
      }),
    );
  }
  async retainedClip(snapshot: string, filters: Filters, id: string): Promise<Clip | undefined> {
    const p = predicate(snapshot, filters, '', [id]);
    const result = await this.pool.query<Clip>(
      `SELECT c.* FROM serve.clips c WHERE ${p.text}
       AND EXISTS (SELECT 1 FROM serve.snapshots s WHERE s.snapshot_id = c.snapshot_id
                   AND (s.expires_at IS NULL OR s.expires_at > now())) LIMIT 1`,
      p.values,
    );
    return result.rows[0];
  }
  async textPage(snapshot: string, query: string, after: string, limit: number) {
    // Match and total narrow native-search rows, then hydrate only the bounded
    // page from the protected source. The selected generation is current-parent
    // gated. Totals cover every match; only the page is bounded by the cursor.
    // One statement reads the index's visibility with its rows, so an index
    // published or hidden meanwhile is never read as "no matches".
    const { rows } = await this.readOnly(async (client) => {
      await client.query('SET LOCAL enable_nestloop = off');
      await client.query('SET LOCAL jit = off');
      return client.query(
        `WITH matches AS MATERIALIZED (
          SELECT clip_id,audio_bytes FROM serve.search_recordings WHERE snapshot_id=$1
          AND search_vector @@ websearch_to_tsquery('simple',normalize($2,NFKC))
         ), totals AS MATERIALIZED (
          SELECT count(*)::integer AS match_count,coalesce(sum(audio_bytes),0)::float8 AS match_bytes,
            EXISTS(SELECT FROM serve.word_indexes WHERE snapshot_id=$1) AS index_published
          FROM matches
         ), page AS MATERIALIZED (
          SELECT clip_id FROM matches WHERE clip_id > $3 ORDER BY clip_id LIMIT $4
         ) SELECT c.*,t.match_count,t.match_bytes,t.index_published FROM totals t LEFT JOIN (
          SELECT * FROM serve.clips WHERE snapshot_id=$1 AND clip_id=ANY(ARRAY(SELECT clip_id FROM page))
         ) c ON true ORDER BY c.clip_id`,
        [snapshot, query, after, limit],
      );
    }) as { rows: (Clip & { match_count: number; match_bytes: number; index_published: boolean })[] };
    // A policy change hides the index until the next publication. The caller
    // then searches serve.clips, which applies the live policy.
    if (!rows[0].index_published) return undefined;
    return {
      // The totals row stands alone, with a null clip, when the page is empty.
      rows: rows.filter((row) => row.clip_id !== null)
        .map(({ match_count, match_bytes, index_published, ...clip }) => clip),
      count: rows[0].match_count,
      bytes: rows[0].match_bytes,
    };
  }
  async suggest(snapshot: string, kind: SuggestionKind, prefix: string) {
    // Columns are an allowlist; the only relation is the policy-filtered view.
    const columns: Record<SuggestionKind, string> = {speaker:'speaker_name', steamId:'steam_id', demoId:'demo_id', map:'map'};
    const column = columns[kind];
    const escaped = prefix.replace(/[\\%_]/g, '\\$&');
    const rows = (await this.pool.query(
      `SELECT DISTINCT ${column} AS value FROM serve.clips WHERE snapshot_id=$1 AND ${column} ILIKE $2 ESCAPE '\\' AND ${column} <> '' LIMIT 8`,
      [snapshot, escaped + '%'],
    )).rows;
    return rows.map(row => row.value as string);
  }
  async summary(s: string, f: Filters, ids?: string[]) {
    if (!ids && Object.keys(f).length === 0) {
      const row = (await this.pool.query(
        `SELECT (search_summary->>'count')::integer AS count,
          (search_summary->>'bytes')::float8 AS bytes
         FROM serve.player_directory WHERE snapshot_id=$1`, [s],
      )).rows[0];
      if (!row || !Number.isSafeInteger(row.count) || row.count < 0 ||
          !Number.isSafeInteger(row.bytes) || row.bytes < 0)
        throw new HttpError(503, 'Search summary publication unavailable');
      return row;
    }
    const p = predicate(s, f, '', ids);
    const sql = `SELECT count(*)::integer AS count, coalesce(sum(audio_bytes),0)::float8 AS bytes FROM serve.clips WHERE ${p.text}`;
    return (await this.plannedQuery(sql, p.values, f, ids)).rows[0];
  }
  /** `page` marks a clip ID ordered, limited read, as opposed to a total. */
  private async plannedQuery(sql: string, values: unknown[], f: Filters, ids?: string[], page = false) {
    const keys = Object.keys(f);
    const unfilteredPage = page && keys.length === 0;
    const textOnly = Boolean(f.q) && keys.length === 1;
    if (ids || (!unfilteredPage && !textOnly)) return this.pool.query(sql, values);
    return this.readOnly(async (client) => {
      const tree = textOnly
        ? (await client.query(
          "SELECT querytree(websearch_to_tsquery('simple', normalize($1,NFKC))) AS tree",
          [f.q],
        )).rows[0].tree as string
        : 'T';
      if (tree === 'T' && page) {
        // No filter, or only excluded words: nearly every recording matches, so
        // walk the clip ID index and stop at the limit. At any limit the default
        // plan can collect and sort every visible recording first.
        await client.query('SET LOCAL enable_sort = off');
        await client.query('SET LOCAL jit = off');
      } else if (tree && tree !== 'T') {
        await client.query('SET LOCAL enable_nestloop = off');
        // The join hint can inflate plan costs enough to trigger LLVM
        // compilation even for a summary over a handful of clips.
        await client.query('SET LOCAL jit = off');
      }
      return client.query(sql, values);
    });
  }
  /** Runs planner settings and their query in one read-only transaction. */
  private async readOnly<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN READ ONLY');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
export function tokens(secret: string) {
  const mac = (data: string) => createHmac('sha256', secret).update(data).digest('base64url');
  return {
    sign: (value: unknown) => {
      const data = Buffer.from(JSON.stringify(value)).toString('base64url');
      return data + '.' + mac(data);
    },
    read: <T>(token: string): T => {
      const [data, sig, ...rest] = token.split('.');
      const expected = mac(data ?? '');
      if (
        rest.length ||
        !sig ||
        !/^[A-Za-z0-9_-]{43}$/.test(sig) ||
        !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
      )
        throw new HttpError(400, 'Invalid search token');
      try {
        return JSON.parse(Buffer.from(data, 'base64url').toString()) as T;
      } catch {
        throw new HttpError(400, 'Invalid search token');
      }
    },
  };
}

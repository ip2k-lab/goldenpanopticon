import { publishedPlayerDirectory } from './player-directory.js';
import type { Pool } from 'pg';
import { servingAuthorityFromDatabase } from './serving-authority-db.js';
import type { ServingAuthority } from './serving-authority.js';
import type { RecordedTake, TakeKey } from './mememelder-occurrences.js';
import type { Snapshot } from './catalog.js';
import { REMIX_NORMALIZED_SQL, REMIX_ELIGIBLE_SQL } from './remix-tokenize.js';
export type RemixWord = {
  clip_id: string;
  word_index: number;
  text: string;
  start_sample: number;
  end_sample: number;
  sample_rate: number;
  frame_count: number;
  alignment_status: string;
  alignment_confidence: number | null;
  audio_path: string;
  audio_sha256: string;
  audio_bytes: number;
  duration_ms: number;
  quality: string | null;
  discovery_count?: number;
};
export type RemixSpeaker = {
  steamid: string;
  name: string | null;
  clip_count: number;
};
export interface RemixCatalog {
  policyEpoch(): Promise<string>;
  snapshot(id?: string): Promise<Snapshot | undefined>;
  speakerHandle(snapshot: string, steamid: string): Promise<string | null>;
  speakers(snapshot: string, q: string, limit: number, purpose?: 'remix' | 'cloud' | 'directory', offset?: number): Promise<RemixSpeaker[]>;
  words(
    snapshot: string,
    steamid: string,
    normalized: string[],
    distinctTakes?: boolean,
  ): Promise<RemixWord[]>;
  occurrences(snapshot: string, steamid: string, word: string, limit: number, after?: TakeKey): Promise<RecordedTake[]>;
  selectedWords(snapshot: string, steamid: string, refs: { clip_id: string; word_index: number; word: string }[]): Promise<RemixWord[]>;
  current(snapshot: string, steamid: string, clipIds: string[]): Promise<string[]>;
}
// Scope every speaker lookup to that speaker's clips first, then read
// serve.words once per clip. Joining serve.words to serve.clips directly lets
// the planner re-run the serving views' snapshot/revision/media checks for
// every speaker clip: 9-11 s for a 2,388-clip speaker on the production
// overlay, past the pool's 5 s statement timeout. MATERIALIZED and OFFSET 0
// keep the planner from flattening the views back together, so each probe uses
// the per-clip indexes (0.2 s). mememelder-vocabulary.ts uses the same shape.
const clipColumns = 'c.audio_path,c.audio_sha256,c.audio_bytes,c.duration_ms,c.quality';
export function speakerClips(columns: string, distinctIds: boolean, filter = '') {
  // Public words carry clip IDs; a collision within a retained snapshot cannot be
  // attributed safely to either clip. Current publisher IDs include the demo and revision.
  const guard = distinctIds
    ? ' AND 1=(SELECT count(*) FROM serve.clips other WHERE other.snapshot_id=c.snapshot_id AND other.clip_id=c.clip_id)'
    : '';
  return `speaker_clips AS MATERIALIZED (
  SELECT c.snapshot_id,c.clip_id,${columns} FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id=$2${filter}${guard})`;
}
export const speakerWords = `speaker_clips c CROSS JOIN LATERAL (
  SELECT w.* FROM serve.words w WHERE w.snapshot_id=c.snapshot_id AND w.clip_id=c.clip_id OFFSET 0) w`;
const takeSources = `FROM ${speakerWords}
  WHERE ${REMIX_ELIGIBLE_SQL}
    AND w.sample_rate BETWEEN 8000 AND 192000 AND w.end_sample-w.start_sample<=w.sample_rate::bigint*15`;
const takeFields = `w.clip_id,w.word_index,w.text,w.start_sample,w.end_sample,w.sample_rate,w.frame_count,
  w.alignment_status,w.alignment_confidence,${clipColumns}`;
const takeOrder = 'c.audio_sha256,w.start_sample,w.end_sample,w.sample_rate';
export class PgRemixCatalog implements RemixCatalog {
  constructor(private pool: Pool, private authority: ServingAuthority = servingAuthorityFromDatabase(pool)) {}
  async policyEpoch() {
    return this.authority.current();
  }
  async snapshot(id?: string) {
    return (
      await this.pool.query(
        'SELECT snapshot_id::text, expires_at FROM serve.snapshots WHERE ($1::bigint IS NULL OR snapshot_id=$1) ORDER BY serve.snapshots.snapshot_id DESC LIMIT 1',
        [id ?? null],
      )
    ).rows[0];
  }
  async speakerHandle(snapshot: string, steamid: string): Promise<string | null> {
    // The filename uses the greatest eligible alias. Order the speaker's
    // visible clips before probing for one eligible word, then stop on the
    // first match. OFFSET 0 keeps PostgreSQL from flattening this ordered scan.
    const result = await this.pool.query(
      `SELECT candidate.speaker_name AS name FROM (
         SELECT c.clip_id, c.speaker_name
         FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id=$2 AND c.speaker_name IS NOT NULL
         ORDER BY c.speaker_name DESC OFFSET 0
       ) candidate
       CROSS JOIN LATERAL (SELECT 1 FROM serve.words w
         WHERE w.snapshot_id=$1 AND w.clip_id=candidate.clip_id AND ${REMIX_ELIGIBLE_SQL}
         LIMIT 1) eligible_word
       ORDER BY candidate.speaker_name DESC LIMIT 1`,
      [snapshot, steamid],
    );
    return result.rows[0]?.name ?? null;
  }
  async speakers(snapshot: string, q: string, limit: number, purpose: 'remix' | 'cloud' | 'directory' = 'remix', offset = 0) {
    if (purpose === 'directory') return publishedPlayerDirectory(this.pool,snapshot,q,limit,offset);
    const client = await this.pool.connect();
    let discard = false;
    try {
      // Capability, collision guard and counts must share a snapshot: a concurrent
      // publication must not introduce legacy IDs after the guard was read.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // Summary groups are exact only when clip IDs are globally unambiguous.
      // Legacy IDs and older/denied optional views retain the original semijoin.
      const emptyCloud = purpose === 'cloud' && !q;
      let summary = (purpose === 'remix' || emptyCloud) && (await client.query(
        "SELECT coalesce(has_table_privilege(to_regclass('serve.remix_speaker_counts'),'SELECT'),false) AND coalesce(has_table_privilege(to_regclass('serve.remix_summary_status'),'SELECT'),false) AS ready",
      )).rows[0]?.ready === true;
      if (summary) {
        summary = (await client.query('SELECT unambiguous FROM serve.remix_summary_status')).rows[0]?.unambiguous === true;
      }
      const countVisibleClips = emptyCloud && summary;
      const sql = countVisibleClips
        ? `SELECT c.steam_id AS steamid,max(c.speaker_name) AS name,count(*)::integer AS clip_count
            FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id ~ '^[0-9]{17}$'
            GROUP BY c.steam_id ORDER BY lower(max(c.speaker_name)) NULLS LAST,c.steam_id LIMIT $2`
        : purpose === 'cloud'
        // Deduplicate public clip IDs with a hashable group before counting.
        // This retains legacy cross-revision ID semantics and avoids the large
        // count(DISTINCT) sort; filtering remains inside the protected view.
        ? `SELECT steamid,max(name) AS name,count(*)::integer AS clip_count FROM (
            SELECT c.steam_id AS steamid,c.clip_id,max(c.speaker_name) AS name
            FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id ~ '^[0-9]{17}$'
              AND (c.steam_id=$2 OR coalesce(c.speaker_name,'') ILIKE $3 ESCAPE '\\')
            GROUP BY c.steam_id,c.clip_id
          ) clips GROUP BY steamid ORDER BY lower(max(name)) NULLS LAST,steamid LIMIT $4`
        : summary
        ? `SELECT c.steam_id AS steamid,max(c.speaker_name) AS name,sum(c.clip_count)::integer AS clip_count FROM serve.remix_speaker_counts c WHERE c.snapshot_id=$1 AND c.steam_id ~ '^[0-9]{17}$' AND (c.steam_id=$2 OR coalesce(c.speaker_name,'') ILIKE $3 ESCAPE '\\') GROUP BY c.steam_id ORDER BY lower(max(c.speaker_name)) NULLS LAST,c.steam_id LIMIT $4`
        : `SELECT c.steam_id AS steamid, max(c.speaker_name) AS name, count(DISTINCT c.clip_id)::integer AS clip_count FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id ~ '^[0-9]{17}$' AND (c.steam_id=$2 OR coalesce(c.speaker_name,'') ILIKE $3 ESCAPE '\\') AND EXISTS (SELECT 1 FROM serve.words w WHERE w.snapshot_id=c.snapshot_id AND w.clip_id=c.clip_id AND ${REMIX_ELIGIBLE_SQL}) GROUP BY c.steam_id ORDER BY lower(max(c.speaker_name)) NULLS LAST,c.steam_id LIMIT $4`;
      const values = countVisibleClips ? [snapshot, limit] : [snapshot, q, `%${q.replace(/[\\%_]/g, '\\$&')}%`, limit];
      // Selective searches retain their indexed plan. The empty legacy picker
      // avoids one word probe per clip; settings expire at transaction end.
      if (!q) await client.query('SET LOCAL enable_nestloop=off');
      // Protected picker views can carry inflated disabled-loop costs. LLVM
      // compilation then dominates even tiny remix results; keep it local to
      // this picker transaction, including selective searches and fallback.
      if (purpose === 'remix' || countVisibleClips) await client.query('SET LOCAL jit=off');
      const rows = (await client.query(sql, values)).rows;
      await client.query('COMMIT');
      return rows;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
  async words(
    snapshot: string,
    steamid: string,
    normalized: string[],
    distinctTakes = false,
  ) {
    if (!normalized.length) return [];
    // Bound the complete eligible set, not a per-word discovery window. PCM
    // fingerprints collapse copies with different WAV headers after this query.
    if (distinctTakes) {
      const rows = (
        await this.pool.query(
          `WITH ${speakerClips(clipColumns, true)}, acoustic AS (SELECT DISTINCT ON (${REMIX_NORMALIZED_SQL},c.audio_sha256,w.start_sample,w.end_sample,w.sample_rate) ${REMIX_NORMALIZED_SQL} AS token,w.clip_id,w.word_index,w.text,w.start_sample,w.end_sample,w.sample_rate,w.frame_count,w.alignment_status,w.alignment_confidence,${clipColumns} FROM ${speakerWords} WHERE ${REMIX_ELIGIBLE_SQL} AND ${REMIX_NORMALIZED_SQL}=ANY($3::text[]) ORDER BY ${REMIX_NORMALIZED_SQL},c.audio_sha256,w.start_sample,w.end_sample,w.sample_rate,w.alignment_confidence DESC NULLS LAST,c.clip_id,w.word_index), draws AS (SELECT *,row_number() OVER (PARTITION BY token ORDER BY random()) AS draw,count(*) OVER (PARTITION BY token) AS discovery_count FROM acoustic) SELECT * FROM draws ORDER BY draw,token LIMIT 6401`,
          [snapshot, steamid, normalized],
        )
      ).rows;
      return rows.map(decodeWord);
    }
    // Bounded candidates per word. Stable ordering preserves deterministic output.
    return (
      await this.pool.query(
        `WITH ${speakerClips(clipColumns, false)}, candidates AS (SELECT w.clip_id,w.word_index,w.text,w.start_sample,w.end_sample,w.sample_rate,w.frame_count,w.alignment_status,w.alignment_confidence,${clipColumns}, row_number() OVER (PARTITION BY ${REMIX_NORMALIZED_SQL} ORDER BY w.alignment_confidence DESC NULLS LAST,c.clip_id,w.word_index) AS rank FROM ${speakerWords} WHERE ${REMIX_ELIGIBLE_SQL} AND ${REMIX_NORMALIZED_SQL}=ANY($3::text[])) SELECT * FROM candidates WHERE rank<=64 ORDER BY clip_id,word_index`,
        [snapshot, steamid, normalized],
      )
    ).rows.map(decodeWord);
  }

  async occurrences(snapshot: string, steamid: string, word: string, limit: number, after?: TakeKey) {
    const result = await this.pool.query(
      `WITH ${speakerClips(`${clipColumns},left(c.transcript,1000) AS transcript,c.recorded_at,c.map`, true)}
       SELECT DISTINCT ON (${takeOrder}) ${takeFields},c.transcript,c.recorded_at,c.map
       ${takeSources} AND ${REMIX_NORMALIZED_SQL}=$3
       AND (${takeOrder})>($4::text,$5::bigint,$6::bigint,$7::integer)
       ORDER BY ${takeOrder},w.clip_id,w.word_index LIMIT $8`,
      [snapshot, steamid, word, after?.audio_sha256 ?? '', after?.start_sample ?? 0,
        after?.end_sample ?? 0, after?.sample_rate ?? 0, limit],
    );
    return result.rows.map((row) => ({ ...decodeWord(row), transcript: row.transcript, recorded_at: row.recorded_at, map: row.map }));
  }

  async selectedWords(snapshot: string, steamid: string, refs: { clip_id: string; word_index: number; word: string }[]) {
    const result = await this.pool.query(
      `WITH ${speakerClips(clipColumns, true, ' AND c.clip_id=ANY($3::text[])')}
       SELECT ${takeFields} ${takeSources} AND (w.clip_id,w.word_index) IN
       (SELECT * FROM unnest($3::text[],$4::integer[]))`,
      [snapshot, steamid, refs.map((r) => r.clip_id), refs.map((r) => r.word_index)],
    );
    return result.rows.map(decodeWord);
  }

  async current(snapshot: string, steamid: string, clipIds: string[]) {
    return (
      await this.pool.query(
        'SELECT clip_id FROM serve.clips WHERE snapshot_id=$1 AND steam_id=$2 AND clip_id=ANY($3::text[])',
        [snapshot, steamid, clipIds],
      )
    ).rows.map((row) => row.clip_id);
  }
}

function decodeWord(row: RemixWord): RemixWord {
  return {
    ...row,
    discovery_count: row.discovery_count === undefined ? undefined : Number(row.discovery_count),
    start_sample: Number(row.start_sample),
    end_sample: Number(row.end_sample),
    sample_rate: Number(row.sample_rate),
    frame_count: Number(row.frame_count),
    alignment_confidence:
      row.alignment_confidence === null ? null : Number(row.alignment_confidence),
    audio_bytes: Number(row.audio_bytes),
    duration_ms: Number(row.duration_ms),
  };
}

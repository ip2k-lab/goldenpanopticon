import type { Pool, QueryResult } from 'pg';
import { servingAuthorityFromDatabase } from './serving-authority-db.js';
import type { ServingAuthority } from './serving-authority.js';
import { HttpError, type Clip, type Snapshot } from './catalog.js';
import { readOnlyNoJitQuery } from './database-pool.js';
export type TranscriptScope = { demoId?: string; day?: string; steamId?: string; sides?: boolean };
/** One immediate preceding cue, same observed round and demo, at most thirty seconds away. */
export function speakerPredicate(parameter: string, sides = false): string {
  if (!sides) return `c.steam_id=${parameter}`;
  return `(c.steam_id=${parameter} OR c.clip_id IN (
    SELECT previous.clip_id FROM serve.clips own CROSS JOIN LATERAL (
      SELECT p.clip_id,p.steam_id FROM serve.clips p
      WHERE p.snapshot_id=$1 AND p.demo_id=own.demo_id
        AND p.round_number IS NOT DISTINCT FROM own.round_number
        AND p.demo_time_ms>=own.demo_time_ms-30000
        AND (p.demo_time_ms,coalesce(p.source_ordinal,2147483647),p.clip_id COLLATE "C")
          < (own.demo_time_ms,coalesce(own.source_ordinal,2147483647),own.clip_id COLLATE "C")
      ORDER BY p.demo_time_ms DESC,coalesce(p.source_ordinal,2147483647) DESC,p.clip_id COLLATE "C" DESC LIMIT 1
    ) previous WHERE own.snapshot_id=$1 AND own.round_number IS NOT NULL AND own.steam_id=${parameter}
      AND previous.steam_id IS DISTINCT FROM own.steam_id))`;
}
export type TranscriptKey = {
  session: string;
  demo: string;
  time: number;
  ordinal: number;
  clip: string;
};
export type TranscriptWord = {
  clip_id: string;
  word_index: number;
  text: string;
  start_ms?: number | null;
  end_ms?: number | null;
  start_sample: number | null;
  end_sample: number | null;
  sample_rate: number | null;
  frame_count: number | null;
  alignment_status: string | null;
  demo_time_ms: number | null;
  recorded_at: string | null;
  round_time_ms: number | null;
};
export type TranscriptLine = Clip & {
  source_ordinal: number | null;
  demo_start_sample: number | null;
  pcm_sample_rate: number | null;
  /** Only for a clip with no exact start (a timing-discontinuity marker): the
   * sample, at pcm_sample_rate on the demo axis, where its first voice packet
   * arrived. Never set beside demo_start_sample (db/030). */
  arrival_start_sample?: number | null;
  /** 'first_packet_arrival_tick' when arrival_start_sample is set, else null. */
  arrival_start_basis?: string | null;
  session_order: string;
  words: TranscriptWord[];
};
export interface TranscriptCatalog {
  snapshot(id?: string): Promise<Snapshot | undefined>;
  policy(): Promise<string>;
  lines(
    snapshot: string,
    scope: TranscriptScope,
    key: TranscriptKey | undefined,
    reverse: boolean,
    limit: number,
    ids?: string[],
    compact?: boolean,
  ): Promise<TranscriptLine[]>;
}
/** All reads use serve views: expired snapshots and withdrawals disappear immediately. */
export class PgTranscriptCatalog implements TranscriptCatalog {
  constructor(private pool: Pool, private authority: ServingAuthority = servingAuthorityFromDatabase(pool)) {}
  async policy() {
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
  async lines(
    snapshot: string,
    scope: TranscriptScope,
    key: TranscriptKey | undefined,
    reverse: boolean,
    limit: number,
    ids?: string[],
    compact = false,
    query: (sql: string, values: unknown[]) => Promise<Pick<QueryResult, 'rows'>> = (sql, values) => readOnlyNoJitQuery(this.pool, sql, values),
  ) {
    const values: unknown[] = [snapshot],
      where = ['c.snapshot_id=$1'];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      where.push(sql.replaceAll('?', `$${values.length}`));
    };
    if (scope.demoId) add('c.demo_id=?', scope.demoId);
    if (scope.steamId) add(speakerPredicate('?', scope.sides), scope.steamId);
    if (scope.day) {
      add('c.recorded_at >= ?::timestamptz', scope.day + 'T00:00:00Z');
      add("c.recorded_at < ?::timestamptz + interval '24 hours'", scope.day + 'T00:00:00Z');
    }
    if (ids) add('c.clip_id=ANY(?::text[])', ids);
    // Each demo's recorded_at is its shared listing timestamp, not an inferred wall clock.
    // Compute order from ALL of a demo's clips in the snapshot, never only the
    // scoped (filtered speaker or day) clips: a demo's session order is the same
    // whichever scope reads it.
    //
    // On the public serving overlay serve.clips re-derives snapshot visibility
    // (revisions, release media, policy, withdrawn and blocked demos). Joined
    // directly, PostgreSQL 18 re-ran the per-demo aggregate once per scoped clip
    // (1.4 M view rows for a 1,188-clip demo, 1.3 s). Instead read the scoped
    // clips once, aggregate each of their demos once through the demo index, and
    // look the result up in one map: neither CTE carries row estimates, so a join
    // between them became a nested loop over every scoped clip and demo.
    const columns = compact
      ? 'c.clip_id,c.demo_id,c.speaker_name,c.steam_id,c.transcript,c.recorded_at,c.demo_time_ms,c.round_time_ms,c.source_ordinal,c.quality'
      : 'c.*';
    const started = `coalesce((SELECT min(d.recorded_at) FROM serve.clips d WHERE d.snapshot_id=$1 AND d.demo_id=scoped_demos.demo_id),'9999-12-31'::timestamptz)`;
    const base = `WITH scoped AS MATERIALIZED (SELECT ${columns} FROM serve.clips c WHERE ${where.join(' AND ')}), sessions AS MATERIALIZED (SELECT jsonb_object_agg(demo_id,to_char(${started} AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US')) AS by_demo FROM (SELECT DISTINCT demo_id FROM scoped) scoped_demos), ordered AS (SELECT c.*,s.by_demo->>c.demo_id AS session_order FROM scoped c CROSS JOIN sessions s)`;
    const tuple =
      '(session_order COLLATE "C",demo_id COLLATE "C",coalesce(demo_time_ms,9007199254740991),coalesce(source_ordinal,2147483647),clip_id COLLATE "C")';
    let cursor = '';
    if (key) {
      values.push(key.session, key.demo, key.time, key.ordinal, key.clip);
      const i = values.length - 4;
      cursor = `WHERE ${tuple} ${reverse ? '<' : '>'} ($${i}::text COLLATE "C",$${i + 1}::text COLLATE "C",$${i + 2}::bigint,$${i + 3}::integer,$${i + 4}::text COLLATE "C")`;
    }
    values.push(limit);
    const rows = (
      await query(
        `${base} SELECT * FROM ordered ${cursor} ORDER BY ${tuple} ${reverse ? 'DESC' : 'ASC'} LIMIT $${values.length}`,
        values,
      )
    ).rows;
    if (!rows.length) return [];
    // A semi-join on the page's distinct clip IDs lets each ID probe the clip
    // index. clip_id=ANY(...) cannot propagate through the view's clip join, so
    // the planner probed every visible revision with the whole array instead.
    const words = (
      await query(
        `SELECT ${compact ? 'clip_id,word_index,text,start_sample,end_sample,sample_rate,frame_count,alignment_status' : 'clip_id,word_index,text,start_ms,end_ms,start_sample,end_sample,sample_rate,frame_count,alignment_status,demo_time_ms,recorded_at,round_time_ms'} FROM serve.words WHERE snapshot_id=$1 AND clip_id IN (SELECT DISTINCT unnest($2::text[])) ORDER BY clip_id,word_index LIMIT 20001`,
        [snapshot, rows.map((r) => r.clip_id)],
      )
    ).rows;
    if (words.length > 20000)
      throw new HttpError(413, 'Transcript page exceeds 20000 words; use a smaller page');
    const numeric = [
      'start_ms',
      'end_ms',
      'start_sample',
      'end_sample',
      'sample_rate',
      'frame_count',
      'demo_time_ms',
      'round_time_ms',
    ];
    for (const w of words) for (const k of numeric) w[k] = w[k] == null ? null : Number(w[k]);
    return rows.map((row) => ({
      ...row,
      demo_start_sample: row.demo_start_sample == null ? null : Number(row.demo_start_sample),
      pcm_sample_rate: row.pcm_sample_rate == null ? null : Number(row.pcm_sample_rate),
      ...(compact ? {} : {
        arrival_start_sample: row.arrival_start_sample == null ? null : Number(row.arrival_start_sample),
        arrival_start_basis: row.arrival_start_basis ?? null,
      }),
      demo_time_ms: row.demo_time_ms === null ? null : Number(row.demo_time_ms),
      round_time_ms: row.round_time_ms === null ? null : Number(row.round_time_ms),
      audio_bytes: Number(row.audio_bytes),
      duration_ms: Number(row.duration_ms),
      words: words.filter((w) => w.clip_id === row.clip_id),
    }));
  }
}
export function transcriptKey(line: TranscriptLine): TranscriptKey {
  return {
    session: line.session_order,
    demo: line.demo_id,
    time: line.demo_time_ms ?? 9007199254740991,
    ordinal: line.source_ordinal ?? 2147483647,
    clip: line.clip_id,
  };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import {
  PgTranscriptCatalog,
  transcriptKey,
  type TranscriptKey,
  type TranscriptLine,
  type TranscriptScope,
} from '../src/transcript-catalog.js';

/**
 * Read-only proof that the transcript reader returns exactly what the original
 * direct serve.clips/serve.words join returned: same rows, same order, same
 * session order, same words, for demo, speaker, day, combined and hydration
 * scopes, paged forwards and backwards. The oracle below is that original SQL.
 */
const TUPLE =
  '(session_order COLLATE "C",demo_id COLLATE "C",coalesce(demo_time_ms,9007199254740991),coalesce(source_ordinal,2147483647),clip_id COLLATE "C")';
function oracleSql(where: string) {
  return `WITH sessions AS (SELECT demo_id,coalesce(min(recorded_at),'9999-12-31'::timestamptz) AS started FROM serve.clips WHERE snapshot_id=$1 GROUP BY demo_id), ordered AS (SELECT c.*,to_char(s.started AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS session_order FROM serve.clips c JOIN sessions s USING(demo_id) WHERE c.snapshot_id=$1${where}) SELECT * FROM ordered ORDER BY ${TUPLE}`;
}
const ORACLE_WORDS =
  'SELECT clip_id,word_index,text,start_ms,end_ms,start_sample,end_sample,sample_rate,frame_count,alignment_status,demo_time_ms,recorded_at,round_time_ms FROM serve.words WHERE snapshot_id=$1 AND clip_id=ANY($2::text[]) ORDER BY clip_id,word_index';
const plain = (rows: unknown[]) => JSON.parse(JSON.stringify(rows));

test(
  'PostgreSQL transcript pages equal the original direct-join reader in every scope and direction',
  { skip: !process.env.READONLY_TEST_DATABASE_URL },
  async (t) => {
    const pool = new Pool({
      connectionString: process.env.READONLY_TEST_DATABASE_URL,
      max: 2,
      // The oracle is the original slow shape; give it room on a large catalogue.
      options: '-c default_transaction_read_only=on -c statement_timeout=120000',
    });
    try {
      const catalog = new PgTranscriptCatalog(pool, { current: async () => '0' } as never);
      // Whichever servable snapshot the fixture left with the most visible clips.
      const snapshot = (await pool.query('SELECT snapshot_id::text FROM serve.clips GROUP BY snapshot_id ORDER BY count(*) DESC, snapshot_id DESC LIMIT 1'))
        .rows[0]?.snapshot_id as string | undefined;
      // CI's publisher fixture serves no clips; this comparison needs a
      // populated read-only catalogue (a replica of the serving overlay).
      if (!snapshot) return t.skip('database serves no clips');
      const one = async (sql: string) => (await pool.query(sql, [snapshot])).rows[0] ?? {};
      const demo = (await one('SELECT demo_id FROM serve.clips WHERE snapshot_id=$1 GROUP BY demo_id ORDER BY count(*) DESC, demo_id LIMIT 1')).demo_id as string | undefined;
      assert(demo, 'Fixture needs at least one clip');
      const speaker = (await one('SELECT steam_id FROM serve.clips WHERE snapshot_id=$1 AND steam_id IS NOT NULL GROUP BY steam_id ORDER BY count(DISTINCT demo_id) DESC, count(*) DESC, steam_id LIMIT 1')).steam_id as string | undefined;
      const day = (await one(`SELECT to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day FROM serve.clips WHERE snapshot_id=$1 AND recorded_at IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`)).day as string | undefined;

      async function oracle(scope: TranscriptScope) {
        const values: unknown[] = [snapshot];
        let where = '';
        if (scope.demoId) { values.push(scope.demoId); where += ` AND c.demo_id=$${values.length}`; }
        if (scope.steamId) { values.push(scope.steamId); where += ` AND c.steam_id=$${values.length}`; }
        if (scope.day) {
          values.push(scope.day + 'T00:00:00Z');
          where += ` AND c.recorded_at >= $${values.length}::timestamptz AND c.recorded_at < $${values.length}::timestamptz + interval '24 hours'`;
        }
        const rows = (await pool.query(oracleSql(where), values)).rows as TranscriptLine[];
        // Pages of 100, as the reader always fetched them: one array of every
        // clip in a large scope is the very plan this change avoids.
        const words: Record<string, unknown>[] = [];
        for (let i = 0; i < rows.length; i += 100)
          words.push(...(await pool.query(ORACLE_WORDS, [snapshot, rows.slice(i, i + 100).map((r) => r.clip_id)])).rows);
        const numeric = ['start_ms', 'end_ms', 'start_sample', 'end_sample', 'sample_rate', 'frame_count', 'demo_time_ms', 'round_time_ms'];
        for (const w of words) for (const k of numeric) w[k] = w[k] == null ? null : Number(w[k]);
        return rows.map((row) => ({
          ...row,
          demo_start_sample: row.demo_start_sample == null ? null : Number(row.demo_start_sample),
          pcm_sample_rate: row.pcm_sample_rate == null ? null : Number(row.pcm_sample_rate),
          arrival_start_sample: row.arrival_start_sample == null ? null : Number(row.arrival_start_sample),
          arrival_start_basis: row.arrival_start_basis ?? null,
          demo_time_ms: row.demo_time_ms === null ? null : Number(row.demo_time_ms),
          round_time_ms: row.round_time_ms === null ? null : Number(row.round_time_ms),
          audio_bytes: Number(row.audio_bytes),
          duration_ms: Number(row.duration_ms),
          words: words.filter((w) => w.clip_id === row.clip_id),
        }));
      }

      const scopes: TranscriptScope[] = [{ demoId: demo }];
      if (speaker) scopes.push({ steamId: speaker }, { demoId: demo, steamId: speaker });
      if (day) scopes.push({ day }, { day, demoId: demo });
      for (const scope of scopes) {
        const expected = plain(await oracle(scope));
        // One page holding a small scope, then a walk of about four pages each
        // way (pages of at most 100 lines, the size the reader serves).
        if (expected.length <= 100)
          assert.deepEqual(plain(await catalog.lines(snapshot, scope, undefined, false, expected.length + 1)), expected, JSON.stringify(Object.keys(scope)));
        const limit = Math.min(100, Math.max(3, Math.ceil(expected.length / 4)));
        const forward: TranscriptLine[] = [];
        let key: TranscriptKey | undefined;
        for (;;) {
          const page = await catalog.lines(snapshot, scope, key, false, limit);
          forward.push(...page);
          if (page.length < limit) break;
          key = transcriptKey(page.at(-1)!);
        }
        assert.deepEqual(plain(forward), expected);
        const backward: TranscriptLine[] = [];
        key = expected.length ? transcriptKey(expected.at(-1)) : undefined;
        if (key) backward.push(expected.at(-1));
        while (key) {
          const page = await catalog.lines(snapshot, scope, key, true, limit);
          backward.unshift(...page.slice().reverse());
          key = page.length < limit ? undefined : transcriptKey(page.at(-1)!);
        }
        assert.deepEqual(plain(backward), expected);
      }

      // Hydration by clip ID (screenplay and selection): the scope's rows with
      // those IDs, in the same order, compact or not.
      const demoLines = plain(await oracle({ demoId: demo }));
      const ids = demoLines.filter((_: unknown, i: number) => i % 2 === 0).map((l: TranscriptLine) => l.clip_id);
      const hydrated = demoLines.filter((l: TranscriptLine) => ids.includes(l.clip_id));
      assert.deepEqual(plain(await catalog.lines(snapshot, { demoId: demo }, undefined, false, ids.length, ids)), hydrated);
      assert.deepEqual(plain(await catalog.lines(snapshot, {}, undefined, false, ids.length, [...ids].reverse())), hydrated);
      const compact = plain(await catalog.lines(snapshot, { demoId: demo }, undefined, false, ids.length, ids, true));
      assert.deepEqual(compact.map((l: TranscriptLine) => [l.clip_id, l.session_order, l.transcript, l.words.map((w) => [w.word_index, w.text, w.start_sample])]),
        hydrated.map((l: TranscriptLine) => [l.clip_id, l.session_order, l.transcript, l.words.map((w) => [w.word_index, w.text, w.start_sample])]));
      assert.deepEqual(await catalog.lines(snapshot, { demoId: demo }, undefined, false, 5, ['no-such-clip']), []);
    } finally {
      await pool.end();
    }
  },
);

import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PgCatalog, NEWEST_ORDER, newestPredicate, type Filters, type NewestKey } from '../src/catalog.js';

/**
 * Read-only proof that newest-first keyset pages equal one explicit
 * NULLS LAST ordering, with no gaps or repeats, on whatever synthetic
 * publication the database holds.
 */
test(
  'PostgreSQL newest-first pages match NULLS LAST order and walk the newest index',
  { skip: !process.env.READONLY_TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({
      connectionString: process.env.READONLY_TEST_DATABASE_URL,
      max: 1,
      options:
        '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog',
    });
    try {
      const catalog = new PgCatalog(pool, syntheticFixtureAuthority(pool));
      const current = (await pool.query(
        'SELECT snapshot_id::text FROM serve.snapshots WHERE expires_at IS NULL',
      )).rows[0]?.snapshot_id as string | undefined;
      assert(current, 'Fixture needs a current snapshot');
      const sample = (await pool.query(
        `SELECT steam_id, min(recorded_at) AS lo, max(recorded_at) AS hi FROM serve.clips
          WHERE snapshot_id = $1 GROUP BY steam_id ORDER BY count(*) DESC LIMIT 1`,
        [current],
      )).rows[0] as { steam_id: string | null; lo: Date | null; hi: Date | null } | undefined;
      const cases: Filters[] = [{}];
      if (sample?.steam_id) cases.push({ steamId: sample.steam_id });
      if (sample?.lo && sample.hi)
        cases.push({ from: sample.lo.toISOString(), to: new Date(sample.hi.getTime() + 1).toISOString() });
      for (const filters of cases) {
        const p = newestPredicate(current, filters);
        const baseline = (await pool.query(
          `SELECT clip_id, recorded_at IS NULL AS unknown FROM serve.clips WHERE ${p.text}
            ORDER BY recorded_at DESC NULLS LAST, demo_time_ms DESC NULLS LAST, clip_id DESC`,
          p.values,
        )).rows as { clip_id: string; unknown: boolean }[];
        const expected = baseline.map((r) => r.clip_id);
        const limit = Math.max(2, Math.ceil(expected.length / 7));
        const seen: string[] = [];
        let after: NewestKey | undefined;
        for (;;) {
          const page = await catalog.newest(current, filters, after, limit);
          seen.push(...page.map((r) => r.clip.clip_id));
          assert(seen.length <= expected.length, 'paging must terminate');
          if (page.length < limit) break;
          after = page.at(-1)!.key;
        }
        assert.deepEqual(seen, expected, `newest order for ${JSON.stringify(filters)}`);

        // Small pages from cursors at the known/unknown date boundary and in
        // the tail, so -infinity and bigint-minimum keys round-trip through
        // a cursor rather than only through the final page.
        const firstUnknown = baseline.findIndex((r) => r.unknown);
        const starts = [expected.length - 200, firstUnknown - 10].filter((i) => i >= 0);
        for (const start of starts) {
          let key: NewestKey | undefined = (await pool.query(
            `SELECT to_json(coalesce(recorded_at,'-infinity'::timestamptz))#>>'{}' AS at,
                    coalesce(demo_time_ms,'-9223372036854775808'::bigint)::text AS offset, clip_id
               FROM serve.clips WHERE snapshot_id = $1 AND clip_id = $2`,
            [current, expected[start]],
          )).rows[0];
          const walked: string[] = [];
          for (let pages = 0; key && pages < 30; pages++) {
            const page = await catalog.newest(current, filters, key, 7);
            walked.push(...page.map((r) => r.clip.clip_id));
            key = page.length === 7 ? page.at(-1)!.key : undefined;
          }
          assert.deepEqual(walked, expected.slice(start + 1, start + 1 + walked.length));
          assert(walked.length > 0);
          if (start === expected.length - 200) assert.equal(start + 1 + walked.length, expected.length, 'tail walk reaches the end');
        }
      }

      // The first unfiltered page must be an index walk that stops at LIMIT.
      // A mismatch between NEWEST_* and db/029's expressions shows up here.
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ ONLY');
        await client.query('SET LOCAL enable_sort = off');
        const plan = (await client.query(
          `EXPLAIN (COSTS OFF) SELECT * FROM serve.clips WHERE snapshot_id = $1 ORDER BY ${NEWEST_ORDER} LIMIT 51`,
          [current],
        )).rows.map((r) => r['QUERY PLAN'] as string).join('\n');
        assert.match(plan, /Index Scan Backward using clips_newest/);
        assert.doesNotMatch(plan, /Sort/);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    } finally {
      await pool.end();
    }
  },
);

/**
 * Seeded proof, rolled back: unknown dates and demo times, microsecond times
 * and ties are paged four at a time, so every sentinel key crosses a cursor.
 */
test(
  'PostgreSQL newest-first cursors round-trip unknown and microsecond keys',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30000 },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, options: '-c statement_timeout=5000 -c TimeZone=UTC' });
    const client = await pool.connect();
    // PgCatalog opens its own read-only transaction for index walks; inside
    // this rolled-back fixture transaction those statements become no-ops.
    const fixture = {
      query: (sql: string, values?: unknown[]) => client.query(sql, values),
      connect: async () => ({
        query: (sql: string, values?: unknown[]) =>
          sql === 'BEGIN READ ONLY' || sql === 'COMMIT' ? { rows: [] } : client.query(sql, values),
        release() {},
      }),
    };
    try {
      await client.query('BEGIN');
      const snapshot = String((await client.query(
        'INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id',
      )).rows[0].snapshot_id);
      const steam = '76561198000000123';
      // Two sessions plus one with no known date; each has tied and unknown demo times.
      for (const [demo, at] of [
        ['newest-a', '2026-11-02T10:00:00.000001Z'], ['newest-b', '2026-11-02T10:00:00.000002Z'], ['newest-c', null],
      ] as const) {
        const revision = (await client.query(
          "INSERT INTO catalog.revisions(demo_id,valid_from,valid_to,digest,manifest) VALUES($1,$2,NULL,$1,'{}') RETURNING revision_id",
          [demo, snapshot],
        )).rows[0].revision_id;
        await client.query(
          `INSERT INTO catalog.clips(revision_id,clip_id,steam_id,speaker_name,recorded_at,demo_time_ms,source_ordinal,identity_state,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,source)
           SELECT $1,$2||'-'||n,$3,'Synthetic',$4::timestamptz,CASE WHEN n % 4 = 0 THEN NULL ELSE (n % 3) * 1000 END,n,'corroborated','Synthetic line','synthetic.wav',1000,48,repeat('a',64),'{}'
             FROM generate_series(1,9) n`,
          [revision, demo, steam, at],
        );
      }
      const catalog = new PgCatalog(fixture as never, syntheticFixtureAuthority(fixture as never));
      for (const filters of [{}, { steamId: steam }, { from: '2026-11-02T00:00:00.000Z', to: '2026-11-03T00:00:00.000Z' }] as Filters[]) {
        const p = newestPredicate(snapshot, filters);
        const expected = (await client.query(
          `SELECT clip_id FROM serve.clips WHERE ${p.text}
            ORDER BY recorded_at DESC NULLS LAST, demo_time_ms DESC NULLS LAST, clip_id DESC`,
          p.values,
        )).rows.map((r) => r.clip_id as string);
        assert.equal(expected.length, 'from' in filters ? 18 : 27);
        const seen: string[] = [];
        let after: NewestKey | undefined;
        for (;;) {
          const page = await catalog.newest(snapshot, filters, after, 4);
          seen.push(...page.map((r) => r.clip.clip_id));
          assert(seen.length <= expected.length, 'paging must terminate');
          if (page.length < 4) break;
          after = page.at(-1)!.key;
        }
        assert.deepEqual(seen, expected, `newest order for ${JSON.stringify(filters)}`);
      }
      const first = await catalog.newest(snapshot, {}, undefined, 27);
      assert.deepEqual(first[0]!.key, { at: '2026-11-02T10:00:00.000002+00:00', offset: '2000', clip_id: 'newest-b-5' });
      assert.deepEqual(first.at(-1)!.key, { at: '-infinity', offset: '-9223372036854775808', clip_id: 'newest-c-4' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await pool.end();
    }
  },
);

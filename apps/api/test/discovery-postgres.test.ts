import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PgRemixCatalog } from '../src/remix-catalog.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { PgCatalog, predicate } from '../src/catalog.js';
import { PgDiscovery } from '../src/discovery.js';
/** Read-only integration proof. Coordinator provisions current + superseded snapshots. */
test(
  'PostgreSQL current NULL-expiry and retained superseded snapshots',
  { skip: !process.env.READONLY_TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({
      connectionString: process.env.READONLY_TEST_DATABASE_URL,
      max: 1,
      options:
        '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog',
    });
    try {
      const rows = (
        await pool.query(
          'SELECT snapshot_id::text,expires_at FROM serve.snapshots ORDER BY serve.snapshots.snapshot_id DESC',
        )
      ).rows;
      const current = rows.find((r) => r.expires_at === null);
      const retained = rows.find(
        (r) => r.expires_at !== null && Date.parse(r.expires_at) > Date.now(),
      );
      assert(current, 'Fixture needs current expires_at=NULL snapshot');
      assert(retained, 'Fixture needs retained superseded snapshot');
      for (const adapter of [new PgCatalog(pool, syntheticFixtureAuthority(pool)), new PgDiscovery(pool, syntheticFixtureAuthority(pool))])
        for (const id of [current.snapshot_id, retained.snapshot_id]) {
          const found = await adapter.snapshot(id);
          assert(found, `Snapshot ${id} accepted`);
          assert(Date.parse(found.expires_at) > Date.now());
        }
      for (const adapter of [new PgCatalog(pool, syntheticFixtureAuthority(pool)), new PgRemixCatalog(pool, syntheticFixtureAuthority(pool)), new PgTranscriptCatalog(pool, syntheticFixtureAuthority(pool))]) {
        assert.equal((await adapter.snapshot())?.snapshot_id, current.snapshot_id);
      }
      assert(/^\d+$/.test(await new PgCatalog(pool, syntheticFixtureAuthority(pool)).policy()));
      // The text-search planner setting is transaction-local and must preserve
      // results from the policy-filtered view and the pooled connection state.
      const beforePlan = (await pool.query('SHOW enable_nestloop')).rows[0].enable_nestloop;
      const beforeJit = (await pool.query('SHOW jit')).rows[0].jit;
      for (const q of ['the', '-the', 'not-a-real-search-token']) {
        const filters = { q };
        const p = predicate(current.snapshot_id, filters);
        const expected = (await pool.query(
          `SELECT count(*)::integer AS count, coalesce(sum(audio_bytes),0)::float8 AS bytes FROM serve.clips WHERE ${p.text}`,
          p.values,
        )).rows[0];
        assert.deepEqual(await new PgCatalog(pool, syntheticFixtureAuthority(pool)).summary(current.snapshot_id, filters), expected);
        for (const cursor of ['', 'synthetic-cursor']) {
          const page = predicate(current.snapshot_id, filters, cursor);
          const sql = `SELECT * FROM serve.clips WHERE ${page.text} ORDER BY clip_id LIMIT 101`;
          const baseline = (await pool.query(sql, page.values)).rows;
          const catalog = new PgCatalog(pool, syntheticFixtureAuthority(pool));
          assert.deepEqual(await catalog.search(current.snapshot_id, filters, cursor, 101), baseline);
          // Published first-page parity is exercised by word-index.pg.test.ts
          // against an installed current search generation, including unknown clips.
        }
        assert.equal((await pool.query('SHOW enable_nestloop')).rows[0].enable_nestloop, beforePlan);
        assert.equal((await pool.query('SHOW jit')).rows[0].jit, beforeJit);
      }
      const discovery = new PgDiscovery(pool, syntheticFixtureAuthority(pool));
      assert(/^\d+$/.test(await discovery.policy()));
      await discovery.words(current.snapshot_id, 'speaker', '76561198000000000');
      await discovery.words(current.snapshot_id, 'demo', 'synthetic-demo');
      await discovery.words(current.snapshot_id, 'day', '2026-11-15');
      await discovery.phrases(current.snapshot_id, '76561198000000000', 'medic');
      const role = (
        await pool.query('SELECT current_user, current_setting($1) AS readonly', [
          'default_transaction_read_only',
        ])
      ).rows[0];
      assert.equal(role.readonly, 'on');
      console.log(
        `Read-only adapters verified for current ${current.snapshot_id} and superseded ${retained.snapshot_id}, role ${role.current_user}`,
      );
    } finally {
      await pool.end();
    }
  },
);

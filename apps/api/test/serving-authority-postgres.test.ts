import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { servingAuthorityFromDatabase } from '../src/serving-authority-db.js';
import { ensureSharedRoles } from './shared-roles.js';

// A deliberately small SQL mirror of the receiver's observation contract. It
// proves the real login/read-only boundary and app state machine, not receiver
// view admission, positive seals, or the complete production authority hash.
const url = process.env.AUTHORITY_TEST_DATABASE_URL;
test('actual restricted login authorizes empty denials and closes on change, expiry and grant loss',
  { skip: !url }, async () => {
    const owner = new Pool({ connectionString: url, max: 1 });
    let reader: Pool | undefined;
    try {
      assert.equal((await owner.query('SELECT current_database() AS name')).rows[0].name, 'authority_fixture');
      await ensureSharedRoles(owner, 'tf2_api');
      await owner.query(`
        ALTER ROLE tf2_api LOGIN PASSWORD 'synthetic-only';
        CREATE SCHEMA authority_fixture;
        CREATE SCHEMA serve;
        CREATE SCHEMA catalog;
        CREATE TABLE catalog.clips (clip_id text, audio_path text, audio_sha256 text, audio_bytes bigint);
        CREATE TABLE catalog.revisions (revision_id bigint, valid_to bigint);
        CREATE TABLE catalog.snapshots (snapshot_id bigint, expires_at timestamptz);
        CREATE TABLE catalog.withdrawals (clip_id text);
        CREATE TABLE catalog.excluded_speakers (steam_id text);
        CREATE TABLE authority_fixture.policy (expires_at timestamptz NOT NULL);
        INSERT INTO authority_fixture.policy VALUES (clock_timestamp() + interval '1 hour');
        CREATE TABLE authority_fixture.denials (id text PRIMARY KEY);
        CREATE VIEW serve.screenplay_current_authority AS
          WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS observed_at)
          SELECT repeat('a',64)::text AS dump_sha256,
            encode(sha256(convert_to(COALESCE((SELECT string_agg(id, ',' ORDER BY id)
              FROM authority_fixture.denials), ''), 'UTF8')), 'hex') AS authority_sha256,
            repeat('c',64)::text AS content_authority_sha256,
            1::bigint AS policy_epoch, policy.expires_at AS fresh_until, clock.observed_at
          FROM authority_fixture.policy AS policy CROSS JOIN clock
          WHERE policy.expires_at > clock.observed_at;
        GRANT USAGE ON SCHEMA serve TO tf2_api;
        GRANT SELECT ON serve.screenplay_current_authority TO tf2_api;
        CREATE VIEW serve.policy AS SELECT 1 AS epoch FROM authority_fixture.policy
          WHERE expires_at>clock_timestamp();
      `);
      await owner.query(await readFile(new URL('../../../db/028_clip_content_revision.sql', import.meta.url), 'utf8'));
      await owner.query('GRANT SELECT ON serve.clip_content_revision TO tf2_api');
      const readerUrl = new URL(url!);
      readerUrl.username = 'tf2_api';
      readerUrl.password = 'synthetic-only';
      reader = new Pool({ connectionString: readerUrl.toString(), max: 1,
        options: '-c default_transaction_read_only=on -c statement_timeout=5000' });
      const role = (await reader.query(`SELECT current_user, session_user,
        current_setting('transaction_read_only') AS readonly`)).rows[0];
      assert.deepEqual(role, { current_user: 'tf2_api', session_user: 'tf2_api', readonly: 'on' });
      await assert.rejects(reader.query('SELECT * FROM authority_fixture.denials'), /permission denied/);
      await assert.rejects(reader.query("INSERT INTO authority_fixture.denials VALUES ('x')"));
      const authority = servingAuthorityFromDatabase(reader);
      const initial = await authority.current();
      assert.match(initial, /^\d+$/);
      assert.equal(await authority.current(), initial, 'empty-denial renewal retains the incarnation');
      await assert.rejects(reader.query('SELECT * FROM catalog.clip_content_revision'), /permission denied/);
      let previous = initial;
      const mutations = [
        "INSERT INTO catalog.clips VALUES ('historical','old.wav','old',48)",
        "UPDATE catalog.clips SET audio_path='new.wav',audio_sha256='new',audio_bytes=96",
        "DELETE FROM catalog.clips", 'TRUNCATE catalog.clips',
        'INSERT INTO catalog.revisions VALUES (1,NULL)',
        'UPDATE catalog.revisions SET valid_to=2', 'DELETE FROM catalog.revisions', 'TRUNCATE catalog.revisions',
        "INSERT INTO catalog.snapshots VALUES (1,clock_timestamp()+interval '1 hour')",
        "UPDATE catalog.snapshots SET expires_at=clock_timestamp()-interval '1 second'",
        'DELETE FROM catalog.snapshots', 'TRUNCATE catalog.snapshots',
        "INSERT INTO catalog.withdrawals VALUES ('historical')", "UPDATE catalog.withdrawals SET clip_id='another'",
        'DELETE FROM catalog.withdrawals', 'TRUNCATE catalog.withdrawals',
        "INSERT INTO catalog.excluded_speakers VALUES ('synthetic')", "UPDATE catalog.excluded_speakers SET steam_id='another'",
        'DELETE FROM catalog.excluded_speakers', 'TRUNCATE catalog.excluded_speakers',
      ];
      for (const mutation of mutations) {
        await owner.query(mutation);
        const next = await authority.current();
        assert.notEqual(next, previous, mutation);
        assert.throws(() => authority.assertCurrent(previous), /changed/);
        previous = next;
      }
      await owner.query('BEGIN');
      await owner.query("INSERT INTO catalog.clips VALUES ('rolled-back','private.wav','never-committed',48)");
      assert.equal(await authority.current(), previous, 'uncommitted content is not observed');
      await owner.query('ROLLBACK');
      assert.equal(await authority.current(), previous, 'rollback preserves the committed revision');
      let stopped = false;
      const release = authority.registerStream(previous, () => { stopped = true; });
      await owner.query('TRUNCATE catalog.clips');
      await authority.current();
      assert.equal(stopped, true, 'committed content change closes an active protected stream');
      release();
      await owner.query("INSERT INTO authority_fixture.denials VALUES ('synthetic-exclusion')");
      const denied = await authority.current();
      assert.notEqual(denied, initial, 'changed effective denial rotates the incarnation');
      assert.throws(() => authority.assertCurrent(initial), /changed/);
      await owner.query("UPDATE authority_fixture.policy SET expires_at=clock_timestamp()-interval '1 second'");
      await assert.rejects(authority.current(), /unavailable/);
      await owner.query("UPDATE authority_fixture.policy SET expires_at=clock_timestamp()+interval '1 hour'");
      assert.notEqual(await authority.current(), denied, 'a lease gap never revives a prior incarnation');
      await owner.query('REVOKE SELECT ON serve.screenplay_current_authority FROM tf2_api');
      await assert.rejects(authority.current(), /permission denied/);
      await assert.rejects(servingAuthorityFromDatabase(owner).current(), /unavailable/,
        'a privileged session cannot masquerade as the serving login');
    } finally {
      await reader?.end();
      await owner.query('DROP SCHEMA IF EXISTS serve CASCADE; DROP SCHEMA IF EXISTS catalog CASCADE; DROP SCHEMA IF EXISTS authority_fixture CASCADE');
      await owner.end();
    }
  });

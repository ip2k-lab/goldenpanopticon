import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { parseExclusions, syncExclusions } from './exclusions.mjs';

const excluded = '76561197960265729';
const allowed = '76561197960265730';
const url = process.env.TEST_DATABASE_URL;
test('exclusions reject malformed and noncanonical config', () => {
  assert.deepEqual(parseExclusions('{"schema_version":1,"steam_ids":[]}'), []);
  for (const raw of [
    '',
    '{}',
    '{"schema_version":1,"steam_ids":[1]}',
    '{"schema_version":1,"steam_ids":["076561197960265729"]}',
    JSON.stringify({ schema_version: 1, steam_ids: [excluded, excluded] }),
  ])
    assert.throws(() => parseExclusions(raw));
});

test(
  'exclusions reconcile atomically across snapshots and retain source data',
  { skip: !url },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'tf2-exclusions-'));
    const configPath = path.join(root, 'config.json');
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try {
      const sid = (
        await db.query(
          'INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id',
        )
      ).rows[0].snapshot_id;
      const rid = (
        await db.query(
          "INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES('exclusion-fixture','exclusion-fixture',$1,'{}') RETURNING revision_id",
          [sid],
        )
      ).rows[0].revision_id;
      for (const [id, steam, state] of [
        ['excluded', excluded, 'corroborated'],
        ['allowed', allowed, 'corroborated'],
        ['unknown', null, 'unresolved'],
        ['conflict', null, 'conflicting'],
        ['malformed', 'bad', 'corroborated'],
      ]) {
        await db.query(
          "INSERT INTO catalog.clips(revision_id,clip_id,steam_id,identity_state,speaker_name,audio_path,duration_ms,audio_bytes,audio_sha256,source,transcript) VALUES($1,$2,$3,$4,$2,$2,10,1,$2,'{}',$2)",
          [rid, id, steam, state],
        );
        await db.query(
          "INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source) VALUES($1,$2,0,$2,'{}')",
          [rid, id],
        );
      }
      const later = (
        await db.query(
          'INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id',
        )
      ).rows[0].snapshot_id;
      const epoch = Number((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch);
      await writeFile(configPath, JSON.stringify({ schema_version: 1, steam_ids: [excluded] }));
      assert.equal((await syncExclusions({ configPath, databaseUrl: url })).changed, true);
      assert.equal(
        Number((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch),
        epoch + 2,
      );
      assert.deepEqual(
        (
          await db.query(
            'SELECT clip_id FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY clip_id',
            [sid, 'exclusion-fixture'],
          )
        ).rows.map((x) => x.clip_id),
        ['allowed'],
      );
      assert.deepEqual(
        (
          await db.query(
            'SELECT clip_id FROM serve.words WHERE snapshot_id=$1 AND clip_id=ANY($2) ORDER BY clip_id',
            [sid, ['excluded', 'allowed', 'unknown', 'conflict', 'malformed']],
          )
        ).rows.map((x) => x.clip_id),
        ['allowed'],
      );
      assert.deepEqual(
        (
          await db.query(
            'SELECT clip_id FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY clip_id',
            [later, 'exclusion-fixture'],
          )
        ).rows.map((x) => x.clip_id),
        ['allowed'],
      );
      assert.equal(
        (await db.query('SELECT count(*)::int AS n FROM catalog.clips WHERE revision_id=$1', [rid]))
          .rows[0].n,
        5,
      );
      await db.query('CREATE ROLE tf2_exclusion_test_reader');
      await db.query('GRANT USAGE ON SCHEMA serve TO tf2_exclusion_test_reader');
      await db.query('GRANT SELECT ON ALL TABLES IN SCHEMA serve TO tf2_exclusion_test_reader');
      await db.query('SET ROLE tf2_exclusion_test_reader');
      await assert.rejects(db.query('SELECT * FROM catalog.excluded_speakers'));
      assert.equal(
        (
          await db.query(
            'SELECT count(*)::int AS n FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2',
            [sid, 'exclusion-fixture'],
          )
        ).rows[0].n,
        1,
      );
      await db.query('RESET ROLE');
      await db.query('REVOKE ALL ON ALL TABLES IN SCHEMA serve FROM tf2_exclusion_test_reader');
      await db.query('REVOKE ALL ON SCHEMA serve FROM tf2_exclusion_test_reader');
      await db.query('DROP ROLE tf2_exclusion_test_reader');
      await writeFile(configPath, '{bad');
      await assert.rejects(syncExclusions({ configPath, databaseUrl: url }));
      await assert.rejects(
        syncExclusions({ configPath: configPath + '.missing', databaseUrl: url }),
      );
      assert.equal(
        (await db.query('SELECT count(*)::int AS n FROM catalog.excluded_speakers')).rows[0].n,
        1,
      );
      await writeFile(configPath, JSON.stringify({ schema_version: 1, steam_ids: [] }));
      assert.equal((await syncExclusions({ configPath, databaseUrl: url })).changed, true);
      assert.equal(
        Number((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch),
        epoch + 4,
      );
      assert.equal(
        (
          await db.query(
            'SELECT count(*)::int AS n FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2',
            [sid, 'exclusion-fixture'],
          )
        ).rows[0].n,
        5,
      );
      assert.equal((await syncExclusions({ configPath, databaseUrl: url })).changed, false);
      assert.equal(
        Number((await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch),
        epoch + 4,
      );
    } finally {
      // The test targets a disposable DB, but remove its own rows for other test files.
      await db.query('DELETE FROM catalog.excluded_speakers');
      await db.query(
        "DELETE FROM catalog.words WHERE revision_id IN (SELECT revision_id FROM catalog.revisions WHERE demo_id='exclusion-fixture')",
      );
      await db.query(
        "DELETE FROM catalog.clips WHERE revision_id IN (SELECT revision_id FROM catalog.revisions WHERE demo_id='exclusion-fixture')",
      );
      await db.query("DELETE FROM catalog.revisions WHERE demo_id='exclusion-fixture'");
      await db.end();
      await rm(root, { recursive: true, force: true });
    }
  },
);

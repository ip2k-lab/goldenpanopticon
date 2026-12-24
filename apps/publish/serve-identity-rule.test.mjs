import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

// Pins the identity rule of serve.clips and serve.words (db/005, db/006):
// while catalog.excluded_speakers is empty, clips are served whatever their
// identity evidence; once it holds any row, only clips with a corroborated,
// valid public SteamID64 that is not excluded are served. This test
// records current behaviour.
const url = process.env.TEST_DATABASE_URL;
const demo = 'identity-rule-fixture';
const kept = '76561197960265731';
const optedOut = '76561197960265732';
const unrelated = '76561197960265733';
// [clip_id, steam_id, identity_state, served while the list is non-empty and holds only `unrelated`]
const clips = [
  ['kept', kept, 'corroborated', true],
  ['opted-out', optedOut, 'corroborated', true],
  ['unresolved', null, 'unresolved', false],
  ['conflicting', null, 'conflicting', false],
  ['unresolved-candidate', kept, 'unresolved', false],
  ['no-state', kept, null, false],
  ['malformed', 'not-a-steam-id', 'corroborated', false],
  ['out-of-range', '76561197960265728', 'corroborated', false],
  ['above-range', '76561202255233024', 'corroborated', false],
];
const all = clips.map(([id]) => id).sort();

test(
  'serving identity rule depends on whether the exclusion list is empty',
  { skip: !url },
  async () => {
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    const served = async (view, sid) =>
      (
        await db.query(
          `SELECT clip_id FROM ${view} WHERE snapshot_id=$1 AND clip_id = ANY($2) ORDER BY clip_id`,
          [sid, all],
        )
      ).rows.map((row) => row.clip_id);
    try {
      assert.equal(
        (await db.query('SELECT count(*)::int AS n FROM catalog.excluded_speakers')).rows[0].n,
        0,
        'fixture needs an empty exclusion list',
      );
      const sid = (
        await db.query(
          'INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id',
        )
      ).rows[0].snapshot_id;
      const rid = (
        await db.query(
          "INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$1,$2,'{}') RETURNING revision_id",
          [demo, sid],
        )
      ).rows[0].revision_id;
      for (const [id, steam, state] of clips) {
        await db.query(
          "INSERT INTO catalog.clips(revision_id,clip_id,steam_id,identity_state,speaker_name,audio_path,duration_ms,audio_bytes,audio_sha256,source,transcript) VALUES($1,$2,$3,$4,$2,$2,10,1,$2,'{}',$2)",
          [rid, id, steam, state],
        );
        await db.query(
          "INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source) VALUES($1,$2,0,$2,'{}')",
          [rid, id],
        );
      }

      // Empty list: no identity gate, every clip and word is served.
      for (const view of ['serve.clips', 'serve.words'])
        assert.deepEqual(await served(view, sid), all, `${view} with an empty list`);

      // First exclusion, of someone with no clip here: every clip without a
      // corroborated valid SteamID64 disappears too.
      await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)', [unrelated]);
      const corroborated = clips.filter((c) => c[3]).map(([id]) => id).sort();
      for (const view of ['serve.clips', 'serve.words'])
        assert.deepEqual(await served(view, sid), corroborated, `${view} with one unrelated exclusion`);

      // Excluding a speaker with clips here removes that speaker as well.
      await db.query('INSERT INTO catalog.excluded_speakers(steam_id) VALUES($1)', [optedOut]);
      for (const view of ['serve.clips', 'serve.words'])
        assert.deepEqual(await served(view, sid), ['kept'], `${view} with the speaker excluded`);

      // Emptying the list again restores every clip.
      await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id = ANY($1)', [
        [unrelated, optedOut],
      ]);
      for (const view of ['serve.clips', 'serve.words'])
        assert.deepEqual(await served(view, sid), all, `${view} after emptying the list`);
    } finally {
      await db.query('DELETE FROM catalog.excluded_speakers WHERE steam_id = ANY($1)', [
        [unrelated, optedOut],
      ]);
      await db.query(
        'DELETE FROM catalog.words WHERE revision_id IN (SELECT revision_id FROM catalog.revisions WHERE demo_id=$1)',
        [demo],
      );
      await db.query(
        'DELETE FROM catalog.clips WHERE revision_id IN (SELECT revision_id FROM catalog.revisions WHERE demo_id=$1)',
        [demo],
      );
      await db.query('DELETE FROM catalog.revisions WHERE demo_id=$1', [demo]);
      await db.end();
    }
  },
);

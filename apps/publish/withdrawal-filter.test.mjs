import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";

const url = process.env.TEST_DATABASE_URL;
test(
  "withdrawal filter preserves migration 5 across revisions, expiry, exclusions and reader grants",
  { skip: !url },
  async () => {
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try {
      await db.query("BEGIN");
      const old = await readFile(
        new URL("../../db/005_speaker_exclusions.sql", import.meta.url),
        "utf8",
      );
      const views = old
        .slice(
          old.indexOf("CREATE OR REPLACE VIEW serve.clips"),
          old.indexOf("INSERT INTO catalog.migrations"),
        )
        .replaceAll("serve.clips", "withdrawal_baseline.clips")
        .replaceAll("serve.words", "withdrawal_baseline.words");
      await db.query("CREATE SCHEMA withdrawal_baseline; " + views);
      const snapshots = [];
      for (const expiry of [null, null, "2000-01-01T00:00:00Z"]) {
        snapshots.push(
          (
            await db.query(
              "INSERT INTO catalog.snapshots(expires_at) VALUES($1) RETURNING snapshot_id",
              [expiry],
            )
          ).rows[0].snapshot_id,
        );
      }
      const [past, current, expired] = snapshots;
      const revisions = [];
      for (const [demo, from, to, digest] of [
        ["withdrawal-probe-a", past, current, "old"],
        ["withdrawal-probe-a", current, null, "new"],
        ["withdrawal-probe-b", past, null, "other"],
      ])
        revisions.push(
          (
            await db.query(
              "INSERT INTO catalog.revisions(demo_id,digest,valid_from,valid_to,manifest) VALUES($1,$2,$3,$4,'{}') RETURNING revision_id",
              [demo, digest, from, to],
            )
          ).rows[0].revision_id,
        );
      for (const [revision, id, steam, state] of [
        [
          revisions[0],
          "withdrawal-probe-old",
          "76561198000000003",
          "corroborated",
        ],
        [
          revisions[1],
          "withdrawal-probe-new",
          "76561198000000003",
          "corroborated",
        ],
        [
          revisions[2],
          "withdrawal-probe-other",
          "76561198000000004",
          "corroborated",
        ],
        [revisions[2], "withdrawal-probe-unknown", null, "unresolved"],
        [revisions[2], "withdrawal-probe-malformed", "bad", "corroborated"],
      ]) {
        await db.query(
          "INSERT INTO catalog.clips(revision_id,clip_id,steam_id,identity_state,speaker_name,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,$2,$3,$4,'Synthetic',$2,10,1,$2,'{}')",
          [revision, id, steam, state],
        );
        await db.query(
          "INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status) VALUES($1,$2,0,'synthetic','{}',0,100,24000,100,'aligned')",
          [revision, id],
        );
      }
      const visible = async (schema, table, snapshot) =>
        (
          await db.query(
            `SELECT clip_id FROM ${schema}.${table} WHERE snapshot_id=$1 AND clip_id LIKE 'withdrawal-probe-%' ORDER BY clip_id`,
            [snapshot],
          )
        ).rows.map((r) => r.clip_id);
      const parity = async () => {
        for (const snapshot of snapshots)
          for (const table of ["clips", "words"]) {
            assert.deepEqual(
              await visible("serve", table, snapshot),
              await visible("withdrawal_baseline", table, snapshot),
            );
          }
        assert.deepEqual(await visible("serve", "clips", expired), []);
      };
      await parity();
      assert(
        (await visible("serve", "clips", past)).includes(
          "withdrawal-probe-old",
        ),
      );
      assert(
        (await visible("serve", "clips", current)).includes(
          "withdrawal-probe-new",
        ),
      );
      for (const [block, unblock] of [
        [
          "UPDATE catalog.clips SET withdrawn=true WHERE clip_id='withdrawal-probe-old'",
          "UPDATE catalog.clips SET withdrawn=false WHERE clip_id='withdrawal-probe-old'",
        ],
        [
          "INSERT INTO catalog.withdrawals(clip_id) VALUES('withdrawal-probe-old')",
          "DELETE FROM catalog.withdrawals WHERE clip_id='withdrawal-probe-old'",
        ],
      ]) {
        await db.query(block);
        await parity();
        for (const [snapshot, id] of [
          [past, "withdrawal-probe-old"],
          [current, "withdrawal-probe-new"],
        ])
          for (const table of ["clips", "words"])
            assert(!(await visible("serve", table, snapshot)).includes(id));
        await db.query(unblock);
        await parity();
      }
      await db.query(
        "INSERT INTO catalog.excluded_speakers VALUES('76561198000000003')",
      );
      await parity();
      assert.deepEqual(await visible("serve", "clips", current), [
        "withdrawal-probe-other",
      ]);
      await db.query(
        "DELETE FROM catalog.excluded_speakers WHERE steam_id='76561198000000003'",
      );
      await parity();
      await db.query(
        "CREATE ROLE withdrawal_probe_reader; GRANT USAGE ON SCHEMA serve TO withdrawal_probe_reader; GRANT SELECT ON ALL TABLES IN SCHEMA serve TO withdrawal_probe_reader; SET LOCAL ROLE withdrawal_probe_reader",
      );
      assert(
        (await visible("serve", "words", current)).includes(
          "withdrawal-probe-new",
        ),
      );
      await db.query("SAVEPOINT denied_catalog");
      await assert.rejects(
        db.query("SELECT * FROM catalog.words"),
        /permission denied/,
      );
      await db.query("ROLLBACK TO denied_catalog");
      await db.query("SAVEPOINT denied_write");
      await assert.rejects(
        db.query(
          "INSERT INTO catalog.withdrawals(clip_id) VALUES('forbidden')",
        ),
        /permission denied/,
      );
      await db.query("ROLLBACK TO denied_write");
    } finally {
      await db.query("ROLLBACK");
      await db.end();
    }
  },
);

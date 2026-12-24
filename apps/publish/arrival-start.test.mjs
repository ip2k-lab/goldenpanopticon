import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { publish, arrivalStartSample } from './publish.mjs';
import { census } from './arrival-census.mjs';

const url = process.env.TEST_DATABASE_URL;
const migration = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../db/030_arrival_start.sql');
const interval = 0.014999999664723873;

function wav(frames) {
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24000, 24);
  b.writeUInt32LE(48000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(frames * 2, 40);
  return b;
}

test('marked transmissions publish an arrival-anchored start; db/030 backfills the same value', { skip: !url }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf2-arrival-'));
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const demo = randomBytes(32).toString('hex');
  try {
    const frames = 4800;
    await writeFile(path.join(root, 'a.wav'), wav(frames));
    // The first packet arrives at tick 4167 (sample 1,500,120); the FIFO start
    // is 1,000 samples later. t2 is unmarked and keeps its exact sample clock.
    const marked = 1500120 + 1000;
    const unmarked = 1600000;
    const transmission = (id, start, extra) => ({
      id, path: 'a.wav', steam_id: '76561197960265729', identity_status: 'corroborated',
      start_ms: start / 24, end_ms: (start + frames) / 24, samples: frames, sample_rate: 24000,
      native: [{ packet_index: 0, demo_tick: 4167, frame_index: 0, sample_start: 0, frame_samples: 480 },
        { packet_index: 1, demo_tick: 4168, frame_index: 0, sample_start: 480, frame_samples: 480 }],
      ...extra,
    });
    const manifest = {
      schema_version: 2,
      audio_format: 'wav_pcm16',
      source: { sha256: demo, interval_per_tick: interval },
      transmissions: [
        transmission('t1', marked, { timing_discontinuity_before: 'missing_sequence_unknown_duration' }),
        transmission('t2', unmarked, {}),
      ],
    };
    const sha = createHash('sha256').update(await readFile(path.join(root, 'a.wav'))).digest('hex');
    const asr = manifest.transmissions.map((t) => JSON.stringify({
      schema_version: 1, status: 'ok', transmission_id: t.id, input_sha256: sha, text: 'word',
      words: [{ text: 'word', start_ms: 10, end_ms: 20 }],
    })).join('\n');
    const opts = {
      manifestPath: path.join(root, 'manifest.json'),
      asrPath: path.join(root, 'asr.jsonl'),
      mediaRoot: path.join(root, 'media'),
      databaseUrl: url,
    };
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    await writeFile(opts.asrPath, asr);
    const published = await publish(opts);
    const rows = async () => (await c.query(
      'SELECT clip_id,quality,demo_time_ms,demo_start_sample,arrival_start_sample,arrival_start_basis FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal',
      [published.snapshot_id, demo],
    )).rows;
    let [m, u] = await rows();
    assert.equal(m.quality, 'timing_uncertain_missing_sequence');
    assert.equal(m.demo_time_ms, null);
    assert.equal(m.demo_start_sample, null);
    assert.equal(m.arrival_start_sample, '1500120');
    assert.equal(m.arrival_start_basis, 'first_packet_arrival_tick');
    assert.equal(Number(m.arrival_start_sample), arrivalStartSample(manifest.transmissions[0], interval));
    // Within 250 ms of the FIFO start, as for 99.85% of marked clips on the LAN.
    assert.ok(Math.abs(marked - Number(m.arrival_start_sample)) / 24 <= 250);
    assert.equal(u.quality, null);
    assert.equal(u.demo_start_sample, String(unmarked));
    assert.equal(u.arrival_start_sample, null);
    assert.equal(u.arrival_start_basis, null);
    // The LAN census reads the same stored inputs through the publisher's function.
    const counted = await census(url, 0);
    assert.ok(counted.anchored >= 1 && counted.within_250_ms >= 1 && counted.start_before_arrival === 0, JSON.stringify(counted));

    // A clip published before db/030 has no anchor; re-running the migration
    // backfills exactly the publisher's value and leaves other clips alone.
    await c.query('UPDATE catalog.clips SET arrival_start_sample=NULL, arrival_start_basis=NULL WHERE clip_id=$1', [m.clip_id]);
    await c.query(await readFile(migration, 'utf8'));
    [m, u] = await rows();
    assert.equal(m.arrival_start_sample, '1500120');
    assert.equal(m.arrival_start_basis, 'first_packet_arrival_tick');
    assert.equal(u.arrival_start_sample, null);

    // The backfill keeps screenplay source-order seals of the touched speech
    // revision valid, and the invalidation trigger is back on afterwards. Run
    // in one transaction and rolled back: seals cannot be deleted.
    await c.query('UPDATE catalog.clips SET arrival_start_sample=NULL, arrival_start_basis=NULL WHERE clip_id=$1', [m.clip_id]);
    const body = (await readFile(migration, 'utf8')).replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
    await c.query('BEGIN');
    try {
      const extractor = randomBytes(32).toString('hex');
      await c.query('INSERT INTO catalog.screenplay_order_extractors(extractor_sha256,enabled) VALUES($1,true)', [extractor]);
      const order = (await c.query(
        "INSERT INTO catalog.screenplay_order_revisions(demo_id,packet_sha256,manifest_sha256,order_extractor_sha256,speech_revision_id,completeness) SELECT $1,$2,$2,$3,revision_id,'complete' FROM catalog.revisions WHERE demo_id=$1 AND valid_to IS NULL RETURNING order_revision_id",
        [demo, randomBytes(32).toString('hex'), extractor],
      )).rows[0].order_revision_id;
      await c.query("INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES($1,0,encode(sha256(''::bytea),'hex'))", [order]);
      const sealValid = async () => (await c.query('SELECT valid FROM catalog.screenplay_order_seals WHERE order_revision_id=$1', [order])).rows[0].valid;
      await c.query(body);
      assert.equal((await c.query('SELECT arrival_start_sample FROM catalog.clips WHERE clip_id=$1', [m.clip_id])).rows[0].arrival_start_sample, '1500120');
      assert.equal(await sealValid(), true, 'db/030 must not invalidate source-order seals');
      // A rerun with nothing to change touches no row.
      const rerun = await c.query(body);
      assert.equal(rerun.find((r) => r.command === 'UPDATE').rowCount, 0);
      // Any other clip update still invalidates the seal.
      await c.query("UPDATE catalog.clips SET transcript=transcript||'' WHERE clip_id=$1", [m.clip_id]);
      assert.equal(await sealValid(), false, 'the invalidation trigger is enabled again');
    } finally {
      await c.query('ROLLBACK');
    }
    [m] = await rows();
    assert.equal(m.arrival_start_sample, null);
    await c.query(await readFile(migration, 'utf8'));

    // Stored inputs the publisher would not have had keep NULL.
    await c.query(
      "UPDATE catalog.clips SET arrival_start_sample=NULL, arrival_start_basis=NULL, source=jsonb_set(source,'{transmission,native}','null') WHERE clip_id=$1",
      [m.clip_id],
    );
    await c.query(await readFile(migration, 'utf8'));
    [m] = await rows();
    assert.equal(m.arrival_start_sample, null);

    // An anchor never sits beside an exact clock.
    await assert.rejects(
      c.query("UPDATE catalog.clips SET arrival_start_sample=1, arrival_start_basis='first_packet_arrival_tick' WHERE clip_id=$1", [u.clip_id]),
      /clips_arrival_start/,
    );
    for (const set of ["arrival_start_sample=1, arrival_start_basis='other'", 'arrival_start_sample=1, arrival_start_basis=NULL',
      "arrival_start_sample=NULL, arrival_start_basis='first_packet_arrival_tick'", "arrival_start_sample=-1, arrival_start_basis='first_packet_arrival_tick'",
      "arrival_start_sample=1, arrival_start_basis='first_packet_arrival_tick', quality=NULL"])
      await assert.rejects(c.query(`UPDATE catalog.clips SET ${set} WHERE clip_id=$1`, [m.clip_id]), /clips_arrival_start/, set);

    // A malformed first packet fails the whole publication.
    manifest.transmissions[0].native[0].demo_tick = -1;
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    await assert.rejects(publish(opts), /invalid transmission native packets/);
  } finally {
    await c.query(
      'DELETE FROM catalog.words WHERE revision_id IN (SELECT revision_id FROM catalog.revisions WHERE demo_id=$1)',
      [demo],
    );
    await c.query(
      'DELETE FROM catalog.clips WHERE revision_id IN (SELECT revision_id FROM catalog.revisions WHERE demo_id=$1)',
      [demo],
    );
    await c.query('DELETE FROM catalog.revisions WHERE demo_id=$1', [demo]);
    await c.end();
    await rm(root, { recursive: true, force: true });
  }
});

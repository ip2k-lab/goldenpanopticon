import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { publish } from './publish.mjs';
const url = process.env.TEST_DATABASE_URL;
test('publication is atomic, idempotent, verifiable and read-only', { skip: !url }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf2-catalog-'));
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const wav = Buffer.from('synthetic audio');
    const digest = createHash('sha256').update(wav).digest('hex');
    await writeFile(path.join(root, 't.wav'), wav);
    const m = {
      schema_version: 2,
      audio_format: 'wav_pcm16',
      source: { sha256: randomBytes(32).toString('hex') },
      transmissions: [
        { id: 't000001', path: 't.wav', handle: 'synthetic', start_ms: 0, end_ms: 1000 },
      ],
    };
    await writeFile(path.join(root, 'manifest.json'), JSON.stringify(m));
    const a = {
      schema_version: 1,
      status: 'ok',
      transmission_id: 't000001',
      input_sha256: digest,
      text: 'hello',
      words: [{ text: 'hello', start_ms: 0, end_ms: 500 }],
    };
    await writeFile(path.join(root, 'asr.jsonl'), JSON.stringify(a) + '\n');
    const opts = {
      manifestPath: path.join(root, 'manifest.json'),
      asrPath: path.join(root, 'asr.jsonl'),
      mediaRoot: path.join(root, 'media'),
      databaseUrl: url,
    };
    const results = await Promise.all([publish(opts), publish(opts)]);
    assert.equal(results.filter((x) => x.unchanged).length, 1);
    assert.deepEqual(await readFile(path.join(root, 'media', digest + '.wav')), wav);
    let rows = await c.query('SELECT * FROM serve.clips');
    assert.equal(rows.rowCount, 1);
    const first = rows.rows[0].snapshot_id;
    a.text = 'changed';
    await writeFile(opts.asrPath, JSON.stringify(a));
    await publish(opts);
    rows = await c.query('SELECT * FROM serve.clips ORDER BY snapshot_id');
    assert.equal(rows.rowCount, 2);
    assert.equal(rows.rows[0].snapshot_id, first);
    assert.equal(rows.rows[0].transcript, 'hello');
    await c.query('CREATE ROLE tf2_test_reader');
    await c.query('GRANT USAGE ON SCHEMA serve TO tf2_test_reader');
    await c.query('GRANT SELECT ON ALL TABLES IN SCHEMA serve TO tf2_test_reader');
    await c.query('SET ROLE tf2_test_reader');
    await assert.rejects(c.query('DELETE FROM serve.clips'));
    await assert.rejects(c.query('SELECT * FROM catalog.clips'));
    await c.query('RESET ROLE');
    await c.query('INSERT INTO catalog.withdrawals(clip_id) VALUES($1)', [rows.rows[0].clip_id]);
    assert.equal((await c.query('SELECT * FROM serve.clips')).rowCount, 0);
    await c.query('REVOKE ALL ON ALL TABLES IN SCHEMA serve FROM tf2_test_reader');
    await c.query('REVOKE ALL ON SCHEMA serve FROM tf2_test_reader');
    await c.query('DROP ROLE tf2_test_reader');
  } finally {
    await c.end();
    await rm(root, { recursive: true, force: true });
  }
});

test('timeline preserves overlaps, unknowns and snapshot expiry', { skip: !url }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf2-timeline-'));
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const wav = Buffer.alloc(44 + 16812 * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(24000, 24);
    wav.writeUInt32LE(48000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(33624, 40);
    const sha = createHash('sha256').update(wav).digest('hex');
    await writeFile(path.join(root, 'a.wav'), wav);
    const demo = randomBytes(32).toString('hex');
    const manifest = {
      schema_version: 2,
      audio_format: 'wav_pcm16',
      source: { sha256: demo, session_at: '2024-01-01T00:00:00Z', map: 'synthetic' },
      speakers: [{ steam_id: '42', first_seen_handle: 'first', aliases: ['first', 'later'] }],
      round_intervals: [
        { ordinal: 1, start_ms: 1000, end_ms: 2000, start_kind: 'round_active' },
        { ordinal: 2, start_ms: 2000, end_ms: 3000, start_kind: 'missing_start_demo_origin' },
      ],
      transmissions: [
        {
          id: 't1',
          path: 'a.wav',
          handle: 'later',
          steam_id: '42',
          start_ms: 1500.0416666666667,
          end_ms: 2200.5416666666665,
          samples: 16812,
          sample_rate: 24000,
        },
        { id: 't2', path: 'a.wav', start_ms: 1600, end_ms: 1700 },
      ],
    };
    const predictions = manifest.transmissions.map((t) => ({
      schema_version: 1,
      status: 'ok',
      transmission_id: t.id,
      input_sha256: sha,
      text: 'word',
      words: [{ text: 'word', start_ms: 60, end_ms: 80 }],
    }));
    Object.assign(predictions[0], { sample_rate: 24000, frame_count: 16812 });
    Object.assign(predictions[0].words[0], {
      start_sample: 1200,
      end_sample: 1800,
      alignment_status: 'aligned',
      alignment_method: 'synthetic',
      alignment_revision: 'fixture@1',
      alignment_confidence: -0.2,
    });
    const opts = {
      manifestPath: path.join(root, 'manifest.json'),
      asrPath: path.join(root, 'asr.jsonl'),
      mediaRoot: path.join(root, 'media'),
      databaseUrl: url,
    };
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    await writeFile(opts.asrPath, predictions.map(JSON.stringify).join('\n'));
    predictions[0].words.push({ text: 'end', start_ms: 700, end_ms: 701 });
    await writeFile(opts.asrPath, predictions.map(JSON.stringify).join('\n'));
    const first = await publish(opts);
    let clips = (
      await c.query(
        'SELECT * FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal',
        [first.snapshot_id, demo],
      )
    ).rows;
    assert.equal(clips.length, 2);
    assert.equal(clips[0].round_time_ms, '500');
    assert.equal(clips[0].demo_start_sample, '36001');
    assert.equal(clips[0].duration_ms, '701');
    assert.equal(clips[1].round_time_ms, '600');
    assert.equal(clips[0].speaker_first_seen_handle, 'first');
    assert.equal(clips[0].recorded_at.toISOString(), '2024-01-01T00:00:00.000Z');
    const word = (
      await c.query(
        'SELECT * FROM serve.words WHERE snapshot_id=$1 AND clip_id=$2 ORDER BY word_index',
        [first.snapshot_id, clips[0].clip_id],
      )
    ).rows[0];
    assert.equal(word.demo_time_ms, '1550');
    assert.equal(word.start_sample, '1200');
    assert.equal(word.alignment_status, 'aligned');
    assert.equal(word.frame_count, '16812');
    assert.equal(word.round_time_ms, '550');
    assert.equal(word.demo_end_time_ms, '1575');
    assert.equal(word.round_end_time_ms, '575');
    assert.equal(word.time_basis, 'aligned_pcm_samples');
    const oldClipId = clips[0].clip_id;
    // A gap affects only the extractor-marked speaker stream. Relative PCM
    // boundaries remain usable while legacy clients receive no absolute clock.
    manifest.transmissions[0].timing_discontinuity_before = 'missing_sequence_unknown_duration';
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    const gap = await publish(opts);
    const gapClips = (await c.query('SELECT * FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal', [gap.snapshot_id, demo])).rows;
    assert.equal(gapClips[0].quality, 'timing_uncertain_missing_sequence');
    for (const field of ['demo_time_ms', 'demo_start_sample', 'round_time_ms', 'round_number', 'recorded_at', 'recorded_at_basis']) assert.equal(gapClips[0][field], null, field);
    assert.equal(gapClips[1].demo_time_ms, '1600');
    const gapWord = (await c.query('SELECT * FROM serve.words WHERE snapshot_id=$1 AND clip_id=$2 ORDER BY word_index', [gap.snapshot_id, gapClips[0].clip_id])).rows[0];
    assert.equal(gapWord.start_sample, '1200');
    assert.equal(gapWord.end_sample, '1800');
    assert.equal(gapWord.time_basis, 'aligned_pcm_relative_only');
    for (const field of ['demo_time_ms', 'demo_end_time_ms', 'round_time_ms', 'round_end_time_ms', 'recorded_at']) assert.equal(gapWord[field], null, field);
    manifest.transmissions[0].timing_discontinuity_before = 'sequence_order_ambiguous';
    manifest.transmissions[0].timing_discontinuity_causes = ['missing_sequence_unknown_duration', 'sequence_order_ambiguous'];
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    const ambiguous = await publish(opts);
    const ambiguousClips = (await c.query('SELECT * FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal', [ambiguous.snapshot_id, demo])).rows;
    assert.equal(ambiguousClips[0].quality, 'timing_uncertain_sequence_order');
    for (const field of ['demo_time_ms', 'demo_start_sample', 'round_time_ms', 'round_number', 'recorded_at', 'recorded_at_basis']) assert.equal(ambiguousClips[0][field], null, field);
    assert.equal(ambiguousClips[1].demo_time_ms, '1600');
    const ambiguousWord = (await c.query('SELECT * FROM serve.words WHERE snapshot_id=$1 AND clip_id=$2 ORDER BY word_index', [ambiguous.snapshot_id, ambiguousClips[0].clip_id])).rows[0];
    assert.equal(ambiguousWord.start_sample, '1200');
    assert.equal(ambiguousWord.end_sample, '1800');
    assert.equal(ambiguousWord.time_basis, 'aligned_pcm_relative_only');
    for (const field of ['demo_time_ms', 'demo_end_time_ms', 'round_time_ms', 'round_end_time_ms', 'recorded_at']) assert.equal(ambiguousWord[field], null, field);
    // An incomplete transfer must not select a partial revision or change withdrawals.
    const beforeFailure = (await c.query('SELECT count(*)::int AS n FROM catalog.snapshots')).rows[0].n;
    const withdrawalsBefore = (await c.query('SELECT count(*)::int AS n FROM catalog.withdrawals')).rows[0].n;
    await rm(path.join(root, 'a.wav'));
    await assert.rejects(publish(opts));
    await writeFile(path.join(root, 'a.wav'), wav.subarray(0, 48));
    await assert.rejects(publish(opts));
    await writeFile(path.join(root, 'a.wav'), wav);
    await writeFile(opts.asrPath, '');
    await assert.rejects(publish(opts), /missing matching ASR/);
    await writeFile(opts.asrPath, predictions.map(JSON.stringify).join('\n'));
    assert.equal((await c.query('SELECT count(*)::int AS n FROM catalog.snapshots')).rows[0].n, beforeFailure);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM catalog.withdrawals')).rows[0].n, withdrawalsBefore);
    assert.equal((await c.query('SELECT quality FROM serve.clips WHERE snapshot_id=$1 AND clip_id=$2', [ambiguous.snapshot_id, ambiguousClips[0].clip_id])).rows[0].quality, 'timing_uncertain_sequence_order');
    delete manifest.transmissions[0].timing_discontinuity_causes;
    manifest.transmissions[0].timing_discontinuity_before = 'unrecognized';
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    await assert.rejects(publish(opts), /unknown transmission timing discontinuity/);
    delete manifest.transmissions[0].timing_discontinuity_before;
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    assert.equal(word.recorded_at, null);
    assert.equal(clips[0].recorded_at_basis, 'source.session_at_listing');
    await c.query(
      "UPDATE catalog.snapshots SET created_at=now()-interval '31 days' WHERE snapshot_id=$1",
      [first.snapshot_id],
    );
    assert.equal(
      (await c.query('SELECT 1 FROM serve.snapshots WHERE snapshot_id=$1', [first.snapshot_id]))
        .rowCount,
      1,
    );
    predictions[0].words[0].end_sample = 16813;
    await writeFile(opts.asrPath, predictions.map(JSON.stringify).join('\n'));
    await assert.rejects(publish(opts), /invalid aligned word/);
    predictions[0].words[0].end_sample = 1800;
    await writeFile(opts.asrPath, predictions.map(JSON.stringify).join('\n'));
    delete manifest.source.session_at;
    manifest.transmissions[0].id = 't3';
    predictions[0].transmission_id = 't3';
    await writeFile(opts.asrPath, predictions.map(JSON.stringify).join('\n'));
    manifest.transmissions[0].start_ms = 2100;
    manifest.transmissions[0].end_ms = 2800.5;
    await writeFile(opts.manifestPath, JSON.stringify(manifest));
    const second = await publish(opts);
    clips = (
      await c.query(
        'SELECT * FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal',
        [second.snapshot_id, demo],
      )
    ).rows;
    assert.equal(clips[0].recorded_at, null);
    assert.equal(clips[0].round_time_ms, null);
    assert.notEqual(clips[0].clip_id, oldClipId);
    await c.query('INSERT INTO catalog.withdrawals(clip_id) VALUES($1)', [oldClipId]);
    assert.equal((await c.query('SELECT 1 FROM serve.clips WHERE demo_id=$1', [demo])).rowCount, 0);
    assert.equal(
      (
        await c.query('SELECT 1 FROM serve.words WHERE clip_id=ANY($1)', [
          [oldClipId, clips[0].clip_id],
        ])
      ).rowCount,
      0,
    );
    assert.notEqual(
      (
        await c.query('SELECT expires_at FROM catalog.snapshots WHERE snapshot_id=$1', [
          first.snapshot_id,
        ])
      ).rows[0].expires_at,
      null,
    );
    await c.query(
      "UPDATE catalog.snapshots SET expires_at=now()-interval '1 second' WHERE snapshot_id=$1",
      [first.snapshot_id],
    );
    assert.equal(
      (await c.query('SELECT 1 FROM serve.snapshots WHERE snapshot_id=$1', [first.snapshot_id]))
        .rowCount,
      0,
    );
    assert.equal(
      (await c.query('SELECT 1 FROM serve.snapshots WHERE snapshot_id=$1', [second.snapshot_id]))
        .rowCount,
      1,
    );
  } finally {
    await c.end();
    await rm(root, { recursive: true, force: true });
  }
});

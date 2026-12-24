import { readFile, realpath, mkdir, copyFile, stat, link, unlink, open } from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function digest(file) {
  const h = createHash('sha256');
  for await (const bytes of createReadStream(file)) h.update(bytes);
  return h.digest('hex');
}
async function safe(root, relative) {
  if (
    typeof relative !== 'string' ||
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).includes('..')
  )
    throw Error('unsafe input path');
  const base = await realpath(root);
  const file = await realpath(path.join(base, relative));
  if (!file.startsWith(base + path.sep)) throw Error('input path escapes root');
  return file;
}
async function install(source, root) {
  const sha = await digest(source);
  const size = (await stat(source)).size;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const destination = path.join(root, sha + '.wav');
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    if ((await digest(temporary)) !== sha) throw Error('source changed while copying');
    try {
      await link(temporary, destination);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
  if ((await stat(destination)).size !== size || (await digest(destination)) !== sha)
    throw Error('media verification failed');
  return { sha, size, key: sha + '.wav' };
}

// Read only RIFF headers; alignment is usable only against the actual PCM frames.
async function pcmInfo(file) {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const head = Buffer.alloc(12);
    if (
      (await handle.read(head, 0, 12, 0)).bytesRead !== 12 ||
      head.toString('ascii', 0, 4) !== 'RIFF' ||
      head.toString('ascii', 8, 12) !== 'WAVE'
    )
      throw Error('invalid PCM WAV');
    let format, dataSize;
    for (let pos = 12; pos + 8 <= size; ) {
      const chunk = Buffer.alloc(8);
      await handle.read(chunk, 0, 8, pos);
      const length = chunk.readUInt32LE(4);
      if (pos + 8 + length > size) throw Error('truncated WAV chunk');
      if (chunk.toString('ascii', 0, 4) === 'fmt ') {
        if (length < 16) throw Error('invalid WAV format');
        const fmt = Buffer.alloc(16);
        await handle.read(fmt, 0, 16, pos + 8);
        format = {
          encoding: fmt.readUInt16LE(0),
          channels: fmt.readUInt16LE(2),
          sampleRate: fmt.readUInt32LE(4),
          blockAlign: fmt.readUInt16LE(12),
          bits: fmt.readUInt16LE(14),
        };
      } else if (chunk.toString('ascii', 0, 4) === 'data') dataSize = length;
      pos += 8 + length + (length % 2);
    }
    if (
      !format ||
      format.encoding !== 1 ||
      format.channels !== 1 ||
      format.bits !== 16 ||
      format.blockAlign !== 2 ||
      !format.sampleRate ||
      dataSize == null ||
      dataSize % format.blockAlign
    )
      throw Error('unsupported PCM WAV');
    return { sampleRate: format.sampleRate, frameCount: dataSize / format.blockAlign };
  } finally {
    await handle.close();
  }
}

// This marker is propagated by the extractor along the affected speaker stream.
// The tick/FIFO position after a gap has not established a reanchor.
export function hasUnknownGap(transmission) {
  const marker = transmission.timing_discontinuity_before;
  const known = ['missing_sequence_unknown_duration', 'sequence_order_ambiguous'];
  if (marker != null && !known.includes(marker))
    throw Error('unknown transmission timing discontinuity');
  const causes = transmission.timing_discontinuity_causes;
  if (causes !== undefined &&
      (!Array.isArray(causes) || causes.length === 0 ||
       causes.some((cause) => !known.includes(cause)) || new Set(causes).size !== causes.length ||
       !causes.includes(marker) ||
       (causes.includes('sequence_order_ambiguous') && marker !== 'sequence_order_ambiguous')))
    throw Error('invalid transmission timing discontinuity causes');
  return marker != null;
}

// A start for a marked transmission, anchored on its first voice packet's
// arrival: the extractor's own arrival formula (extractor/src/lib.rs), on the
// clip's demo sample axis, before the per-speaker FIFO. NULL when the manifest predates `native` or the tick interval;
// malformed values fail the publication. db/030 backfills the same formula.
export function arrivalStartSample(transmission, intervalPerTick) {
  const native = transmission.native;
  const rate = transmission.sample_rate;
  if (native == null || intervalPerTick == null || rate == null) return null;
  if (!Number.isFinite(intervalPerTick) || intervalPerTick <= 0)
    throw Error('invalid source interval_per_tick');
  const tick = Array.isArray(native) ? native[0]?.demo_tick : undefined;
  if (!Number.isSafeInteger(tick) || tick < 0 || tick > 0xffffffff)
    throw Error('invalid transmission native packets');
  const sample = Math.floor(tick * intervalPerTick * rate + 0.5);
  if (!Number.isSafeInteger(sample)) throw Error('invalid transmission arrival start');
  return sample;
}

// session_at is a listing timestamp, not a demonstrated wall-clock recording time.
function timeline(manifest, transmission, offset = 0) {
  if (hasUnknownGap(transmission)) return { demoTime: null, recordedAt: null,
    recordedAtBasis: null, roundNumber: null, roundTime: null, roundBasis: null };
  const demoTime = transmission.start_ms + offset;
  const sourceDate = manifest.source.session_at;
  const date =
    typeof sourceDate === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(sourceDate)
      ? Date.parse(sourceDate)
      : NaN;
  const recordedAt = Number.isFinite(date) ? new Date(date).toISOString() : null;
  const round = (manifest.round_intervals ?? []).find(
    (r) =>
      Number.isFinite(r.start_ms) &&
      Number.isFinite(r.end_ms) &&
      r.start_kind !== 'missing_start_demo_origin' &&
      demoTime >= r.start_ms &&
      demoTime < r.end_ms,
  );
  return {
    demoTime: Math.round(demoTime),
    recordedAt,
    recordedAtBasis: recordedAt ? 'source.session_at_listing' : null,
    roundNumber: round?.ordinal ?? null,
    roundTime: round ? Math.round(demoTime - round.start_ms) : null,
    roundBasis: round ? `round_intervals.${round.start_kind}` : null,
  };
}

export async function publish({
  manifestPath,
  asrPath,
  mediaRoot,
  databaseUrl,
  retentionDays = 30,
}) {
  if (!databaseUrl || !Number.isFinite(retentionDays) || retentionDays <= 0)
    throw Error('database URL and positive retention required');
  const raw = await readFile(manifestPath);
  const manifest = JSON.parse(raw);
  if (
    manifest.schema_version !== 2 ||
    manifest.audio_format !== 'wav_pcm16' ||
    !/^[a-f0-9]{64}$/.test(manifest.source?.sha256) ||
    !Array.isArray(manifest.transmissions)
  )
    throw Error('invalid manifest');
  const lines = (await readFile(asrPath, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const ready = [];
  const ids = new Set();
  for (const [ordinal, t] of manifest.transmissions.entries()) {
    const unknownGap = hasUnknownGap(t);
    if (
      !/^t[0-9]+$/.test(t.id) ||
      t.id.length > 70 ||
      ids.has(t.id) ||
      !Number.isFinite(t.start_ms) ||
      !Number.isFinite(t.end_ms) ||
      t.start_ms < 0 ||
      t.end_ms < t.start_ms
    )
      throw Error('invalid transmission');
    ids.add(t.id);
    const sourcePath = await safe(path.dirname(manifestPath), t.path);
    const media = await install(sourcePath, mediaRoot);
    let pcm = null,
      demoStartSample = null;
    if (t.samples != null || t.sample_rate != null) {
      if (
        !Number.isSafeInteger(t.samples) ||
        t.samples < 0 ||
        !Number.isSafeInteger(t.sample_rate) ||
        t.sample_rate <= 0
      )
        throw Error('invalid transmission sample counts');
      pcm = await pcmInfo(path.join(mediaRoot, media.key));
      if (pcm.sampleRate !== t.sample_rate || pcm.frameCount !== t.samples)
        throw Error('transmission PCM mismatch');
      demoStartSample = Math.round((t.start_ms * t.sample_rate) / 1000);
      if (
        !Number.isSafeInteger(demoStartSample) ||
        Math.abs((demoStartSample * 1000) / t.sample_rate - t.start_ms) > 0.000001 ||
        Math.abs(((demoStartSample + t.samples) * 1000) / t.sample_rate - t.end_ms) > 0.000001
      )
        throw Error('transmission sample clock mismatch');
    }
    const durationMs = Math.round(
      pcm ? (pcm.frameCount * 1000) / pcm.sampleRate : t.end_ms - t.start_ms,
    );
    const asr = lines
      .filter(
        (x) =>
          x.schema_version === 1 &&
          x.status === 'ok' &&
          x.transmission_id === t.id &&
          x.input_sha256 === media.sha,
      )
      .at(-1);
    if (!asr || typeof asr.text !== 'string' || !Array.isArray(asr.words))
      throw Error('missing matching ASR');
    for (const w of asr.words)
      if (
        typeof w.text !== 'string' ||
        !Number.isSafeInteger(w.start_ms) ||
        !Number.isSafeInteger(w.end_ms) ||
        w.start_ms < 0 ||
        w.end_ms < w.start_ms ||
        w.end_ms > durationMs
      )
        throw Error('invalid ASR word');
    if (asr.words.some((w) => w.alignment_status === 'aligned')) {
      pcm ??= await pcmInfo(path.join(mediaRoot, media.key));
      if (pcm.sampleRate !== asr.sample_rate || pcm.frameCount !== asr.frame_count)
        throw Error('alignment PCM mismatch');
    }
    for (const w of asr.words) {
      if (
        w.alignment_status === 'aligned' &&
        (!Number.isSafeInteger(asr.sample_rate) ||
          asr.sample_rate <= 0 ||
          !Number.isSafeInteger(asr.frame_count) ||
          asr.frame_count <= 0 ||
          !Number.isSafeInteger(w.start_sample) ||
          !Number.isSafeInteger(w.end_sample) ||
          w.start_sample < 0 ||
          w.start_sample >= w.end_sample ||
          w.end_sample > asr.frame_count ||
          typeof w.alignment_method !== 'string' ||
          !w.alignment_method ||
          typeof w.alignment_revision !== 'string' ||
          !w.alignment_revision ||
          !Number.isFinite(w.alignment_confidence))
      )
        throw Error('invalid aligned word');
      if (
        w.alignment_status != null &&
        !['aligned', 'unalignable', 'unsupported', 'error'].includes(w.alignment_status)
      )
        throw Error('invalid alignment status');
    }
    const arrivalStart = unknownGap && pcm
      ? arrivalStartSample(t, manifest.source.interval_per_tick)
      : null;
    ready.push({ t, media, asr, ordinal, pcm, demoStartSample, durationMs, unknownGap, arrivalStart });
  }
  const revision = hash(
    JSON.stringify({ manifest: hash(raw), asr: ready.map((x) => [x.t.id, x.media.sha, x.asr]) }),
  );
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    const old = await client.query(
      'SELECT valid_to FROM catalog.revisions WHERE demo_id=$1 AND digest=$2',
      [manifest.source.sha256, revision],
    );
    if (old.rowCount) {
      if (old.rows[0].valid_to !== null) throw Error('historical revision cannot be republished');
      await client.query('COMMIT');
      return { unchanged: true };
    }
    await client.query(
      "UPDATE catalog.snapshots SET expires_at=now()+$1 * interval '1 day' WHERE expires_at IS NULL",
      [retentionDays],
    );
    const snapshot = await client.query(
      'INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id',
    );
    const sid = snapshot.rows[0].snapshot_id;
    await client.query(
      'UPDATE catalog.revisions SET valid_to=$1 WHERE demo_id=$2 AND valid_to IS NULL',
      [sid, manifest.source.sha256],
    );
    const result = await client.query(
      'INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4) RETURNING revision_id',
      [manifest.source.sha256, revision, sid, manifest],
    );
    const rid = result.rows[0].revision_id;
    for (const { t, media, asr, ordinal, pcm, demoStartSample, durationMs, unknownGap, arrivalStart } of ready) {
      const id = manifest.source.sha256 + '_' + revision + '_' + t.id;
      const clock = timeline(manifest, t);
      const speaker = (manifest.speakers ?? []).find(
        (s) => s.steam_id && s.steam_id === t.steam_id,
      );
      await client.query(
        'INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,recorded_at,recorded_at_basis,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,demo_time_ms,identity_state,source,source_ordinal,map,round_number,round_time_ms,round_time_basis,speaker_first_seen_handle,speaker_first_seen_steam_id,demo_start_sample,pcm_sample_rate,pcm_frame_count,quality,arrival_start_sample,arrival_start_basis) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)',
        [
          rid,
          id,
          t.handle ?? null,
          t.steam_id ?? null,
          clock.recordedAt,
          clock.recordedAtBasis,
          asr.text,
          media.key,
          durationMs,
          media.size,
          media.sha,
          clock.demoTime,
          t.identity_status ?? null,
          { transmission: t, asr },
          ordinal,
          manifest.source.map ?? null,
          clock.roundNumber,
          clock.roundTime,
          clock.roundBasis,
          speaker?.first_seen_handle ?? null,
          speaker?.steam_id ?? null,
          unknownGap ? null : demoStartSample,
          pcm?.sampleRate ?? null,
          pcm?.frameCount ?? null,
          unknownGap ? (t.timing_discontinuity_before === 'sequence_order_ambiguous'
            ? 'timing_uncertain_sequence_order' : 'timing_uncertain_missing_sequence') : null,
          arrivalStart,
          arrivalStart === null ? null : 'first_packet_arrival_tick',
        ],
      );
      for (const [i, w] of asr.words.entries()) {
        const sampleClock = w.alignment_status === 'aligned' && demoStartSample !== null;
        const startOffset = sampleClock ? (w.start_sample * 1000) / pcm.sampleRate : w.start_ms;
        const endOffset = sampleClock ? (w.end_sample * 1000) / pcm.sampleRate : w.end_ms;
        const wordClock = timeline(manifest, t, startOffset);
        const endClock = timeline(manifest, t, endOffset);
        // An end at or beyond another round does not inherit that round's clock.
        const roundEnd =
          wordClock.roundNumber !== null && wordClock.roundNumber === endClock.roundNumber
            ? endClock.roundTime
            : null;
        const timeBasis = unknownGap
          ? (sampleClock ? 'aligned_pcm_relative_only' : 'asr_relative_only')
          : (sampleClock ? 'aligned_pcm_samples' : 'asr_estimate_ms');
        await client.query(
          'INSERT INTO catalog.words(revision_id,clip_id,word_index,text,start_ms,end_ms,source,demo_time_ms,recorded_at,recorded_at_basis,round_time_ms,round_time_basis,start_sample,end_sample,sample_rate,frame_count,alignment_status,alignment_method,alignment_revision,alignment_confidence,demo_end_time_ms,round_end_time_ms,time_basis) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)',
          [
            rid,
            id,
            i,
            w.text,
            w.start_ms,
            w.end_ms,
            w,
            wordClock.demoTime,
            null,
            null,
            wordClock.roundTime,
            wordClock.roundBasis,
            w.alignment_status === 'aligned' ? w.start_sample : null,
            w.alignment_status === 'aligned' ? w.end_sample : null,
            asr.sample_rate ?? null,
            asr.frame_count ?? null,
            w.alignment_status ?? null,
            w.alignment_method ?? null,
            w.alignment_revision ?? null,
            w.alignment_confidence ?? null,
            endClock.demoTime,
            roundEnd,
            timeBasis,
          ],
        );
      }
    }
    await client.query('COMMIT');
    return { snapshot_id: sid, clips: ready.length };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [manifestPath, asrPath, mediaRoot] = process.argv.slice(2);
  if (!manifestPath || !asrPath || !mediaRoot) {
    console.error('usage: node publish.mjs MANIFEST ASR_JSONL MEDIA_DIR');
    process.exitCode = 2;
  } else
    publish({ manifestPath, asrPath, mediaRoot, databaseUrl: process.env.DATABASE_URL })
      .then((x) => console.log(JSON.stringify(x)))
      .catch((e) => {
        console.error(e.message);
        process.exitCode = 1;
      });
}

// Counts-only check of the arrival-anchored start on a real catalogue.
// For every marked clip (timing-discontinuity marker) in the revisions current
// at the latest live snapshot, compute the publisher's arrivalStartSample from
// the stored transmission and the manifest's tick interval, and compare it with
// the extractor's FIFO start (start_ms). Prints aggregate counts only and exits
// 1 when the share within 250 ms is below --min-share (default 0.995).
//   DATABASE_URL=... node arrival-census.mjs [--min-share 0.995]
// Read only: one READ ONLY transaction, rolled back.
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { arrivalStartSample } from './publish.mjs';

export async function census(databaseUrl, minShare = 0.995) {
  const db = new pg.Client({ connectionString: databaseUrl, application_name: 'tf2_arrival_census' });
  await db.connect();
  try {
    await db.query('BEGIN READ ONLY');
    await db.query("SET LOCAL statement_timeout='600s'");
    const { rows } = await db.query(`
      WITH live AS (SELECT max(snapshot_id) AS id FROM catalog.snapshots WHERE expires_at IS NULL OR expires_at > now()),
      rv AS MATERIALIZED (
        SELECT r.revision_id, (r.manifest->'source'->'interval_per_tick') AS ipt
        FROM catalog.revisions r, live WHERE r.valid_from <= live.id AND (r.valid_to IS NULL OR r.valid_to > live.id))
      SELECT rv.ipt,
             c.source->'transmission'->'start_ms' AS start_ms,
             c.source->'transmission'->'sample_rate' AS sample_rate,
             jsonb_build_array(c.source->'transmission'->'native'->0) AS first
      FROM rv JOIN catalog.clips c USING (revision_id)
      WHERE c.quality LIKE 'timing_uncertain%'`);
    await db.query('ROLLBACK');
    const out = { marked: rows.length, anchored: 0, missing_inputs: 0, within_250_ms: 0, start_before_arrival: 0, max_abs_ms: 0 };
    for (const row of rows) {
      const native = row.first[0] == null ? undefined : row.first;
      const sample = arrivalStartSample({ native, sample_rate: row.sample_rate }, row.ipt ?? undefined);
      if (sample === null) { out.missing_inputs++; continue; }
      out.anchored++;
      const delta = row.start_ms - (sample * 1000) / row.sample_rate;
      if (delta < 0) out.start_before_arrival++;
      if (Math.abs(delta) <= 250) out.within_250_ms++;
      out.max_abs_ms = Math.max(out.max_abs_ms, Math.round(Math.abs(delta) * 10) / 10);
    }
    out.share_within_250_ms = out.marked ? out.within_250_ms / out.marked : null;
    out.pass = out.marked > 0 && out.share_within_250_ms >= minShare;
    return out;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const i = process.argv.indexOf('--min-share');
  const minShare = i > 0 ? Number(process.argv[i + 1]) : 0.995;
  if (!process.env.DATABASE_URL || !(minShare > 0 && minShare <= 1)) {
    console.error('usage: DATABASE_URL=... node arrival-census.mjs [--min-share 0.995]');
    process.exitCode = 2;
  } else
    census(process.env.DATABASE_URL, minShare)
      .then((out) => { console.log(JSON.stringify(out)); if (!out.pass) process.exitCode = 1; })
      .catch((error) => { console.error(error.message); process.exitCode = 1; });
}

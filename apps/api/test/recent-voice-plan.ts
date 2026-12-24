/** Private clone only: aggregate recent-line stages, never source IDs or text. */
import { Pool } from 'pg';
import { readFileSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
const connectionString = process.env.SERVING_DATABASE_URL_FILE
  ? readFileSync(process.env.SERVING_DATABASE_URL_FILE, 'utf8').trim()
  : process.env.SERVING_DATABASE_URL;
if (!connectionString) throw new Error('Private clone database required');
let privateSpeaker = process.env.PRIVATE_SPEAKER_ID;
if (process.env.PRIVATE_SPEAKER_ID_FILE) {
  const file = process.env.PRIVATE_SPEAKER_ID_FILE;
  if (statSync(file).mode & 0o077) throw new Error('Private identity file must exclude group/other access');
  privateSpeaker = readFileSync(file, 'utf8').trim();
}
if (privateSpeaker && !/^[0-9]{17}$/.test(privateSpeaker)) throw new Error('Invalid private sample');
const sampleCount = Number(process.env.RECENT_REVIEW_SAMPLE_COUNT ?? 1);
if (!Number.isInteger(sampleCount) || sampleCount < 1 || sampleCount > 3) throw new Error('Sample count must be1–3');
const budget = setTimeout(() => {
  console.log(JSON.stringify({ error: 'Diagnostic wall-clock budget reached' }));
  process.exit(2);
}, 120000);
budget.unref();
const pool = new Pool({
  connectionString, max: 1,
  options: '-c default_transaction_read_only=on -c statement_timeout=25000 -c search_path=pg_catalog',
});
try {
  const snapshot = (await pool.query('SELECT snapshot_id::text FROM serve.snapshots ORDER BY serve.snapshots.snapshot_id DESC LIMIT 1')).rows[0]?.snapshot_id;
  const speakers = privateSpeaker ? [privateSpeaker] : (
    await pool.query(sampleCount === 1
      ? 'SELECT steam_id FROM serve.clips WHERE snapshot_id=$1 AND steam_id IS NOT NULL LIMIT 1'
      : 'SELECT steam_id FROM serve.clips WHERE snapshot_id=$1 AND steam_id IS NOT NULL GROUP BY steam_id ORDER BY count(*) DESC,steam_id LIMIT $2',
    sampleCount === 1 ? [snapshot] : [snapshot,sampleCount])
  ).rows.map(r => r.steam_id);
  if (!snapshot || !speakers.length) throw new Error('No visible clone sample');
  let phase = 'page', sample = 0;
  const trace = { query: async (sql: string, values?: unknown[]) => {
    const stage = sql.startsWith('WITH sessions') ? 'page-or-hydrate-clips' : sql.includes('FROM serve.words') ? 'hydrate-words' : 'other';
    const started = performance.now();
    try {
      const result = await pool.query(sql, values);
      console.log(JSON.stringify({ sample, phase, stage, elapsed_ms: Math.round(performance.now()-started), rows: result.rows.length }));
      return result;
    } catch (e: any) {
      console.log(JSON.stringify({ sample, phase, stage, elapsed_ms: Math.round(performance.now()-started), code: e.code ?? 'unknown' }));
      throw new Error('Recent stage failed');
    }
  }};
  const catalog = new PgScreenplayCatalog(trace as any);
  for (const steamId of speakers) {
    sample++;
    for (const limit of [3,101]) {
      const start = performance.now();
      try {
        phase = 'page';
        const entries = await catalog.entries(snapshot,{steamId},undefined,false,limit,true);
        entries.splice(limit-1);
        if (entries[0]) { phase = 'previous'; await catalog.entries(snapshot,{steamId},entries[0].key,true,1,true); }
        if (entries.at(-1)) { phase = 'next'; await catalog.entries(snapshot,{steamId},entries.at(-1)!.key,false,1,true); }
        console.log(JSON.stringify({ sample, kind:'recent',limit,rows:entries.length,elapsed_ms:Math.round(performance.now()-start),ok:true }));
      } catch { console.log(JSON.stringify({ sample,kind:'recent',limit,ok:false })); }
    }
  }
} finally {
  clearTimeout(budget);
  await pool.end();
}

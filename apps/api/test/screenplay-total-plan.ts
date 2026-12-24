/** Bounded count-only review on an explicitly acknowledged private clone. */
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {Pool} from 'pg';
import {PgScreenplayCatalog} from '../src/screenplay-catalog.js';

if (process.env.SCREENPLAY_BENCH_PRIVATE_CLONE !== '1') throw Error('Private clone required');
const config = JSON.parse(readFileSync(process.env.SCREENPLAY_BENCH_CONFIG_FILE!, 'utf8'));
if (!config.scope?.demoId || config.scope.steamId || config.scope.day) throw Error('Single demo required');
const pool = new Pool({
  connectionString: readFileSync(process.env.SERVING_DATABASE_URL_FILE!, 'utf8').trim(), max: 1,
  options: '-c default_transaction_read_only=on -c statement_timeout=5000 -c max_parallel_workers_per_gather=0',
});
const deadline = setTimeout(() => process.exit(124), 65000);
const catalog = new PgScreenplayCatalog(pool);
try {
  const snapshot = String((await pool.query('SELECT max(snapshot_id) AS id FROM serve.snapshots')).rows[0].id);
  for (const showEvents of [false, true]) for (let sample = 1; sample <= 3; sample++) {
    const began = performance.now();
    const total = await catalog.totalEntries(snapshot, config.scope, showEvents);
    console.log(JSON.stringify({showEvents, sample, ms: performance.now() - began,
      available: total !== undefined, total_entries: total}));
  }
} finally { clearTimeout(deadline); await pool.end(); }

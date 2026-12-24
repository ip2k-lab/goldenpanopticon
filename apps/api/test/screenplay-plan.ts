/** Private deployment check: prints aggregate EXPLAIN statistics, never source rows/IDs. */
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
const connectionString = process.env.SERVING_DATABASE_URL_FILE
  ? readFileSync(process.env.SERVING_DATABASE_URL_FILE, 'utf8').trim()
  : process.env.SERVING_DATABASE_URL;
if (!connectionString) throw new Error('Serving database environment required');
const pool = new Pool({
  connectionString,
  max: 1,
  options:
    '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog',
});
try {
  const snapshot = (
    await pool.query(
      'SELECT snapshot_id::text FROM serve.snapshots ORDER BY serve.snapshots.snapshot_id DESC LIMIT 1',
    )
  ).rows[0]?.snapshot_id;
  if (!snapshot) throw new Error('No published catalog');
  const source = (
    await pool.query(
      'SELECT demo_id,steam_id FROM serve.clips WHERE snapshot_id=$1 AND steam_id IS NOT NULL LIMIT 1',
      [snapshot],
    )
  ).rows[0];
  if (!source) throw new Error('No visible speech');
  for (const mode of ['demo', 'sides', 'recent', 'words'] as const) {
    let stats: unknown;
    const tracing = {
      query: async (sql: string, values?: unknown[]) => {
        if (/^WITH (?:sessions|selected_voice)/.test(sql)) {
          const result = await pool.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + sql, values),
            p = result.rows[0]['QUERY PLAN'][0];
          const nodes: string[] = [];
          const walk = (n: any) => {
            nodes.push(n['Node Type'] + (n['Index Name'] ? ':' + n['Index Name'] : ''));
            for (const child of n.Plans ?? []) walk(child);
          };
          walk(p.Plan);
          stats = {
            mode,
            planning_ms: p['Planning Time'],
            execution_ms: p['Execution Time'],
            rows: p.Plan['Actual Rows'],
            shared_hit_blocks: p.Plan['Shared Hit Blocks'],
            shared_read_blocks: p.Plan['Shared Read Blocks'],
            nodes: [...new Set(nodes)],
          };
          return { rows: [] };
        }
        return pool.query(sql, values);
      },
    };
    const catalog = new PgScreenplayCatalog(tracing as any, tracing.query.bind(tracing)),
      scope =
        mode === 'demo'
          ? { demoId: source.demo_id }
          : { steamId: source.steam_id, sides: mode === 'sides' };
    if (mode === 'words') await catalog.texts(snapshot, scope, undefined, 100);
    else await catalog.entries(snapshot, scope, undefined, false, 101, mode === 'recent');
    console.log(JSON.stringify(stats));
  }
} finally {
  await pool.end();
}

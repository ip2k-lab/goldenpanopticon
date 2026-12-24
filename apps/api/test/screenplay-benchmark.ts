/** Bounded private clone check. Never prints parameters, rows, SQL text, or errors. */
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import Fastify from 'fastify';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';

let config: any;
try { config = JSON.parse(readFileSync(process.env.SCREENPLAY_BENCH_CONFIG_FILE!, 'utf8')); }
catch { throw new Error('Private benchmark config file required'); }
const samples = config.samples ?? 3;
if (!Number.isInteger(samples) || samples < 1 || samples > 10) throw new Error('samples must be 1..10');
const connectionString = readFileSync(process.env.SERVING_DATABASE_URL_FILE!, 'utf8').trim();
// Operators must point this at the existing private clone, never the public service.
if (process.env.SCREENPLAY_BENCH_PRIVATE_CLONE !== '1') throw new Error('Private clone acknowledgement required');
const pool = new Pool({ connectionString, max: 1,
  options: '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog -c max_parallel_workers_per_gather=0' });
const stage = (sql: string) => sql.includes('has_table_privilege') ? 'capability'
  : sql.includes('entries AS') ? 'page'
  : sql.includes('ordered AS') ? 'voice'
  : sql.includes('serve.words') ? 'words'
  : sql.includes('gameplay_map_context') ? 'context'
  : sql.includes('serve.gameplay_events') ? 'events'
  : sql.includes('serve.player_chat') ? 'chat' : 'binding';
let timings: { stage: string; ms: number }[] = [];
let plans = false;
const traced = { query: async (sql: string, values?: unknown[]) => {
  const start = performance.now();
  try {
    if (plans && sql.includes('entries AS')) {
      const result = await pool.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + sql, values);
      const p = result.rows[0]['QUERY PLAN'][0];
      const nodes: Record<string, unknown>[] = [];
      const walk = (n: any) => {
        nodes.push({ type: n['Node Type'], rows: n['Actual Rows'], loops: n['Actual Loops'],
          shared_hit_blocks: n['Shared Hit Blocks'], shared_read_blocks: n['Shared Read Blocks'],
          temp_read_blocks: n['Temp Read Blocks'], temp_written_blocks: n['Temp Written Blocks'],
          sort_method: n['Sort Method'] });
        for (const child of n.Plans ?? []) walk(child);
      };
      walk(p.Plan);
      console.log(JSON.stringify({ plan: true, planning_ms: p['Planning Time'], execution_ms: p['Execution Time'], nodes }));
      return { rows: [] };
    }
    return await pool.query(sql, values);
  } finally { timings.push({ stage: stage(sql), ms: performance.now() - start }); }
} };
// An alternate catalog module permits exact baseline SQL with the same route harness.
const Catalog = process.env.SCREENPLAY_BENCH_CATALOG_MODULE
  ? (await import(process.env.SCREENPLAY_BENCH_CATALOG_MODULE)).PgScreenplayCatalog : PgScreenplayCatalog;
const catalog = new Catalog(traced as any);
const Transcript = process.env.SCREENPLAY_BENCH_TRANSCRIPT_MODULE
  ? (await import(process.env.SCREENPLAY_BENCH_TRANSCRIPT_MODULE)).PgTranscriptCatalog : PgTranscriptCatalog;
const transcript = new Transcript(traced as any);
const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
registerScreenplayRoutes(app, catalog, transcript, 'private-clone-benchmark-secret-only-32-characters');
let httpBase: URL | undefined;
if (config.httpBase) {
  try { httpBase = new URL(config.httpBase); }
  catch { throw new Error('HTTP check requires a private HTTP origin'); }
  const host=httpBase.hostname;
  const privateHost=host==='localhost'||host==='[::1]'||(isIP(host)===4 && (/^127\./.test(host)||/^10\./.test(host)||/^192\.168\./.test(host)||/^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)));
  if(httpBase.protocol!=='http:'||!privateHost||httpBase.username||httpBase.password||httpBase.pathname!=='/'||httpBase.search||httpBase.hash)
    throw new Error('HTTP check requires a private or loopback HTTP origin');
}
const request = async (path:string, query:Record<string,string>) => {
  if(!httpBase) return app.inject({method:'GET',url:path,query});
  const target=new URL(path,httpBase);
  target.search=new URLSearchParams(query).toString();
  const response=await fetch(target,{signal:AbortSignal.timeout(20000),redirect:'error'});
  const body=await response.text();
  return {statusCode:response.status,json:()=>JSON.parse(body)};
};
const summary = (values: number[]) => {
  const ordered = [...values].sort((a,b) => a-b);
  return { samples: values.length, min_ms: ordered[0], p50_ms: ordered[Math.ceil(ordered.length * .5)-1],
    p95_ms: ordered[Math.ceil(ordered.length * .95)-1], max_ms: ordered.at(-1) };
};
try {
  const snapshot = (await transcript.snapshot())?.snapshot_id;
  if (!snapshot) throw new Error('No snapshot');
  const source = config.scope ?? (await pool.query('SELECT demo_id FROM serve.clips WHERE snapshot_id=$1 LIMIT 1', [snapshot])).rows[0];
  const scope = config.scope ?? { demoId: source.demo_id };
  if (!scope.demoId && !scope.steamId && !scope.day) throw new Error('A scope is required');
  for (const limit of (config.textsOnly ? [] : [3,100])) for (const showEvents of [1,0]) {
    const times: number[] = [];
    const stages: Record<string, { count: number; ms: number }> = {};
    for (let i=0;i<samples;i++) {
      timings = [];
      const start = performance.now();
      const response = await request('/api/screenplay', { ...scope, limit: String(limit), showEvents: String(showEvents) });
      times.push(performance.now()-start);
      for (const t of timings) {
        const acc = stages[t.stage] ??= { count: 0, ms: 0 };
        acc.count++; acc.ms+=t.ms;
      }
      const entries = response.statusCode===200 ? response.json().entries : [];
      const digest = createHash('sha256').update(JSON.stringify(entries.map((e:any)=>{
        if(e.type!=='voice') return e;
        const {audio_url,...line}=e.line; return {...e,line};
      }))).digest('hex');
      console.log(JSON.stringify({ limit, showEvents, transport: httpBase ? 'private_http' : 'inject', sample: i+1, status: response.statusCode, digest,
        entries: response.statusCode===200 ? response.json().entries.length : undefined, sql: timings }));
      if (response.statusCode !== 200) break;
    }
    console.log(JSON.stringify({ limit, showEvents, request: summary(times), stages }));
  }
  if (config.texts === true || config.textsOnly === true) {
    const times: number[] = [];
    for (let i=0;i<samples;i++) {
      timings=[];
      const start=performance.now();
      const rows=await catalog.texts(String(snapshot),scope,undefined,100);
      times.push(performance.now()-start);
      console.log(JSON.stringify({ mode: 'texts', sample:i+1, rows:rows.length, sql:timings }));
    }
    console.log(JSON.stringify({mode:'texts',statement:summary(times)}));
  }
  if (config.words === true && scope.steamId) {
    // One complete-cloud request only; the route retains its existing time/size caps.
    timings=[];
    const start=performance.now();
    const response=await request(`/api/speakers/${encodeURIComponent(scope.steamId)}/words`,{});
    console.log(JSON.stringify({mode:'words',request_ms:performance.now()-start,status:response.statusCode,sql:timings}));
  }
  if (config.explain === true) {
    plans = true;
    if(config.textsOnly) await catalog.texts(String(snapshot),scope,undefined,100);
    else await catalog.entries(String(snapshot), scope, undefined, false, 101, false, true);
  }
} catch (error) {
  // PostgreSQL messages can contain real parameters. Emit only a bounded code.
  console.log(JSON.stringify({ failed: true, code: String((error as any)?.code ?? 'check_failed').slice(0,16) }));
  process.exitCode = 1;
} finally { await app.close(); await pool.end(); }

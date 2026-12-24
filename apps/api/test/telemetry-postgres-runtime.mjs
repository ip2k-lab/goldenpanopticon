// Actual native SDK instrumentation. Disposable PostgreSQL URL supplied by the caller;
// all envelopes, including the intentional failed SQL, remain in memory.
import assert from 'node:assert/strict';
import * as Sentry from '@sentry/node';
import { serverGuardPolicy, serverTelemetryOptions } from '../dist/telemetry.js';
import { guardedTransport } from '../dist/telemetry-envelope.js';
import { installBenchmarkTelemetry } from '../dist/telemetry-request.js';
assert.ok(process.env.TELEMETRY_TEST_DATABASE_URL, 'disposable database required');
process.env.SENTRY_BENCHMARK_RUN = 'sdk-private-proof';
const envelopes = [];
const dsn = 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123';
// The memory transport sits behind the production guard, so these assertions are about what would leave the process.
Sentry.init({ ...serverTelemetryOptions(dsn, 'c'.repeat(40), '/none/', new Set()), tracesSampleRate: 1,
  transport: guardedTransport(() => ({ send: async envelope => { envelopes.push(envelope); return {}; }, flush: async () => true }),
    serverGuardPolicy(dsn, 'c'.repeat(40), '/none/', new Set())) });
const { default: Fastify } = await import('fastify');
const { Pool } = await import('pg');
const { observePoolSaturation } = await import('../dist/database-pool.js');
// The real pg-pool counters drive the saturation log: the held client leaves no idle slot.
const pool = observePoolSaturation(new Pool({ connectionString: process.env.TELEMETRY_TEST_DATABASE_URL, max: 1 }), 1);
const app = Fastify();
installBenchmarkTelemetry(app);
app.get('/api/sessions', async () => {
  await pool.query('SELECT pg_sleep(0.025), $1::text', ['PRIVATE_SQL_VALUE']);
  await assert.rejects(pool.query('SELECT missing_PRIVATE_SQL_VALUE()'));
  return { ok: true };
});
try {
  const held = await pool.connect();
  await app.listen({ host: '127.0.0.1', port: 0 });
  const releaseHeld = setTimeout(() => held.release(), 200);
  const base = 'http://127.0.0.1:' + app.server.address().port;
  assert.equal((await fetch(base + '/api/sessions', { headers: { 'x-tf2-perf-run': 'sdk-private-proof', 'x-tf2-perf-stage': '10', 'sentry-trace': '1'.repeat(32) + '-' + '2'.repeat(16) + '-1' } })).status, 200);
  clearTimeout(releaseHeld);
  assert.equal((await fetch(base + '/api/sessions')).status, 200);
  await Sentry.flush(2000);
  assert.ok(!JSON.stringify(envelopes).includes('PRIVATE_SQL_VALUE'), 'private SQL or parameters leaked');
  const items = envelopes.flatMap(([, entries]) => entries);
  const spans = items.flatMap(([header, payload]) => header.type === 'span' ? (payload.items ?? [payload]) : header.type === 'transaction' ? [payload, ...(payload.spans ?? [])] : []);
  const op = span => span.attributes?.['sentry.op']?.value ?? span.attributes?.['sentry.op'] ?? span.op;
  const data = span => Object.fromEntries(Object.entries(span.attributes ?? span.data ?? {}).map(([key, value]) => [key, value && typeof value === 'object' && 'value' in value ? value.value : value]));
  const db = spans.filter(span => String(op(span)).startsWith('db'));
  assert.ok(db.length >= 6, 'native database spans absent');
  const queued = db.filter(span => op(span) === 'db.pool').map(span => ((span.end_timestamp ?? span.timestamp) - span.start_timestamp) * 1000);
  assert.ok(queued.some(ms => ms >= 75), 'native pool acquisition must include queue wait');
  const joined = db.filter(span => span.trace_id === '1'.repeat(32));
  assert.ok(joined.length >= 3, 'database spans must inherit incoming API trace');
  assert.ok(joined.every(span => data(span)['benchmark.run'] === 'sdk-private-proof'), 'benchmark scope lost on database child');
  assert.ok(db.some(span => span.trace_id !== '1'.repeat(32) && !data(span)['benchmark.run']), 'benchmark scope leaked to unrelated request');
  const logs = items.filter(([header]) => header.type === 'log').flatMap(([, payload]) => payload.items);
  const saturated = logs.filter(log => log.attributes?.['tf2.log.template']?.value === 'db.pool.saturated');
  assert.equal(saturated.length, 1, 'a queued acquisition on a full pool logs once per window');
  assert.equal(saturated[0].attributes.max.value, 1);
  assert.ok(saturated[0].attributes.waiting.value >= 1);
  assert.ok(db.some(span => span.status === 'error' || span.status === 'internal_error' || span.status?.code === 2 || span.status === 2), 'failed SQL status missing');
  console.log(JSON.stringify({ sdk: '11.12.0', native_db_spans: db.length, queued_pool_ms: Math.round(Math.max(...queued)), linked_db_spans: joined.length, pool_saturation_logs: saturated.length, private_markers: 0, external_transport: false }));
} finally { await app.close(); await pool.end(); await Sentry.close(2000); }

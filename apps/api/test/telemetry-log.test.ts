import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorityRefusal, logTemplates, opsLog, resetLogWindows, safeSerializedLog, safeServerLog, LOG_WINDOW_MS } from '../src/telemetry-log.js';
import { resetDropReports, safeEnvelope, safeProfileChunk } from '../src/telemetry-envelope.js';
import { minimalServerSpan, safeServerError, safeServerSpan } from '../src/telemetry-policy.js';
import { profileRateInvalid, profileSessionRate } from '../src/telemetry.js';

// Synthetic markers only: the three Steam ID shapes and a fake statement.
const markers = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]', 'SELECT secret FROM private_marker'];
const secret = markers.join(' ');
const release = 'c'.repeat(40);
const clean = (value: unknown, label: string) => { for (const marker of markers) assert.ok(!JSON.stringify(value).includes(marker), label + ': ' + marker); };

test('beforeSendLog drops every log the wrapper did not build', () => {
  // A direct Sentry.logger call, even one that copies a template exactly, is not built by opsLog.
  const spec = logTemplates['media.broker.error'];
  assert.equal(safeServerLog({ level: spec.level, message: spec.message, attributes: { 'tf2.log.template': 'media.broker.error', code: 'media_integrity' } }, release), null);
  assert.equal(safeServerLog({ level: 'error', message: secret, attributes: { secret } }, release), null);
});

test('opsLog admits enum and bounded-integer parameters only, and rebuilds the log from its template', async () => {
  const Sentry = await import('@sentry/node');
  const seen: unknown[] = [];
  const kept: unknown[] = [];
  // A client whose beforeSendLog records what the SDK hands it and what the policy keeps.
  Sentry.init({ dsn: 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', release, defaultIntegrations: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    beforeSendLog: log => { seen.push(log); const safe = safeServerLog(log, release); if (safe) kept.push(safe); return safe; } });
  try {
    Sentry.setUser({ id: markers[0], username: markers[1], email: markers[2] });
    resetLogWindows(() => 0);
    Sentry.logger.error(secret, { steamid: markers[1] });
    // Values outside a template's enum or bounds are refused before the SDK sees them.
    opsLog('media.broker.error', { code: secret as never });
    opsLog('db.pool.saturated', { max: 17, waiting: 1 });
    opsLog('db.pool.saturated', { max: 4, waiting: markers[1] as never });
    opsLog('serving.authority.refused', { stage: 'pre_handler', reason: secret as never });
    assert.equal(kept.length, 0, 'invalid parameters and direct logger calls never survive');
    opsLog('serving.authority.refused', { stage: 'pre_handler', reason: authorityRefusal(new Error(secret)) });
    opsLog('media.broker.error', { code: 'media_integrity' });
    opsLog('db.pool.saturated', { max: 4, waiting: 3 });
    assert.equal(kept.length, 3);
    clean(kept, 'kept logs');
    // The SDK did add user fields and the host name before the policy ran; the policy dropped them.
    assert.ok(seen.some(log => JSON.stringify(log).includes(markers[0])), 'the SDK offered user fields to beforeSendLog');
    for (const log of kept as { attributes: Record<string, unknown> }[]) {
      assert.equal(log.attributes['server.address'], undefined);
      assert.deepEqual(Object.keys(log.attributes).filter(key => !Object.keys(logTemplates).some(id => (logTemplates as Record<string, { params: object }>)[id].params.hasOwnProperty(key))).sort(),
        ['sentry.environment', 'sentry.release', 'tf2.log.template']);
    }
    assert.deepEqual((kept[0] as { attributes: object }).attributes, { 'tf2.log.template': 'serving.authority.refused', stage: 'pre_handler', reason: 'unavailable',
      'sentry.release': release, 'sentry.environment': 'production' });
  } finally { await Sentry.close(0); resetLogWindows(); }
});

test('one log per template key per window; the next carries the suppressed count', async () => {
  const Sentry = await import('@sentry/node');
  const kept: { attributes: Record<string, unknown> }[] = [];
  Sentry.init({ dsn: 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', release, defaultIntegrations: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    beforeSendLog: log => { const safe = safeServerLog(log, release); if (safe) kept.push(safe as never); return safe; } });
  let clock = 1000;
  resetLogWindows(() => clock);
  try {
    for (let i = 0; i < 50; i++) opsLog('serving.authority.refused', { stage: 'on_send', reason: 'expired' });
    opsLog('serving.authority.refused', { stage: 'on_send', reason: 'changed' });
    assert.equal(kept.length, 2, 'a refusal storm is one log per distinct key');
    clock += LOG_WINDOW_MS;
    opsLog('serving.authority.refused', { stage: 'on_send', reason: 'expired' });
    assert.equal(kept.length, 3);
    assert.equal(kept[2].attributes['tf2.log.suppressed'], 49);
  } finally { await Sentry.close(0); resetLogWindows(); }
});

test('a storm that ends inside the window still reports its count, once', async () => {
  const Sentry = await import('@sentry/node');
  const kept: { attributes: Record<string, unknown> }[] = [];
  Sentry.init({ dsn: 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', release, defaultIntegrations: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    beforeSendLog: log => { const safe = safeServerLog(log, release); if (safe) kept.push(safe as never); return safe; } });
  let clock = 1000;
  const timers: { run: () => void; cancelled: boolean }[] = [];
  const fire = () => { const due = timers.splice(0).filter(timer => !timer.cancelled); for (const timer of due) timer.run(); return due.length; };
  resetLogWindows(() => clock, run => { const timer = { run, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; });
  try {
    // One refusal, 500 suppressed in the same minute, then quiet.
    for (let i = 0; i < 501; i++) opsLog('db.pool.saturated', { max: 4, waiting: 1 + (i % 7) });
    assert.equal(kept.length, 1);
    clock += LOG_WINDOW_MS;
    assert.equal(fire(), 1, 'the window timer runs');
    assert.equal(kept.length, 2, 'the trailing log reports the suppressed count');
    assert.equal(kept[1].attributes['tf2.log.suppressed'], 500);
    assert.equal(kept[1].attributes.waiting, 1 + (500 % 7), 'with the last suppressed parameters');
    // The trailing log opened a new window; a quiet window closes without a log.
    clock += LOG_WINDOW_MS;
    assert.equal(fire(), 1);
    assert.equal(kept.length, 2, 'nothing suppressed, nothing sent');
    // The next-log path and the timer never report the same count twice.
    opsLog('db.pool.saturated', { max: 4, waiting: 1 });
    opsLog('db.pool.saturated', { max: 4, waiting: 2 });
    clock += LOG_WINDOW_MS;
    opsLog('db.pool.saturated', { max: 4, waiting: 3 });
    assert.equal(kept.length, 4);
    assert.equal(kept[3].attributes['tf2.log.suppressed'], 1);
    assert.equal(fire(), 1, 'only the live window timer runs; the replaced one was cancelled');
    assert.equal(kept.length, 4);
    // Reset cancels pending timers.
    opsLog('media.broker.error', { code: 'media_integrity' });
    opsLog('media.broker.error', { code: 'media_integrity' });
    resetLogWindows(() => clock, run => { timers.push({ run, cancelled: false }); return () => {}; });
    assert.ok(timers.every(timer => timer.cancelled));
    clean(kept, 'window logs');
  } finally { await Sentry.close(0); resetLogWindows(); }
});

test('serving-authority refusals reduce to a fixed reason', () => {
  assert.equal(authorityRefusal(new Error('Serving authority expired')), 'expired');
  assert.equal(authorityRefusal(new Error('Serving authority changed')), 'changed');
  assert.equal(authorityRefusal(new Error('Authority changed')), 'changed');
  assert.equal(authorityRefusal(Object.assign(new Error(secret), { code: '42P01', severity: 'ERROR' })), 'database');
  assert.equal(authorityRefusal(Object.assign(new Error(secret), { code: 'ECONNREFUSED' })), 'unavailable');
  assert.equal(authorityRefusal(undefined), 'unavailable');
});

test('the transport rebuilds serialized logs after the SDK merged scope attributes', () => {
  const attr = (value: unknown) => ({ value, type: typeof value === 'number' ? 'integer' : 'string' });
  const log = { timestamp: 1, level: 'error', body: logTemplates['media.broker.error'].message, trace_id: 'a'.repeat(32), severity_number: 99,
    attributes: { 'tf2.log.template': attr('media.broker.error'), code: attr('media_integrity'), 'server.address': attr(markers[0]),
      'user.id': attr(markers[1]), [markers[2]]: attr(secret), 'scope.private': attr(secret), 'sentry.timestamp.sequence': attr(0),
      'sentry.release': attr(secret) } };
  const safe = safeSerializedLog(log, release)!;
  clean(safe, 'serialized log');
  assert.deepEqual(Object.keys(safe.attributes!).sort(), ['code', 'sentry.environment', 'sentry.release', 'sentry.timestamp.sequence', 'tf2.log.template']);
  assert.equal(safe.severity_number, 17);
  assert.equal(safeSerializedLog({ ...log, body: secret }, release), undefined, 'a body other than the template is dropped');
  assert.equal(safeSerializedLog({ ...log, trace_id: secret }, release)?.trace_id, undefined);
  assert.equal(safeSerializedLog({ ...log, attributes: { ...log.attributes, code: attr(secret) } }, release), undefined);
  assert.equal(safeSerializedLog({ ...log, attributes: { ...log.attributes, 'tf2.log.template': attr(secret) } }, release), undefined);
});

const root = '/srv/release/apps/api/dist/';
// A DSN with an uppercase key and a path prefix: shapes publicDsn accepts and the relay forwards by its `dsn` header.
const dsn = 'https://' + 'Ab'.repeat(16) + '@o1.ingest.us.sentry.io/relay/123';
const policy = { dsn, release, sourceRoot: root, files: new Set(['server.js']), benchmarkRun: 'perf-run-1' };
const markerPath = '/tmp/' + markers[0] + '/' + markers[2] + '/' + markers[1] + '.mjs';
function chunk() {
  return {
    chunk_id: 'b'.repeat(32), profiler_id: 'd'.repeat(32), platform: 'node', version: '2', release: secret, environment: secret,
    client_sdk: { name: 'sentry.javascript.node', version: '11.19.0', private: secret },
    measurements: { memory_footprint: { unit: 'byte', values: [{ value: 1, timestamp: 2, private: secret }] }, [secret]: { unit: 'byte', values: [{ value: 1, timestamp: 2 }] },
      cpu_usage: { unit: secret, values: [{ value: 1, timestamp: 2 }] } },
    debug_meta: { images: [{ type: 'sourcemap', code_file: 'file://' + root + 'server.js', debug_id: 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e' },
      { type: 'sourcemap', code_file: markerPath, debug_id: 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e' }] },
    profile: {
      frames: [
        { function: 'buildServer', abs_path: 'file://' + root + 'server.js', filename: 'file://' + root + 'server.js', module: 'dist:server', lineno: 4, colno: 9 },
        { function: markers[0], abs_path: markerPath, filename: markerPath, module: markers[1], lineno: 1, colno: 1 },
        { function: 'work', abs_path: root + markers[1] + '.js', lineno: 1 },
        { function: 'Pool.connect', abs_path: '/srv/release/apps/api/node_modules/pg-pool/index.js', module: 'pg-pool:index', lineno: 190, colno: 3 },
        { function: 'PRIVATE_' + markers[1], abs_path: '/srv/release/apps/api/node_modules/' + markers[0] + '/x.js' },
        { function: 'processTicksAndRejections', abs_path: 'node:internal/process/task_queues' },
        { function: '(garbage collector)' },
        { function: 'get ' + markers[1], abs_path: 'node:internal/' + markers[0] },
      ],
      stacks: [[0, 1, 2, 3], [4, 5, 6, 7, 99, -1, markers[0]]],
      samples: [{ stack_id: 0, thread_id: '0', timestamp: 1 }, { stack_id: 1, thread_id: '0', timestamp: 2, private: secret },
        { stack_id: 7, thread_id: '0', timestamp: 3 }, { stack_id: 0, thread_id: markers[0], timestamp: 4 }],
      thread_metadata: { 0: { name: 'main', private: secret }, [markers[0]]: { name: 'main' }, 1: { name: secret } },
    },
  };
}

test('profile chunks keep code identity only: shipped files, dependency-relative paths, identifier names', () => {
  const safe = safeProfileChunk(chunk(), policy)! as { profile: { frames: Record<string, unknown>[]; stacks: number[][]; samples: unknown[]; thread_metadata: object }; [key: string]: unknown };
  clean(safe, 'profile chunk');
  const frames = safe.profile.frames;
  assert.equal(frames.length, 8, 'frames are rebuilt in place, never removed, because stacks index into them');
  assert.deepEqual(frames[0], { function: 'buildServer', abs_path: root + 'server.js', filename: root + 'server.js', in_app: true, lineno: 4, colno: 9 });
  assert.deepEqual(frames[1], { function: '', lineno: 1, colno: 1 }, 'an unknown path loses its path and its name');
  assert.deepEqual(frames[2], { function: '', lineno: 1 }, 'a file under the release root that did not ship is unknown');
  assert.deepEqual(frames[3], { function: 'Pool.connect', abs_path: 'node_modules/pg-pool/index.js', filename: 'node_modules/pg-pool/index.js', in_app: false, lineno: 190, colno: 3 });
  assert.deepEqual(frames[5], { function: 'processTicksAndRejections', abs_path: 'node:internal/process/task_queues', filename: 'node:internal/process/task_queues', in_app: false });
  assert.equal(frames[6].function, '(garbage collector)');
  assert.ok(frames.every(frame => !('module' in frame)));
  assert.deepEqual(safe.profile.stacks, [[0, 1, 2, 3], [4, 5, 6, 7]]);
  assert.equal(safe.profile.samples.length, 2, 'samples with an unknown stack or thread are dropped');
  assert.deepEqual(safe.profile.thread_metadata, { 0: { name: 'main' } });
  assert.deepEqual(safe.measurements, { memory_footprint: { unit: 'byte', values: [{ value: 1, timestamp: 2 }] } });
  assert.deepEqual(safe.debug_meta, { images: [{ type: 'sourcemap', code_file: root + 'server.js', debug_id: 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e' }] });
  assert.equal(safe.release, release);
  assert.equal(safe.environment, 'production');
  assert.equal(safeProfileChunk({ ...chunk(), chunk_id: secret }, policy), undefined);
});

/** What the SDK serializes from a span JSON: attributes become typed values (SDK `serializeAttributes`). */
function serialize(span: { attributes: Record<string, unknown> } & Record<string, unknown>) {
  const typed = (value: unknown) => ({ value, type: typeof value === 'string' ? 'string' : Number.isInteger(value) ? 'integer' : 'double' });
  return JSON.parse(JSON.stringify({ ...span, attributes: Object.fromEntries(Object.entries(span.attributes).map(([key, value]) => [key, typed(value)])) }));
}
const spanItem = (spans: unknown[]): [Record<string, unknown>, unknown] =>
  [{ type: 'span', item_count: spans.length, content_type: 'application/vnd.sentry.items.span.v2+json' }, { version: 2, items: spans }];
function wireSpan(name: string, attributes: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'c'.repeat(16), start_timestamp: 1795743081.25, end_timestamp: 1795743081.5,
    is_segment: false, status: 'ok', name, attributes, ...extra } as never;
}

test('every span the policy builds survives the transport guard unchanged', () => {
  const benchmark = { run: 'perf-run-1', stage: 40 };
  const raw = [
    wireSpan('GET /api/sessions', { 'sentry.op': 'http.server', 'http.route': '/api/sessions', 'http.response.status_code': 200, 'url.full': 'https://x.test/api/sessions?q=' + secret }, { is_segment: true, parent_span_id: undefined }),
    wireSpan('GET /' + secret, { 'sentry.op': 'http.server' }, { is_segment: true, status: 'error' }),
    wireSpan('pg-pool.connect', { 'sentry.op': 'db' }), wireSpan('pg.connect', { 'sentry.op': 'db' }),
    wireSpan(secret, { 'sentry.op': 'db', 'db.operation.name': 'SELECT', 'db.query.text': secret }), wireSpan(secret, { 'sentry.op': 'db' }),
    wireSpan('paper.file.open', { 'sentry.op': 'screenplay.paper', 'paper.file.kind': 'pages.bin', 'paper.event_loop_delay_max_ms': 1.5, 'paper.event_loop_active_ms': 3 }),
    wireSpan('serving.authority.wait', { 'sentry.op': 'serving.authority' }), wireSpan('remix.render', { 'sentry.op': 'archive.remix' }),
    wireSpan('cart.zip.stream', { 'sentry.op': 'archive.export', 'cart.zip.wav_entry_ms': 12.25, 'cart.zip.finalize_ms': 0 }),
    wireSpan(secret, { 'sentry.op': secret, 'sentry.profiler_id': 'd'.repeat(32) }),
  ];
  const built = raw.map(span => serialize(safeServerSpan(span, release, benchmark) as never));
  assert.deepEqual(built.map(span => [span.attributes['sentry.op'].value, span.name]), [
    ['http.server', 'List sessions'], ['http.server', 'API request'], ['db.pool', 'PostgreSQL pool acquisition'], ['db.connection', 'PostgreSQL connection'],
    ['db.query', 'PostgreSQL SELECT'], ['db.query', 'PostgreSQL query'], ['screenplay.paper', 'paper.file.open'], ['serving.authority', 'serving.authority.wait'],
    ['archive.remix', 'remix.render'], ['archive.export', 'cart.zip.stream'], ['api.internal', 'API internal step']]);
  const minimal = serialize(minimalServerSpan(raw[0], release) as never);
  const safe = safeEnvelope([{ dsn }, [spanItem([...built, minimal])]], policy)!;
  assert.deepEqual(safe[1][0][1], { version: 2, items: [...built, minimal] }, 'the guard keeps exactly what the policy built');
  assert.equal(safe[1][0][0].item_count, built.length + 1);
  clean(safe, 'policy spans');
});

test('an op that names an inherited property neither throws nor passes', () => {
  for (const op of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const built = safeServerSpan(wireSpan('toString', { 'sentry.op': op }), release) as { name: string; attributes: Record<string, unknown> };
    assert.deepEqual([built.attributes['sentry.op'], built.name], ['api.internal', 'API internal step'], op);
    const forged = serialize(wireSpan('toString', { 'sentry.op': op }));
    assert.equal(safeEnvelope([{}, [spanItem([forged])]], policy), undefined, op);
  }
});

test('the guard rebuilds spans the policy never saw: what the SDK sends when beforeSendSpan throws or returns nothing', () => {
  const lines: string[] = [];
  resetDropReports(line => lines.push(line));
  try {
    const attrs = (extra: Record<string, unknown>) => ({ 'sentry.release': release, 'sentry.environment': 'production', 'user.id': markers[0], 'user.name': markers[1],
      'sentry.segment.name': secret, 'url.full': 'https://x.test/?h=' + markers[2], [secret]: 1, 'http.response.status_code': 200, ...extra });
    const raw = [
      // A raw name that is already a fixed label keeps only allowlisted attributes.
      serialize(wireSpan('List sessions', attrs({ 'sentry.op': 'http.server', 'benchmark.run': 'perf-run-1', 'benchmark.stage': 40 }))),
      serialize(wireSpan('GET /api/sessions?handle=' + markers[0], attrs({ 'sentry.op': 'http.server' }))),
      serialize(wireSpan('PostgreSQL SELECT', attrs({ 'sentry.op': 'db' }))),
      serialize(wireSpan('List sessions', attrs({ 'sentry.op': 'http.server', 'benchmark.run': secret, 'benchmark.stage': 40 }), { links: [{ attributes: { secret } }] })),
      { ...serialize(wireSpan('List sessions', attrs({ 'sentry.op': 'http.server' }))), trace_id: markers[1] },
      { ...serialize(wireSpan('List sessions', attrs({ 'sentry.op': 'http.server' }))), status: secret },
      { ...serialize(wireSpan('List sessions', attrs({ 'sentry.op': 'http.server' }))), parent_span_id: secret },
      { ...serialize(wireSpan('List sessions', attrs({ 'sentry.op': 'http.server' }))), attributes: { 'sentry.op': { value: 'http.server', type: 'string', unit: secret } } },
    ];
    const safe = safeEnvelope([{ dsn: secret }, [spanItem(raw)]], policy)!;
    clean(safe, 'raw spans');
    const spans = (safe[1][0][1] as { items: { name: string; attributes: Record<string, { value: unknown; type: string }> }[] }).items;
    assert.deepEqual(spans.map(span => span.name), ['List sessions', 'List sessions', 'List sessions']);
    assert.deepEqual(spans[0].attributes, { 'sentry.op': { value: 'http.server', type: 'string' }, 'sentry.release': { value: release, type: 'string' },
      'sentry.environment': { value: 'production', type: 'string' }, 'benchmark.run': { value: 'perf-run-1', type: 'string' },
      'benchmark.stage': { value: 40, type: 'integer' }, 'http.response.status_code': { value: 200, type: 'integer' } });
    assert.equal(spans[1].attributes['benchmark.run'], undefined, 'a benchmark run other than the trusted one is dropped');
    assert.ok(!('links' in spans[1]));
    assert.deepEqual(spans[2].attributes['sentry.op'], { value: 'http.server', type: 'string' }, 'a unit is not carried');
    assert.equal(safe[0].dsn, dsn, 'the dsn header is the configured DSN, never the envelope bytes');
    assert.deepEqual(lines, ['{"event":"telemetry_item_dropped","type":"span"}']);
  } finally { resetDropReports(); }
});

test('error events are rebuilt at the guard: SDK hooks after beforeSend add nothing', () => {
  const original = Object.assign(new Error(secret), { code: '42P01', severity: 'ERROR' });
  const built = safeServerError({ event_id: 'e'.repeat(32), timestamp: 1795743081.25, transaction: secret, user: { id: markers[0] },
    exception: { values: [{ type: 'Error', value: secret, mechanism: { type: 'generic', handled: true },
      stacktrace: { frames: [{ filename: 'file://' + root + 'server.js', lineno: 3, colno: 4, function: secret }, { filename: markerPath, lineno: 1 }] } }] },
    contexts: { trace: { trace_id: 'f'.repeat(32), span_id: 'b'.repeat(16) } },
    debug_meta: { images: [{ type: 'sourcemap', code_file: root + 'server.js', debug_id: 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e' }] } } as never,
    release, root, policy.files, original);
  // On the wire: SDK identity and the profiler's thread context are added after beforeSend.
  const wire = JSON.parse(JSON.stringify({ ...built, sdk: { name: 'sentry.javascript.node', version: '11.19.0', integrations: [secret], packages: [{ name: secret }] },
    contexts: { trace: { ...built.contexts!.trace, data: { 'thread.name': secret } }, [secret]: { secret } }, extra: { secret }, user: { id: markers[0] } }));
  const expected = JSON.parse(JSON.stringify({ ...built, sdk: { name: 'sentry.javascript.node', version: '11.19.0' } }));
  const safe = safeEnvelope([{ event_id: 'e'.repeat(32), dsn }, [[{ type: 'event' }, wire]]], policy)!;
  assert.deepEqual(JSON.parse(JSON.stringify(safe[1][0][1])), expected, 'the guard keeps exactly what beforeSend built, plus SDK identity');
  assert.deepEqual((safe[1][0][1] as { fingerprint: string[] }).fingerprint, ['{{ default }}', 'PostgresError:42P01']);
  clean(safe, 'event');
  for (const forged of [{ tags: { ...built.tags, 'error.group': secret } }, { release: secret }, { event_id: secret }, { tags: { 'error.group': 'Error' } }])
    assert.equal(safeEnvelope([{}, [[{ type: 'event' }, { ...wire, ...forged }]]], policy), undefined, JSON.stringify(Object.keys(forged)));
  const extraTag = safeEnvelope([{}, [[{ type: 'event' }, { ...wire, tags: { ...wire.tags, 'user.id': markers[0] } }]]], policy)!;
  assert.deepEqual(Object.keys((extraTag[1][0][1] as { tags: object }).tags).sort(), ['db.sqlstate', 'error.group', 'http.status']);
});

test('the envelope guard keeps known item types, rebuilt, and drops the rest', () => {
  const lines: string[] = [];
  resetDropReports(line => lines.push(line));
  const headers = { event_id: 'e'.repeat(32), sent_at: '2026-11-26T00:00:00.000Z', private: secret,
    sdk: { name: 'sentry.javascript.node', version: '11.19.0', packages: [{ name: secret }] },
    dsn: 'https://' + 'a'.repeat(32) + '@' + markers[0] + '.test/123',
    trace: { trace_id: 'f'.repeat(32), public_key: 'Ab'.repeat(16), release: secret, environment: secret, transaction: secret, sampled: 'true',
      sample_rate: '0.1', sample_rand: '0.5', org_id: '1', user_segment: secret, replay_id: secret } };
  const items: [Record<string, unknown>, unknown][] = [
    [{ type: 'profile_chunk', platform: 'node' }, chunk()],
    [{ type: 'session' }, { did: secret }], [{ type: 'attachment', filename: secret }, secret], [{ type: 'check_in' }, { monitor_slug: secret }],
    [{ type: 'replay_event' }, { urls: [secret] }], [{ type: 'client_report' }, { discarded_events: [] }], [{ type: 'feedback' }, { message: secret }],
    [{ type: 'trace_metric' }, { name: secret }], [{ type: 'transaction' }, { transaction: secret }], [{ type: secret }, secret],
  ];
  try {
    const safe = safeEnvelope([headers, items], policy)!;
    clean(safe, 'envelope');
    assert.deepEqual(safe[1].map(([header]) => header.type), ['profile_chunk']);
    assert.deepEqual(safe[0].trace, { trace_id: 'f'.repeat(32), environment: 'production', release, public_key: 'Ab'.repeat(16), org_id: '1', sample_rate: '0.1', sample_rand: '0.5', sampled: 'true' });
    assert.deepEqual(safe[0].sdk, { name: 'sentry.javascript.node', version: '11.19.0' });
    assert.equal(safe[0].dsn, dsn, 'the dsn header survives as the configured DSN (uppercase key, path prefix)');
    assert.equal((safeEnvelope([{ ...headers, trace: { ...headers.trace, public_key: 'a'.repeat(32) } }, items.slice(0, 1)], policy)![0].trace as Record<string, unknown>).public_key, undefined,
      'a sampling public key other than the configured one is dropped');
    assert.equal(safeEnvelope([headers, items.slice(1)], policy), undefined, 'an envelope with nothing allowlisted is not sent');
    // Each dropped type is reported once per process, by a fixed name; an unknown type is "other".
    assert.deepEqual(lines.map(line => JSON.parse(line).type),
      ['session', 'attachment', 'check_in', 'replay_event', 'client_report', 'feedback', 'trace_metric', 'transaction', 'other']);
    clean(lines, 'drop reports');
  } finally { resetDropReports(); }
});

test('profiling rate: a per-process session chance, off unless set to a valid rate', () => {
  for (const off of [undefined, '', '0']) assert.equal(profileSessionRate(off), 0);
  assert.equal(profileSessionRate('1'), 1);
  assert.equal(profileSessionRate('0.25'), 0.25);
  for (const bad of ['2', '-1', '0.1x', ' 1', 'NaN', '1e-1', '5%', '0.0000001', ' 0.1', markers[1]]) {
    assert.equal(profileSessionRate(bad), 0, bad);
    assert.equal(profileRateInvalid(bad), true, bad);
  }
  for (const quiet of [undefined, '', '0', '0.1', '1']) assert.equal(profileRateInvalid(quiet), false, String(quiet));
});

test('a span keeps only a hex profiler id as its profile link', () => {
  const span = (profiler: unknown) => safeServerSpan({ name: 'GET /api/sessions', trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16),
    start_timestamp: 1, end_timestamp: 2, is_segment: true, status: 'ok',
    attributes: { 'sentry.profiler_id': profiler, 'url.full': 'https://private.test/api/sessions?q=' + secret } } as never, release) as { attributes: Record<string, unknown> };
  assert.equal(span('d'.repeat(32)).attributes['sentry.profiler_id'], 'd'.repeat(32));
  for (const bad of [secret, 'D'.repeat(32), 'd'.repeat(31), 7]) assert.equal(span(bad).attributes['sentry.profiler_id'], undefined);
  clean(span(secret), 'span');
});

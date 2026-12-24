// Optional LAN acceptance: real Google Chrome, synthetic requests, intercepted Sentry transport.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire, SourceMap } from 'node:module';
import { resolve, join, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(join(root, 'apps/api/package.json'));
const Sentry = await import(pathToFileURL(require.resolve('@sentry/node')));
const { serverTelemetryOptions } = await import(pathToFileURL(join(root, 'apps/api/dist/telemetry.js')));
const { chromium } = await import(pathToFileURL(process.env.SENTRY_PLAYWRIGHT_MODULE));
const web = join(root, 'apps/web/dist');
const symbols = process.env.SENTRY_SYMBOLS_DIR ?? join(root, 'sentry-artifacts');
const inventory = JSON.parse(await readFile(join(web, 'telemetry-assets.json'), 'utf8'));
const release = inventory.release;
assert.match(release, /^[a-f0-9]{40}$/);
const dsn = 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123';
const marker = 'PRIVATE_HANDLE_TRANSCRIPT_SIGNED_QUERY';
process.env.SENTRY_BENCHMARK_RUN = 'sdk-private-proof';
const serverEnvelopes = [], browserEnvelopes = [], requests = [];
Sentry.init({ ...serverTelemetryOptions(dsn, release, join(root, 'apps/api/dist/'), new Set(await readdir(join(root, 'apps/api/dist')))),
  tracesSampleRate: 1, transport: () => ({ send: async e => { serverEnvelopes.push(e); return {}; }, flush: async () => true }) });
const { default: Fastify } = await import(pathToFileURL(require.resolve('fastify')));
const app = Fastify();
const { installBenchmarkTelemetry } = await import(pathToFileURL(join(root, 'apps/api/dist/telemetry-request.js')));
installBenchmarkTelemetry(app);
const pool = process.env.TELEMETRY_TEST_DATABASE_URL ? new (await import(pathToFileURL(require.resolve('pg')))).default.Pool({ connectionString: process.env.TELEMETRY_TEST_DATABASE_URL, max: 1 }) : undefined;
app.post('/api/search', async () => { throw new Error(marker); });
app.post('/api/mememelder/complete', async () => ({}));
for (const path of ['/api/sessions', '/api/transcript', '/api/screenplay/credits', '/api/screenplay/validate', '/api/search/suggest', '/api/cloud']) app.get(path, async () => { if (pool) await pool.query('SELECT pg_sleep(0.005), $1::text', [marker]); return { sessions: [], entries: [], next: null }; });
app.get('/telemetry.json', async () => ({ dsn, release, benchmark_run: 'sdk-private-proof' }));
app.get('/*', async (request, reply) => {
  const path = new URL(request.url, 'http://fixture.test').pathname;
  if (path.startsWith('/api/')) return reply.status(404).send({ error: 'Not found' });
  const filename = resolve(web, path === '/' ? 'index.html' : '.' + path);
  if (!filename.startsWith(web + '/')) return reply.status(404).send();
  try {
    const mime = { '.js': 'application/javascript', '.json': 'application/json', '.css': 'text/css', '.html': 'text/html' };
    reply.type(mime[extname(filename)] ?? 'application/octet-stream'); return await readFile(filename);
  } catch { return reply.status(404).send(); }
});
await app.listen({ host: '127.0.0.1', port: 0 });
let browser;
try {
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  browser = await chromium.launch({ executablePath: process.env.SENTRY_CHROME_BINARY, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage();
  // Deterministic fixture sampling; production retains its configured 0.1 rate.
  await page.addInitScript(() => { Math.random = () => 0.001; window.__TF2_PERF__ = { run: 'sdk-private-proof', stage: 10 }; });
  await page.route('https://o1.ingest.us.sentry.io/**', async route => {
    const text = route.request().postData() ?? '';
    if (text) browserEnvelopes.push(text);
    await route.fulfill({ status: 200, body: '{}', headers: { 'access-control-allow-origin': '*' } });
  });
  await page.route('https://untrusted.invalid/**', async route => {
    requests.push({ external: true, headers: route.request().headers() });
    await route.fulfill({ status: 200, body: '{}', headers: { 'access-control-allow-origin': '*' } });
  });
  page.on('request', request => {
    if (request.url().startsWith(origin + '/api/')) requests.push({ path: new URL(request.url()).pathname,
      probe: new URL(request.url()).searchParams.get('token') === marker, headers: request.headers() });
  });
  await page.goto(origin + '/#sessions?query=' + marker);
  await page.waitForFunction(() => !!globalThis.__SENTRY__);
  const chunk = inventory.assets.find(path => /\/telemetry-/.test(path));
  assert.ok(chunk);
  // Exercise a real compiled project frame without shipping a diagnostic route or fabricated stack.
  await page.evaluate(({ chunk, dsn, release, marker }) => {
    void import(chunk).then(async module => {
      try { await module.traceArchiveAction('cart.zip', undefined); }
      catch (cause) { throw new Error(marker, { cause: new TypeError(marker, { cause }) }); }
    });
  }, { chunk, dsn, release, marker });
  await page.waitForTimeout(500);
  await page.evaluate(async ({ marker, chunk }) => {
    const module = await import(chunk);
    await module.traceArchiveAction('screenplay.pdf', async request => {
      await request('/api/sessions?token=' + marker);
      const unrelated = fetch('/api/cloud?token=' + marker);
      await new Promise(resolve => setTimeout(resolve, 20));
      await request('/api/screenplay/validate?token=' + marker);
      await unrelated;
    });
    await fetch('/api/search?token=' + marker, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: marker }) });
    for (const path of ['/api/transcript', '/api/screenplay/credits', '/api/screenplay/validate', '/api/search/suggest', '/api/cloud']) await fetch(path + '?token=' + marker);
    await fetch('/api/mememelder/complete?token=' + marker, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: marker }) });
    await fetch('/api/unknown?token=' + marker);
    await fetch('https://untrusted.invalid/api/search?token=' + marker);
  }, { marker, chunk });
  await page.waitForTimeout(6500);
  await Sentry.flush(2000);
  const traceRequests = requests.filter(request => request.probe && request.path !== '/api/unknown');
  assert.equal(traceRequests.length, 10);
  for (const request of traceRequests) assert.match(request.headers['sentry-trace'] ?? '', /^[a-f0-9]{32}-[a-f0-9]{16}-[01]$/);
  for (const request of requests.filter(request => request.external || request.path === '/api/unknown')) {
    assert.ok(!request.headers['sentry-trace']); assert.ok(!request.headers.baggage);
  }
  const payloads = browserEnvelopes.flatMap(text => text.split('\n').slice(1).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }));
  const event = payloads.find(item => item.exception?.values?.length === 3 && item.exception.values.some(value => value.stacktrace?.frames?.length));
  assert.ok(event, 'actual browser exception must keep compiled project frames');
  assert.ok(event.debug_meta?.images?.length, 'actual browser SDK must keep injected debug ID');
  let original;
  for (const frame of event.exception.values.flatMap(value => value.stacktrace?.frames ?? [])) {
    const image = event.debug_meta.images.find(image => image.code_file === frame.filename);
    if (!image) continue;
    const map = JSON.parse(await readFile(join(symbols, 'web', frame.filename.replace(/^\//, '') + '.map'), 'utf8'));
    assert.equal(image.debug_id, map.debug_id ?? map.debugId);
    const entry = new SourceMap(map).findEntry(frame.lineno - 1, frame.colno - 1);
    if (entry.originalSource?.endsWith('/src/telemetry-actions.ts')) { original = entry; break; }
  }
  assert.ok(original, 'actual exception must resolve a project action frame');
  const browserText = browserEnvelopes.join('\n');
  const all = [...payloads, ...serverEnvelopes.flatMap(([, entries]) => entries.map(([, body]) => body))];
  const spans = all.flatMap(body => body.items ?? (body.trace_id ? [body] : body.spans ?? []));
  const attr = (span, name) => span.attributes?.[name]?.value ?? span.attributes?.[name] ?? span.data?.[name];
  const byId = new Map(spans.map(span => [span.span_id, span]));
  const beneath = (span, ancestor) => {
    for (let n = 0; span && n < 30; n++, span = byId.get(span.parent_span_id)) if (span.span_id === ancestor.span_id) return true;
    return false;
  };
  const pdf = spans.find(span => span.name === 'screenplay.pdf');
  assert.ok(pdf, 'real async export phase must survive SDK and scrubber');
  const browserChild = spans.find(span => attr(span, 'sentry.op') === 'http.client' && beneath(span, pdf));
  assert.ok(browserChild, 'PDF must parent its browser request');
  const unrelated = spans.filter(span => span.name === 'Browse word cloud' && attr(span, 'sentry.op') === 'http.client');
  assert.ok(unrelated.length >= 2 && unrelated.every(span => !beneath(span, pdf)), 'overlapping unrelated fetch must not inherit the PDF action');
  if (pool) {
    const db = spans.filter(span => attr(span, 'sentry.op') === 'db.query' && beneath(span, pdf));
    assert.ok(db.length >= 2, 'native DB queries before and after async await must descend from actual PDF action');
    assert.ok(db.every(span => attr(span, 'benchmark.run') === 'sdk-private-proof'));
  }

  assert.ok(browserText.includes('Search recordings'), 'request timing must use an authored operation label');
  assert.ok(!browserText.includes(marker), 'private browser values reached SDK transport');
  assert.ok(!JSON.stringify(serverEnvelopes).includes(marker), 'private server values reached SDK transport');
  const trace = traceRequests[0].headers['sentry-trace'].split('-')[0];
  assert.ok(JSON.stringify(serverEnvelopes).includes(trace), 'server did not continue browser trace');
  assert.ok(browserText.includes(trace), 'browser did not export matching request trace');
  console.log(JSON.stringify({ browser: await browser.version(), production_bundles: true,
    browser_errors: payloads.filter(item => item.exception).length, nested_exceptions: event.exception.values.length, original_browser_frame: 'telemetry-actions.ts:' + (original.originalLine + 1),
    same_origin_trace_headers: traceRequests.length, forbidden_trace_headers: 0,
    correlated_trace: true, pdf_phase_ancestor: true, postgres_joined: !!pool, private_markers: 0, hosted_requests: 0 }));
} finally { if (browser) await browser.close(); await app.close(); if (pool) await pool.end(); await Sentry.close(2000); }

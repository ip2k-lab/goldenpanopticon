// Real Chrome against a production build (apps/web/dist or argv[2]): what the browser sends to Sentry
// for errors with no frames in our bundle, and for one raised before the asset inventory arrives.
// Synthetic DSN; envelopes stop at a same-origin relay served here, nothing leaves the machine.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const dist = resolve(process.argv[2] ?? new URL('dist', import.meta.url).pathname);
const release = JSON.parse(await readFile(resolve(dist, 'telemetry-assets.json'), 'utf8')).release;
assert.match(release ?? '', /^[a-f0-9]{40}$/, 'build with SENTRY_RELEASE set to a 40-character SHA');
const dsn = 'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123';
const marker = 'PRIVATE_HANDLE_TRANSCRIPT_SIGNED_QUERY';
let api = () => ({ status: 200 }), inventoryDelay = 0;
const envelopes = [];
const sessions = { sessions: [], total: 0, page: 0, next: false, token: 't' };
const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://fixture.test').pathname;
  if (path === '/telemetry/envelope') { let body = ''; for await (const c of req) body += c; envelopes.push(body); res.writeHead(200); return res.end('{}'); }
  if (path === '/telemetry.json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ dsn, release, relay: '/telemetry/envelope', benchmark_run: '' })); }
  if (path === '/telemetry-assets.json' && inventoryDelay) await new Promise(r => setTimeout(r, inventoryDelay));
  if (path.startsWith('/api/')) {
    const r = api();
    if (r.reset) return req.socket.destroy();
    if (r.hang) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(path === '/api/sessions' ? sessions : { clips: [], count: 0, bytes: 0, token: 't', next: null, expires: '2099-01-01T00:00:00Z', snapshot: 's' }));
  }
  const file = resolve(dist, path === '/' ? 'index.html' : '.' + path);
  if (!file.startsWith(dist + '/')) { res.writeHead(404); return res.end(); }
  try {
    const type = { '.js': 'application/javascript', '.json': 'application/json', '.css': 'text/css', '.html': 'text/html' }[extname(file)];
    const data = await readFile(file); res.writeHead(200, { 'content-type': type ?? 'application/octet-stream' }); res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const sent = () => envelopes.flatMap(text => text.split('\n').slice(1).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }))
  .filter(item => item.exception);
async function run({ apiMode = () => ({ status: 200 }), delay = 0, wait = 1600 }, trigger) {
  envelopes.length = 0; api = apiMode; inventoryDelay = delay;
  const page = await browser.newPage();
  try {
    await page.goto(origin + '/#sessions?token=' + marker);
    await page.waitForFunction(() => !!globalThis.__SENTRY__);
    await page.waitForTimeout(wait);
    await page.evaluate(trigger, marker);
    await page.waitForTimeout(delay + 1500);
  } finally { await page.close(); }
  const events = sent();
  assert.equal(events.length, 1, 'exactly one error event');
  assert.ok(!envelopes.join('\n').includes(marker), 'no private marker reached the transport');
  const [value] = events[0].exception.values;
  return { type: value.type, mechanism: value.mechanism?.type, frames: value.stacktrace?.frames?.length ?? 0, source: events[0].tags?.['error.frames'] };
}
try {
  // A real compiled-frame error raised while the inventory is still on its way.
  const early = await run({ delay: 1200, wait: 0 }, async () => {
    const mod = await import(performance.getEntriesByType('resource').map(e => e.name).find(n => /\/assets\/telemetry-/.test(n)));
    void mod.traceArchiveAction('cart.zip', undefined);
  });
  assert.ok(early.frames > 0, 'an error before the inventory arrives keeps its compiled frames');
  assert.equal(early.source, 'app');
  // Failures with no frames in our bundle each keep a distinct, data-free shape.
  const cases = {
    abort: await run({ apiMode: () => ({ hang: true }) }, m => { const c = new AbortController(); void fetch('/api/never?q=' + m, { signal: c.signal }); setTimeout(() => c.abort(), 50); }),
    timeout: await run({ apiMode: () => ({ hang: true }) }, m => { void fetch('/api/never?q=' + m, { signal: AbortSignal.timeout(50) }); }),
    nonError: await run({}, m => { void Promise.reject(m); }),
    foreign: await run({}, m => { setTimeout(() => { throw new Error(m); }); }),
    messageOnly: await run({}, m => { window.dispatchEvent(new ErrorEvent('error', { message: m })); }),
  };
  // abort() ran in the injected script, so its frames exist but are not ours; the timeout's exception has none.
  assert.deepEqual(cases.abort, { type: 'AbortError', mechanism: 'auto.browser.global_handlers.onunhandledrejection', frames: 0, source: 'other' });
  assert.deepEqual(cases.timeout, { type: 'TimeoutError', mechanism: 'auto.browser.global_handlers.onunhandledrejection', frames: 0, source: 'none' });
  assert.deepEqual(cases.nonError, { type: 'UnhandledRejection', mechanism: 'auto.browser.global_handlers.onunhandledrejection', frames: 0, source: 'none' });
  assert.deepEqual(cases.foreign, { type: 'Error', mechanism: 'auto.browser.global_handlers.onerror', frames: 0, source: 'other' });
  assert.deepEqual(cases.messageOnly, { type: 'Error', mechanism: 'auto.browser.global_handlers.onerror', frames: 0, source: 'other' });
  console.log(JSON.stringify({ browser: await browser.version(), early, ...cases }));
} finally { await browser.close(); server.close(); }

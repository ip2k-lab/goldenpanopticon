// Real SDK + Fastify 5 + native HTTP, no external transport, no database or corpus.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as Sentry from '@sentry/node';
import { serverTelemetryOptions } from '../dist/telemetry.js';
const root = fileURLToPath(new URL('../dist/', import.meta.url));
const envelopes = [];
const marker = 'PRIVATE_HANDLE_TRANSCRIPT_COOKIE_SQL';
const options = serverTelemetryOptions('https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123',
  'c'.repeat(40), root, new Set(readdirSync(root).filter(name => name.endsWith('.js'))));
Sentry.init({ ...options, tracesSampleRate: 1,
  transport: () => ({ send: async envelope => { envelopes.push(envelope); return {}; }, flush: async () => true }),
});
const { default: Fastify } = await import('fastify');
const { buildServer } = await import('../dist/server.js');
const app = Fastify();
app.setErrorHandler((_error, _request, reply) => reply.status(500).send({ error: 'Request failed' }));
app.post('/api/search', async () => {
  Sentry.setContext('private', { body: marker });
  try { buildServer({}, '', ''); }
  catch (cause) { throw new TypeError(marker, { cause: new Error(marker, { cause }) }); }
});
app.get('/api/sessions', async () => ({ ok: true }));
const { NoCatalogError } = await import('../dist/catalog.js');
const { MediaError } = await import('../dist/media-store.js');
app.get('/api/cloud', async () => { throw new NoCatalogError(); });
app.get('/api/screenplay/credits', async () => { throw new MediaError('media_integrity'); });
await app.listen({ host: '127.0.0.1', port: 0 });
try {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const trace = '1'.repeat(32), parent = '2'.repeat(16);
  const response = await fetch(base + '/api/search?text=' + marker, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: marker, authorization: marker,
      'sentry-trace': trace + '-' + parent + '-1',
      baggage: 'sentry-transaction=' + marker + ',sentry-user_segment=' + marker },
    body: JSON.stringify({ text: marker, steamid: marker }),
  });
  assert.equal(response.status, 500);
  assert.equal((await fetch(base + '/api/sessions?handle=' + marker)).status, 200);
  assert.equal((await fetch(base + '/api/cloud?handle=' + marker)).status, 500);
  assert.equal((await fetch(base + '/api/screenplay/credits?handle=' + marker)).status, 500);
  // A real exception from shipped project code, with no probe route added to the product.
  try { buildServer({}, '', ''); assert.fail('invalid configuration must throw'); }
  catch (error) { Sentry.captureException(error); }
  await Sentry.flush(2000);
  const serialized = JSON.stringify(envelopes);
  assert.ok(!serialized.includes(marker), 'private request/context values reached SDK transport');
  const items = envelopes.flatMap(([, entries]) => entries);
  const errors = items.filter(([header]) => header.type === 'event').map(([, event]) => event);
  assert.equal(errors.length, 4, 'three route exceptions and one project configuration exception');
  const routeError = errors.find(error => error.exception.values.at(-1).value === 'TypeError');
  assert.ok(routeError);
  assert.deepEqual(routeError.tags, { 'http.status': '500', 'error.group': 'TypeError' });
  const grouped = Object.fromEntries(errors.map(error => [error.tags?.['error.group'], error]));
  assert.equal(grouped['HttpError:503']?.tags['error.expected'], 'no_catalog', 'the expected 503 is tagged for alert exclusion');
  assert.equal(grouped['MediaBrokerError:media_integrity']?.tags['media.error'], 'media_integrity');
  assert.deepEqual(grouped['MediaBrokerError:media_integrity']?.fingerprint, ['{{ default }}', 'MediaBrokerError:media_integrity']);
  assert.equal(routeError.exception.values.length, 3, 'real nested causes must survive SDK and scrubber');
  assert.ok(routeError.exception.values.flatMap(value => value.stacktrace?.frames ?? []).some(frame => frame.filename === root + 'server.js'));
  if (process.argv.includes('--require-debug-ids')) assert.ok(routeError.debug_meta?.images?.some(image => image.code_file === root + 'server.js')); 
  assert.equal(routeError.contexts?.trace?.trace_id, trace, 'incoming safe trace identity is retained');
  const projectError = errors.find(error => error.tags?.['error.group'] === 'Error');
  assert.ok(projectError.exception.values[0].stacktrace.frames.some(frame => frame.filename === root + 'server.js'));
  if (process.argv.includes('--require-debug-ids')) {
    assert.ok(projectError.debug_meta?.images?.some(image => image.code_file === root + 'server.js' && image.debug_id), 'actual SDK must retain injected project debug ID');
  }
  let originalFrame;
  if (process.env.SENTRY_SYMBOLS_DIR) {
    const frame = projectError.exception.values[0].stacktrace.frames.find(frame => frame.filename === root + 'server.js');
    const map = JSON.parse(readFileSync(process.env.SENTRY_SYMBOLS_DIR + '/api/server.js.map', 'utf8'));
    const image = projectError.debug_meta.images.find(image => image.code_file === root + 'server.js');
    assert.equal(image.debug_id, map.debug_id ?? map.debugId);
    const entry = new SourceMap(map).findEntry(frame.lineno - 1, frame.colno - 1);
    assert.ok(entry.originalSource.endsWith('/server.ts'));
    assert.ok(entry.originalLine >= 0);
    originalFrame = 'server.ts:' + (entry.originalLine + 1);
  }
  assert.ok(items.some(([header]) => header.type === 'span' || header.type === 'transaction'), 'actual request timing was recorded');
  const spans = items.flatMap(([header, payload]) => header.type === 'span' ? payload.items ?? [payload] : []);
  const op = span => { const value = span.attributes?.['sentry.op']; return value?.value ?? value; };
  const sessions = spans.find(span => span.is_segment && span.name === 'List sessions');
  assert.ok(sessions, 'a real request still yields its named segment: ' + JSON.stringify(spans.map(span => span.name)));
  assert.equal(op(sessions), 'http.server');
  assert.ok(spans.filter(span => !span.is_segment && op(span) === 'http.server').length === 0, 'child spans are not counted as requests');
  console.log(JSON.stringify({ fastify_major: 5, errors: errors.length, nested_exceptions: routeError.exception.values.length, private_markers: 0,
    trace_continuation: true, original_frame: originalFrame, timing_items: items.filter(([header]) => ['span', 'transaction'].includes(header.type)).length }));
} finally { await app.close(); await Sentry.close(2000); }

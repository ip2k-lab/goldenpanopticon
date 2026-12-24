// The broker's Sentry allowlist, with planted synthetic markers. No SDK, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorEvent } from '@sentry/node';
import {
  FAILURE_REASONS, failureLabel, loopbackTunnel, publicDsn, safeBrokerError, safeBrokerSpan, telemetryMode,
} from '../src/broker-telemetry-policy.js';
import { UsageError } from '../src/config.js';
import { InventoryFailure } from '../src/inventory.js';

const here = dirname(fileURLToPath(import.meta.url));
// Synthetic only: the Steam ID shapes, plus store values the broker must never send.
const MARKERS = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]',
  'synthetic-bucket-marker', 'blobs/' + 'ab'.repeat(32) + '.wav', 'ab'.repeat(32), 'cd'.repeat(16),
  'https://synthetic-endpoint.invalid', 'AKIASYNTHETICMARKER', '/run/tf2-media/api.sock'];
const secret = MARKERS.join(' ');
const release = 'c'.repeat(40);
const root = '/usr/local/lib/tf2-media-broker/release/apps/media-broker/dist/';
const id = 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e';
const noMarkers = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const marker of MARKERS) assert.ok(!text.includes(marker), marker);
};

test('the relay must be literal 127.0.0.1 /envelope and the DSN a public key', () => {
  assert.equal(loopbackTunnel('http://127.0.0.1:8789/envelope'), 'http://127.0.0.1:8789/envelope');
  for (const url of ['http://localhost:8789/envelope', 'http://[::1]:8789/envelope', 'https://127.0.0.1:8789/envelope',
    'http://127.0.0.1:8789/other', 'http://u@127.0.0.1:8789/envelope', 'http://127.0.0.1:8789/envelope?k=' + MARKERS[0],
    'http://127.0.0.1:8789/envelope#x', 'http://synthetic-endpoint.invalid/envelope', undefined, '', 42])
    assert.equal(loopbackTunnel(url), undefined, String(url));
  assert.ok(publicDsn('https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123'));
  for (const dsn of ['https://private:secret@o1.ingest.us.sentry.io/123', 'http://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123',
    'https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123?x=1', undefined])
    assert.ok(!publicDsn(dsn), String(dsn));
  assert.equal(telemetryMode(['node', 'main.js', 'inventory', 'n0nce-synthetic']), 'inventory');
  assert.equal(telemetryMode(['node', 'main.js', 'serve']), 'serve');
  assert.equal(telemetryMode(['node', 'main.js']), 'serve');
});

test('an error event keeps class, app frames, debug ID, trace identity and fixed tags only', () => {
  const event = safeBrokerError({
    type: undefined, message: secret, user: { id: MARKERS[0] }, tags: { bucket: MARKERS[3] }, extra: { key: MARKERS[4] },
    request: { url: MARKERS[7], headers: { authorization: MARKERS[8] } }, breadcrumbs: [{ message: secret }],
    contexts: { trace: { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), data: { key: MARKERS[4] } }, runtime: { name: secret } },
    exception: { values: [{ type: 'S3ServiceException', value: secret, mechanism: { type: MARKERS[0], handled: true },
      stacktrace: { frames: [
        { filename: 'file://' + root + 'main.js', function: MARKERS[2], lineno: 3, colno: 4, vars: { key: MARKERS[4] } },
        { filename: root + 'node_modules/' + MARKERS[3] + '.js', lineno: 1 },
        { filename: '/var/lib/' + MARKERS[5] + '.js', lineno: 1, context_line: secret },
      ] } }] },
    debug_meta: { images: [
      { type: 'sourcemap', code_file: 'file://' + root + 'main.js', debug_id: id },
      { type: 'sourcemap', code_file: root + MARKERS[3] + '.js', debug_id: id },
    ] },
  } as ErrorEvent, { originalException: Object.assign(new Error(secret), { code: MARKERS[0] }) }, release, 'serve', root,
  new Set(['main.js']));
  noMarkers(event);
  const value = event.exception!.values![0]!;
  assert.equal(value.type, 'Error');
  assert.equal(value.value, 'Error');
  assert.deepEqual(value.stacktrace?.frames, [{ filename: root + 'main.js', lineno: 3, colno: 4, in_app: true }]);
  assert.deepEqual(event.debug_meta, { images: [{ type: 'sourcemap', code_file: root + 'main.js', debug_id: id }] });
  assert.deepEqual(event.contexts, { trace: { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16) } });
  assert.deepEqual(event.tags, { 'broker.mode': 'serve', 'error.class': 'Error' });
  assert.equal(event.release, release);
  assert.equal(event.transaction, 'Media broker');
  assert.equal(event.user, undefined);
  assert.equal(event.request, undefined);
  assert.equal(event.breadcrumbs, undefined);
});

test('fixed reasons and system codes become tags and the fingerprint; any other message is dropped', () => {
  const inventory = (error: unknown, type: string) => safeBrokerError({ type: undefined,
    exception: { values: [{ type, value: (error as Error).message }] } } as ErrorEvent,
  { originalException: error }, release, 'inventory', root, new Set());
  const store = inventory(new InventoryFailure('store denied'), 'InventoryFailure');
  assert.deepEqual(store.tags, { 'broker.mode': 'inventory', 'error.class': 'InventoryFailure', 'error.reason': 'store denied' });
  assert.deepEqual(store.fingerprint, ['media-broker', 'inventory', 'InventoryFailure', 'store denied']);
  assert.equal(store.transaction, 'Media inventory');
  const planted = inventory(new InventoryFailure(`listing entry ${MARKERS[4]}`), 'InventoryFailure');
  noMarkers(planted);
  assert.equal(planted.tags?.['error.reason'], undefined);
  const usage = inventory(new UsageError('MEDIA_S3_BUCKET is required'), 'UsageError');
  assert.equal(usage.tags?.['error.reason'], 'MEDIA_S3_BUCKET is required');
  const system = inventory(Object.assign(new Error(`listen ${MARKERS[9]}`), { code: 'EADDRINUSE' }), 'Error');
  noMarkers(system);
  assert.equal(system.tags?.['error.code'], 'EADDRINUSE');
  assert.deepEqual(system.fingerprint, ['media-broker', 'inventory', 'Error', 'EADDRINUSE']);
  // A plain Error never contributes its message, even one that equals a fixed reason.
  assert.deepEqual(failureLabel(new Error('store denied')), { type: 'Error' });
  assert.deepEqual(failureLabel(undefined, MARKERS[0]), { type: 'Error' });
  assert.deepEqual(failureLabel(null), { type: 'Error' });
});

test('every fixed UsageError and InventoryFailure text in the source is on the reason list', () => {
  const texts: string[] = [];
  for (const file of ['config.ts', 'main.ts', 'inventory.ts']) {
    const source = readFileSync(join(here, '../src', file), 'utf8');
    for (const match of source.matchAll(/new (?:UsageError|InventoryFailure)\((['`])((?:(?!\1).)*)\1\)/g)) texts.push(match[2]!);
  }
  assert.ok(texts.length >= 15, `found ${texts.length}`);
  for (const text of texts) {
    if (text.includes('${')) {
      // Templates: `${name} is required` and `store ${code}`; their expansions are listed.
      const pattern = new RegExp('^' + text.replace(/[.*+?^()|[\]\\]/g, '\\$&').replace(/\$\{[^}]+\}/g, '.+') + '$');
      assert.ok([...FAILURE_REASONS].some((reason) => pattern.test(reason)), text);
    } else assert.ok(FAILURE_REASONS.has(text), text);
  }
  for (const reason of FAILURE_REASONS) assert.ok(!/[0-9a-f]{32}|STEAM_|\[U:|7656119/.test(reason), reason);
});

test('a span keeps a fixed name and op, the method and status, and nothing from the URL or the store', () => {
  const span = (name: string, attributes: Record<string, unknown>, is_segment: boolean) => safeBrokerSpan({
    name, trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'e'.repeat(16), start_timestamp: 1, end_timestamp: 2,
    is_segment, status: 'ok', attributes: attributes as never,
    links: [{ trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), attributes: { key: MARKERS[4] } }],
  } as never, release);
  const read = span(`GET /${MARKERS[4]}`, { 'sentry.op': 'http.server', 'http.request.method': 'GET',
    'http.response.status_code': 206, 'url.full': MARKERS[7] + '/' + MARKERS[4], 'url.path': '/' + MARKERS[4],
    'http.request.header.range': 'bytes=0-1', 'server.address': MARKERS[9], 'user_agent.original': MARKERS[0] }, true);
  noMarkers(read);
  assert.equal(read.name, 'Media read');
  assert.deepEqual(read.attributes, { 'sentry.op': 'http.server', 'sentry.release': release, 'sentry.environment': 'production',
    'http.request.method': 'GET', 'http.response.status_code': 206 });
  assert.equal(read.parent_span_id, 'e'.repeat(16));
  assert.equal((read as { links?: unknown }).links, undefined);
  assert.equal(span('x', { 'sentry.op': 'http.server', 'http.request.method': 'HEAD' }, true).name, 'Media probe');
  assert.equal(span('x', { 'sentry.op': 'http.server', 'http.request.method': MARKERS[0] }, true).name, 'Media request');
  const inner = span(MARKERS[3], { 'sentry.op': 'http.client', 'url.full': MARKERS[7], 'http.response.status_code': 403 }, false);
  noMarkers(inner);
  assert.equal(inner.name, 'Broker internal step');
  assert.deepEqual(inner.attributes, { 'sentry.op': 'broker.internal', 'sentry.release': release, 'sentry.environment': 'production' });
});

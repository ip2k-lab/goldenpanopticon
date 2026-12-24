// Real SDK, real node transport, loopback tunnel: the transport guard alone, with the span policy replaced by
// one that throws and one that returns nothing. The SDK sends the raw span in both cases (`|| span`).
// Synthetic markers only. Prints a JSON summary.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import * as Sentry from '@sentry/node';
import { serverTelemetryOptions } from '../dist/telemetry.js';
import { resetDropReports } from '../dist/telemetry-envelope.js';

const markers = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]', 'PRIVATE_HANDLE_TRANSCRIPT'];
const marker = markers.join('_');
const release = 'c'.repeat(40);
const dsn = 'https://' + 'Ab'.repeat(16) + '@o1.ingest.us.sentry.io/relay/123';
const bodies = [];
const stub = createServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const wire = Buffer.concat(chunks);
    bodies.push(request.headers['content-encoding'] === 'gzip' ? gunzipSync(wire) : wire);
    response.writeHead(200).end('{}');
  });
});
stub.listen(0, '127.0.0.1');
await once(stub, 'listening');
const tunnel = 'http://127.0.0.1:' + stub.address().port + '/envelope';
const parse = raw => raw.toString().split('\n').filter(Boolean).map(line => JSON.parse(line));
const reports = [];
resetDropReports(line => reports.push(line));

const summary = {};
try {
  for (const [mode, beforeSendSpan] of [['throws', () => { throw new Error(marker); }], ['returns_null', () => null]]) {
    bodies.length = 0;
    Sentry.init({ ...serverTelemetryOptions(dsn, release, '/none/', new Set()), tracesSampleRate: 1, tunnel, beforeSendSpan });
    Sentry.setUser({ id: markers[0], username: markers[1], email: markers[2] });
    Sentry.getGlobalScope().setAttributes({ private: marker });
    // A request span whose raw name and URL carry markers, one whose raw name is already a fixed label, and an error.
    Sentry.startSpan({ name: 'GET /api/sessions?handle=' + marker, op: 'http.server', attributes: { 'url.full': 'https://x.test/?h=' + marker } }, () => {});
    Sentry.startSpan({ name: 'List sessions', op: 'http.server', attributes: { 'url.full': 'https://x.test/api/sessions?h=' + marker, 'http.response.status_code': 200 } },
      () => { Sentry.captureException(new TypeError(marker)); });
    await Sentry.flush(5000);
    await Sentry.close(5000);
    assert.ok(bodies.length > 0, mode + ': the tunnel received envelopes');
    for (const raw of bodies) for (const m of markers) assert.ok(!raw.toString().includes(m), mode + ': marker crossed the wire: ' + m);
    const lines = bodies.map(parse);
    for (const [headers] of lines) assert.equal(headers.dsn, dsn, mode + ': dsn header');
    const items = lines.flatMap(([, ...rest]) => { const out = []; for (let i = 0; i < rest.length; i += 2) out.push([rest[i], rest[i + 1]]); return out; });
    const spans = items.filter(([header]) => header.type === 'span').flatMap(([, payload]) => payload.items);
    const events = items.filter(([header]) => header.type === 'event');
    assert.equal(events.length, 1, mode + ': the error event still arrives');
    assert.deepEqual(spans.map(span => span.name), ['List sessions'], mode + ': the raw span with a marker name is dropped; the fixed-label one is rebuilt');
    assert.deepEqual(Object.keys(spans[0].attributes).sort(), ['http.response.status_code', 'sentry.environment', 'sentry.op', 'sentry.release'], mode + ': attributes');
    summary[mode] = { envelopes: bodies.length, spans: spans.length, events: events.length };
  }
  assert.deepEqual(reports, ['{"event":"telemetry_item_dropped","type":"span"}'], 'the dropped raw span is reported once, by type only');
  console.log(JSON.stringify({ span_guard_runtime: 'passed', ...summary, marker_on_wire: false }));
} finally { stub.close(); resetDropReports(); }

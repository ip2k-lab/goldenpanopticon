import { propagationTargets } from '../src/telemetry-routes.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorGroup, publicDsn, serverTunnel, requestOperation, safeServerError, safeServerSpan } from '../src/telemetry-policy.js';

test('API telemetry retains exact app debug IDs and trace identity without private context', () => {
  const marker = 'SECRET_HANDLE_TRANSCRIPT_QUERY';
  const id = 'ed6d1863-49c5-46d9-8121-3bcf4c8fd21e';
  const root = '/app/apps/api/dist/';
  const event = safeServerError({ type: undefined, message: marker, user: { username: marker },
    request: { url: marker, data: marker, headers: { authorization: marker } },
    breadcrumbs: [{ message: marker }], contexts: { trace: { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), data: { secret: marker } }, runtime: { name: marker } },
    exception: { values: [{ type: marker, value: marker, stacktrace: { frames: [
      { filename: root + 'server.js', function: marker, lineno: 2, colno: 3 },
      { filename: root + marker + '.js', lineno: 2 }, { filename: '/private/' + marker },
    ] } }] }, debug_meta: { images: [
      { type: 'sourcemap', code_file: 'file://' + root + 'server.js', debug_id: id },
      { type: 'sourcemap', code_file: root + marker + '.js', debug_id: id },
    ] } }, 'c'.repeat(40), root, new Set(['server.js']));
  assert.ok(!JSON.stringify(event).includes(marker));
  assert.equal(event.debug_meta?.images?.length, 1);
  assert.equal(event.contexts?.trace?.trace_id, 'a'.repeat(32));
  assert.equal(event.exception?.values?.[0]?.stacktrace?.frames?.[0]?.filename, root + 'server.js');
});

test('API request sampling labels and spans cannot contain route values or SQL', () => {
  assert.ok(publicDsn('https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123'));
  assert.ok(!publicDsn('https://private:secret@example.test/123'));
  assert.equal(serverTunnel('http://127.0.0.1:8789/envelope'), 'http://127.0.0.1:8789/envelope');
  for (const url of ['http://localhost:8791/envelope', 'http://[::1]:8792/envelope']) assert.equal(serverTunnel(url), url);
  for (const url of ['http://evil.test/envelope', 'http://127.0.0.1:8790/other', 'http://user@localhost/envelope', 'http://localhost:99999/envelope', 'http://127.0.0.1:8789/envelope?token=x']) assert.equal(serverTunnel(url), undefined);
  const marker = 'SECRET_HANDLE_TRANSCRIPT_QUERY';
  assert.equal(requestOperation('/api/search?q=' + marker), 'Search recordings');
  assert.equal(requestOperation('/unrecognized/' + marker), undefined);
  assert.equal(requestOperation('/api/screenplay/paperXpdf'), undefined);
  const targets=propagationTargets('https://synthetic.invalid');
  assert.ok(targets.some(pattern=>pattern.test('/api/screenplay/paper?token='+marker)));
  assert.ok(targets.some(pattern=>pattern.test('https://synthetic.invalid/api/screenplay/paper.pdf?token='+marker)));
  for (const path of ['/api/screenplay/paper', '/api/screenplay/paper.pdf', '/api/screenplay/credits', '/api/screenplay/validate', '/api/search/suggest', '/api/mememelder/complete', '/api/cloud']) assert.ok(requestOperation(path));
  for (const path of ['/health', '/api/health', '/api/speakers/id/avatar', '/assets/chunk.js']) assert.equal(requestOperation(path), undefined);
  const span = safeServerSpan({ name: marker, trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16),
    start_timestamp: 1, end_timestamp: 2, is_segment: true,
    attributes: { 'url.full': 'https://private.test/api/search?q=' + marker, 'db.statement': marker, 'http.response.status_code': 200 },
    links: [{ span_id: 'b'.repeat(16), trace_id: 'a'.repeat(32), attributes: { private: marker } }], status: 'ok' }, 'c'.repeat(40));
  assert.equal(span.name, 'Search recordings');
  assert.ok(!JSON.stringify(span).includes(marker));
});

test('paper diagnostics admit only fixed phase names and finite nonnegative timing fields', () => {
  const scrub = (name: string, op: string, value: unknown, kind = 'PRIVATE_PATH') => safeServerSpan({
    name, trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), start_timestamp: 1, end_timestamp: 2,
    is_segment: false, status: 'ok', attributes: { 'sentry.op': op,
      'paper.event_loop_active_ms': value, 'paper.event_loop_delay_max_ms': 23,
      'paper.file.kind': kind,
      'private.path': 'PRIVATE_PATH', 'paper.unknown_ms': 99 },
  }, 'c'.repeat(40));
  const valid = scrub('paper.request', 'screenplay.paper', 45);
  assert.equal(valid.name, 'paper.request');
  assert.equal(valid.attributes['paper.event_loop_active_ms'], 45);
  assert.equal(valid.attributes['paper.event_loop_delay_max_ms'], 23);
  for (const value of [-1, NaN, Infinity, 'PRIVATE_PATH']) assert.equal(scrub('paper.request', 'screenplay.paper', value).attributes['paper.event_loop_active_ms'], undefined);
  assert.ok(!JSON.stringify(valid).includes('PRIVATE_PATH'));
  // An unrecognised child span keeps neither its name nor http.server: it is an internal step.
  assert.equal(scrub('PRIVATE_PATH', 'screenplay.paper', 1).name, 'API internal step');
  assert.equal(scrub('PRIVATE_PATH', 'screenplay.paper', 1).attributes['sentry.op'], 'api.internal');
  assert.equal(scrub('paper.file.open', 'screenplay.paper', 1, 'pages.bin').attributes['paper.file.kind'], 'pages.bin');
  assert.equal(scrub('paper.file.open', 'screenplay.paper', 1).attributes['paper.file.kind'], undefined);
  for (const name of ['serving.authority.read', 'serving.authority.wait']) assert.equal(scrub(name, 'serving.authority', 1).name, name);
});

test('media failures and broker requests reach telemetry without a digest, socket path or bucket', async () => {
  const { MediaError } = await import('../src/media-store.js');
  const { serverTelemetryOptions } = await import('../src/telemetry.js');
  const sha = 'd'.repeat(64);
  const privateText = [sha, '/run/tf2-media/api.sock', 'blobs/', 'synthetic-bucket'];
  const options = serverTelemetryOptions('https://' + 'a'.repeat(32) + '@o1.ingest.us.sentry.io/123', 'c'.repeat(40), '/app/apps/api/dist/', new Set());
  // No outgoing HTTP instrumentation, so a broker request never becomes a span or breadcrumb.
  assert.equal(options.maxBreadcrumbs, 0);
  assert.ok(!(options.integrations as { name: string }[]).some((i) => i.name === 'Http'));
  const error = new MediaError('media_integrity');
  assert.equal(error.message, 'Media unavailable');
  const event = safeServerError({ type: undefined, message: error.message,
    exception: { values: [{ type: 'Error', value: `GET /blobs/${sha}.wav via /run/tf2-media/api.sock synthetic-bucket` }] },
  }, 'c'.repeat(40), '/app/apps/api/dist/', new Set());
  const span = safeServerSpan({ name: `GET /blobs/${sha}.wav`, trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16),
    start_timestamp: 1, end_timestamp: 2, is_segment: false,
    attributes: { 'sentry.op': 'http.client', 'url.full': `http://localhost/blobs/${sha}.wav`, 'server.address': '/run/tf2-media/api.sock' },
    status: 'ok' }, 'c'.repeat(40));
  for (const value of privateText) {
    assert.ok(!JSON.stringify(event).includes(value), value);
    assert.ok(!JSON.stringify(span).includes(value), value);
  }
});

test('server errors group by fixed status, SQLSTATE and broker code, never by message', async () => {
  const { HttpError, NoCatalogError } = await import('../src/catalog.js');
  const { MediaError } = await import('../src/media-store.js');
  // Synthetic markers only: the three Steam ID shapes and a fake statement.
  const markers = ['STEAM_0:1:12345', '76561190000012345', '[U:1:12345]', 'SELECT secret FROM private_marker'];
  const secret = markers.join(' ');
  const root = '/app/apps/api/dist/';
  const event = (original: unknown) => safeServerError({ type: undefined, message: secret,
    exception: { values: [{ type: 'Error', value: secret }] } }, 'c'.repeat(40), root, new Set(), original);
  const pg = Object.assign(new Error(secret), { code: '42P01', severity: 'ERROR', routine: 'parserOpenTable', detail: secret,
    where: secret, table: markers[0], schema: markers[1] });
  const cases: [unknown, Record<string, string>, string][] = [
    [new NoCatalogError(), { 'http.status': '503', 'error.expected': 'no_catalog', 'error.group': 'HttpError:503' }, 'HttpError:503'],
    [new HttpError(503, secret), { 'http.status': '503', 'error.group': 'HttpError:503' }, 'HttpError:503'],
    [new MediaError('media_integrity'), { 'http.status': '503', 'media.error': 'media_integrity', 'error.group': 'MediaBrokerError:media_integrity' }, 'MediaBrokerError:media_integrity'],
    [pg, { 'http.status': '500', 'db.sqlstate': '42P01', 'error.group': 'PostgresError:42P01' }, 'PostgresError:42P01'],
    // Overload SQLSTATEs map to the public 503.
    [Object.assign(new Error(secret), { code: '57014', severity: 'ERROR', routine: 'ProcessInterrupts' }), { 'http.status': '503', 'db.sqlstate': '57014', 'error.group': 'PostgresError:57014' }, 'PostgresError:57014'],
    // A server error without a routine field (the R field is optional on the wire) still groups by SQLSTATE.
    [Object.assign(new Error(secret), { code: '23505', severity: 'ERROR' }), { 'http.status': '500', 'db.sqlstate': '23505', 'error.group': 'PostgresError:23505' }, 'PostgresError:23505'],
    // A system errno is five capitals too, but has no PostgreSQL shape.
    [Object.assign(new Error(secret), { code: 'EPIPE' }), { 'http.status': '500', 'error.group': 'Error' }, 'Error'],
    [Object.assign(new Error(secret), { code: markers[0], statusCode: 500 }), { 'http.status': '500', 'error.group': 'HttpError:500' }, 'HttpError:500'],
    [undefined, { 'http.status': '500', 'error.group': 'Error' }, 'Error'],
  ];
  for (const [original, tags, label] of cases) {
    const safe = event(original);
    assert.deepEqual(safe.tags, tags, label);
    assert.deepEqual(safe.fingerprint, ['{{ default }}', label]);
    for (const marker of markers) assert.ok(!JSON.stringify(safe).includes(marker), marker);
  }
  assert.equal(errorGroup(new TypeError(secret), 'TypeError').label, 'TypeError');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkContext } from '../src/telemetry-benchmark.js';
import { cartStreamTiming } from '../src/cart-stream-timing.js';
import { safeServerSpan } from '../src/telemetry-policy.js';

test('only exact operator campaign and bounded ladder stages become telemetry context', () => {
  const run = 'matched-test-20261117';
  assert.deepEqual(benchmarkContext(run, '75', run), { run, stage: 75 });
  for (const stage of [0, 1, 74, 76, 101, '075', '10-secret', 10025]) {
    assert.equal(benchmarkContext(run, stage, run), undefined);
  }
  for (const configured of [undefined, '', 'PRIVATE_HANDLE', 'bad campaign']) {
    assert.equal(benchmarkContext(run, 10, configured), undefined);
  }
  assert.equal(benchmarkContext('different-run', 10, run), undefined);
});

test('native database spans retain useful categories and discard statements and credentials', () => {
  const secret = 'PRIVATE_SQL_STEAM_TRANSCRIPT';
  for (const [name, expected] of [['pg-pool.connect', 'db.pool'], ['pg.connect', 'db.connection'], [secret, 'db.query']]) {
    const span = safeServerSpan({ trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'c'.repeat(16),
      start_timestamp: 1, end_timestamp: 2, is_segment: false, status: 'error', name,
      attributes: { 'sentry.op': 'db', 'db.operation.name': 'SELECT', 'db.query.text': secret,
        'db.connection_string': secret, 'db.user': secret },
    }, 'd'.repeat(40), { run: 'matched-test', stage: 10 });
    assert.equal(span.attributes['sentry.op'], expected);
    assert.equal(span.attributes['benchmark.stage'], 10);
    assert.equal(span.parent_span_id, 'c'.repeat(16));
    assert.ok(!JSON.stringify(span).includes(secret));
  }
});


test('ZIP phase totals account for disjoint elapsed intervals and expose only numeric timings', () => {
  let now = 5;
  const clock = cartStreamTiming(() => now);
  now = 12; clock.finishPhase('cart.zip.authorization_ms');
  now = 17; clock.finishPhase('cart.zip.media_read_ms');
  now = 26; clock.finishPhase('cart.zip.wav_entry_ms');
  now = 29; clock.finishPhase('cart.zip.authorization_ms');
  assert.deepEqual(clock.totals, {
    'cart.zip.authorization_ms': 10, 'cart.zip.media_read_ms': 5, 'cart.zip.wav_entry_ms': 9,
  });
  const wire = {
    trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'c'.repeat(16),
    start_timestamp: 1, end_timestamp: 2, is_segment: false, status: 'ok' as const,
    name: 'cart.zip.stream', attributes: { 'sentry.op': 'archive.export', ...clock.totals,
      'cart.zip.metadata_entry_ms': 'private', 'cart.zip.finalize_ms': -1, 'cart.zip.filename': 'private' },
  };
  const attrs = safeServerSpan(wire, 'd'.repeat(40)).attributes;
  assert.equal(attrs['cart.zip.authorization_ms'], 10);
  assert.equal(attrs['cart.zip.wav_entry_ms'], 9);
  assert.equal(attrs['cart.zip.media_read_ms'], 5);
  assert(!('cart.zip.metadata_entry_ms' in attrs));
  assert(!('cart.zip.finalize_ms' in attrs));
  assert(!('cart.zip.filename' in attrs));
  assert(!('cart.zip.wav_entry_ms' in safeServerSpan({ ...wire, name: 'unrelated' }, 'd'.repeat(40)).attributes));
});

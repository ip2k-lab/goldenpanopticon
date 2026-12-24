import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { cartStreamTiming, cartStreamTimingFields } from '../src/cart-stream-timing.js';
import { safeServerSpan } from '../src/telemetry-policy.js';

test('sampled ZIP records media read time and loop diagnostics as numbers only', async () => {
  let now = 0;
  const timing = cartStreamTiming(() => now, true);
  now = 3; timing.finishPhase('cart.zip.authorization_ms');
  now = 10; timing.finishPhase('cart.zip.media_read_ms');
  now = 12; timing.finishPhase('cart.zip.wav_entry_ms');
  assert.equal(timing.totals['cart.zip.media_read_ms'], 7);
  assert.ok(!cartStreamTimingFields.some((key) => key.startsWith('cart.zip.fs_')), 'No filesystem phases remain');
  await setImmediate();
  timing.finishDiagnostics();
  const finished = { ...timing.totals };
  timing.finishDiagnostics();
  assert.deepEqual(timing.totals, finished);
  assert.ok(Number.isFinite(timing.totals['cart.zip.event_loop_active_ms']));
  assert.ok(Number.isFinite(timing.totals['cart.zip.event_loop_idle_ms']));
  for (const value of Object.values(timing.totals)) assert.ok(value >= 0);
});

test('ZIP diagnostics allow numeric metrics only on the exact archive span', () => {
  const fields = Object.fromEntries(cartStreamTimingFields.map(key => [key, 1]));
  const wire = {
    trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'c'.repeat(16),
    start_timestamp: 1, end_timestamp: 2, is_segment: false, status: 'ok' as const,
    name: 'cart.zip.stream', attributes: { 'sentry.op': 'archive.export', ...fields,
      'cart.zip.media_path': 'PRIVATE_PATH', 'cart.zip.media_read_ms': 'PRIVATE_TEXT',
      'cart.zip.event_loop_delay_mean_ms': NaN },
  };
  const safe = safeServerSpan(wire, 'd'.repeat(40));
  for (const key of cartStreamTimingFields) {
    if (key === 'cart.zip.media_read_ms' || key === 'cart.zip.event_loop_delay_mean_ms') {
      assert.ok(!(key in safe.attributes));
    } else assert.equal(safe.attributes[key], 1);
  }
  assert.ok(!JSON.stringify(safe).includes('PRIVATE'));
  const unrelated = safeServerSpan({ ...wire, name: 'unrelated' }, 'd'.repeat(40));
  for (const key of cartStreamTimingFields) assert.ok(!(key in unrelated.attributes));
});

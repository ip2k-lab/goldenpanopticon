import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrivalStartSample, hasUnknownGap } from './publish.mjs';

test('gap provenance is scoped to marked transmissions and fails closed', () => {
  assert.equal(hasUnknownGap({}), false);
  assert.equal(hasUnknownGap({ timing_discontinuity_before: 'missing_sequence_unknown_duration' }), true);
  assert.equal(hasUnknownGap({ timing_discontinuity_before: 'sequence_order_ambiguous' }), true);
  assert.throws(() => hasUnknownGap({ timing_discontinuity_before: 'unknown' }), /unknown transmission timing discontinuity/);
  const missing = 'missing_sequence_unknown_duration';
  const ambiguous = 'sequence_order_ambiguous';
  assert.equal(hasUnknownGap({ timing_discontinuity_before: ambiguous, timing_discontinuity_causes: [missing, ambiguous] }), true);
  for (const causes of [null, [], ['future_cause'], [ambiguous, ambiguous], [missing]])
    assert.throws(() => hasUnknownGap({ timing_discontinuity_before: ambiguous, timing_discontinuity_causes: causes }), /invalid transmission timing discontinuity causes/);
  assert.throws(() => hasUnknownGap({ timing_discontinuity_causes: [missing] }), /invalid transmission timing discontinuity causes/);
  assert.throws(() => hasUnknownGap({ timing_discontinuity_before: missing, timing_discontinuity_causes: [missing, ambiguous] }), /invalid transmission timing discontinuity causes/);
});

test('arrival start uses the extractor arrival formula on the first packet', () => {
  const interval = 0.014999999664723873; // f32 0.015 widened, as in every current manifest
  const at = (tick) => arrivalStartSample({ native: [{ demo_tick: tick }, { demo_tick: tick + 1 }], sample_rate: 24000 }, interval);
  // round(tick * interval * 24000), multiplied left to right as in extractor/src/lib.rs.
  assert.equal(at(0), 0);
  assert.equal(at(1), 360);
  assert.equal(at(4167), 1500120);
  // The widened f32 interval, not an exact 15 ms: 62,500 ticks is not 22,500,000 samples.
  assert.equal(at(62500), 22499999);
  assert.equal(at(0xffffffff), 1546188191640);
  // Only the first packet anchors the start.
  assert.equal(arrivalStartSample({ native: [{ demo_tick: 10 }, { demo_tick: 5 }], sample_rate: 24000 }, interval), 3600);
  // Manifests without the inputs publish no anchor.
  assert.equal(arrivalStartSample({ sample_rate: 24000 }, interval), null);
  assert.equal(arrivalStartSample({ native: [{ demo_tick: 1 }], sample_rate: 24000 }, undefined), null);
  assert.equal(arrivalStartSample({ native: [{ demo_tick: 1 }] }, interval), null);
  // Present but malformed inputs fail the publication.
  for (const native of [[], {}, [{}], [{ demo_tick: -1 }], [{ demo_tick: 1.5 }], [{ demo_tick: '1' }], [{ demo_tick: 2 ** 32 }]])
    assert.throws(() => arrivalStartSample({ native, sample_rate: 24000 }, interval), /invalid transmission native packets/);
  for (const bad of [0, -0.015, Number.NaN, Infinity, '0.015'])
    assert.throws(() => arrivalStartSample({ native: [{ demo_tick: 1 }], sample_rate: 24000 }, bad), /invalid source interval_per_tick/);
});

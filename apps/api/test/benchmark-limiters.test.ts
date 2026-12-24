import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkLimitersDisabled } from '../src/benchmark-limiters.js';

test('only the exact administrative environment flag disables benchmark limiters', () => {
  for (const value of [undefined, '', '0', 'false', 'true', 'yes'])
    assert.equal(benchmarkLimitersDisabled({ TF2_BENCHMARK_DISABLE_LIMITERS: value }), false);
  assert.equal(benchmarkLimitersDisabled({ TF2_BENCHMARK_DISABLE_LIMITERS: '1' }), true);
});

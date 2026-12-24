import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gameplayFinality } from './gameplay-finality.mjs';

const demo = 'a'.repeat(64);
test('finality requires an explicit terminal and the exact speech source', () => {
  for (const [completeness, last_certain_tick] of [['complete', null], ['truncated', 0], ['truncated', 4294967295]]) {
    const source = { sha256: demo, completeness, last_certain_tick };
    const manifest = { source: { sha256: demo, incomplete: completeness === 'truncated' } };
    assert.deepEqual(gameplayFinality(source, manifest), { completeness, last_certain_tick });
    for (const bad of [{}, { source: { ...manifest.source, sha256: 'b'.repeat(64) } },
      { source: { sha256: demo } }, { source: { ...manifest.source, incomplete: !manifest.source.incomplete } }])
      assert.throws(() => gameplayFinality(source, bad), /speech source/);
  }
  for (const source of [{}, { completeness: 'complete' }, { completeness: 'complete', last_certain_tick: 0 },
    ...[null, -1, 1.5, '42', true, 4294967296].map(last_certain_tick => ({ completeness: 'truncated', last_certain_tick }))])
    assert.throws(() => gameplayFinality(source), /gameplay finality/);
});

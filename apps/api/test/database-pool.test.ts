import assert from 'node:assert/strict';
import { test } from 'node:test';
import { servingPoolConfig } from '../src/database-pool.js';

test('administrator pool sizing preserves restricted session options and defaults', () => {
  const baseline = servingPoolConfig('postgresql://synthetic.invalid/db', {});
  assert.equal(baseline.max, 4);
  assert.equal(baseline.options, '-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog');
  for (const max of [1, 4, 8, 16])
    assert.deepEqual(servingPoolConfig(baseline.connectionString!, { SERVING_DATABASE_POOL_MAX: String(max) }), { ...baseline, max });
  for (const value of ['', '0', '17', '-1', '4.5', '8garbage', ' 8', '8 ', '08', 'Infinity', '1e1'])
    assert.throws(() => servingPoolConfig('', { SERVING_DATABASE_POOL_MAX: value }), /integer from 1 to 16/);
});

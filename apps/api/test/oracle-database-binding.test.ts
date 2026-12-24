import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { assertOracleDatabaseBinding } from '../src/oracle-database-binding.js';

const url = process.env.READONLY_TEST_DATABASE_URL;
test('source oracle checks each real connection against the receiver-selected database',
  { skip: !url }, async () => {
    const source = new Pool({ connectionString: url, max: 1 });
    const matched = new Pool({ connectionString: url, max: 1 });
    const differentUrl = new URL(url!);
    differentUrl.pathname = '/postgres';
    const different = new Pool({ connectionString: differentUrl.toString(), max: 1 });
    try {
      const selected = (await source.query('SELECT current_database() AS name')).rows[0].name;
      assert.notEqual(selected, 'postgres', 'dedicated fixture database required');
      await assertOracleDatabaseBinding(source, matched, selected);
      await assert.rejects(assertOracleDatabaseBinding(source, different, selected), /mismatch/);
      await assert.rejects(assertOracleDatabaseBinding(different, matched, selected), /mismatch/);
      await assert.rejects(assertOracleDatabaseBinding(source, matched, undefined), /required/);
      await assert.rejects(assertOracleDatabaseBinding(source, matched, ''), /required/);
    } finally {
      await Promise.all([source.end(), matched.end(), different.end()]);
    }
  });

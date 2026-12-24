import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { servingAuthorityFromDatabase } from '../src/serving-authority-db.js';

test('only one complete, fresh receiver projection can authorize delivery', async () => {
  const row = { dump_sha256: 'a'.repeat(64), authority_sha256: 'b'.repeat(64),
    content_authority_sha256: 'c'.repeat(64), clip_content_revision: '0',
    observed_at: new Date(1000), fresh_until: new Date(61_000) };
  let rows: unknown[] = [row];
  const pool = { query: async (sql: string) => {
    assert.match(sql, /current_user = 'tf2_api'/);
    assert.match(sql, /session_user = 'tf2_api'/);
    assert.match(sql, /transaction_read_only/);
    return { rows };
  } } as unknown as Pool;
  const authority = servingAuthorityFromDatabase(pool);
  const epoch = await authority.current();
  assert.match(epoch, /^\d+$/);
  assert.equal(authority.tracksClipContent, true);
  rows = [{ ...row, clip_content_revision: '1' }];
  assert.notEqual(await authority.current(), epoch, 'content mutations invalidate prior selections');
  rows = [];
  await assert.rejects(authority.current(), /unavailable/);
  rows = [{ ...row, content_authority_sha256: 'invalid' }];
  await assert.rejects(authority.current(), /Invalid serving authority/);
  rows = [{ ...row, fresh_until: new Date(999) }];
  await assert.rejects(authority.current(), /expired/);
  rows = [row, row];
  await assert.rejects(authority.current(), /unavailable/);
  for (const invalid of [undefined, '-1', '00', '9223372036854775808', 1]) {
    rows = [{ ...row, clip_content_revision: invalid }];
    await assert.rejects(authority.current(), /Invalid serving authority/);
  }
});

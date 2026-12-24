import test from 'node:test';
import assert from 'node:assert/strict';
import { PgRemixCatalog } from '../src/remix-catalog.js';

function fixture(summary: boolean, failRead = false, failRollback = false) {
  const calls: string[] = [];
  let discarded: boolean | undefined;
  const row = { steamid: '76561198000000000', name: 'Synthetic', clip_count: 1 };
  const catalog = new PgRemixCatalog({ connect: async () => ({
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('has_table_privilege')) return { rows: [{ ready: summary }] };
      if (sql === 'SELECT unambiguous FROM serve.remix_summary_status') return { rows: [{ unambiguous: summary }] };
      if (sql.startsWith('SELECT c.steam_id AS steamid')) {
        if (failRead) throw new Error('cancelled');
        return { rows: [row] };
      }
      if (sql === 'ROLLBACK' && failRollback) throw new Error('lost connection');
      return { rows: [] };
    },
    release: (discard: boolean) => { discarded = discard; },
  }) } as never);
  return { catalog, calls, row, discarded: () => discarded };
}

test('remix pickers disable JIT inside their transaction for summary and legacy searches', async () => {
  for (const summary of [true, false]) for (const search of ['', 'Synthetic']) {
    const f = fixture(summary);
    assert.deepEqual(await f.catalog.speakers('1', search, 12), [f.row]);
    const setting = f.calls.indexOf('SET LOCAL jit=off');
    const read = f.calls.findIndex(sql => sql.startsWith('SELECT c.steam_id AS steamid'));
    assert(setting > 0 && setting < read);
    assert.equal(f.calls[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal(f.calls.at(-1), 'COMMIT');
    assert.equal(f.discarded(), false);
    assert.equal(f.calls.includes('SET LOCAL enable_nestloop=off'), !search);
  }
});

test('word cloud pickers disable JIT before their read, with and without a search', async () => {
  for (const summary of [true, false]) for (const search of ['', 'Synthetic']) {
    const f = fixture(summary);
    await f.catalog.speakers('1', search, 12, 'cloud');
    const setting = f.calls.indexOf('SET LOCAL jit=off');
    const read = f.calls.findIndex(sql => sql.includes('FROM serve.clips c WHERE c.snapshot_id=$1'));
    assert(setting > 0 && setting < read);
    assert.equal(f.calls.at(-1), 'COMMIT');
  }
});

test('a failed picker rolls back its local settings and discards a connection only if rollback fails', async () => {
  for (const failRollback of [false, true]) {
    const f = fixture(true, true, failRollback);
    await assert.rejects(f.catalog.speakers('1', '', 12), /cancelled/);
    assert(f.calls.includes('SET LOCAL jit=off'));
    assert.equal(f.calls.at(-1), 'ROLLBACK');
    assert.equal(f.discarded(), failRollback);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgCatalog } from '../src/catalog.js';

function fixture(tree: string, failSummary = false, failRollback = false) {
  const calls: string[] = [];
  const values: unknown[][] = [];
  let released: boolean | undefined;
  const client = {
    async query(sql: string, v?: unknown[]) {
      calls.push(sql);
      if (v) values.push(v);
      if (sql.startsWith('SELECT querytree')) return { rows: [{ tree }] };
      if (sql.startsWith('SELECT count')) {
        if (failSummary) throw new Error('summary failed');
        return { rows: [{ count: 3, bytes: 42 }] };
      }
      if (sql === 'ROLLBACK' && failRollback) throw new Error('rollback failed');
      return { rows: [] };
    },
    release(discard: boolean) { released = discard; },
  };
  const pool = {
    async connect() { calls.push('connect'); return client; },
    async query(sql: string, v?: unknown[]) {
      calls.push(sql);
      if (v) values.push(v);
      return { rows: [{ count: 3, bytes: 42 }] };
    },
  };
  return { catalog: new PgCatalog(pool as never), calls, values, released: () => released };
}

test('indexable unfiltered text uses a transaction-local plan and releases its connection', async () => {
  const f = fixture("'the'");
  assert.deepEqual(await f.catalog.summary('1', { q: 'the' }), { count: 3, bytes: 42 });
  assert.equal(f.calls[1], 'BEGIN READ ONLY');
  assert(f.calls.includes('SET LOCAL enable_nestloop = off'));
  assert(f.calls.includes('SET LOCAL jit = off'));
  assert.equal(f.calls.at(-1), 'COMMIT');
  assert.equal(f.released(), false);
});

test('negative-only and filtered searches keep the normal planner', async () => {
  const negative = fixture('T');
  await negative.catalog.summary('1', { q: '-the' });
  assert(!negative.calls.includes('SET LOCAL enable_nestloop = off'));
  const filtered = fixture("'the'");
  await filtered.catalog.summary('1', { q: 'the', map: 'synthetic' });
  assert(!filtered.calls.includes('connect'));
});

test('a failed summary rolls back, and a failed rollback discards its connection', async () => {
  const f = fixture("'the'", true, true);
  await assert.rejects(f.catalog.summary('1', { q: 'the' }), /summary failed/);
  assert.equal(f.calls.at(-1), 'ROLLBACK');
  assert.equal(f.released(), true);
});


test('ordered text pages use the local hint and retain ordinary ID lookups', async () => {
  const page = fixture("'synthetic'");
  await page.catalog.search('1', { q: 'synthetic' }, 'cursor', 101);
  assert(page.calls.includes('SET LOCAL enable_nestloop = off'));
  assert(page.calls.some((s) => s.startsWith('SELECT * FROM serve.clips') && s.includes('clip_id > $3 ORDER BY clip_id LIMIT $4')));
  assert(page.calls.includes('SET LOCAL jit = off'));
  assert.equal(page.calls.at(-1), 'COMMIT');
  assert.equal(page.released(), false);

  const small = fixture("'synthetic'");
  await small.catalog.search('1', { q: 'synthetic' }, '', 2);
  assert(small.calls.includes('SET LOCAL enable_nestloop = off'), 'a small limit does not make the default plan safe');
  const selected = fixture("'synthetic'");
  await selected.catalog.search('1', { q: 'synthetic' }, '', 1, ['clip']);
  assert(!selected.calls.includes('connect'));
  const negative = fixture('T');
  await negative.catalog.search('1', { q: '-synthetic' }, '', 101);
  assert(!negative.calls.includes('SET LOCAL enable_nestloop = off'));
  assert(negative.calls.includes('SET LOCAL enable_sort = off'), 'excluded words alone match nearly everything');
});

test('the ordered index plan applies to every unfiltered page, whatever its size or cursor', async () => {
  for (const [after, limit] of [['', 2], ['', 31], ['', 101], ['cursor', 2], ['cursor', 101]] as const) {
    const f = fixture('');
    await f.catalog.search('1', {}, after, limit);
    assert.deepEqual(f.calls, [
      'connect', 'BEGIN READ ONLY', 'SET LOCAL enable_sort = off', 'SET LOCAL jit = off',
      `SELECT * FROM serve.clips WHERE snapshot_id = $1${after ? ' AND clip_id > $2' : ''} ORDER BY clip_id LIMIT $${after ? 3 : 2}`,
      'COMMIT',
    ]);
    assert.equal(f.released(), false);
  }
  const ordinary = fixture('');
  await ordinary.catalog.search('1', { map: 'synthetic' }, '', 2);
  await ordinary.catalog.search('1', { map: 'synthetic' }, '', 101);
  await ordinary.catalog.search('1', {}, '', 100, ['clip']);
  await ordinary.catalog.summary('1', {});
  assert(!ordinary.calls.includes('connect'));
});

test('unfiltered totals read current publication metadata while selected clips retain source predicates',async()=>{
 const f=fixture('');
 assert.deepEqual(await f.catalog.summary('1',{}),{count:3,bytes:42});
 assert.equal(f.calls.length,1);assert(f.calls[0].includes('FROM serve.player_directory WHERE snapshot_id=$1'));
 f.calls.length=0;await f.catalog.summary('1',{},['clip']);
 assert(f.calls[0].includes('FROM serve.clips WHERE snapshot_id = $1 AND clip_id = ANY($2::text[])'));
 const missing=new PgCatalog({query:async()=>({rows:[]})} as never);
 await assert.rejects(missing.summary('1',{}),/publication unavailable/);
});

test('newest pages walk the newest index for unfiltered and date pages only', async () => {
  const at = "coalesce(recorded_at,'-infinity'::timestamptz)";
  const offset = "coalesce(demo_time_ms,'-9223372036854775808'::bigint)";
  const order = `ORDER BY ${at} DESC, ${offset} DESC, clip_id DESC`;
  const first = fixture('');
  await first.catalog.newest('1', {}, undefined, 51);
  assert.deepEqual(first.calls.slice(0, 4), ['connect', 'BEGIN READ ONLY', 'SET LOCAL enable_sort = off', 'SET LOCAL jit = off']);
  assert.equal(first.calls.at(-1), 'COMMIT');
  assert.match(first.calls[4]!, new RegExp(`WHERE snapshot_id = \\$1 ${order.replace(/[()$*]/g, '\\$&')} LIMIT \\$2$`));
  assert.deepEqual(first.values, [['1', 51]]);

  const deep = fixture('');
  const key = { at: '2026-11-01 07:00:00.123456+00', offset: '-9223372036854775808', clip_id: 'clip' };
  await deep.catalog.newest('1', { from: '2026-11-01T07:00:00.000Z', to: '2026-11-08T08:00:00.000Z' }, key, 51);
  const sql = deep.calls[4]!;
  assert(sql.includes(`${at} >= $4::timestamptz AND ${at} < $5::timestamptz`), 'date window is an index range');
  assert(sql.includes(`(${at}, ${offset}, clip_id) < ($6::timestamptz, $7::bigint, $8)`), 'cursor is one row comparison');
  assert(sql.includes(order) && sql.endsWith('LIMIT $9'));
  assert.deepEqual(deep.values[0]!.slice(3), [
    '2026-11-01T07:00:00.000Z', '2026-11-08T08:00:00.000Z', key.at, key.offset, key.clip_id, 51,
  ]);

  const speaker = fixture('');
  await speaker.catalog.newest('1', { steamId: '76561198000000000' }, undefined, 51);
  await speaker.catalog.newest('1', { q: 'synthetic' }, key, 51);
  assert(!speaker.calls.includes('connect'), 'other filters keep the ordinary planner');
});

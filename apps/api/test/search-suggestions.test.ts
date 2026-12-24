import { memoryMedia } from './media-fixture.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PgCatalog, type Catalog} from '../src/catalog.js';
import {buildServer} from '../src/server.js';

test('suggestions use an allowlisted visible field and literal bounded prefix', async () => {
  let sql = '', values: unknown[] = [];
  const pg = new PgCatalog({query: async (query: string, args: unknown[]) => {sql=query; values=args; return {rows:[{value:'synthetic'}]};}} as any);
  assert.deepEqual(await pg.suggest('12','map','cp_%'), ['synthetic']);
  assert.match(sql, /FROM serve\.clips/);
  assert.match(sql, /LIMIT 8/);
  assert.ok(!sql.includes('cp_%'));
  assert.deepEqual(values,['12','cp\\_\\%%']);
});

test('suggestions bind current policy and retained snapshot; reject changed policy', async () => {
  let epoch='1'; let calls=0;
  const catalog: Catalog = {
    policy: async () => epoch,
    snapshot: async () => ({snapshot_id:'12',expires_at:new Date(Date.now()+60_000).toISOString()}),
    search: async () => [], summary: async () => ({count:0,bytes:0}),
    suggest: async (_s, kind, prefix) => {calls++; assert.equal(kind,'map'); assert.equal(prefix,'cp'); return ['cp_synthetic'];},
  };
  const app=buildServer(catalog,memoryMedia(),'synthetic-secret-at-least-32-characters');
  try {
    const good=await app.inject('/api/search/suggest?kind=map&q=cp');
    assert.equal(good.statusCode,200); assert.deepEqual(good.json().suggestions,['cp_synthetic']);
    assert.equal((await app.inject('/api/search/suggest?kind=bad&q=cp')).statusCode,400);
    assert.deepEqual((await app.inject('/api/search/suggest?kind=steamId&q=xy')).json().suggestions,[]);
    assert.equal(calls,1);
    catalog.suggest=async () => {epoch='2'; return ['secret'];};
    const revoked=await app.inject('/api/search/suggest?kind=map&q=cp');
    assert.equal(revoked.statusCode,409); assert.ok(!revoked.body.includes('secret'));
  } finally {await app.close();}
});

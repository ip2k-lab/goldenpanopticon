import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { tokens, HttpError } from '../src/catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';
import type { ScreenplayCatalog } from '../src/screenplay-catalog.js';
import type { TranscriptCatalog } from '../src/transcript-catalog.js';
import { credits } from '../src/screenplay-credits.js';
import type { Pool } from 'pg';

const secret = 'synthetic-screenplay-secret-longer-than-thirty-two';
const bound = {kind:'transcript',snapshot:'12',epoch:'1',expires:'2099-01-01T00:00:00Z',scope:{demoId:'demo'},filters:{demoId:'demo'}};
test('credits require signed demo-only scope and revalidate policy and exact snapshot', async () => {
  let epoch = '1', snapshot = '12', changed = false;
  const transcript = {policy: async()=>epoch, snapshot: async()=>({snapshot_id:snapshot,expires_at:null})} as unknown as TranscriptCatalog;
  const catalog = {credits: async (s:string,d:string) => { assert.equal(s,'12'); assert.equal(d,'demo'); if (changed) epoch='2'; return {map:null,recorded_at:null,cast:[{steam_id:'76561198000000000',name:'Quiet',classes:[]}],order_by:'first_gameplay_tick_then_steam_id'}; }} as unknown as ScreenplayCatalog;
  const app = Fastify({ajv:{customOptions:{removeAdditional:false}}});
  app.setErrorHandler((e,_req,reply)=>reply.code(e instanceof HttpError ? e.statusCode : 400).send({error:e instanceof Error ? e.message : String(e)}));
  registerScreenplayRoutes(app,catalog,transcript,secret);
  const get = (b: unknown) => app.inject({url:'/api/screenplay/credits?token='+encodeURIComponent(tokens(secret).sign(b))});
  assert.equal((await app.inject({url:'/api/screenplay/credits'})).statusCode,400);
  const ok = await get(bound); assert.equal(ok.statusCode,200); assert.equal(ok.json().cast[0].name,'Quiet');
  assert.equal((await get({...bound,scope:{demoId:'demo',steamId:'76561198000000000'}})).statusCode,400);
  assert.equal((await get({...bound,scope:{demoId:'demo',day:'2026-01-01'}})).statusCode,400);
  assert.equal((await app.inject({url:'/api/screenplay/credits?token=bad'})).statusCode,400);
  assert.equal((await get({...bound,expires:'2000-01-01T00:00:00Z'})).statusCode,410);
  snapshot='13'; assert.equal((await get(bound)).statusCode,410); snapshot='12';
  changed=true; assert.equal((await get(bound)).statusCode,409);
  await app.close();
});
test('credits query uses only protected views, exact scope and preserves quiet roster', async () => {
  const pool = {query: async (sql:string, params:string[]) => {
    assert.deepEqual(params,['12','demo']); assert.match(sql,/serve\.session_roster/); assert.match(sql,/serve\.gameplay_events/); assert.doesNotMatch(sql,/catalog\./);
    return {rows:[{steam_id:'76561198000000000',name:'Quiet',map:null,recorded_at:null,classes:null,has_voice:false}]};
  }} as unknown as Pool;
  assert.deepEqual((await credits(pool,'12','demo'))?.cast,[{steam_id:'76561198000000000',name:'Quiet',classes:[],has_voice:false}]);
});

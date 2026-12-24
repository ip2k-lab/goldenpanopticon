import test from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {PgScreenplayPaperCatalog} from '../src/screenplay-paper.js';
const url=process.env.PAPER_TEST_DATABASE_URL;
test('physical paper hydrates dense actor and demo ordinals through PostgreSQL', {skip:!url}, async()=>{
 const pool=new Pool({connectionString:url});
 const pub='a'.repeat(64),steam='76561198000000000';
 try{
  await pool.query(`CREATE SCHEMA serve;
   CREATE TABLE serve.screenplay_publications(publication_id text,snapshot_id bigint,build_scope jsonb);
   CREATE TABLE serve.screenplay_demos(publication_id text,variant int,demo_id text,demo_key int,first_entry_no bigint,last_entry_no bigint);
   CREATE TABLE serve.screenplay_actors(publication_id text,variant int,steam_id text,demo_id text,sides_count bigint);
   CREATE TABLE serve.screenplay_entries(publication_id text,variant int,entry_no bigint,demo_key int,entry_type text,entry_id text,payload jsonb,PRIMARY KEY(publication_id,variant,entry_no));
   CREATE TABLE serve.screenplay_members(publication_id text,variant int,steam_id_key bigint,demo_key int,entry_no bigint,actor_no bigint,demo_actor_no bigint);
   CREATE INDEX ON serve.screenplay_members(publication_id,variant,steam_id_key,actor_no);
   CREATE INDEX ON serve.screenplay_members(publication_id,variant,steam_id_key,demo_key,demo_actor_no);`);
  await pool.query("INSERT INTO serve.screenplay_publications VALUES($1,12,'{\"kind\":\"snapshot\"}')",[pub]);
  await pool.query("INSERT INTO serve.screenplay_demos VALUES($1,1,'demo-a',1,1,1000),($1,1,'demo-b',2,1001,2000)",[pub]);
  await pool.query(`INSERT INTO serve.screenplay_entries SELECT $1,1,n,CASE WHEN n<=1000 THEN 1 ELSE 2 END,'voice','clip-'||n,jsonb_build_object('type','voice','key',jsonb_build_object('id','clip-'||n),'line',jsonb_build_object('steam_id',$2::text)) FROM generate_series(1,2000) n`,[pub,steam]);
  // Only odd corpus entries belong to this actor. Global actor ranks and demo
  // actor ranks must not accidentally be interpreted as corpus entry numbers.
  await pool.query('INSERT INTO serve.screenplay_members SELECT $1,1,$2::bigint,CASE WHEN n<=1000 THEN 1 ELSE 2 END,n,(n+1)/2,CASE WHEN n<=1000 THEN (n+1)/2 ELSE (n-999)/2 END FROM generate_series(1,2000,2) n',[pub,steam]);
  const c=new PgScreenplayPaperCatalog(pool),scope={steamId:steam,sides:true};
  assert.equal(await c.publication('12',scope),pub);
  await pool.query("INSERT INTO serve.screenplay_actors VALUES($1,1,$2,'',1000),($1,1,$2,'demo-b',500)",[pub,steam]);
  assert.equal(await c.totalEntries(pub,scope,'expanded'),1000);assert.equal(await c.totalEntries(pub,scope,'compact'),0);
  assert.equal(await c.totalEntries(pub,{...scope,demoId:'demo-b'},'expanded'),500);
  assert.equal(await c.locate(pub,scope,'expanded','clip-1999'),999);
  assert.equal(await c.locate(pub,scope,'expanded','clip-2000'),undefined);
  const rows=await c.entries(pub,scope,'expanded',[0,499,500,999]);
  assert.deepEqual(rows.map(r=>r.index),[0,499,500,999]);assert.deepEqual(rows.map(r=>r.entry.key.id),['clip-1','clip-999','clip-1001','clip-1999']);
  const scoped=await c.entries(pub,{...scope,demoId:'demo-b'},'expanded',[0,499]);
  assert.deepEqual(scoped.map(r=>r.entry.key.id),['clip-1001','clip-1999']);
  const demo=await c.entries(pub,{demoId:'demo-b'},'expanded',[0,999]);
  assert.deepEqual(demo.map(r=>r.entry.key.id),['clip-1001','clip-2000']);
  assert.equal(await c.locate(pub,{demoId:'demo-b'},'expanded','clip-2000'),999);
  const bulk=await c.entries(pub,scope,'expanded',Array.from({length:601},(_,i)=>i));assert.equal(bulk.length,601);
  // The optional opening candidate has a smaller gate than a normal page.
  await pool.query("UPDATE serve.screenplay_entries SET payload=jsonb_set(payload,'{line,transcript}',to_jsonb(repeat('x',300*1024))) WHERE entry_no=1");
  const openingBudget={query:async(sql:string,args:unknown[])=>{
   const result=await pool.query(sql,args);assert.ok(result.rows.every(row=>row.payload==null),'oversized adjacent payload must remain in PostgreSQL');return result;
  }} as unknown as Pool;
  await assert.rejects(()=>new PgScreenplayPaperCatalog(openingBudget).entries(pub,scope,'expanded',[0],256*1024),/hydration budget/);
  assert.equal((await c.entries(pub,scope,'expanded',[0])).length,1,'normal Next retains its existing budget');
  // A real oversized row must return only budget metadata to the client. The
  // gated payload branch cannot transfer the dialogue before refusing it.
  await pool.query("UPDATE serve.screenplay_entries SET payload=jsonb_build_object('type','voice','line',jsonb_build_object('steam_id',$1::text,'transcript',repeat('x',9*1024*1024))) WHERE entry_no=1",[steam]);
  const observed={query:async(sql:string,args:unknown[])=>{
   const result=await pool.query(sql,args);assert.ok(result.rows.every(row=>row.payload==null),'oversized payload must remain in PostgreSQL');return result;
  }} as unknown as Pool;
  await assert.rejects(()=>new PgScreenplayPaperCatalog(observed).entries(pub,scope,'expanded',[0]),/hydration budget/);

  await pool.query('DELETE FROM serve.screenplay_publications');
  await assert.rejects(()=>c.publication('12',scope),/not ready/);
 }finally{await pool.query('DROP SCHEMA IF EXISTS serve CASCADE');await pool.end()}
});

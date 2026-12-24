// Private read-only restricted-role proof. Input JSON is outside Git; never log IDs or rows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(process.env.API_PACKAGE??'/app/apps/api/package.json');
const {Pool}=require('pg');
const Fastify=require('fastify');
const {PgScreenplayReadModel}=await import('../dist/screenplay-read-model.js');
const {PgScreenplayProjectionCatalog}=await import('../dist/screenplay-read-model-catalog.js');
const {registerScreenplayRoutes}=await import('../dist/screenplay.js');
const {HttpError}=await import('../dist/catalog.js');
const input=JSON.parse(fs.readFileSync(process.env.MODEL_REAL_INPUT,'utf8'));
const reader=new Pool({connectionString:input.database_url,max:1,options:'-c statement_timeout=5000 -c jit=off'});
const queries=[];
const remember=(sql,values)=>{if((sql.startsWith('SELECT')||sql.startsWith('WITH selected'))&&(sql.includes(' BETWEEN ')||sql.includes('(session_order,demo_id,time_ms,ordinal,entry_type,entry_id)')||sql.includes("e.entry_type='voice'")))queries.push([sql,values]);};
const wrapped={query:async(sql,values)=>{remember(sql,values);return reader.query(sql,values)},connect:async()=>{const c=await reader.connect();return {query:async(sql,values)=>{remember(sql,values);return c.query(sql,values)},release:()=>c.release()}}};
const model=new PgScreenplayReadModel(wrapped),adapter=new PgScreenplayProjectionCatalog(wrapped,{current:async()=>'private-plan'});
const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof HttpError?error.statusCode:500).send({error:'request failed'}));
registerScreenplayRoutes(app,adapter,{snapshot:async()=>({snapshot_id:input.snapshot,expires_at:new Date(Date.now()+3600000).toISOString()}),policy:async()=>'1'},'private-fixture-secret-at-least-thirty-two-characters');
try{
 const observations=[];
 for(const events of [false,true])for(const scope of [{demoId:input.demo},{demoId:input.demo,steamId:input.actor,sides:true}]){
  const page=await model.page(input.publication,events,scope,undefined,false,100);
  assert.ok(page.total>0&&page.entries.length>0,'fixture must be visible in each scope');
  if(page.next){const next=await model.page(input.publication,events,scope,page.entries.at(-1).key,false,100);assert.ok(next.entries.length);}
  observations.push({variant:events?1:0,actor:!!scope.steamId,first_page:page.entries.length,total:page.total});
 }
 for(const events of [0,1]){
  const response=await app.inject(`/api/screenplay?demoId=${encodeURIComponent(input.demo)}&steamId=${encodeURIComponent(input.actor)}&showEvents=${events}&limit=10`);
  assert.equal(response.statusCode,200,'scoped HTTP failed');assert.ok(response.json().entries.length>0,'fixture HTTP scope empty');
 }
 for(const scope of [{},{demoId:input.demo},{steamId:input.actor},{demoId:input.demo,steamId:input.actor}]){
  await adapter.entries(input.snapshot,scope,undefined,false,10,true);
  await adapter.texts(input.snapshot,scope,undefined,10);
 }
 const plans=[];
 for(const [sql,values] of queries.filter(([sql,values],i,all)=>all.findIndex(([other,otherValues])=>other===sql&&otherValues?.[1]===values?.[1])===i)){
  const result=(await reader.query('EXPLAIN (ANALYZE,BUFFERS,TIMING OFF,FORMAT JSON) '+sql,values)).rows[0]['QUERY PLAN'][0];
  const nodes=[];const visit=n=>{nodes.push({type:n['Node Type'],index:n['Index Name']??null,rows:n['Actual Rows'],loops:n['Actual Loops'],removed:n['Rows Removed by Filter']??0});for(const child of n.Plans??[])visit(child)};visit(result.Plan);
  plans.push({kind:sql.includes('(session_order,demo_id,time_ms,ordinal,entry_type,entry_id)')?'cursor':sql.includes("e.entry_type='voice'")?'voice':'page',variant:typeof values?.[1]==='number'?values[1]:null,actor:sql.includes('steam_id_key='),demo:sql.includes('demo_key='),execution_ms:result['Execution Time'],nodes});
 }
 console.log(JSON.stringify({schema:1,restricted_role:true,observations,http_variants:2,plans}));
}finally{await app.close();await reader.end()}

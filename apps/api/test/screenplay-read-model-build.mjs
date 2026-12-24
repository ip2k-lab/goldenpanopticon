// Explicit supervised private proof driver; never part of the default test glob.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const dist=process.env.API_DIST??process.cwd()+'/dist';
const {Pool}=createRequire(process.env.API_PACKAGE??dist+'/../package.json')('pg');
const {buildDemoProjection,buildCurrentProjection}=await import(pathToFileURL(dist+'/screenplay-read-model-build.js'));
let demo;
if(process.env.PROJECTION_SCOPE!=='snapshot'){
 if(process.env.PROJECTION_DEMO_FILE)demo=fs.readFileSync(process.env.PROJECTION_DEMO_FILE,'utf8').trim();
 else{
  const origin=new URL(process.env.FIXTURE_ORIGIN);assert.ok(['127.0.0.1','localhost','[::1]'].includes(origin.hostname));
  const response=await fetch(new URL('/api/search?limit=2',origin));assert.equal(response.status,200);
  const scope=await response.json();assert.equal(String(scope.snapshot),process.env.EXPECTED_SNAPSHOT);demo=scope.clips[0]?.demo_id;
 }
 assert.ok(demo);
}
const binding=JSON.parse(fs.readFileSync(process.env.PROJECTION_BINDING_FILE,'utf8'));binding.snapshot_id=String(binding.snapshot_id);
assert.equal(binding.snapshot_id,process.env.EXPECTED_SNAPSHOT);
for(const field of ['dump_sha256','authority_sha256','content_authority_sha256'])assert.match(binding[field],/^[a-f0-9]{64}$/);
const source=new Pool({max:1,connectionString:fs.readFileSync(process.env.SERVING_DATABASE_URL_FILE,'utf8').trim(),options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c jit=off'});
const target=new Pool({max:1,connectionString:fs.readFileSync(process.env.PROJECTION_DATABASE_URL_FILE,'utf8').trim(),options:'-c statement_timeout=5000 -c jit=off'});
const orderSource=new Pool({max:1,connectionString:fs.readFileSync(process.env.ORDER_DATABASE_URL_FILE,'utf8').trim(),options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c jit=off'});
try{
 const started=performance.now();const revision=process.env.FORMATTER_REVISION;assert.match(revision??'',/^[a-f0-9]{40}$/);
 const result=process.env.PROJECTION_SCOPE==='snapshot'?await buildCurrentProjection(source,target,binding,revision,orderSource):await buildDemoProjection(source,target,binding,demo,revision,orderSource);
 const {scope:privateScope,...aggregate}=result;
 console.log(JSON.stringify({schema:1,scope_kind:privateScope.kind,complete_scoped_build:true,sealed:false,selected:false,elapsed_ms:Math.round(performance.now()-started),...aggregate}));
}finally{await source.end();await target.end();await orderSource.end()}

// Private bounded matched-model acceptance. No data/credentials are printed.
// Run from packaged apps/api with compiled dist and dependencies; config outside Git.
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes,createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const api=resolve(process.argv[2]),config=JSON.parse(readFileSync(process.argv[3],'utf8'));
const req=createRequire(resolve(api,'package.json'));
const {default:Fastify}=await import(pathToFileURL(req.resolve('fastify')));
const pg=req('pg');
const {tokens}=await import(pathToFileURL(resolve(api,'dist/catalog.js')));
const {PgSessionCatalog,registerSessionRoutes}=await import(pathToFileURL(resolve(api,'dist/sessions.js')));
const pool=new pg.Pool({connectionString:readFileSync(config.reader_url_file,'utf8').trim(),max:1,
 options:'-c default_transaction_read_only=on -c statement_timeout=5000'});
const app=Fastify();let receipt;
try{
 assert.ok(config.targets.length>0&&config.targets.length<=10);
 for(const target of config.targets){assert.equal(target.source_voice_count,0);assert.ok(target.source_public_entry_count>0);assert.ok(Number.isInteger(target.active_players));}
 const parent=(await pool.query("SELECT publication_id,snapshot_id::text,schema_version,build_scope FROM serve.screenplay_publications WHERE snapshot_id=$1",[config.snapshot])).rows;
 assert.equal(parent.length,1);assert.equal(parent[0].schema_version,1);assert.equal(parent[0].build_scope.kind,'snapshot');
 const inventory=(await pool.query('SELECT demo_id FROM serve.screenplay_sessions WHERE snapshot_id=$1 ORDER BY demo_id COLLATE "C" LIMIT 10001',[config.snapshot])).rows.map(r=>r.demo_id);
 assert.ok(inventory.length<=10000);assert.equal(inventory.length,config.expected_demo_count);assert.equal(new Set(inventory).size,inventory.length);
 assert.equal(createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),config.expected_demo_sha256);
 await pool.query('SELECT 1 FROM catalog.screenplay_publications LIMIT 0').then(()=>assert.fail('raw readable'),e=>assert.equal(e.code,'42501'));
 const catalog=new PgSessionCatalog(pool),secret=randomBytes(32).toString('hex');registerSessionRoutes(app,catalog,secret);
 const q=new URLSearchParams({from:config.from,to:config.to});const started=performance.now();let result,found=[],requests=0;
 do{
  const reply=await app.inject('/api/sessions?'+q);requests++;assert.equal(reply.statusCode,200);
  result=reply.json();assert.equal(result.scope,'visible_screenplays');assert.equal(tokens(secret).read(result.token).snapshot,config.snapshot);
  for(const row of result.sessions){const target=config.targets.find(t=>t.demo_id===row.demo_id);if(target){assert.equal(Date.parse(row.recorded_at),Date.parse(target.recorded_at));assert.equal(row.map,target.map);assert.equal(row.active_players,target.active_players);found.push(row.demo_id);}}
  if(!result.next)break;
  assert.ok(requests<50,'bounded page limit');q.set('token',result.token);q.set('page',String(result.page+1));
 }while(true);
 assert.equal(new Set(found).size,config.targets.length);assert.equal(found.length,config.targets.length);
 assert.deepEqual((await pool.query("SELECT publication_id,snapshot_id::text,schema_version,build_scope FROM serve.screenplay_publications WHERE snapshot_id=$1",[config.snapshot])).rows,parent);
 receipt={ok:true,full_inventory_verified:true,expected_demo_count:inventory.length,snapshot:config.snapshot,full_publication:true,genuine_zero_voice_targets:found.length,public_event_counts:config.targets.map(t=>t.source_public_entry_count),dates_maps_player_counts_exact:true,directory_total:result.total,requests,elapsed_ms:Math.round((performance.now()-started)*1000)/1000,raw_denied:true};
}catch(e){receipt={ok:false,error_class:e.constructor.name,code:e.code??null};process.exitCode=1;}
finally{await app.close();await pool.end();}
console.log(JSON.stringify(receipt));

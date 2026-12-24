// Controlled real Chrome + API routes + indexed PostgreSQL fixture. No hosted traffic.
// Run via npm run test:actor-opening:browser with a disposable paper_actor_opening DB.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {gzipSync} from 'node:zlib';
import {createServer} from 'vite';
import {registerScreenplayRoutes} from '../api/src/screenplay.ts';
import {ScreenplayPaperFiles,PgScreenplayPaperCatalog} from '../api/src/screenplay-paper.ts';
import {HttpError} from '../api/src/catalog.ts';
const require=createRequire(new URL('../api/package.json',import.meta.url)),Fastify=require('fastify'),{Pool}=require('pg');
const db=new URL(process.env.PAPER_TEST_DATABASE_URL||'http://missing');
assert.equal(db.hostname,'127.0.0.1');assert.equal(db.pathname,'/paper_actor_opening','requires the dedicated disposable database');
const output=process.env.PAPER_OPENING_OUTPUT||join(homedir(),'.local/share/tf2-voice-archive/actor-opening-test');
await mkdir(output,{recursive:true});const scratch=await mkdtemp(join(output,'scratch-'));
const pool=new Pool({connectionString:String(db)}),pub='a'.repeat(64),layout='b'.repeat(64),steam='76561198000000000';
let epoch='current-policy',offerAdjacent=true,queries=0;
const observed={query:async(...args)=>{queries++;return pool.query(...args)}};
const transcript={snapshot:async()=>({snapshot_id:'12',expires_at:new Date(Date.now()+3600000).toISOString()}),policy:async()=>epoch,lines:async()=>[]};
const catalog={contentAuthority:async()=>epoch,entries:async()=>[],texts:async()=>[]};
const paperCatalog=new PgScreenplayPaperCatalog(observed);
const app=Fastify({ajv:{customOptions:{removeAdditional:false}}});
app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof HttpError?error.statusCode:500).send({error:error.message}));
registerScreenplayRoutes(app,catalog,transcript,'synthetic-opening-secret-longer-than-thirty-two',undefined,{files:new ScreenplayPaperFiles(scratch,layout,"https://papers.example.invalid",process.getuid()),catalog:paperCatalog});
const session='synthetic-demo',path=join(scratch,pub,layout,'actors',steam,'demos',session,'expanded');await mkdir(path,{recursive:true,mode:0o755});
const manifest={version:1,publicationId:pub,sourcePublicationId:'c'.repeat(64),sourceDigest:'d'.repeat(64),layoutDigest:layout,scope:{steamId:steam,demoId:session,sides:true},variant:'expanded',policyRevision:'audit-only',totalPages:2,totalEntries:20,pdfBytes:Buffer.byteLength('%PDF-synthetic-bytes!!!')};
await writeFile(join(scratch,pub,layout,'binding.json'),JSON.stringify(manifest),{mode:0o644});await writeFile(join(path,'manifest.json'),JSON.stringify(manifest),{mode:0o644});
const text=(value,index,part='body',y=144)=>({kind:'text',text:value,x:180,y,fontSize:12,align:'left',baseline:'alphabetic',entryIndex:index,part,words:[]});
const pages=[{number:1,elements:[text('SYNTHETIC ACTOR SIDES',null,'front',216)]},{number:2,elements:Array.from({length:20},(_,index)=>text('Synthetic dialogue '+index,index,'body',100+index*24))}];
const members=pages.map(p=>gzipSync(JSON.stringify(p))),index=Buffer.alloc(48);let offset=0;
for(let n=0;n<2;n++){index.writeBigUInt64LE(BigInt(offset),n*24);index.writeUInt32LE(members[n].length,n*24+8);index.writeUInt32LE(n?0:0xffffffff,n*24+12);index.writeUInt32LE(n?19:0xffffffff,n*24+16);offset+=members[n].length;}
const entryPages=Buffer.alloc(20*4);for(let n=0;n<20;n++)entryPages.writeUInt32LE(2,n*4);
await writeFile(join(path,'pages.bin'),Buffer.concat(members),{mode:0o644});await writeFile(join(path,'page-index.bin'),index,{mode:0o644});await writeFile(join(path,'entry-pages.bin'),entryPages,{mode:0o644});await writeFile(join(path,'document.pdf'),'%PDF-synthetic-bytes!!!',{mode:0o644});
await writeFile(join(path,'contents.json'),JSON.stringify({version:1,items:[{kind:'map',label:'MAP UNKNOWN',recordedAt:null,pageNumber:2,entryIndex:0}]}),{mode:0o644});
const harness=`import {createApp,h,reactive} from 'vue';import Reader from '/src/TranscriptReader.vue';import '/src/style.css';window.state=reactive({filters:{steamId:'${steam}',demoId:'${session}'}});createApp({setup:()=>()=>h(Reader,{filters:window.state.filters,actorSides:true,title:'Actor sides · Synthetic actor'})}).mount('#app');`;
const apiReads=[];
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),plugins:[{
 name:'opening-fixture',resolveId(id){if(id==='virtual:opening')return '\0opening';},load(id){if(id==='\0opening')return harness;},
 configureServer(vite){vite.middlewares.use((req,res,next)=>{
  if(req.url.startsWith('/api/')){const url=new URL(req.url,'http://fixture');if(!offerAdjacent)url.searchParams.delete('adjacent');
   const start=performance.now(),before=queries;void app.inject({method:'GET',url:url.pathname+url.search}).then(response=>{
    apiReads.push({path:url.pathname,params:Object.fromEntries(url.searchParams),status:response.statusCode,bytes:response.rawPayload.length,queries:queries-before,ms:performance.now()-start});
    res.writeHead(response.statusCode,response.headers);res.end(response.rawPayload);
   });return;}
  if(!req.url.startsWith('/__opening'))return next();void vite.transformIndexHtml(req.url,'<html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module">import "virtual:opening";</script></html>').then(html=>{res.setHeader('Content-Type','text/html');res.end(html);});
 });}
}],server:{host:'127.0.0.1',port:0}});
let browser;
try{
 await pool.query(`CREATE SCHEMA serve;
  CREATE TABLE serve.screenplay_publications(publication_id text,snapshot_id bigint,build_scope jsonb);
  CREATE TABLE serve.screenplay_actors(publication_id text,variant int,steam_id text,demo_id text,sides_count bigint);
  CREATE TABLE serve.screenplay_entries(publication_id text,variant int,entry_no bigint,payload jsonb,PRIMARY KEY(publication_id,variant,entry_no));
  CREATE TABLE serve.screenplay_demos(publication_id text,variant int,demo_id text,demo_key bigint);
  CREATE TABLE serve.screenplay_members(publication_id text,variant int,steam_id_key bigint,entry_no bigint,demo_key bigint,demo_actor_no bigint);
  CREATE INDEX ON serve.screenplay_members(publication_id,variant,steam_id_key,demo_key,demo_actor_no);`);
 await pool.query(`INSERT INTO serve.screenplay_publications VALUES($1,12,'{"kind":"snapshot"}');`,[pub]);
 await pool.query("INSERT INTO serve.screenplay_actors VALUES($1,1,$2,$3,20)",[pub,steam,session]);
 await pool.query('INSERT INTO serve.screenplay_demos VALUES($1,1,$2,1)',[pub,session]);
 for(let n=0;n<20;n++){
  const entry={type:'voice',key:{id:'synthetic-'+n},line:{clip_id:'synthetic-'+n,demo_id:'synthetic-demo',steam_id:steam,speaker_name:'Synthetic actor',transcript:'Synthetic dialogue '+n,words:[],recorded_at:null,source_ordinal:n,round_time_ms:null}};
  await pool.query('INSERT INTO serve.screenplay_entries VALUES($1,1,$2,$3)',[pub,n+1,entry]);await pool.query('INSERT INTO serve.screenplay_members VALUES($1,1,$2::bigint,$3,1,$3)',[pub,steam,n+1]);
 }
 await server.listen();const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
 const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-sandbox']});
 const results=[];
 async function visit(mode,action='next',width=1280){
  offerAdjacent=mode==='candidate';epoch='current-policy';apiReads.length=0;
  const page=await browser.newPage({viewport:{width,height:1000}}),errors=[],consoleErrors=[],failed=[];page.setDefaultTimeout(12000);page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text())});page.on('requestfailed',r=>failed.push({path:new URL(r.url()).pathname,error:r.failure()}));
  const start=performance.now();await page.goto(origin+'/__opening');
  await page.locator('[data-page-number="1"]:visible').waitFor().catch(async error=>{await writeFile(join(output,'failure.json'),JSON.stringify({mode,action,errors,consoleErrors,failed,apiReads,body:await page.locator('body').innerText()},null,2));throw error;});const coverMs=performance.now()-start;
  assert.equal(await page.locator('[data-clip-id]:visible').count(),0,'cover remains the landing destination');
  const initial=apiReads.find(r=>r.path==='/api/screenplay/paper');assert.equal(initial.params.page,'1');assert.equal(initial.status,200);
  if(action==='withdraw')epoch='withdrawn';
  if(action==='replace')await pool.query('UPDATE serve.screenplay_publications SET publication_id=$1',['e'.repeat(64)]);
  const clicked=performance.now();await page.getByRole('button',{name:'Next page',exact:true}).click();
  if(action==='next'){
   await page.locator('[data-part="body"][data-clip-id="synthetic-0"]:visible').first().waitFor();
   const dialogueMs=performance.now()-start,nextMs=performance.now()-clicked;
   const reads=apiReads.filter(r=>/\/paper$|\/validate$/.test(r.path));
   assert.deepEqual(reads.map(r=>r.path),mode==='candidate'?['/api/screenplay/paper','/api/screenplay/validate']:['/api/screenplay/paper','/api/screenplay/paper']);
   if(mode==='candidate')assert.equal(reads[1].params.publicationId,pub);else assert.equal(reads[1].params.page,'2');
   results.push({mode,width,coverMs,dialogueMs,nextMs,reads:reads.map(({params,...r})=>({...r,page:params.page,publicationChecked:!!params.publicationId}))});
   // First and Next remain physical navigation; first-page PDF remains intact.
   await page.getByRole('button',{name:'First page',exact:true}).click();await page.locator('[data-page-number="1"]:visible').waitFor();
   assert.equal(await page.locator('[data-clip-id]:visible').count(),0);
   const pdf=await app.inject('/api/screenplay/paper.pdf?steamId='+steam+'&demoId='+session);assert.equal(pdf.statusCode,200,pdf.body);assert.match(pdf.body,/^%PDF-/);
  }else{
   await page.getByRole('alert').filter({hasText:'This screenplay is no longer available.'}).waitFor();
   assert.equal(await page.locator('[data-clip-id]:visible').count(),0,'withdrawn candidate is never exposed');
   assert.equal(apiReads.at(-1).status,409);assert.equal(apiReads.at(-1).path,'/api/screenplay/validate');
  }
  assert.deepEqual(errors,[]);await page.close();if(action==='replace')await pool.query('UPDATE serve.screenplay_publications SET publication_id=$1',[pub]);
 }
 // Warm compile separately; recorded pairs use the same actual workflow/fixture.
 await visit('baseline');results.length=0;
 for(const mode of ['baseline','candidate','baseline','candidate'])await visit(mode);
 await visit('candidate','next',390);await visit('candidate','withdraw');await visit('candidate','replace');
 // The smaller SQL gate rejects an oversized adjacent row, but normal Next works.
 await pool.query("UPDATE serve.screenplay_entries SET payload=jsonb_set(payload,'{line,transcript}',to_jsonb(repeat('x',300*1024))) WHERE entry_no=1");
 offerAdjacent=true;epoch='current-policy';const opening=(await app.inject('/api/screenplay/paper?steamId='+steam+'&demoId='+session+'&page=1&adjacent=1')).json();assert.equal(opening.adjacent,undefined);
 const next=await app.inject('/api/screenplay/paper?token='+encodeURIComponent(opening.token)+'&page=2');assert.equal(next.statusCode,200,next.body);
 await writeFile(join(output,'comparison.json'),JSON.stringify({fixture:'synthetic indexed PostgreSQL, actual API and reader, warm Chrome single user; no contention claim',results,withdrawal:'PASS',publicationChange:'PASS',oversizedFallback:'PASS',coverAndPDF:'PASS'},null,2));
 console.log(JSON.stringify({status:'PASS',results,withdrawal:'PASS',publicationChange:'PASS',oversizedFallback:'PASS',coverAndPDF:'PASS'}));
}finally{await browser?.close();await server.close();await app.close();await pool.query('DROP SCHEMA IF EXISTS serve CASCADE');await pool.end();await rm(scratch,{recursive:true,force:true});}

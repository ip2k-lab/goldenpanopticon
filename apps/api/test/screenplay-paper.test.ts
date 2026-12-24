import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,open,writeFile,rm,symlink} from 'node:fs/promises';
import {gzipSync,gunzipSync} from 'node:zlib';
import {Readable} from 'node:stream';
import {get} from 'node:http';
import {randomBytes} from 'node:crypto';
import Fastify from 'fastify';
import {HttpError} from '../src/catalog.js';
import {registerScreenplayRoutes} from '../src/screenplay.js';
import {ScreenplayPaperFiles,PgScreenplayPaperCatalog,paperContents,type PaperCatalog,type PaperManifest} from '../src/screenplay-paper.js';
import {demoPaperClock} from '../src/demo-paper-clock.js';
import type {ScreenplayCatalog,Entry} from '../src/screenplay-catalog.js';
import type {TranscriptCatalog} from '../src/transcript-catalog.js';
import type {Pool} from 'pg';
const steam='76561198000000000',session='session one/a',pub='a'.repeat(64),layout='b'.repeat(64),secret='synthetic-paper-secret-longer-than-thirty-two';
const root=new URL('../.test-paper/',import.meta.url).pathname;
function page(number:number,indices:number[]){return {number,elements:indices.map(index=>({kind:'text',text:'Synthetic',x:108,y:100,fontSize:12,align:'left',baseline:'top',entryIndex:index,part:'body',words:[]}))}}
async function fixture(t:test.TestContext,totalPages=3,suffix=''){
 const base=root+t.name.replace(/[^a-z0-9]/gi,'-')+suffix,dir=base+'/'+pub+'/'+layout;await rm(base,{recursive:true,force:true});const path=dir+'/actors/'+steam+'/demos/'+encodeURIComponent(session)+'/expanded';await mkdir(path,{recursive:true,mode:0o755});
 t.after(()=>rm(base,{recursive:true,force:true}));
 const manifest:PaperManifest={version:1,publicationId:pub,sourcePublicationId:'c'.repeat(64),sourceDigest:'d'.repeat(64),layoutDigest:layout,scope:{steamId:steam,demoId:session,sides:true},variant:'expanded',policyRevision:'audit-only',totalPages,totalEntries:300001,pdfBytes:22};
 await writeFile(dir+'/binding.json',JSON.stringify(manifest),{mode:0o644});await writeFile(path+'/manifest.json',JSON.stringify(manifest),{mode:0o644});
 const index=await open(path+'/page-index.bin','w',0o644);await index.truncate(totalPages*24);
 const entry=await open(path+'/entry-pages.bin','w',0o644);await entry.truncate(manifest.totalEntries*4);
 let offset=0;const members=[];
 for(const [n,refs] of [[1,[0]],[2,[1]],[totalPages,[300000]]] as const){
  const data=gzipSync(JSON.stringify(page(n,[...refs]))),record=Buffer.alloc(24);record.writeBigUInt64LE(BigInt(offset));record.writeUInt32LE(data.length,8);record.writeUInt32LE(refs[0],12);record.writeUInt32LE(refs[0],16);await index.write(record,0,24,(n-1)*24);
  const first=Buffer.alloc(4);first.writeUInt32LE(n);await entry.write(first,0,4,refs[0]*4);offset+=data.length;members.push(data);
 }
 await index.close();await entry.close();await writeFile(path+'/pages.bin',Buffer.concat(members),{mode:0o644});await writeFile(path+'/document.pdf','%PDF-synthetic-bytes!!',{mode:0o644});
 await writeFile(path+'/contents.json',JSON.stringify({version:1,items:[{kind:'map',label:'cp_synthetic',recordedAt:'2026-01-02T00:05:00Z',pageNumber:1,entryIndex:0},{kind:'round',label:'Round 1 begins',pageNumber:2,entryIndex:1}]}),{mode:0o644});
 const files=new ScreenplayPaperFiles(base,layout,"https://papers.example.invalid",process.getuid!());let epoch='current-policy',publication=pub,withdrawOnRead=false,count=300001,withdrawOnCount=false,countReads=0,voice=false,largeAdjacent=false;const reads:number[][]=[],budgets:(number|undefined)[]=[];
 const transcript:TranscriptCatalog={snapshot:async()=>({snapshot_id:'12',expires_at:new Date(Date.now()+3600000).toISOString()}),policy:async()=>epoch,lines:async()=>[]};
 const catalog:ScreenplayCatalog={contentAuthority:async()=>epoch,entries:async()=>[],texts:async()=>[]};
 const paper:PaperCatalog={publication:async()=>publication,totalEntries:async()=>{countReads++;if(withdrawOnCount)epoch='withdrawn';return count},locate:async(_p,_s,_v,id)=>id==='last-clip'?300000:undefined,
  entries:async(_p,_s,_v,indices,maxBytes)=>{reads.push(indices);budgets.push(maxBytes);if(largeAdjacent&&maxBytes!==undefined)throw new HttpError(413,'Paper page exceeds hydration budget');if(withdrawOnRead)epoch='withdrawn';return indices.map(index=>({index,entry:(voice?{type:'voice',role:'own',line:{clip_id:'synthetic',demo_id:'d',steam_id:steam,transcript:'Synthetic',speaker_name:'Synthetic',words:[]}}:{type:'chat',key:{session:'s',demo:'d',time:index,ordinal:0,type:'chat',id:String(index)},chat:{chat_id:String(index),text:'Synthetic',private:'must disappear'}}) as unknown as Entry}))}};
 const app=Fastify({ajv:{customOptions:{removeAdditional:false}}});app.setErrorHandler((err,_req,reply)=>reply.code(err instanceof HttpError?err.statusCode:500).send({error:err instanceof Error?err.message:String(err)}));
 registerScreenplayRoutes(app,catalog,transcript,secret,undefined,{files,catalog:paper});t.after(()=>app.close());
 return {app,dir,path,manifest,files,reads,budgets,setVoice:()=>{voice=true},oversizeAdjacent:()=>{largeAdjacent=true},countReads:()=>countReads,setCount:(value:number)=>{count=value},withdrawCount:()=>{withdrawOnCount=true},withdraw:()=>{withdrawOnRead=true},replace:()=>{publication='e'.repeat(64)},renew:()=>{epoch='renewed-policy'}};
}
const sides='?steamId='+steam+'&demoId='+encodeURIComponent(session),url='/api/screenplay/paper'+sides,pdfUrl='/api/screenplay/paper.pdf'+sides;
test('paper jumps to millionth physical page and hydrates only referenced ordinals',async t=>{
 const f=await fixture(t,1000000),r=await f.app.inject(url+'&page=last');assert.equal(r.statusCode,200,r.body);
 const body=r.json();assert.equal(body.totalPages,1000000);assert.equal(body.page.number,1000000);assert.deepEqual(f.reads,[[300000]]);assert.equal(body.entries[0].index,300000);assert.equal(body.entries[0].entry.chat.private,undefined);assert.ok(body.token);assert.equal(body.scope.sides,true);assert.equal(r.headers['cache-control'],'no-store');
});
test('actor paper without a session is refused on both routes',async t=>{
 const f=await fixture(t);
 for(const route of ['/api/screenplay/paper?steamId='+steam,'/api/screenplay/paper.pdf?steamId='+steam,'/api/screenplay/paper?steamId='+steam+'&variant=compact']){
  const r=await f.app.inject(route);assert.equal(r.statusCode,404,route);assert.match(r.json().error,/per session/);
 }
 f.setCount(0);assert.equal((await f.app.inject('/api/screenplay/paper?steamId='+steam+'&variant=compact')).statusCode,404,'empty membership does not admit an all-sessions page');
 assert.equal(f.countReads(),0,'refused before reading membership');
 const r=await f.app.inject(url);assert.equal(r.statusCode,200,r.body);assert.deepEqual(r.json().scope,{steamId:steam,demoId:session,sides:true});
});
test('paper resolves direct entry and clip locators with signed scope',async t=>{
 const f=await fixture(t);for(const suffix of ['&entry_index=300000','&clip_id=last-clip']){const r=await f.app.inject(url+suffix);assert.equal(r.statusCode,200,r.body);assert.equal(r.json().page.number,3)}
 const r=await f.app.inject(url);const token=r.json().token;assert.equal((await f.app.inject('/api/screenplay/paper?token='+encodeURIComponent(token)+'&page=last')).statusCode,200);
 assert.equal((await f.app.inject(url+'&entry_index=2')).statusCode,404);assert.equal((await f.app.inject(url+'&page=2&entry_index=1')).statusCode,400);
});
test('paper refuses stale binding and withdrawal but permits fresh same-content renewal',async t=>{
 const f=await fixture(t);const initial=await f.app.inject(url);assert.equal(initial.statusCode,200,initial.body);const token=initial.json().token;
 f.renew();assert.equal((await f.app.inject(url+'&token='+encodeURIComponent(token))).statusCode,409);
 assert.equal((await f.app.inject(url)).statusCode,200);f.replace();assert.equal((await f.app.inject(url)).statusCode,503);
 const g=await fixture(t,3,'-withdraw');g.withdraw();assert.equal((await g.app.inject(url)).statusCode,409);
});
test('paper rejects admission mismatch, malformed gzip and symlink paths',async t=>{
 const f=await fixture(t);await writeFile(f.dir+'/binding.json',JSON.stringify({...f.manifest,sourceDigest:'f'.repeat(64)}));assert.equal((await f.app.inject(url)).statusCode,503);
 await writeFile(f.dir+'/binding.json',JSON.stringify(f.manifest));await writeFile(f.path+'/pages.bin',Buffer.alloc(500));assert.equal((await f.app.inject(url)).statusCode,503);
 await rm(f.path+'/manifest.json');await symlink(f.dir+'/binding.json',f.path+'/manifest.json');assert.equal((await f.app.inject(url)).statusCode,503);
});
test('paper PDF uses protected route and refuses stale publication',async t=>{
 const f=await fixture(t),r=await f.app.inject(pdfUrl);assert.equal(r.statusCode,200,r.body);assert.equal(r.headers['content-type'],'application/pdf');assert.match(r.body,/^%PDF-/);f.replace();assert.equal((await f.app.inject(pdfUrl)).statusCode,503);
});
test('large PDF negotiates gzip without changing protected document bytes',async t=>{
 const f=await fixture(t),bytes=Buffer.concat([Buffer.from('%PDF-'),Buffer.alloc(300000,65),Buffer.from('%%EOF')]);
 await writeFile(f.path+'/document.pdf',bytes);await writeFile(f.path+'/manifest.json',JSON.stringify({...f.manifest,pdfBytes:bytes.length}));
 const route=pdfUrl;
 for(const [accept,compressed] of [['gzip',true],['br, gzip;q=0',false],['*;q=0.5',true],['gzip ;q=0, *;q=1',false],['*;q=1, gzip;q=0',false],['identity',false]] as const){
  const r=await f.app.inject({url:route,headers:{'accept-encoding':accept}});assert.equal(r.statusCode,200,r.body);
  assert.equal(r.headers.vary,'Accept-Encoding');assert.equal(r.headers['cache-control'],'no-store');
  assert.equal(r.headers['content-encoding'],compressed?'gzip':undefined);
  assert.deepEqual(compressed?gunzipSync(r.rawPayload):r.rawPayload,bytes);
  if(compressed)assert.equal(r.headers['content-length'],undefined);else assert.equal(Number(r.headers['content-length']),bytes.length);
 }
 f.replace();assert.equal((await f.app.inject({url:route,headers:{'accept-encoding':'gzip'}})).statusCode,503);
});
test('compressed demo PDF preserves the visitor-local cover title',async t=>{
 const f=await fixture(t),path=f.dir+'/demos/title-demo/expanded';await mkdir(path,{recursive:true,mode:0o755});
 const cover={map:'cp_title',recordedAt:'2026-01-01T02:30:00Z'};
 const glyphs=Object.fromEntries([...new Set('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ :')].map(c=>[c,c.charCodeAt(0).toString(16).padStart(4,'0')]));
 const encode=(text:string)=>Buffer.from([...text].map(c=>glyphs[c]).join(''));
 const original=Buffer.concat([Buffer.from('%PDF-'),encode(demoPaperClock(cover,'UTC').title),Buffer.alloc(300000,65),Buffer.from('%%EOF')]);
 const manifest={...f.manifest,scope:{demoId:'title-demo'},cover:{...cover,dateField:{element:0,offset:5,glyphs}},pdfBytes:original.length};
 await writeFile(path+'/manifest.json',JSON.stringify(manifest),{mode:0o644});await writeFile(path+'/document.pdf',original,{mode:0o644});
 const route='/api/screenplay/paper.pdf?demoId=title-demo&timeZone=America%2FLos_Angeles';
 const plain=await f.app.inject({url:route,headers:{'accept-encoding':'identity'}}),compressed=await f.app.inject({url:route,headers:{'accept-encoding':'gzip'}});
 assert.equal(plain.statusCode,200,plain.body);assert.equal(compressed.statusCode,200,compressed.body);
 assert.deepEqual(gunzipSync(compressed.rawPayload),plain.rawPayload);
 assert.deepEqual(plain.rawPayload.subarray(5,5+encode(demoPaperClock(cover,'UTC').title).length),encode(demoPaperClock(cover,'America/Los_Angeles').title));
 assert.match(String(compressed.headers['content-disposition']),/2025_12_31_18_30/);
});
test('gzip source remains unconsumed until asynchronous onSend authorization succeeds',async t=>{
 const f=await fixture(t);await writeFile(f.path+'/manifest.json',JSON.stringify({...f.manifest,pdfBytes:300000}));
 let read=false;const source=new Readable({read(){read=true;this.destroy(new Error('synthetic read failure'))}});
 f.files.pdf=async()=>source;
 f.app.addHook('onSend',async (_request,reply,payload)=>{if(reply.statusCode===200){await new Promise(r=>setTimeout(r,10));throw new Error('synthetic authorization refusal')}return payload});
 const response=await f.app.inject({url:pdfUrl,headers:{'accept-encoding':'gzip'}});
 assert.equal(response.statusCode,500);assert.equal(read,false);assert.equal(source.destroyed,true);
});
test('gzip stream handles native HTTP source errors and client aborts',async t=>{
 const f=await fixture(t);await writeFile(f.path+'/manifest.json',JSON.stringify({...f.manifest,pdfBytes:300000}));
 let source:Readable;
 f.files.pdf=async()=>source;
 const address=await f.app.listen({host:'127.0.0.1',port:0}),route=address+pdfUrl;
 source=new Readable({read(){this.push(randomBytes(65536));setImmediate(()=>this.destroy(new Error('synthetic source failure')))}});
 const failed=await new Promise<boolean>(resolve=>{
  const request=get(route,{headers:{'accept-encoding':'gzip'}},response=>{
   response.resume();response.on('aborted',()=>resolve(true));response.on('error',()=>resolve(true));response.on('end',()=>resolve(response.statusCode!==200));
  });request.on('error',()=>resolve(true));
 });
 assert.equal(failed,true);assert.equal(source.destroyed,true);
 let closed!:()=>void;const closedPromise=new Promise<void>(resolve=>{closed=resolve});
 source=new Readable({read(){this.push(randomBytes(65536))},destroy(error,callback){closed();callback(error)}});
 await new Promise<void>((resolve,reject)=>{const request=get(route,{headers:{'accept-encoding':'gzip'}},response=>response.once('data',()=>{response.destroy();resolve()}));request.on('error',reject)});
 await Promise.race([closedPromise,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('source not closed after abort')),2000))]);
 assert.equal(source.destroyed,true);
});
test('paper hydration keeps actor batches to one budget-gated query each',async()=>{
 const calls:{sql:string;values:unknown[]}[]=[];
 const pool={query:async(sql:string,values:unknown[])=>{calls.push({sql,values});return {rows:(values[3] as number[]).map(rank=>({count:(values[3] as number[]).length,bytes:'1000',rank,payload:{type:'voice',line:{steam_id:steam}}}))}}} as unknown as Pool;
 const result=await new PgScreenplayPaperCatalog(pool).entries(pub,{steamId:steam,sides:true},'expanded',Array.from({length:601},(_,i)=>i));
 assert.equal(result.length,601);assert.equal(calls.length,3);assert.ok(calls.every(c=>(c.values[3] as number[]).length<=250));assert.equal(result.at(-1)?.index,600);
});
test('oversized paper hydration is refused before payload transfer',async()=>{
 const pool={query:async()=>({rows:[{count:1,bytes:String(9*1024*1024),rank:null,payload:null}]})} as unknown as Pool;
 await assert.rejects(()=>new PgScreenplayPaperCatalog(pool).entries(pub,{steamId:steam,sides:true},'expanded',[0]),/hydration budget/);
});
test('events-only actor compact sides are empty without any generated compact artifact',async t=>{
 const f=await fixture(t);f.setCount(0);
 const response=await f.app.inject(url+'&variant=compact');assert.equal(response.statusCode,200,response.body);
 const body=response.json();assert.equal(body.totalEntries,0);assert.equal(body.totalPages,1);assert.deepEqual(body.page,{number:1,elements:[]});assert.deepEqual(body.entries,[]);assert.deepEqual(f.reads,[]);assert.ok(body.token);assert.equal(body.showEvents,false);
 assert.equal((await f.app.inject('/api/screenplay/paper?token='+encodeURIComponent(body.token)+'&variant=compact&page=last')).statusCode,200);
 assert.equal((await f.app.inject('/api/screenplay/paper.pdf?token='+encodeURIComponent(body.token)+'&variant=compact')).statusCode,404);
});
test('empty sides remain policy checked and missing nonempty artifacts stay unavailable',async t=>{
 const f=await fixture(t);f.setCount(1);assert.equal((await f.app.inject(url+'&variant=compact')).statusCode,503);
 f.setCount(0);f.withdrawCount();assert.equal((await f.app.inject(url+'&variant=compact')).statusCode,409);
});

test('zero-dialogue demo keeps its admitted title sheet and PDF without actor count lookup',async t=>{
 const f=await fixture(t);f.setCount(0);const path=f.dir+'/demos/title-demo/compact';await mkdir(path,{recursive:true,mode:0o755});
 const manifest={...f.manifest,scope:{demoId:'title-demo'},variant:'compact',cover:{map:'cp_title',recordedAt:null},totalEntries:0,totalPages:1};
 await writeFile(path+'/manifest.json',JSON.stringify(manifest),{mode:0o644});
 const title={number:1,elements:[{kind:'text',text:'Synthetic title and cast',x:306,y:200,fontSize:12,align:'center',baseline:'top',entryIndex:null,part:'front',words:[]}]};
 const bytes=gzipSync(JSON.stringify(title)),index=Buffer.alloc(24);index.writeUInt32LE(bytes.length,8);index.writeUInt32LE(0xffffffff,12);index.writeUInt32LE(0xffffffff,16);
 await writeFile(path+'/pages.bin',bytes,{mode:0o644});await writeFile(path+'/page-index.bin',index,{mode:0o644});await writeFile(path+'/document.pdf','%PDF-synthetic-bytes!!',{mode:0o644});
 const response=await f.app.inject('/api/screenplay/paper?demoId=title-demo&variant=compact');assert.equal(response.statusCode,200,response.body);assert.equal(response.json().page.elements[0].text,'Synthetic title and cast');
 const pdf=await f.app.inject('/api/screenplay/paper.pdf?demoId=title-demo&variant=compact');assert.equal(pdf.statusCode,200,pdf.body);assert.equal(pdf.headers['content-type'],'application/pdf');assert.equal(f.countReads(),0);
});

test('opening actor keeps its cover and includes only a bounded opt-in adjacent sheet',async t=>{
 const f=await fixture(t),response=await f.app.inject(url+'&page=1&adjacent=1');assert.equal(response.statusCode,200,response.body);
 const body=response.json();assert.equal(body.page.number,1);assert.equal(body.adjacent.page.number,2);assert.deepEqual(f.reads,[[0],[1]]);assert.deepEqual(f.budgets,[undefined,256*1024]);assert.ok(Buffer.byteLength(JSON.stringify(body.adjacent))<=256*1024);
 const validate='/api/screenplay/validate?token='+encodeURIComponent(body.token)+'&publicationId='+body.publicationId;
 const current=await f.app.inject(validate);assert.equal(current.statusCode,200,current.body);assert.equal(current.json().publicationId,pub);assert.equal(current.headers['cache-control'],'no-store');assert.deepEqual(f.reads,[[0],[1]],'validation never hydrates a page');
 f.replace();assert.equal((await f.app.inject(validate)).statusCode,409);
 const g=await fixture(t,3,'-policy');const initial=(await g.app.inject(url+'&adjacent=1')).json();g.renew();assert.equal((await g.app.inject('/api/screenplay/validate?token='+encodeURIComponent(initial.token)+'&publicationId='+pub)).statusCode,409);
});
test('adjacent opening opt-in preserves normal requests, explicit destinations and PDF',async t=>{
 const f=await fixture(t);
 for(const suffix of ['', '&page=2&adjacent=1','&clip_id=last-clip&adjacent=1','&entry_index=1&adjacent=1'])assert.equal((await f.app.inject(url+suffix)).json().adjacent,undefined);
 f.setVoice();assert.equal((await f.app.inject(url+'&adjacent=1')).json().adjacent,undefined,'already playable opening needs no candidate');
 assert.equal((await f.app.inject(pdfUrl+'&adjacent=1')).statusCode,400);
});
test('oversized adjacent sheet falls back to the normal Next fetch',async t=>{
 const f=await fixture(t);f.oversizeAdjacent();const initial=await f.app.inject(url+'&adjacent=1');assert.equal(initial.statusCode,200,initial.body);assert.equal(initial.json().adjacent,undefined);assert.equal(initial.json().page.number,1);
 const next=await f.app.inject('/api/screenplay/paper?token='+encodeURIComponent(initial.json().token)+'&page=2');assert.equal(next.statusCode,200,next.body);assert.equal(next.json().page.number,2);
});
test('adjacent hydration uses its smaller PostgreSQL payload gate',async()=>{
 let budget:unknown;const pool={query:async(_sql:string,values:unknown[])=>{budget=values[4];return {rows:[{count:1,bytes:String(300*1024),rank:null,payload:null}]}}} as unknown as Pool;
 await assert.rejects(()=>new PgScreenplayPaperCatalog(pool).entries(pub,{steamId:steam,sides:true},'expanded',[0],256*1024),/hydration budget/);assert.equal(budget,256*1024);
});

const glyphs=Object.fromEntries([...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ :'].map(c=>[c,c.charCodeAt(0).toString(16).padStart(4,'0')]));
const encode=(text:string)=>Buffer.from([...text].map(c=>glyphs[c]).join(''));
const utc=(at:string)=>demoPaperClock({map:null,recordedAt:at},'UTC').title,local=(at:string,zone:string)=>demoPaperClock({map:null,recordedAt:at},zone).title;
async function writePages(path:string,pages:{number:number;elements:Record<string,unknown>[]}[]){
 const index=Buffer.alloc(pages.length*24),members:Buffer[]=[];let offset=0;
 for(const [i,p] of pages.entries()){const data=gzipSync(JSON.stringify(p));index.writeBigUInt64LE(BigInt(offset),i*24);index.writeUInt32LE(data.length,i*24+8);members.push(data);offset+=data.length}
 await writeFile(path+'/page-index.bin',index,{mode:0o644});await writeFile(path+'/pages.bin',Buffer.concat(members),{mode:0o644});
}
const scene=(text:string,recordedAt?:string,entryIndex=0)=>({kind:'text',text,x:108,y:100,fontSize:12,align:'left',baseline:'top',entryIndex,part:'scene',words:[],...(recordedAt&&{recordedAt})});
test('contents are opt-in, validated and empty for events-only sides',async t=>{
 const f=await fixture(t),r=await f.app.inject(url+'&contents=1');assert.equal(r.statusCode,200,r.body);
 assert.deepEqual(r.json().contents,[{kind:'map',label:'cp_synthetic',recordedAt:'2026-01-02T00:05:00Z',pageNumber:1,entryIndex:0},{kind:'round',label:'Round 1 begins',pageNumber:2,entryIndex:1}]);
 assert.equal((await f.app.inject(url)).json().contents,undefined,'pages without the opt-in never read contents');
 assert.equal((await f.app.inject('/api/screenplay/paper.pdf?steamId='+steam+'&contents=1')).statusCode,400);
 for(const bad of [{version:2,items:[]},{version:1,items:[{kind:'chapter',label:'x',pageNumber:1,entryIndex:0}]},
  {version:1,items:[{kind:'map',label:'x',recordedAt:null,pageNumber:4,entryIndex:0}]},{version:1,items:[{kind:'round',label:'x',recordedAt:null,pageNumber:1,entryIndex:0}]},
  {version:1,items:[{kind:'map',label:'x',recordedAt:null,pageNumber:2,entryIndex:1},{kind:'map',label:'y',recordedAt:null,pageNumber:1,entryIndex:0}]},
  {version:1,items:[{kind:'map',label:'x'.repeat(513),recordedAt:null,pageNumber:1,entryIndex:0}]}]){
  await writeFile(f.path+'/contents.json',JSON.stringify(bad));assert.equal((await f.app.inject(url+'&contents=1')).statusCode,503,JSON.stringify(bad));
 }
 await rm(f.path+'/contents.json');assert.equal((await f.app.inject(url+'&contents=1')).statusCode,503,'current books always carry contents');
 assert.equal((await f.app.inject(url)).statusCode,200);
 f.setCount(0);const empty=await f.app.inject(url+'&variant=compact&contents=1');assert.equal(empty.statusCode,200,empty.body);assert.deepEqual(empty.json().contents,[]);
});
test('heading dates are only for actor sides and must be disjoint inside the PDF',()=>{
 const m={totalPages:2,totalEntries:2,pdfBytes:1000},field=(offset:number)=>({offset,recordedAt:'2026-01-02T00:05:00Z'});
 const ok={version:1,items:[],headingDates:{glyphs,fields:[field(10),field(78)]}};
 assert.equal(paperContents(ok,m,true).headingDates?.fields.length,2);
 assert.throws(()=>paperContents(ok,m,false),HttpError);
 for(const fields of [[field(10),field(77)],[field(933)],[],[{offset:10,recordedAt:'later'}]])
  assert.throws(()=>paperContents({...ok,headingDates:{glyphs,fields}},m,true),HttpError,JSON.stringify(fields));
 assert.throws(()=>paperContents({...ok,headingDates:{glyphs:{...glyphs,A:'zz'},fields:[field(10)]}},m,true),HttpError);
});
test('actor sides headings and adjacent sheets show the viewer clock',async t=>{
 const f=await fixture(t),first='2026-01-02T00:05:00Z',second='2026-03-04T18:45:00Z',zone='America/Los_Angeles';
 await writePages(f.path,[{number:1,elements:[scene(utc(first)+' CP_ALPHA',first)]},{number:2,elements:[scene(utc(second)+' PL_BETA',second,1),scene('RECORDING TIME UNKNOWN MAP UNKNOWN',undefined,1)]},{number:3,elements:[]}]);
 const r=await f.app.inject(url+'&adjacent=1&timeZone='+encodeURIComponent(zone));assert.equal(r.statusCode,200,r.body);
 assert.equal(r.json().page.elements[0].text,'01 JAN 2026 16:05 CP_ALPHA');assert.equal(r.json().page.elements[0].recordedAt,first);
 assert.deepEqual(r.json().adjacent.page.elements.map((e:{text:string})=>e.text),['04 MAR 2026 10:45 PL_BETA','RECORDING TIME UNKNOWN MAP UNKNOWN']);
 assert.equal((await f.app.inject(url)).json().page.elements[0].text,utc(first)+' CP_ALPHA','default zone is UTC');
 assert.equal((await f.app.inject(url+'&timeZone=Not%2FAZone')).statusCode,400,'every paper request validates the zone');
 await writePages(f.path,[{number:1,elements:[scene('02 JAN 2026 00:06 CP_ALPHA',first)]},{number:2,elements:[]},{number:3,elements:[]}]);
 assert.equal((await f.app.inject(url)).statusCode,503,'a heading that does not start with its clock fails closed');
 await writePages(f.path,[{number:1,elements:[{...scene(utc(first)+' CP_ALPHA',first),part:'body'}]},{number:2,elements:[]},{number:3,elements:[]}]);
 assert.equal((await f.app.inject(url)).statusCode,503,'only scene headings may be dated');
});
test('actor sides PDF patches every dated heading, across stream chunks, identically under gzip',async t=>{
 const f=await fixture(t),first='2026-01-02T00:05:00Z',second='2026-03-04T18:45:00Z',zone='Asia/Kolkata';
 const a=1000,b=65536-30,c=200000;const bytes=Buffer.alloc(300000,65);bytes.write('%PDF-',0);
 for(const [at,when] of [[a,first],[b,second],[c,first]] as const)encode(utc(when)).copy(bytes,at);
 await writeFile(f.path+'/document.pdf',bytes);await writeFile(f.path+'/manifest.json',JSON.stringify({...f.manifest,pdfBytes:bytes.length}));
 const headingDates={glyphs,fields:[{offset:a,recordedAt:first},{offset:b,recordedAt:second},{offset:c,recordedAt:first}]};
 await writeFile(f.path+'/contents.json',JSON.stringify({version:1,items:[],headingDates}));
 const route=pdfUrl+'&timeZone='+encodeURIComponent(zone);
 const plain=await f.app.inject({url:route,headers:{'accept-encoding':'identity'}}),compressed=await f.app.inject({url:route,headers:{'accept-encoding':'gzip'}});
 assert.equal(plain.statusCode,200,plain.body);assert.equal(compressed.statusCode,200,compressed.body);
 assert.deepEqual(gunzipSync(compressed.rawPayload),plain.rawPayload);
 const expected=Buffer.from(bytes);for(const [at,when] of [[a,first],[b,second],[c,first]] as const)encode(local(when,zone)).copy(expected,at);
 assert.deepEqual(plain.rawPayload,expected);assert.notDeepEqual(expected,bytes);
 assert.deepEqual((await f.app.inject({url:pdfUrl,headers:{'accept-encoding':'identity'}})).rawPayload,bytes,'UTC serves the canonical bytes');
 encode(utc(second)).copy(bytes,c);await writeFile(f.path+'/document.pdf',bytes);
 assert.equal((await f.app.inject({url:route,headers:{'accept-encoding':'identity'}})).statusCode,503,'a moved or stale clock never serves');
});

// Installed Chrome, synthetic loopback requests only. No persistent portrait cache.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const output=process.env.AVATAR_EVIDENCE||join(homedir(),'.local/share/tf2-voice-archive/portrait-availability');await mkdir(output,{recursive:true});
const scratch=await mkdtemp(join(output,'sharing-'));
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),server:{host:'127.0.0.1',port:0}});
let browser;
try{
 await server.listen();const base=server.resolvedUrls.local[0];browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage();
 let calls=0,missing=0,delay=60;const requests=[];
 await page.route('**/api/**',route=>route.fulfill({status:404,body:''}));
 await page.route('**/api/speakers/*/avatar',async route=>{calls++;const id=route.request().url().split('/').at(-2);requests.push(id);await new Promise(r=>setTimeout(r,delay));if(Number(BigInt(id)%48n)>=29){missing++;return route.fulfill({status:404,body:''})}return route.fulfill({contentType:'image/png',body:png})});
 await page.goto(base);const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=24;c.getContext('2d').fillRect(0,0,24,24);return c.toDataURL('image/png').split(',')[1]}),'base64');
 const results=await page.evaluate(async()=>{
  const {fetchCastAvatars}=await import('/src/screenplay-export.ts');const {castAvatarIds}=await import('/src/screenplay-credits.ts');
  // Choose synthetic IDs whose modulo index identifies 29 available portraits.
  const first=76561198000000000n;const start=first+(48n-first%48n)%48n;
  const cast=Array.from({length:48},(_,i)=>({steam_id:String(start+BigInt(i)),name:'Synthetic',classes:[],avatar_available:i<29}));
  const all=cast.map(c=>c.steam_id),ids=castAvatarIds(cast),source={token:'signed',snapshot:'42',showEvents:true};
  const run=async(list,scope,parallel)=>{const signal=new AbortController().signal;const out=parallel?await Promise.all([fetchCastAvatars(list,'',signal,scope),fetchCastAvatars(list,'',signal,scope)]):[await fetchCastAvatars(list,'',signal,scope),await fetchCastAvatars(list,'',signal,scope)];return out.map(o=>Object.keys(o).length)};
  window.avatarTest={fetchCastAvatars,ids,source};
  return {baseline:await run(all,undefined,true),candidate:await run(ids,source,true),sequential:await run(ids,source,false)};
 });
 assert.deepEqual(results,{baseline:[29,29],candidate:[29,29],sequential:[29,29]});
 assert.equal(calls,64+29+58);assert.equal(missing,6);
 const before=calls;
 await page.evaluate(async()=>{const {fetchCastAvatars,ids,source}=window.avatarTest;const a=new AbortController(),b=new AbortController();const one=fetchCastAvatars(ids,'',a.signal,source).then(()=>false,e=>e.name==='AbortError');const two=fetchCastAvatars(ids,'',b.signal,source);a.abort();if(!await one)throw Error('subscriber did not abort');if(Object.keys(await two).length!==29)throw Error('other subscriber lost work');});assert.equal(calls-before,29);
 const scopeBefore=calls;
 await page.evaluate(async()=>{const {fetchCastAvatars,ids,source}=window.avatarTest;const signal=new AbortController().signal;await Promise.all([fetchCastAvatars(ids,'',signal,source),fetchCastAvatars(ids,'',signal,{...source,token:'new-signed'})]);});assert.equal(calls-scopeBefore,58);
 const report={syntheticCast:48,available:29,baselineConcurrentRequests:64,baselineMissingResponses:6,candidateConcurrentRequests:29,candidateMissingResponses:0,candidateSequentialRequests:58,portraitsPerConsumer:29,independentAbort:true,differentTokensDoNotShare:true,completedResultsNotCached:true};
 await writeFile(join(output,'sharing-browser.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));await page.close();
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

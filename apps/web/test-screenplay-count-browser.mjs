import assert from 'node:assert/strict';
import { createServer } from 'vite';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const parent = join(homedir(), '.local/share/tf2-voice-archive/physical-reader/scratch');
await mkdir(parent, {recursive:true});
const scratch = await mkdtemp(join(parent, 'count-'));
const server = await createServer({ cacheDir: scratch, plugins: [{name:'fixture',configureServer(vite) {vite.middlewares.use((req,res,next) => {
  if (req.url !== '/__count') return next();
  void vite.transformIndexHtml(req.url, `<div id="app"></div><script type="module">import {createApp,h,reactive} from 'vue'; import Reader from '/src/TranscriptReader.vue'; import '/src/style.css'; window.state=reactive({filters:{demoId:'synthetic-demo'}}); createApp({render:()=>h(Reader,{filters:window.state.filters,ref:r=>window.reader=r})}).mount('#app');</script>`).then(html=>res.end(html));
});}}], server:{host:'127.0.0.1',port:5205,strictPort:true}});
let browser;
try {
 await server.listen(); browser = await chromium.launch({executablePath:process.env.PHYSICAL_READER_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page = await browser.newPage({viewport:{width:390,height:850}}), reads=[];
 let failStatus = 503, failed = false, expires = '2099-01-01', mismatch = false, holdRetry = false, releaseRetry, failIndex = 2;
 await page.addInitScript(()=>{let hidden=true; Object.defineProperty(document,'hidden',{get:()=>hidden}); window.setHidden=v=>{hidden=v;document.dispatchEvent(new Event('visibilitychange'));};});
 await page.route('**/api/**',async route=>{const url=new URL(route.request().url());
  if(url.pathname.endsWith('/credits')) return route.fulfill({json:{snapshot:'42',demo_id:'synthetic-demo',recorded_at:null,map:'cp_test',cast:[],order_by:'first_seen'}});
  if(url.pathname!=='/api/screenplay') return route.fulfill({status:404,body:''});
  const located = url.searchParams.has('clipId');
  const n=located ? 4 : Number(url.searchParams.get('cursor')||0); reads.push(n);
  if (n === 2 && mismatch) return route.fulfill({json:{token:'changed',snapshot:'42',lines:[],entries:[],next:null}});
  if (n === failIndex && !located && failStatus && !failed) { failed = true; return route.fulfill({status:failStatus,body:''}); }
  if (n === 2 && holdRetry && failed) await new Promise(resolve => releaseRetry = resolve);
  const entries=Array.from({length:10},(_,i)=>({type:'voice',line:{clip_id:`clip-${n}-${i}`,demo_id:'synthetic-demo',speaker_name:'Actor',steam_id:null,transcript:'Synthetic dialogue',recorded_at:null,round_time_ms:null,source_ordinal:i,audio_url:'',words:[]}}));
  return route.fulfill({json:{token:'signed',snapshot:'42',expires,scope:{demoId:'synthetic-demo'},previous:n?String(n-1):null,next:n<4?String(n+1):null,page_index:n,located_clip_id:located ? 'clip-4-0' : undefined,entries,lines:entries.map(e=>e.line)}});
 });
 await page.goto('http://127.0.0.1:5205/__count'); await page.locator('.physical-paper').waitFor({timeout:15000}).catch(async e => { console.log(await page.locator('body').innerText(), reads); throw e; }); await page.waitForTimeout(300);
 assert.deepEqual(reads,[0,1]); await page.evaluate(()=>window.setHidden(false));
 await page.waitForFunction(()=>window.reader?.streamedEntries.length===20);
 await page.waitForTimeout(350);
 assert.deepEqual(reads,[0,1,2]);
 assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'),'1');
 assert.ok((await page.locator('.physical-page-total').innerText()).includes('…'));
 assert.equal(await page.getByText('Couldn’t load the screenplay.').count(),0);
 await page.getByRole('button',{name:'Last page'}).click();
 await page.getByRole('button',{name:'Retry loading pages'}).click();
 await page.waitForFunction(()=>window.reader?.streamedEntries.length===50); await page.waitForFunction(()=>!document.querySelector('.physical-navigation')?.textContent.includes('…'));
 assert.deepEqual(reads,[0,1,2,2,3,4]);
 const result = await page.locator('.physical-navigation').evaluate(async nav => {
   const props = nav.__vueParentComponent.props;
   const {createScreenplayLayout} = await import('/src/screenplay-pdf.ts');
   const {default: fontUrl} = await import('/src/assets/fonts/NotoSansMono-Regular.ttf?url');
   const bytes = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
   const layout = await createScreenplayLayout(props.entries, bytes, {publicOrigin:"https://papers.example.invalid",title:props.title, credits:props.credits, actorSides:props.actorSides, featuredSteamId:props.featuredSteamId, showEvents:props.showEvents}, new AbortController().signal);
   return {actual:Number(nav.querySelector('.physical-page-total').textContent.replace(/[^0-9]/g,'')), expected:layout.pages.length, current:Number(nav.querySelector('input').value)};
 });
 assert.equal(result.actual,result.expected); assert.equal(result.current,result.expected);
 for (const status of [403,404,409,410]) {
   reads.length=0; failed=false; failStatus=status;
   await page.reload(); await page.locator('.physical-paper').waitFor(); await page.evaluate(()=>window.setHidden(false));
   await page.getByText('Couldn’t load the screenplay.').waitFor();
   assert.equal(await page.locator('.physical-paper').count(),0, `HTTP ${status} must fail closed`);
 }
 reads.length=0; failed=false; failStatus=0; mismatch=true;
 await page.reload(); await page.locator('.physical-paper').waitFor(); await page.evaluate(()=>window.setHidden(false));
 await page.getByText('Couldn’t load the screenplay.').waitFor();
 assert.equal(await page.locator('.physical-paper').count(),0, 'changed signed token fails closed');
 mismatch=false; failed=false; failStatus=503; expires=new Date(Date.now()+3500).toISOString();
 await page.reload(); await page.locator('.physical-paper').waitFor(); await page.evaluate(()=>window.setHidden(false));
 await page.waitForFunction(()=>window.reader?.streamedEntries.length===20);
 await page.waitForTimeout(200); holdRetry=true;
 await page.getByRole('button',{name:'Last page'}).click();
 await page.getByRole('button',{name:'Retry loading pages'}).click();
 await page.getByText('Couldn’t load the screenplay.').waitFor({timeout:6000});
 holdRetry=false; releaseRetry?.();
 assert.equal(await page.locator('.physical-paper').count(),0, 'retained pages clear at signed expiry');
 expires='2099-01-01'; failStatus=0;
 await page.evaluate(()=>window.state.filters={demoId:'synthetic-demo', highlightSteamId:'new-scope'});
 await page.locator('.physical-paper').waitFor();
 await page.waitForFunction(()=>window.reader?.streamedEntries.length===50);
 // An initial located preview must survive root backfill failure and offer retry
 // even though it has no numbered navigation yet.
 failed=false; failStatus=503; failIndex=0;
 await page.evaluate(()=>window.state.filters={demoId:'synthetic-demo',clipId:'clip-4-0'});
 await page.getByRole('button',{name:'Retry loading pages'}).waitFor();
 assert.equal(await page.locator('.physical-paper').count(),1, 'signed preview survives transient root error');
 assert.equal(await page.getByText('Couldn’t load the screenplay.').count(),0);
 await page.getByRole('button',{name:'Retry loading pages'}).click();
 await page.waitForFunction(()=>window.reader?.streamedEntries.length===50);
 await page.waitForFunction(()=>!document.querySelector('.physical-navigation')?.textContent.includes('…'));
 assert.equal(await page.getByRole('button',{name:'Retry loading pages'}).count(),0);
 console.log('Chrome transient retry, preview recovery, invalidation, expiry and new-scope recovery passed.');
} finally {await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

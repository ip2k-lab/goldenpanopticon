// Installed Chrome, synthetic local API only. No production reads or raw fixture artifacts.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdir, mkdtemp, rm, readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=new URL('.',import.meta.url).pathname;
const scratchParent=process.env.BATCH_TEST_SCRATCH || join(homedir(),'.local/share/tf2-voice-archive/signed-reader-batches/scratch');
await mkdir(scratchParent,{recursive:true});
const scratch=await mkdtemp(join(scratchParent,'tf2-batches-'));
const cast=Array.from({length:48},(_,i)=>({steam_id:String(76561198000000000n+BigInt(i)),name:'Cast '+i,classes:[],avatar_available:i<29}));
const fixture=Array.from({length:739},(_,i)=>i%5===0?{type:'event',event:{event_id:'event-'+i,demo_id:'synthetic',kind:'teamplay_round_start',demo_time_ms:i*1000,map:'cp_fixture'}}:{type:'voice',role:i%10===1?'cue':'own',line:{clip_id:'clip-'+i,demo_id:'synthetic',map:'cp_fixture',speaker_name:'Fixture actor',steam_id:'76561198000000000',transcript:'Dialogue number '+i+'.',recorded_at:null,round_time_ms:null,demo_time_ms:i*1000,source_ordinal:i,audio_url:'',words:[]}});
const harness=`import {createApp,h} from 'vue'; import Reader from '/src/TranscriptReader.vue'; import Toaster from '/src/CartToaster.vue'; import '/src/style.css';
const q=new URLSearchParams(location.search);createApp({render:()=>h('main',[h(Toaster),h(Reader,{filters:q.has('sides')?{steamId:'76561198000000000'}:{demoId:'synthetic'},actorSides:q.has('sides'),ref:r=>window.reader=r})])}).mount('#app');`;
const server=await createServer({root,cacheDir:join(scratch,'vite'),plugins:[{name:'batch-fixture',resolveId:id=>id==='virtual:batch-fixture'?'\0batch-fixture':undefined,load:id=>id==='\0batch-fixture'?harness:undefined,configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__batches'))return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:batch-fixture"</script>').then(html=>res.end(html));});}}],server:{host:'127.0.0.1',port:0}});
const tidy=value=>value.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
let browser;
const receipts=[];
try {
 await server.listen();const base=server.resolvedUrls.local[0];browser=await chromium.launch({...(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:{channel:'chrome'}),headless:true,args:['--mute-audio']});
 for(const [width,events,sides] of [[1280,true,false],[390,false,false],[390,true,true]]) {
  const page=await browser.newPage({viewport:{width,height:850},hasTouch:true,acceptDownloads:true});const errors=[],reads=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(({events})=>{localStorage.setItem('panopticon.showPlayerEvents.v1',events?'1':'0');window.firstPaperMs=0;new MutationObserver(()=>{if(!window.firstPaperMs&&document.querySelector('.physical-paper text'))window.firstPaperMs=performance.now()}).observe(document,{subtree:true,childList:true})},{events});
  let phase='reader',validations=0;const avatarReads=[];
  const portrait=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=24;c.getContext('2d').fillRect(0,0,24,24);return c.toDataURL('image/png').split(',')[1]}),'base64');
  await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url());
   if(url.pathname.endsWith('/avatar')){avatarReads.push({phase,id:url.pathname.split('/').at(-2)});return route.fulfill({contentType:'image/png',body:portrait})}
   if(url.pathname==='/api/screenplay/validate'){validations++;return route.fulfill({json:{token:'signed',snapshot:'42'}})}
   if(url.pathname==='/api/screenplay/credits')return route.fulfill({json:{snapshot:'42',demo_id:'synthetic',map:'cp_fixture',recorded_at:null,cast:sides?[]:cast,order_by:'first_seen'}});
   if(url.pathname==='/api/screenplay/document') {
    const show=url.searchParams.get('showEvents')!=='0',entries=show?fixture:fixture.filter(e=>e.type==='voice');
    reads.push({phase,document:true,paperVisible:await page.locator('.physical-paper').count()});
    return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',showEvents:show,scope:sides?{steamId:'76561198000000000',sides:true}:{demoId:'synthetic'},total_entries:entries.length,entries}});
   }
   if(url.pathname!=='/api/screenplay')return route.fulfill({status:404,body:''});
   const show=url.searchParams.get('showEvents')!=='0',all=show?fixture:fixture.filter(e=>e.type==='voice');
   const limit=Number(url.searchParams.get('limit')||100),start=Number(url.searchParams.get('cursor')||0),signed=url.searchParams.has('token');
   reads.push({phase,limit,start,signed,projection:url.searchParams.get('projection'),paperVisible:await page.locator('.physical-paper').count()});
   assert.ok(limit<=250);if(!signed)assert.equal(limit,100);
   await new Promise(resolve=>setTimeout(resolve,25));
   const entries=all.slice(start,start+limit);
   return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',scope:sides?{steamId:'76561198000000000',sides:true}:{demoId:'synthetic'},entry_offset:start,total_entries:all.length,previous:start?String(Math.max(0,start-limit)):null,next:start+limit<all.length?String(start+limit):null,entries,lines:entries.filter(e=>e.type==='voice').map(e=>e.line),events:entries.filter(e=>e.type==='event').map(e=>e.event)}});
  });
  await page.goto(base+'__batches'+(sides?'?sides':''));await page.locator('.physical-paper text').first().waitFor({timeout:30000});
  const firstPaperMs=await page.evaluate(()=>window.firstPaperMs);
  if(!sides){await page.waitForFunction(()=>document.querySelector('.physical-navigation'));await page.waitForTimeout(300);assert.equal(avatarReads.filter(r=>r.phase==='reader').length,29)}
  const expected=(events?fixture:fixture.filter(e=>e.type==='voice')).length;
  await page.getByRole('button',{name:'Last page',exact:true}).click();
  await page.waitForFunction(expected=>window.reader?.streamedEntries?.length===expected,expected,{timeout:30000});
  const nav=page.getByRole('navigation',{name:'Physical screenplay pages'});
  await page.waitForFunction(()=>/\d+$/.test(document.querySelector('.physical-navigation [role=status]')?.textContent?.trim()||''));
  assert.equal(reads.filter(r=>r.phase==='reader'&&r.document).length,1,'reader loads one complete document');
  phase='pdf';const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByRole('button',{name:/Download entire .*PDF$/}).click()]);
  // Success must leave pointer/keyboard navigation immediately usable, including
  // narrow screens where the previous persistent status panel covered Last.
  await page.getByText('PDF download started.',{exact:true}).waitFor();
  assert.equal(await page.locator('.pdf-status-panel:visible').count(),0);
  await nav.getByRole('button',{name:'First page',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.physical-paper')?.dataset.pageNumber==='1');
  const next=nav.getByRole('button',{name:'Next page',exact:true});
  if(width===390) await next.tap(); else await next.click();
  await page.waitForFunction(()=>document.querySelector('.physical-paper')?.dataset.pageNumber==='2');
  const last=nav.getByRole('button',{name:'Last page',exact:true});
  if(width===390) await last.tap(); else {await last.focus();await page.keyboard.press('Enter');}
  const data=await readFile(await download.path());
  if(!sides){assert.equal(avatarReads.filter(r=>r.phase==='pdf').length,29);assert.match(data.toString('latin1'),/\/Subtype \/Image/)}
  const pdf=execFileSync(process.env.PDFTOTEXT || 'pdftotext',['-raw','-','-'],{input:data,encoding:'utf8',maxBuffer:32*1024*1024}).split('\f');if(!pdf.at(-1).trim())pdf.pop();
  const total=Number((await nav.getByRole('status').textContent()).trim().match(/\d+$/)[0]);assert.equal(pdf.length,total);
  const field=nav.getByRole('spinbutton');
  for(let i=1;i<=total;i++){
   await field.fill(String(i));await field.press('Enter');await field.blur();await page.waitForFunction(n=>Number(document.querySelector('.physical-paper')?.dataset.pageNumber)===n,i);
   const svg=await page.locator('.physical-paper text').allTextContents();assert.equal(tidy(svg.join('')),tidy(pdf[i-1]),`reader/PDF page${i}`);
  }
  assert.equal(reads.filter(r=>r.phase==='pdf'&&r.document).length,0,'PDF reuses the completed reader document');assert.equal(validations>=1,true);
  phase='table';await page.getByRole('combobox',{name:'Transcript format'}).selectOption({label:'Table'});
  await page.waitForFunction(()=>document.querySelector('.voice-line-table,.compact-demo-table'));
  assert.equal(reads.filter(r=>r.phase==='table').at(-1)?.limit,100);
  assert.deepEqual(errors,[]);
  receipts.push({width,events,sides,sourceEntries:expected,firstPaperMs,readerPages:total,pdfPages:pdf.length,readerPdfAllPagesIdentical:true,reads,validations,avatarRequests:avatarReads.length});
  await download.delete();await page.close();
 }
 // Export started during reader preparation shares the pending document request.
 {
  const page=await browser.newPage({acceptDownloads:true}); let release, held=false, documents=0;
  await page.route('**/api/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:'signed',snapshot:'42'}});
   if(u.pathname==='/api/screenplay/credits')return route.fulfill({json:{snapshot:'42',demo_id:'synthetic',map:'cp_fixture',recorded_at:null,cast:[],order_by:'first_seen'}});
   if(u.pathname==='/api/screenplay/document') { documents++; held=true;await new Promise(resolve=>release=resolve);return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',showEvents:true,scope:{demoId:'synthetic'},total_entries:fixture.length,entries:fixture}}); }
   if(u.pathname==='/api/screenplay')return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',scope:{demoId:'synthetic'},previous:null,next:'next',entries:fixture.slice(0,100),lines:[]}});
   return route.fulfill({status:404});
  });
  await page.addInitScript(()=>localStorage.setItem('panopticon.showPlayerEvents.v1','1'));
  await page.goto(base+'__batches'); await page.locator('.physical-paper text').first().waitFor({timeout:30000});
  await page.waitForFunction(()=>document.querySelector('.pdf-button'));
  for(let i=0;i<200&&!held;i++)await page.waitForTimeout(25);
  assert.ok(held,'reader requested its document');
  await page.getByRole('button',{name:/Download entire .*PDF$/}).click();
  await page.getByRole('button',{name:'Cancel PDF download',exact:true}).click();
  await page.getByText('PDF download cancelled.',{exact:true}).waitFor();
  assert.equal(documents,1,'cancelling export does not abort or duplicate the reader request');
  const downloadReady=page.waitForEvent('download',{timeout:30000});
  await page.getByRole('button',{name:/Download entire .*PDF$/}).click();
  await page.waitForTimeout(100); assert.equal(documents,1,'export shares the pending reader request');
  release(); const download=await downloadReady; await download.delete();
  assert.equal(documents,1); await page.close();
 }
 // Reader formatting can fail independently of a later export font request.
 {
  const page=await browser.newPage({acceptDownloads:true});let fonts=0, allowFont=false;
  await page.route('**/*.ttf*',route=>{ fonts++; return allowFont?route.continue():route.fulfill({status:503}); });
  await page.route('**/api/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:'signed',snapshot:'42'}});
   if(u.pathname==='/api/screenplay/document')return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',showEvents:true,scope:{steamId:'76561198000000000',sides:true},total_entries:fixture.length,entries:fixture}});
   if(u.pathname==='/api/screenplay')return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',scope:{steamId:'76561198000000000',sides:true},previous:null,next:'next',entries:fixture.slice(0,100),lines:[]}});
   return route.fulfill({status:404});
  });
  await page.addInitScript(()=>localStorage.setItem('panopticon.showPlayerEvents.v1','1'));
  await page.goto(base+'__batches?sides');
  await page.waitForFunction(expected=>window.reader?.streamedEntries?.length===expected,fixture.length,{timeout:30000});
  await page.getByText('Couldn’t format these pages.',{exact:false}).waitFor({timeout:30000});
  allowFont=true;
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByRole('button',{name:/Download entire .*PDF$/}).click()]);
  assert.ok(fonts>=2,'export retries the font independently');
  await download.delete();await page.close();
 }
 // A failed shared document attempt must release export for an independent retry.
 {
  const page=await browser.newPage({acceptDownloads:true});let release, held=false, documents=0;
  await page.route('**/api/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:'signed',snapshot:'42'}});
   if(u.pathname==='/api/screenplay/document') {
    documents++;
    if(documents===1){held=true;await new Promise(resolve=>release=resolve);return route.fulfill({status:502});}
    return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',showEvents:true,scope:{steamId:'76561198000000000',sides:true},total_entries:fixture.length,entries:fixture}});
   }
   if(u.pathname==='/api/screenplay')return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',scope:{steamId:'76561198000000000',sides:true},previous:null,next:'next',entries:fixture.slice(0,100),lines:[]}});
   return route.fulfill({status:404});
  });
  await page.addInitScript(()=>localStorage.setItem('panopticon.showPlayerEvents.v1','1'));
  await page.goto(base+'__batches?sides');await page.locator('.physical-paper text').first().waitFor({timeout:30000});
  for(let i=0;i<200&&!held;i++)await page.waitForTimeout(25);
  assert.ok(held);await page.getByRole('button',{name:/Download entire .*PDF$/}).click();release();
  const retry=page.getByRole('button',{name:/Retry download of .*PDF$/});await retry.waitFor({timeout:30000});
  const downloadReady=page.waitForEvent('download',{timeout:30000});await retry.click();
  const download=await downloadReady;assert.equal(documents,2);await download.delete();await page.close();
 }
 if(process.env.BATCH_TEST_OUTPUT){await mkdir(process.env.BATCH_TEST_OUTPUT,{recursive:true});await writeFile(join(process.env.BATCH_TEST_OUTPUT,'browser.json'),JSON.stringify(receipts,null,2));}
 console.log(JSON.stringify(receipts.map(({reads,...receipt})=>({...receipt,readerRequests:reads.filter(r=>r.phase==='reader').length,pdfRequests:reads.filter(r=>r.phase==='pdf').length}))));
} finally {await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

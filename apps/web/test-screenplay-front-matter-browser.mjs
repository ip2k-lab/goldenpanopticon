// Synthetic, loopback-only acceptance for the actual physical screenplay.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdtemp, mkdir, rm, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {execFileSync} from 'node:child_process';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const scratchParent = process.env.FRONT_MATTER_SCRATCH || join(homedir(), '.local/share/tf2-voice-archive/front-matter/scratch');
await mkdir(scratchParent, {recursive:true});
const scratch = await mkdtemp(join(scratchParent, 'run-'));
const harness = `import {createApp,h,reactive} from 'vue'; import Reader from '/src/TranscriptReader.vue'; import '/src/style.css';
window.state=reactive({filters:{demoId:'synthetic'},sides:false}); createApp({render:()=>h(Reader,{filters:window.state.filters,actorSides:window.state.sides,onNavigate:f=>window.state.filters=f})}).mount('#app');`;
const server = await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),plugins:[{
 name:'synthetic-front-matter',resolveId:id=>id==='virtual:front-matter'?'\0front-matter':undefined,load:id=>id==='\0front-matter'?harness:undefined,
 configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!=='/__front-matter')return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:front-matter"</script>').then(html=>res.end(html));});}
}],server:{host:'127.0.0.1',port:0}});
let browser, pending, pendingSettled = false;
try {
 await server.listen(); const origin=server.resolvedUrls.local[0];
 browser=await chromium.launch(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE,headless:true}:{channel:'chrome',headless:true});
 const page=await browser.newPage({timezoneId:'America/Los_Angeles',viewport:{width:390,height:850},acceptDownloads:true});
 const errors=[], requests=[]; let downloads=0;
 page.on('pageerror',e=>errors.push(e.message));
 page.on('request',request=>requests.push(request.url()));
 page.on('download',()=>downloads++);
 let mode='normal', creditRequests=0;
 const cast=[{steam_id:'76561198000000001',name:'Synthetic speaking actor',classes:['Scout'],has_voice:true,avatar_available:true},{steam_id:'76561198000000002',name:'Synthetic silent actor',classes:[],has_voice:false}];
 const line={clip_id:'synthetic-clip',demo_id:'synthetic',map:'cp_MiXeD',speaker_name:'Synthetic speaking actor',steam_id:cast[0].steam_id,transcript:'Synthetic dialogue',recorded_at:null,demo_time_ms:0,round_time_ms:null,audio_url:'',words:[]};
 const avatar=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=24;c.getContext('2d').fillRect(0,0,24,24);return c.toDataURL('image/png').split(',')[1];}),'base64');
 await page.route('**/api/**',async route=>{
  const url=new URL(route.request().url());
  if(url.pathname.endsWith('/avatar'))return url.pathname.includes(cast[1].steam_id) ? route.fulfill({status:404}) : route.fulfill({contentType:'image/png',body:avatar});
  if(url.pathname==='/api/screenplay/document')return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',showEvents:url.searchParams.get('showEvents')==='1',scope:{demoId:'synthetic'},total_entries:1,entries:[{type:'voice',line}]}});
  if(url.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:url.searchParams.get('token'),snapshot:'42'}});
  if(url.pathname==='/api/screenplay/credits') {
   creditRequests++;const selected=mode;
   if(selected==='pending') await new Promise(resolve=>pending=resolve);
   try{return await route.fulfill(selected==='withdrawn'?{status:403,json:{error:'private detail'}}:{json:{snapshot:selected==='snapshot'?'43':'42',demo_id:selected==='demo'?'wrong':'synthetic',recorded_at:'2026-01-02T00:05:00Z',map:'cp_MiXeD',cast,order_by:'first_seen'}});}catch{return;}finally{if(selected==='pending')pendingSettled=true;}
  }
  if(url.pathname==='/api/screenplay' || url.pathname.endsWith('/voice')) {
   const day=url.searchParams.has('day'), sides=url.searchParams.has('steamId') || url.pathname.endsWith('/voice');
   const scopedLine={...line,transcript:day?'Day-scope dialogue':sides?'Sides dialogue':line.transcript};
   return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',scope:day?{day:'2026-01-01'}:sides?{steamId:cast[0].steam_id,sides:true}:{demoId:'synthetic'},previous:null,next:null,lines:[scopedLine],entries:[{type:'voice',line:scopedLine}],...(url.searchParams.get('clipId')==='synthetic-clip'?{located_clip_id:'synthetic-clip'}:{})}});
  }
  return route.fulfill({status:404,body:''});
 });
 await page.goto(origin+'__front-matter');
 await page.locator('.physical-paper text').filter({hasText:'cp_MiXeD'}).waitFor();
 const cover=await page.locator('.physical-paper text').allTextContents();
 assert.ok(cover.includes('01 JAN 2026 16:05'),'cover displays browser-local date from UTC');
 const nav=page.getByRole('navigation',{name:'Physical screenplay pages'});
 const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Download entire screenplay PDF'}).click()]);
 assert.equal(download.suggestedFilename(),'cp_mixed_2026_01_01_16_05-screenplay.pdf');
 const pdfBytes=await readFile(await download.path());
 assert.ok(!pdfBytes.includes(Buffer.from('signed')),'signed token never enters PDF');
 assert.ok(pdfBytes.includes(Buffer.from('/Subtype /Image')),'local avatar is embedded');
 assert.ok(pdfBytes.includes(Buffer.from('https://papers.example.invalid/#speaker/'+cast[0].steam_id)),'cast profile link is embedded');
 assert.ok(requests.every(url=>new URL(url).origin===new URL(origin).origin),'no external PDF or avatar fetch');
 const pdf=execFileSync(process.env.PDFTOTEXT||'pdftotext',['-raw','-','-'],{input:pdfBytes,encoding:'utf8'}).split('\f');
 const tidy=s=>s.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
 assert.equal(tidy(cover.join('')),tidy(pdf[0]),'visible SVG cover equals downloaded PDF cover');
 await nav.getByRole('button',{name:'Next page',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('.physical-paper')?.dataset.pageNumber==='2');
 const castPage=await page.locator('.physical-paper text').allTextContents();
 assert.equal(tidy(castPage.join('')),tidy(pdf[1]),'visible SVG cast equals downloaded PDF cast');
 assert.ok(castPage.some(x=>x.includes('Synthetic speaking actor'))&&castPage.some(x=>x.includes('Synthetic silent actor')));
 await download.delete();
 // A cancelled export waiting for credits must never start a download.
 mode='pending'; pending=undefined; pendingSettled=false; const beforeDownloads=downloads;
 await page.getByRole('button',{name:'Download entire screenplay PDF'}).click();
 let cancelDeadline=Date.now()+10000; while(!pending){assert.ok(Date.now()<cancelDeadline,'export credits arrived');await page.waitForTimeout(10);}
 await page.getByRole('button',{name:'Cancel PDF download',exact:true}).click(); pending();
 await page.getByText('PDF download cancelled.',{exact:true}).waitFor();
 while(!pendingSettled){assert.ok(Date.now()<cancelDeadline,'cancelled credits settled');await page.waitForTimeout(10);}
 assert.equal(downloads,beforeDownloads,'cancelled export starts no download');
 pending=undefined; pendingSettled=false; mode='normal';
 for(const failure of ['snapshot','demo','withdrawn']) {
  mode=failure; await page.evaluate(f=>window.state.filters={demoId:'synthetic',clipId:'attempt-'+f},failure);
  await page.getByRole('button',{name:'Retry title and cast'}).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('private detail'));
  mode='normal'; await page.getByRole('button',{name:'Retry title and cast'}).click();
  await page.locator('.physical-paper text').filter({hasText:'01 JAN 2026 16:05'}).waitFor();
  assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'),'1');
  await page.locator('.physical-paper text').filter({hasText:'STARRING:'}).waitFor();
 }
 // Credits belong only to a single-demo physical screenplay, not table,
 // actor sides, or a day scope. Wait for each new view before checking calls.
 let creditsBefore=creditRequests;
 await page.getByRole('combobox',{name:'Transcript format'}).selectOption({label:'Table'});
 await page.locator('table').waitFor();
 assert.equal(creditRequests,creditsBefore,'table does not request credits');
 await page.getByRole('combobox',{name:'Transcript format'}).selectOption({label:'Screenplay'});
 await page.locator('.physical-paper text').filter({hasText:'01 JAN 2026 16:05'}).waitFor();
 creditsBefore=creditRequests;
 const sidesResponse=page.waitForResponse(response=>{const u=new URL(response.url());return u.pathname==='/api/screenplay' && u.searchParams.get('steamId')===cast[0].steam_id;});
 await page.evaluate(id=>{window.state.sides=true;window.state.filters={steamId:id};},cast[0].steam_id);
 await sidesResponse; await page.locator('.physical-paper text').filter({hasText:'Sides dialogue'}).waitFor();
 assert.equal(creditRequests,creditsBefore,'actor sides do not request credits');
 const dayResponse=page.waitForResponse(response=>{const u=new URL(response.url());return u.pathname==='/api/screenplay' && u.searchParams.get('day')==='2026-01-01';});
 await page.evaluate(()=>{window.state.sides=false;window.state.filters={day:'2026-01-01'};});
 await dayResponse; await page.locator('.physical-paper text').filter({hasText:'Day-scope dialogue'}).waitFor();
 assert.equal(creditRequests,creditsBefore,'day scope does not request credits');
 await page.evaluate(()=>window.state.filters={demoId:'synthetic'});
 await page.locator('.physical-paper text').filter({hasText:'01 JAN 2026 16:05'}).waitFor();
 // Many cast entries cannot prevent a deep link from focusing its dialogue.
 cast.push(...Array.from({length:198},(_,i)=>({steam_id:String(76561198000000100n+BigInt(i)),name:`Synthetic cast ${i}`,classes:[],has_voice:true})));
 await page.evaluate(()=>window.state.filters={demoId:'synthetic',clipId:'synthetic-clip'});
 await page.waitForFunction(()=>Number(document.querySelector('.physical-navigation input')?.max)>4);
 await page.waitForFunction(()=>{const active=document.activeElement;return active?.getAttribute('data-clip-id')==='synthetic-clip' && active.getBoundingClientRect().top>=0 && active.getBoundingClientRect().bottom<=innerHeight;});
 cast.splice(2);
 mode='pending'; pending=undefined; pendingSettled=false; await page.evaluate(()=>window.state.filters={demoId:'synthetic',clipId:'held'});
 // The route handler signals the actual delayed request, not an arbitrary wait.
 const deadline=Date.now()+10000;while(!pending){assert.ok(Date.now()<deadline,'credits request arrived');await page.waitForTimeout(10);}
 const newScope=page.waitForResponse(response=>{const u=new URL(response.url());return u.pathname==='/api/screenplay' && u.searchParams.get('day')==='2026-01-01';});
 await page.evaluate(()=>window.state.filters={day:'2026-01-01'}); await newScope;
 await page.waitForFunction(()=>window.state.filters.day==='2026-01-01' && !document.querySelector('.physical-paper')?.textContent?.includes('01 JAN 2026 16:05'));
 pending(); while(!pendingSettled){assert.ok(Date.now()<deadline,'delayed credits settled');await page.waitForTimeout(10);} await page.waitForTimeout(100);
 assert.equal(await page.locator('.physical-paper text').filter({hasText:'01 JAN 2026 16:05'}).count(),0,'late credits do not cross scope');
 assert.deepEqual(errors,[]);await page.close();
 console.log('Chrome: UTC to LA cover, downloaded PDF cover/cast parity, credit refusal/retry and stale scope passed');
} finally {pending?.();await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

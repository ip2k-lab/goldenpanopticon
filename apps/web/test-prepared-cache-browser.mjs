// Synthetic data supplied on stdin. Chrome/Vite are loopback-only; no archive rows are written.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright');
let input='';for await(const chunk of process.stdin)input+=chunk;
const samples=JSON.parse(input);
const harness=`import {createApp,h} from 'vue';import Reader from '/src/TranscriptReader.vue';import '/src/style.css';createApp({render:()=>h(Reader,{filters:{demoId:'synthetic-demo'}})}).mount('#app');`;
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:'.scratch/cache-proof-vite',plugins:[{name:'cache-proof',resolveId(id){if(id==='virtual:cache-proof')return '\0cache-proof'},load(id){if(id==='\0cache-proof')return harness},configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__cacheproof'))return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:cache-proof"</script>').then(html=>res.end(html));});}}],server:{host:'127.0.0.1',port:5213,strictPort:true}});
let browser;
try {
 await server.listen();browser=await chromium.launch({...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'}),headless:true,args:['--mute-audio']});
 const results=[];
 for(const zone of ['UTC','America/Los_Angeles'])for(const events of [false,true])for(const mode of ['dynamic','prepared']){
  const context=await browser.newContext({timezoneId:zone,acceptDownloads:true});const page=await context.newPage();const failures=[];page.on('pageerror',e=>failures.push(e.message));
  // Set exact value; this controls both root page and subsequent PDF calls.
  await page.addInitScript(value=>localStorage.setItem('panopticon.showPlayerEvents.v1',value),events?'1':'0');
  await page.route('**/api/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:samples[events?'on':'off'][mode].token,snapshot:'1'}});
   if(u.pathname==='/api/screenplay/credits')return route.fulfill({json:{snapshot:'1',demo_id:'synthetic-demo',map:'cp_synthetic',recorded_at:'2026-01-02T00:05:00Z',cast:[],order_by:'first_seen'}});
   if(u.pathname==='/api/screenplay')return route.fulfill({json:samples[events?'on':'off'][mode]});
   return route.fulfill({status:404,body:''});
  });
  const start=performance.now();await page.goto('http://127.0.0.1:5213/__cacheproof');await page.locator('.physical-paper text').first().waitFor({timeout:30000});
  const firstMs=performance.now()-start;const text=await page.locator('.physical-paper').allTextContents();
  const started=performance.now();const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByRole('button',{name:/Download entire .*PDF/i}).click()]);
  const pdf=await readFile(await download.path());const pdfMs=performance.now()-started;await download.delete();
  const pdftotext=process.env.PDFTOTEXT || 'pdftotext';
  const pdfText=execFileSync(pdftotext,['-','-'],{input:pdf,encoding:'utf8'}).replace(/\s+/g,' ').trim();
  assert.deepEqual(failures,[]);results.push({zone,events,mode,firstMs:Math.round(firstMs),pdfMs:Math.round(pdfMs),pdfBytes:pdf.length,text:text.join(' '),pdfText});await context.close();
 }
 for(let i=0;i<results.length;i+=2){assert.deepEqual(results[i].text,results[i+1].text);assert.deepEqual(results[i].pdfText,results[i+1].pdfText);}
 const titles=results.filter(x=>!x.events&&x.mode==='dynamic');
 assert.ok(titles[0].pdfText.includes('02 JAN 2026 00:05'),'UTC title');
 assert.ok(titles[1].pdfText.includes('01 JAN 2026 16:05'),'Pacific title');
 for(const zone of ['UTC','America/Los_Angeles']){
  const off=results.find(x=>x.zone===zone&&!x.events&&x.mode==='dynamic');
  const on=results.find(x=>x.zone===zone&&x.events&&x.mode==='dynamic');
  assert.ok(off.pdfText.includes('CHAT CANARY'),'events-off retains chat');
  assert.notEqual(off.pdfText,on.pdfText,'event toggle changes output');
 }

 if(samples.privacy){
  const page=await browser.newPage({acceptDownloads:true});
  await page.route('**/api/**',async route=>{const u=new URL(route.request().url());
   if(u.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:samples.privacy.token,snapshot:'1'}});
   if(u.pathname==='/api/screenplay/credits')return route.fulfill({json:{snapshot:'1',demo_id:'synthetic-demo',map:'cp_synthetic',recorded_at:'2026-01-02T00:05:00Z',cast:[],order_by:'first_seen'}});
   if(u.pathname==='/api/screenplay')return route.fulfill({json:samples.privacy});return route.fulfill({status:404,body:''});});
  await page.goto('http://127.0.0.1:5213/__cacheproof');await page.locator('.physical-paper text').first().waitFor({timeout:30000});
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByRole('button',{name:/Download entire .*PDF/i}).click()]);
  const pdf=await readFile(await download.path());await download.delete();
  const text=execFileSync(process.env.PDFTOTEXT || 'pdftotext',['-','-'],{input:pdf,encoding:'utf8'});
  for(const canary of ['VOICE CANARY','CHAT CANARY','ACTOR CANARY','TARGET CANARY','ASSIST CANARY'])assert.ok(!text.includes(canary),canary+' leaked into fresh fallback PDF');
  assert.ok(text.includes('SAFE VOICE'));await page.close();
 }
 console.log(JSON.stringify({parity:'reader and PDF text match for both toggles and timezones',privacyFallback:!!samples.privacy,results:results.map(({text,pdfText,...rest})=>rest)}));
}finally{await browser?.close();await server.close();}

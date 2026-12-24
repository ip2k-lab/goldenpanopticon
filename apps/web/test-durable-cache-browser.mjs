// Synthetic data supplied on stdin. Chrome/Vite are loopback-only; no archive rows are written.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright');
let input='';for await(const chunk of process.stdin)input+=chunk;
const {api,privacy}=JSON.parse(input);
const harness=`import {createApp,h} from 'vue';import Reader from '/src/TranscriptReader.vue';import '/src/style.css';createApp({render:()=>h(Reader,{filters:{demoId:'synthetic-demo'}})}).mount('#app');`;
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:'.scratch/durable-proof-vite',plugins:[{name:'cache-proof',resolveId(id){if(id==='virtual:cache-proof')return '\0cache-proof'},load(id){if(id==='\0cache-proof')return harness},configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__cacheproof'))return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:cache-proof"</script>').then(html=>res.end(html));});}}],server:{host:'127.0.0.1',port:0,proxy:{'/api':api}}});
let browser;
try {
 await server.listen();browser=await chromium.launch({...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'}),headless:true,args:['--mute-audio']});
 const results=[];
 for(const zone of ['UTC','America/Los_Angeles'])for(const events of [false,true])for(const mode of ['dynamic','prepared']){
  const context=await browser.newContext({timezoneId:zone,acceptDownloads:true});const page=await context.newPage();const failures=[];page.on('pageerror',e=>failures.push(e.message));
  // Set exact value; this controls both root page and subsequent PDF calls.
  await page.addInitScript(value=>localStorage.setItem('panopticon.showPlayerEvents.v1',value),events?'1':'0');
  await page.setExtraHTTPHeaders({'x-cache-proof-mode':mode});
  const start=performance.now();await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__cacheproof`);await page.locator('.physical-paper text').first().waitFor({timeout:10000}).catch(async e=>{console.error('BODY',await page.locator('body').innerText(),'ERRORS',failures);throw e});
  const firstMs=performance.now()-start;const text=await page.locator('.physical-paper').allTextContents();
  const started=performance.now();const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByRole('button',{name:/Download entire .*PDF/i}).click()]);
  const pdf=await readFile(await download.path());const pdfMs=performance.now()-started;await download.delete();
  const pdftotext=process.env.PDFTOTEXT || 'pdftotext';
  const pdfText=execFileSync(pdftotext,['-','-'],{input:pdf,encoding:'utf8'}).replace(/\s+/g,' ').trim();
  assert.deepEqual(failures,[]);results.push({zone,events,mode,firstMs:Math.round(firstMs),pdfMs:Math.round(pdfMs),pdfBytes:pdf.length,text:text.join(' '),pdfText});await context.close();
 }
 for(let i=0;i<results.length;i+=2){assert.deepEqual(results[i].text,results[i+1].text);assert.deepEqual(results[i].pdfText,results[i+1].pdfText);}
 if(privacy){
  for(const result of results){
   for(const canary of ['VOICE CANARY','CHAT CANARY','ACTOR CANARY','TARGET CANARY','ASSIST CANARY'])assert.ok(!result.pdfText.includes(canary),canary+' leaked');
   assert.ok(result.pdfText.includes('SAFE VOICE'));
  }
 } else {
  const titles=results.filter(x=>!x.events&&x.mode==='dynamic');
  assert.ok(titles[0].pdfText.includes('02 JAN 2026 00:05'),'UTC title');
  assert.ok(titles[1].pdfText.includes('01 JAN 2026 16:05'),'Pacific title');
  for(const zone of ['UTC','America/Los_Angeles']){
   const off=results.find(x=>x.zone===zone&&!x.events&&x.mode==='dynamic');
   const on=results.find(x=>x.zone===zone&&x.events&&x.mode==='dynamic');
   assert.ok(off.pdfText.includes('CHAT CANARY'),'events-off retains chat');
   assert.notEqual(off.pdfText,on.pdfText,'event toggle changes output');
  }
 }

 console.log(JSON.stringify({parity:'reader and PDF text match for both toggles and timezones',privacy,results:results.map(({text,pdfText,...rest})=>rest)}));
}finally{await browser?.close();await server.close();}

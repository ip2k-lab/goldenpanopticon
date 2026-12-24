// Local-only synthetic acceptance in installed Google Chrome. No public traffic.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const harness = `import {createApp,h} from 'vue';
import Reader from '/src/TranscriptReader.vue'; import Download from '/src/TranscriptDownload.vue';
import '/src/style.css';
createApp({render:()=>location.search.includes('reader')?h(Reader,{filters:{demoId:'synthetic'}}):h(Download,{format:location.search.includes('csv')?'csv':'pdf',token:'signed',snapshot:'42',showEvents:true,apiBase:'',title:''})}).mount('#app');`;
const server = await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:'.scratch/authority-vite',plugins:[{
 name:'authority-harness',resolveId(id){if(id==='virtual:authority')return '\0authority'},load(id){if(id==='\0authority')return harness},
 configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__authority'))return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:authority"</script>').then(html=>res.end(html))})}
}],server:{host:'127.0.0.1',port:5211,strictPort:true}});
let browser;
try {
 await server.listen(); browser=await chromium.launch({...(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:{channel:'chrome'}),headless:true,args:['--mute-audio']});
 for(const format of ['pdf','csv']) for(const revoked of [false,true]) {
  const page=await browser.newPage(); let downloads=0, validations=0, roots=0;
  page.on('download',download=>{downloads++;void download.delete().catch(()=>{});});
  await page.route('**/api/**', async route=>{
   const url=new URL(route.request().url());
   if(url.pathname==='/api/screenplay/validate'){validations++;return route.fulfill({status:revoked?409:200,json:revoked?{error:'private'}:{token:'signed',snapshot:'42'}})}
   if(url.pathname==='/api/screenplay/credits')return route.fulfill({json:{snapshot:'42',demo_id:'synthetic',map:'cp_synthetic',recorded_at:null,cast:[],order_by:'name'}});
   if(url.pathname==='/api/screenplay/document'){roots++;return route.fulfill({json:{token:'signed',snapshot:'42',showEvents:true,expires:'2099-01-01',scope:{demoId:'synthetic'},entries:[],total_entries:0}})}
   return route.fulfill({status:404,body:''});
  });
  await page.goto('http://127.0.0.1:5211/__authority?'+format);
  await page.getByRole('button',{name:format==='pdf'?'Download entire screenplay PDF':'Download entire transcript table CSV'}).click();
  await page.waitForFunction(()=>document.querySelector('.pdf-button')?.getAttribute('aria-busy')==='false');
  await page.waitForTimeout(200);
  assert.equal(validations,1,await page.locator('.pdf-status').textContent());assert.equal(roots,1);assert.equal(downloads,revoked?0:1,format);
  await page.close();
 }
 for(const failure of ['next','credits']) {
  const page=await browser.newPage(); let release, held;
  await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url());
   if(url.pathname==='/api/screenplay/validate')return route.fulfill({json:{token:'signed',snapshot:'42'}});
   if(url.pathname==='/api/screenplay/credits') {
    if(failure==='credits') { held=true;await new Promise(r=>release=r);return route.fulfill({status:409,json:{error:'private'}}); }
    return route.fulfill({json:{snapshot:'42',demo_id:'synthetic',map:'cp_synthetic',recorded_at:null,cast:[{steam_id:'76561198000000000',name:'Synthetic cast',classes:[]}],order_by:'name'}});
   }
   if(url.pathname==='/api/screenplay/document' && failure==='next') { held=true;await new Promise(r=>release=r);return route.fulfill({status:409,json:{error:'private'}}); }
   if(url.pathname==='/api/screenplay') {
    if(url.searchParams.has('cursor')) {if(failure==='next'){held=true;await new Promise(r=>release=r);return route.fulfill({status:409,json:{error:'private'}})}return route.fulfill({json:{token:'signed',snapshot:'42',scope:{demoId:'synthetic'},lines:[],entries:[],next:null,previous:'previous'}})}
    const line={clip_id:'clip',demo_id:'synthetic',speaker_name:'Synthetic actor',steam_id:null,transcript:'Synthetic dialogue',recorded_at:null,round_time_ms:null,words:[],audio_url:''};
    return route.fulfill({json:{token:'signed',snapshot:'42',expires:'2099-01-01',scope:{demoId:'synthetic'},lines:[line],entries:[{type:'voice',line}],next:'next',previous:null}});
   }
   return route.fulfill({status:404,body:''});
  });
  await page.goto('http://127.0.0.1:5211/__authority?reader');
  if(failure==='next')await page.locator('.physical-paper').waitFor();
  for(let i=0;i<100&&!held;i++)await page.waitForTimeout(25);
  assert.ok(held);release();
  await page.getByText('This screenplay is no longer available. Reload it to try again.',{exact:true}).waitFor();
  assert.equal(await page.locator('.physical-paper').count(),0);
  assert.equal(await page.getByText('Synthetic cast',{exact:true}).count(),0);
  assert.equal(await page.getByText('Synthetic dialogue',{exact:true}).count(),0);
  if(process.env.AUTHORITY_EVIDENCE) {await mkdir(process.env.AUTHORITY_EVIDENCE,{recursive:true});await page.screenshot({path:process.env.AUTHORITY_EVIDENCE+'/reader-'+failure+'.png',fullPage:true});}
  await page.close();
 }
 console.log('Real Chrome PASS: PDF+CSV one cheap final check, revoked authority prevents all downloads; next-page and delayed-credit revocations clear reader/cast.');
} finally {await browser?.close();await server.close()}

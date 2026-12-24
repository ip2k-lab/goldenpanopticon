// Synthetic reader/export acceptance in installed Chrome. Scratch is removed on exit.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'vite';
const parent=join(homedir(),'.local/share/tf2-voice-archive/mobile-toolbar/scratch');
await mkdir(parent,{recursive:true}); const scratch=await mkdtemp(join(parent,'run-'));
const harness=`import {createApp,h} from 'vue'; import Reader from '/src/TranscriptReader.vue'; import Toaster from '/src/CartToaster.vue'; import '/src/style.css'; createApp({render:()=>h('main',[h(Toaster),h(Reader,{filters:{steamId:'76561198000000000'},actorSides:true})])}).mount('#app');`;
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),plugins:[{name:'toolbar-fixture',resolveId(id){if(id==='virtual:toolbar')return '\0toolbar';},load(id){if(id==='\0toolbar')return harness;},configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!=='/__toolbar')return next();void vite.transformIndexHtml(req.url,'<html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module">import "virtual:toolbar";</script></html>').then(html=>{res.setHeader('Content-Type','text/html');res.end(html);});});}}],server:{host:'127.0.0.1',port:0}});
let browser;
try {
 await server.listen(); const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
 browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 for(const width of [320,375,390,430,600,768,1024,1280]) {
  const page=await browser.newPage({viewport:{width,height:900},hasTouch:true});page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));let mode='normal',release;
  await page.route('**/api/**',async route=>{if(mode==='hold')await new Promise(resolve=>release=resolve);if(mode==='fail')return route.fulfill({status:503,body:'private synthetic detail'});return route.fulfill({json:{token:'synthetic-token',snapshot:'42',expires:'2099-01-01',scope:{steamId:'76561198000000000'},lines:[],entries:[],previous:null,next:null}});});
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__toolbar`);
  const tools=page.locator('.transcript-view-tools');await tools.getByRole('button',{name:'Download entire session actor sides PDF'}).waitFor();
  const row=async()=>{const g=await tools.evaluate(root=>({h:root.getBoundingClientRect().height,w:root.clientWidth,s:root.scrollWidth,controls:[...root.querySelectorAll('select,button')].filter(n=>n.getBoundingClientRect().width>0&&!n.closest('.pdf-status-panel')).map(n=>{const r=n.getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom};}),v:innerWidth}));assert.ok(g.s<=g.w,'toolbar never scrolls');for(const c of g.controls)assert.ok(c.l>=0&&c.r<=g.v,'inside viewport');assert.equal(g.h,44,'one toolbar row');if(width<=600){for(const c of g.controls)assert.ok(c.t>=g.controls[0].t&&c.b<=g.controls[0].t+44);}};
  await row();assert.equal(await tools.getByRole('radio',{includeHidden:true}).count(),0);
  if(width===1280) {
   const paper=page.locator('.physical-paper');await paper.waitFor();const fitted=await paper.evaluate(node=>node.getBoundingClientRect().width);
   await tools.getByRole('button',{name:'Transcript help'}).click();const readable=page.getByRole('checkbox',{name:'Readable width',exact:true});await readable.check();
   await page.waitForFunction(before=>document.querySelector('.physical-paper').getBoundingClientRect().width>before+1,fitted);
   await readable.uncheck();await page.keyboard.press('Escape');
  }
  assert.equal(await tools.getByRole('combobox').count(),2);for(const format of ['true','false']){await tools.getByRole('combobox',{name:'Transcript format'}).selectOption(format);for(const interaction of ['playback','line','words']){await tools.getByRole('combobox',{name:'Selection',exact:true}).selectOption(interaction);await row();if(width<=600) assert.equal(await tools.getByRole('button',{name:'Continue playback',exact:true}).count(),interaction==='playback'?1:0);}}
  await tools.getByRole('combobox',{name:'Selection',exact:true}).selectOption('playback');
  if(width<=600){
   await tools.getByRole('combobox',{name:'Selection',exact:true}).selectOption('playback');const toggle=tools.getByRole('button',{name:'Continue playback',exact:true});assert.equal(await toggle.getAttribute('aria-pressed'),'true','Continue is on by default');await toggle.focus();await page.keyboard.press('Space');assert.equal(await toggle.getAttribute('aria-pressed'),'false');await page.keyboard.press('Space');assert.equal(await toggle.getAttribute('aria-pressed'),'true');
   const events=tools.getByRole('button',{name:'Player events',exact:true});await events.tap();assert.equal(await events.getAttribute('aria-pressed'),'false');
   await tools.getByRole('button',{name:'Transcript help'}).tap();await page.locator('.transcript-help-content').getByText('Readable width',{exact:true}).waitFor();await page.keyboard.press('Escape');await tools.getByRole('combobox',{name:'Transcript format'}).selectOption('true');
  }else{assert.equal(await tools.getByRole('combobox').count(),2);await tools.getByRole('checkbox',{name:'Continue',exact:true}).check();await tools.getByRole('combobox',{name:'Transcript format'}).selectOption('true');}
  await tools.getByRole('button',{name:'Download entire transcript table CSV'}).waitFor();
  mode='hold';await tools.getByRole('button',{name:'Download entire transcript table CSV'}).click();await tools.getByRole('button',{name:'Cancel CSV download'}).waitFor();await row();await tools.getByRole('button',{name:'Cancel CSV download'}).click();mode='normal';release?.();await page.getByRole('status').filter({hasText:'CSV download cancelled.'}).waitFor();await row();
  mode='fail';await tools.getByRole('button',{name:'Download entire transcript table CSV'}).click();await tools.getByRole('button',{name:'Retry download of transcript table CSV'}).waitFor();await row();assert.equal(await page.getByText('private synthetic detail').count(),0);
  mode='normal';const downloading=page.waitForEvent('download');await tools.getByRole('button',{name:'Retry download of transcript table CSV'}).click();assert.ok((await downloading).suggestedFilename().endsWith('-transcript.csv'));await page.getByText('CSV download started.',{exact:true}).waitFor();await row();assert.equal(await tools.locator('.pdf-status-panel:visible').count(),0);
  await tools.getByRole('combobox',{name:'Transcript format'}).selectOption('false');
  const pdf=page.waitForEvent('download');await tools.getByRole('button',{name:'Download entire session actor sides PDF'}).click();assert.ok((await pdf).suggestedFilename().endsWith('-screenplay.pdf'));await row();await page.getByText('PDF download started.',{exact:true}).waitFor();assert.equal(await tools.locator('.pdf-status-panel:visible').count(),0);
  if(process.env.TOOLBAR_EVIDENCE){await mkdir(process.env.TOOLBAR_EVIDENCE,{recursive:true});await page.screenshot({path:join(process.env.TOOLBAR_EVIDENCE,`toolbar-${width}.png`)});}assert.deepEqual(errors,[]);await page.close();console.log(`Toolbar ${width}px: modes, keyboard/touch, export cancel/fail/retry passed`);
 }
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

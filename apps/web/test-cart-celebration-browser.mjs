import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
const { createServer } = await import(process.env.VITE_MODULE || 'vite');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const media = process.env.CART_MEDIA_DIR;
if (!media) throw new Error('Set CART_MEDIA_DIR to the private manifest-verified cart directory');
const evidence = process.env.CART_EVIDENCE_DIR;
if (evidence) await mkdir(evidence, { recursive: true });
const fixture = `import {createApp, ref,h} from 'vue';import CartCelebration from '/src/CartCelebration.vue';
createApp({setup(){const active=ref(false),muted=ref(false),finished=ref(0),blocked=ref(0);return()=>h('main',[
h('h1','Synthetic pack download celebration'),h('button',{id:'launch',onClick:()=>active.value=true},'Download test pack'),h('button',{id:'stop',onClick:()=>active.value=false},'Stop'),h('label',[h('input',{id:'mute',type:'checkbox',checked:muted.value,onChange:e=>muted.value=e.target.checked}),'Mute']),h('output',{id:'finished'},finished.value),h('output',{id:'blocked'},blocked.value),h(CartCelebration,{active:active.value,muted:muted.value,onFinished:()=>{finished.value++;active.value=false},onAudioBlocked:()=>blocked.value++})]);}}).mount('#app');`;
const server = await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:path.join(evidence || media,'.vite-fixture'),optimizeDeps:{noDiscovery:true,include:['vue']},server:{host:'127.0.0.1',port:52934,strictPort:false,watch:null},plugins:[{
 name:'private-comic-fixture',resolveId(id){if(id==='/__comic-entry.js')return '\0comic-entry';},load(id){if(id==='\0comic-entry')return fixture;},
 configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
  if(req.url==='/__comic'){res.setHeader('Content-Type','text/html');res.end(await vite.transformIndexHtml('/__comic','<html><body style="background:#eddfc4;color:#302722;font-family:system-ui"><div id="app"></div><script type="module" src="/__comic-entry.js"></script></body></html>'));return;}
  if(req.url?.startsWith('/cart/')){try{const name=path.basename(req.url.split('?')[0]);const bytes=await readFile(path.join(media,name));res.setHeader('Content-Type',name.endsWith('.webm')?'video/webm':'image/webp');res.setHeader('Content-Length',bytes.length);res.end(bytes);}catch{res.statusCode=404;res.end();}return;}
  next();
 });}
}]});
await server.listen();
const origin = server.resolvedUrls.local[0];
const browser = await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio','--renderer-process-limit=1']});
try {
 const context=await browser.newContext({viewport:{width:1280,height:800},...(evidence && process.env.CART_RECORD_VIDEO?{recordVideo:{dir:evidence,size:{width:1280,height:800}}}:{})});
 const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin+'__comic');await page.locator('#launch').click();
 await page.waitForFunction(()=>document.querySelector('audio')?.currentTime>.2);
 assert.equal(await page.locator('audio').evaluate(v=>v.muted),false);
 assert.equal(await page.locator('video').count(),0);
 assert.equal(await page.locator('.still').count(),1);
 // All visible pixels are transparent sprites; there is no video node.
 for (const colour of ['rgb(237, 223, 196)','rgb(28, 64, 102)']) {
  await page.evaluate(c=>document.body.style.background=c,colour);
  const corner=await page.locator('.still').evaluate(async img=>{await img.decode();const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;const x=c.getContext('2d');x.drawImage(img,0,0);return [...x.getImageData(0,0,1,1).data]});
  assert.equal(corner[3],0,'image corner must be genuinely transparent');
  if(evidence) await page.screenshot({path:path.join(evidence,colour.startsWith('rgb(237')?'light-plate.png':'dark-plate.png')});
 }
 const actorWidth=await page.locator('.actor').evaluate(e=>parseFloat(getComputedStyle(e).width));
 assert.ok(actorWidth>=70&&actorWidth<=115);
 // Observe visible layers at alternating quiet and firing points. Audio
 // and wall time share a clock that survives stalled playback.
 await page.evaluate(()=>{
  window.__proof=[];const actor=document.querySelector('.actor');const targets=[1.8,2.12,2.65,3.22,3.75,4.32,4.8];
  function sample(){if(!actor.isConnected)return;const t=Number(actor.dataset.time);
   if(targets.length&&t>=targets[0])window.__proof.push({target:targets.shift(),time:t,audio:document.querySelector('audio').currentTime,fire:document.querySelectorAll('.fallback-flame').length,smoke:document.querySelectorAll('.cart-smoke').length});
   requestAnimationFrame(sample);
  }requestAnimationFrame(sample);
 });
 await page.waitForFunction(()=>Number(document.querySelector('.actor')?.dataset.time)>=2.08);
 const puff=await page.locator('.cart-smoke').first().evaluate(e=>({left:e.style.left,top:e.style.top}));
 await page.waitForTimeout(180);
 assert.deepEqual(await page.locator('.cart-smoke').first().evaluate(e=>({left:e.style.left,top:e.style.top})),puff,'emitted smoke stays at prior viewport coordinates');
 for(const [i,t]of [[1,2.15],[2,3.25],[3,4.35]]){
  await page.waitForFunction(t=>Number(document.querySelector('.actor')?.dataset.time)>=t,t);
  if(evidence)await page.screenshot({path:path.join(evidence,`burst-${i}.png`)});
 }
 await page.waitForFunction(()=>window.__proof.length===7);
 const transfer=await page.evaluate(()=>performance.getEntriesByType('resource').filter(x=>x.name.includes('/cart/')).map(x=>({name:x.name.split('/cart/')[1],encodedBodySize:x.encodedBodySize,transferSize:x.transferSize})));
 console.log('Cold media transfer',JSON.stringify(transfer));
 if(evidence)await writeFile(path.join(evidence,'transfer.json'),JSON.stringify(transfer,null,2));
 const proof=await page.evaluate(()=>window.__proof);console.log('Visible burst proof',JSON.stringify(proof));
 for(const [i,sample]of proof.entries()){assert.ok(i%2===1?sample.fire===1:sample.fire===0,JSON.stringify(sample));assert.ok(Math.abs(sample.time-sample.audio)<.15,'normal soundtrack stays within 150ms of picture');}
 assert.ok(proof.filter(x=>x.smoke>0).length>=5);
 await page.waitForFunction(()=>document.querySelector('#finished').textContent==='1');
 assert.equal(await page.locator('.cart-flight').count(),0);
 await page.locator('#mute').check();await page.locator('#launch').click();await page.waitForFunction(()=>document.querySelector('audio')?.currentTime>.1);
 assert.equal(await page.locator('audio').evaluate(v=>v.muted),true);
 await page.locator('#mute').uncheck();assert.equal(await page.locator('audio').evaluate(v=>v.muted),false);
 await page.locator('#stop').click();assert.equal(await page.locator('.cart-smoke').count(),0);
 await page.emulateMedia({reducedMotion:'reduce'});await page.locator('#launch').click();
 await page.waitForFunction(()=>document.querySelector('#finished').textContent==='2');assert.equal(await page.locator('audio').count(),0);
 assert.deepEqual(errors,[]);
 const recording=page.video();await context.close();
 if(evidence&&recording){const raw=await recording.path();await recording.saveAs(path.join(evidence,'browser-proof.webm'));if(raw!==path.join(evidence,'browser-proof.webm'))await rm(raw);}
 // Small-screen layout and media-error fallback retain small art and bursts.
 const mobile=await browser.newContext({viewport:{width:390,height:844}});const small=await mobile.newPage();
 await small.route('**/cart/pyro-comic-flight.webm*',route=>route.abort());
 await small.goto(origin+'__comic');await small.locator('#launch').click();await small.locator('.still').waitFor();
 assert.equal(await small.locator('.actor').evaluate(e=>parseFloat(getComputedStyle(e).width)),70);
 await small.waitForFunction(()=>document.querySelector('.actor')?.classList.contains('firing'));
 assert.ok((await small.locator('.still').getAttribute('src')).includes('pyro-comic'));
 assert.equal(await small.locator('video').count(),0);
 assert.equal(await small.locator('.fallback-flame').count(),1);
 await small.waitForFunction(()=>document.querySelector('#finished').textContent==='1');await mobile.close();
 for(const mode of ['blocked','stalled']) {
  const isolated=await browser.newContext({viewport:{width:1280,height:800}});const p=await isolated.newPage();
  if(mode==='blocked')await p.addInitScript(()=>{HTMLMediaElement.prototype.play=function(){return Promise.reject(new DOMException('Synthetic autoplay denial','NotAllowedError'));};});
  await p.goto(origin+'__comic');await p.locator('#launch').click();
  if(mode==='stalled'){await p.waitForFunction(()=>document.querySelector('audio')?.currentTime>.2);await p.locator('audio').evaluate(a=>{a.pause();a.dispatchEvent(new Event('waiting'));});}
  await p.evaluate(()=>{window.__bursts=0;let firing=false;function sample(){const actor=document.querySelector('.actor');if(!actor)return;const next=actor.classList.contains('firing');if(next&&!firing)window.__bursts++;firing=next;requestAnimationFrame(sample);}requestAnimationFrame(sample);});
  await p.waitForFunction(()=>document.querySelector('#finished').textContent==='1');
  assert.equal(await p.evaluate(()=>window.__bursts),3,mode+' must retain three bursts');
  assert.equal(await p.locator('video').count(),0);
  if(mode==='blocked')assert.equal(await p.locator('#blocked').textContent(),'1');
  await isolated.close();
 }
 console.log('Installed Google Chrome: three synchronized flame bursts, transparent sprites without a video node, small figure, anchored smoke, completion, mute changes, reduced motion, cancellation and mobile media-error fallback passed. Browser audio output was silenced; subjective listening remains owner acceptance.');
}finally{await browser.close();await server.close();await rm(path.join(evidence || media,'.vite-fixture'),{recursive:true,force:true});}

// Real Chrome, the actual App header, synthetic empty API. Festive lights on the site title:
// they stay inside the header, never cover a control or a letter, never widen the page,
// blink in three frames, stand still for reduced motion, and appear only in season.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
const output=process.env.FESTIVE_TITLE_OUTPUT||join(homedir(),'.local/share/tf2-voice-archive/festive-title');
await mkdir(output,{recursive:true});const scratch=await mkdtemp(join(output,'scratch-'));
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),logLevel:'error',plugins:[{
 name:'festive-title',resolveId(id){if(id==='virtual:festive-title')return '\0festive-title';},
 load(id){if(id==='\0festive-title')return `import {createApp} from 'vue';import App from '/src/App.vue';import '/src/style.css';createApp(App).mount('#app');`;},
 configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!='/__festive-title')return next();void vite.transformIndexHtml(req.url,'<html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module">import "virtual:festive-title";</script></html>').then(html=>{res.setHeader('Content-Type','text/html');res.end(html);});});}
}],server:{host:'127.0.0.1',port:0}});
const shots=process.env.FESTIVE_TITLE_SHOTS?.split(',')||[];
let browser;
try{
 await server.listen();const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
 browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--mute-audio']});
 const url=`http://127.0.0.1:${server.httpServer.address().port}/__festive-title`;
 async function open(width,{date='2026-12-22T20:00:00',motion='no-preference',colors='none',height=900,logo}={}){
  const context=await browser.newContext({viewport:{width,height},deviceScaleFactor:2,reducedMotion:motion,forcedColors:colors});
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.clock.setFixedTime(new Date(date));
  await page.route('**/api/**',route=>route.fulfill({json:{items:[],clips:[],lines:[],sessions:[],players:[],next:null,previous:null,total:0}}));
  if(logo)await page.route('**/panopticon-logo.png',async route=>{await logo;await route.continue();});
  await page.goto(url,{waitUntil:logo?'commit':'load'});await page.locator('.site-title').waitFor();
  await page.evaluate(()=>document.fonts.ready);await page.waitForTimeout(250);
  return {page,context,errors};
 }
 const layout=page=>page.evaluate(()=>{
  const box=el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};};
  const header=document.querySelector('.site-header'),title=document.querySelector('.site-title');
  // Each letter's ink, from the font's own per-glyph bounds.
  const text=title.firstChild,range=document.createRange(),glyphs=[],style=getComputedStyle(title);
  const ctx=document.createElement('canvas').getContext('2d');ctx.font=`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  for(let i=0;i<text.length;i++){if(text.data[i]===' ')continue;range.setStart(text,i);range.setEnd(text,i+1);const r=range.getBoundingClientRect(),m=ctx.measureText(text.data[i]);
   const baseline=r.top+m.fontBoundingBoxAscent*r.height/(m.fontBoundingBoxAscent+m.fontBoundingBoxDescent);
   glyphs.push({baseline,left:r.left-m.actualBoundingBoxLeft,right:r.left+m.actualBoundingBoxRight,top:baseline-m.actualBoundingBoxAscent,bottom:baseline+m.actualBoundingBoxDescent});}
  const lines=new Set(glyphs.map(g=>Math.round(g.baseline))).size;
  const glass=[...document.querySelectorAll('.festive-string .bulb .glass')].map(el=>({...box(el),front:!!el.closest('.festive-string.front')}));
  const controls=[...document.querySelectorAll('.site-header a, .site-header button, .site-header summary, .workspace-nav a')].filter(el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true})).map(el=>({...box(el),hit:(()=>{const r=el.getBoundingClientRect();const top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return el.contains(top)||top?.contains(el);})()}));
  return {header:box(header),nav:box(document.querySelector('.workspace-nav')),glyphs,lines,glass,controls,
   scrollWidth:document.documentElement.scrollWidth,name:title.textContent,
   layers:[...document.querySelectorAll('.festive-title > svg')].map(el=>getComputedStyle(el).pointerEvents),
   drawn:[...document.querySelectorAll('.festive-title > svg:not(.festive-defs)')].map(el=>({...box(el),overflow:getComputedStyle(el).overflow}))};
 });
 const overlaps=(a,b,pad=0)=>a.left<b.right-pad&&a.right>b.left+pad&&a.top<b.bottom-pad&&a.bottom>b.top+pad;
 for(const width of [320,360,390,700,701,1024,1440]){
  const {page,context,errors}=await open(width);
  const l=await layout(page);
  assert.equal(l.name,'THE GOLDEN FRYING PANOPTICON');
  assert(l.glass.length>=(width<500?10:18),`${width}: a full string of lights (${l.glass.length})`);
  assert(l.layers.length>=4&&l.layers.every(p=>p==='none'),`${width}: decorative layers ignore the pointer`);
  assert(l.scrollWidth<=width,`${width}: no horizontal overflow (${l.scrollWidth})`);
  for(const g of l.glass){
   assert(g.left>=l.header.left&&g.right<=l.header.right&&g.top>=l.header.top&&g.bottom<=l.header.bottom,`${width}: bulb inside the header ${JSON.stringify(g)}`);
   for(const c of l.controls)assert(!overlaps(g,c),`${width}: bulb clear of a control ${JSON.stringify({g,c})}`);
   if(g.front)for(const t of l.glyphs)assert(!overlaps(g,t,1),`${width}: a front bulb never covers a letter ${JSON.stringify({g,t})}`);
  }
  for(const d of l.drawn)assert(d.overflow==='hidden'&&d.left>=l.header.left-.5&&d.right<=l.header.right+.5&&d.top>=l.header.top-.5&&d.bottom<=l.header.bottom+.5,`${width}: light and wire stay inside the header ${JSON.stringify({d,h:l.header})}`);
  for(const c of l.controls)assert(c.hit,`${width}: every control is reachable ${JSON.stringify(c)}`);
  const first=await page.locator('.festive-title').getAttribute('data-frame');
  await page.waitForTimeout(1100);
  assert.notEqual(await page.locator('.festive-title').getAttribute('data-frame'),first,`${width}: lights step to the next frame`);
  assert.deepEqual(errors,[]);
  console.log(`${width}px: ${l.lines} line(s), ${l.glass.length} bulbs (${l.glass.filter(g=>g.front).length} in front)`);
  if(shots.includes(String(width))){
   const clip={x:0,y:0,width,height:Math.ceil(l.nav.bottom)+6};
   for(const f of [0,1,2]){await page.evaluate(f=>{document.querySelector('.festive-title').dataset.frame=f;},f);await page.waitForTimeout(60);
    await page.screenshot({path:join(output,`festive-${width}-frame${f}.png`),clip,animations:'disabled'});}
  }
  await context.close();
 }
 {// Resizing or turning a phone: the page is never wider than the window, not even before the string is hung again.
  const {page,context,errors}=await open(1440);
  for(const width of [320,1440,390,844,360,1024,320]){
   await page.setViewportSize({width,height:900});
   const now=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,inner:innerWidth}));
   assert(now.scroll<=now.inner,`resized to ${width}: no sideways scroll at once (${now.scroll})`);
   await page.waitForTimeout(150);
   const l=await layout(page);
   assert(l.scrollWidth<=width,`resized to ${width}: no sideways scroll once settled (${l.scrollWidth})`);
   for(const g of l.glass){
    assert(g.left>=l.header.left&&g.right<=l.header.right&&g.top>=l.header.top&&g.bottom<=l.header.bottom,`resized to ${width}: bulb inside the header ${JSON.stringify(g)}`);
    for(const c of l.controls)assert(!overlaps(g,c),`resized to ${width}: bulb clear of a control ${JSON.stringify({g,c})}`);
    if(g.front)for(const t of l.glyphs)assert(!overlaps(g,t,1),`resized to ${width}: a front bulb never covers a letter ${JSON.stringify({g,t})}`);
   }
  }
  assert.deepEqual(errors,[]);await context.close();
 }
 // Where the string hangs, measured from the title it is wound around.
 const hang=page=>page.evaluate(()=>{const t=document.querySelector('.site-title').getBoundingClientRect(),b=document.querySelector('.festive-string .bulb').getBoundingClientRect();return {title:t.left,x:b.left-t.left,y:b.top-t.top};});
 for(const width of [390,800,1440]){// A logo that loads after everything else pushes the title aside; the string goes with it.
  let arrive;const {page,context}=await open(width,{logo:new Promise(done=>{arrive=done;})});
  const before=await hang(page);arrive();
  await page.waitForFunction(()=>document.querySelector('.site-logo').naturalWidth>0);await page.waitForTimeout(200);
  const after=await hang(page);
  assert(Math.abs(after.title-before.title)>2,`${width}: the late logo moves the title (${before.title} to ${after.title})`);
  const settled=await (async()=>{await page.setViewportSize({width:width+20,height:900});await page.waitForTimeout(100);await page.setViewportSize({width,height:900});await page.waitForTimeout(150);return hang(page);})();
  assert(Math.abs(after.x-settled.x)<.6&&Math.abs(after.y-settled.y)<.6,`${width}: the string follows the title ${JSON.stringify({before,after,settled})}`);
  await context.close();
 }
 {// The string is hung again in the same frame as the resize, before it is painted.
  const {page,context}=await open(1440);
  const [first,settled]=await page.evaluate(async()=>{
   const state=()=>[...document.querySelectorAll('.festive-string .bulb')].map(b=>b.getAttribute('transform')).join();
   const start=state();document.querySelector('main').style.width='600px';
   await new Promise(done=>requestAnimationFrame(()=>{const c=new MessageChannel();c.port1.onmessage=done;c.port2.postMessage(0);}));
   const first=state();await new Promise(done=>setTimeout(done,200));
   if(state()===start)throw Error('the narrower page did not change the string');
   return [first,state()];
  });
  assert.equal(first,settled,'the string is hung again before the paint');
  await context.close();
 }
 {// Reduced motion: still, every bulb lit, no pulse.
  const {page,context}=await open(390,{motion:'reduce'});
  const frame=await page.locator('.festive-title').getAttribute('data-frame');await page.waitForTimeout(1100);
  assert.equal(await page.locator('.festive-title').getAttribute('data-frame'),frame,'reduced motion: no blinking');
  const dark=await page.evaluate(()=>[...document.querySelectorAll('.festive-title .halo')].filter(h=>getComputedStyle(h).opacity!=='1').length);
  assert.equal(dark,0,'reduced motion: every bulb lit');
  assert.equal(await page.locator('.festive-halo').evaluate(el=>getComputedStyle(el).opacity),'1','reduced motion: full, steady glow');
  if(shots.length)await page.screenshot({path:join(output,'festive-390-reduced.png'),clip:{x:0,y:0,width:390,height:200}});
  await context.close();
 }
 {// Forced colours: no lights drawn, no timer.
  const {page,context}=await open(1024,{colors:'active'});
  assert(await page.locator('.festive-halo').evaluate(el=>getComputedStyle(el).display==='none'),'forced colours: lights hidden');
  const frame=await page.locator('.festive-title').getAttribute('data-frame');await page.waitForTimeout(1100);
  assert.equal(await page.locator('.festive-title').getAttribute('data-frame'),frame,'forced colours: no blinking');
  await context.close();
 }
 {// A tab left open across the season's edges follows the calendar when it comes back.
  const back=page=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  const {page,context}=await open(1024,{date:'2026-11-30T23:59:00'});
  assert.equal(await page.locator('.festive-title > svg').count(),0,'30 November: no lights yet');
  await page.clock.setFixedTime(new Date('2026-12-01T00:01:00'));await back(page);await page.waitForTimeout(300);
  assert(await page.locator('.festive-string .bulb').count()>10,'1 December: lights come on in an open tab');
  await page.clock.setFixedTime(new Date('2027-01-07T00:01:00'));await back(page);await page.waitForTimeout(300);
  assert.equal(await page.locator('.festive-title > svg').count(),0,'7 January: lights go off in an open tab');
  const frame=await page.locator('.festive-title').getAttribute('data-frame');await page.waitForTimeout(1100);
  assert.equal(await page.locator('.festive-title').getAttribute('data-frame'),frame,'7 January: the timer stopped');
  await context.close();
 }
 for(const date of ['2026-11-30T23:00:00','2027-01-07T08:00:00','2026-07-04T12:00:00']){// Out of season: the plain title.
  const {page,context}=await open(1024,{date});
  assert.equal(await page.locator('.festive-title > svg').count(),0,`${date}: no lights out of season`);
  assert.equal(await page.locator('.site-title').textContent(),'THE GOLDEN FRYING PANOPTICON');
  await context.close();
 }
 console.log('festive title: ok');
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

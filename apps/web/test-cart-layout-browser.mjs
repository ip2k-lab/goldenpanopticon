// Real Chrome, actual App/reader/transport, synthetic loopback only.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
const output=process.env.CART_LAYOUT_OUTPUT||join(homedir(),'.local/share/tf2-voice-archive/phone-cart-layout');
await mkdir(output,{recursive:true});const scratch=await mkdtemp(join(output,'scratch-'));
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),plugins:[{
 name:'cart-layout',resolveId(id){if(id==='virtual:cart-layout')return '\0cart-layout';},
 load(id){if(id==='\0cart-layout')return `import {createApp,h} from 'vue';import App from '/src/App.vue';import Transport from '/src/PlaybackTransport.vue';import '/src/style.css';createApp({render:()=>h('div',[h(App),h(Transport,{state:{status:'paused',muted:true,line:{speaker_name:'Synthetic actor'}}})])}).mount('#app');`;},
 configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!='/__cart-layout')return next();void vite.transformIndexHtml(req.url,'<html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module">import "virtual:cart-layout";</script></html>').then(html=>{res.setHeader('Content-Type','text/html');res.end(html);});});}
}],server:{host:'127.0.0.1',port:0}});
const id='76561198000000001',binding={token:'synthetic',snapshot:'42',expires:'2099-01-01',scope:{steamId:id,sides:true}};
const entries=Array.from({length:24},(_,index)=>({index,entry:{type:'voice',role:'own',line:{clip_id:'synthetic-'+index,steam_id:id,speaker_name:'Synthetic actor',transcript:'Readable dialogue with a clear right edge.',audio_url:'/synthetic.wav',words:[]}}}));
let browser;
try{
 await server.listen();const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
 browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--mute-audio']});
 for(const width of [320,390,700,1280]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',route=>{const url=new URL(route.request().url());
   if(url.pathname==='/api/screenplay/paper')return route.fulfill({json:{...binding,publicationId:'synthetic',policyRevision:'synthetic',totalPages:2,totalEntries:24,contents:[],entries,page:{number:1,elements:entries.flatMap(({index,entry})=>[
    {kind:'text',part:'speaker',entryIndex:index,text:'SYNTHETIC ACTOR',x:266,y:120+index*30,fontSize:12,words:[],baseline:'alphabetic',align:'left'},
    {kind:'text',part:'body',entryIndex:index,text:entry.line.transcript,x:180,y:134+index*30,fontSize:12,words:[]}])}}});
   return route.fulfill({json:{...binding,lines:[],entries:[],items:[],next:null,previous:null}});
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__cart-layout#transcript?steamId=${id}`);
  const dialogue=page.locator('[data-part="body"]:visible').nth(8);await dialogue.waitFor({timeout:10000}).catch(async e=>{console.log(await page.locator('body').innerText(),errors);throw e;});
  await dialogue.scrollIntoViewIfNeeded();await page.evaluate(()=>scrollBy(0,250));await page.waitForTimeout(100);
  const summary=page.locator('.cart-panel summary');assert(await summary.isVisible());
  const boxes=await page.evaluate(()=>{const rect=s=>{const r=document.querySelector(s).getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right};};return {cart:rect('.cart-panel summary'),header:rect('.site-header'),transport:rect('.playback-dock'),width:document.documentElement.scrollWidth};});
  assert(boxes.cart.top>=0&&boxes.cart.bottom<900,'cart remains on screen after scrolling');
  assert(boxes.cart.bottom<boxes.transport.top,'cart and open playback transport are separate');
  assert(boxes.width<=width,'no horizontal overflow');
  if(width<=700){assert.equal(boxes.header.top,0,JSON.stringify(boxes));assert(boxes.cart.bottom<=boxes.header.bottom,'cart stays inside reserved header');}
  else assert.equal(await page.locator('.cart-panel').evaluate(el=>getComputedStyle(el).position),'fixed','desktop floating access remains');
  await page.getByRole('button',{name:'Next page',exact:true}).scrollIntoViewIfNeeded();
  const toolbar=await page.getByRole('button',{name:'Next page',exact:true}).boundingBox();
  if(width<=700)assert(toolbar.y>=boxes.header.bottom,'scrolled toolbar clears sticky header');
  await summary.focus();await page.keyboard.press('Enter');await page.getByRole('region',{name:'Recording Cart',exact:true}).waitFor();
  const popover=await page.locator('.cart-popover').boundingBox();assert(popover.x>=0&&popover.x+popover.width<=width);
  await page.keyboard.press('Escape');assert(await summary.evaluate(el=>el===document.activeElement));
  await dialogue.scrollIntoViewIfNeeded();await page.screenshot({path:join(output,`reader-${width}.png`)});
  assert.deepEqual(errors,[]);await page.close();
 }
 console.log('Chrome 320/390/700/1280: persistent Cart, clear reader toolbar, transport separation, keyboard open/Escape, bounded popover and no overflow passed.');
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

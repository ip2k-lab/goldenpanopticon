// Real Chrome, synthetic loopback only. No catalog or media leaves the test.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {actorId,profileFixture,lines} from './test/profile-tables-fixture.mjs';
const root=join(homedir(),'.local/share/tf2-voice-archive/profile-sides-test');
await mkdir(root,{recursive:true});const scratch=await mkdtemp(join(root,'scratch-'));
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),plugins:[{
  name:'profile-sides-fixture',resolveId(id){if(id==='virtual:profile-sides')return '\0profile-sides';},
  load(id){if(id==='\0profile-sides')return `import {createApp,h,reactive} from 'vue'; import Profile from '/src/SpeakerProfile.vue';import {readRoute} from '/src/routes.ts';import '/src/style.css';const demo=()=>{const r=readRoute(location.hash);return r.kind==='speaker'?r.demoId:undefined;};window.actor=reactive({id:'${actorId}',demoId:demo()});window.addEventListener('hashchange',()=>{window.actor.demoId=demo();});createApp({setup:()=>()=>h(Profile,{speakerId:window.actor.id,demoId:window.actor.demoId})}).mount('#app');`;},
  configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!='/__profile-sides')return next();void vite.transformIndexHtml(req.url,'<html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script type="module">import "virtual:profile-sides";</script></html>').then(html=>{res.setHeader('Content-Type','text/html');res.end(html);});});}
}],server:{host:'127.0.0.1',port:0}});
const binding=id=>({token:'synthetic-'+id,snapshot:'1',expires:'2099-01-01',scope:{steamId:id,sides:true}});
function paper(id,demoId){return {...binding(id),scope:{steamId:id,...(demoId?{demoId}:{}),sides:true},publicationId:'synthetic-publication',policyRevision:'synthetic-policy',totalPages:1,totalEntries:1,
  entries:[{index:0,entry:{type:'voice',role:'own',line:{...lines[0],steam_id:id}}}],page:{number:1,elements:[{kind:'text',part:'body',entryIndex:0,text:'Synthetic dialogue.',x:180,y:144,fontSize:12,baseline:'alphabetic',align:'left',words:[]}]}};}
let browser;
try{
  await server.listen();const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
  browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--no-sandbox']});
  for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:1000}});page.setDefaultTimeout(10000);
    const errors=[],aborted=[],requests=[],held=new Map();let holdPaper=false;
    page.on('pageerror',e=>errors.push(e.message));page.on('requestfailed',r=>aborted.push(r.url()));
    await page.route('**/api/**',async route=>{
      const url=new URL(route.request().url());if(url.pathname.startsWith('/@fs/'))return route.fallback();requests.push(url.pathname+url.search);
      if(/^\/api\/speakers\/\d+$/.test(url.pathname)){held.set('profile:'+url.pathname.split('/').at(-1),route);return;}
      if(url.pathname==='/api/screenplay/paper'){const id=url.searchParams.get('steamId');if(holdPaper){held.set('paper:'+id,route);return;}return route.fulfill({json:paper(id,url.searchParams.get('demoId'))});}
      if(url.pathname.endsWith('/words'))return route.fulfill({json:{words:[],token:'synthetic'}});
      if(url.pathname.endsWith('/voice'))return route.fulfill({json:{...binding(actorId),lines:[],next:null,previous:null}});
      return route.fulfill({status:404,body:''});
    });
    const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
    await page.goto(origin+'/__profile-sides');
    await page.waitForFunction(()=>true);await page.waitForTimeout(300);
    assert.equal(requests.filter(x=>x.startsWith('/api/screenplay/paper?')).length,0,'no sides request before the default session is known');
    assert(held.has('profile:'+actorId),'profile requested');
    await held.get('profile:'+actorId).fulfill({json:profileFixture()});
    await page.locator('[data-part="body"][data-clip-id="synthetic-0"]').first().waitFor({state:'attached'});
    await page.getByRole('region',{name:'Recent recordings',exact:true}).waitFor();
    const papers=()=>requests.filter(x=>x.startsWith('/api/screenplay/paper?')).map(x=>new URLSearchParams(x.split('?')[1]));
    assert.equal(papers().length,1,'one initial bounded page');
    assert.equal(papers()[0].get('demoId'),'synthetic-demo','default is the newest session');assert.equal(papers()[0].get('steamId'),actorId);
    assert.equal(await page.getByRole('heading',{level:2,name:/^Actor sides · Synthetic actor · cp_/}).count(),1,'title names the session');
    const sessions=page.getByRole('table',{name:'Starring In',exact:true});
    assert.equal(await sessions.locator('tr[aria-current="true"]').count(),1);
    assert.match(await sessions.locator('tr[aria-current="true"]').innerText(),/cp_synthetic/);
    await sessions.getByRole('link',{name:/session synthetic-unknown/}).click();
    await page.waitForFunction(()=>location.hash.includes('demoId=synthetic-unknown'));
    await page.waitForFunction(()=>document.querySelectorAll('tr[aria-current="true"]').length===1&&document.querySelector('tr[aria-current="true"]').innerText.includes('Unknown map'));
    await page.waitForFunction(()=>true);await page.waitForTimeout(300);
    assert.equal(papers().length,2,'clicking a session loads its sides');assert.equal(papers()[1].get('demoId'),'synthetic-unknown');assert.equal(papers()[1].get('steamId'),actorId);
    await sessions.getByRole('link',{name:/session synthetic-demo/}).click();
    await page.waitForFunction(()=>location.hash.includes('demoId=synthetic-demo'));await page.waitForTimeout(300);
    assert.equal(papers().length,3);assert.equal(papers()[2].get('demoId'),'synthetic-demo');
    held.delete('profile:'+actorId);
    await page.getByRole('navigation',{name:'Starring In pages'}).getByRole('button',{name:'Next page'}).click();
    while(!held.has('profile:'+actorId))await page.waitForTimeout(20);
    await held.get('profile:'+actorId).fulfill({json:profileFixture(50)});
    await sessions.getByText('No sessions found.').waitFor();await page.waitForTimeout(300);
    assert.equal(papers().length,3,'paging Starring In leaves the reader on the selected session');
    assert(await page.evaluate(()=>{const sides=document.querySelector('.transcript-reader');return !!sides && !!(document.querySelector('[aria-label="Recent recordings"]').compareDocumentPosition(sides)&Node.DOCUMENT_POSITION_FOLLOWING);}), 'recent lines remain ahead of sides');
    await page.evaluate(()=>{location.hash='#speaker/76561197960265729?demoId=synthetic-demo';});await page.waitForTimeout(100);
    const pending='76561197960265730',silent='76561197960265731';holdPaper=true;
    await Promise.all([page.waitForRequest(r=>r.url().includes('/paper?')&&r.url().includes(pending)),page.evaluate(id=>window.actor.id=id,pending)]);
    await page.waitForFunction(()=>!document.querySelector('[data-clip-id="synthetic-0"]'));
    const cancelled=page.waitForEvent('requestfailed',{predicate:r=>r.url().includes('/paper?')&&r.url().includes(pending)});
    await Promise.all([page.waitForRequest(r=>r.url().includes('/paper?')&&r.url().includes(silent)),page.evaluate(id=>window.actor.id=id,silent)]);
    await cancelled;
    assert(aborted.some(x=>x.includes('/paper?')&&x.includes(pending)),'player change aborts pending sides');
    await held.get('profile:'+silent).fulfill({json:{...profileFixture(),steam_id:silent,clip_count:0}});
    await page.getByText('This player appears in session rosters but has no published recordings.',{exact:true}).waitFor();
    assert.equal(await page.locator('.transcript-reader,[aria-label="Recent recordings"],.speaker-words').count(),0);
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log('Profile sides Chrome PASS: sides wait for the newest session, title, session click switches demoId, paging keeps it, visual order, stale request cancellation, silent profile, desktop/mobile');
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

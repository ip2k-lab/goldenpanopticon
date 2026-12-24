import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
const output=join(homedir(),'.local/share/tf2-voice-archive/local-time-browser');
await mkdir(output,{recursive:true});const scratch=await mkdtemp(join(output,'scratch-'));
// Use an explicitly provided isolated Playwright installation on Hera, or the local package.
const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { chromium } = playwright.default ?? playwright;
const server = await createServer({cacheDir:join(scratch,'vite'),root:new URL('.',import.meta.url).pathname,server:{host:'127.0.0.1',port:5196,strictPort:true,watch:null}});
await server.listen();
const browser = await chromium.launch(process.env.CHROME_EXECUTABLE ? {executablePath:process.env.CHROME_EXECUTABLE,headless:true,args:['--renderer-process-limit=1']} : {channel:'chrome',headless:true});
const id='76561197960265729', stamp='2026-01-01T00:30:00.000Z';
const line={clip_id:'synthetic',demo_id:'synthetic-demo',speaker_name:'Synthetic actor',steam_id:id,transcript:'Synthetic hello',recorded_at:stamp,recorded_at_basis:'demo_listing',demo_time_ms:65000,round_time_ms:5000,source_ordinal:1,audio_url:'/synthetic.wav',words:[],map:'cp_synthetic'};
const unknown={...line,clip_id:'unknown',recorded_at:null};
const dstEntries=['2026-03-08T09:59:59Z','2026-03-08T10:00:00Z','2026-11-01T08:30:00Z','2026-11-01T09:30:00Z','2026-03-29T00:59:59Z','2026-03-29T01:00:00Z','2026-10-25T00:30:00Z','2026-10-25T01:30:00Z'].map((recorded_at,i)=>({type:'voice',line:{...line,clip_id:'dst-'+i,recorded_at}}));
const entries=[{type:'voice',line},{type:'voice',line:unknown},{type:'event',event:{event_id:'event',demo_id:line.demo_id,kind:'player_spawn',demo_time_ms:70000,recorded_at:stamp,actor_handle:'Synthetic',team:'RED',player_class:'engineer'}},{type:'chat',chat:{chat_id:'chat',demo_id:line.demo_id,demo_time_ms:75000,round_time_ms:null,recorded_at:stamp,handle:'Synthetic',steam_id:id,text:'Synthetic chat',channel:'team'}}];
try {
 for (const [timezoneId,locale, spring,fall] of [
   ['America/Los_Angeles','en-US','2026-03-08','2026-11-01'],
   ['Europe/Berlin','de-DE','2026-03-29','2026-10-25']
 ]) for (const width of [1280,320]) {
  const context=await browser.newContext({timezoneId,locale,viewport:{width,height:900}});
  const page=await context.newPage(); page.setDefaultTimeout(10000);
  const errors=[],calls=[];page.on('pageerror',e=>{ errors.push(e.message); console.error(e.message); });
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    calls.push(url);
    let data={};
    if (url.pathname==='/api/search') data={clips:[line,unknown],snapshot:'1',token:'synthetic-token',count:2,next:null,bytes:0,expires:'2099-01-01T00:00:00Z'};
    else if (url.pathname==='/api/sessions') data={sessions:[line,unknown].map((l,i)=>({demo_id:'synthetic-'+i,recorded_at:l.recorded_at,map:l.map})),page:0,total:2,next:false,token:'synthetic-session-token'};
    else if (url.pathname==='/api/screenplay/paper') {
      assert.equal(url.searchParams.get('timeZone'),timezoneId,'bounded paper receives browser time zone');
      const steamId=url.searchParams.get('steamId');
      const demoId=url.searchParams.get('demoId');
      const text=(text,part,y,entryIndex=null)=>({kind:'text',text,part,x:180,y,fontSize:12,baseline:'alphabetic',align:'left',entryIndex,words:[]});
      // The API returns positioned cover commands in the requested zone. This
      // fixture checks the wire request/display; formatter tests own date math.
      const cover=demoId ? [text('cp_synthetic','front',144),text(timezoneId==='America/Los_Angeles'?'31 DEC 2025 16:30':'01 JAN 2026 01:30','front',168)] : [];
      data={token:'synthetic-token',snapshot:'1',expires:'2099-01-01T00:00:00Z',scope:{...(steamId?{steamId,sides:true}:{}),...(demoId?{demoId}:{})},publicationId:'synthetic-publication',policyRevision:'synthetic-policy',totalPages:1,totalEntries:1,entries:[{index:0,entry:entries[0]}],page:{number:1,elements:[...cover,text(line.transcript,'body',240,0)]}};
    }
    else if (url.pathname==='/api/screenplay/validate') data={snapshot:'1',token:url.searchParams.get('token')};
    else if (url.pathname==='/api/screenplay/credits') data={snapshot:'1',demo_id:'synthetic-demo',map:'cp_synthetic',recorded_at:stamp,cast:[],order_by:'first_seen'};
    else if (url.pathname==='/api/screenplay' || url.pathname.endsWith('/voice')) data={lines:[line,unknown],entries:[...entries,...dstEntries],snapshot:'1',token:'synthetic-token',expires:'2099-01-01T00:00:00Z',scope:Object.fromEntries(url.searchParams),next:null,previous:null};
    else if (url.pathname.endsWith('/words')) data={words:[{token:'hello',count:2}],token:'synthetic-word-token'};
    else if (url.pathname.endsWith('/occurrences')) data={occurrences:[line,unknown].map((l,i)=>({occurrence_id:'o'+i,token_index:i,word_index:null,token:'hello',text:'hello',line:l,playable:false,timing_basis:'unavailable'})),snapshot:'1',token:'synthetic-word-token',next:null,previous:null};
    else if (url.pathname==='/api/mememelder/speakers') data={speakers:[]};
    else if (url.pathname==='/api/cloud') data={words:[{token:'hello',count:2}],totalTokens:2,distinctTokens:1};
    else if (url.pathname==='/api/players') data={players:[{steamid:id,name:'Synthetic actor',clip_count:2}],snapshot:'1',next:false};
    else if (url.pathname===`/api/speakers/${id}`) data={steam_id:id,snapshot:'1',latest_name:'Synthetic actor',first_seen:{name:'Synthetic actor',recorded_at:stamp},clip_count:2,session_count:2,alias_count:0,aliases:[],sessions:[line,unknown].map((l,i)=>({...l,demo_id:'synthetic-'+i,clip_count:1,transcript_href:'#transcript?demoId=synthetic-'+i})),offset:0,next_offset:null,alias_offset:0,next_alias_offset:null};
    if (['/api/search','/api/sessions'].includes(url.pathname) && url.searchParams.has('from') && url.searchParams.has('to')) {
      const from=Date.parse(url.searchParams.get('from')),to=Date.parse(url.searchParams.get('to'));
      const boundaryLines=[from-1,from,to-1,to].map((instant,i)=>({...line,clip_id:'boundary-'+i,demo_id:'boundary-'+i,recorded_at:new Date(instant).toISOString()})).filter(l=>Date.parse(l.recorded_at)>=from && Date.parse(l.recorded_at)<to);
      if (url.pathname==='/api/search') data={...data,clips:boundaryLines};
      else data={...data,sessions:boundaryLines.map(l=>({demo_id:l.demo_id,recorded_at:l.recorded_at,map:l.map}))};
    }
    return route.fulfill({json:data});
  });
  const go=path=>page.goto('http://127.0.0.1:5196/'+path);
  async function checkTimes(min=1) {
    await page.locator('time').first().waitFor();
    const times=await page.locator('time').evaluateAll(nodes=>nodes.map(node=>{
      const value=node.getAttribute('datetime');
      const date=new Date(value);
      return {value,text:node.textContent,title:node.title,label:node.getAttribute('aria-label'),expected:new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'}).format(date),full:new Intl.DateTimeFormat(undefined,{dateStyle:'full',timeStyle:'long'}).format(date)};
    }));
    assert.ok(times.length>=min,JSON.stringify(times));
    for(const t of times) {assert.equal(t.text,t.expected);assert.equal(t.title,t.full);assert.equal(t.label,t.full);assert.match(t.value,/Z$/);}
    assert.equal(await page.locator('[aria-label*="{{"],[title*="{{"]').count(),0);
    assert.ok(!(await page.locator('body').innerText()).includes('{{'));
  }
  await go('');
  try { await page.locator('.session-list time').first().waitFor(); }
  catch (error) { console.error('Initial session fixture did not render', { calls: calls.map(url=>url.pathname), errors, body: (await page.locator('body').innerText()).slice(0, 1000) }); throw error; }
  await checkTimes(2);
  const controls=await page.locator('.session-filters input, .session-filters > button').evaluateAll(nodes=>nodes.map(el=>{const r=el.getBoundingClientRect();return {x:r.x,right:r.right,y:r.y+r.height/2,height:r.height};}));
  assert(controls.every(r=>r.right<=width && r.x>=0 && r.height<=36 && Math.abs(r.y-controls[0].y)<=1),'local date form stays compact and in place');
  assert.ok((await page.locator('.session-list a').first().getAttribute('aria-label')).startsWith(await page.locator('.session-list time').first().getAttribute('title')));
  await page.locator('.recording-details').first().click(); await checkTimes(3);
  assert.ok(await page.getByText('Recording time unknown',{exact:true}).count()>0);
  for(const [day,hours] of [[spring,23],[fall,25]]) {
    const dates=page.locator('.session-filters');
    await dates.getByLabel('Through').fill('');
    await dates.getByLabel('From').fill(day);await dates.getByLabel('Through').fill(day);
    const expectedFrom=await page.evaluate(day=>new Date(day+'T00:00:00').toISOString(),day);
    const matches=(r,path)=>{const u=new URL(r.url());return u.pathname===path && u.searchParams.get('from')===expectedFrom;};
    const wait=page.waitForResponse(r=>matches(r,'/api/search'));
    const sessionDone=page.waitForResponse(r=>matches(r,'/api/sessions'));
    await dates.getByRole('button',{name:'Filter'}).click();await wait;await sessionDone;
    await page.waitForFunction(()=>new URLSearchParams(location.hash.split('?')[1]).has('token'));
    const query=calls.filter(u=>u.pathname==='/api/search' && u.searchParams.get('from')===expectedFrom).at(-1).searchParams;
    assert.equal((Date.parse(query.get('to'))-Date.parse(query.get('from')))/3600000,hours);
    const sq=calls.filter(u=>u.pathname==='/api/sessions' && u.searchParams.get('from')===expectedFrom).at(-1).searchParams;
    assert.equal(sq.get('from'),query.get('from'));assert.equal(sq.get('to'),query.get('to'));
    await page.locator('.session-list a[href="#transcript?demoId=boundary-1"]').waitFor();
    assert.deepEqual(await page.locator('.session-list a').evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href'))),['#transcript?demoId=boundary-1','#transcript?demoId=boundary-2'],'start included, next midnight excluded');
  }
  // Native anchors and browser history retain the signed, local-date scope.
  const tools=page.getByRole('navigation',{name:'Archive tools'});
  const signedHome=new URL(page.url()).hash;
  for (const [label,focus] of [['Lines','lines'],['Sessions','route-view'],['Search','query'],['Players','route-view'],['Mememelder','route-view']]) {
    const link=tools.getByRole('link',{name:label,exact:true});
    await link.focus();await link.press('Enter');
    await page.waitForFunction(id=>document.activeElement?.id===id,focus);
    const before=new URL(page.url()).hash;
    console.log(`${timezoneId}/${width}: ${label} destination focused; checking reactivation`);
    // Re-activating a destination must return keyboard focus to its content.
    await link.focus();await link.press('Enter');
    await page.waitForFunction(id=>document.activeElement?.id===id,focus);
    assert.equal(new URL(page.url()).hash,before);
  }
  await page.goBack();await page.waitForFunction(()=>document.activeElement?.id==='route-view' && location.hash==='#players');
  await page.goBack();await page.waitForFunction(()=>document.activeElement?.id==='query');
  await page.goBack();await page.waitForFunction(()=>document.activeElement?.id==='route-view');
  assert.equal(new URL(page.url()).hash,signedHome);
  await page.goBack();await page.waitForFunction(()=>document.activeElement?.id==='lines');
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('from'),new URLSearchParams(signedHome.split('?')[1]).get('from'));
  await go('?q=hello#archive-search');await page.locator('.clock-cell time').first().waitFor();
  await page.getByText('Advanced filters',{exact:true}).click();
  for(const [day,hours] of [[spring,23],[fall,25]]) {
    const nextDay=await page.evaluate(day=>{const d=new Date(day+'T12:00:00');d.setDate(d.getDate()+1);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;},day);
    await page.getByLabel('Recorded from').fill(day);await page.getByLabel('Recorded before').fill(nextDay);
    const expectedFrom=await page.evaluate(day=>new Date(day+'T00:00:00').toISOString(),day);
    const waitSearch=page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname==='/api/search' && u.searchParams.get('from')===expectedFrom;});
    await page.getByRole('button',{name:'Search archive',exact:true}).click();await waitSearch;
    const bound=calls.filter(u=>u.pathname==='/api/search' && u.searchParams.get('from')===expectedFrom).at(-1).searchParams;
    assert.equal((Date.parse(bound.get('to'))-Date.parse(bound.get('from')))/3600000,hours);
  }
  await page.getByText('Explore recorded words',{exact:true}).click();await page.getByLabel('Cloud scope').selectOption('day');await page.getByLabel('Recording day',{exact:true}).fill('2026-01-01');
  await page.locator('.word-cloud .frequency-token').waitFor();
  assert.match(await page.locator('.word-cloud').innerText(),/Archive interval:/);
  assert.equal(await page.locator('.scope-transcript').getAttribute('href'),'#transcript?day=2026-01-01');
  await page.locator('.word-cloud button').click();
  await page.waitForFunction(()=>new URL(location.href).searchParams.get('from')==='2026-01-01T00:00:00.000Z');
  const cloudSearch=calls.filter(u=>u.pathname==='/api/search').at(-1).searchParams;
  assert.equal(cloudSearch.get('from'),'2026-01-01T00:00:00.000Z');assert.equal(cloudSearch.get('to'),'2026-01-02T00:00:00.000Z');
  await go('#transcript?day=2026-01-01');await page.locator('.physical-paper [data-part="body"][data-clip-id="synthetic"]').first().waitFor();
  await page.getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("true");await checkTimes(3);
  await page.getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("false");
  await page.locator('.physical-paper [data-part="body"][data-clip-id="synthetic"]').first().click({button:'right'});await page.getByRole('menuitem',{name:'Details'}).click();await checkTimes(2);
  assert.equal(await page.locator('.screenplay-inspector a[href="#transcript?day=2026-01-01"]').count(),1);
  assert.match(await page.locator('.screenplay-inspector a[href*="day="]').getAttribute('title'),/Open archive interval:/);
  assert.equal((await page.locator('.screenplay-inspector dt').getByText('Demo time',{exact:true}).locator('+ dd').innerText()).replace(/\s+/g,' '),'1:05 from demo start');
  await go('#transcript?demoId=synthetic-demo');
  const title=page.locator('.physical-paper').first();
  const expectedTitle=timezoneId==='America/Los_Angeles' ? '31 DEC 2025 16:30' : '01 JAN 2026 01:30';
  await title.getByText(expectedTitle,{exact:true}).waitFor();
  assert.ok(await title.getByText('cp_synthetic',{exact:true}).isVisible());
  await go('#players');await page.getByRole('table',{name:'Players',exact:true}).waitFor();assert.equal(await page.locator('time').count(),0);
  await page.locator('.player-directory a[href^="#speaker/"]').click();await page.locator('.profile-header time').waitFor();await page.locator('.profile-sessions time').waitFor();await checkTimes(3);
  const sides=page.locator('.transcript-reader');await sides.getByRole("combobox", { name: "Transcript format", exact: true }).selectOption("true");await page.waitForFunction(()=>document.querySelectorAll(".transcript-reader time").length>=2);await checkTimes(5);
  await page.locator('.speaker-words button').filter({hasText:'hello'}).click();await page.locator('.speaker-occurrences time').waitFor();await checkTimes(7);
  await go('#words/'+id);await page.locator('.speaker-profile').waitFor({state:'detached'});await page.locator('.speaker-words button').filter({hasText:'hello'}).click();await page.locator('.speaker-occurrences time').waitFor();await checkTimes(1);
  // Reproduce navigation during response decoding, before hashchange can increment request.
  await page.evaluate(()=>{const original=window.fetch;window.fetch=async (...args)=>{
    const response=await original(...args);const url=new URL(String(args[0]),location.href);
    if (url.pathname==='/api/sessions' && url.searchParams.get('from')==='2026-01-03T00:00:00.000Z') {
      const json=response.json.bind(response);response.json=async()=>{const data=await json();location.hash='#transcript?day=2026-01-01';return data;};
    }return response;
  };});
  await go('#sessions?from=2026-01-03T00%3A00%3A00.000Z');await page.locator('.transcript-reader .physical-paper [data-part="body"][data-clip-id="synthetic"]').first().waitFor();
  assert.equal(new URL(page.url()).hash,'#transcript?day=2026-01-01','a decoded stale session response must not replace the destination');
  assert.deepEqual(errors,[]);console.log(`${timezoneId} / ${locale} / ${width}px: actual home/session/search/details/metadata/screenplay/players/profile/sides/occurrences, local filters and navigation passed`);
  await context.close();
 }
} finally {await browser.close();await server.close();await rm(scratch,{recursive:true,force:true});}

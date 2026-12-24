// Synthetic local-only full-app acceptance; uses installed real Google Chrome.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=resolve(process.env.PROFILE_BROWSER_DIST || 'dist'), output=process.env.PROFILE_BROWSER_EVIDENCE;
const id='76561197960265730', excluded='76561197960265731', missing='76561197960265732';
const demo='a'.repeat(64), requests=[];
const profile={steam_id:id,latest_name:'Synthetic silent',snapshot:'17',first_seen:{name:'Earlier alias',recorded_at:'2026-01-02T00:00:00Z',basis:'earliest_known_session'},clip_count:0,session_count:1,alias_count:2,aliases:[{name:'Earlier alias',clip_count:0,session_count:1},{name:'Synthetic silent',clip_count:0,session_count:1}],sessions:[{demo_id:demo,map:'cp_synthetic',recorded_at:'2026-01-02T00:00:00Z',clip_count:0,transcript_href:`#transcript?demoId=${demo}&highlightSteamId=${id}`}],offset:0,next_offset:null,alias_offset:0,next_alias_offset:null};
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname.startsWith('/api/')) {
    requests.push(url.pathname+url.search);
    let status=200, data={sessions:[],total:0,page:0,next:false};
    if(url.pathname==='/api/players') {
      const q=url.searchParams.get('q')?.toLowerCase() || '';
      data={players:!q||id.includes(q)||'synthetic silent earlier alias'.includes(q)?[{steamid:id,name:'Synthetic silent',clip_count:0}]:[],snapshot:'17',next:false};
    } else if(url.pathname.startsWith('/api/speakers/')) {
      if(url.pathname===`/api/speakers/${id}`)data=profile;else{status=404;data={message:'Speaker unavailable'};}
    } else if(url.pathname==='/api/search') data={clips:[{clip_id:'synthetic-voice',steam_id:'76561197960265729',speaker_name:'Synthetic voice',transcript:'A visible spoken line',demo_id:demo,map:'cp_synthetic',recorded_at:'2026-01-02T00:00:00Z',recorded_at_basis:'demo_listing',demo_time_ms:1000,duration_ms:1000,round_time_ms:1000,identity_state:'verified',quality:'ok'}],count:1,bytes:0,token:'synthetic-token',next:null,expires:'2099-01-01',snapshot:'17'};
    else if(url.pathname==='/api/screenplay') data={snapshot:'17',token:'synthetic-token',scope:{demoId:demo},expires:'2099-01-01',next:null,previous:null,lines:[],entries:[{type:'voice',line:{clip_id:'synthetic-voice',demo_id:demo,steam_id:'76561197960265729',speaker_name:'Synthetic voice',transcript:'A visible spoken line',recorded_at:'2026-01-02T00:00:00Z',demo_time_ms:1000,round_time_ms:null,source_ordinal:1,audio_url:'/synthetic.wav',map:'cp_synthetic',words:[]}}]};
    else if(url.pathname==='/api/screenplay/paper') {
      const demoId=url.searchParams.get('demoId'),steamId=url.searchParams.get('steamId');
      const entry={type:'voice',role:'own',line:{clip_id:'synthetic-voice',demo_id:demo,steam_id:id,speaker_name:'Synthetic silent',transcript:'A visible spoken line',recorded_at:'2026-01-02T00:00:00Z',demo_time_ms:1000,round_time_ms:null,source_ordinal:1,audio_url:'/synthetic.wav',map:'cp_synthetic',words:[]}};
      data={snapshot:'17',token:'synthetic-token',scope:demoId?{demoId}:{steamId,sides:true},expires:'2099-01-01',publicationId:'synthetic-publication',policyRevision:'synthetic-policy',totalPages:1,totalEntries:demoId?1:0,entries:demoId?[{index:0,entry}]:[],page:{number:1,elements:demoId?[{kind:'text',part:'body',entryIndex:0,text:entry.line.transcript,x:180,y:144,fontSize:12,baseline:'alphabetic',align:'left',words:[]}]:[]}};
    }
    else if(url.pathname==='/api/screenplay/validate') data={snapshot:'17',token:'synthetic-token'};
    else if(url.pathname==='/api/screenplay/credits') data={snapshot:'17',demo_id:demo,map:'cp_synthetic',recorded_at:'2026-01-02T00:00:00Z',cast:[{steam_id:id,name:'Synthetic silent',classes:[]}],order_by:'first_seen'};
    res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));return;
  }
  try {
    const file=resolve(root,'.'+(url.pathname==='/'?'/index.html':url.pathname));
    if(!file.startsWith(root+'/'))throw Error('Invalid path');
    const data=await readFile(file),mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.ttf':'font/ttf'}[extname(file)]||'application/octet-stream';
    res.writeHead(200,{'content-type':mime});res.end(data);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({...process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:{channel:'chrome'},headless:true,args:['--mute-audio','--renderer-process-limit=1']});
try{
  if(output)await mkdir(output,{recursive:true});
  for(const width of [1280,390]) {
    const context=await browser.newContext({viewport:{width,height:900}});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const page=await context.newPage(),errors=[];page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/#players');
    await page.getByRole('table',{name:'Players',exact:true}).getByText('Synthetic silent',{exact:true}).waitFor();
    for(const q of [id,'Earlier alias']) {
      await page.getByLabel('Filter by player name or SteamID64').fill(q);
      await page.getByRole('table',{name:'Players',exact:true}).getByText('Synthetic silent',{exact:true}).waitFor();
    }
    await page.getByRole('link',{name:'Synthetic silent',exact:true}).click();
    await page.getByRole('heading',{name:'Synthetic silent',exact:true}).waitFor();
    await page.getByText('This player appears in session rosters but has no published recordings.',{exact:true}).waitFor();
    assert.equal(await page.locator('.profile-stats dd').allTextContents().then(x=>x.join(',')),'1,2,0');
    assert.ok((await page.locator('.profile-header').textContent()).includes('First session:'));
    assert.equal(await page.locator('.profile-aliases tbody tr').count(),2);
    assert.equal(await page.locator('.recent-recordings,.speaker-words,.transcript-reader').count(),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'mobile has no horizontal overflow');
    if(output)await page.screenshot({path:join(output,`roster-profile-${width}.png`),fullPage:true});
    assert.equal(requests.some(x=>/words|recent|search/.test(x)||x.startsWith('/api/screenplay?')),false,'zero-recording profile avoids speech collections');
    assert.ok(requests.filter(x=>x.startsWith('/api/screenplay/paper?')).length<=1,'independent sides bootstrap stays bounded before silent profile resolves');
    await page.locator('.profile-sessions td:nth-child(2) a').click();
    await page.waitForFunction(({demo,id})=>location.hash===`#speaker/${id}?demoId=${demo}`,{demo,id});
    assert.equal(await page.locator('.transcript-reader').count(),0,'a silent player still has no sides reader');
    await page.locator('.profile-sessions .profile-full a').click();
    await page.waitForFunction(({demo,id})=>location.hash.includes(`demoId=${demo}`)&&location.hash.includes(`highlightSteamId=${id}`),{demo,id});
    await page.locator('.physical-paper').waitFor({state:'attached'}); // at 390px the sheet is still display:none here; the paper request below proves the route
    assert.ok(requests.some(x=>x.startsWith('/api/screenplay/paper?')&&x.includes(demo)),'Starring In opens the session');
    for(const unavailable of [excluded,missing]) {
      await page.goto(origin+'/#speaker/'+unavailable);
      await page.getByRole('alert').filter({hasText:'This speaker is not available in the archive.'}).waitFor();
      assert.equal(await page.locator('.profile-sessions a').count(),0);
      await page.goto(origin+'/#players');
      await page.getByLabel('Filter by player name or SteamID64').fill(unavailable);
      await page.getByText('No matching players.',{exact:true}).waitFor();
      assert.equal(await page.locator(`a[href="#speaker/${unavailable}"]`).count(),0);
    }
    assert.deepEqual(errors,[]);requests.length=0;await context.close();
  }
  console.log(JSON.stringify({chrome:browser.version(),widths:[1280,390],checks:['exact ID and alias discovery','honest zero recordings','no speech widgets or requests','Starring In map link keeps the silent profile and Full Session opens the physical reader','excluded and missing unavailable','no mobile overflow','no page errors']}));
}finally{await browser.close();await new Promise(r=>server.close(r));}

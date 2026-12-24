// Local synthetic acceptance in installed Chrome; optional avatars never gate paper.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const output=process.env.AVATAR_EVIDENCE||join(homedir(),'.local/share/tf2-voice-archive/credits-avatars');
await mkdir(output,{recursive:true});
const scratch=await mkdtemp(join(output,'scratch-'));
const harness=`import {createApp,h,reactive} from 'vue';import Reader from '/src/TranscriptReader.vue';import '/src/style.css';
window.scope=reactive({demoId:'synthetic'});createApp({render:()=>h(Reader,{filters:window.scope})}).mount('#app');`;
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:join(scratch,'vite'),plugins:[{
 name:'avatar-opening',resolveId(id){if(id==='virtual:avatar-opening')return '\0avatar-opening'},load(id){if(id==='\0avatar-opening')return harness},
 configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__avatar-opening'))return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:avatar-opening"</script>').then(html=>res.end(html))})}
}],server:{host:'127.0.0.1',port:5220,strictPort:true}});

const line={clip_id:'synthetic-clip',demo_id:'synthetic',speaker_name:'Synthetic actor',steam_id:null,transcript:'Synthetic dialogue. '.repeat(60),recorded_at:null,round_time_ms:null,words:[],audio_url:''};
let browser;
const receipt=[];
try{
 await server.listen();browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']});
 for(const width of [1280,390])for(const mode of ['late','missing','revoked','navigate','denied']){
  const page=await browser.newPage({viewport:{width,height:900}});page.setDefaultTimeout(10000);console.log(`Checking ${width} ${mode}`);const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=24;c.getContext('2d').fillRect(0,0,24,24);return c.toDataURL('image/png').split(',')[1]}),'base64');const errors=[];page.on('pageerror',e=>errors.push(e.message));
  let release,held=false,settled=false,revoked=mode==='denied',avatarAt=0;const validations=[];
  await page.route('**/api/**',async route=>{
   const u=new URL(route.request().url());const token=u.searchParams.get('token');const next=token==='signed-next'||u.searchParams.get('demoId')==='synthetic-next';
   if(u.pathname==='/api/screenplay/validate'){validations.push(token);return route.fulfill({status:revoked?409:200,json:revoked?{error:'private'}:{token,snapshot:'42'}})}
   if(u.pathname==='/api/screenplay/credits')return route.fulfill({json:{snapshot:'42',demo_id:next?'synthetic-next':'synthetic',map:next?'cp_next':'cp_synthetic',recorded_at:null,cast:next?[]:[{steam_id:'76561198000000000',name:'Synthetic cast',classes:['Scout']}],order_by:'name'}});
   if(u.pathname==='/api/screenplay')return route.fulfill({json:{token:next?'signed-next':'signed',snapshot:'42',expires:'2099-01-01',scope:{demoId:next?'synthetic-next':'synthetic'},lines:[line],entries:[{type:'voice',line}],next:null,previous:null}});
   if(u.pathname.endsWith('/avatar')){
    avatarAt=Date.now();if(mode==='missing'){settled=true;return route.fulfill({status:404,body:''})}
    held=true;await new Promise(r=>release=r);settled=true;return route.fulfill({contentType:'image/png',body:png}).catch(()=>{});
   }
   return route.fulfill({status:404,body:''});
  });
  try{
   await page.goto('http://127.0.0.1:5220/__avatar-opening');
   if(mode==='denied'){
    await page.getByText('This screenplay is no longer available. Reload it to try again.',{exact:true}).waitFor();
    assert.equal(await page.locator('.physical-paper').count(),0);assert.equal(held,false);assert.deepEqual(validations,['signed']);
   }else{
    await page.locator('.physical-paper').waitFor();const firstPaperMs=avatarAt?Date.now()-avatarAt:null;
    if(mode!=='missing'){assert.equal(held,true);assert.equal(settled,false,'first paper precedes held optional avatar');}
    assert.ok(validations.includes('signed'),'text is authorized before first paper');
    const jump=page.getByRole('spinbutton',{name:'Page',exact:true});await jump.fill('2');await jump.blur();await page.waitForFunction(()=>document.querySelector('.physical-paper')?.dataset.pageNumber==='2');
    const geometry=()=>page.locator('.physical-paper text').evaluateAll(nodes=>nodes.map(n=>({text:n.textContent,x:n.getAttribute('x'),y:n.getAttribute('y')})));
    const before=await geometry();const total=await page.locator('.physical-page-total').textContent();
    if(mode==='revoked'){
     revoked=true;release();await page.getByText('This screenplay is no longer available. Reload it to try again.',{exact:true}).waitFor();
     assert.equal(await page.locator('.physical-paper').count(),0);assert.equal(await page.getByText('Synthetic cast',{exact:true}).count(),0);
    }else if(mode==='navigate'){
     await page.evaluate(()=>window.scope.demoId='synthetic-next');await page.waitForFunction(()=>document.querySelector('.physical-paper')?.textContent.toUpperCase().includes('CP_NEXT'));
     const oldValidations=validations.filter(t=>t==='signed').length;release();await page.waitForTimeout(100);
     assert.equal(validations.filter(t=>t==='signed').length,oldValidations,'obsolete avatar cannot revalidate or resurrect prior scope');
     assert.equal(await page.getByText('Synthetic cast',{exact:true}).count(),0);
    }else if(mode==='late'){
     release();await page.locator('.physical-paper image').waitFor();assert.deepEqual(await geometry(),before,'portrait arrival reserves identical cast text positions');
     assert.equal(await page.locator('.physical-page-total').textContent(),total);assert.equal(await jump.inputValue(),'2','portrait arrival retains current page');
     await page.locator('.physical-sheet').screenshot({path:join(output,`cast-${width}.png`)});
    }else{await page.waitForTimeout(100);assert.equal(await page.locator('.physical-paper image').count(),0);}
    receipt.push({width,mode,firstPaperAfterAvatarStartMs:firstPaperMs,firstPaperBeforeHeldAvatar:mode!=='missing',validations:validations.length,stableGeometry:mode==='late'?true:null});
   }
   assert.deepEqual(errors,[]);
  }finally{release?.();await page.close();}
 }
 await writeFile(join(output,'browser-receipt.json'),JSON.stringify(receipt,null,2));console.log('Chrome PASS: cold/late/missing avatars, stable cast geometry/page, denied credits, pending-avatar revocation and scope abort at1280/390.');
}finally{await browser?.close();await server.close();await rm(scratch,{recursive:true,force:true});}

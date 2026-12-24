// Synthetic local Chrome acceptance: the second signed page is deliberately
// held until credits begin, while the final policy check remains mandatory.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright';
const source = `import {createApp,h} from 'vue';
import Download from '/src/TranscriptDownload.vue';
const original=window.fetch; let release; const creditsStarted=new Promise(r=>release=r);
window.reads=[]; window.busy=[];
window.fetch=async (input,init)=>{
 const url=new URL(String(input),location.href);
 if(url.pathname==='/api/screenplay/validate') { window.reads.push('validate'); return Response.json({token:'signed',snapshot:'42'}); }
 if(url.pathname==='/api/screenplay/credits') { window.reads.push('credits'); if(!location.search) release(); return Response.json({snapshot:'42',demo_id:'demo',map:'cp_test',recorded_at:null,cast:[],order_by:'first_seen'}); }
 if(url.pathname==='/api/screenplay') {
   const cursor=url.searchParams.get('cursor'); window.reads.push(cursor?'next':'first');
   if(cursor) await creditsStarted;
   return Response.json({token:'signed',snapshot:'42',scope:{demoId:'demo'},lines:[],entries:[],next:cursor?null:'next'});
 }
 return original(input,init);
};
createApp({render:()=>h(Download,{format:'pdf',token:'signed',snapshot:'42',showEvents:true,apiBase:'',title:'',onBusy:value=>window.busy.push(value)})}).mount('#app');`;
const server=await createServer({root:new URL('.',import.meta.url).pathname,cacheDir:'.scratch/export-overlap-vite',plugins:[{
 name:'export-test',resolveId(id){if(id==='virtual:export-test')return '\0export-test'},load(id){if(id==='\0export-test')return source},
 configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__export-test'))return next();void vite.transformIndexHtml(req.url,'<div id="app"></div><script type="module">import "virtual:export-test"</script>').then(html=>res.end(html))})}
}],server:{host:'127.0.0.1',port:5206,strictPort:true}});
let browser;
try {
 await server.listen(); browser=await chromium.launch({executablePath:process.env.PDF_BROWSER_EXECUTABLE||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage(); await page.goto('http://127.0.0.1:5206/__export-test');
 const [download]=await Promise.all([page.waitForEvent('download',{timeout:15000}),page.getByRole('button',{name:'Download entire screenplay PDF'}).click()]);
 const reads=await page.evaluate(()=>window.reads);
 assert.equal(reads.filter(v=>v==='first').length,1,'root is read once');
 assert.equal(reads.filter(v=>v==='validate').length,1,'cheap final authority check');
 assert.equal(reads.filter(v=>v==='next').length,1);
 assert.ok(reads.indexOf('credits')<reads.lastIndexOf('validate'));
 assert.deepEqual(await page.evaluate(()=>window.busy),[true,false]);
 await download.delete();
 await page.goto('http://127.0.0.1:5206/__export-test?cancel');
 await page.getByRole('button',{name:'Download entire screenplay PDF'}).click();
 await page.waitForFunction(()=>window.reads.includes('next') && window.reads.includes('credits'));
 await page.getByRole('button',{name:'Cancel PDF download'}).click();
 assert.deepEqual(await page.evaluate(()=>window.busy),[true,false], 'cancellation releases reader background demand');
 console.log('PDF preparation overlaps signed page traversal, retains final policy check and releases demand on cancel.');
} finally {await browser?.close();await server.close()}

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root=resolve('dist');let status=429;
const server=createServer(async(req,res)=>{const path=new URL(req.url,'http://localhost').pathname;
 if(path==='/api/cart/witness'){res.writeHead(200,{'content-type':'application/json'});res.end('{"token":"witness"}');return;}
 if(path==='/api/search'){res.writeHead(200,{'content-type':'application/json'});res.end('{"token":"witness","clips":[],"count":0,"bytes":0,"snapshot":"1","expires":"2099-01-01T00:00:00Z","next":null}');return;}
 if(path==='/api/cart/export'){res.writeHead(status,{'content-type':'application/json','retry-after':'60'});res.end('{"error":"no"}');return;}
 try{const file=resolve(root,'.'+(path==='/'?'/index.html':path));if(!file.startsWith(root+'/'))throw Error();const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.ttf':'font/ttf'}[extname(file)]||'application/octet-stream';const data=await readFile(file);res.writeHead(200,{'content-type':mime,'content-security-policy':"default-src 'self'; media-src 'self' blob: https://wiki.teamfortress.com/w/images/5/5a/Pyro_cloakedspyidentify01.wav; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",'referrer-policy':'same-origin'});res.end(data);}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({channel:'chrome',headless:true,args:['--mute-audio']});
try{const page=await browser.newPage();page.setDefaultTimeout(5000);page.on('pageerror',e=>console.log('PAGE ERROR',e.message));page.on('console',e=>console.log('CONSOLE',e.text()));await page.addInitScript(()=>{localStorage.setItem('panopticon.site-muted','0');localStorage.setItem('panopticon.cart.v1',JSON.stringify([{snapshot:'1',clip_id:'clip1',speaker_name:'Test',transcript:'line',revision:'1'}]));window.__played=[];window.Audio=class{constructor(src){this.src=src;this.muted=false;window.__played.push(this)}play(){return Promise.resolve()}pause(){this.paused=true}};});
 await page.goto(`http://127.0.0.1:${server.address().port}/`);await page.locator('.cart-panel summary').click();await page.getByRole('button',{name:'Download Pack'}).click();await page.getByText('Rate limited; try again in 60 seconds. Your Cart is retained.').waitFor();
 assert.equal(await page.evaluate(()=>window.__played.length),1);assert.equal(await page.evaluate(()=>window.__played[0].src),'https://wiki.teamfortress.com/w/images/5/5a/Pyro_cloakedspyidentify01.wav');assert.equal(await page.locator('.cart-popover tbody tr').count(),1);
 await page.getByLabel('Mute', {exact:true}).check();assert.equal(await page.evaluate(()=>window.__played[0].muted),true);await page.getByRole('button',{name:'Download Pack'}).click();await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>window.__played.length),1);
 await page.getByLabel('Mute', {exact:true}).uncheck();status=503;await page.getByRole('button',{name:'Download Pack'}).click();await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>window.__played.length),1);
 console.log('429 retry toast, retained Cart, one cue, mute during playback and non-429 silence passed');
}finally{await browser.close();server.close();}

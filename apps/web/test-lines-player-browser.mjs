import assert from 'node:assert/strict';

import {createServer} from 'node:http';

import {readFile} from 'node:fs/promises';

import {resolve,extname} from 'node:path';

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root=resolve('dist'), ids=['76561198000000001','76561198000000002'], requests=[];

const clips=ids.map((steam_id,i)=>({clip_id:`clip${i}`,steam_id,speaker_name:'Same Name',transcript:`line ${i}`,demo_id:'a'.repeat(64),map:'test_map',recorded_at:'2026-01-03T12:00:00Z',recorded_at_basis:'demo_listing',demo_time_ms:1000,duration_ms:1000,round_time_ms:1000,identity_state:'verified',quality:'ok'}));

const server=createServer(async(req,res)=>{const u=new URL(req.url,'http://localhost');
if(u.pathname==='/api/search'){requests.push(Object.fromEntries(u.searchParams));
const id=u.searchParams.get('steamId');
const rows=id?clips.filter(c=>c.steam_id===id):clips;
res.writeHead(200,{'content-type':'application/json'});
res.end(JSON.stringify({clips:rows,count:rows.length,bytes:0,token:'token',next:u.searchParams.has('cursor')?null:'next',expires:'2099-01-01',snapshot:'1'}));
return;
}if(u.pathname.startsWith('/api/')){res.writeHead(200,{'content-type':'application/json'});
res.end(JSON.stringify({sessions:[],token:'session',page:0,total:0}));
return;
}try{const file=resolve(root,'.'+(u.pathname==='/'?'/index.html':u.pathname));
if(!file.startsWith(root+'/'))throw Error();
const data=await readFile(file);
res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.ttf':'font/ttf'})[extname(file)]||'application/octet-stream'});
res.end(data);
}catch{res.writeHead(404);
res.end();
}});

await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});

try{for(const viewport of [{width:1280,height:900},{width:390,height:844}]){const page=await browser.newPage({viewport});
await page.addInitScript(()=>{HTMLMediaElement.prototype.play=function(){this.dispatchEvent(new Event('play'));
return Promise.resolve();
};
HTMLMediaElement.prototype.pause=function(){this.dispatchEvent(new Event('pause'));
};
localStorage.setItem('panopticon.site-muted','1');
});
await page.goto(`http://127.0.0.1:${server.address().port}/#lines?from=2026-01-01&to=2026-01-31`);
await page.locator('#result-lines').getByText('line 1',{exact:true}).waitFor();
await page.locator('#result-lines tbody tr.playable-recording').nth(1).getByRole('button',{name:'Play or pause clip by Same Name'}).click();
await page.getByRole('button',{name:'Add playing line to cart'}).click();
await page.waitForFunction(()=>JSON.parse(localStorage.getItem('panopticon.cart.v1')||'[]').length===1);
await page.getByRole('button',{name:'Add playing line to cart'}).click();
await page.getByText('Already in cart').waitFor();
assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('panopticon.cart.v1'))[0].steam_id),ids[1]);
await page.getByRole('navigation',{name:'Results pages'}).getByRole('button',{name:'Next page'}).click();
await page.getByRole('navigation',{name:'Results pages'}).getByRole('button',{name:'Previous'}).waitFor();
await page.locator('#result-lines tbody tr.playable-recording').nth(1).getByRole('button',{name:'Play or pause clip by Same Name'}).click();
await page.getByRole('button',{name:'Filter lines by Same Name'}).click();
await page.getByRole('button',{name:'Clear player filter for Same Name'}).waitFor();
assert.equal(await page.locator('#result-lines').getByText('line 0',{exact:true}).count(),0);
assert.equal(requests.at(-1).steamId,ids[1]);
assert.ok(requests.at(-1).from&&requests.at(-1).to);
assert.equal(requests.at(-1).cursor,undefined);
assert.equal(requests.at(-1).order,'newest');
assert.equal(await page.getByRole('navigation',{name:'Results pages'}).getByRole('button',{name:'Previous'}).isDisabled(),true);
await page.getByRole('button',{name:'Clear player filter for Same Name'}).click();
await page.locator('#result-lines').getByText('line 0',{exact:true}).waitFor();
assert.equal(requests.at(-1).steamId,undefined);
assert.equal(requests.at(-1).order,'newest');
await page.goto(`http://127.0.0.1:${server.address().port}/?q=rocket&map=cp_test&demoId=demo#archive-search`);
await page.locator('#result-lines').getByText('line 1',{exact:true}).waitFor();
await page.locator('#result-lines tbody tr.playable-recording').nth(1).getByRole('button',{name:'Play or pause clip by Same Name'}).click();
await page.getByRole('button',{name:'Filter lines by Same Name'}).click();
await page.getByRole('button',{name:'Clear player filter for Same Name'}).waitFor();
assert.equal(requests.at(-1).q,'rocket');
assert.equal(requests.at(-1).map,'cp_test');
assert.equal(requests.at(-1).demoId,'demo');
assert.equal(requests.at(-1).steamId,ids[1]);
assert.equal(requests.at(-1).order,undefined,'archive search keeps its own order');
await page.getByRole('button',{name:'Clear player filter for Same Name'}).click();
await page.locator('#result-lines').getByText('line 0',{exact:true}).waitFor();
assert.equal(requests.at(-1).q,'rocket');
assert.equal(requests.at(-1).steamId,undefined);
await page.close();
}console.log('Chrome desktop/mobile exact identity, date scope, cart and duplicate handling passed');
}finally{await browser.close();
server.close();
}

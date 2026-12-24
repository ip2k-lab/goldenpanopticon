import assert from 'node:assert/strict';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.SESSION_TEST_ORIGIN || 'http://127.0.0.1:5198';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--mute-audio']});
try { for(const viewport of [{width:1280,height:900},{width:820,height:1180},{width:390,height:844},{width:320,height:700}]) {
 const p=await browser.newPage({viewport}); const errors=[]; p.on('pageerror',e=>errors.push(e.message));
 await p.goto(origin + '/session-directory-test.html#sessions');
 await p.getByRole('navigation',{name:'Session pages'}).getByText('20 / 25').waitFor();
 assert.deepEqual(await p.getByRole('columnheader').allTextContents(), ['Time','Map','Active Players','Lines']);
 const fields=await p.locator('.session-filters label:visible, .session-filters input, .session-filters > button').all();
 const controls=await Promise.all(fields.map(field=>field.boundingBox()));
 const centred=list=>list.every(r=>Math.abs((r.y+r.height/2)-(list[0].y+list[0].height/2))<=1 && r.height<=36);
 const inOrder=list=>list.slice(1).every((r,i)=>r.x>=list[i].x+list[i].width && r.x+r.width<=viewport.width);
 if (viewport.width>650) { assert.ok(centred(controls)); assert.ok(inOrder(controls)); }
 else {
  // Phone: each date label sits on its own row above its input (9343eac).
  const [dateLabel,dateInput,throughLabel,throughInput,clear]=controls;
  assert.ok(centred([dateLabel,throughLabel]) && centred([dateInput,throughInput,clear]));
  assert.ok(inOrder([dateInput,throughInput,clear]));
  assert.ok(dateLabel.y+dateLabel.height<=dateInput.y && throughLabel.y+throughLabel.height<=throughInput.y,'labels sit above their inputs');
 }
 const through=p.getByRole('combobox',{name:'Through (local)'});
 await through.click();
 const calendar=p.getByRole('dialog');
 await calendar.waitFor();
 const menu=await calendar.boundingBox();
 assert.ok(menu.x>=0 && menu.x+menu.width<=viewport.width+1,'calendar fits viewport');
 await through.press('Escape');
 await calendar.waitFor({state:'hidden'});
 const table=p.getByRole('table',{name:'Select a Session'});
 const pager=p.getByRole('navigation',{name:'Session pages'});
 assert.ok((await pager.boundingBox()).y >= (await table.boundingBox()).y + (await table.boundingBox()).height);
 const firstRow=table.locator('tbody tr').first(); await firstRow.hover();
 assert.equal(await firstRow.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(251, 243, 223)'); assert.equal(await p.locator('.session-list tbody tr').count(),20);
 assert.equal(await p.locator('.session-list time[datetime="2026-01-02T12:00:00.000Z"]').count(),20);
 assert.equal(await p.locator('.session-list a').first().getAttribute('href'),'#transcript?demoId=synthetic-demo-000');
 assert.deepEqual(await p.locator('.session-players').evaluateAll(cells=>cells.map(c=>c.querySelector('.sr-only')?.textContent ?? c.textContent.trim())), ['24','Unavailable','0',...Array(17).fill('24')]);
 assert.deepEqual(await p.locator('.session-lines').evaluateAll(cells=>cells.map(c=>c.querySelector('.sr-only')?.textContent ?? c.textContent.trim())), ['Lines','0','Unavailable','0',...Array.from({length:17},(_,i)=>((i+3)*137).toLocaleString('en-US'))]);
 const meters=await p.locator('.session-list tbody tr').evaluateAll(rows=>rows.map(row=>row.querySelector('.player-meter')?.getAttribute('aria-label') ?? null));
 const bars=meters.map(label=>label===null ? null : Number(label.split(' ')[0]));
 assert.deepEqual(bars,[5,null,0,1,2,3,4,5,5,...Array(11).fill(4)],'bars against the busiest session (24 at once)');
 assert.equal(meters[3],'1 of 5 bars, about 3 playing at once');
 const fills=await p.locator('.session-list tbody tr').evaluateAll(rows=>rows.map(row=>[...row.querySelectorAll('.player-meter-bar.on')].map(b=>getComputedStyle(b).backgroundColor)));
 assert.deepEqual(fills[2],[],'zero players fills no bar');
 assert.deepEqual(fills[3],['rgb(146, 58, 45)'],'one bar is red');
 assert.deepEqual(fills[5],Array(3).fill('rgb(138, 100, 0)'),'three bars are yellow');
 assert.deepEqual(fills[0],Array(5).fill('rgb(63, 107, 42)'),'five bars are green');
 for (const cell of await p.locator('.session-players-cell').all()) {
  const [number,meter]=await cell.evaluate(el=>[...el.children].map(c=>{const r=c.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}}));
  if (!meter) continue;
  assert.ok(meter.left-number.right>=6,'the number keeps clear of its meter');
  const td=await cell.evaluate(el=>{const r=el.closest('td').getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}});
  assert.ok(meter.right<=td.right && meter.top>=td.top && meter.bottom<=td.bottom,'meter is not clipped by its cell');
 }
 assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no horizontal page scroll');
 assert.deepEqual(await p.locator('.session-list tbody tr').nth(1).locator('[aria-hidden="true"]').allTextContents(),['–','–'],'missing values show a dash');
 // Map names break only after an underscore while each part fits its column.
 const links=await p.locator('.session-list tbody a').evaluateAll(list=>list.map(a=>({text:a.textContent.trim(),wbr:a.querySelectorAll('wbr').length,
  parts:[...a.childNodes].filter(n=>n.nodeType===3&&n.textContent.trim()).map(n=>{const r=document.createRange();r.selectNodeContents(n);return new Set([...r.getClientRects()].map(x=>Math.round(x.top))).size})})));
 assert.equal(links[1].text,'koth_synthetic_final_b2');assert.equal(links[1].wbr,4);
 if (viewport.width>=390) assert.ok(links.filter(l=>l.text!=='pl_syntheticmount' || viewport.width>650).every(l=>l.parts.every(lines=>lines===1)),'no map name part splits mid-word');
 // The meter sits under the row link, so a click on it still opens the session.
 assert.equal(await p.locator('.player-meter').first().evaluate(m=>{const r=m.getBoundingClientRect();return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('a')?.getAttribute('href')}),'#transcript?demoId=synthetic-demo-000');
 const meterLefts=await p.locator('.session-players-cell .player-meter').evaluateAll(list=>list.map(m=>Math.round(m.getBoundingClientRect().left)));
 assert.ok(meterLefts.every(x=>x===meterLefts[0]),'meters line up for one- and two-digit counts');
 await p.getByRole('button',{name:'Next'}).click(); await p.locator('.session-list a[href="#transcript?demoId=synthetic-demo-020"]').waitFor();
 await p.getByText('5 / 25').waitFor(); assert.equal(await p.locator('.session-list tbody tr').count(),5);
 assert.equal(await p.locator('.session-list a').last().getAttribute('href'),'#transcript?demoId='+'a'.repeat(64));
 assert.equal(await pager.getByRole('button',{name:'Next'}).isDisabled(),true);
 await p.goBack(); await p.locator('.session-list a[href="#transcript?demoId=synthetic-demo-000"]').waitFor();
 await p.getByRole('combobox',{name:'From (local)'}).fill('2026-02-01'); await p.getByRole('button',{name:'Filter'}).click(); await p.getByText('No sessions found for these dates.').waitFor();
 await p.goto(origin + '/session-directory-test.html#sessions?from=2026-01-01&page=1&token=expired');
 await p.getByText('The session list expired or changed. Showing the latest sessions.').waitFor(); await p.getByText('20 / 25').waitFor();
 await p.goto(origin + '/session-directory-test.html#sessions?page=999&token=synthetic-token');
 await p.getByText('5 / 25').waitFor(); assert.ok(new URLSearchParams((await p.evaluate(()=>location.hash)).split('?')[1]).get('page') === '1');
 const count = await p.evaluate(()=>window.sessionRequests.length); await p.locator('.session-list a').first().click(); await p.waitForTimeout(100); assert.equal(await p.evaluate(()=>window.sessionRequests.length),count);
 await p.goto(origin + '/session-directory-test.html#sessions?token=stale');
 await p.evaluate(()=>location.hash='#transcript?demoId=synthetic'); await p.waitForTimeout(400);
 assert.equal(await p.evaluate(()=>location.hash),'#transcript?demoId=synthetic','stale expiry must not replace the destination');
 assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth > innerWidth),false);
 assert.deepEqual(errors,[]); await p.close();
}
// The Watch column: the API sends watch_link, so the column and its visible heading exist even when no row is watchable.
// A row links only when it is watchable with a well-formed URL; every other cell stays empty (no status text).
const shots=process.env.SHOT_DIR;
const id=n=>n.toString(16).padStart(2,'0').repeat(32);
for (const [name,query] of [['watch','?watch=1'],['none','?watch=1&none=1']]) for (const width of [375,650,651,667,700,740,800,1440]) {
 const viewport={width,height:4000}; const p=await browser.newPage({viewport}); const errors=[]; p.on('pageerror',e=>errors.push(e.message)); // Tall, so every row is on screen for hit tests.
 await p.goto(origin + '/session-directory-test.html' + query + '#sessions');
 await p.getByRole('navigation',{name:'Session pages'}).getByText('20 / 25').waitFor();
 const label=`${name} at ${width}px`;
 assert.deepEqual(await p.getByRole('columnheader').allTextContents(),['Time','Map','Active Players','Lines','Watch'],label);
 const heads=await p.locator('.session-list th').evaluateAll(list=>list.map(th=>{const r=th.getBoundingClientRect();const c=getComputedStyle(th);
  return {left:r.left,right:r.right,width:r.width,clipped:th.scrollWidth>th.clientWidth+1,lines:(()=>{const r=document.createRange();r.selectNodeContents(th);return new Set([...r.getClientRects()].map(x=>Math.round(x.top))).size})(),font:c.fontFamily,size:c.fontSize,transform:c.textTransform,color:c.color,hidden:th.querySelector('.sr-only')!==null}}));
 const watchHead=heads[4], linesHead=heads[3];
 assert.ok(watchHead.width>=40 && !watchHead.hidden && !watchHead.clipped,label+': the heading is visible text and fits');
 assert.ok(heads.every(h=>h.right<=watchHead.right+0.5),label+': Watch is the rightmost column');
 assert.ok(heads.slice(1).every((h,i)=>h.left>=heads[i].right-0.5),label+': columns do not overlap');
 for (const k of ['font','size','transform','color']) assert.equal(watchHead[k],linesHead[k],label+': the heading is styled like the others ('+k+')');
 assert.equal(watchHead.transform,'uppercase',label);
 assert.ok(watchHead.lines===1 && linesHead.lines===1,label+': the Lines and Watch headings stay on one line');
 const cells=await p.locator('.session-list tbody tr').evaluateAll(rows=>rows.map(row=>{const td=[...row.children].at(-1);const r=td.getBoundingClientRect();const a=td.querySelector('a');
  const ar=a?.getBoundingClientRect();const lines=row.children[3].getBoundingClientRect();
  return {cells:row.children.length,last:td.className,text:td.textContent.trim(),kids:td.children.length,left:r.left,right:r.right,top:r.top,bottom:r.bottom,linesRight:lines.right,
   link:a ? {text:a.textContent.trim(),href:a.getAttribute('href'),aria:a.getAttribute('aria-label'),target:a.target,rel:a.rel,left:ar.left,right:ar.right,top:ar.top,bottom:ar.bottom,
    clipped:a.scrollWidth>a.clientWidth+1,topmost:document.elementFromPoint(ar.left+ar.width/2,ar.top+ar.height/2)===a} : null}}));
 assert.ok(cells.every(c=>c.cells===5 && c.last.includes('session-watch')),label+': every row has a Watch cell, last');
 const linked=cells.map((c,i)=>c.link ? i : -1).filter(i=>i>=0);
 assert.deepEqual(linked,name==='none' ? [] : [0,2,4,...Array.from({length:14},(_,i)=>i+6)],label+': only watchable rows with a good URL link');
 for (const i of [...Array(20).keys()].filter(i=>!linked.includes(i))) assert.ok(cells[i].kids===0 && cells[i].text==='',label+`: row ${i} leaves the cell empty, no status text`);
 for (const i of linked) { const c=cells[i], l=c.link;
  assert.equal(l.text,'Watch'); assert.equal(l.target,'_blank'); assert.ok(l.rel.includes('noopener'));
  assert.ok(l.aria.startsWith('Watch ') && l.aria.includes('2026'),label+': the accessible name starts with the visible label and names the session: '+l.aria);
  assert.ok(l.left>=c.linesRight && l.left>=c.left && l.right<=c.right+0.5 && l.top>=c.top && l.bottom<=c.bottom && l.right<=width,label+': the link sits inside its own cell');
  assert.ok(l.right-l.left>=24 && l.bottom-l.top>=24,label+': target at least 24 px');
  assert.ok(!l.clipped && l.topmost,label+`: the link is whole and above the row overlay (row ${i}, clipped ${l.clipped}, topmost ${l.topmost})`);
 }
 if (name==='watch') {
  assert.equal(cells[2].link.href,'/watch/?demoUrl='+encodeURIComponent(`/watch/demo/${id(2)}.dem`));
  assert.equal(cells[0].link.href,'/watch/?demoUrl='+encodeURIComponent(`https://demos.example.test/${id(0)}.dem`));
  const link=p.locator('.session-watch-link').first(); const box=await link.boundingBox();
  assert.ok((await link.evaluate(a=>getComputedStyle(a).borderTopWidth))==='2px','the link is a visible chip');
  assert.equal(await p.locator('.session-list tbody tr').first().locator('a').first().getAttribute('href'),'#transcript?demoId='+id(0),'the row link still opens the session');
  await link.focus(); assert.ok((await link.evaluate(a=>getComputedStyle(a).outlineStyle))!=='none','focus is visible'); await link.evaluate(a=>a.blur()); assert.ok(box.width>0);
 }
 // Map names keep to their break points (after an underscore) where the part fits, and the player meter is not squeezed out of its cell.
 const mapParts=await p.locator('.session-list tbody tr td:nth-child(2) a').evaluateAll(list=>list.map(a=>[...a.childNodes].filter(n=>n.nodeType===3&&n.textContent.trim()).map(n=>{const r=document.createRange();r.selectNodeContents(n);return new Set([...r.getClientRects()].map(x=>Math.round(x.top))).size})));
 // The 14-letter name in row 6 only has to stay whole where the Map column is wide enough (above 650 px); below that very long parts may wrap.
 assert.ok(mapParts.every((parts,i)=>(width<=650 && i===6) || parts.every(lines=>lines===1)),label+': no map name part splits mid-word');
 assert.ok(await p.locator('.session-list th').evaluateAll(list=>list.every(th=>{const r=document.createRange();r.selectNodeContents(th);const b=th.getBoundingClientRect();return [...r.getClientRects()].every(x=>x.left>=b.left-0.5 && x.right<=b.right+0.5)})),label+': no heading overflows its cell');
 for (const cell of await p.locator('.session-players-cell').all()) {
  const [number,meter]=await cell.evaluate(el=>[...el.children].map(c=>{const r=c.getBoundingClientRect();return {left:r.left,right:r.right}}));
  const td=await cell.evaluate(el=>{const r=el.closest('td').getBoundingClientRect();return {left:r.left,right:r.right}});
  assert.ok(number.left>=td.left-0.5 && (!meter || (meter.left-number.right>=6 && meter.right<=td.right+0.5)),label+': the player count and meter fit their cell');
 }
 assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),label+': no horizontal page scroll');
 assert.deepEqual(errors,[]);
 if (shots) { await p.locator('.session-directory').screenshot({path:`${shots}/session-directory-${name}-${width}.png`}); await p.locator('.session-list tbody tr').first().hover(); await p.locator('.session-list').screenshot({path:`${shots}/session-directory-${name}-${width}-hover.png`}); }
 await p.close();
}
} finally {await browser.close();}

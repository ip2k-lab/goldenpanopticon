import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { BlobReader, BlobWriter, ZipReader, ZipWriter, TextReader, Uint8ArrayReader } from '@zip.js/zip.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve('dist');
const wav = Buffer.alloc(44 + 4800);
wav.write('RIFF',0); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(24000,24); wav.writeUInt32LE(48000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36); wav.writeUInt32LE(wav.length-44,40);
const writer = new ZipWriter(new BlobWriter(), { level: 0, zip64: true, useWebWorkers: false });
await writer.add('clips/1/clip1.wav', new Uint8ArrayReader(wav));
await writer.add('metadata/1/clip1.json', new TextReader('{}'));
await writer.add('manifest.json', new TextReader(JSON.stringify({count:1,items:[{snapshot:'1',clip_id:'clip1'}]})));
const pack = Buffer.from(await (await writer.close()).arrayBuffer());
let delaySelection = false, denyWitness = false;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/__deny') { denyWitness = true; res.end(); return; }
  if (path === '/api/cart/witness') {
    const denied = denyWitness; denyWitness = false;
    res.writeHead(denied ? 409 : 200, {'content-type':'application/json'});
    res.end(JSON.stringify(denied ? {error:'Excluded'} : {token:'synthetic-current-policy'})); return;
  }
  if (path === '/api/cart/export') { res.writeHead(200, {'content-type':'application/zip'}); res.end(pack); return; }
  if (path === '/__slow') { delaySelection = true; res.end(); return; }
  if (path === '/api/transcript/selection' || path === '/api/cart/clips/clip1/audio') { if (delaySelection && path === '/api/transcript/selection') { delaySelection = false; await new Promise(r => setTimeout(r, 700)); } res.writeHead(200, {'content-type':'audio/wav', 'content-length':wav.length}); res.end(wav); return; }
  if (path.startsWith('/api/')) { res.writeHead(403, {'content-type':'application/json'}); res.end('{"error":"Excluded"}'); return; }
  try {
    const file = resolve(root, '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(root + '/')) throw Error();
    const data = await readFile(file);
    const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.ttf':'font/ttf'}[extname(file)] || 'application/octet-stream';
    res.writeHead(200, {'content-type':mime, 'content-security-policy':"default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"}); res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  for (const viewport of [{width:1280,height:900},{width:390,height:844}]) {
    const page = await browser.newPage({viewport});
    const violations = [];
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', e => { (window.__csp ||= []).push(e.violatedDirective); });
      localStorage.setItem('panopticon.cart.v1', JSON.stringify([
        {snapshot:'1',clip_id:'clip1',speaker_name:'Multiple',transcript:'full line',revision:'1'},
        {snapshot:'1',clip_id:'excerpt_a',kind:'excerpt',speaker_name:'Multiple',transcript:'selected words',revision:'2',speakers:[{steam_id:'76561198000000001',speaker_name:'Fixture Alpha'},{steam_id:'76561198000000002',speaker_name:'Fixture Beta'}],words:[{clip_id:'clip1',word_index:0},{clip_id:'clip2',word_index:1}]}
      ]));
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('.cart-panel summary').click();
    assert.equal(await page.locator('.cart-popover tbody tr').count(), 2);
    const previewButtons = page.locator('.cart-popover tbody button[aria-label^="Play "]');
    assert.equal(await previewButtons.locator('svg[aria-hidden="true"] path').count(), 2);
    assert.deepEqual(await previewButtons.allTextContents(), ['', '']);
    assert.match(await page.locator('.cart-popover tbody tr').nth(1).innerText(), /selected words/);
    const speakers = page.getByRole('group', {name:'Multiple speakers'});
    assert.equal(await speakers.count(), 1);
    assert.deepEqual(await speakers.locator('a').evaluateAll(nodes => nodes.map(a => ({label:a.getAttribute('aria-label'), href:a.getAttribute('href')}))), [
      {label:'Fixture Alpha',href:'#speaker/76561198000000001'},
      {label:'Fixture Beta',href:'#speaker/76561198000000002'},
    ]);
    await page.reload();
    await page.locator('.cart-panel summary').click();
    assert.equal(await speakers.locator('a').count(), 2, 'linked speakers survive persisted Cart reload');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.match(await page.locator('.cart-popover tbody tr').first().innerText(), /Multiple/);
    const selectionRequest = page.waitForRequest(request => request.url().endsWith('/api/transcript/selection'));
    await page.getByRole('button',{name:'Play selected words'}).click();
    assert.deepEqual((await selectionRequest).postDataJSON().words, [{clip_id:'clip1',word_index:0},{clip_id:'clip2',word_index:1}]);
    await page.locator('audio[aria-label="Cart recording preview"]').waitFor();
    await page.waitForFunction(() => document.querySelector('audio[aria-label="Cart recording preview"]')?.readyState >= 2);
    await page.getByRole('button',{name:'Play full line'}).click();
    await page.waitForFunction(() => document.querySelector('audio[aria-label="Cart recording preview"]')?.currentSrc.includes('/api/cart/clips/clip1/audio?snapshot=1'));
    await page.waitForFunction(() => document.querySelector('audio[aria-label="Cart recording preview"]')?.readyState >= 2);
    await page.getByRole('button',{name:'Remove full line'}).click();
    await page.locator('audio[aria-label="Cart recording preview"]').waitFor({state:'detached'});
    await page.getByRole('button',{name:'Play selected words'}).click();
    await page.locator('audio[aria-label="Cart recording preview"]').waitFor();
    await page.evaluate(() => { location.hash = '#speaker/76561198000000000'; });
    await page.locator('audio[aria-label="Cart recording preview"]').waitFor({state:'detached'});
    assert.equal(await page.locator('.cart-panel').evaluate(el => el.open), false);
    await page.locator('.cart-panel summary').click();
    await page.evaluate(() => fetch('/__slow'));
    await page.getByRole('button',{name:'Play selected words'}).click();
    await page.getByRole('button',{name:'Remove selected words'}).click();
    await page.waitForTimeout(900);
    assert.equal(await page.locator('audio[aria-label="Cart recording preview"]').count(), 0);
    await page.getByText('Cart is empty.', {exact:true}).waitFor();
    // The same persisted whole line and multi-speaker excerpt must survive an
    // authority refusal, then complete the actual UI mixed-pack path on retry.
    await page.reload(); await page.locator('.cart-panel summary').click();
    await page.evaluate(() => fetch('/__deny'));
    await page.getByRole('button', {name:'Download Pack',exact:true}).click();
    await page.getByText('Archive policy changed or unavailable; retry the pack. Your Cart is retained.', {exact:true}).waitFor();
    assert.equal(await page.locator('.cart-popover tbody tr').count(), 2);
    const event = page.waitForEvent('download');
    await page.getByRole('button', {name:'Download Pack',exact:true}).click();
    const download = await event, chunks = [];
    for await (const chunk of await download.createReadStream()) chunks.push(chunk);
    assert.equal(download.suggestedFilename(), 'panopticon-recordings.zip');
    const zip = new ZipReader(new BlobReader(new Blob(chunks)), {checkCrc32:true,useWebWorkers:false});
    try {
      const entries = await zip.getEntries();
      assert.deepEqual(entries.map(e=>e.filename).sort(), ['clips/1/clip1.wav','clips/1/excerpt_a.wav','manifest.json','metadata/1/clip1.json','metadata/1/excerpt_a.json']);
      for (const entry of entries) {
        assert.equal(entry.directory, false);
        const data = await entry.getData(new BlobWriter(), {checkCrc32:true});
        if (entry.filename.endsWith('.wav')) assert.deepEqual(Buffer.from(await data.arrayBuffer()), wav);
        if (entry.filename === 'metadata/1/excerpt_a.json') assert.deepEqual(JSON.parse(await data.text()).words, [{clip_id:'clip1',word_index:0},{clip_id:'clip2',word_index:1}]);
      }
    } finally { await zip.close(); }
    await page.getByText('Cart is empty.', {exact:true}).waitFor();
    violations.push(...await page.evaluate(() => window.__csp || []));
    assert.deepEqual(violations, []);
    await page.close();
  }
  console.log('Cart desktop/mobile linked multi-speaker persistence, exact previews, policy refusal/retry, completed mixed ZIP/CRC/WAV equality, removal, route cleanup and production CSP passed');
} finally { await browser.close(); server.close(); }

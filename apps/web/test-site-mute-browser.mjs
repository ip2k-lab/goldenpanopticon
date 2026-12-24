import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve('dist');
const wav = Buffer.alloc(44 + 24000 * 2 * 8);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
const clip = {clip_id:'synthetic',steam_id:'76561198000000001',speaker_name:'Synthetic',transcript:'test line',demo_id:'a'.repeat(64),map:'test',recorded_at:'2026-01-03T12:00:00Z',recorded_at_basis:'demo_listing',demo_time_ms:1000,duration_ms:8000,round_time_ms:1000,identity_state:'verified',quality:'ok'};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/cart/cart-arrival.webm' || url.pathname.includes('/audio')) {
    res.writeHead(200, {'content-type':'audio/wav','content-length':wav.length}); res.end(wav); return;
  }
  if (url.pathname === '/api/search') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({clips:[clip],count:1,bytes:0,token:'token',next:null,expires:'2099-01-01',snapshot:'1'})); return;
  }
  if (url.pathname.startsWith('/api/')) {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({sessions:[],token:'session',page:0,total:0})); return;
  }
  try {
    const file = resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(root + '/')) throw Error('Invalid path');
    const data = await readFile(file);
    const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.ttf':'font/ttf'}[extname(file)] || 'application/octet-stream';
    res.writeHead(200, {'content-type':mime}); res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({viewport:{width,height:850}});
    const page = await context.newPage();
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('initialized')) {
        localStorage.setItem('panopticon.site-muted', '1');
        sessionStorage.setItem('initialized', '1');
      }
      window.__gains = [];
      window.__sourceStarts = 0;
      const startSource = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function(...args) { window.__sourceStarts++; return startSource.apply(this, args); };
      const createGain = AudioContext.prototype.createGain;
      AudioContext.prototype.createGain = function() { const gain = createGain.call(this); window.__gains.push(gain); return gain; };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/#lines`);
    await page.locator('#result-lines').getByText('test line', {exact:true}).waitFor();
    const mute = page.getByRole('checkbox', {name:'Mute',exact:true});
    assert.equal(await mute.isChecked(), true, 'current mute preference restored');
    await page.getByRole('button', {name:'Play or pause clip by Synthetic'}).click();
    const audio = page.locator('.line-player audio');
    await page.waitForFunction(() => { const audio = document.querySelector('.line-player audio'); return audio && !audio.paused && audio.readyState >= 2; });
    assert.equal(await audio.evaluate(element => element.muted), true);
    await mute.uncheck();
    assert.equal(await audio.evaluate(element => element.muted), false);
    await mute.check();
    assert.equal(await audio.evaluate(element => element.muted), true, 'in-flight audio muted');
    await audio.evaluate(element => { element.muted = false; });
    await page.waitForFunction(() => !document.querySelector('footer input').checked);
    await page.locator('#result-lines .cart-toggle').first().click();
    await page.waitForFunction(() => window.__gains.length > 0 && window.__sourceStarts > 0);
    await mute.check();
    assert.equal(await page.evaluate(() => window.__gains.at(-1).gain.value), 0, 'in-flight WebAudio gain muted');
    await mute.uncheck();
    assert.equal(await page.evaluate(() => window.__gains.at(-1).gain.value), 1);
    await mute.check();
    await page.reload();
    await page.locator('#result-lines').getByText('test line', {exact:true}).waitFor();
    assert.equal(await mute.isChecked(), true, 'preference survives reload');
    await page.evaluate(() => {location.hash = '#players';});
    await page.evaluate(() => {location.hash = '#lines';});
    await page.locator('#result-lines').getByText('test line', {exact:true}).waitFor();
    assert.equal(await mute.isChecked(), true, 'preference survives navigation');
    await context.close();
  }
  const oldPreference = await browser.newContext();
  const oldPage = await oldPreference.newPage();
  await oldPage.addInitScript(() => localStorage.setItem('panopticon.cart.celebration-muted', '1'));
  await oldPage.goto(`http://127.0.0.1:${server.address().port}/#lines`);
  assert.equal(await oldPage.getByRole('checkbox', {name:'Mute',exact:true}).isChecked(), false, 'old preference is ignored');
  await oldPreference.close();
  const readOnly = await browser.newContext();
  const page = await readOnly.newPage();
  await page.addInitScript(() => {
    Storage.prototype.setItem = function() { throw new Error('read-only'); };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/#lines`);
  const readOnlyMute = page.getByRole('checkbox', {name:'Mute',exact:true});
  assert.equal(await readOnlyMute.isChecked(), false, 'unavailable storage uses the default');
  await readOnlyMute.check();
  assert.equal(await readOnlyMute.isChecked(), true, 'read-only storage retains changes in memory');
  await readOnly.close();
  console.log('Chrome site mute preference, live media, WebAudio, native control, reload and navigation passed');
} finally { await browser.close(); server.close(); }

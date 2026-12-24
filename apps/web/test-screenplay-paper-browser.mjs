// Synthetic local-only real Chrome acceptance for the existing reader.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'vite';
const output = process.env.PAPER_READER_OUTPUT || join(homedir(), '.local/share/tf2-voice-archive/bounded-paper-reader');
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(join(output, 'scratch-'));
const harness = `import { createApp, h, reactive } from 'vue'; import Reader from '/src/TranscriptReader.vue'; import Toaster from '/src/CartToaster.vue'; import '/src/style.css';
window.state = reactive({ filters: { steamId: '76561198000000001' } });
createApp({ setup() { return () => h('main', [h(Toaster), h(Reader, { ref: c => window.reader = c, filters: window.state.filters, actorSides: true, title: 'Actor sides · Synthetic actor' })]); } }).mount('#app');`;
const server = await createServer({ root: new URL('.', import.meta.url).pathname, cacheDir: join(scratch, 'vite'), plugins: [{ name: 'fixture',
  resolveId(id) { if (id === 'virtual:paper') return '\0paper'; }, load(id) { if (id === '\0paper') return harness; },
  configureServer(vite) { vite.middlewares.use((req, res, next) => { if (req.url?.startsWith('/api/screenplay/paper.pdf?')) { assert.equal(new URL(req.url, 'http://fixture').searchParams.has('page'), false); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', 'attachment; filename=synthetic.pdf'); res.end('%PDF-1.4 synthetic fixture'); return; } if (req.url !== '/__paper') return next();
    void vite.transformIndexHtml(req.url, '<html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="app"></div><script type="module">import "virtual:paper";</script></html>').then(html => { res.setHeader('Content-Type', 'text/html'); res.end(html); }); }); }
}], server: { host: '127.0.0.1', port: 5247, strictPort: true } });
const binding = { token: 'synthetic-token', snapshot: '42', expires: '2099-01-01T00:00:00Z', scope: { steamId: '76561198000000001', sides: true } };
function entry(index) { const text = 'Synthetic line ' + index; return { type: 'voice', role: 'own', line: { clip_id: 'synthetic-' + index,
  demo_id: 'synthetic-demo', speaker_name: 'Synthetic actor', steam_id: '76561198000000001', transcript: text, recorded_at: '2026-01-01T00:00:00Z', round_time_ms: null,
  demo_time_ms: index, source_ordinal: index, audio_url: '/synthetic-' + index + '.wav', words: [{ word_index: 0, text, start_sample: 0, end_sample: 8000, sample_rate: 8000, playable: true, boundary_status: 'exact', start_seconds: 0 }] } }; }
function physical(number) { const indices = number === 1 ? [237000, 237001] : number === 2 ? [237001, 237002] : number === 15000 ? [299999] : [237000 + number];
  return { ...binding, publicationId: 'synthetic-publication', policyRevision: 'synthetic-policy', totalPages: 15000, totalEntries: 300000,
    entries: indices.map(index => ({ index, entry: entry(index) })), page: { number,
      castAvatars: number === 1 ? [{ steamId: '76561198000000001', x: 108, y: 80, size: 24 }, { steamId: '76561198000000002', x: 320, y: 80, size: 24 }] : [],
      elements: [...(number === 1 ? [
        { kind: 'text', text: 'Synthetic cast', x: 140, y: 80, fontSize: 10, baseline: 'top', align: 'left', part: 'front', entryIndex: null, words: [] },
        { kind: 'link', url: 'https://example.test/#speaker/76561198000000001', x: 140, y: 80, width: 100, height: 12 },
        { kind: 'text', text: 'Second cast', x: 352, y: 80, fontSize: 10, baseline: 'top', align: 'left', part: 'front', entryIndex: null, words: [] },
        { kind: 'link', url: 'https://example.test/#speaker/76561198000000002', x: 352, y: 80, width: 100, height: 12 }
      ] : []), ...indices.flatMap((index, row) => [
      { kind: 'text', text: 'SYNTHETIC ACTOR', x: 266.4, y: 120 + row * 72, fontSize: 12, baseline: 'alphabetic', align: 'left', part: 'speaker', entryIndex: index, words: [] },
      { kind: 'text', text: entry(index).line.transcript, x: 180, y: 144 + row * 72, fontSize: 12, baseline: 'alphabetic', align: 'left', part: 'body', entryIndex: index, words: [{ wordIndex: 0, start: 0, end: entry(index).line.transcript.length }] }
    ])] } }; }
const stops = [{ kind: 'map', label: 'cp_synthetic_alpha', recordedAt: '2026-01-02T00:05:00Z', pageNumber: 1, entryIndex: 237000 },
  { kind: 'round', label: 'Round 1 begins', pageNumber: 2, entryIndex: 237001 }, { kind: 'capture', label: 'BLU captures Synthetic Point', pageNumber: 40, entryIndex: 237040 },
  { kind: 'map', label: 'MAP UNKNOWN', recordedAt: null, pageNumber: 9000, entryIndex: 246000 }];
const wav = Buffer.alloc(44 + 16000 * 30); wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
let browser;
try { await server.listen(); const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
  browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  for (const width of process.env.PAPER_FAILURE_ONLY ? [390] : [1280, 390, 320]) { const page = await browser.newPage({ viewport: { width, height: 1000 } }); page.setDefaultTimeout(12000);
    const errors = [], requests = []; let failInitialPaper = width === 390; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { localStorage.clear(); localStorage.setItem('panopticon.site-muted', '0'); window.audioTest = { elements: [], started: [], attempts: [] };
      const Native = Audio; window.Audio = function(...args) { const audio = new Native(...args); window.audioTest.elements.push(audio); const play = audio.play.bind(audio); audio.play = () => { window.audioTest.attempts.push(audio.getAttribute('src')); return play(); }; audio.addEventListener('playing', () => window.audioTest.started.push(audio.getAttribute('src'))); return audio; }; });
    await page.route('**/synthetic-*.wav', route => route.fulfill({ contentType: 'audio/wav', body: wav }));
    await page.route('**/api/**', async route => { const url = new URL(route.request().url()); requests.push(url);
      if (url.pathname === '/api/screenplay') return route.fulfill({ json: { ...binding, entries: [entry(237000)], lines: [entry(237000).line], next: 'cursor-100', previous: null, total_entries: 300000, ...(url.searchParams.has('clipId') ? { located_clip_id: url.searchParams.get('clipId') } : {}) } });
      if (url.pathname === '/api/screenplay/paper') { if (failInitialPaper) { failInitialPaper = false; return route.fulfill({ status: 503, body: '' }); } const n = url.searchParams.has('clip_id') ? Number(url.searchParams.get('clip_id').split('-').at(-1)) - 237000 : url.searchParams.get('page') === 'last' ? 15000 : Number(url.searchParams.get('page') || 1); return route.fulfill({ json: { ...physical(n || 1), ...(url.searchParams.get('contents') === '1' ? { contents: stops } : {}) } }); }
      if (url.pathname === '/api/screenplay/paper.pdf') return route.fulfill({ contentType: 'application/pdf', headers: { 'Content-Disposition': 'attachment; filename=synthetic.pdf' }, body: '%PDF-1.4 synthetic fixture' });
      if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: binding });
      return route.fulfill({ status: 404, body: '' }); });
    const pageNumber = n => page.waitForFunction(n => document.querySelector('.physical-paper')?.dataset.pageNumber === String(n), n);
    const line = index => page.locator(`[data-part="body"][data-clip-id="synthetic-${index}"]:visible`).first();
    await page.goto('http://127.0.0.1:5247/__paper');
    if (width === 390) { await page.getByRole('alert').filter({hasText:'Couldn’t load the actor sides.'}).waitFor(); await page.getByRole('button', {name:'Try again', exact:true}).click(); }
    await pageNumber(1);
    if (process.env.PAPER_FAILURE_ONLY) { console.log('Actor sides initial paper failure and retry passed.'); await page.close(); continue; }
    assert.equal(await page.locator('[data-screenplay-root]:visible [aria-current="location"]').count(), 0);
    if (width <= 650) {
      const readable = page.locator('.mobile-paper');
      assert.equal(await readable.isVisible(), true);
      assert.equal(await page.locator('.physical-paper').isVisible(), false);
      assert.ok(await readable.evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 16);
      assert.equal(await readable.getAttribute('data-page-number'), '1');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const castLink = readable.getByRole('link', { name: 'Synthetic cast' });
      assert.equal(await castLink.getAttribute('href'), 'https://example.test/#speaker/76561198000000001');
      assert.equal(await castLink.getAttribute('tabindex'), '0');
      assert.equal(await readable.locator('img.mobile-avatar').count(), 2);
      assert.match(await castLink.locator('../..').locator('img').getAttribute('src'), /76561198000000001\/avatar$/);
      assert.match(await readable.getByRole('link', { name: 'Second cast' }).locator('../..').locator('img').getAttribute('src'), /76561198000000002\/avatar$/);
    }
    await line(237000).hover();
    assert.equal(await line(237000).evaluate(node => node.classList.contains('dialogue-hover')), true);
    assert.match(await page.locator('.physical-page-total').innerText(), /15000/);
    await page.getByRole('button', { name: 'Last page', exact: true }).click(); await pageNumber(15000);
    assert.equal(await page.getByRole('button', { name: 'Next page', exact: true }).isDisabled(), true);
    assert.equal(requests.filter(url => url.pathname === '/api/screenplay/paper').length, width === 390 ? 3 : 2);
    await page.locator('.physical-page-jump input').fill('9123'); await page.locator('.physical-page-jump input').press('Enter'); await pageNumber(9123);
    await page.getByRole('button', { name: 'First page', exact: true }).click(); await pageNumber(1);
    // Contents: beside the page when wide, a disclosure above it when narrow.
    const contents = page.getByRole('navigation', { name: 'Contents', exact: true });
    if (width <= 850) {
      assert.equal(await contents.isVisible(), false);
      await page.locator('details.screenplay-contents-compact > summary').click();
    }
    await contents.waitFor();
    assert.equal(await contents.locator('[aria-current="location"]').innerText().then(text => text.split('\n')[0]), 'cp_synthetic_alpha');
    assert.match(await contents.locator('.contents-date').first().innerText(), /^\d{2} [A-Z]{3} 2026 \d{2}:\d{2}$/);
    assert.equal(await contents.locator('.contents-date').nth(1).innerText(), 'RECORDING TIME UNKNOWN');
    for (const stop of await contents.locator('.contents-stop').all()) {
      const [label, number] = await Promise.all([stop.locator('.contents-label').boundingBox(), stop.locator('.contents-page').boundingBox()]);
      assert.ok(label.x + label.width + 4 <= number.x, 'labels keep clear of their page numbers');
    }
    const hovered = contents.locator('.contents-stop').nth(1); await hovered.hover();
    assert.notEqual(await hovered.evaluate(node => getComputedStyle(node).color), await hovered.evaluate(node => getComputedStyle(node).backgroundColor), 'hovered stops stay legible');
    if (width === 1280) await page.screenshot({ path: join(output, 'contents-1280.png') });
    await contents.getByRole('button', { name: /BLU captures Synthetic Point/ }).click(); await pageNumber(40);
    await page.waitForFunction(() => document.activeElement?.closest('[data-entry-index="237040"]'));
    if (width <= 850) assert.equal(await page.locator('details.screenplay-contents-compact').evaluate(node => node.open), false, 'choosing a stop closes the list');
    else assert.match(await contents.locator('[aria-current="location"]').innerText(), /BLU captures Synthetic Point/);
    if (width === 390) { await page.locator('details.screenplay-contents-compact > summary').click(); await page.screenshot({ path: join(output, 'contents-390.png') }); await page.locator('details.screenplay-contents-compact > summary').click(); }
    await page.getByRole('button', { name: 'First page', exact: true }).click(); await pageNumber(1);
    await page.locator('[data-screenplay-root]:visible').focus(); await page.keyboard.press('PageDown'); await pageNumber(2); await page.keyboard.press('PageUp'); await pageNumber(1);
    await page.getByRole('combobox', { name: 'Selection', exact: true }).selectOption('words');
    await page.locator('[data-word-key="synthetic-237000:0"]:visible').first().focus(); await page.keyboard.press('Space');
    await page.getByRole('button', { name: 'Next page', exact: true }).click(); await pageNumber(2);
    assert.match(await page.locator('.transcript-selection').innerText(), /1 selected word/);
    await page.getByRole('button', { name: 'Add Selection to Cart', exact: true }).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('panopticon.cart.v1') || '[]').some(item => item.kind === 'excerpt' && item.words?.[0]?.clip_id === 'synthetic-237000' && item.scope.sides));
    await line(237002).focus(); await page.keyboard.press('Shift+F10'); await page.getByRole('menuitem', { name: 'Details', exact: true }).click();
    await page.getByRole('complementary', { name: 'Line details', exact: true }).waitFor(); await page.keyboard.press('Escape');
    await page.getByRole('combobox', { name: 'Selection', exact: true }).selectOption('line');
    await line(237002).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('panopticon.cart.v1') || '[]').some(item => item.clip_id === 'synthetic-237002'));
    await page.getByRole('combobox', { name: 'Selection', exact: true }).selectOption('playback');
    await page.getByRole('button', { name: 'First page', exact: true }).click(); await pageNumber(1);
    if (width > 600) await page.getByRole('checkbox', { name: 'Continue', exact: true }).check(); else assert.equal(await page.getByRole('button', { name: 'Continue playback', exact: true }).getAttribute('aria-pressed'), 'true');
    await line(237001).click(); await page.waitForFunction(() => window.audioTest.started.includes('/synthetic-237001.wav'));
    await page.evaluate(() => { const audio = window.audioTest.elements[0]; audio.playbackRate = 16; });
    await page.waitForFunction(() => window.audioTest.started.includes('/synthetic-237002.wav')).catch(async error => { console.log(await page.evaluate(() => ({ started: window.audioTest.started, text: document.body.innerText, audio: window.audioTest.elements.map(a => ({time:a.currentTime,duration:a.duration,ended:a.ended,error:a.error?.message})) }))); console.log(requests.map(url => url.pathname + url.search)); throw error; }); await pageNumber(2);
    assert.equal((await page.evaluate(() => window.audioTest.attempts)).filter(src => src === '/synthetic-237001.wav').length, 1);
    await page.getByRole('button', { name: 'Rewind half a page', exact: true }).click();
    await page.waitForFunction(() => window.audioTest.attempts.at(-1) === '/synthetic-237001.wav');
    await page.getByRole('button', { name: 'Stop playback', exact: true }).click();
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download entire session actor sides PDF', exact: true }).click();
    const download = await downloadEvent; assert.equal(download.suggestedFilename(), 'synthetic.pdf'); await download.delete();
    assert.equal(await page.getByText('PDF download started.', { exact: true }).count(), 0, 'browser owns prepared PDF feedback');
    await page.evaluate(() => window.state.filters = { steamId: '76561198000000001', clipId: 'synthetic-237002' });
    await pageNumber(2); const target = page.locator('[data-clip-id="synthetic-237002"][aria-current="location"]:visible').first(); await target.waitFor();
    assert.equal(await target.evaluate(node => node.classList.contains('reader-target')), true);
    await page.route('**/api/screenplay/paper?**', route => route.fulfill({json:{...physical(1),totalPages:1,totalEntries:0,page:{number:1,elements:[]},entries:[],contents:[]}}));
    await page.evaluate(() => window.state.filters={steamId:'76561198000000001'});
    await page.getByText('No dialogue with these filters.',{exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:/download.*PDF/i}).count(),0);
    await page.screenshot({ path: join(output, `paper-${width}.png`), fullPage: true });
    assert(!requests.some(url => url.pathname === '/api/screenplay'), 'direct paper open never hydrates an unrelated root batch');
    assert.deepEqual(errors, []); assert.equal(requests.filter(url => /document|export/.test(url.pathname)).length, 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)); await page.close();
    console.log(`Bounded physical reader ${width}px: Last/jump, keys, contents stops, cross-page words/cart, line cart, inspector, native Continue, direct PDF and highlighted deep link pass.`);
  }
} finally { await browser?.close(); await server.close(); await rm(scratch, { recursive: true, force: true }); }

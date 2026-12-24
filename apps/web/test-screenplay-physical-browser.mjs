// Optional, synthetic-only acceptance. No product test routes or real API reads.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'vite';
import { testPhysicalController, testPhysicalSides, testPhysicalDemand, testPhysicalOpening, testBlankVoiceController, setReaderChoice } from './test-screenplay-physical-controller.mjs';
const compileOnly = process.argv.includes('--compile-only');
const executablePath = process.env.PHYSICAL_READER_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const output = process.env.PHYSICAL_READER_OUTPUT;
const scratchParent = process.env.PHYSICAL_READER_SCRATCH || join(homedir(), '.local/share/tf2-voice-archive/physical-reader/scratch');
await mkdir(scratchParent, { recursive: true });
const scratch = await mkdtemp(join(scratchParent, 'tf2-physical-'));
const root = new URL('.', import.meta.url).pathname;
function fixture() {
  return Array.from({ length: 18 }, (_, index) => {
    const texts = index === 8 ? ['A'.repeat(6000)] : (index % 2 ? ['Short', 'untimed'] : Array.from({ length: 120 }, (_, i) => `word${i}`));
    return { type: 'voice', line: { clip_id: `synthetic-${index}`, demo_id: 'synthetic-demo', speaker_name: `Synthetic actor ${index}`,
      steam_id: null, transcript: texts.join(' '), recorded_at: '2026-01-02T00:05:00Z', demo_time_ms: index * 1000,
      round_time_ms: null, source_ordinal: index, audio_url: '/synthetic-' + index + '.wav', map: 'cp_MiXeD', words: texts.map((text, i) => ({
        text, word_index: index === 8 ? 37 : i, start_sample: i * 8000, end_sample: (i + 1) * 8000,
        sample_rate: 8000, playable: text !== 'untimed', boundary_status: text === 'untimed' ? 'missing' : 'exact', start_seconds: i })) } };
  });
}
const entries = fixture();
const creditsData = { snapshot: '42', demo_id: 'synthetic-demo', recorded_at: '2026-01-02T00:05:00Z', map: 'cp_MiXeD',
  cast: [{ steam_id: '76561198000000002', name: 'Silent actor', classes: [], has_voice: false },
    { steam_id: '76561198000000000', name: 'Synthetic actor', classes: ['Scout'], has_voice: true }], order_by: 'first_seen' };
const harness = `import { createApp, h, reactive } from 'vue';
import Document from '/src/ScreenplayDocument.vue';
import Reader from '/src/TranscriptReader.vue';
import { screenplayTitle } from '/src/screenplay-credits.ts';
import { selectedFromRange } from '/src/transcript-state.ts';
import '/src/style.css';
window.syntheticEntries = (${fixture.toString()})();
window.rangeKeys = (root, range) => [...new Set(selectedFromRange(root, range))];
const query = new URLSearchParams(location.search);
const denseCast = Array.from({length: 48}, (_, i) => ({ steam_id: String(76561198000000000n + BigInt(i)), name: 'Actor' + i,
  classes: ['Scout', 'Medic'], has_voice: i < 24 }));
const canvas = document.createElement('canvas'); canvas.width = 16; canvas.height = 16;
const context = canvas.getContext('2d'); context.fillStyle = '#923a2d'; context.fillRect(0, 0, 16, 16);
const avatar = canvas.toDataURL('image/jpeg');
const credits = { ...${JSON.stringify(creditsData)}, title: screenplayTitle(${JSON.stringify(creditsData)}),
  cast: query.has('cast-density') ? denseCast : ${JSON.stringify(creditsData.cast)},
  avatars: query.has('cast-density') ? Object.fromEntries(denseCast.map(person => [person.steam_id, avatar])) : {} };
const tableOnly = query.has('table');
const sides = query.has('sides') || query.has('bounded');
if (sides) window.syntheticEntries = window.syntheticEntries.slice(7, 9).map((entry, index) => ({ ...entry, role: index ? 'own' : 'cue', line: { ...entry.line, steam_id: index ? '76561198000000001' : '76561198000000002', context_role: index ? 'featured' : 'cue' } }));
if (query.has('blank')) window.syntheticEntries = window.syntheticEntries.slice(0, 2).map((entry, index) => ({ ...entry, line: { ...entry.line, transcript: index ? '  \t ' : '', words: [] } }));
window.state = reactive({ reader: query.has('reader') || query.has('opening') || query.has('transport') || tableOnly || (sides && !query.has('blank')), mounted: true, selectionMode: false,
  selected: new Set(), fitPage: true, playingClipId: '', highlightClipId: '', currentPage: 1, playbackMode: false, renderTick: 0,
  filters: query.has('opening') ? { demoId: 'synthetic-demo' } : sides ? { steamId: '76561198000000001' } : tableOnly ? { demoId: 'synthetic-demo', view: 'table' } : { demoId: 'synthetic-demo', clipId: 'synthetic-15' }, log: [] });
createApp({ setup() { return () => !window.state.mounted ? h('p', 'Unmounted') : window.state.reader ? h(Reader, {
  ref: component => window.readerComponent = component, 'data-fixture-render': window.state.renderTick, filters: window.state.filters, actorSides: sides, title: sides ? 'Actor sides · Synthetic actor 8' : '',
  onNavigate: value => { window.state.log.push('navigate'); window.state.filters = value; },
}) : h(Document, { entries: window.syntheticEntries, playbackMode: window.state.playbackMode, selected: window.state.selected,
  selectionMode: window.state.selectionMode, fitPage: window.state.fitPage, playingClipId: window.state.playingClipId, highlightClipId: window.state.highlightClipId,
  credits, title: '', actorSides: sides, featuredSteamId: sides ? '76561198000000001' : undefined, snapshot: '42', currentPage: window.state.currentPage,
  'onUpdate:currentPage': value => window.state.currentPage = value,
  onReady: () => window.state.log.push('ready'),
  onAddLine: line => window.state.log.push('add:' + line.clip_id),
  onPlay: line => window.state.log.push('line:' + line.clip_id),
  onPlayWord: (line, word) => window.state.log.push('play:' + line.clip_id + ':' + word.word_index),
  onChoose: (line, word) => { const key = line.clip_id + ':' + word.word_index; window.state.selected.has(key) ? window.state.selected.delete(key) : window.state.selected.add(key); window.state.log.push('choose:' + key); },
}); } }).mount('#app');
if (!tableOnly) {
  const { default: fontUrl } = await import('/src/assets/fonts/NotoSansMono-Regular.ttf?url');
  const { createScreenplayLayout } = await import('/src/screenplay-pdf.ts');
  const font = new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
  window.expected = await createScreenplayLayout(window.syntheticEntries, font, { publicOrigin:"https://papers.example.invalid", title: sides ? 'Actor sides · Synthetic actor 8' : '', credits: sides ? undefined : credits, actorSides: sides, featuredSteamId: sides ? '76561198000000001' : undefined, showEvents: true }, new AbortController().signal);
}
`;
const server = await createServer({ root, cacheDir: join(scratch, 'vite'), optimizeDeps: compileOnly ? { noDiscovery: true, include: [] } : undefined,
  plugins: [{ name: 'physical-reader-synthetic', resolveId(id) { if (id === 'virtual:physical-reader') return '\0physical-reader'; },
    load(id) { if (id === '\0physical-reader') return harness; },
    configureServer(vite) { vite.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith('/__physical-reader')) return next();
      void vite.transformIndexHtml(req.url, '<html><div id="app"></div><script type="module">import "virtual:physical-reader";</script></html>')
        .then(html => { res.setHeader('Content-Type', 'text/html'); res.end(html); });
    }); } }], server: { host: '127.0.0.1', port: 5204, strictPort: true } });
let browser, releasePending = () => {};
const pendingResponses = new Set();
const origin = 'http://127.0.0.1:5204/__physical-reader';
try {
  await server.listen();
  if (compileOnly) {
    assert.ok((await server.transformRequest('virtual:physical-reader'))?.code.includes('ScreenplayDocument.vue'));
    for (const path of ['/src/ScreenplayDocument.vue', '/src/ScreenplayFragment.vue', '/src/TranscriptReader.vue']) assert.ok((await server.transformRequest(path))?.code);
    console.log('Physical reader browser harness compiled. Browser assertions were not run.');
  } else {
    const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
    browser = await chromium.launch({ executablePath, headless: true });
    if (output) { assert.ok(resolve(output) !== resolve(root)); await mkdir(output, { recursive: true }); }
    if (process.argv.includes('--blank-only')) {
      for (const suffix of ['?blank', '?blank&sides']) {
        const page = await browser.newPage();
        await page.goto(origin + suffix);
        await page.waitForFunction(() => window.expected && document.querySelector('.physical-paper'));
        const plan = await page.evaluate(() => window.expected);
        const body = plan.pages.flatMap(sheet => sheet.elements.filter(e => e.kind === 'text' && e.part === 'body').map(e => ({...e, page: sheet.number})));
        assert.equal(body.length, 2);
        for (const item of body) {
          assert.equal(item.text, '(untranscribed)');
          assert.deepEqual(item.words, []);
          await page.evaluate(number => window.state.currentPage = number, item.page);
          const line = page.locator(`[data-entry-index="${item.entryIndex}"][data-part="body"]`);
          await line.click();
          const clip = await line.getAttribute('data-clip-id');
          assert.equal(await page.evaluate(() => window.state.log.at(-1)), `add:${clip}`);
          await page.evaluate(() => window.state.playbackMode = true);
          await line.click();
          assert.equal(await page.evaluate(() => window.state.log.at(-1)), `line:${clip}`);
          await page.evaluate(() => window.state.playbackMode = false);
          assert.equal(await line.locator('[data-word-key]').count(), 0);
        }
        await page.close();
      }
      await testBlankVoiceController(browser, origin, entries, creditsData);
    } else if (process.argv.includes('--controller-only')) {
      await testPhysicalController(browser, origin, entries, creditsData, output);
    } else if (process.argv.includes('--cast-density-only')) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
      await page.goto(origin + '?cast-density');
      await page.waitForFunction(() => window.expected && document.querySelector('.physical-paper'));
      await page.evaluate(() => { window.state.currentPage = 2; });
      await page.waitForFunction(() => document.querySelector('.physical-paper')?.dataset.pageNumber === '2');
      assert.equal(await page.locator('.physical-paper image').count(), 48);
      assert.equal(await page.locator('.physical-paper a').count(), 48);
      assert.equal(await page.locator('.physical-paper text').filter({hasText: 'Actor'}).count(), 48);
      if (output) await page.screenshot({path: join(output, 'cast-density.png'), fullPage: true});
      await page.close();
    } else {
    await testPhysicalOpening(browser, origin, output);
    if (!process.argv.includes('--opening-only')) {
    for (const width of [1280, 390, 320]) {
      const page = await browser.newPage({ viewport: { width, height: 1100 }, hasTouch: true });
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.route('**/api/**', route => route.fulfill({ status: 404, body: '' }));
      await page.goto(origin); await page.waitForFunction(() => window.expected && document.querySelector('.physical-paper'));
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.evaluate(() => document.fonts.check('12px PhysicalScreenplay')), true);
      if (width === 1280) {
        const fittedWidth = (await page.locator('.physical-paper').boundingBox()).width;
        await page.evaluate(() => window.state.fitPage = false);
        await page.waitForFunction(() => !document.querySelector('.physical-sheet').classList.contains('fit-page'));
        assert.ok((await page.locator('.physical-paper').boundingBox()).width > fittedWidth, 'external help preference can restore readable width without a pager dropdown');
        await page.evaluate(() => window.state.fitPage = true);
      }
      assert.ok(await page.evaluate(() => window.state.log.includes('ready')), 'non-preview signed layout emits ready after rendering');
      const plan = await page.evaluate(() => window.expected);
      assert.ok(plan.pages.length > 6);
      let continued = '', speechPages = [];
      for (const sheet of plan.pages) {
        await page.evaluate(number => window.state.currentPage = number, sheet.number);
        await page.waitForFunction(number => document.querySelector('.physical-paper')?.dataset.pageNumber === String(number), sheet.number);
        if (output && width === 1280 && sheet.number <= 2) await page.screenshot({ path: join(output, sheet.number === 1 ? 'physical-cover-1280.png' : 'physical-cast-1280.png'), fullPage: true });
        const actual = await page.locator('.physical-paper text').evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, x: Number(node.getAttribute('x')), y: Number(node.getAttribute('y')), align: node.getAttribute('text-anchor') })));
        assert.deepEqual(actual, sheet.elements.filter(e => e.kind === 'text').map(e => ({ text: e.text, x: e.x, y: e.y + (e.baseline === 'top' ? e.fontSize : 0), align: e.align === 'left' ? 'start' : e.align === 'center' ? 'middle' : 'end' })));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'whole paper scales on narrow screens');
        const pieces = sheet.elements.filter(e => e.kind === 'text' && e.entryIndex === 8 && e.part === 'body');
        if (pieces.length) { speechPages.push(sheet.number); continued += pieces.map(e => e.text).join(''); }
      }
      assert.equal(continued, 'A'.repeat(6000), 'continued speech is rendered once in fragments, never duplicated whole');
      assert.ok(speechPages.length > 1);
      const shortPage = plan.pages.find(sheet => sheet.elements.some(e => e.kind === 'text' && e.entryIndex === 1 && e.part === 'body')).number;
      await page.evaluate(number => window.state.currentPage = number, shortPage);
      const untimed = page.locator('[data-word-key="synthetic-1:1"]'); await untimed.waitFor();
      assert.equal(await untimed.getAttribute('href'), null, 'untimed words never acquire an audio link');
      await untimed.focus(); await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.state.log.at(-1)), 'choose:synthetic-1:1');
      await page.keyboard.press('Home');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.wordKey), 'synthetic-1:0');
      await page.keyboard.press('End');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.wordKey), 'synthetic-1:1');
      await page.locator('.physical-paper').focus(); await page.keyboard.press('Home');
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), '1');
      await page.waitForFunction(() => document.activeElement === document.querySelector('.physical-paper'));
      await page.keyboard.press('PageDown');
      await page.waitForFunction(() => document.querySelector('.physical-paper')?.dataset.pageNumber === '2');
      await page.evaluate(number => window.state.currentPage = number, speechPages[0]);
      const word = page.locator('[data-word-key="synthetic-8:37"]').first(); await word.waitFor();
      await word.hover();
      const hovered = page.locator('[data-clip-id="synthetic-8"][data-part="body"]');
      assert.ok((await hovered.evaluateAll(nodes => nodes.map(node => getComputedStyle(node.querySelector('rect')).fill))).every(fill => fill === 'rgb(243, 229, 186)'), 'hover highlights every body fragment of this clip');
      assert.equal(await page.locator('.dialogue-hover:not([data-clip-id="synthetic-8"])').count(), 0);
      await word.click(); assert.equal(await page.evaluate(() => window.state.log.at(-1)), 'add:synthetic-8');
      await word.focus(); await page.keyboard.press('Enter'); assert.equal(await page.evaluate(() => window.state.log.at(-1)), 'play:synthetic-8:37');
      await page.keyboard.press('Space'); assert.ok(await page.evaluate(() => window.state.selected.has('synthetic-8:37')));
      await page.evaluate(number => window.state.currentPage = number, speechPages[1]);
      assert.ok(await page.locator('[data-word-key="synthetic-8:37"]').first().evaluate(node => node.classList.contains('is-selected')));
      const rangeKeys = await page.locator('.physical-paper').evaluate(svg => {
        const nodes = svg.querySelectorAll('[data-word-key="synthetic-8:37"]');
        const range = document.createRange(); range.setStartBefore(nodes[0]); range.setEndAfter(nodes[nodes.length - 1]);
        getSelection().removeAllRanges(); getSelection().addRange(range);
        return window.rangeKeys(svg, range);
      });
      assert.deepEqual(rangeKeys, ['synthetic-8:37'], 'native range deduplicates repeated split-word IDs');
      await page.evaluate(() => getSelection().removeAllRanges());
      await word.focus(); await page.keyboard.press('Shift+F10');
      await page.getByRole('menuitem', { name: 'Details', exact: true }).click();
      await page.getByRole('complementary', { name: 'Line details' }).waitFor();
      await page.getByRole('button', { name: 'Close details' }).click();
      assert.equal(await word.evaluate(node => document.activeElement === node), true);
      await word.dispatchEvent('pointerdown', { pointerType: 'touch', clientX: 40, clientY: 80, bubbles: true });
      await page.waitForTimeout(650); await word.dispatchEvent('pointerup', { pointerType: 'touch', bubbles: true });
      await page.getByRole('menuitem', { name: 'Details', exact: true }).click(); await page.keyboard.press('Escape');
      await page.evaluate(() => window.state.playbackMode = true);
      assert.equal(await page.locator('[data-word-key]').count(), 0, 'playback mode renders plain fragments');
      await page.locator('[data-clip-id="synthetic-8"][data-part="body"]').first().hover();
      assert.ok((await page.locator('[data-clip-id="synthetic-8"][data-part="body"] > rect').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fill))).every(fill => fill === 'rgb(243, 229, 186)'), 'plain playback retains whole-clip hover');
      await page.locator('[data-clip-id="synthetic-8"][data-part="body"]').first().click();
      assert.equal(await page.evaluate(() => window.state.log.at(-1)), 'line:synthetic-8', 'playback clicks emit play instead of cart');
      const entryControl = page.locator('[data-entry-start="true"][data-entry-key="voice:synthetic-demo:synthetic-8"]');
      await entryControl.focus(); await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.state.log.at(-1)), 'line:synthetic-8');
      await page.keyboard.press('Space');
      assert.equal(await page.evaluate(() => window.state.log.at(-1)), 'line:synthetic-8');
      await page.evaluate(() => { window.state.playingClipId = 'synthetic-17'; });
      await page.waitForFunction(() => document.querySelector('.playing-line[data-clip-id="synthetic-17"]'));
      assert.ok(await page.locator('.playing-line').count() >= 2, 'speaker and whole spoken line turn yellow');
      assert.ok((await page.locator('.playing-line > rect').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fill))).every(fill => fill === 'rgb(255, 228, 92)'));
      await page.evaluate(() => { window.state.playingClipId = 'synthetic-8'; });
      await page.waitForFunction(() => document.querySelector('.playing-line[data-clip-id="synthetic-8"]'));
      // A visible short line must not trigger another scroll on playback changes.
      await page.evaluate(() => { window.state.playingClipId = 'synthetic-17'; });
      await page.waitForFunction(() => document.querySelector('.playing-line[data-clip-id="synthetic-17"]'));
      await page.locator('[data-clip-id="synthetic-17"][data-part="speaker"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await page.evaluate(() => { window.scrollCalls = 0; const original = Element.prototype.scrollIntoView; Element.prototype.scrollIntoView = function(...args) { window.scrollCalls++; return original.apply(this, args); }; window.state.playingClipId = ''; });
      await page.evaluate(() => window.state.playingClipId = 'synthetic-17'); await page.waitForTimeout(80);
      assert.equal(await page.evaluate(() => window.scrollCalls), 0);
      if (output) await page.screenshot({ path: join(output, `physical-${width}.png`), fullPage: true });
      assert.deepEqual(errors, []); await page.close();
    }
    const tablePage = await browser.newPage(); const tableRequests = [];
    tablePage.on('request', request => tableRequests.push(request.url()));
    await tablePage.route('**/api/**', route => route.fulfill({ json: { token: 'signed-synthetic', snapshot: '42',
      scope: { demoId: 'synthetic-demo' }, expires: '', next: null, previous: null,
      lines: entries.slice(0, 2).map(entry => entry.line), entries: entries.slice(0, 2) } }));
    await tablePage.goto(origin + '?table'); await tablePage.locator('table').waitFor();
    assert.ok(tableRequests.every(url => !/screenplay-pdf|jspdf|NotoSansMono/.test(url)), 'table-only sessions never load renderer or Noto font');
    await tablePage.close();
    // Reader integration: located initial fragment, delayed pinned root sequence,
    // unchanged download arguments, cancellation, withdrawal and stale requests.
    const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
    let release, mode = 'normal'; const requests = [];
    async function waitForGate() {
      const deadline = Date.now() + 10_000;
      while (!release) { assert.ok(Date.now() < deadline, 'delayed continuation request arrived'); await page.waitForTimeout(10); }
    }
    const signedPage = (rows, previous = null, next = null) => ({ snapshot: '42', token: 'signed-synthetic', scope: { demoId: 'synthetic-demo' },
      expires: '', lines: [], entries: rows, previous, next });
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: { snapshot: '42', token: url.searchParams.get('token') } });
      requests.push(url);
      if (url.pathname.endsWith('/credits')) return route.fulfill({ json: creditsData });
      if (url.pathname.includes('/avatar')) return route.fulfill({ status: 404, body: '' });
      if (url.pathname !== '/api/screenplay') return route.fulfill({ status: 404, body: '' });
      if (url.searchParams.has('clipId')) return route.fulfill({ json: { ...signedPage([entries[15]], 'previous', 'tail'), located_clip_id: 'synthetic-15', page_index: 4 } });
      if (!url.searchParams.has('token')) return route.fulfill({ json: signedPage(entries.slice(0, 4), null, 'next') });
      assert.equal(url.searchParams.get('token'), 'signed-synthetic');
      if (!url.searchParams.has('cursor')) return route.fulfill({ json: signedPage(entries.slice(0, 4), null, 'next') });
      let unblock;
      try { await new Promise(resolve => { unblock = resolve; pendingResponses.add(resolve); release = resolve; releasePending = resolve; }); }
      finally { pendingResponses.delete(unblock); }
      try { await route.fulfill({ json: { ...signedPage(entries.slice(4), 'previous'), ...(mode === 'mismatch' ? { snapshot: '43' } : {}) } }); } catch { /* deliberately aborted request */ }
    });
    await page.goto(origin + '?reader');
    await page.locator('.physical-paper').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Cancel preparation' }).count(), 0);
    assert.equal(await page.locator('.physical-navigation').count(), 0, 'located fragment has no misleading physical page number before root backfill');
    assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), null);
    await page.locator('[data-clip-id="synthetic-15"]').first().waitFor();
    assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-15').page.located_clip_id), 'synthetic-15');
    assert.equal(await page.locator('.front-sheet').count(), 0, 'old HTML front matter must not duplicate PDF pages');
    assert.equal(await page.getByRole('navigation', { name: 'Transcript pages' }).count(), 0, 'API pagination is table-only');
    assert.ok(requests.some(url => url.searchParams.get('token') === 'signed-synthetic' && !url.searchParams.has('cursor') && !url.searchParams.has('clipId')));
    await page.waitForFunction(() => window.state && document.querySelector('.physical-paper'));
    await waitForGate();
    release();
    await page.waitForFunction(() => window.readerComponent.streamedEntries.length === 18);
    await page.locator('[data-clip-id="synthetic-15"]').first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Download entire screenplay PDF' }).isEnabled(), true);
    assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-15').cursor), 'next');
    assert.equal(await page.evaluate(() => window.readerComponent.streamedEntries.length), 18);
    assert.equal(Number(await page.getByRole('spinbutton', { name: 'Page', exact: true }).getAttribute('max')), await page.evaluate(() => window.expected.pages.length));
    await page.getByRole('spinbutton', { name: 'Page', exact: true }).fill('1');
    await page.getByRole('spinbutton', { name: 'Page', exact: true }).press('Enter');
    await page.locator('.physical-paper text').filter({ hasText: 'STARRING:' }).waitFor();
    await page.getByRole('spinbutton', { name: 'Page', exact: true }).fill('2');
    await page.getByRole('spinbutton', { name: 'Page', exact: true }).press('Enter');
    await page.locator('.physical-paper text').filter({ hasText: 'CAST LIST' }).waitFor();
    const castText = await page.locator('.physical-paper text').allTextContents();
    const heading = castText.indexOf('NON-SPEAKING ROLES');
    assert.ok(heading > castText.findIndex(line => line.startsWith('Synthetic actor')) && heading > 0);
    assert.ok(castText.findIndex(line => line.startsWith('Silent actor')) > heading);
    assert.equal(await page.locator('.physical-paper a[href="https://papers.example.invalid/#speaker/76561198000000000"]').count(), 1);
    // The download component remains the real implementation; inspect its bound
    // props through Vue's public component tree without invoking a download.
    const downloadProps = await page.locator('.pdf-download').evaluate(node => {
      const props = node.__vueParentComponent.props;
      return { token: props.token, snapshot: props.snapshot, showEvents: props.showEvents, title: props.title, actorSides: props.actorSides };
    });
    assert.deepEqual(downloadProps, { token: 'signed-synthetic', snapshot: '42', showEvents: true, title: '', actorSides: false });
    mode = 'mismatch'; release = undefined;
    await page.evaluate(() => window.state.filters = { demoId: 'synthetic-demo', clipId: 'synthetic-15', highlightSteamId: 'synthetic-highlight' });
    await waitForGate(); release();
    await page.getByText('This screenplay is no longer available. Reload it to try again.', { exact: true }).waitFor();
    assert.equal(await page.locator('.physical-paper').count(), 0);
    mode = 'normal'; release = undefined;
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await waitForGate();
    assert.equal(await page.getByRole('button', { name: 'Cancel preparation' }).count(), 0);
    await setReaderChoice(page, 'Transcript format', 'true', 'Table');
    release(); await page.waitForTimeout(100);
    assert.equal(await page.locator('.physical-paper').count(), 0, 'late old scope updates do not resurrect the reader');
    release = undefined;
    await page.evaluate(() => window.state.filters = { demoId: 'synthetic-demo' });
    await waitForGate();
    await page.locator('.physical-paper text').filter({ hasText: 'STARRING:' }).waitFor();
    await page.waitForFunction(() => document.querySelector('.physical-paper')?.dataset.pageNumber === '1');
    assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-15')), undefined, 'source batch map resets with the signed scope');
    // Full preparation is now an explicit user action; a later manual choice
    // wins over the pending Last-page jump when its remaining response arrives.
    await page.getByRole('button', { name: 'Last page', exact: true }).click();
    // The opening is already page 1: an unchanged number input has no change
    // event. Home expresses an actual manual choice and cancels pending Last.
    await page.locator('.physical-paper').focus();
    await page.keyboard.press('Home');
    release();
    await page.waitForFunction(() => Number(document.querySelector('.physical-navigation input')?.max) === window.expected.pages.length);
    assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), '1', 'manual front page choice survives stream completion');
    await page.close();
    await testPhysicalDemand(browser, origin, entries);
    await testPhysicalController(browser, origin, entries, creditsData, output);
    await testPhysicalSides(browser, origin, entries, output);
    }
    }
    console.log('Synthetic physical reader and integrated controller Chrome acceptance passed.');
  }
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  const timeout = setTimeout(() => { console.error('Physical fixture teardown exceeded 10s'); process.exit(1); }, 10_000);
  try { for (const release of pendingResponses) release(); releasePending();
    if (browser?.isConnected()) {
      // Native media contexts can keep Playwright's graceful close pending.
      // Ask installed Chrome to close its browser before releasing the transport.
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.close').catch(() => {});
    }
    await browser?.close(); await server.close(); await rm(scratch, { recursive: true, force: true }); }
  finally { clearTimeout(timeout); }
}

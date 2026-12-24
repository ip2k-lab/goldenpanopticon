// Real controller + native audio. Every API/media byte is synthetic and local.
import assert from 'node:assert/strict';
import { join } from 'node:path';
async function closePage(page) {
  let timer;
  try { await Promise.race([page.close(), new Promise(resolve => { timer = setTimeout(() => { console.error('Physical fixture page teardown exceeded 3s'); resolve(); }, 3000); })]); }
  finally { clearTimeout(timer); }
}
export async function setReaderChoice(page, label, value, previousLabel) {
  const select = page.getByRole('combobox', { name: label, exact: true });
  if (await select.isVisible()) await select.selectOption(value);
  else await page.getByRole('radio', { name: previousLabel, exact: true }).check();
}
async function setReaderToggle(page, label, checked, previousLabel) {
  const button = page.getByRole('button', { name: label, exact: true });
  if (await button.isVisible()) {
    if ((await button.getAttribute('aria-pressed') === 'true') === checked) return false;
    await button.click();
  } else {
    const checkbox = page.getByRole('checkbox', { name: previousLabel, exact: true });
    if (await checkbox.isChecked() === checked) return false;
    await checkbox.setChecked(checked);
  }
  return true;
}
function silence(seconds) {
  const bytes = Buffer.alloc(44 + 16000 * seconds);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40); return bytes;
}
const wav = silence(30);
function serveWav(route) {
  const range = route.request().headers().range;
  if (!range) return route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(wav.length) }, body: wav });
  const match = /^bytes=(\d+)-(\d*)$/.exec(range);
  const start = match ? Number(match[1]) : wav.length;
  const end = match?.[2] ? Math.min(Number(match[2]), wav.length - 1) : wav.length - 1;
  if (start > end || start >= wav.length) return route.fulfill({ status: 416, headers: { 'Content-Range': 'bytes */' + wav.length }, body: '' });
  return route.fulfill({ status: 206, contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${wav.length}`, 'Content-Length': String(end - start + 1) }, body: wav.subarray(start, end + 1) });
}
export async function testPhysicalController(browser, origin, entries, credits, output) {
  for (const width of [1280, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1100 } });
    page.setDefaultTimeout(10_000);
    const stage = name => console.log(`Physical controller ${width}px: ${name}`);
    const errors = [], requests = []; page.on('pageerror', error => errors.push(error.message));
    let mode = 'normal', release;
    const batches = [entries.slice(0, 8), entries.slice(8, 12), entries.slice(12)];
    const batch = index => ({ token: 'signed-synthetic', snapshot: mode === 'snapshot' ? '43' : '42', expires: '2099-01-01',
      scope: { demoId: 'synthetic-demo' }, lines: batches[index].map(entry => entry.line), entries: batches[index],
      previous: index ? String(index - 1) : null, next: index < 2 ? String(index + 1) : null,
      page_index: index, entry_offset: index === 0 ? 0 : index === 1 ? 8 : 12, total_entries: 18 });
    await page.addInitScript(() => {
      localStorage.clear(); localStorage.setItem('panopticon.site-muted', '0');
      window.transportTest = { audio: [], attempts: [], started: [], blockNext: false };
      const NativeAudio = window.Audio;
      window.Audio = function(...args) {
        const audio = new NativeAudio(...args), nativePlay = audio.play.bind(audio);
        window.transportTest.audio.push(audio);
        audio.play = () => { window.transportTest.attempts.push(audio.getAttribute('src')); if (window.transportTest.blockNext) { window.transportTest.blockNext = false; return Promise.reject(new DOMException('Synthetic gesture restriction', 'NotAllowedError')); } return nativePlay(); };
        audio.addEventListener('playing', () => window.transportTest.started.push(audio.getAttribute('src')));
        return audio;
      };
    });
    await page.route('**/synthetic-*.wav*', serveWav);
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: { snapshot: '42', token: url.searchParams.get('token') } });
      requests.push(Object.fromEntries(url.searchParams));
      if (url.pathname.endsWith('/credits')) return route.fulfill({ json: credits });
      if (url.pathname !== '/api/screenplay') return route.fulfill({ status: 404, body: '' });
      if (url.searchParams.has('clipId')) return route.fulfill({ json: { ...batch(2), located_clip_id: 'synthetic-15' } });
      assert.equal(url.searchParams.get('token'), 'signed-synthetic');
      assert.equal(url.searchParams.get('showEvents'), '1');
      const index = Number(url.searchParams.get('cursor') || 0);
      assert.ok(index >= 0 && index < 3, 'only the fixture signed cursors are followed');
      if (mode === 'hold' && index === 1) await new Promise(resolve => release = resolve);
      if (mode === 'withdraw' && index === 1) return route.fulfill({ status: 410, json: { error: 'private synthetic detail' } });
      try { await route.fulfill({ json: batch(index) }); } catch { /* deliberate stop with an ignored abort */ }
    });
    const body = clip => page.locator(`[data-clip-id="synthetic-${clip}"][data-part="body"]`).first();
    const go = async clip => {
      await page.evaluate(id => window.readerComponent.gotoLine('synthetic-' + id), clip);
      await body(clip).waitFor();
    };
    const playing = async clip => {
      await page.waitForFunction(id => {
        const audio = window.transportTest.audio[0];
        return audio && !audio.paused && audio.getAttribute('src') === '/synthetic-' + id + '.wav';
      }, clip);
      await page.evaluate(() => window.transportTest.audio[0].playbackRate = 1);
      await page.getByRole('button', { name: 'Pause playback', exact: true }).waitFor();
      await page.locator(`.playing-line[data-clip-id="synthetic-${clip}"]`).first().waitFor();
    };
    const finish = async () => {
      await page.waitForFunction(() => window.transportTest.audio[0]?.readyState >= 1);
      await page.evaluate(() => window.transportTest.audio[0].playbackRate = 16);
    };
    const attempts = () => page.evaluate(() => window.transportTest.attempts.length);
    const stop = () => page.getByRole('button', { name: 'Stop playback', exact: true }).click();
    try {
      stage('open'); await page.goto(origin + '?transport');
      await page.waitForFunction(() => window.expected && window.readerComponent?.streamedEntries.length === 18 &&
        Number(document.querySelector('.physical-navigation input')?.max) === window.expected.pages.length);
      const href = page.url(), initialReads = requests.filter(request => !request.token).length;
      await page.evaluate(() => window.originalReaderElement = document.querySelector('.transcript-reader'));
      const selection = page.getByRole('combobox', { name: 'Selection', exact: true });
      if (await selection.isVisible()) assert.equal(await selection.inputValue(), 'playback');
      else assert.equal(await page.getByRole('radio', { name: 'Playback', exact: true }).isChecked(), true);
      assert.equal(await page.locator('[data-word-key]').count(), 0);
      // A backfilled clip is outside the initial located batch. Passing that
      // initial batch to play() must fail the controller's exact membership check.
      stage('goto7'); await go(7); await body(7).click(); await playing(7); stage('played7');
      const rewindExpected = await page.evaluate(() => {
        const fragments = window.expected.pages.flatMap((sheet, p) => sheet.elements
          .filter(e => e.kind === 'text' && e.part === 'body' && e.entryIndex !== null)
          .map(e => ({ index: e.entryIndex, page: sheet.number, pos: p * 648 + e.y })));
        const currentPage = Number(document.querySelector('.physical-paper').dataset.pageNumber);
        const active = fragments.find(f => f.index === 7 && f.page === currentPage);
        const previous = fragments.filter(f => f.index < 7 && f.pos < active.pos);
        return previous.filter(f => f.pos <= active.pos - 324).at(-1) ?? previous[0];
      });
      await page.getByRole('button', { name: 'Rewind half a page', exact: true }).click();
      await playing(rewindExpected.index);
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), String(rewindExpected.page));
      await page.getByRole('button', { name: 'Pause playback', exact: true }).click();
      await page.getByRole('button', { name: 'Rewind half a page', exact: true }).click();
      assert.equal(await page.evaluate(() => window.transportTest.audio[0].paused), true, 'rewinding preserves pause');
      await go(7); await body(7).click(); await playing(7);
      await page.getByRole('button', { name: 'Mute audio', exact: true }).click();
      assert.equal(await page.evaluate(() => window.transportTest.audio[0].muted), true);
      await page.getByRole('button', { name: 'Unmute audio', exact: true }).click();
      assert.equal(await page.evaluate(() => window.transportTest.audio[0].muted), false);
      assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-7').page.page_index), 0);
      await page.getByRole('button', { name: 'Mute audio', exact: true }).click();
      await setReaderToggle(page, 'Continue playback', true, 'Continue');
      const boundaryReads = requests.filter(request => request.cursor === '1').length;
      await finish(); await playing(8); stage('continued8');
      assert.equal(await page.evaluate(() => window.transportTest.audio[0].muted && localStorage.getItem('panopticon.site-muted') === '1'), true, 'global mute survives API continuation');
      assert.ok(requests.filter(request => request.cursor === '1').length > boundaryReads, 'transport revalidates the next API batch');
      assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-8').cursor), '1');
      assert.equal(await page.evaluate(() => window.readerComponent.streamedEntries.length), 18);
      const continuedPages = await page.evaluate(() => window.expected.pages.filter(sheet => sheet.elements.some(element => element.kind === 'text' && element.entryIndex === 8 && element.part === 'body')).map(sheet => sheet.number));
      assert.ok(continuedPages.length > 1);
      const continuation = continuedPages[1];
      await page.getByRole('spinbutton', { name: 'Page', exact: true }).fill(String(continuation));
      await page.getByRole('spinbutton', { name: 'Page', exact: true }).press('Enter');
      await playing(8);
      await body(8).hover();
      assert.ok((await page.locator('.playing-line > rect').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fill))).every(fill => fill === 'rgb(255, 228, 92)'), 'yellow whole-line playback overrides paragraph hover');
      await page.getByRole('button', { name: 'Pause playback', exact: true }).click();
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), String(continuation), 'pause keeps the current continued page');
      await page.getByRole('button', { name: 'Play', exact: true }).click(); await playing(8);
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), String(continuation), 'resume retains a page already containing the line');
      await finish(); await playing(9);
      stage('First'); await page.getByRole('button', { name: 'Play from first voice in this scope', exact: true }).click(); await playing(0); stage('playedFirst');
      assert.equal(await page.evaluate(() => window.transportTest.audio[0].muted), true, 'First retains global mute');
      const firstPage = await page.evaluate(() => window.expected.pages.find(sheet => sheet.elements.some(element => element.kind === 'text' && element.entryIndex === 0 && element.part === 'body')).number);
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), String(firstPage));
      assert.equal(await page.evaluate(() => window.transportTest.audio.length), 1, 'one native element survives First and API/physical boundaries');
      assert.equal(await page.evaluate(() => document.querySelector('.transcript-reader') === window.originalReaderElement), true);
      assert.equal(requests.filter(request => !request.token).length, initialReads, 'physical playback never reloads the unsigned scope');
      assert.equal(await page.evaluate(() => window.state.log.includes('navigate')), false); assert.equal(page.url(), href);
      if (output) await page.screenshot({ path: join(output, `physical-controller-playing-${width}.png`), fullPage: true });
      const beforeHidden = await attempts();
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange')); delete document.hidden;
      });
      assert.equal(await page.evaluate(() => window.transportTest.audio[0].paused), true);
      await page.waitForTimeout(350); assert.equal(await attempts(), beforeHidden);
      await page.getByRole('button', { name: 'Play', exact: true }).click(); await playing(0);
      await stop();
      // Real reader selection/cart paths, after controller playback, still use
      // original IDs and the original signed snapshot.
      await setReaderChoice(page, 'Selection', 'words', 'Words');
      const word = page.locator('[data-word-key="synthetic-0:0"]'); await word.focus(); await page.keyboard.press('Space');
      await page.keyboard.press('Enter');
      const native = page.locator('.line-player audio');
      await page.waitForFunction(() => !document.querySelector('.line-player audio').paused);
      assert.equal(await native.evaluate(audio => audio.muted), true);
      await native.evaluate(audio => audio.muted = false);
      await page.waitForFunction(() => localStorage.getItem('panopticon.site-muted') === '0');
      await native.evaluate(audio => audio.muted = true);
      await page.waitForFunction(() => localStorage.getItem('panopticon.site-muted') === '1');
      await page.getByRole('button', { name: 'Add Selection to Cart', exact: true }).click();
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('panopticon.cart.v1') || '[]').some(item => item.kind === 'excerpt' && item.snapshot === '42' && item.words[0].clip_id === 'synthetic-0'));
      await setReaderChoice(page, 'Selection', 'line', 'Line'); await body(0).click();
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('panopticon.cart.v1') || '[]').some(item => item.clip_id === 'synthetic-0' && item.snapshot === '42'));
      await setReaderChoice(page, 'Selection', 'playback', 'Playback');
      await go(7); await body(7).click(); await playing(7);
      await page.evaluate(() => window.transportTest.blockNext = true); await finish();
      await page.getByText('Press Play to continue audio.', { exact: true }).waitFor();
      assert.equal(await page.locator('.playing-line').count(), 0);
      await page.getByRole('button', { name: 'Play', exact: true }).click(); await playing(8); await stop();
      stage('policy and snapshot failures');
      for (const failure of ['withdraw', 'snapshot']) {
        await go(7); await body(7).click(); await playing(7); mode = failure;
        const before = await attempts(); await finish();
        await page.getByText('This screenplay is no longer available. Reload it to try again.', { exact: true }).waitFor();
        assert.equal(await page.locator('.physical-paper').count(), 0, 'invalid signed continuation clears document and cast');
        assert.equal(await attempts(), before, 'failed signed continuation never plays another line');
        assert.equal(await page.evaluate(() => window.transportTest.audio[0].paused), true);
        assert.equal(await page.getByText('private synthetic detail').count(), 0); mode = 'normal';
        await page.getByRole('button', { name: 'Try again', exact: true }).click();
        await page.locator('.physical-paper').waitFor();
      }
      stage('Stop with delayed reply'); await go(7); await body(7).click(); await playing(7); mode = 'hold'; release = undefined;
      await finish();
      const deadline = Date.now() + 10_000;
      while (!release) { assert.ok(Date.now() < deadline, 'controller continuation reached the delayed response'); await page.waitForTimeout(10); }
      await stop(); const before = await attempts(); release(); mode = 'normal'; await page.waitForTimeout(400);
      assert.equal(await attempts(), before, 'a late response after Stop cannot restart audio');
      assert.equal(await page.evaluate(() => window.readerComponent.streamedEntries.length), 18);
      stage('Table boundary');
      // Table playback retains its API batch navigation independently of paper.
      await page.evaluate(() => window.state.filters = { demoId: 'synthetic-demo', token: 'signed-synthetic', cursor: '0', view: 'table' });
      await page.locator('tr[data-clip-id="synthetic-7"] td.voice-dialogue').click();
      await page.waitForFunction(() => !window.transportTest.audio[0].paused && window.transportTest.audio[0].getAttribute('src') === '/synthetic-7.wav');
      await finish();
      await page.locator('tr[data-clip-id="synthetic-8"]').waitFor();
      await page.waitForFunction(() => !window.transportTest.audio[0].paused && window.transportTest.audio[0].getAttribute('src') === '/synthetic-8.wav');
      assert.equal(await page.locator('.physical-paper').count(), 0);
      assert.equal(await page.evaluate(() => window.transportTest.audio.length), 1);
      await page.getByRole('navigation', { name: 'Transcript pages', exact: true }).waitFor();
      stage('muted remount'); await page.evaluate(() => window.state.mounted = false);
      await page.getByText('Unmounted', { exact: true }).waitFor();
      await page.evaluate(() => { window.state.filters = { demoId: 'synthetic-demo', clipId: 'synthetic-15' }; window.state.mounted = true; });
      await page.waitForFunction(() => window.readerComponent?.streamedEntries.length === 18 && document.querySelector('[data-clip-id="synthetic-15"]'));
      await body(15).click();
      await page.waitForFunction(() => window.transportTest.audio[1] && !window.transportTest.audio[1].paused);
      assert.equal(await page.evaluate(() => window.transportTest.audio[1].muted && localStorage.getItem('panopticon.site-muted') === '1'), true, 'global mute survives a reader remount');
      assert.equal(await page.evaluate(() => window.transportTest.audio.length), 2, 'remount creates one replacement transport element');
      assert.deepEqual(errors, []);
    } catch (error) {
      const diagnostic = await page.evaluate(() => { const audio = window.transportTest.audio[0]; return { attempts: window.transportTest.attempts, page: document.querySelector('.physical-paper')?.dataset.pageNumber, message: document.querySelector('.playback-message')?.textContent, audio: audio && { src: audio.getAttribute('src'), time: audio.currentTime, duration: audio.duration, ended: audio.ended, paused: audio.paused, seeking: audio.seeking, rate: audio.playbackRate, ready: audio.readyState, error: audio.error?.code } }; }).catch(() => 'page unavailable');
      console.error(`Physical controller ${width}px failure`, diagnostic, 'API cursors', requests.map(request => request.cursor));
      throw error;
    } finally { mode = 'normal'; release?.(); await closePage(page); }
  }
}

export async function testBlankVoiceController(browser, origin, entries, credits) {
  const rows = entries.slice(0, 2).map((entry, index) => ({ ...entry,
    line: { ...entry.line, transcript: index ? '  \t ' : '', words: [] } }));
  const page = await browser.newPage({ viewport: { width: 390, height: 1100 } });
  await page.addInitScript(() => {
    localStorage.clear(); localStorage.setItem('panopticon.site-muted', '1');
    window.blankAudio = [];
    const NativeAudio = window.Audio;
    window.Audio = function(...args) { const audio = new NativeAudio(...args); window.blankAudio.push(audio); return audio; };
  });
  await page.route('**/synthetic-*.wav*', serveWav);
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: { snapshot: '42', token: url.searchParams.get('token') } });
    if (url.pathname.endsWith('/credits')) return route.fulfill({ json: credits });
    if (url.pathname !== '/api/screenplay') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ json: { token: 'signed-synthetic', snapshot: '42', expires: '2099-01-01', scope: { demoId: 'synthetic-demo' },
      previous: null, next: null, page_index: 0, entry_offset: 0, total_entries: 2, entries: rows, lines: rows.map(row => row.line) } });
  });
  try {
    await page.goto(origin + '?opening&blank');
    await page.waitForFunction(() => window.readerComponent?.streamedEntries.length === 2 && document.querySelector('.physical-paper'));
    await page.evaluate(() => window.readerComponent.gotoLine('synthetic-0'));
    const body = page.locator('[data-clip-id="synthetic-0"][data-part="body"]');
    await body.waitFor();
    await setReaderChoice(page, 'Selection', 'playback', 'Playback');
    await body.click();
    await page.getByRole('button', { name: 'Pause playback', exact: true }).waitFor();
    await page.waitForFunction(() => window.blankAudio.some(audio => !audio.paused && audio.getAttribute('src') === '/synthetic-0.wav'));
    await page.getByRole('button', { name: 'Stop playback', exact: true }).click();
    await setReaderChoice(page, 'Selection', 'line', 'Line');
    await body.click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('panopticon.cart.v1') || '[]').some(item => item.clip_id === 'synthetic-0' && item.snapshot === '42'));
    assert.equal(await body.locator('[data-word-key]').count(), 0);
  } finally { await closePage(page); }
}

export async function testPhysicalSides(browser, origin, entries, output) {
  const rows = entries.slice(7, 9).map((entry, index) => ({ ...entry, role: index ? 'own' : 'cue',
    line: { ...entry.line, steam_id: index ? '76561198000000001' : '76561198000000002', context_role: index ? 'featured' : 'cue' } }));
  for (const width of [1280, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1100 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('panopticon.site-muted', '1'));
    await page.route('**/synthetic-*.wav*', serveWav);
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: { snapshot: '42', token: url.searchParams.get('token') } });
      if (url.pathname !== '/api/screenplay') return route.fulfill({ status: 404, body: '' });
      assert.equal(url.searchParams.get('steamId'), '76561198000000001');
      return route.fulfill({ json: { token: 'signed-sides', snapshot: '42', expires: '2099-01-01', scope: { steamId: '76561198000000001', sides: true },
        previous: null, next: null, page_index: 0, entries: rows, lines: rows.map(entry => entry.line) } });
    });
    try {
      await page.goto(origin + '?sides');
      await page.waitForFunction(() => window.expected && window.readerComponent?.streamedEntries.length === 2 && document.querySelector('.physical-paper'));
      const text = await page.evaluate(() => window.expected.pages.flatMap(sheet => sheet.elements.filter(element => element.kind === 'text').map(element => element.text)));
      assert.equal(text.filter(value => value.startsWith('ACTOR SIDES')).length, 1, 'the shared actor role heading appears once');
      assert.ok(text.some(value => value.includes('SYNTHETIC ACTOR 8')));
      assert.ok(text.every(value => !/Preceding cue|Featured actor/i.test(value)), 'repeated role captions stay absent');
      assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-7').page.entries[0].role), 'cue', 'authentic preceding dialogue is retained');
      assert.equal(await page.evaluate(() => window.readerComponent.sourcePageForClip('synthetic-8').page.scope.steamId), '76561198000000001');
      await page.evaluate(() => window.readerComponent.gotoLine('synthetic-7'));
      await page.locator('[data-clip-id="synthetic-7"][data-part="body"]').waitFor();
      await page.evaluate(() => window.readerComponent.gotoLine('synthetic-8'));
      await setReaderChoice(page, 'Selection', 'words', 'Words');
      const word = page.locator('[data-word-key="synthetic-8:37"]').first(); await word.hover();
      const backgrounds = () => page.locator('[data-clip-id="synthetic-8"][data-part="body"] > rect').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fill));
      assert.ok((await backgrounds()).every(fill => fill === 'rgb(243, 229, 186)'));
      assert.equal(await page.locator('.dialogue-hover:not([data-clip-id="synthetic-8"])').count(), 0);
      await word.focus(); await page.keyboard.press('Space');
      assert.ok(await word.evaluate(node => node.classList.contains('is-selected')));
      await setReaderChoice(page, 'Selection', 'playback', 'Playback');
      const body = page.locator('[data-clip-id="synthetic-8"][data-part="body"]').first(); await body.hover();
      assert.ok((await backgrounds()).every(fill => fill === 'rgb(243, 229, 186)'));
      await body.click(); await page.getByRole('button', { name: 'Pause playback', exact: true }).waitFor();
      await page.locator('.playing-line[data-clip-id="synthetic-8"]').first().waitFor();
      await page.waitForFunction(() => { const rects = [...document.querySelectorAll('[data-clip-id="synthetic-8"][data-part="body"] > rect')]; return rects.length > 0 && rects.every(rect => getComputedStyle(rect).fill === 'rgb(255, 228, 92)'); });
      assert.ok((await backgrounds()).every(fill => fill === 'rgb(255, 228, 92)'));
      assert.equal(await page.locator('[data-word-key]').count(), 0);
      if (output) await page.screenshot({ path: join(output, `physical-actor-sides-${width}.png`), fullPage: true });
      assert.deepEqual(errors, []);
    } finally { await closePage(page); }
  }
}

/** Count actual Chrome-dispatched API calls, before any user demand. */
export async function testPhysicalDemand(browser, origin, entries) {
  const page = await browser.newPage({ viewport: { width: 390, height: 1100 } });
  page.setDefaultTimeout(10_000);
  let releaseReply;
  const requests = [], errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: { snapshot: '42', token: url.searchParams.get('token') } });
    if (url.pathname !== '/api/screenplay') return route.fulfill({ status: 404, body: '' });
    const index = Number(url.searchParams.get('cursor') || 0); requests.push(index);
    if (index === 3) await new Promise(resolve => releaseReply = resolve);
    assert.ok(index >= 0 && index < 100);
    if (index) assert.equal(url.searchParams.get('token'), 'signed-bounded');
    const rows = Array.from({ length: 10 }, (_, offset) => ({ type: 'voice', line: { ...entries[0].line,
      clip_id: 'bounded-' + (index * 10 + offset), speaker_name: 'Synthetic actor', words: [], transcript: 'Bounded dialogue ' + (index * 10 + offset) } }));
    return route.fulfill({ json: { token: 'signed-bounded', snapshot: '42', expires: '2099-01-01',
      scope: { steamId: '76561198000000001', sides: true }, previous: index ? String(index - 1) : null,
      next: index < 99 ? String(index + 1) : null, page_index: index, entries: rows, lines: rows.map(entry => entry.line) } });
  });
  try {
    console.log('Physical demand: open 100 signed batches × 10 entries');
    await page.goto(origin + '?bounded');
    await page.waitForFunction(() => window.readerComponent?.streamedEntries.length === 20 && document.querySelector('.physical-paper'));
    await page.waitForTimeout(1000);
    assert.equal(requests.length, 2, 'initial profile read is capped at two API batches');
    for (let i = 0; i < 20; i++) { await page.evaluate(() => window.state.renderTick++); await page.waitForTimeout(10); }
    await page.waitForTimeout(200);
    assert.equal(requests.length, 2, '20 stable UI rerenders cannot grant more demand');
    console.log('Physical demand: initial=2; after 1s + 20 UI rerenders=2');
    await page.getByRole('button', { name: 'Next page', exact: true }).click();
    await page.waitForFunction(() => window.readerComponent.streamedEntries.length === 30);
    await page.waitForTimeout(300); assert.equal(requests.length, 3, 'Next asks for exactly one more API batch');
    console.log('Physical demand: after explicit Next=3');
    await page.getByRole('button', { name: 'Next page', exact: true }).click();
    const deadline = Date.now() + 10_000;
    while (!releaseReply) { assert.ok(Date.now() < deadline, 'pending Next reached the delayed batch'); await page.waitForTimeout(10); }
    await page.locator('.physical-paper').focus(); await page.keyboard.press('Home');
    releaseReply();
    await page.waitForFunction(() => window.readerComponent.streamedEntries.length === 40);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), '1', 'Home cancels a pending forward turn while its batch is loading');
    assert.equal(requests.length, 4);
    console.log('Physical demand: Next/Home pending-navigation regression passed at 4 requests');
    await page.getByRole('button', { name: 'Last page', exact: true }).click();
    await page.waitForFunction(() => window.readerComponent.streamedEntries.length === 1000 && !document.querySelector('.physical-preparation [role="status"]'));
    await page.waitForFunction(() => {
      const input = document.querySelector('.physical-navigation input');
      return input && input.value === input.max;
    });
    assert.equal(requests.length, 100, 'Last explicitly completes the bounded signed scope');
    console.log('Physical demand: after explicit Last=100; final physical sheet selected');
    assert.deepEqual(errors, []);
  } finally { releaseReply?.(); await closePage(page); }
}


export async function testPhysicalOpening(browser, origin, output) {
  for (const delayed of ['credits', 'batch', 'retry']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1100 } });
    page.setDefaultTimeout(10_000);
    let release, creditsReads = 0, batchReads = 0;
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const rows = Array.from({ length: 273 }, (_, index) => ({ type: 'voice', line: {
      clip_id: 'opening-' + index, demo_id: 'synthetic-demo', steam_id: null,
      speaker_name: 'Synthetic actor', transcript: 'Opening dialogue ' + index,
      recorded_at: '2026-01-02T00:05:00Z', demo_time_ms: index * 1000,
      source_ordinal: index, map: 'pl_synthetic', audio_url: '/synthetic.wav', words: [],
    } }));
    const waitGate = async () => { while (!release) await page.waitForTimeout(10); if (delayed !== 'batch') { await page.getByText('Loading screenplay…', { exact: true }).waitFor(); assert.equal(await page.locator('.physical-paper').count(), 0, 'no false numbered dialogue sheet before signed front matter'); } else await page.waitForFunction(() => !!document.querySelector('.physical-paper')); };
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/screenplay/validate') return route.fulfill({ json: { snapshot: '42', token: url.searchParams.get('token') } });
      if (url.pathname.endsWith('/credits')) {
        creditsReads++;
        if (delayed === 'credits' || (delayed === 'retry' && creditsReads === 1)) await new Promise(resolve => release = resolve);
        if (delayed === 'retry' && creditsReads === 1) return route.fulfill({ status: 500, body: '' });
        return route.fulfill({ json: { snapshot: '42', demo_id: 'synthetic-demo', recorded_at: '2026-01-02T00:05:00Z', map: 'pl_synthetic', cast: [], order_by: 'first_seen' } }).catch(() => {});
      }
      if (url.pathname !== '/api/screenplay') return route.fulfill({ status: 404, body: '' });
      batchReads++;
      const index = Number(url.searchParams.get('cursor') || 0);
      if (delayed === 'batch' && index === 1) await new Promise(resolve => release = resolve);
      const entries = rows.slice(index * 100, (index + 1) * 100);
      return route.fulfill({ json: { snapshot: '42', token: 'signed-synthetic', scope: { demoId: 'synthetic-demo' }, expires: '2099-01-01',
        entries, lines: entries.map(entry => entry.line), previous: index ? String(index - 1) : null, next: index < 2 ? String(index + 1) : null, page_index: index } }).catch(() => {});
    });
    const assertCover = async () => {
      await page.locator('.physical-paper text').filter({ hasText: 'STARRING:' }).waitFor();
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), '1', 'an unanchored reader opens and remains on its cover');
      assert.equal(await page.locator('[data-part="body"]').count(), 0);
    };
    try {
      await page.goto(origin + '?opening'); await waitGate();
      if (delayed === 'batch') await assertCover();
      release(); release = undefined;
      if (delayed === 'retry') {
        await page.getByText('Couldn’t load the title and cast.', { exact: true }).waitFor();
        assert.equal(await page.locator('.physical-paper').count(), 0, 'failed front matter never falls back to differently numbered dialogue pages');
        await page.getByRole('button', { name: 'Retry title and cast', exact: true }).click();
      }
      await assertCover(); await page.waitForTimeout(150); await assertCover();
      assert.equal(creditsReads, delayed === 'retry' ? 2 : 1); assert.ok(batchReads >= 2 && batchReads <= 3, 'opening reads only the finite signed demo sequence while preserving the cover');
      for (const checked of (delayed === 'retry' ? [] : [false, true])) {
        if (!await setReaderToggle(page, 'Player events', checked, 'Player Events')) continue;
        await waitGate();
        if (delayed === 'batch') await assertCover();
        release(); release = undefined;
        await assertCover(); await page.waitForTimeout(150); await assertCover();
      }
      await page.setViewportSize({ width: 1280, height: 850 });
      const fitted = await page.locator('.physical-paper').boundingBox();
      assert.ok(fitted.height <= 690.5, 'Fit page keeps the entire Letter sheet within the viewport allowance');
      assert.ok(Math.abs(fitted.width / fitted.height - 612 / 792) < .001, 'viewport fit preserves PDF paper proportions');
      if (output) await page.screenshot({ path: join(output, `physical-opening-${delayed}-fit.png`), fullPage: false });
      assert.equal(await page.getByRole('combobox', { name: 'Page size', exact: true }).count(), 0, 'sizing preference does not crowd the pager');
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 850 });
        const geometry = await page.locator('.physical-navigation').evaluate(nav => {
          const bounds = nav.getBoundingClientRect();
          return { width: bounds.width, scrollWidth: nav.scrollWidth, centers: [...nav.children].map(child => { const box = child.getBoundingClientRect(); return box.top + box.height / 2; }) };
        });
        assert.ok(geometry.scrollWidth <= geometry.width + 1, 'compact pager fits narrow screens without horizontal overflow');
        assert.ok(Math.max(...geometry.centers) - Math.min(...geometry.centers) < 3, 'all pager controls stay on one line');
        if (output && delayed === 'credits') await page.screenshot({ path: join(output, `compact-pager-${width}.png`), fullPage: false });
      }
      if (output) await page.screenshot({ path: join(output, `physical-opening-${delayed}.png`), fullPage: true });
      await page.getByRole('button', { name: 'Next page', exact: true }).click();
      assert.equal(await page.locator('.physical-paper').getAttribute('data-page-number'), '2', 'explicit navigation can leave the cover');
      await page.getByRole('button', { name: 'First page', exact: true }).click();
      await assertCover();
      assert.deepEqual(errors, []);
      console.log(`Physical opening: delayed ${delayed}, 273 lines, first open and Events toggle preserve cover; explicit Next turns page`);
    } finally { release?.(); await closePage(page); }
  }
}

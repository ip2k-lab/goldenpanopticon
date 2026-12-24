import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve('dist');
const wav = Buffer.alloc(4844);
wav.write('RIFF'); wav.writeUInt32LE(4836, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4800, 40);
const line = { clip_id: 'synthetic', demo_id: 'synthetic-demo', steam_id: '76561197960265729', speaker_name: 'Synthetic actor', transcript: 'Synthetic hello', recorded_at: null, demo_time_ms: 0, round_time_ms: null };

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = resolve(root, '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(root + '/')) throw Error();
    res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[extname(file)] || 'application/octet-stream');
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = process.env.TEST_BASE_URL || `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : { channel: 'chrome' });
try {
  for (const width of [1440, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [], cloudCalls = [];
    let status = 503, snapshot = 1;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (url.pathname === '/api/search') return route.fulfill({ json: { clips: [line], count: 1, snapshot: String(snapshot), token: 'synthetic-token', next: null, expires: '2099-01-01T00:00:00Z' } });
      if (url.pathname === '/api/players') return route.fulfill({ json: { players: [{ steamid: '76561197960265729', name: 'Synthetic actor', clip_count: 2 }], snapshot: '1', next: false } });
      if (url.pathname.endsWith('/avatar')) return route.fulfill({ status: 404 });
      if (url.pathname === '/api/clips/synthetic/audio') return route.fulfill({ contentType: 'audio/wav', body: wav });
      if (url.pathname === '/api/cloud') {
        cloudCalls.push(url.search);
        return route.fulfill({ status, json: status === 200 ? { words: [{ token: 'hello', count: 2 }], totalTokens: 2, distinctTokens: 1 } : { error: 'PRIVATE_DATABASE_DIAGNOSTIC' } });
      }
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto(base + '/?q=hello#archive-search');
    await page.getByRole('button', { name: 'Play or pause clip by Synthetic actor', exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('.line-player audio')].some(a => a.readyState >= 2));
    await page.getByText('Explore recorded words', { exact: true }).click();
    const controls = page.locator('#word-cloud-controls');
    await controls.getByLabel('Cloud scope').selectOption('demo');
    await controls.getByLabel('Demo ID', { exact: true }).fill('synthetic-demo');
    const cloud = page.locator('.word-cloud');
    await cloud.getByText('Couldn’t load recorded words.', { exact: true }).waitFor();
    assert.ok(!(await cloud.innerText()).includes('PRIVATE_DATABASE_DIAGNOSTIC'));
    status = 200;
    await cloud.getByRole('button', { name: 'Try again', exact: true }).focus();
    assert.equal(await cloud.getByRole('button', { name: 'Try again', exact: true }).evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), true, 'keyboard retry stays visible above the sticky player');
    await page.keyboard.press('Enter');
    await cloud.locator('.cloud-total').waitFor();
    assert.equal(cloudCalls[0], cloudCalls[1], 'retry preserves the selected scope and snapshot');
    assert.equal(await controls.getByLabel('Demo ID', { exact: true }).inputValue(), 'synthetic-demo');
    status = 409;
    await controls.getByLabel('Demo ID', { exact: true }).fill('another-demo');
    await cloud.getByText('These word results are out of date.', { exact: true }).waitFor();
    assert.equal(await cloud.locator('.frequency-link').count(), 0, 'expired words cannot be selected');
    snapshot = 2; status = 200;
    await cloud.getByRole('button', { name: 'Refresh results', exact: true }).click();
    await cloud.locator('.cloud-total').waitFor();
    assert.equal(new URLSearchParams(cloudCalls.at(-1)).get('snapshot'), '2', 'refresh obtains a new search snapshot');
    await cloud.getByRole('button', { name: /hello/ }).click();
    await page.waitForFunction(() => document.querySelector('#query').value === '"hello"');
    await page.goto(base + '/#players');
    await page.getByRole('table', { name: 'Players', exact: true }).waitFor();
    const bounds = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, headerRight: [...document.querySelectorAll('.player-directory th')].at(-1).getBoundingClientRect().right }));
    assert.ok(bounds.scroll <= bounds.width && bounds.headerRight <= bounds.width, JSON.stringify(bounds));
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Chrome ${width}px: safe word failure, keyboard retry, fresh snapshot and Players reflow PASS`);
  }
} finally {
  await browser.close();
  await new Promise(r => server.close(r));
}

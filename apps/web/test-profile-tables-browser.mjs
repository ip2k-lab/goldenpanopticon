// Run with installed Google Chrome: node test-profile-tables-browser.mjs
// Optional: CHROME_EXECUTABLE=/path/to/google-chrome PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { actorId, stamp, profileFixture, lines } from './test/profile-tables-fixture.mjs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = await createServer({ root: new URL('.', import.meta.url).pathname,
  server: { host: '127.0.0.1', port: 5195, strictPort: true, watch: null } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch(process.env.CHROME_EXECUTABLE
    ? { executablePath: process.env.CHROME_EXECUTABLE, headless: true }
    : { channel: 'chrome', headless: true });
  for (const width of [1280, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: 'America/Los_Angeles', locale: 'en-US' });
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    // All API traffic is synthetic, including unrelated mounted profile sections.
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/@fs/')) return route.fallback(); // Vite source modules under apps/api/ also match **/api/**
      if (url.pathname === `/api/speakers/${actorId}`) {
        requests.push(Object.fromEntries(url.searchParams));
        return route.fulfill({ json: profileFixture(Number(url.searchParams.get('offset')), Number(url.searchParams.get('aliasOffset'))) });
      }
      if (url.pathname.endsWith('/words')) return route.fulfill({ json: { words: [], token: 'synthetic' } });
      if (url.pathname.endsWith('/voice') || url.pathname === '/api/screenplay') return route.fulfill({ json: {
        lines, entries: lines.map(line => ({ type: 'voice', line })), snapshot: '1', token: 'synthetic',
        next: null, previous: null, scope: Object.fromEntries(url.searchParams),
      } });
      return route.fulfill({ status: 404, json: {} });
    });
    await page.route('https://**', route => route.abort());
    await page.route('**/telemetry.json', route => route.fulfill({ json: {} }));
    await page.goto(`http://127.0.0.1:5195/#speaker/${actorId}`);
    const sessions = page.getByRole('table', { name: 'Starring In', exact: true });
    const aliases = page.getByRole('table', { name: 'Aliases', exact: true });
    await aliases.waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.deepEqual(await sessions.getByRole('columnheader').allTextContents(), ['Time', 'Map', 'Lines', 'Full Session']);
    assert.deepEqual(await aliases.getByRole('columnheader').allTextContents(), ['Alias', 'Sessions', 'Recordings']);
    assert.deepEqual(await aliases.getByRole('rowheader').allTextContents(), profileFixture().aliases.map(a => a.name));
    const time = sessions.locator('time');
    assert.equal(await time.getAttribute('datetime'), stamp);
    const local = await page.evaluate(stamp => ({
      full: new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' }).format(new Date(stamp)),
      text: new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }).format(new Date(stamp)),
    }), stamp);
    assert.equal(await time.textContent(), local.text);
    assert.equal(await time.getAttribute('aria-label'), local.full);
    const link = sessions.getByRole('link').first();
    assert.equal(await link.getAttribute('href'), `#speaker/${actorId}?demoId=synthetic-demo`);
    const fullLink = sessions.getByRole('link', { name: /^Full session, / }).first();
    assert.equal(await fullLink.textContent(), 'Full Session');
    assert.equal(await fullLink.getAttribute('href'), profileFixture().sessions[0].transcript_href);
    assert.equal(await sessions.locator('tr[aria-current="true"]').count(), 1, 'the newest session is the selected row');
    assert.equal(await link.getAttribute('aria-label'), `${profileFixture().sessions[0].map}, ${local.full}, session synthetic-demo`);
    await link.focus();
    assert.equal(await link.evaluate(el => el === document.activeElement), true);
    await sessions.getByText('Recording time unknown', { exact: true }).waitFor();
    for (const [table, label] of [[sessions, 'Starring In pages'], [aliases, 'Alias pages']]) {
      const pager = page.getByRole('navigation', { name: label });
      const box = await table.boundingBox();
      assert.ok((await pager.boundingBox()).y >= box.y + box.height);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const sessionPager = page.getByRole('navigation', { name: 'Starring In pages' });
    const aliasPager = page.getByRole('navigation', { name: 'Alias pages' });
    await aliasPager.getByRole('button', { name: 'Next page' }).click();
    await aliases.getByText('No aliases found.').waitFor();
    assert.deepEqual(requests.at(-1), { offset: '0', aliasOffset: '25', snapshot: '1' });
    await sessionPager.getByRole('button', { name: 'Next page' }).click();
    await sessions.getByText('No sessions found.').waitFor();
    assert.deepEqual(requests.at(-1), { offset: '50', aliasOffset: '25', snapshot: '1' });
    await sessionPager.getByRole('button', { name: 'Previous', exact: true }).click();
    await link.waitFor();
    await aliasPager.getByRole('button', { name: 'Previous', exact: true }).click();
    await aliases.getByRole('rowheader').first().waitFor();
    assert.deepEqual(requests.at(-1), { offset: '0', aliasOffset: '0', snapshot: '1' });
    await fullLink.click();
    await page.waitForFunction(() => location.hash.startsWith('#transcript?'));
    assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('demoId'), 'synthetic-demo');
    assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('highlightSteamId'), actorId);
    assert.deepEqual(errors, []);
    console.log(`Installed Chrome ${width}px: semantic profile tables, local times, Full Session column, session-sides links, wrapping and independent snapshot pagers passed`);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}

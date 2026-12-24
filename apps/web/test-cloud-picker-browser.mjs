import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  const ids = ['76561198000000001', '76561198000000002'];
  const lookups = [], clouds = [];
  await page.route('**/telemetry.json', route => route.fulfill({ json: {} }));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/search') return route.fulfill({ json: {
      count: 0, clips: [], token: 'fixture', next: null, expires: '2099-01-01T00:00:00Z', bytes: 0, snapshot: '7',
    } });
    if (url.pathname === '/api/mememelder/speakers') {
      lookups.push(url.searchParams);
      return route.fulfill({ json: { snapshot: '7', speakers: ids.map(steamid => ({ steamid, name: 'Shared Handle', clip_count: 1 })) } });
    }
    if (url.pathname === '/api/cloud') {
      clouds.push(url.searchParams.get('value'));
      return route.fulfill({ json: { totalTokens: 0, distinctTokens: 0, words: [] } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('http://127.0.0.1:5197/?q=fixture');
  await page.getByText('Explore recorded words').click();
  const input = page.getByLabel('Filter by player name or SteamID64');
  await input.fill('hare');
  const match = page.getByRole('button', { name: `Shared Handle · ${ids[1]}` });
  await match.waitFor();
  assert.equal(lookups.at(-1).get('q'), 'hare');
  assert.equal(lookups.at(-1).get('purpose'), 'cloud');
  assert.equal(lookups.at(-1).get('snapshot'), '7');
  await match.focus();
  await page.keyboard.press('Enter');
  await page.getByText(`Selected SteamID64: ${ids[1]}`).waitFor();
  assert.equal(await input.inputValue(), 'Shared Handle');
  await page.waitForFunction(id => document.querySelector('.word-cloud') && id, ids[1]);
  assert.equal(clouds.at(-1), ids[1]);
  await input.fill('');
  assert.equal(await page.locator('.word-cloud').count(), 0);
  await input.fill(ids[0]);
  await page.getByText(`Selected SteamID64: ${ids[0]}`).waitFor();
  await page.waitForFunction(() => !!document.querySelector('.word-cloud'));
  assert.equal(clouds.at(-1), ids[0]);
  console.log('Cloud picker partial lookup, duplicate identities, keyboard selection, clear and numeric ID passed');
} finally { await browser.close(); }

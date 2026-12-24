import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const id = '76561197960265729';
  const profile = {
    steam_id: id, first_seen: { name: 'Test speaker', steam_id: id },
    clip_count: 1, session_count: 1, alias_count: 0,
    aliases: [], sessions: [], next_offset: null,
  };
  let cloudStatus = 503;
  let occurrenceStatus = 200;
  let lastCursor;
  await page.route('**/telemetry.json', route => route.fulfill({ json: {} }));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/speakers/' + id) return route.fulfill({ json: profile });
    if (url.pathname.endsWith('/words')) {
      return route.fulfill({ status: cloudStatus, json: { token: 'fresh', words: [{ token: 'medic', count: 1 }] } });
    }
    if (url.pathname.endsWith('/occurrences')) {
      lastCursor = url.searchParams.get('cursor');
      assert.equal(url.searchParams.get('token'), 'fresh');
      return route.fulfill({ status: occurrenceStatus, json: {
        token: 'fresh', snapshot: '1', occurrences: [], next: lastCursor ? null : 'next-group',
      } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  const url = new URL('/', process.env.PORTAL_ORIGIN || 'http://127.0.0.1:5197');
  url.hash = 'speaker/' + id;
  await page.goto(url.href);
  const section = page.getByRole('region', { name: 'Most-spoken words' });
  await section.getByText('Couldn’t load spoken words.').waitFor();
  cloudStatus = 200;
  await section.getByRole('button', { name: 'Try again' }).click();
  const word = section.getByRole('button', { name: 'medic, 1 occurrence; Show spoken instances' });
  await word.click();
  const more = section.getByRole('button', { name: 'Continue search' });
  await more.waitFor();
  occurrenceStatus = 503;
  await more.click();
  await section.getByText('Couldn’t load instances of “medic”.').waitFor();
  assert.equal(await more.isVisible(), true);
  assert.equal(await word.getAttribute('aria-pressed'), 'true');
  occurrenceStatus = 200;
  await section.getByRole('button', { name: 'Try again' }).click();
  await section.getByText('No more matches.').waitFor();
  assert.equal(lastCursor, 'next-group');
  for (const status of [403, 404, 409, 410]) {
    occurrenceStatus = status;
    await word.click();
    await section.getByText('These results are out of date.').waitFor();
    assert.equal(await word.count(), 0);
    assert.equal(await section.locator('.speaker-occurrences').count(), 0);
    await section.getByRole('button', { name: 'Refresh words' }).click();
    await word.waitFor();
  }
  console.log('Chrome verified word-cloud retry, scan continuation, exact cursor recovery and stale page clearing');
} finally {
  await browser.close();
}

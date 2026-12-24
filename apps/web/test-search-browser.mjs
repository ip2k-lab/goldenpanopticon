import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.SEARCH_TEST_ORIGIN || 'http://127.0.0.1:5197';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ timezoneId: 'America/Los_Angeles' });
  page.setDefaultTimeout(10000);
  let status = 200;
  let pickerRequests = 0;
  let lastRequest;
  let expireSessions = false;
  // Home Lines asks for newest first once; later pages carry the order in the signed token.
  const homeOrders = [];
  await page.route('**/telemetry.json', route => route.fulfill({ json: {} }));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/mememelder/speakers') {
      pickerRequests++;
      return route.fulfill({ json: { speakers: [] } });
    }
    if (url.pathname === '/api/players') {
      const players = !url.searchParams.get('q') || ['fixture', '76561198000000001'].includes(url.searchParams.get('q')) ?
        [{ steamid: '76561198000000001', name: 'Fixture player', clip_count: 2 }] : [];
      return route.fulfill({ json: { players, snapshot: '1', next: false } });
    }
    if (url.pathname === '/api/sessions' && expireSessions && url.searchParams.has('token')) {
      expireSessions = false;
      return route.fulfill({ status: 410, json: {} });
    }
    if (url.pathname === '/api/sessions') return route.fulfill({ json: {
      sessions: [{ demo_id: 'fixture', map: 'cp_fixture', recorded_at: '2026-11-15T07:00:00Z' }],
      page: 0, total: 1, next: false, token: 'session-token'
    } });
    if (url.pathname === '/api/screenplay') {
      assert.equal(url.searchParams.get('demoId'), 'fixture');
      return route.fulfill({ json: { lines: [], snapshot: '1', token: 'fixture', scope: { demoId: 'fixture' } } });
    }
    if (url.pathname !== '/api/search') return route.fulfill({ json: {} });
    lastRequest = url.searchParams;
    if (status !== 200) return route.fulfill({ status, json: { error: 'private-diagnostic' } });
    const second = lastRequest.get('cursor') === 'second';
    const clip = {
      clip_id: second ? 'two' : 'one', speaker_name: 'Test player', steam_id: '76561198000000001',
      transcript: second ? 'Second page recording' : 'First page recording',
      map: 'cp_fixture', demo_id: 'fixture', demo_time_ms: 55000, recorded_at_basis: 'source.session_at_listing', recorded_at: second ? null : '2026-11-14T23:30:00-08:00',
      round_time_ms: null, duration_ms: 1000, identity_state: 'unresolved', quality: 'synthetic',
    };
    if (lastRequest.get('limit') === '50') {
      const start = Number(lastRequest.get('cursor') || 0);
      assert([0, 50, 100].includes(start));
      if (start) assert.equal(lastRequest.get('token'), 'fixture-token');
      homeOrders.push([lastRequest.has('token'), lastRequest.get('order')]);
      // Served newest first: one minute apart, and the last three have no recorded time.
      return route.fulfill({ json: {
        count: 123, clips: Array.from({length: Math.min(50, 123 - start)}, (_, i) => ({
          ...clip, clip_id: 'home-' + (start + i), transcript: 'Synthetic line ' + (start + i),
          recorded_at: start + i < 120 ? new Date(Date.parse(clip.recorded_at) - (start + i) * 60000).toISOString() : null,
        })), token: 'fixture-token', next: start + 50 < 123 ? String(start + 50) : null,
        expires: '2099-01-01T00:00:00Z', bytes: 0, snapshot: '1',
      } });
    }
    return route.fulfill({ json: {
      count: 101, clips: [clip], token: 'fixture-token', next: second ? null : 'second',
      expires: '2099-01-01T00:00:00Z', bytes: 0, snapshot: '1',
    } });
  });

  status = 503;
  await page.goto(origin);
  const directory = page.getByRole('heading', { name: 'Select a Session' });
  await directory.waitFor();
  await page.getByText('Couldn’t load recordings.').waitFor();
  status = 200;
  await page.getByRole('button', { name: 'Try again' }).click();
  const homeTable = page.locator('#result-lines');
  await homeTable.waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1280, 820, 390]) {
    await page.setViewportSize({width, height: 800});
    const layout = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const header = rect('.site-header'), art = rect('.header-team'), cart = rect('.cart-hud');
      const lineCount = selector => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector(selector));
        return range.getClientRects().length;
      };
      return { height: header.height, footGap: art.width ? header.bottom - art.bottom : null,
        cartGap: header.bottom - cart.bottom, cartRightGap: header.right - cart.right,
        timeLines: lineCount('.clock-cell time'), speakerLines: lineCount('.speaker-cell .speaker-name'),
        pageWidth: document.documentElement.scrollWidth };
    });
    assert.ok(layout.height <= 113 && layout.cartGap <= 4 && layout.cartRightGap <= 16);
    if (layout.footGap !== null) assert.ok(layout.footGap >= 0 && layout.footGap <= 2);
    assert.deepEqual([layout.timeLines,layout.speakerLines,layout.pageWidth], [1,1,width]);
  }
  await page.setViewportSize({width:1280,height:800});
  assert((await directory.boundingBox()).y < (await homeTable.boundingBox()).y);
  await homeTable.getByRole('columnheader', {name:'Time (estimated spoken local time)'}).waitFor();
  assert.equal(await homeTable.locator('time').first().innerText(), new Intl.DateTimeFormat('en-US', {timeZone:'America/Los_Angeles',year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'}).format(new Date('2026-11-15T07:30:55Z')));
  assert.match(await homeTable.locator('.clock-cell a').first().getAttribute('title'), /0:55/);
  assert.equal(await page.locator('#archive-search').count(), 0);
  const dates = page.locator('.session-filters');
  await dates.getByLabel('From').fill('2026-11-14');
  await dates.getByLabel('Through (local)', { exact: true }).fill('2026-11-15');
  const filteredLines = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/api/search' && url.searchParams.get('from') === '2026-11-14T08:00:00.000Z'
      && url.searchParams.get('to') === '2026-11-16T08:00:00.000Z';
  });
  await dates.getByRole('button', { name:'Filter' }).click();
  await filteredLines;
  await homeTable.waitFor();
  const paging = page.getByRole('navigation', {name:'Results pages'});
  await paging.getByRole('button', {name:'Next page'}).click();
  await homeTable.getByText('Synthetic line 50', {exact:true}).waitFor();
  await paging.getByRole('button', {name:'Previous'}).click();
  await homeTable.getByText('Synthetic line 0', {exact:true}).waitFor();
  const homeIds = () => homeTable.locator('tbody tr.playable-recording .recording-dialogue').allTextContents();
  const homeTimes = () => homeTable.locator('tbody tr.playable-recording .clock-cell').evaluateAll(
    cells => cells.map(cell => cell.querySelector('time')?.getAttribute('datetime') ?? null));
  const firstHome = await homeIds();
  const firstTimes = await homeTimes();
  assert.equal(firstHome.length, 50);
  assert.equal(lastRequest.get('limit'), '50');
  await paging.getByRole('button', {name:'Next page'}).click();
  await homeTable.getByText('Synthetic line 50', {exact:true}).waitFor();
  const secondHome = await homeIds();
  const secondTimes = await homeTimes();
  await paging.getByRole('button', {name:'Next page'}).click();
  await homeTable.getByText('Synthetic line 100', {exact:true}).waitFor();
  const thirdHome = await homeIds();
  const thirdTimes = await homeTimes();
  assert.equal(thirdHome.length, 23);
  assert.equal(await paging.getByRole('button', {name:'Next page'}).isDisabled(), true);
  assert.deepEqual([...firstHome, ...secondHome, ...thirdHome], Array.from({length:123}, (_, i) => 'Synthetic line ' + i));
  // Newest first across all three pages, with unknown times last.
  const times = [...firstTimes, ...secondTimes, ...thirdTimes];
  assert.equal(times.length, 123);
  assert.deepEqual(times.slice(120), [null, null, null]);
  const known = times.slice(0, 120).map(t => Date.parse(t));
  assert.ok(known.every((t, i) => Number.isFinite(t) && (i === 0 || t < known[i - 1])), 'home lines are newest first');
  assert.ok(homeOrders.length >= 3);
  for (const [paged, order] of homeOrders) assert.equal(order, paged ? null : 'newest');
  for (const expected of [secondHome, firstHome]) {
    await paging.getByRole('button', {name:'Previous'}).click();
    await homeTable.getByText(expected[0], {exact:true}).waitFor();
    assert.deepEqual(await homeIds(), expected);
    assert.equal(lastRequest.get('limit'), '50');
  }
  const toolsHome = page.getByRole('navigation', {name:'Archive tools'});
  const linesLink = toolsHome.getByRole('link', {name:'Lines', exact:true});
  const signedHome = new URL(page.url()).hash;
  assert.match(signedHome, /token=session-token/);
  await linesLink.focus();
  await linesLink.press('Enter');
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  assert.match(page.url(), /#lines\?/);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('from'), '2026-11-14T08:00:00.000Z');
  await linesLink.click();
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  await page.reload();
  await homeTable.getByText('Synthetic line 0', {exact:true}).waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  assert.equal(lastRequest.get('from'), '2026-11-14T08:00:00.000Z');
  await toolsHome.getByRole('link', {name:'Sessions', exact:true}).click();
  await page.waitForURL(url => url.hash.startsWith('#sessions?'));
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('token'), 'session-token');
  await linesLink.click();
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  const link = page.locator('.session-directory a[href*="demoId"]').first();
  await link.click();
  await page.getByRole('document', { name: 'Demo screenplay' }).waitFor();
  await linesLink.click();
  await homeTable.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  await page.goBack();
  await page.getByRole('document', {name:'Demo screenplay'}).waitFor();
  await page.goForward();
  await homeTable.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  await page.goto(origin + '/#speaker/76561198000000001');
  await linesLink.click();
  await homeTable.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'lines');
  expireSessions = true;
  await page.goto(origin + '/#lines?from=2026-11-14T08%3A00%3A00.000Z&to=2026-11-16T08%3A00%3A00.000Z&token=expired&page=2');
  await page.getByText('The session list expired or changed. Showing the latest sessions.').waitFor();
  await homeTable.waitFor();
  assert.match(page.url(), /#lines\?/);
  assert.match(page.url(), /token=session-token/);
  assert.equal(lastRequest.get('from'), '2026-11-14T08:00:00.000Z');
  await toolsHome.getByRole('link', { name: 'Search', exact: true }).click();
  assert.equal(await toolsHome.locator('[aria-current=page]').textContent(), 'Search');
  await page.locator('#archive-search').waitFor();
  await page.goBack();
  await directory.waitFor();
  await page.goto(origin + '/#screenplay');
  await page.locator('.session-directory a[href*="demoId"]').first().waitFor();
  assert.match(page.url(), /#sessions/);
  await page.goto(origin + '/?q=recording');
  const nav = page.getByRole('navigation', { name: 'Results pages' });
  const first = page.locator('.words-cell').filter({ hasText: 'First page recording' });
  const second = page.locator('.words-cell').filter({ hasText: 'Second page recording' });
  await first.waitFor();
  for (const forward of [true, false]) {
    const button = nav.getByRole('button', { name: forward ? 'Next page' : 'Previous' });
    status = 503;
    await button.click();
    await page.getByText('Couldn’t load recordings.', { exact: true }).waitFor();
    assert.equal(await (forward ? first : second).isVisible(), true);
    assert.equal(await nav.getByText('1 / 101', {exact:true}).count(),1);
    assert.equal(await nav.getByRole('button', {name:'Previous'}).isDisabled(),forward);
    assert.equal(await page.getByText('private-diagnostic').count(), 0);
    status = 200;
    await page.getByRole('button', { name: 'Try again' }).click();
    await (forward ? second : first).waitFor();
    assert.equal(lastRequest.get('cursor'), forward ? 'second' : '');
    await page.waitForFunction(() => document.activeElement?.id === 'result-lines');
  }
  for (const expired of [409, 410]) {
    status = expired;
    await nav.getByRole('button', { name: 'Next page' }).click();
    await page.getByText('These results are out of date.', { exact: true }).waitFor();
    assert.equal(await first.count(), 0);
    status = 200;
    await page.getByRole('button', { name: 'Refresh results' }).click();
    await first.waitFor();
    assert.equal(lastRequest.get('q'), 'recording');
    assert.equal(lastRequest.has('token'), false);
    assert.equal(await nav.getByRole('button', { name: 'Previous' }).isDisabled(), true);
  }
  const archivedUrl = origin + '/?q=recording&roundFrom=90500&roundTo=125000';
  await page.goto(archivedUrl);
  await first.waitFor();
  const from = page.getByLabel('Round time from (m:ss)');
  const before = page.getByLabel('Round time before (m:ss)');
  assert.equal(await from.inputValue(), '1:30.500');
  assert.equal(await before.inputValue(), '2:05');
  assert.equal(lastRequest.get('roundFrom'), '90500');
  await from.fill('0:60');
  assert.equal(await from.evaluate(input => input.validity.patternMismatch), true);
  await from.fill('0:00');
  await before.fill('3:02.05');
  const searched = page.waitForResponse(res => new URL(res.url()).pathname === '/api/search');
  const searchSubmit = page.getByRole('button', { name: 'Search archive', exact: true });
  assert.equal((await searchSubmit.textContent()).trim(), '');
  assert.equal(await searchSubmit.locator('svg[aria-hidden=true]').count(), 1);
  assert.equal(await searchSubmit.getAttribute('type'), 'submit');
  await before.press('Enter');
  await searched;
  await page.waitForURL(url => url.searchParams.get('roundTo') === '182050');
  assert.equal(lastRequest.get('roundFrom'), '0');
  assert.equal(lastRequest.get('roundTo'), '182050');
  await page.reload();
  await first.waitFor();
  assert.equal(await before.inputValue(), '3:02.050');
  const cleared = page.waitForResponse(res => new URL(res.url()).pathname === '/api/search');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await cleared;
  await page.waitForURL(url => url.search === '?q=recording');
  assert.equal(lastRequest.get('q'), 'recording');
  assert.equal(lastRequest.has('roundFrom') || lastRequest.has('roundTo'), false);
  assert.equal(await page.locator('#query').evaluate(el => el === document.activeElement), true);
  await page.setViewportSize({ width: 390, height: 650 });
  await page.goto(origin + '/#archive-search');
  await first.waitFor();
  const tools = page.getByRole('navigation', {name:'Archive tools'});
  assert.deepEqual(await tools.locator('a').evaluateAll(links => links.map(a => a.textContent || a.getAttribute('aria-label'))), ['Sessions', 'Lines', 'Search', 'Players', 'Mememelder', 'GitHub repository', 'Community guide (PDF, opens in a new tab)']);
  assert.equal(await page.locator('#remix-speaker').count(), 0);
  assert.equal(pickerRequests, 0);
  const row = page.locator('#result-lines tbody tr').first();
  await row.getByRole('button', {name:'Recording details'}).click();
  assert.equal(await page.locator('.line-player audio').getAttribute('src'), null);
  const details = page.locator('.expanded-recording');
  for (const [label, view] of [['Show in Screenplay','screenplay'], ['Chronology','table']]) {
    const fragment = await details.getByRole('link', {name:label}).getAttribute('href');
    assert.equal(fragment, '#transcript?demoId=fixture&clipId=one&view='+view);
  }
  assert.equal(await details.getByRole('link', {name:'Speaker Words'}).getAttribute('href'), '#words/76561198000000001');
  await row.locator('.recording-dialogue').click();
  assert.match(await page.locator('.line-player audio').getAttribute('src'), /clips\/one\/audio/);
  await tools.getByRole('link', {name:'Players'}).click();
  const playerFilter = page.getByLabel('Filter by player name or SteamID64');
  await playerFilter.fill('absent');
  await page.getByText('No matching players.').waitFor();
  for (const query of ['fixture','76561198000000001']) {
    const found = page.waitForResponse(r => new URL(r.url()).pathname === '/api/players' && new URL(r.url()).searchParams.get('q') === query);
    await playerFilter.fill(query); await found;
    await page.getByRole('link', {name:'Fixture player'}).waitFor();
  }
  await tools.getByRole('link', {name:'Mememelder'}).click();
  await page.locator('#remix-speaker').waitFor();
  assert.equal(await page.locator('#result-lines').count(), 0);
  assert.equal(await tools.locator('[aria-current=page]').textContent(), 'Mememelder');
  await tools.getByRole('link', {name:'Sessions'}).click();
  await homeTable.waitFor();
  assert.equal(await page.locator('#remix-speaker').count(), 0);
  console.log('Chrome verified retry, cursor recovery, round-time links, precision and filter reset');
} finally {
  await browser.close();
}

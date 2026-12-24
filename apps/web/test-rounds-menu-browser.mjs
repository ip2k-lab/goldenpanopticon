// Local browser test of the toolbar's "Rounds and captures" menu, with the demo viewer closed and open.
// Serves the built web app (`npm run build` first) with a synthetic API and a stub /watch/ page that speaks
// protocol v1. Synthetic data only; no archive, network or external request.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve('dist'), shots = process.env.ROUNDS_SCREENSHOTS;
const DEMO = 'ab'.repeat(32), A = (76561197960265728n + 987654321n).toString();
const expires = new Date(Date.now() + 3_600_000).toISOString();
const NAME = 'Rounds and captures';

// 48 stops, 25 s apart from 100 s, each followed 5 s later by a 3 s line; 8 stops to a sheet.
// Line 15 (the last on sheet 2) lasts into stop 16 (the first on sheet 3). Stop 20 has no demo time.
const STOPS = 48, PER_SHEET = 16, stopTime = s => 100 + 25 * s, sheetOf = entry => Math.floor(entry / PER_SHEET) + 1;
const labels = r => [`Round ${r} begins`, 'BLU captures the first synthetic point', 'BLU captures the second, rather longer named, synthetic control point', `Round ${r} ends`];
const kinds = ['teamplay_round_start', 'teamplay_point_captured', 'teamplay_point_captured', 'teamplay_round_win'];
const base = { demo_id: DEMO, recorded_at: null, round_time_ms: null, map: 'test_map' };
const entries = Array.from({ length: STOPS }, (_, s) => [
  { type: 'event', event: { ...base, event_id: `event-${s}`, kind: kinds[s % 4], round_number: Math.floor(s / 4) + 1, source_ordinal: 2 * s, demo_time_ms: s === 20 ? null : stopTime(s) * 1000 } },
  { type: 'voice', line: { ...base, clip_id: `clip-${s}`, speaker_name: 'Speaker One', steam_id: A, transcript: `synthetic line ${s}`, words: [], source_ordinal: 2 * s + 1,
    demo_time_ms: (stopTime(s) + 5) * 1000, duration_ms: s === 15 ? 30_000 : 3000, audio_url: `/api/clips/clip-${s}/audio?token=tok` } },
]).flat();
const stops = Array.from({ length: STOPS }, (_, s) => ({ kind: s % 4 === 0 || s % 4 === 3 ? 'round' : 'capture', label: labels(Math.floor(s / 4) + 1)[s % 4], pageNumber: sheetOf(2 * s), entryIndex: 2 * s }));
const map = (label, entryIndex = 0) => ({ kind: 'map', label, recordedAt: null, pageNumber: sheetOf(entryIndex), entryIndex });
const books = { one: [map('test_map'), ...stops], many: [map('test_map'), ...stops.slice(0, 20), map('other_map', 40), ...stops.slice(20)], none: [map('test_map')] };
let book = 'one', paperGate, documentGate, extraEntry = false;
// A day's book is streamed: its first batch has one map, the rest adds another.
const DAY = { day: '2026-01-02' };
const dayEntries = entries.map((entry, i) => { const key = entry.type === 'event' ? 'event' : 'line'; return i < 40 ? entry : { ...entry, [key]: { ...entry[key], map: 'other_map' } }; });
let streaming = false;
const totalPages = sheetOf(entries.length - 1);
const paper = (number, contents, scope) => {
  const indexes = entries.map((_, i) => i).filter(i => sheetOf(i) === number);
  const text = (index, value, x, part, y) => ({ kind: 'text', text: value, x, y, fontSize: 12, baseline: 'alphabetic', align: 'left', part, entryIndex: index, words: [] });
  return { token: 'tok', snapshot: 'snap', expires, scope, showEvents: true, publicationId: 'publication', policyRevision: 'policy', totalPages, totalEntries: entries.length,
    ...(contents && { contents: books[book] }), entries: indexes.map(index => ({ index, entry: entries[index] })),
    page: { number, castAvatars: [], elements: indexes.flatMap((index, row) => entries[index].type === 'event'
      ? [text(index, stops[index / 2].label.toUpperCase(), 108, 'body', 100 + row * 39)]
      : [text(index, 'SPEAKER ONE', 266.4, 'speaker', 92 + row * 39), text(index, entries[index].line.transcript, 180, 'body', 106 + row * 39)]) } };
};

const viewer = `<!doctype html><html><body><script>
const q = new URLSearchParams(location.search);
const v = window.viewer = { demo: q.get('demo'), phase: 'idle', t: 0, playing: false, applied: null, follow: null, cause: 'clock', received: [], delay: 80, pct: 10 };
function send() {
  parent.postMessage({ v: 1, type: 'state', demo: v.phase === 'idle' ? null : v.demo, phase: v.phase, ...(v.phase === 'loading' ? { pct: v.pct } : {}), t: v.t, playing: v.playing, rate: 1, duration: 3000,
    follow: v.follow, followOk: !!v.follow, audio: 'on', applied: v.applied, cause: v.cause }, location.origin);
  v.cause = 'clock';
}
function apply(cmd) {
  if ('t' in cmd) v.t = cmd.t;
  if ('play' in cmd) v.playing = !!cmd.play;
  if ('follow' in cmd) v.follow = cmd.follow ?? null;
  v.applied = cmd.id; v.cause = 'cmd'; send();
}
addEventListener('message', event => {
  if (event.source !== parent || event.origin !== location.origin || event.data?.v !== 1) return;
  const cmd = event.data; v.received.push(cmd);
  if (cmd.type === 'load') { v.phase = 'loading'; v.pct = 50; send(); setTimeout(() => { v.phase = 'ready'; apply(cmd); }, 100); }
  else if (cmd.type === 'seek') setTimeout(() => apply(cmd), v.delay);
  else if (cmd.type === 'play' || cmd.type === 'pause') { v.playing = cmd.type === 'play'; v.applied = cmd.id; v.cause = 'cmd'; send(); }
  else if (cmd.type === 'follow') { v.follow = cmd.steamId64; v.applied = cmd.id; send(); }
});
v.user = change => { Object.assign(v, change, { cause: 'user' }); send(); };
setTimeout(() => { v.phase = 'loading'; send(); }, 30);
let last = performance.now();
setInterval(() => { const now = performance.now(); if (v.playing) v.t += (now - last) / 1000; last = now; if (v.phase === 'ready') send(); }, 100);
</script></body></html>`;

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const json = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/watch/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(viewer); return; }
  if (u.pathname === `/api/demos/${DEMO}`) return json({ id: DEMO, name: 'synthetic.dem', map: 'test_map', recorded_at: null, watchable: true, url: `https://demos.example.test/${DEMO}.dem`, bytes: 1 });
  if (u.pathname === '/api/sessions') return json({ sessions: [], total: 0, page: 0, next: false, token: 'session', watch_link: true });
  if (u.pathname === '/api/screenplay/document') {
    await documentGate;
    if (streaming) return json({ token: 'tok', snapshot: 'snap', showEvents: u.searchParams.get('showEvents') === '1', scope: DAY, expires, entries: dayEntries, total_entries: dayEntries.length });
    const sent = extraEntry ? [entries[1], ...entries] : entries;
    return json({ token: 'tok', snapshot: 'snap', showEvents: u.searchParams.get('showEvents') === '1', scope: { demoId: DEMO }, expires, entries: sent, total_entries: sent.length });
  }
  if (u.pathname === '/api/screenplay/paper') {
    await paperGate;
    const clip = u.searchParams.get('clip_id');
    const number = clip ? sheetOf(2 * Number(clip.split('-')[1]) + 1) : u.searchParams.get('page') === 'last' ? totalPages : Number(u.searchParams.get('page') ?? 1);
    const steamId = u.searchParams.get('steamId');
    return json(paper(number, u.searchParams.get('contents') === '1', { demoId: DEMO, ...(steamId && { steamId, sides: true }) }));
  }
  if (u.pathname === '/api/screenplay' && u.searchParams.has('day')) return json({ token: 'tok', snapshot: 'snap', expires, scope: DAY, next: 'more', previous: null, lines: [], entries: dayEntries.slice(0, 32), total_entries: dayEntries.length });
  if (u.pathname === '/api/screenplay') return json({ token: 'tok', snapshot: 'snap', expires, scope: { demoId: DEMO }, next: null, previous: null, lines: entries.flatMap(e => e.line ?? []), entries, total_entries: entries.length });
  if (u.pathname.startsWith('/api/')) return json({ sessions: [], token: 'session', page: 0, total: 0 });
  try {
    const file = resolve(root, '.' + (u.pathname === '/' ? '/index.html' : u.pathname));
    if (!file.startsWith(root + '/')) throw Error();
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ttf': 'font/ttf' })[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--mute-audio'] });
const until = async (check, label, ms = 4000) => {
  for (const start = Date.now(); ;) { if (await check()) return; if (Date.now() - start > ms) assert.fail('timed out: ' + label); await new Promise(done => setTimeout(done, 20)); }
};
const errors = [];
const open = async (width, height = 900, { touch = false, ready = true, scope = `demoId=${DEMO}` } = {}) => {
  const tab = await browser.newPage({ viewport: { width, height }, hasTouch: touch });
  tab.setDefaultTimeout(8000);
  tab.on('pageerror', error => errors.push(`${width}: ${error}`));
  await tab.goto(`${origin}/#transcript?${scope}`);
  if (ready) await tab.locator('[data-entry-index]:visible').first().waitFor();
  return tab;
};
const button = tab => tab.locator('.transcript-view-tools').getByRole('button', { name: NAME, exact: true });
const menu = tab => tab.locator('.stops-popover');
const isOpen = tab => menu(tab).evaluate(node => node.matches(':popover-open'));
const sheet = tab => tab.locator('[data-page-number]:visible').getAttribute('data-page-number').then(Number);
const frame = async tab => {
  let found;
  await until(async () => (found = tab.frames().find(f => f.url().includes('/watch/'))) && await found.evaluate(() => !!window.viewer?.applied).catch(() => false), 'viewer ready');
  return found;
};
const choose = async (tab, s) => {
  await button(tab).click();
  await until(() => isOpen(tab), 'menu open');
  await menu(tab).getByRole('button').nth(s).click();
};
/** The stops the open menu marks as current. */
const marked = tab => menu(tab).evaluate(node => [...node.querySelectorAll('button')].flatMap((row, s) => row.ariaCurrent ? [s] : []));
/** The same in the Contents box of a book with several maps (`many`): -1 is a map's own row. Only the current map's stops are in the page. */
const markedInContents = tab => tab.locator('.screenplay-workspace .contents-group').evaluateAll(groups => groups.flatMap((group, g) => [
  ...(group.querySelector('.contents-map')?.ariaCurrent ? [-1] : []), ...[...group.querySelectorAll('.contents-stops .contents-stop')].flatMap((row, i) => row.ariaCurrent ? [g * 20 + i] : [])]));
/** The visible part of a stop's text on the page, clear of the viewer, the site header and the window's edges. */
const stopVisible = (tab, s) => tab.evaluate(index => {
  const box = [...document.querySelectorAll(`[data-entry-index="${index}"]`)].find(node => node.getClientRects().length)?.getBoundingClientRect();
  if (!box || box.top < 0 || box.bottom > innerHeight) return false;
  return ['.viewer-dock', 'main > .site-header'].every(selector => {
    const over = document.querySelector(selector)?.getBoundingClientRect();
    return !over || box.bottom <= over.top || box.top >= over.bottom || box.right <= over.left || box.left >= over.right;
  });
}, 2 * s);

/** Safari does not focus a pressed button: the focus goes to the nearest focusable element around it (here the whole route view). */
const pressLikeSafari = tab => tab.evaluate(() => addEventListener('mousedown', event => {
  const pressed = event.target.closest('button');
  if (!pressed) return;
  event.preventDefault();
  const around = pressed.parentElement.closest('[tabindex]');
  if (around) around.focus({ preventScroll: true }); else document.activeElement?.blur();
}, true));

try {
  // Safari: pressing a stop moves the focus out of the menu before the click; the click still counts.
  for (const layout of ['closed', 'Side by side', 'Theater']) {
    const tab = await open(1440), at = `Safari's focus, ${layout}`;
    await pressLikeSafari(tab);
    // The button closes its own menu, and does not open it again.
    await button(tab).click(); await until(() => isOpen(tab), `${at}: open`);
    await button(tab).click(); await tab.waitForTimeout(150);
    assert.equal(await isOpen(tab), false, `${at}: the button closes the menu`);
    if (layout === 'closed') {
      await choose(tab, 29);
      await until(async () => await sheet(tab) === 4, `${at}: page turned`);
      assert.equal(await isOpen(tab), false, `${at}: choosing closes`);
      await until(() => stopVisible(tab, 29), `${at}: the stop is in view`);
      await tab.close(); continue;
    }
    await tab.getByRole('button', { name: 'Watch', exact: true }).click();
    const view = await frame(tab);
    await tab.locator('.viewer-dock').getByRole('button', { name: new RegExp(layout, 'i') }).click();
    for (const [s, page, playing] of [[29, 4, false], [16, 3, true]]) {
      await view.evaluate(playing => viewer.user({ playing }), playing);
      await tab.waitForTimeout(150); await tab.evaluate(() => scrollTo(0, 0));
      await choose(tab, s);
      await until(async () => await sheet(tab) === page, `${at}: page turned (playing ${playing})`);
      await until(() => view.evaluate(t => viewer.received.filter(cmd => cmd.type === 'seek').at(-1)?.t === t && viewer.t >= t, stopTime(s)), `${at}: the demo is there (playing ${playing})`);
      const seek = await view.evaluate(() => viewer.received.filter(cmd => cmd.type === 'seek').at(-1));
      assert.deepEqual([seek.t, seek.play], [stopTime(s), playing], `${at}: sought, still ${playing ? 'playing' : 'paused'}`);
    }
    // They stay together: the next line is highlighted when the demo speaks it.
    await until(() => tab.locator('.playing-line[data-clip-id="clip-16"]:visible').count(), `${at}: the script follows on`, 8000);
    await tab.close();
  }

  for (const width of [375, 650, 800, 1024, 1440]) for (const watching of [false, true]) {
    const tab = await open(width, width === 375 ? 812 : 900, { touch: width < 800 });
    const at = `${width}${watching ? ' watching' : ''}`;
    if (watching) { await tab.getByRole('button', { name: 'Watch', exact: true }).click();
      // The demo is in stop 2, where its line is highlighted; seven more stops share the sheet.
      await (await frame(tab)).evaluate(t => viewer.user({ t }), stopTime(2) + 6);
      await tab.locator('.playing-line[data-clip-id="clip-2"]:visible').first().waitFor();
      await tab.waitForTimeout(300); await tab.evaluate(() => scrollTo(0, 0)); } // Following the line may have scrolled the toolbar away.
    const trigger = button(tab);
    assert.equal(await trigger.getAttribute('title'), NAME);
    // The same box as the PDF button, on the same row, and a 44px target.
    const [mine, pdf] = await Promise.all([trigger.boundingBox(), tab.locator('.pdf-button').boundingBox()]);
    assert.deepEqual([mine.width, mine.height], [pdf.width, pdf.height], `${at}: size of its neighbours`);
    assert.ok(Math.abs(mine.y - pdf.y) <= 1, `${at}: one row`);
    const target = await trigger.evaluate(node => {
      const box = node.getBoundingClientRect(), y = box.top + box.height / 2, hit = x => document.elementFromPoint(x, y) === node;
      const step = 1 / 8; // The button may start between two pixels.
      let from = box.left + 1, to = box.right - 1;
      while (hit(from - step)) from -= step; while (hit(to + step)) to += step;
      return { width: to - from + step, height: box.height };
    });
    assert.ok(target.width >= 44 && target.height >= 44, `${at}: 44px target (${JSON.stringify(target)})`);
    const covered = await tab.locator('.transcript-view-tools > .transcript-help').evaluate(node => {
      const box = node.getBoundingClientRect(), y = box.top + box.height / 2;
      return Array.from({ length: Math.floor(box.width) - 1 }, (_, i) => document.elementFromPoint(box.left + 1 + i, y)).filter(hit => hit !== node).length;
    });
    assert.equal(covered, 0, `${at}: help keeps its whole width`);
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways scroll`);

    await trigger.click();
    await until(() => menu(tab).evaluate(node => node.contains(document.activeElement)), `${at}: focus enters the menu`);
    const items = menu(tab).getByRole('button');
    assert.deepEqual(await marked(tab), [watching ? 2 : PER_SHEET / 2 - 1], `${at}: the current stop is ${watching ? "the demo's" : "the sheet's last"}`);
    assert.equal(await items.count(), STOPS);
    assert.deepEqual((await items.allInnerTexts()).map(text => text.replace(/\s*page\s*/, ' ').trim().split(/\s(?=\d+$)/)), stops.map(stop => [stop.label, String(stop.pageNumber)]));
    const geometry = await menu(tab).evaluate(node => {
      const box = node.getBoundingClientRect(), rows = [...node.querySelectorAll('button')].map(row => row.getBoundingClientRect());
      const seen = rows.filter(row => row.top >= box.top && row.bottom <= box.bottom);
      return { inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, scrolls: node.scrollHeight > node.clientHeight, sideways: node.scrollWidth > node.clientWidth,
        short: rows.filter(row => row.height < 44).length, seen: seen.length,
        covered: seen.filter(row => !node.contains(document.elementFromPoint(row.left + row.width / 2, row.top + row.height / 2))).length };
    });
    assert.ok(geometry.inside && geometry.scrolls && !geometry.sideways && !geometry.short && !geometry.covered && geometry.seen >= 4, `${at}: ${JSON.stringify(geometry)}`);
    if (shots) await tab.screenshot({ path: `${shots}/menu-${width}${watching ? '-viewer' : ''}.png` });
    // Escape closes it and returns focus.
    await tab.keyboard.press('Escape');
    await until(async () => !await isOpen(tab), `${at}: Escape closes`);
    assert.ok(await trigger.evaluate(node => node === document.activeElement), `${at}: focus returns`);
    // A stop on another sheet: the page turns there, the stop is marked and can be seen.
    await choose(tab, 29);
    assert.equal(await isOpen(tab), false, `${at}: choosing closes`);
    await until(async () => await sheet(tab) === 4, `${at}: the stop is in view`);
    await tab.waitForTimeout(700);
    assert.ok(await stopVisible(tab, 29), `${at}: the stop stays in view`);
    if (shots) await tab.screenshot({ path: `${shots}/chosen-${width}${watching ? '-viewer' : ''}.png` });
    await trigger.click();
    await until(() => menu(tab).evaluate(node => node.contains(document.activeElement)), 'reopened');
    assert.deepEqual(await menu(tab).locator('[aria-current]').allInnerTexts(), [await items.nth(29).innerText()], `${at}: one current stop`);
    assert.ok(await items.nth(29).evaluate(node => node === document.activeElement), `${at}: opens at the current stop`);
    await tab.close();
  }

  // Keyboard only: open, move, choose; focus goes to the stop on the page. Tabbing out closes the menu.
  {
    const tab = await open(1440);
    const focused = () => menu(tab).evaluate(node => [...node.querySelectorAll('button')].indexOf(document.activeElement));
    await button(tab).focus(); await tab.keyboard.press('Enter');
    await until(async () => await focused() >= 0, 'opened by key');
    await tab.keyboard.press('Home'); assert.equal(await focused(), 0);
    await tab.keyboard.press('ArrowUp'); assert.equal(await focused(), 0);
    await tab.keyboard.press('ArrowDown'); assert.equal(await focused(), 1);
    await tab.keyboard.press('Tab'); assert.equal(await focused(), 2);
    await tab.keyboard.press('End'); assert.equal(await focused(), STOPS - 1);
    await tab.keyboard.press('Tab');
    await until(async () => !await isOpen(tab), 'tabbing out closes');
    await button(tab).focus(); await tab.keyboard.press('Space');
    await until(async () => await focused() >= 0, 'opened again');
    await tab.keyboard.press('End'); await tab.keyboard.press('Enter');
    await until(async () => await sheet(tab) === totalPages, 'last stop chosen');
    await until(() => tab.evaluate(index => document.activeElement?.closest('[data-entry-index]')?.dataset.entryIndex === index, String(2 * (STOPS - 1))), 'focus on the stop');
    // Scrolling the button away closes the menu; the table has none.
    await button(tab).click(); await until(() => isOpen(tab), 'open');
    await tab.evaluate(() => { const spacer = document.createElement('div'); spacer.style.height = '3000px'; document.querySelector('.transcript-reader').append(spacer); scrollTo(0, 1500); });
    await until(async () => !await isOpen(tab), 'closes when its button scrolls away');
    await tab.evaluate(() => scrollTo(0, 0));
    await tab.getByRole('combobox', { name: 'Transcript format' }).selectOption('true');
    await tab.locator('.voice-line-table, .compact-demo-table').first().waitFor();
    assert.equal(await button(tab).count(), 0, 'no menu in the table');
    await tab.close();
  }

  // Several maps, or no stops: no button. One map: nothing in the toolbar moves when the list arrives late.
  for (const kind of ['many', 'none']) {
    book = kind;
    const tab = await open(1440);
    assert.equal(await button(tab).count(), 0, `${kind}: no button`);
    assert.equal(await tab.getByRole('navigation', { name: 'Contents' }).count(), kind === 'many' ? 1 : 0, `${kind}: Contents only with several maps`);
    await tab.close();
  }
  book = 'one';
  // Every box of the toolbar but PDF's and Watch's (both arrive with the page) and the flag's, less the room PDF itself takes when the page arrives (as before the menu).
  // In a phone's second row, which ends at the right edge, PDF arrives to the left of help and takes no room from it.
  const boxes = tab => tab.evaluate(() => { const pdf = document.querySelector('.pdf-download'), row = document.querySelector('.transcript-view-tools'), second = innerWidth < 410 && row.matches('.is-demo');
    return [...row.children].filter(node => node !== pdf && !node.matches('.reader-sync-toggle, .stops-menu') && node.getClientRects().length).map(node => { const box = node.getBoundingClientRect();
      const pushed = !second && pdf && pdf.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING ? pdf.getBoundingClientRect().width + parseFloat(getComputedStyle(row).columnGap) : 0;
      return [node.className, Math.round(box.left - pushed), Math.round(box.top), Math.round(box.width)]; }); });
  const toEdge = tab => tab.evaluate(() => Math.round(document.querySelector('.transcript-view-tools').getBoundingClientRect().right - document.querySelector('.transcript-view-tools > .transcript-help').getBoundingClientRect().right));
  for (const width of [375, 1440]) for (const [kind, scope, shown] of [['one', undefined, true], ['none', undefined, false], ['many', undefined, false],
    ['one', `demoId=${DEMO}&steamId=${A}`, true], ['many', `demoId=${DEMO}&steamId=${A}`, false]]) {
    const at = `${width} ${kind}${scope ? ' sides' : ''}`;
    let release; book = kind; paperGate = new Promise(done => { release = done; });
    const tab = await open(width, 900, { ready: false, scope });
    await tab.locator('.stops-menu').waitFor({ state: 'attached' });
    assert.equal(await button(tab).count(), 0);
    const before = await boxes(tab);
    release(); paperGate = undefined;
    await tab.locator('.pdf-button').waitFor();
    if (!shown) await tab.locator('.stops-menu').waitFor({ state: 'detached' }); // No place is kept for a flag that does not come.
    const arrived = await boxes(tab);
    if (shown || width === 1440) assert.deepEqual(arrived, before, `${at}: the page arriving moves nothing`);
    else { // A phone's row ends at the right edge: help moves into the flag's place. Only a row that also has the selects then gives them the room.
      assert.equal(await toEdge(tab), 0, `${at}: nothing is left of the flag's place`);
      if (!scope) assert.deepEqual(arrived.slice(0, -1), before.slice(0, -1), `${at}: the page arriving moves nothing in the first row`);
    }
    await tab.locator('[data-entry-index]:visible').first().waitFor();
    assert.deepEqual(await boxes(tab), arrived, `${at}: laying it out moves nothing`);
    assert.equal(await button(tab).count(), shown ? 1 : 0, at);
    await tab.close();
  }
  book = 'one';
  // A streamed book never shows the button for a list that is still growing.
  for (const width of [375, 1440]) {
    streaming = true;
    let release; documentGate = new Promise(done => { release = done; });
    const tab = await open(width, 900, { scope: 'day=' + DAY.day });
    await tab.evaluate(() => { window.__seen = 0; new MutationObserver(() => { if (document.querySelector('.stops-button')) window.__seen++; }).observe(document.body, { subtree: true, childList: true }); });
    assert.equal(await tab.locator('.screenplay-contents').count(), 0, 'setup: one map so far');
    assert.equal(await tab.locator('.stops-menu').count(), 0);
    const before = await boxes(tab);
    release(); documentGate = undefined;
    await until(async () => await tab.locator('.contents-map').count() === 2, 'the second map arrived');
    assert.equal(await tab.evaluate(() => window.__seen), 0, `${width}: streamed, never a button`);
    assert.deepEqual(await boxes(tab), before);
    await tab.close(); streaming = false;
  }

  // With the viewer open: the demo is sought too, and the script is not pulled back.
  {
    const tab = await open(1440);
    let release; documentGate = new Promise(done => { release = done; });
    await tab.getByRole('button', { name: 'Watch', exact: true }).click();
    const view = await frame(tab);
    const v = () => view.evaluate(() => ({ t: viewer.t, playing: viewer.playing, follow: viewer.follow, seeks: viewer.received.filter(cmd => cmd.type === 'seek') }));
    const lastSeek = async () => { const { t, play, follow } = (await v()).seeks.at(-1); return { t, play, follow }; };
    const count = async () => (await v()).seeks.length;
    // Chosen before the demo's times have loaded: the page turns now, the demo follows when they arrive.
    await choose(tab, 40);
    await until(async () => await sheet(tab) === 6, 'page turned');
    assert.equal(await count(), 0);
    release(); documentGate = undefined;
    await until(async () => await count() === 1, 'sought once the times arrived');
    assert.deepEqual(await lastSeek(), { t: stopTime(40), play: false, follow: null }, 'paused stays paused');
    await until(async () => (await v()).t === stopTime(40), 'landed');

    // Playing and following, with a slow seek: the old time keeps ticking over new lines meanwhile.
    await view.evaluate(([steam, t]) => viewer.user({ playing: true, follow: steam, t }), [A, stopTime(2) + 4]);
    await until(async () => await sheet(tab) === 1, 'the script follows the demo');
    await view.evaluate(() => { viewer.delay = 2500; viewer.user({ t: viewer.t }); });
    await view.evaluate(t => viewer.user({ t }), stopTime(2) + 3.5);
    await choose(tab, 16); // The line before this stop is still being spoken, on the sheet before.
    await until(async () => await sheet(tab) === 3, 'turned to the stop');
    await button(tab).click(); await until(() => isOpen(tab), 'open');
    assert.deepEqual(await marked(tab), [16], 'marked while the demo is on its way'); await tab.keyboard.press('Escape');
    const turned = [];
    for (const start = Date.now(); Date.now() - start < 4500;) { turned.push(await sheet(tab)); await tab.waitForTimeout(50); }
    assert.deepEqual([...new Set(turned)], [3], 'never pulled back');
    assert.deepEqual(await lastSeek(), { t: stopTime(16), play: true, follow: A }, 'keeps playing and following');
    assert.equal(await tab.locator('.playing-line').count(), 0, 'the line from before the stop is not highlighted');
    await view.evaluate(() => { viewer.delay = 80; });
    await until(() => tab.locator('.playing-line[data-clip-id="clip-16"]:visible').first().isVisible().catch(() => false), 'the next line is highlighted', 6000);
    // A scrub back ends the hold: the earlier line is followed again.
    await view.evaluate(t => viewer.user({ t }), stopTime(15) + 6);
    await until(async () => await sheet(tab) === 2, 'a scrub back is followed');

    // A stop without a demo time uses the next timed line.
    await view.evaluate(() => viewer.user({ playing: false }));
    await choose(tab, 20);
    await until(async () => (await lastSeek()).t === stopTime(20) + 5, 'untimed stop');
    assert.deepEqual(await lastSeek(), { t: stopTime(20) + 5, play: false, follow: A });
    // The viewer's frame takes a click: the menu closes although the page never sees it.
    await button(tab).click(); await until(() => isOpen(tab), 'open');
    await tab.locator('iframe[title="Demo viewer"]').click();
    await until(async () => !await isOpen(tab), 'a click in the viewer closes the menu');
    // A line chosen after a stop is the newer target and is highlighted as usual.
    await choose(tab, 16); await until(async () => await sheet(tab) === 3 && (await v()).t === stopTime(16), 'stop again');
    await tab.getByRole('button', { name: 'Previous page' }).click();
    const line = tab.locator('[data-entry-start="true"][data-clip-id="clip-15"]:visible').first();
    await line.focus(); await tab.keyboard.press('Enter');
    await until(() => tab.locator('.playing-line[data-clip-id="clip-15"]:visible').first().isVisible().catch(() => false), 'a newer line click wins');
    await tab.close();
  }
  // With the viewer open the demo's place is the current stop, in the menu (one map) and in Contents (several), and a chosen stop gives way to it.
  for (const kind of ['one', 'many']) {
    book = kind;
    const inMenu = kind === 'one', tab = await open(1440);
    await tab.getByRole('button', { name: 'Watch', exact: true }).click();
    const view = await frame(tab);
    assert.equal(await button(tab).count(), inMenu ? 1 : 0, kind);
    assert.equal(await tab.locator('.screenplay-contents-compact').count(), inMenu ? 0 : 1, kind + ': Contents folds above the page');
    const unfold = async () => { if (!inMenu && !await tab.locator('.screenplay-contents-compact').evaluate(node => node.open)) await tab.locator('.screenplay-contents-compact > summary').click(); };
    const demoAt = t => view.evaluate(t => viewer.user({ t }), t);
    const at = async (s, label) => {
      if (!inMenu) { await unfold(); await until(async () => (await markedInContents(tab)).join() === String(s), label + ' (Contents)'); return; }
      await tab.waitForTimeout(150); // The demo's report.
      await button(tab).click(); await until(() => isOpen(tab), 'open');
      assert.deepEqual(await marked(tab), s < 0 ? [] : [s], label);
      await until(async () => await menu(tab).evaluate(node => [...node.querySelectorAll('button')].indexOf(document.activeElement)) === Math.max(0, s), label + ': opens there');
    };
    const shut = async () => { if (inMenu) { await tab.keyboard.press('Escape'); await until(async () => !await isOpen(tab), 'closed'); } };
    await at(-1, 'before the first stop: only the map'); await shut();
    await demoAt(stopTime(0) + 6); await at(0, 'first stop'); await shut();
    await demoAt(stopTime(12) + 6); await at(12, 'a later stop');
    if (inMenu) { // An open menu moves its mark with the demo, not the list under the reader's hand.
      const scrolled = await menu(tab).evaluate(node => node.scrollTop);
      await demoAt(stopTime(40) + 6);
      await until(async () => (await marked(tab)).join() === '40', 'the mark moves in the open menu');
      assert.equal(await menu(tab).evaluate(node => node.scrollTop), scrolled, 'the open list stays put'); await shut();
      await choose(tab, 24);
    } else {
      await demoAt(stopTime(40) + 6); await at(40, 'a stop on the second map');
      await tab.locator('.contents-stops .contents-stop').nth(4).click(); // The second map's fifth: stop 24.
      assert.equal(await tab.locator('.screenplay-contents-compact').evaluate(node => node.open), false, 'choosing folds Contents');
    }
    await until(async () => await view.evaluate(() => viewer.t) === stopTime(24), kind + ': landed');
    await at(24, 'the chosen stop'); await shut();
    await demoAt(stopTime(25) - 1); await at(24, 'the chosen stop until the next one'); await shut();
    await demoAt(stopTime(30) + 6); await at(30, 'the demo passed later stops');
    assert.ok(await tab.locator('.playing-line[data-clip-id="clip-30"]:visible').first().isVisible());
    if (shots) await tab.screenshot({ path: `${shots}/passed-1440-${kind}-viewer.png` });
    await shut();
    // Closing the viewer brings back the sheet's rule, without the stop the demo left behind.
    await tab.getByRole('button', { name: 'Watch', exact: true }).click();
    await until(async () => await tab.locator('.viewer-dock').count() === 0, 'viewer closed');
    if (!inMenu) assert.equal(await tab.locator('.screenplay-contents-column').count(), 1, 'Contents is a column again');
    const last = 4 * PER_SHEET / 2 - 1;
    if (inMenu) await at(last, 'viewer closed: the last stop on the sheet');
    else await until(async () => (await markedInContents(tab)).join() === String(last), 'viewer closed: the last stop on the sheet (Contents)');
    await shut(); await tab.close();
  }
  book = 'one';
  // A document whose entries are not the paper's gives no time: the page turns, the demo stays.
  {
    extraEntry = true;
    const tab = await open(1440);
    await tab.getByRole('button', { name: 'Watch', exact: true }).click();
    const view = await frame(tab);
    await choose(tab, 29);
    await until(async () => await sheet(tab) === 4, 'page turned');
    await tab.waitForTimeout(800);
    await button(tab).click(); await until(() => isOpen(tab), 'open');
    assert.deepEqual(await marked(tab), [29], 'without times the page is the place');
    assert.equal(await view.evaluate(() => viewer.received.some(cmd => cmd.type === 'seek')), false, 'no seek to a wrong time');
    await tab.close(); extraEntry = false;
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
console.log('rounds menu browser ok');

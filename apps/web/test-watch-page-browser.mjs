// Local browser test of the demo transcript page as a whole: the toolbar at every width, and the demo viewer, the
// rounds menu and the players' names together, with the viewer beside the page, above it (theater) and as a strip.
// Each part has its own test (test-sync, test-rounds-menu, test-player-name-clicks); this one covers what they share.
// Serves the built web app (`npm run build` first) with a synthetic API and a stub /watch/ page. Synthetic data only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve('dist'), shots = process.env.WATCH_PAGE_SCREENSHOTS;
const DEMO = 'ab'.repeat(32), A = (76561197960265728n + 987654321n).toString(), B = (76561197960265728n + 4343n).toString();
const expires = new Date(Date.now() + 3_600_000).toISOString();

// 24 stops, 40 s apart from 100 s, each followed by three 4 s lines; four stops to a sheet.
const STOPS = 24, PER_SHEET = 16, stopTime = s => 100 + 40 * s, clipTime = n => stopTime(Math.floor(n / 3)) + 2 + 10 * (n % 3), sheetOf = entry => Math.floor(entry / PER_SHEET) + 1;
const said = ['They are coming through the side door.', 'I can hold this corner for a minute.', 'Watch the stairs on the left.', 'Nobody is behind us, keep going.',
  'Two of them went back to the bridge.', 'Wait for me before you push.', 'I need help on the cart, right now.', 'That was closer than I wanted.'];
const labels = r => [`Round ${r} begins`, 'RED captures the first point', 'BLU captures the second point', `Round ${r} ends`];
const kinds = ['teamplay_round_start', 'teamplay_point_captured', 'teamplay_point_captured', 'teamplay_round_win'];
const base = { demo_id: DEMO, recorded_at: null, round_time_ms: null, map: 'test_map' };
const entries = Array.from({ length: STOPS }, (_, s) => [
  { type: 'event', event: { ...base, event_id: `event-${s}`, kind: kinds[s % 4], round_number: Math.floor(s / 4) + 1, source_ordinal: 4 * s, demo_time_ms: stopTime(s) * 1000 } },
  ...[0, 1, 2].map(k => { const n = 3 * s + k; return { type: 'voice', line: { ...base, clip_id: `clip-${n}`, speaker_name: n % 2 ? 'Speaker Two' : 'Speaker One', steam_id: n % 2 ? B : A,
    transcript: said[n % said.length], words: [], source_ordinal: 4 * s + 1 + k, demo_time_ms: clipTime(n) * 1000, duration_ms: 4000, audio_url: `/api/clips/clip-${n}/audio?token=tok` } }; }),
]).flat();
// Line 44 has no exact start, only its first packet's arrival (GP db/030).
const arrivalLine = entries.find(entry => entry.line?.clip_id === 'clip-44').line;
Object.assign(arrivalLine, { demo_time_ms: null, demo_start_sample: null, pcm_sample_rate: 24_000, arrival_start_sample: clipTime(44) * 24_000, arrival_start_basis: 'first_packet_arrival_tick' });
const entryOfClip = n => Math.floor(n / 3) * 4 + 1 + n % 3;
const stops = Array.from({ length: STOPS }, (_, s) => ({ kind: s % 4 === 0 || s % 4 === 3 ? 'round' : 'capture', label: labels(Math.floor(s / 4) + 1)[s % 4], pageNumber: sheetOf(4 * s), entryIndex: 4 * s }));
const map = (label, entryIndex = 0) => ({ kind: 'map', label, recordedAt: null, pageNumber: sheetOf(entryIndex), entryIndex });
const books = { one: [map('test_map'), ...stops], many: [map('test_map'), ...stops.slice(0, 12), map('other_map', 48), ...stops.slice(12)], none: [map('test_map')] };
let book = 'one', watchable = true, demoGate;
const totalPages = sheetOf(entries.length - 1);
const head = { token: 'tok', snapshot: 'snap', expires, scope: { demoId: DEMO } };
const paper = query => {
  const clip = query.get('clip_id');
  const number = clip ? sheetOf(entryOfClip(Number(clip.split('-')[1]))) : query.get('page') === 'last' ? totalPages : Number(query.get('page') ?? 1);
  const indexes = entries.map((_, i) => i).filter(i => sheetOf(i) === number);
  const text = (index, value, x, part, y) => ({ kind: 'text', text: value, x, y, fontSize: 12, baseline: 'alphabetic', align: 'left', part, entryIndex: index, words: [] });
  return { ...head, showEvents: query.get('showEvents') !== '0', publicationId: 'publication', policyRevision: 'policy', totalPages, totalEntries: entries.length,
    ...(query.get('contents') === '1' && { contents: books[book] }), entries: indexes.map(index => ({ index, entry: entries[index] })),
    page: { number, castAvatars: [], elements: indexes.flatMap((index, row) => entries[index].type === 'event'
      ? [text(index, stops[index / 4].label.toUpperCase(), 108, 'body', 84 + row * 42)]
      : [text(index, entries[index].line.speaker_name.toUpperCase(), 266.4, 'speaker', 78 + row * 42), text(index, entries[index].line.transcript, 180, 'body', 92 + row * 42)]) } };
};

const viewer = `<!doctype html><html><body style="margin:0;height:100vh;background:linear-gradient(#31404a,#5c4a37);color:#ddd;font:5vw sans-serif;display:grid;place-items:center">Synthetic demo<script>
const q = new URLSearchParams(location.search);
const v = window.viewer = { demo: q.get('demo'), phase: 'idle', t: 0, playing: false, applied: null, follow: null, cause: 'clock', received: [], muted: false, pct: 10 };
function send() {
  parent.postMessage({ v: 1, type: 'state', demo: v.phase === 'idle' ? null : v.demo, phase: v.phase, ...(v.phase === 'loading' ? { pct: v.pct } : {}), t: v.t, playing: v.playing, rate: 1, duration: 3000,
    follow: v.follow, followOk: !!v.follow, audio: 'on', applied: v.applied, cause: v.cause, muted: v.muted }, location.origin);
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
  else if (cmd.type === 'seek') setTimeout(() => apply(cmd), 80);
  else if (cmd.type === 'play' || cmd.type === 'pause') { v.playing = cmd.type === 'play'; v.applied = cmd.id; v.cause = 'cmd'; send(); }
  else if (cmd.type === 'mute') { v.muted = cmd.muted; if (v.phase === 'ready') v.applied = cmd.id; v.cause = 'cmd'; send(); }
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
  if (u.pathname === `/api/demos/${DEMO}`) await demoGate;
  if (u.pathname === `/api/demos/${DEMO}`) return json({ id: DEMO, name: 'synthetic.dem', map: 'test_map', recorded_at: null, watchable, url: `https://demos.example.test/${DEMO}.dem`, bytes: 1 });
  if (u.pathname === '/api/sessions') return json({ sessions: [], total: 0, page: 0, next: false, token: 'session', watch_link: true });
  if (u.pathname === '/api/screenplay/document') return json({ ...head, showEvents: u.searchParams.get('showEvents') === '1', entries, total_entries: entries.length });
  if (u.pathname === '/api/screenplay/paper') return json(paper(u.searchParams));
  if (u.pathname === '/api/screenplay') return json({ ...head, next: null, previous: null, lines: entries.flatMap(e => e.line ?? []), entries, total_entries: entries.length });
  if (u.pathname.startsWith('/api/clips/')) { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(); return; }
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
const open = async (width, height, { place, view = '', touch = false, late = false } = {}) => {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch });
  await context.addInitScript(stored => {
    HTMLMediaElement.prototype.play = function () { this.dispatchEvent(new Event('play')); return Promise.resolve(); };
    if (stored) localStorage.setItem('panopticon.viewer-panel', stored);
  }, place);
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  tab.on('pageerror', error => errors.push(`${width}: ${error}`));
  // Vue's production build reports an error in a component's setup here, and goes on.
  tab.on('console', message => { if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(`${width}: ${message.text()}`); });
  await tab.goto(`${origin}/#transcript?demoId=${DEMO}${view}`);
  await tab.locator(view ? '.voice-line-table' : '[data-entry-index]:visible').first().waitFor();
  if (watchable && !late) await tab.locator('.reader-sync-toggle').waitFor();
  return tab;
};
const viewerFrame = async tab => {
  let found;
  await until(async () => (found = tab.frames().find(f => f.url().includes('/watch/'))) && await found.evaluate(() => window.viewer?.phase === 'ready' && window.viewer.applied).catch(() => false), 'viewer ready');
  return found;
};

/** What is wrong with the toolbar at the current width: nothing may overlap, be clipped, or sit in Watch's glow. */
const toolbar = () => {
  const row = document.querySelector('.transcript-view-tools'), bad = [];
  const seen = [...row.children].filter(node => node.getClientRects().length && node.getBoundingClientRect().width);
  const name = node => node.getAttribute('class')?.split(' ')[0] || node.getAttribute('aria-label') || node.tagName;
  const inner = node => node.querySelector(':scope > button') ?? node;
  const boxes = seen.map(node => [name(node), inner(node).getBoundingClientRect()]);
  boxes.forEach(([a, p], i) => {
    if (p.left < 0 || p.right > document.documentElement.clientWidth) bad.push(`${a} leaves the window`);
    for (const [b, q] of boxes.slice(i + 1)) if (p.left < q.right - .5 && q.left < p.right - .5 && p.top < q.bottom - .5 && q.top < p.bottom - .5) bad.push(`${a} over ${b}`);
  });
  const natural = {};
  for (const select of row.querySelectorAll('select')) { // Its text is cut without an overflow: compare with the width it wants.
    const copy = select.cloneNode(true); copy.style.cssText = 'position:absolute;visibility:hidden;width:max-content;max-width:none'; row.append(copy);
    const want = copy.getBoundingClientRect().width, has = select.getBoundingClientRect().width; copy.remove();
    natural[name(select)] = Math.round(want) + '/' + Math.round(has);
    if (has < want - .5) bad.push(`${name(select)} clipped: ${has.toFixed(1)} of ${want.toFixed(1)}`);
  }
  for (const node of seen) if (node.scrollWidth > node.clientWidth + 1 && !node.matches('select, .stops-menu, .pdf-download, .reader-sync-toggle')) bad.push(`${name(node)} text clipped`);
  if (document.documentElement.scrollWidth > innerWidth) bad.push('sideways scroll ' + document.documentElement.scrollWidth);
  // Watch, PDF, help and the flag are one group: side by side in one row, with no control and no empty place between them.
  const group = [...row.querySelectorAll(':scope > .reader-sync-toggle, .pdf-button, :scope > .transcript-help, .stops-button')].filter(node => node.getClientRects().length)
    .map(node => [name(node), node.getBoundingClientRect()]).sort(([, p], [, q]) => p.left - q.left);
  group.slice(1).forEach(([b, q], i) => { const [a, p] = group[i];
    if (Math.abs(p.top + p.height / 2 - q.top - q.height / 2) > 1) bad.push(`${a} and ${b} in different rows`); else if (q.left - p.right > 20) bad.push(`${Math.round(q.left - p.right)}px between ${a} and ${b}`); });
  const watch = row.querySelector('.reader-sync-toggle'), glow = watch && getComputedStyle(watch, '::before');
  let gap = null, reach = null;
  if (watch) {
    const w = watch.getBoundingClientRect();
    if (glow.display !== 'none') reach = 1 + Math.max(...glow.boxShadow.split(/,(?![^(]*\))/).map(part => { const [, , blur, spread] = part.match(/-?[\d.]+px/g).map(parseFloat); return blur + spread; }));
    // Its neighbours in the row, the site's links above and everything on the page below.
    const around = [...document.querySelectorAll('.workspace-nav a, .transcript-reader :is(button, select, input, label, a, summary, .physical-sheet, .voice-table-scroll)')]
      .filter(node => !row.contains(node) && node.getClientRects().length).map(node => [name(node), node.getBoundingClientRect()]);
    const others = [...boxes, ...around].filter(([, box]) => box.top !== w.top || box.left !== w.left);
    const away = ([, q]) => Math.hypot(Math.max(0, q.left - w.right, w.left - q.right), Math.max(0, q.top - w.bottom, w.top - q.bottom));
    const nearest = others.sort((a, b) => away(a) - away(b))[0];
    gap = Math.min(away(nearest), innerWidth - w.right, w.left);
    // A tap aimed at a neighbour must not land on Watch, whose touch area is larger than its box.
    for (const [other, q] of boxes) if (other !== name(watch)) for (const [x, y] of [[q.left + 1, q.top + q.height / 2], [q.right - 1, q.top + q.height / 2], [q.left + q.width / 2, q.bottom - 1]])
      if (document.elementFromPoint(x, y) === watch) bad.push(`Watch takes taps on ${other}`);
    if (reach !== null && gap < reach - .01) bad.push(`glow reaches ${reach}, ${nearest[0]} at ${gap.toFixed(1)}`);
  }
  return { bad, natural, gap: gap && Math.round(gap * 10) / 10, reach };
};

const menuButton = tab => tab.locator('.stops-button'), menu = tab => tab.locator('.stops-popover'), watchButton = tab => tab.locator('.reader-sync-toggle');
/** Opens the rounds menu by key, wherever the page is scrolled. */
const openMenu = async tab => { await menuButton(tab).focus(); await tab.keyboard.press('Enter'); };
const choose = async (tab, s) => {
  await openMenu(tab);
  await until(() => menu(tab).evaluate(node => node.matches(':popover-open')), 'menu open');
  await menu(tab).getByRole('button').nth(s).click();
};
/** Places on the page that the viewer, the site header or the window's edges cover. */
const hidden = (tab, selector) => tab.evaluate(selector => {
  const nodes = [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length);
  if (!nodes.length) return ['not on the page'];
  return nodes.flatMap(node => { const box = node.getBoundingClientRect();
    const over = ['.viewer-dock', 'main > .site-header'].filter(sel => { const cover = document.querySelector(sel)?.getBoundingClientRect();
      return cover && box.bottom > cover.top && box.top < cover.bottom && box.right > cover.left && box.left < cover.right; });
    return box.top < 0 || box.bottom > innerHeight ? [...over, 'window'] : over; });
}, selector);

try {
  // 1. The toolbar, at every width from 320 to 1440 and on both sides of each breakpoint.
  const widths = [...new Set([...Array.from({ length: 141 }, (_, i) => 320 + i * 8), 339, 340, 374, 375, 409, 410, 470, 471, 600, 601, 640, 641, 700, 701, 760, 761])].sort((a, b) => a - b);
  for (const [label, { kind = 'one', noWatch = false, view = '', mode, noEvents = false, viewing = false } = {}] of [
    ['screenplay'], ['line mode', { mode: 'line' }], ['not watchable', { noWatch: true }], ['several maps', { kind: 'many' }], ['several maps, no events', { kind: 'many', noEvents: true }], ['no stops', { kind: 'none' }],
    ['table', { view: '&view=table' }], ['table, not watchable', { view: '&view=table', noWatch: true }], ['viewer open', { viewing: true }], ['table, viewer open', { view: '&view=table', viewing: true }]]) {
    book = kind; watchable = !noWatch;
    const tab = await open(1440, 900, { view });
    if (mode) await tab.locator('.reader-mode-select').selectOption(mode);
    if (noEvents) { await tab.getByRole('checkbox', { name: 'Player Events' }).click(); await until(async () => await tab.locator('.stops-menu').count() === 0, 'no place kept for the flag'); }
    if (viewing) { await watchButton(tab).click(); await viewerFrame(tab); }
    await tab.locator('.transcript-view-tools .pdf-download button').first().waitFor();
    for (const width of widths) {
      await tab.setViewportSize({ width, height: 900 }); await tab.waitForTimeout(20);
      const found = await tab.evaluate(toolbar);
      assert.deepEqual(found.bad, [], `${label} at ${width}px ${JSON.stringify(found)}`);
    }
    await tab.context().close();
  }
  book = 'one'; watchable = true;

  // Watch comes after the demo check. PDF, help and the flag stay where they are (and, with a second row or from 601px, everything does).
  for (const width of [320, 375, 390, 409, 414, 600, 650, 800, 1440]) {
    let release; demoGate = new Promise(done => { release = done; });
    const tab = await open(width, 900, { late: true });
    await menuButton(tab).waitFor(); await tab.locator('.pdf-button').waitFor(); await tab.waitForTimeout(200);
    const boxes = () => tab.evaluate(wide => [...document.querySelectorAll(wide ? '.transcript-view-tools > :not(.reader-sync-toggle)' : '.pdf-button, .transcript-view-tools > .transcript-help, .stops-button')]
      .filter(node => node.getClientRects().length).map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.className || node.tagName, x, y, width, height].join(' '); }), width > 600 || width < 410);
    const before = await boxes(); assert.ok(before.length >= 3);
    assert.equal(await watchButton(tab).count(), 0, `${width}: not there yet`);
    release(); demoGate = undefined;
    await watchButton(tab).waitFor(); await tab.waitForTimeout(100);
    assert.deepEqual(await boxes(), before, `${width}: Watch arriving moves none of them`);
    await tab.context().close();
  }

  // 2. One map: the flag has its stops and there is no Contents. Several: Contents, and no flag. No stops: neither. No place is kept for a flag that is not there.
  for (const width of [375, 800, 1440]) for (const kind of ['one', 'many', 'none']) for (const viewing of [false, true]) {
    book = kind; const tab = await open(width, 900);
    if (viewing) { await watchButton(tab).click(); await viewerFrame(tab); }
    assert.deepEqual([await menuButton(tab).count(), await tab.locator('.stops-menu').count(), await tab.locator('.screenplay-contents-column, .screenplay-contents-compact').count()],
      { one: [1, 1, 0], many: [0, 0, 1], none: [0, 0, 0] }[kind], `${width} ${kind} ${viewing}`);
    await tab.context().close();
  }
  book = 'one';

  // 3. Every control, with the viewer in each of its three places.
  for (const [placement, width, height, options] of [['beside', 1440, 900], ['beside', 1024, 768], ['theater', 1440, 900, { place: 'theater' }],
    ['theater', 375, 812, { place: 'theater', touch: true }], ['strip', 800, 900], ['strip', 650, 900], ['strip', 375, 812, { touch: true }]]) {
    const at = `${placement} at ${width}`;
    const tab = await open(width, height, options);
    const name = clip => tab.locator(`[data-clip-id="${clip}"]:visible [data-player-name]`).first(), words = clip => tab.locator(`[data-part="body"][data-clip-id="${clip}"]:visible`).first();
    assert.deepEqual(await name('clip-1').evaluate(node => [node.getAttribute('target'), node.getAttribute('role')]), ['_blank', null], `${at}: closed, a name is a profile link`);
    await watchButton(tab).click();
    const view = await viewerFrame(tab);
    assert.equal(await tab.locator('.viewer-dock').evaluate((node, is) => node.classList.contains(is), 'is-' + placement), true, at);
    const v = () => view.evaluate(() => ({ t: viewer.t, playing: viewer.playing, follow: viewer.follow, muted: viewer.muted }));
    /** The demo has gone where the last command sent it. */
    const sought = async (label, t, play, follow) => { let cmd; const want = JSON.stringify([t, play, follow]);
      await until(async () => { cmd = await view.evaluate(() => { const c = viewer.received.findLast(c => c.type === 'seek'); return c && [JSON.stringify([c.t, c.play, c.follow]), viewer.applied === c.id]; }); return cmd?.[0] === want && cmd[1]; }, `${at}: ${label}`)
        .catch(error => { throw Error(`${error.message}: ${cmd} instead of ${want}`); }); };
    /** The spoken line is highlighted and nothing covers it. In theater the page is not scrolled to it. */
    const clear = async n => { await until(async () => await tab.locator(`.playing-line[data-clip-id="clip-${n}"]:visible`).count() > 0, `${at}: line ${n} highlighted`);
      if (placement === 'theater') return;
      await until(async () => !(await hidden(tab, `.playing-line[data-clip-id="clip-${n}"]`)).length, `${at}: line ${n} is clear`, 3000).catch(async error => { throw Error(error.message + ' ' + JSON.stringify(await hidden(tab, `.playing-line[data-clip-id="clip-${n}"]`))); }); };
    const dock = label => tab.locator('.viewer-dock').getByRole('button', { name: label, exact: true });
    const press = target => target.evaluate(node => node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))); // Also where the viewer covers it.

    // A name and its line do the same: from one second before it, following its speaker.
    await press(name('clip-1')); await sought('a name click seeks', clipTime(1) - 1, true, B); await clear(1);
    await press(words('clip-4')); await sought('a line click seeks', clipTime(4) - 1, true, A); await clear(4);
    // The menu opens above the viewer, whole, and every stop in view can be pressed.
    { await menuButton(tab).click(); await until(() => menu(tab).evaluate(node => node.matches(':popover-open')), `${at}: the flag can be pressed`); await tab.keyboard.press('Escape'); }
    await openMenu(tab);
    await until(() => menu(tab).evaluate(node => node.contains(document.activeElement)), `${at}: the menu opens`);
    assert.deepEqual(await menu(tab).evaluate(node => { const box = node.getBoundingClientRect(), rows = [...node.querySelectorAll('button')].map(row => row.getBoundingClientRect()).filter(row => row.top >= box.top && row.bottom <= box.bottom);
      return { whole: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, some: rows.length >= 4, covered: rows.filter(row => !node.contains(document.elementFromPoint(row.left + row.width / 2, row.top + row.height / 2))).length }; }),
      { whole: true, some: true, covered: 0 }, `${at}: the menu is above the viewer`);
    await tab.keyboard.press('Escape');
    // Stops on this sheet, on another one, and at the foot of a sheet: the demo goes there, playing and following as before, and the stop can be seen.
    for (const s of [2, 13, 15]) {
      await choose(tab, s); await sought('a stop seeks', stopTime(s), true, A);
      if (placement !== 'theater') await until(async () => !(await hidden(tab, `[data-entry-index="${4 * s}"]`)).length, `${at}: stop ${s} is clear`);
      await clear(3 * s); // The line after it is followed as usual.
    }
    // The dock's controls.
    await dock('Pause playback').click(); await until(async () => !(await v()).playing, `${at}: paused`);
    await choose(tab, 5); await sought('a stop while paused', stopTime(5), false, A);
    await dock('Play').click(); await until(async () => (await v()).playing, `${at}: plays on from the stop`); assert.ok((await v()).t < stopTime(5) + 2); await clear(15);
    await dock('Rewind half a page').click(); await until(async () => (await v()).t < stopTime(5) - 20, `${at}: rewound`);
    await dock('Play from first voice in this scope').click(); await sought('first', clipTime(0) - 1, true, A); await clear(0);
    await dock('Unfollow').click(); await until(async () => (await v()).follow === null, `${at}: unfollowed`); assert.equal(await dock('Unfollow').isDisabled(), true);
    const muted = (await v()).muted, site = tab.locator('.archive-footer input[type=checkbox]');
    await tab.locator('.viewer-dock').getByRole('button', { name: /^(Mute|Unmute) audio$/ }).click(); await until(async () => (await v()).muted === !muted, `${at}: mute reaches the demo`);
    assert.equal(await site.isChecked(), !muted, `${at}: one mute for the site`);
    await site.evaluate(node => node.click()); await until(async () => (await v()).muted === muted, `${at}: the site's mute reaches the demo`);
    // Stop rests before the first line. A stop, a name or a line chosen then is where Play goes on.
    const halt = async () => { await dock('Stop playback').click(); await until(async () => !(await v()).playing && (await v()).t === clipTime(0) - 1, `${at}: stopped`); assert.equal(await tab.locator('.playing-line').count(), 0); };
    await halt(); await choose(tab, 8); await sought('a stop after Stop', stopTime(8), false, A);
    await dock('Play').click(); await until(async () => (await v()).playing && (await v()).t >= stopTime(8), `${at}: Play goes on from the stop`); await clear(24);
    await halt(); await press(name('clip-25')); await sought('a name after Stop', clipTime(25) - 1, true, B); await clear(25);
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${at}: no sideways scroll`);
    await dock('Close demo viewer').click(); await until(async () => await tab.locator('.viewer-dock').count() === 0, `${at}: closed`);
    assert.equal(await name('clip-25').getAttribute('role'), null, `${at}: names are links again`);
    await tab.context().close();
  }

  // 4. A rewind that is still reading its sheet is dropped by a stop or a line chosen meanwhile: the demo is not pulled back.
  for (const [kind, what, go, want] of [['one', 'a stop in the menu', tab => choose(tab, 15), stopTime(15)], ['many', 'a stop in Contents', async tab => { await tab.locator('.screenplay-contents-compact > summary').click(); await tab.locator('.contents-stops .contents-stop').nth(3).click(); }, stopTime(15)],
    ['one', 'a line', tab => tab.locator('[data-part="body"][data-clip-id="clip-41"]:visible').first().click(), clipTime(41) - 1],
    ['one', 'an arrival-timed line', tab => tab.locator('[data-part="body"][data-clip-id="clip-44"]:visible').first().click(), clipTime(44) - 1]]) {
    book = kind; const tab = await open(1440, 900); await watchButton(tab).click(); const view = await viewerFrame(tab);
    const held = []; let release; const gate = new Promise(done => { release = done; });
    await view.evaluate(t => viewer.user({ t }), clipTime(37) + 1);
    await until(async () => await tab.locator('.playing-line[data-clip-id="clip-37"]:visible').count() > 0, 'the sheet of line 37 is open');
    await tab.route('**/api/screenplay/paper?**', async route => { if (held.push(route) === 1) await gate; await route.continue().catch(() => {}); }); // Holds the rewind's own read.
    await view.evaluate(() => { viewer.received.length = 0; });
    await tab.locator('.viewer-dock').getByRole('button', { name: 'Rewind half a page', exact: true }).click();
    await until(() => held.length === 1, `${what}: the rewind is reading a sheet`);
    await go(tab);
    const seeks = () => view.evaluate(() => viewer.received.filter(cmd => cmd.type === 'seek').map(cmd => cmd.t));
    await until(async () => (await seeks()).includes(want), `${what}: sought`);
    release(); await tab.waitForLoadState('networkidle'); await tab.waitForTimeout(300);
    assert.deepEqual(await seeks(), [want], `${what} during a rewind: the demo stays there`);
    await tab.context().close();
  }
  book = 'one';

  // 5. Pictures to look at.
  if (shots) for (const width of [375, 650, 800, 1024, 1440, 1920]) {
    const height = width === 375 ? 812 : width === 1024 ? 768 : width === 1920 ? 1080 : 900;
    const shot = async (tab, what) => { await tab.waitForTimeout(600); await tab.screenshot({ path: `${shots}/transcript-${width}-${what}.png` }); };
    const tab = await open(width, height, { touch: width < 700 });
    await shot(tab, 'closed');
    await menuButton(tab).click(); await shot(tab, 'menu'); await tab.keyboard.press('Escape');
    await watchButton(tab).click(); const view = await viewerFrame(tab);
    const place = await tab.locator('.viewer-dock').evaluate(node => ['beside', 'strip'].find(is => node.classList.contains('is-' + is)));
    await view.evaluate(([t, follow]) => viewer.user({ t, follow }), [clipTime(4) + 1, B]);
    await shot(tab, place);
    await tab.evaluate(() => scrollTo(0, 0)); await menuButton(tab).click(); await shot(tab, place + '-menu'); await tab.keyboard.press('Escape');
    {
      await tab.getByRole('button', { name: 'Theater mode', exact: true }).click();
      await shot(tab, 'theater');
      await tab.evaluate(() => scrollTo(0, 0)); await menuButton(tab).click(); await shot(tab, 'theater-menu');
    }
    await tab.context().close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
console.log('watch page browser ok');

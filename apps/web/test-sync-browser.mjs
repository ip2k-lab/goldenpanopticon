// Local browser test of the synced screenplay (item-3 design section 8, stage 3).
// Serves the built web app (`npm run build` first) with a synthetic API and a stub
// /watch/ page that speaks protocol v1 like table (iii). Synthetic data only; no
// archive, network or external request. Keyboard only: every host action is a
// focused control and a key press.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

// PLAYWRIGHT_MODULE, when set, must name playwright's ESM entry (`.../playwright/index.mjs`):
// under a dynamic import its CommonJS `index.js` leaves `chromium` undefined.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = resolve('dist');
const DEMO = 'ab'.repeat(32);
const A = (76561197960265728n + 987654321n).toString(), C = (76561197960265728n + 4343n).toString();
const expires = new Date(Date.now() + 3_600_000).toISOString();
const base = { demo_id: DEMO, recorded_at: null, round_time_ms: null, source_ordinal: 1, words: [], map: 'test_map' };
const lines = [
  { ...base, clip_id: 'clip-timed', speaker_name: 'Speaker One', steam_id: A, transcript: 'timed line', demo_time_ms: 61_000, duration_ms: 3000, audio_url: '/api/clips/clip-timed/audio?token=tok' },
  // No exact start, only its first packet's arrival (GP db/030): 100 s on the demo axis.
  { ...base, clip_id: 'clip-arrival', speaker_name: 'Speaker Four', steam_id: C, transcript: 'arrival line', demo_time_ms: null, duration_ms: 3000,
    demo_start_sample: null, pcm_sample_rate: 24_000, arrival_start_sample: 2_400_000, arrival_start_basis: 'first_packet_arrival_tick', audio_url: '/api/clips/clip-arrival/audio?token=tok',
    words: ['arrival', 'line'].map((text, word_index) => ({ word_index, text, start_sample: word_index * 36_000, end_sample: word_index * 36_000 + 12_000,
      sample_rate: 24_000, playable: true, boundary_status: 'exact', start_seconds: word_index * 1.5 })) },
  { ...base, clip_id: 'clip-untimed', speaker_name: 'Speaker Two', steam_id: A, transcript: 'untimed line', demo_time_ms: null, audio_url: '/api/clips/clip-untimed/audio?token=tok' },
  { ...base, clip_id: 'clip-later', speaker_name: 'Speaker Three', steam_id: C, transcript: 'later line', demo_time_ms: 150_000, duration_ms: 4000, audio_url: '/api/clips/clip-later/audio?token=tok' },
];
const page = { token: 'tok', snapshot: 'snap', expires, scope: { demoId: DEMO }, next: null, previous: null, lines, total_entries: lines.length };
// As the API's `projection=compact` (the demo table): no duration and no sample fields, so no arrival start.
const compactLines = lines.map(({ duration_ms, demo_start_sample, pcm_sample_rate, arrival_start_sample, arrival_start_basis, ...line }) => line);
const documentBody = { token: 'tok', snapshot: 'snap', showEvents: false, scope: { demoId: DEMO }, expires,
  entries: lines.map(line => ({ type: 'voice', line })), total_entries: lines.length };
const paper = { token: 'tok', snapshot: 'snap', expires, scope: { demoId: DEMO }, publicationId: 'pub', policyRevision: 'pol', totalPages: 1,
  totalEntries: lines.length, contents: [], entries: lines.map((line, index) => ({ index, entry: { type: 'voice', line } })),
  page: { number: 1, castAvatars: [], elements: lines.flatMap((line, index) => [
    { kind: 'text', text: line.speaker_name.toUpperCase(), x: 266.4, y: 120 + index * 72, fontSize: 12, baseline: 'alphabetic', align: 'left', part: 'speaker', entryIndex: index, words: [] },
    { kind: 'text', text: line.transcript, x: 180, y: 144 + index * 72, fontSize: 12, baseline: 'alphabetic', align: 'left', part: 'body', entryIndex: index, words: [] }]) } };
// A longer synthetic screenplay for the viewer's panel: three sheets of eight lines, with one map in Contents or two.
const LONG = 'cd'.repeat(32), PER = 8;
const said = ['They are coming through the side door.', 'I can hold this corner for a minute.', 'Watch the stairs on the left.', 'Nobody is behind us, keep going.',
  'Two of them went back to the bridge.', 'Wait for me before you push.', 'I need help on the cart, right now.', 'That was closer than I wanted.'];
const longLines = Array.from({ length: 3 * PER }, (_, n) => ({ ...base, demo_id: LONG, clip_id: 'long-' + n, speaker_name: ['Speaker One', 'Speaker Two', 'Speaker Three'][n % 3],
  steam_id: n % 2 ? A : C, transcript: said[n % said.length], demo_time_ms: 20_000 + n * 10_000, duration_ms: 8000, audio_url: `/api/clips/long-${n}/audio?token=long` }));
let maps = 1;
const contents = () => [{ kind: 'map', label: 'test_map', recordedAt: null, pageNumber: 1, entryIndex: 0 }, { kind: 'round', label: 'Round 1 begins', pageNumber: 1, entryIndex: 1 },
  { kind: 'capture', label: 'First point is captured', pageNumber: 2, entryIndex: PER },
  ...(maps > 1 ? [{ kind: 'map', label: 'second_map', recordedAt: null, pageNumber: 3, entryIndex: 2 * PER }, { kind: 'round', label: 'Round 1 begins', pageNumber: 3, entryIndex: 2 * PER + 1 }] : [])];
const longScope = { token: 'long', snapshot: 'snap', expires, scope: { demoId: LONG } };
function longPaper(query) {
  const at = longLines.findIndex(line => line.clip_id === query.get('clip_id'));
  const number = at >= 0 ? Math.floor(at / PER) + 1 : Number(query.get('page') || 1), from = (number - 1) * PER;
  const text = (value, x, y, part, entryIndex, words = []) => ({ kind: 'text', text: value, x, y, fontSize: 12, baseline: 'alphabetic', align: 'left', part, entryIndex, words });
  const own = longLines.slice(from, from + PER).map((line, offset) => ({ index: from + offset, entry: { type: 'voice', line } }));
  return { ...longScope, publicationId: 'pub', policyRevision: 'pol', totalPages: 3, totalEntries: longLines.length, contents: contents(), entries: own,
    page: { number, castAvatars: [], elements: [text(number + '.', 504, 48, 'pageNumber', null), ...own.flatMap(({ index, entry }, row) => [
      text(entry.line.speaker_name.toUpperCase(), 266.4, 96 + row * 80, 'speaker', index), text(entry.line.transcript, 180, 110 + row * 80, 'body', index)])] } };
}
const shots = process.env.SYNC_SCREENSHOTS;
const requests = [];
// The operator's DEMO_WATCH_LINK switch as GET /api/sessions serves it: 'on', 'off' or 'error' (HTTP 500).
let watchLink = 'on';
// False: GET /api/screenplay/document answers 500, so the page has no time index.
let documentUp = true;
// False: the viewer does not know the mix command.
let balances = true;

// The stub viewer: loads ?demo= itself, takes load/seek/play/pause/follow, reports `state`.
const viewer = `<!doctype html><html><body style="margin:0;height:100vh;background:linear-gradient(#31404a,#5c4a37);color:#ddd;font:5vw sans-serif;display:grid;place-items:center">Synthetic demo<script>
const q = new URLSearchParams(location.search);
const v = window.viewer = { demo: q.get('embed') === '1' ? q.get('demo') : null, phase: 'idle', t: 0, playing: false, applied: null,
  follow: null, cause: 'clock', received: [], stalled: false, pct: 0, muted: false, mix: 0, document: Math.random() };
function send() {
  if (v.stalled || parent === window) return;
  parent.postMessage({ v: 1, type: 'state', demo: v.phase === 'idle' ? null : v.demo, phase: v.phase, ...(v.phase === 'loading' ? { pct: v.pct } : {}),
    t: v.t, playing: v.playing, rate: 1, duration: 300, follow: v.follow, followOk: !!v.follow, audio: 'on', applied: v.applied, cause: v.cause, muted: v.muted, ...(v.mix === null ? {} : { mix: v.mix }) }, location.origin);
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
  if (cmd.type === 'load') { v.demo = cmd.demo; v.phase = 'loading'; v.pct = 50; send(); setTimeout(() => { v.phase = 'ready'; apply(cmd); }, 150); }
  else if (cmd.type === 'seek') setTimeout(() => apply(cmd), 80);
  else if (cmd.type === 'play' || cmd.type === 'pause') { v.playing = cmd.type === 'play'; v.applied = cmd.id; v.cause = 'cmd'; send(); }
  else if (cmd.type === 'mute') { v.muted = cmd.muted; if (v.phase === 'ready' || v.phase === 'ended') v.applied = cmd.id; v.cause = 'cmd'; send(); }
  else if (cmd.type === 'mix') { v.mix = cmd.mix; if (v.phase === 'ready' || v.phase === 'ended') v.applied = cmd.id; v.cause = 'cmd'; send(); }
  else if (cmd.type === 'follow') { v.follow = cmd.steamId64; v.applied = cmd.id; send(); }
});
v.user = (change) => { Object.assign(v, change, { cause: 'user' }); v.userSentAt = performance.timeOrigin + performance.now(); send(); };
v.stall = ms => { v.stalled = true; setTimeout(() => { v.stalled = false; send(); }, ms); };
setTimeout(() => { v.phase = 'loading'; v.pct = 10; send(); }, 30);
let last = 0;
setInterval(() => {
  const now = performance.now();
  if (v.playing && !v.stalled) v.t += (now - last) / 1000;
  if (v.playing || now - last > 900) { last = now; send(); }
}, 100);
</script></body></html>`;

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  requests.push(u.pathname + u.search);
  const json = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/watch/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(balances ? viewer : viewer.replace('mix: 0', 'mix: null')); return; }
  // As the deployed API: the demo record carries no switch; the session list does.
  if (u.pathname === `/api/demos/${DEMO}`) return json({ id: DEMO, name: 'synthetic.dem', map: 'test_map', recorded_at: null, watchable: true, url: `https://demos.example.test/${DEMO}.dem`, bytes: 1 });
  if (u.pathname === `/api/demos/${LONG}`) return json({ id: LONG, name: 'synthetic-long.dem', map: 'test_map', recorded_at: null, watchable: true, url: `https://demos.example.test/${LONG}.dem`, bytes: 1 });
  if (u.searchParams.get('token') === 'long' || u.searchParams.get('demoId') === LONG) {
    if (u.pathname === '/api/screenplay/document') return json({ ...longScope, showEvents: u.searchParams.get('showEvents') === '1', entries: longLines.map(line => ({ type: 'voice', line })), total_entries: longLines.length });
    if (u.pathname === '/api/screenplay/paper') return json(longPaper(u.searchParams));
    if (u.pathname === '/api/screenplay') return json({ ...longScope, next: null, previous: null, lines: longLines, total_entries: longLines.length, located_clip_id: u.searchParams.get('clipId') ?? undefined });
  }
  if (u.pathname === '/api/sessions') {
    if (watchLink === 'error') return json({ error: 'unavailable' }, 500);
    return json({ sessions: [], total: 0, page: 0, next: false, token: 'session', watch_link: watchLink === 'on' });
  }
  if (u.pathname === '/api/screenplay/document' && !documentUp) return json({ error: 'unavailable' }, 500);
  if (u.pathname === '/api/screenplay/document') return json({ ...documentBody, showEvents: u.searchParams.get('showEvents') === '1' });
  if (u.pathname === '/api/screenplay/paper') return json(paper);
  if (u.pathname === '/api/screenplay') return json(u.searchParams.get('projection') === 'compact' ? { ...page, lines: compactLines } : page);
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
const timings = {};
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => {
    HTMLMediaElement.prototype.play = function () { this.__playing = true; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
    HTMLMediaElement.prototype.pause = function () { if (this.__playing) { this.__playing = false; this.dispatchEvent(new Event('pause')); } };
    localStorage.setItem('panopticon.site-muted', '1');
  });
  const tab = await context.newPage();
  const errors = [];
  tab.on('pageerror', error => errors.push(String(error)));
  await tab.goto(`${origin}/#transcript?demoId=${DEMO}&view=table`);
  const press = async (locator, key = 'Enter') => { await locator.focus(); await tab.keyboard.press(key); };
  const hostPlaying = () => tab.evaluate(() => [...document.querySelectorAll('audio')].filter(audio => audio.__playing).length);
  const frame = async () => {
    for (;;) {
      const found = tab.frames().find(f => f.url().includes('/watch/'));
      if (found && await found.evaluate(() => !!window.viewer).catch(() => false)) return found;
      await tab.waitForTimeout(20);
    }
  };
  const received = async () => (await frame()).evaluate(() => window.viewer.received);
  const until = async (check, label, ms = 3000, on = tab) => {
    const start = Date.now();
    for (;;) { if (await check()) return Date.now() - start; if (Date.now() - start > ms) assert.fail('timed out: ' + label); await on.waitForTimeout(20); }
  };

  await tab.getByRole('button', { name: 'Play clip by Speaker One' }).waitFor();
  const toggle = tab.getByRole('button', { name: 'Watch', exact: true });
  await toggle.waitFor();
  // Watch sits in the tools row with the PDF and help buttons: one row, no taller than them, a little wider, glowing until pressed.
  const row = await tab.evaluate(() => {
    const tools = document.querySelector('.transcript-view-tools'), box = node => node.getBoundingClientRect();
    const watch = tools.querySelector('.reader-sync-toggle'), pdf = tools.querySelector('.pdf-button'), help = tools.querySelector('.transcript-help');
    const mid = node => box(node).top + box(node).height / 2;
    return { inTools: !!watch, sameRow: Math.abs(mid(watch) - mid(pdf)) < 8 && Math.abs(mid(watch) - mid(help)) < 8,
      height: box(watch).height, helpHeight: box(help).height, width: box(watch).width, helpWidth: box(help).width, toolsHeight: box(tools).height,
      titleHeight: box(document.querySelector('.transcript-title')).height, glow: getComputedStyle(watch, '::before').animationName !== 'none',
      hit: (() => { const hit = getComputedStyle(watch, '::after'); return parseFloat(hit.height); })() };
  });
  assert.ok(row.inTools && row.sameRow, 'Watch shares the PDF and help row');
  assert.ok(row.height >= row.helpHeight && row.height <= 44 && row.width > row.helpWidth, 'Watch is about the size of the icons, a little wider');
  assert.ok(row.hit >= 44 && row.toolsHeight <= 44.5 && row.titleHeight < 1, 'a 44px touch target and no empty row left behind');
  assert.ok(row.glow, 'Watch glows while closed');
  // Phones: Watch arrives after the demo check. PDF and help keep their place, so a tap aimed at either never lands on Watch;
  // under 410px the three share a second row from the start.
  const mark = requests.length;
  for (const width of [375, 414, 360]) {
    const phone = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: true });
    await phone.addInitScript(() => localStorage.setItem('panopticon.site-muted', '1'));
    const late = await phone.newPage();
    await late.route('**/api/demos/**', async route => { await new Promise(done => setTimeout(done, 800)); await route.continue(); });
    await late.goto(`${origin}/#transcript?demoId=${DEMO}&view=table`);
    const spots = () => late.evaluate(() => ['.pdf-button', '.transcript-view-tools > .transcript-help'].map(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return { selector, x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }));
    await late.locator('.pdf-button').waitFor();
    assert.equal(await late.locator('.reader-sync-toggle').count(), 0, `${width}: Watch not shown yet`);
    const before = await spots();
    await late.locator('.reader-sync-toggle').waitFor();
    await late.waitForTimeout(300);
    for (const spot of before) {
      const hit = await late.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.reader-sync-toggle, .pdf-button, .transcript-help')?.className ?? '', spot);
      assert.ok(hit && !hit.includes('reader-sync-toggle'), `${width}: a tap on ${spot.selector} after Watch arrives does not hit Watch`);
    }
    const after = await spots();
    before.forEach((spot, index) => assert.ok(Math.abs(spot.x - after[index].x) < 1 && Math.abs(spot.y - after[index].y) < 1, `${width}: ${spot.selector} did not move when Watch arrived`));
    assert.ok(await late.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 16), `${width}: no horizontal overflow from the toolbar`);
    await phone.close();
  }
  requests.splice(mark); // these page loads are not part of the request accounting below
  await press(toggle);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await toggle.evaluate(node => getComputedStyle(node, '::before').display), 'none', 'no glow while the viewer is open');
  const iframe = tab.locator('iframe[title="Demo viewer"]');
  await iframe.waitFor();
  assert.equal(await iframe.getAttribute('allow'), 'autoplay');
  assert.equal(new URL(await iframe.getAttribute('src'), origin).search, `?embed=1&demo=${DEMO}`);
  await until(async () => (await received()).some(cmd => cmd.type === 'load'), 'load sent');
  // Control-API contract: with no speaker to follow, `load` carries `follow: null` (the viewer must accept it).
  const load = (await received()).find(cmd => cmd.type === 'load');
  assert.ok('follow' in load && load.follow === null, 'load sends follow: null');
  // The switch came from one bare GET /api/sessions for the page.
  assert.deepEqual(requests.filter(url => url.split('?')[0] === '/api/sessions'), ['/api/sessions'], 'one session-list request');
  await tab.getByRole('button', { name: 'Play', exact: true }).waitFor();
  // Wide: side by side by default, clear of the page (the panel's own section is below).
  const beside = on => on.evaluate(() => {
    const dock = document.querySelector('.viewer-dock').getBoundingClientRect(), page = document.querySelector('.physical-sheet, .voice-table-scroll').getBoundingClientRect();
    return { gap: dock.left - page.right, top: dock.top - page.top, right: innerWidth - dock.right, page: page.width, dock: dock.width };
  });
  const tableSpread = await beside(tab);
  assert.ok(tableSpread.gap >= 16 && tableSpread.right >= 0, 'the viewer is beside the table ' + JSON.stringify(tableSpread));
  // The site is muted: the viewer is told after its first command, before anything can play.
  const first = (await received()).map(cmd => cmd.type);
  assert.deepEqual(first.slice(0, 2), ['load', 'mute'], 'mute follows the first load'); assert.equal((await received())[1].muted, true);
  // The index uses the page's own event filter: the signed token binds it.
  const shown = requests.find(url => url.startsWith('/api/screenplay?'))?.match(/showEvents=([01])/)?.[1];
  assert.ok(shown && requests.some(url => url.startsWith('/api/screenplay/document?') && url.includes('showEvents=' + shown)), 'index fetched');

  // A line click: seek 1 s early, playing, following the speaker; applied within 2 s.
  await press(tab.getByRole('button', { name: 'Play clip by Speaker One' }));
  timings.lineClickApplied = await until(async () => {
    const v = await (await frame()).evaluate(() => window.viewer);
    const seek = v.received.findLast(cmd => cmd.type === 'seek');
    return seek && v.applied === seek.id && v.playing;
  }, 'seek applied', 2000);
  const seek = (await received()).findLast(cmd => cmd.type === 'seek');
  assert.deepEqual({ t: seek.t, play: seek.play, follow: seek.follow }, { t: 60, play: true, follow: A });
  assert.equal(typeof seek.follow, 'string');
  await tab.getByRole('button', { name: 'Pause playback' }).waitFor();
  await until(async () => await tab.locator('[data-clip-id="clip-timed"]').getAttribute('aria-current') === 'location', 'highlight by time');

  // An arrival-timed line, whose table row carries no time: the same seek, and the viewer is never paused for a page clip.
  assert.ok(requests.some(url => url.startsWith('/api/screenplay?') && url.includes('projection=compact')), 'the table reads the compact projection');
  assert.match(await tab.locator('[data-clip-id="clip-arrival"] [data-player-name]').getAttribute('aria-label'), /watch from this line$/, 'the name says what a click does');
  const beforeArrival = (await received()).length;
  await press(tab.getByRole('button', { name: 'Play clip by Speaker Four' }));
  await until(async () => (await received()).slice(beforeArrival).some(cmd => cmd.type === 'seek'), 'arrival line seeks', 2000);
  const arrivalCmds = (await received()).slice(beforeArrival);
  assert.deepEqual(arrivalCmds.map(cmd => cmd.type), ['seek'], 'one seek and no pause');
  assert.deepEqual({ t: arrivalCmds[0].t, play: arrivalCmds[0].play, follow: arrivalCmds[0].follow }, { t: 99, play: true, follow: C });
  await until(async () => await tab.locator('[data-clip-id="clip-arrival"]').getAttribute('aria-current') === 'location', 'the arrival line is highlighted by time');
  assert.equal(await hostPlaying(), 0, 'the page plays nothing for an arrival line');
  // One of its words: the line's start from the index plus the word's own 1.5 s.
  await tab.getByLabel('Selection', { exact: true }).selectOption('line');
  const beforeWord = (await received()).length;
  await press(tab.locator('[data-word-key="clip-arrival:1"]'));
  const wordSeek = async () => (await received()).slice(beforeWord).find(cmd => cmd.type === 'seek');
  await until(async () => { const sent = await wordSeek(); return sent && (await frame()).evaluate(id => window.viewer.applied === id, sent.id); }, 'arrival word seek applied', 2000);
  assert.equal((await wordSeek()).t, 101.5, 'the word, not the line');
  await tab.getByLabel('Selection', { exact: true }).selectOption('playback');

  // Viewer pause and scrub mirror on the host: latency from the viewer's `state` to the host control changing.
  await tab.evaluate(() => { window.__mirrored = new Promise(resolve => {
    const observer = new MutationObserver(() => { if (document.querySelector('[aria-label="Play"]')) { observer.disconnect(); resolve(performance.timeOrigin + performance.now()); } });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true }); }); });
  await (await frame()).evaluate(() => window.viewer.user({ playing: false }));
  timings.viewerPauseMirrored = Math.round(await tab.evaluate(() => window.__mirrored) - await (await frame()).evaluate(() => window.viewer.userSentAt));
  assert.ok(timings.viewerPauseMirrored <= 200, 'pause mirrored within 200 ms of the state message');
  await (await frame()).evaluate(() => window.viewer.user({ t: 151 }));
  await until(async () => await tab.locator('[data-clip-id="clip-later"]').getAttribute('aria-current') === 'location', 'scrub moves the highlight');
  const seeksBefore = (await received()).filter(cmd => cmd.type === 'seek').length;

  // Play from the dock, then an untimed line: the viewer pauses and the clip plays on the page.
  await press(tab.getByRole('button', { name: 'Play', exact: true }));
  await until(async () => (await frame()).evaluate(() => window.viewer.playing), 'viewer plays');
  assert.equal(await hostPlaying(), 0, 'no host media while the viewer plays');
  await press(tab.getByRole('button', { name: 'Play clip by Speaker Two' }));
  await until(async () => !(await (await frame()).evaluate(() => window.viewer.playing)), 'viewer paused for the untimed line');
  await until(async () => await hostPlaying() === 1, 'untimed clip plays on the page');
  assert.ok((await tab.locator('.line-player audio').getAttribute('src')).includes('clip-untimed'));
  const tail = (await received()).slice(-1)[0];
  assert.equal(tail.type, 'pause');
  // The viewer's own play stops the page's clip first: never double audio.
  await (await frame()).evaluate(() => window.viewer.user({ playing: true }));
  await until(async () => await hostPlaying() === 0, 'LinePlayer stopped by the viewer play');

  // A 2-second viewer stall ends with the host adopting the viewer's clock: no host seek.
  await (await frame()).evaluate(() => window.viewer.stall(2000));
  await tab.waitForTimeout(2600);
  assert.equal((await received()).filter(cmd => cmd.type === 'seek').length, seeksBefore, 'no seek after the stall');
  await tab.getByRole('button', { name: 'Pause playback' }).waitFor();

  // A forged message from the page itself is ignored.
  await tab.evaluate(([demo]) => window.postMessage({ v: 1, type: 'state', demo, phase: 'ready', t: 1, playing: false, rate: 1, follow: null,
    followOk: false, audio: 'on', applied: null, cause: 'user' }, '*'), [DEMO]);
  await tab.waitForTimeout(300);
  await tab.getByRole('button', { name: 'Pause playback' }).waitFor();

  // Page hidden: the viewer pauses, and stays paused when the page returns.
  await tab.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
  await until(async () => !(await (await frame()).evaluate(() => window.viewer.playing)), 'hidden pauses');
  await tab.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); });
  await tab.waitForTimeout(400);
  assert.equal(await (await frame()).evaluate(() => window.viewer.playing), false, 'never auto-resume');

  // Unfollow is a keyboard control; Close leaves the synced view.
  await (await frame()).evaluate(() => window.viewer.user({ follow: null }));
  await press(tab.getByRole('button', { name: 'Close demo viewer' }));
  await iframe.waitFor({ state: 'detached' });
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true, 'Close returns focus to the Watch toggle');
  assert.deepEqual(errors, []);
  await context.close();

  // The operator's switch off, or the session list failing: no Watch toggle and no dock (fail closed).
  for (const mode of ['off', 'error']) {
    watchLink = mode;
    const from = requests.length;
    const closed = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const closedErrors = [];
    closed.on('pageerror', error => closedErrors.push(String(error)));
    await closed.goto(`${origin}/#transcript?demoId=${DEMO}&view=table`);
    await closed.getByRole('button', { name: 'Play clip by Speaker One' }).waitFor();
    const seen = () => requests.slice(from).map(url => url.split('?')[0]);
    await until(async () => seen().includes('/api/sessions') && seen().includes(`/api/demos/${DEMO}`), `${mode}: both requests made`, 3000, closed);
    await closed.waitForTimeout(500); // Let both responses settle before looking for the toggle.
    assert.equal(await closed.getByRole('button', { name: 'Watch', exact: true }).count(), 0, `${mode}: no Watch toggle`);
    assert.equal(await closed.locator('.viewer-dock, iframe[title="Demo viewer"]').count(), 0, `${mode}: no dock`);
    assert.deepEqual(closedErrors, []);
    await closed.close();
  }

  // No time index (the full document is refused): the table cannot place an arrival line, so it plays on the page as an untimed line does.
  watchLink = 'on'; documentUp = false;
  {
    const plain = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await plain.addInitScript(() => {
      HTMLMediaElement.prototype.play = function () { this.__playing = true; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
      HTMLMediaElement.prototype.pause = function () { this.__playing = false; };
    });
    await plain.goto(`${origin}/#transcript?demoId=${DEMO}&view=table`);
    const watch = plain.getByRole('button', { name: 'Watch', exact: true });
    await watch.waitFor(); await watch.focus(); await plain.keyboard.press('Enter');
    const viewerIn = () => plain.frames().find(f => f.url().includes('/watch/'));
    await until(async () => !!await viewerIn()?.evaluate(() => window.viewer?.phase === 'ready').catch(() => false), 'viewer ready', 3000, plain);
    await plain.getByRole('button', { name: 'Play clip by Speaker Four' }).focus(); await plain.keyboard.press('Enter');
    await until(() => plain.evaluate(() => [...document.querySelectorAll('audio')].some(audio => audio.__playing)), 'no index: the clip plays on the page', 3000, plain);
    const sent = await viewerIn().evaluate(() => window.viewer.received);
    assert.equal(sent.some(cmd => cmd.type === 'seek'), false, 'no index: no seek');
    await plain.close();
  }
  documentUp = true;

  // The session list's own recording of the switch (no second request) is covered in test-watch-link.ts:
  // this stub does not serve the home page's other panels.
  watchLink = 'on';

  // The paper reader (the default view of a demo screenplay), wide and narrow.
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const paperTab = await browser.newPage({ viewport });
    const paperErrors = [];
    paperTab.on('pageerror', error => paperErrors.push(String(error)));
    await paperTab.addInitScript(() => {
      HTMLMediaElement.prototype.play = function () { this.__playing = true; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
      HTMLMediaElement.prototype.pause = function () { this.__playing = false; };
    });
    await paperTab.goto(`${origin}/#transcript?demoId=${DEMO}`);
    const watch = paperTab.getByRole('button', { name: 'Watch', exact: true });
    await watch.waitFor();
    await watch.focus(); await paperTab.keyboard.press('Enter');
    await paperTab.getByRole('button', { name: 'Play', exact: true }).waitFor();
    assert.equal(await paperTab.locator('.viewer-dock').evaluate(node => node.classList.contains('is-beside')), viewport.width > 1100);
    assert.equal(await paperTab.locator('.viewer-dock').evaluate(node => getComputedStyle(node).position), 'sticky');
    const entry = paperTab.locator('[data-entry-start="true"][data-clip-id="clip-timed"]:visible').first();
    await entry.focus(); await paperTab.keyboard.press('Enter');
    await paperTab.getByRole('button', { name: 'Pause playback' }).waitFor();
    await paperTab.locator('.playing-line[data-clip-id="clip-timed"]:visible').first().waitFor();
    const viewerFrame = paperTab.frames().find(f => f.url().includes('/watch/'));
    // A click before the load was sent rides on the load itself; later, it is a seek.
    const seekCmd = (await viewerFrame.evaluate(() => window.viewer.received)).findLast(cmd => (cmd.type === 'seek' || cmd.type === 'load') && 't' in cmd);
    assert.deepEqual({ t: seekCmd.t, play: seekCmd.play, follow: seekCmd.follow }, { t: 60, play: true, follow: A });
    // The dock must not cover the highlighted line.
    const covered = await paperTab.evaluate(() => {
      const dock = document.querySelector('.viewer-dock').getBoundingClientRect();
      const line = [...document.querySelectorAll('.playing-line')].find(node => node.getClientRects().length).getBoundingClientRect();
      return line.bottom > dock.top && line.top < dock.bottom && line.right > dock.left && line.left < dock.right;
    });
    assert.equal(covered, false, 'the dock covers the highlighted line at ' + viewport.width);
    if (viewport.width > 1100) assert.ok(await paperTab.evaluate(() => document.querySelector('.viewer-dock').getBoundingClientRect().left
      >= document.querySelector('.physical-paper').getBoundingClientRect().right), 'the viewer is beside the paper, clear of it');
    if (shots) await paperTab.screenshot({ path: `${shots}/sync-paper-${viewport.width}.png` });
    if (viewport.width <= 1100) {
      // A long reader: the dock sticks below the sticky site header, and a highlighted line it covers is
      // moved out from under it. Let the reveal after the line click settle first.
      await paperTab.waitForTimeout(700);
      // A spacer child, not padding: a sticky box is held inside its containing block's content box.
      await paperTab.evaluate(() => { const spacer = document.createElement('div'); spacer.style.height = '3000px'; document.querySelector('.reader-page').append(spacer); });
      const dockTop = await paperTab.locator('.viewer-dock').evaluate(node => node.getBoundingClientRect().top + scrollY);
      const lineTop = await paperTab.evaluate(() => [...document.querySelectorAll('[data-clip-id="clip-timed"]')].find(n => n.getClientRects().length).getBoundingClientRect().top + scrollY);
      await paperTab.evaluate(y => window.scrollTo(0, y), Math.round(lineTop - 150));
      await paperTab.waitForTimeout(150);
      const [stuckAt, headerBottom, lineNow, dockBottom] = await paperTab.evaluate(() => [
        document.querySelector('.viewer-dock').getBoundingClientRect().top, document.querySelector('main > .site-header').getBoundingClientRect().bottom,
        [...document.querySelectorAll('[data-clip-id="clip-timed"]')].find(n => n.getClientRects().length).getBoundingClientRect().top,
        document.querySelector('.viewer-dock').getBoundingClientRect().bottom]);
      assert.ok(Math.abs(stuckAt - headerBottom) <= 1, `the dock sticks just below the site header (${stuckAt} vs ${headerBottom})`);
      assert.ok(lineNow < dockBottom, 'setup: the highlighted line is under the dock');
      assert.ok(lineTop - 150 > dockTop);
      if (shots) await paperTab.screenshot({ path: `${shots}/sync-paper-${viewport.width}-covered.png` });
      await viewerFrame.evaluate(() => window.viewer.user({ t: 151 }));
      await paperTab.locator('.playing-line[data-clip-id="clip-later"]:visible').first().waitFor();
      await viewerFrame.evaluate(() => window.viewer.user({ t: 61 }));
      await paperTab.locator('.playing-line[data-clip-id="clip-timed"]:visible').first().waitFor();
      await paperTab.waitForTimeout(700);
      const stillCovered = await paperTab.evaluate(() => {
        const dock = document.querySelector('.viewer-dock').getBoundingClientRect();
        const line = [...document.querySelectorAll('.playing-line')].find(node => node.getClientRects().length).getBoundingClientRect();
        return line.bottom > dock.top && line.top < dock.bottom;
      });
      assert.equal(stillCovered, false, 'the highlighted line is moved out from under the sticky dock');
      if (shots) await paperTab.screenshot({ path: `${shots}/sync-paper-${viewport.width}-revealed.png` });
    }
    // An arrival-timed line on the paper: sought, followed and highlighted like the exact one above.
    const sentBefore = (await viewerFrame.evaluate(() => window.viewer.received)).length;
    const arrival = paperTab.locator('[data-entry-start="true"][data-clip-id="clip-arrival"]:visible').first();
    await arrival.focus(); await paperTab.keyboard.press('Enter');
    const sentSince = async () => (await viewerFrame.evaluate(() => window.viewer.received)).slice(sentBefore);
    await until(async () => (await sentSince()).some(cmd => cmd.type === 'seek'), 'paper arrival line seeks', 2000, paperTab);
    assert.deepEqual((await sentSince()).map(({ type, t, play, follow }) => ({ type, t, play, follow })), [{ type: 'seek', t: 99, play: true, follow: C }]);
    await paperTab.locator('.playing-line[data-clip-id="clip-arrival"]:visible').first().waitFor();
    assert.equal(await paperTab.evaluate(() => [...document.querySelectorAll('audio')].some(audio => audio.__playing)), false);
    assert.deepEqual(paperErrors, []);
    await paperTab.close();
  }

  await panelSection();
} finally {
  await browser.close();
  server.close();
}

// The viewer's layouts: beside the page, theater and full screen, one document throughout, remembered,
// never over the spoken line; the screenplay player's controls; Contents only with several maps.
async function panelSection() {
  const escapes = [];
  const open = async (viewport, { view = '', touch = false, place, fullscreen = 'real', mix } = {}) => {
    const context = await browser.newContext({ viewport, hasTouch: touch });
    await context.addInitScript(([stored, fullscreen, mix]) => {
      HTMLMediaElement.prototype.play = function () { this.__playing = true; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
      HTMLMediaElement.prototype.pause = function () { this.__playing = false; };
      if (stored && !sessionStorage.seeded) { sessionStorage.seeded = '1'; localStorage.setItem('panopticon.viewer-panel', stored); }
      if (mix) localStorage.setItem('panopticon.site-mix', mix);
      if (fullscreen === 'none') delete Element.prototype.requestFullscreen; // An iPhone.
      if (fullscreen === 'refuses') Element.prototype.requestFullscreen = () => Promise.reject(new TypeError('refused'));
    }, [place, fullscreen, mix]);
    const tab = await context.newPage(), errors = [];
    tab.on('pageerror', error => errors.push(String(error)));
    // Headless Chrome keeps the window's size in full screen. A real one gets the screen's, and its own back after the animation.
    if (fullscreen === 'resizes') {
      await tab.exposeFunction('windowSize', async big => { await tab.setViewportSize(big ? { width: 1728, height: 1117 } : viewport); });
      await tab.addInitScript(() => {
        const enter = Element.prototype.requestFullscreen, leave = Document.prototype.exitFullscreen;
        Element.prototype.requestFullscreen = async function () { await enter.call(this); await window.windowSize(true); };
        Document.prototype.exitFullscreen = async function () { await leave.call(this); setTimeout(() => window.windowSize(false), 500); };
      });
    }
    await tab.goto(`${origin}/#transcript?demoId=${LONG}${view}`);
    const watch = tab.getByRole('button', { name: 'Watch', exact: true });
    await watch.waitFor();
    await tab.locator('[data-clip-id="long-0"]:visible').first().waitFor();
    const box = selector => tab.evaluate(sel => { const node = [...document.querySelectorAll(sel)].find(n => n.getClientRects().length); if (!node) return null;
      const { left, top, right, bottom, width, height } = node.getBoundingClientRect(); return { left, top, right, bottom, width, height }; }, selector);
    const api = { tab, context, errors, watch, box, dock: () => box('.viewer-dock'), sheet: () => box('.physical-sheet'),
      mode: () => tab.evaluate(() => ['beside', 'theater', 'full', 'strip'].find(name => document.querySelector('.viewer-dock')?.classList.contains('is-' + name))),
      viewer: async fn => tab.frames().find(f => f.url().includes('/watch/')).evaluate(fn), // Async: before the frame is there, a rejection that `start` waits out.
      commands: type => tab.frames().find(f => f.url().includes('/watch/')).evaluate(wanted => window.viewer.received.filter(cmd => cmd.type === wanted), type),
      start: async () => { await watch.evaluate(node => node.click()); /* Without scrolling to it first. */ await tab.locator('iframe[title="Demo viewer"]').waitFor(); await until(() => api.viewer(() => window.viewer?.phase === 'ready' && window.viewer.applied !== null).catch(() => false), 'viewer ready'); },
      layout: name => tab.getByRole('group', { name: 'Viewer layout' }).getByRole('button', { name, exact: true }),
      shot: async name => { if (shots) await tab.screenshot({ path: `${shots}/${name}.png` }); },
      settle: () => tab.waitForTimeout(80) };
    return api;
  };
  const until = async (check, label, ms = 4000) => { const start = Date.now(); while (!await check()) { if (Date.now() - start > ms) assert.fail('timed out: ' + label); await new Promise(done => setTimeout(done, 20)); } };
  const overlap = (a, b) => a.bottom > b.top && a.top < b.bottom && a.right > b.left && a.left < b.right;
  const ratio = async on => { const video = await on.box('.viewer-dock-frame'); assert.ok(Math.abs(video.width / video.height - 16 / 9) < .02, 'video ratio ' + video.width / video.height); return video; };

  // 1. The spread, its Contents, and one document through every change of the panel.
  const size = { width: 1440, height: 900 };
  maps = 1;
  const s = await open(size);
  const alone = await s.sheet();
  assert.ok(Math.abs((alone.left + alone.right) / 2 - 720) <= 1, 'alone, the page is centred');
  assert.equal(await s.tab.locator('.screenplay-contents').count(), 0, 'one map: no Contents');
  await s.start();
  assert.equal(await s.mode(), 'beside');
  let dock = await s.dock(), sheet = await s.sheet();
  assert.ok(Math.abs(dock.width - sheet.width) <= 2, 'about as wide as the page'); assert.ok(Math.abs(dock.top - sheet.top) <= 2, 'tops aligned');
  assert.ok(dock.left >= sheet.right + 16 && Math.abs(sheet.width - alone.width) <= 1, 'beside a page of unchanged size');
  await ratio(s);
  const mark = await s.viewer(() => window.viewer.document);
  await s.tab.evaluate(() => { window.__paper = document.querySelector('.physical-paper'); window.__frame = document.querySelector('.viewer-dock-frame'); });

  // The five controls in the screenplay player's order, then Unfollow and the balance's two icons; the layouts and Close are in the bar.
  assert.deepEqual(await s.tab.locator('.viewer-dock-controls button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
    ['Play from first voice in this scope', 'Rewind half a page', 'Play', 'Stop playback', 'Mute audio', 'Unfollow', 'Game only', 'Voice only']);
  assert.deepEqual(await s.tab.locator('.viewer-dock-bar button').evaluateAll(nodes => nodes.map(node => [node.getAttribute('aria-label'), node.getAttribute('aria-pressed')])),
    [['Side by side', 'true'], ['Theater mode', 'false'], ['Full screen', 'false'], ['Close demo viewer', null]]);
  const unfollow = s.tab.getByRole('button', { name: 'Unfollow' });
  assert.equal(await unfollow.isDisabled(), true, 'nobody is followed: Unfollow keeps its place');
  await until(() => s.tab.getByRole('button', { name: 'Play from first voice' }).isEnabled(), 'index');
  await s.tab.getByRole('button', { name: 'Play from first voice' }).click();
  await until(() => s.viewer(() => window.viewer.playing), 'first plays');
  assert.deepEqual((await s.commands('seek')).at(-1), { v: 1, type: 'seek', id: (await s.commands('seek')).at(-1).id, t: 19, play: true, follow: C });
  assert.equal(await unfollow.isEnabled(), true);
  await unfollow.click(); await until(async () => (await s.viewer(() => window.viewer.follow)) === null, 'unfollowed'); assert.equal(await unfollow.isDisabled(), true);
  // Rewind: from the third line on sheet 2, half a sheet back, with the demo still playing; the line shows on its own sheet.
  await s.viewer(() => window.viewer.user({ t: 20 + 10 * 10 + 1 }));
  await s.tab.locator('.playing-line[data-clip-id="long-10"]:visible').first().waitFor();
  await s.tab.getByRole('button', { name: 'Rewind half a page' }).click();
  await until(async () => (await s.commands('seek')).length >= 2, 'rewind seeks');
  const rewound = (await s.commands('seek')).at(-1);
  // Line 10 is at 270 of sheet 2: half a printable sheet (324 of 648) above it is 594 of sheet 1, and line 6 is at 590.
  assert.equal((rewound.t + 1 - 20) / 10, 6, 'the line half a sheet above, on the sheet before'); assert.equal(rewound.play, true);
  await s.tab.locator('.playing-line[data-clip-id="long-6"]:visible').first().waitFor();
  // Mute: one preference for the panel, the footer and the viewer, whichever is used.
  const footer = s.tab.locator('footer input[type="checkbox"]').first(), muted = () => s.viewer(() => window.viewer.muted);
  await s.tab.getByRole('button', { name: 'Mute audio' }).click(); await until(muted, 'muted'); assert.equal(await footer.isChecked(), true, 'the footer agrees');
  await footer.click(); await until(async () => !await muted(), 'unmuted from the footer'); await s.tab.getByRole('button', { name: 'Mute audio' }).waitFor();
  await s.viewer(() => window.viewer.user({ muted: true })); await s.tab.getByRole('button', { name: 'Unmute audio' }).waitFor(); assert.equal(await footer.isChecked(), true);
  await s.tab.getByRole('button', { name: 'Unmute audio' }).click(); await until(async () => !await muted(), 'unmuted');

  // 2. Theater: under the toolbar, as wide as the window lets it be, the page below it; by keyboard, while the demo plays.
  const played = await s.viewer(() => window.viewer.t), pressed = () => s.tab.locator('.viewer-dock-layouts [aria-pressed="true"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
  const scroll = on => on.tab.evaluate(() => scrollY), stays = async label => {
    assert.equal(await s.viewer(() => window.viewer.document), mark, label + ': the viewer was not reloaded');
    assert.ok(await s.tab.evaluate(() => window.__frame === document.querySelector('.viewer-dock-frame')), label + ': the same iframe');
    assert.deepEqual(await s.viewer(() => [window.viewer.playing, window.viewer.muted]), [true, false], label + ': plays on'); };
  const theater = async (on, viewport, label) => {
    const d = await on.dock(), tools = await on.box('.transcript-view-tools'), page = await on.box('.reader-page'); await ratio(on);
    assert.ok(tools.bottom <= d.top && d.top - tools.bottom < 40, `${label}: directly under the toolbar ${JSON.stringify([tools, d])}`); assert.ok(page.top >= d.bottom, label + ': the page is below');
    assert.ok(Math.abs(d.left + d.right - await on.tab.evaluate(() => document.documentElement.clientWidth)) <= 2 && d.left >= 7, label + ': centred in the window ' + JSON.stringify(d));
    assert.ok(d.width >= Math.min(viewport.width - 34, (viewport.height - 200) * 16 / 9), label + ': as large as fits ' + d.width);
    return d; };
  const keep = () => s.tab.evaluate(() => { window.__paper = document.querySelector('.physical-paper'); }), kept = async label => assert.ok(await s.tab.evaluate(() => window.__paper === document.querySelector('.physical-paper')), label + ': the same paper');
  await keep(); await s.layout('Theater mode').focus(); await s.tab.keyboard.press('Enter'); await s.settle();
  assert.equal(await s.mode(), 'theater'); assert.deepEqual(await pressed(), ['Theater mode']); await stays('theater'); await kept('theater');
  assert.equal(await s.layout('Theater mode').evaluate(node => node === document.activeElement), true, 'focus stays on the button');
  dock = await theater(s, size, 'theater'); assert.ok(dock.top >= 0 && dock.bottom <= size.height, 'the whole player is in the window'); await s.shot('1440-theater');
  // The demo plays on, on another sheet too: the page is not scrolled, neither at the video nor down in the script.
  const say = async n => { await s.viewer(`window.viewer.user({ t: ${20 + n * 10 + 1} })`); await s.tab.locator(`.playing-line[data-clip-id="long-${n}"]:visible`).first().waitFor(); await s.tab.waitForTimeout(700); };
  for (const down of [0, 700]) {
    await s.tab.evaluate(y => scrollBy(0, y), down); const at = await scroll(s);
    for (const n of [7, 12]) { await say(n); assert.equal(await scroll(s), at, `line ${n}, ${down} down: the page rests`); }
  }
  await s.shot('1440-theater-reading');

  // 3. Full screen, from a page that was scrolled. Escape is the browser's, also from inside the viewer; the layout and the place come back.
  const full = on => on.tab.evaluate(() => document.fullscreenElement === document.querySelector('.viewer-dock')), fills = async (on, label) => { const d = await on.dock(), view = await on.tab.evaluate(() => [innerWidth, innerHeight]);
    assert.deepEqual([d.left, d.top, Math.round(d.width), Math.round(d.height)], [0, 0, ...view], label + ': fills the screen'); const video = await on.box('.viewer-dock-frame'); assert.ok(video.height >= view[1] - 104, label + ': the video has the rest'); };
  for (const [name, mode] of [['Theater mode', 'theater'], ['Side by side', 'beside']]) for (const inside of [false, true]) {
    await s.layout(name).click(); await s.settle(); await s.tab.waitForTimeout(100);
    const at = await scroll(s), before = await s.dock(); await keep();
    await s.layout('Full screen').click(); await until(() => full(s), 'full screen'); await until(async () => await s.mode() === 'full', 'drawn full'); await s.settle();
    await fills(s, name); await stays('full screen'); assert.deepEqual(await pressed(), ['Full screen']);
    assert.ok(await s.tab.evaluate(() => !!document.querySelector('.reader-page').inert && !document.querySelector('.viewer-dock').closest('[inert]')), 'nothing behind it takes focus');
    if (inside) await s.tab.locator('.viewer-dock-frame').click(); else await s.shot('1440-full-from-' + mode);
    await s.tab.keyboard.press('Escape');
    // Headless Chrome may hand the key to the page instead of its own full screen: then end it as the browser would.
    await s.tab.waitForTimeout(200); if (await full(s)) { escapes.push(name + (inside ? ' inside' : '')); await s.tab.evaluate(() => document.exitFullscreen()); }
    await until(async () => await s.mode() === mode, 'back to ' + mode); await s.tab.waitForTimeout(200);
    assert.equal(await full(s), false); assert.equal(await scroll(s), at, `${name}: the page is where it was`); assert.deepEqual(await s.dock(), before); await stays('back'); await kept('back');
    assert.equal(await s.tab.evaluate(() => document.querySelectorAll('[inert]').length), 0);
  }
  // The button again leaves too, and another layout can be chosen from there.
  await s.layout('Full screen').click(); await until(() => full(s), 'full'); await s.layout('Full screen').click(); await until(async () => await s.mode() === 'beside' && !await full(s), 'the button leaves');
  await s.layout('Full screen').click(); await until(() => full(s), 'full'); await s.layout('Theater mode').click(); await until(async () => await s.mode() === 'theater' && !await full(s), 'to theater'); await stays('to theater');
  await s.tab.waitForTimeout(200); await theater(s, size, 'from full screen');
  assert.ok(await s.viewer(() => window.viewer.t) > played + 1, 'playback went on');

  // 4. Remembered over closing and a reload; full screen is not. A narrow window draws beside as the strip and gives it back.
  await s.tab.getByRole('button', { name: 'Close demo viewer' }).click(); await s.start(); assert.equal(await s.mode(), 'theater', 'closed and opened');
  await s.layout('Full screen').click(); await until(() => full(s), 'full');
  await s.tab.getByRole('button', { name: 'Close demo viewer' }).click(); await until(async () => !await s.tab.evaluate(() => !!document.fullscreenElement), 'closing leaves full screen');
  await s.start(); await s.layout('Full screen').click(); await until(() => full(s), 'full');
  await s.tab.reload(); await s.watch.waitFor(); await s.tab.locator('[data-clip-id="long-0"]:visible').first().waitFor(); await s.start(); assert.equal(await s.mode(), 'theater', 'after a reload');
  await s.tab.setViewportSize({ width: 700, height: 900 }); await s.settle(); assert.equal(await s.mode(), 'theater'); await s.layout('Above the page').click(); await s.settle(); assert.equal(await s.mode(), 'strip');
  await s.tab.setViewportSize(size); await s.settle(); assert.equal(await s.mode(), 'beside');
  await s.tab.reload(); await s.watch.waitFor(); await s.tab.locator('[data-clip-id="long-0"]:visible').first().waitFor(); await s.start(); assert.equal(await s.mode(), 'beside', 'after another reload');
  // Stop: paused at the first line, nothing highlighted, as the stopped screenplay player; Play starts there.
  await s.viewer(() => window.viewer.user({ t: 101, playing: true }));
  await s.tab.locator('.playing-line:visible').first().waitFor();
  await s.tab.getByRole('button', { name: 'Stop playback' }).click();
  await until(() => s.viewer(() => !window.viewer.playing && window.viewer.t === 19), 'stopped at the first line');
  assert.equal(await s.tab.locator('.playing-line').count(), 0); assert.equal(await s.tab.getByRole('button', { name: 'Stop playback' }).isDisabled(), true);
  await s.tab.getByRole('button', { name: 'Play', exact: true }).click();
  await until(() => s.viewer(() => window.viewer.playing && window.viewer.t >= 19 && window.viewer.t < 25), 'plays from the first line');
  assert.deepEqual(s.errors, []); await s.context.close();

  // 5. A stored value that is not a layout (such as an old panel's place) is ignored.
  for (const [place, mode] of [['{"x":50,"y":50,"width":700}', 'beside'], ['full', 'beside'], ['theater', 'theater']]) {
    const p = await open(size, { place }); await p.start(); await p.settle(); assert.equal(await p.mode(), mode, place);
    if (mode === 'theater') { const d = await p.dock(); assert.ok(d.top >= 0 && d.bottom <= size.height, 'opened in theater: the whole player is in the window'); }
    assert.deepEqual(p.errors, []); await p.context.close();
  }
  // 6. No full screen in the browser, or it refuses: the viewer fills the page. Escape here and inside the viewer, or the button, go back.
  for (const api of ['none', 'refuses']) for (const viewport of [size, { width: 390, height: 844 }]) {
    const p = await open(viewport, { fullscreen: api }); await p.start(); await p.viewer(() => window.viewer.user({ t: 51, playing: true })); await p.tab.waitForTimeout(700);
    const mode = await p.mode(), at = await scroll(p), doc = await p.viewer(() => window.viewer.document);
    for (const way of ['Escape', 'Escape inside', 'button']) {
      await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full', 'fills the page'); await p.settle(); await fills(p, api);
      assert.equal(await p.tab.evaluate(() => getComputedStyle(document.documentElement).overflowY), 'hidden');
      assert.ok(await p.tab.evaluate(() => document.querySelector('.viewer-dock').contains(document.elementFromPoint(innerWidth / 2, 10))), 'nothing is over it');
      if (way === 'button') { await p.shot(`${viewport.width}-filled-${api}`); await p.layout('Full screen').click(); } else { if (way !== 'Escape') await p.tab.locator('.viewer-dock-frame').click(); await p.tab.keyboard.press('Escape'); }
      await until(async () => await p.mode() === mode, `${api}: ${way} goes back`); await p.tab.waitForTimeout(100); assert.equal(await scroll(p), at, way + ': the page is where it was');
    }
    assert.equal(await p.viewer(() => window.viewer.document), doc); assert.deepEqual(p.errors, []); await p.context.close();
  }
  // The window is smaller than the screen: whichever button leaves full screen, the page is where it was once the size is back.
  const lineTop = (on, n) => on.tab.evaluate(n => [...document.querySelectorAll(`[data-clip-id="long-${n}"]`)].find(node => node.getClientRects().length).getBoundingClientRect().top, n);
  const quiet = async (on, y) => { await on.viewer(() => window.viewer.user({ t: 5, playing: false })); await on.tab.waitForTimeout(700); await on.tab.evaluate(y => { const more = document.createElement('div'); more.style.height = '1500px'; document.querySelector('.reader-page').append(more); scrollTo(0, y); }, y); await on.settle(); return scroll(on); };
  for (const [width, name] of [[1100, 'Full screen'], [1300, 'Full screen'], [1300, 'Side by side'], [900, 'Full screen']]) {
    const p = await open({ width, height: 800 }, { fullscreen: 'resizes' }); await p.start(); const at = await quiet(p, 450), mode = await p.mode();
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full' && await p.tab.evaluate(() => innerWidth) === 1728, 'the screen'); await p.settle();
    await p.layout(name).click(); await until(async () => await p.mode() === mode && await p.tab.evaluate(() => innerWidth) === width, 'the window'); await p.tab.waitForTimeout(400);
    assert.equal(await scroll(p), at, `${width}, ${name}: the page is where it was`); assert.deepEqual(p.errors, []); await p.context.close();
  }
  { // And into theater from there: the whole player is in the window.
    const p = await open({ width: 1300, height: 800 }, { fullscreen: 'resizes' }); await p.start(); await quiet(p, 450);
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full' && await p.tab.evaluate(() => innerWidth) === 1728, 'the screen'); await p.settle();
    await p.layout('Theater mode').click(); await until(async () => await p.tab.evaluate(() => innerWidth) === 1300, 'the window'); await p.tab.waitForTimeout(400);
    const d = await p.dock(); assert.equal(await p.mode(), 'theater'); assert.ok(d.top >= 0 && d.bottom <= 800, 'theater after full screen ' + JSON.stringify(d)); await p.context.close();
  }
  // Above the page with nobody speaking: there and back again does not move it.
  for (const viewport of [{ width: 900, height: 800 }, { width: 390, height: 844 }]) for (const y of [640, 720]) {
    const p = await open(viewport); await p.start(); await quiet(p, y);
    // From where the page is at the press: Playwright may scroll it on the way to the button.
    await p.tab.evaluate(() => addEventListener('pointerdown', () => { if (!document.fullscreenElement) window.pressedAt = scrollY; }, true));
    for (let n = 0; n < 3; n++) { await p.layout('Full screen').click(); const at = await p.tab.evaluate(() => window.pressedAt); await until(async () => await p.mode() === 'full', 'full'); await p.settle(); await p.layout('Full screen').click(); await until(async () => await p.mode() === 'strip', 'back'); await p.tab.waitForTimeout(300); assert.equal(await scroll(p), at, `${viewport.width} from ${y}, trip ${n}`); }
    await p.context.close();
  }
  { // A reader who scrolls right after full screen keeps the page, though the window's height still changes.
    const p = await open({ width: 390, height: 700 }, { touch: true, fullscreen: 'none' }); await p.start(); await quiet(p, 440);
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full', 'full'); await p.tab.keyboard.press('Escape'); await until(async () => await p.mode() === 'strip', 'back');
    await p.tab.evaluate(() => { dispatchEvent(new Event('touchmove')); scrollTo(0, 900); }); await p.tab.setViewportSize({ width: 390, height: 760 }); await p.tab.waitForTimeout(400);
    assert.equal(await scroll(p), 900, 'the reader scrolls after full screen'); await p.context.close();
  }
  // A phone turned while the viewer fills the page: the line at hand is in view, on the paper's other form too. A chat
  // line has no clip, only its place in the script.
  for (const chat of [false, true]) for (const [viewport, turned] of [[{ width: 390, height: 844 }, { width: 844, height: 390 }], [{ width: 844, height: 390 }, { width: 390, height: 844 }]]) {
    const p = await open(viewport, { touch: true, fullscreen: 'none' }); await p.start(); await quiet(p, 600);
    if (chat) await p.tab.evaluate(() => { for (const node of document.querySelectorAll('[data-clip-id]')) node.removeAttribute('data-clip-id'); });
    const near = await p.tab.evaluate(() => { const all = [...document.querySelectorAll('[data-entry-key]')].filter(n => n.getClientRects().length), far = n => Math.abs(n.getBoundingClientRect().top - innerHeight / 2); return all.sort((a, b) => far(a) - far(b))[0].dataset.entryKey; });
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full', 'full'); await p.tab.setViewportSize(turned); await p.settle(); await p.tab.keyboard.press('Escape'); await until(async () => await p.mode() === 'strip', 'back'); await p.tab.waitForTimeout(400);
    const top = await p.tab.evaluate(key => [...document.querySelectorAll('[data-entry-key]')].find(n => n.dataset.entryKey === key && n.getClientRects().length).getBoundingClientRect().top, near), d = await p.dock();
    assert.ok(top >= d.bottom - 1 && top < turned.height, `turned to ${turned.width}${chat ? ', chat' : ''}: line ${near} at ${top}, the viewer ends at ${d.bottom}`); assert.deepEqual(p.errors, []); await p.context.close();
  }
  { // A line spoken while the window still changes size has the page.
    const p = await open({ width: 1300, height: 700 }, { fullscreen: 'resizes' }); await p.start(); await quiet(p, 900);
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full' && await p.tab.evaluate(() => innerWidth) === 1728, 'the screen'); await p.settle();
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'beside', 'back'); await p.tab.waitForTimeout(150);
    await p.viewer(() => window.viewer.user({ t: 21, playing: true })); await until(async () => await p.tab.evaluate(() => innerWidth) === 1300, 'the window'); await p.tab.waitForTimeout(900);
    const top = await lineTop(p, 0); assert.ok(top >= 0 && top < 700, `the line spoken on the way back is at ${top}`); await p.context.close();
  }
  { // Another size of page chosen right after: the line stays about where it was.
    const p = await open({ width: 1440, height: 700 }, { fullscreen: 'resizes' }); await p.start(); await quiet(p, 500);
    const seen = () => p.tab.evaluate(() => { const all = [...document.querySelectorAll('[data-clip-id]')].filter(n => n.getClientRects().length), far = n => Math.abs(n.getBoundingClientRect().top - innerHeight / 2); return Number(all.sort((a, b) => far(a) - far(b))[0].dataset.clipId.slice(5)); });
    const near = await seen(), before = await lineTop(p, near);
    await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full' && await p.tab.evaluate(() => innerWidth) === 1728, 'the screen'); await p.settle();
    await p.layout('Full screen').click(); await until(async () => await p.tab.evaluate(() => innerWidth) === 1440, 'the window'); await p.tab.waitForTimeout(150);
    await p.tab.locator('.reader-choice input[type=checkbox]').first().evaluate(node => node.click()); await p.tab.waitForTimeout(400);
    const after = await lineTop(p, near); assert.ok(Math.abs(after - before) < 60, `another size of page: line ${near} from ${before} to ${after}`); await p.context.close();
  }
  // Closed from full screen: the page has another width, and keeps the line that was in view.
  for (const api of [undefined, 'none']) {
    const p = await open({ width: 1280, height: 500 }, { view: '&view=table', fullscreen: api }); await p.start(); await p.viewer(() => window.viewer.user({ t: 5, playing: false }));
    const top = () => p.tab.evaluate(() => [...document.querySelectorAll('[data-clip-id="long-14"]')].find(n => n.getClientRects().length).getBoundingClientRect().top);
    await p.tab.evaluate(() => { for (const row of document.querySelectorAll('.voice-table-scroll [data-clip-id]')) [...row.cells].find(cell => /[.]\s*$/.test(cell.textContent)).append(' and more words that take more rows in a narrow table'.repeat(8)); [...document.querySelectorAll('[data-clip-id="long-14"]')].find(n => n.getClientRects().length).scrollIntoView({ block: 'center' }); });
    const was = await top(); await p.layout('Full screen').click(); await until(async () => await p.mode() === 'full', 'full'); await p.settle();
    await p.tab.getByRole('button', { name: 'Close demo viewer' }).click(); await p.tab.waitForTimeout(400);
    assert.ok(Math.abs(await top() - was) <= 60, `closing from full screen keeps the line: ${was} then ${await top()}`);
    assert.deepEqual(p.errors, []); await p.context.close();
  }
  // From a link to a line, in theater and with nothing being said: neither other events nor the table scroll the video away.
  {
    const p = await open(size, { view: '&clipId=long-7', place: 'theater' }); await p.start(); await p.viewer(() => window.viewer.user({ t: 5, playing: false })); await p.tab.waitForTimeout(700);
    await p.tab.evaluate(() => scrollTo(0, 0)); const inView = async label => { await p.tab.waitForTimeout(900); const d = await p.dock(); assert.equal(await p.mode(), 'theater'); assert.ok(d.top >= 0 && await scroll(p) === 0, `${label}: the page rests ${JSON.stringify([d, await scroll(p)])}`); };
    await p.tab.getByRole('checkbox', { name: /Player Events/ }).click(); await inView('events');
    await p.tab.getByRole('combobox').first().selectOption({ label: 'Table' }); await p.tab.locator('.voice-table-scroll [data-clip-id="long-7"]').first().waitFor(); await inView('table');
    assert.deepEqual(p.errors, []); await p.context.close();
  }
  // The balance: seven steps from the middle, told to the viewer, kept for the next visit and told to a new document.
  {
    const b = await open(size), slider = b.tab.getByRole('slider', { name: 'Game and voice balance' }); await b.start();
    assert.deepEqual(await slider.evaluate(node => [node.value, node.min, node.max, node.step, node.getAttribute('aria-valuetext')]), ['0', '-3', '3', '1', 'Equal']);
    const [u, l] = [await b.box('.viewer-dock-unfollow'), await b.box('.viewer-dock-balance')]; assert.ok(l.left >= u.right && Math.abs(l.top + l.bottom - u.top - u.bottom) <= 2, 'right of Unfollow, in its row');
    await slider.focus(); for (let i = 0; i < 4; i++) await b.tab.keyboard.press('ArrowRight'); await until(async () => await b.viewer(() => window.viewer.mix) === 3, 'voice only');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Voice only'); assert.deepEqual((await b.commands('mix')).map(cmd => cmd.mix), [0, 1, 2, 3]);
    await b.tab.keyboard.press('Home'); await until(async () => await b.viewer(() => window.viewer.mix) === -3, 'game only'); await b.shot('1440-balance-game');
    // The icons at its ends are buttons for the two ends, by mouse and by keyboard, and the whole control has one tooltip.
    assert.equal(await b.tab.locator('.viewer-dock-balance').getAttribute('title'), 'Left: more game sound. Right: more voice.');
    for (const [name, mix, press] of [['Voice only', 3, 'click'], ['Game only', -3, 'click'], ['Voice only', 3, 'Enter'], ['Game only', -3, 'Space'], ['Game only', -3, 'click']]) {
      const icon = b.tab.locator('.viewer-dock-balance').getByRole('button', { name, exact: true }); if (press === 'click') { await icon.click(); await b.tab.waitForTimeout(250); const [ink, back] = await icon.evaluate(node => [getComputedStyle(node).color, getComputedStyle(node).backgroundColor]); assert.ok(back === 'rgba(0, 0, 0, 0)' && ink !== await b.tab.locator('.viewer-dock-balance').evaluate(node => getComputedStyle(node).color), `${name} under the mouse: ${ink} on ${back}`); } else { await icon.focus(); await b.tab.keyboard.press(press); }
      await until(async () => await b.viewer(() => window.viewer.mix) === mix, `${name} by ${press}`); assert.deepEqual(await slider.evaluate(node => [node.value, node.getAttribute('aria-valuetext')]), [String(mix), name]);
    }
    assert.deepEqual((await b.commands('mix')).map(cmd => cmd.mix), [0, 1, 2, 3, -3, 3, -3, 3, -3], 'one command for each change');
    await b.viewer(() => window.viewer.user({ phase: 'failed' })); await b.tab.getByRole('button', { name: 'Retry' }).click();
    await until(() => b.viewer(() => window.viewer?.phase === 'ready' && window.viewer.mix === -3).catch(() => false), 'a new document is told');
    await b.tab.reload(); await b.watch.waitFor(); await b.start(); await until(async () => await b.viewer(() => window.viewer.mix) === -3, 'kept');
    assert.deepEqual(b.errors, []); await b.context.close();
    balances = false; const o = await open(size, { mix: '2' }); await o.start(); await o.tab.waitForTimeout(300);
    assert.equal(await o.tab.locator('.viewer-dock-balance').count(), 0, 'a viewer without one: no slider'); assert.deepEqual(await o.commands('mix'), []); await o.context.close(); balances = true;
  }
  // 7. Several maps: Contents beside the page when the viewer is closed, above it when open. Opening and closing keep the line.
  maps = 2;
  {
    const m = await open(size);
    assert.ok(await m.box('.screenplay-contents-column'), 'Contents column'); await m.shot('1440-closed-several-maps');
    await m.tab.evaluate(() => { const spacer = document.createElement('div'); spacer.style.height = '1500px'; document.querySelector('.reader-page').append(spacer); window.__paper = document.querySelector('.physical-paper'); scrollTo(0, 260); });
    const top = () => m.tab.evaluate(() => [...document.querySelectorAll('[data-part="body"][data-clip-id="long-5"]')].find(n => n.getClientRects().length).getBoundingClientRect().top);
    const was = await top(); await m.start(); await m.settle();
    assert.equal(await m.box('.screenplay-contents-column'), null); assert.ok(await m.box('.screenplay-contents-compact'), 'Contents stays within reach');
    assert.ok(Math.abs(await top() - was) <= 40, `opening keeps the line: ${was} then ${await top()}`);
    await m.tab.getByRole('button', { name: 'Close demo viewer' }).click(); await m.settle(); assert.ok(Math.abs(await top() - was) <= 40, 'closing keeps the line');
    assert.equal(await m.tab.evaluate(() => window.__paper === document.querySelector('.physical-paper')), true, 'the paper is not remounted');
    assert.deepEqual(m.errors, []); await m.context.close();
  }
  maps = 1;
  // 8. Pictures at every width, and the layout rules at each.
  for (const viewport of [{ width: 375, height: 812 }, { width: 800, height: 1000 }, { width: 1024, height: 768 }, { width: 1280, height: 800 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }])
    for (const count of [1, 2]) for (const view of ['', '&view=table']) {
      if (view && count === 2) continue;
      maps = count;
      const w = await open(viewport, { view }), name = `${viewport.width}-${view ? 'table' : 'paper'}${count === 2 ? '-several-maps' : ''}`;
      await w.shot(name + '-closed'); await w.start();
      await w.viewer(`window.viewer.user({ t: 51, playing: true, follow: '${C}' })`); await w.tab.waitForTimeout(700);
      await w.shot(name + '-open');
      const wide = viewport.width >= (view ? 1260 : 1000);
      assert.equal(await w.mode(), wide ? 'beside' : 'strip', name);
      assert.ok(await w.tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': no sideways scrolling');
      const d = await w.dock(), p = await w.box('.physical-sheet, .voice-table-scroll'); assert.ok(d.left >= 0 && d.right <= viewport.width, name); await ratio(w);
      if (wide) assert.ok(d.left - p.right >= 16 && p.left >= 0, name + ' ' + JSON.stringify([p, d])); else assert.ok(d.height <= viewport.height * .62, name + ': the script stays in view');
      if (count === 1) {
        await w.layout('Theater mode').click(); await w.settle(); const t = await theater(w, viewport, name); assert.ok(t.bottom <= viewport.height, name + ': the theater is in the window'); await w.shot(name + '-theater');
        assert.ok(await w.tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': no sideways scrolling in theater');
        await w.layout('Full screen').click(); await until(async () => await w.mode() === 'full', 'full'); await w.settle(); await fills(w, name); await w.shot(name + '-full');
      }
      assert.deepEqual(w.errors, []); await w.context.close();
    }
  maps = 1;
  // Phones on their side, the narrowest ones, and short windows: the strip holds its controls, in one row or two.
  for (const viewport of [{ width: 844, height: 390 }, { width: 932, height: 430 }, { width: 667, height: 375 }, { width: 568, height: 320 }, { width: 320, height: 568 }, { width: 1024, height: 430 },
    { width: 740, height: 360 }, { width: 812, height: 375 }, { width: 720, height: 480 }, { width: 600, height: 480 }, { width: 480, height: 320 }, { width: 640, height: 360 }, { width: 568, height: 260 }, { width: 336, height: 700 }, { width: 450, height: 900 }, { width: 432, height: 900 }]) {
    const p = await open(viewport, { touch: true }), name = `${viewport.width}x${viewport.height}`; await p.start();
    await p.viewer(`window.viewer.user({ t: 51, playing: true, follow: '${C}' })`); await p.tab.waitForTimeout(900);
    assert.equal(await p.mode(), 'strip', name); await ratio(p); await p.shot(name + '-open');
    for (const layout of [null, 'Theater mode', 'Full screen']) {
    if (layout) { await p.layout(layout).click(); await until(async () => await p.mode() === (layout === 'Full screen' ? 'full' : 'theater'), layout); await p.settle(); await p.shot(`${name}-${layout.split(' ')[0].toLowerCase()}`); }
    const d = await p.dock(), boxes = await p.tab.locator('.viewer-dock :is(button:not(.viewer-dock-balance button), .viewer-dock-balance)').evaluateAll(nodes => nodes.map(node => { const { left, top, right, bottom } = node.getBoundingClientRect(); return { left, top, right, bottom }; }));
    assert.equal(boxes.length, 11);
    for (const b of boxes) assert.ok(b.right - b.left >= 43.5 && b.bottom - b.top >= 43.5 && b.left >= d.left && b.right <= d.right && b.top >= d.top && b.bottom <= d.bottom, `${name}: a control outside the strip or too small ${JSON.stringify([b, d])}`);
    for (const a of boxes) for (const b of boxes) if (a !== b) assert.ok(!overlap(a, b), `${name} ${layout}: controls overlap ${JSON.stringify([a, b])}`);
    // The two icons share the balance's room: narrower than the rest, at least 24 px wide and the full height, inside it and clear of the slider.
    const parts = await p.tab.locator('.viewer-dock-balance > *').evaluateAll(nodes => nodes.map(node => { const { left, top, right, bottom } = node.getBoundingClientRect(); return { left, top, right, bottom }; })), whole = await p.box('.viewer-dock-balance');
    assert.equal(parts.length, 3); for (const b of parts) assert.ok(b.right - b.left >= 23.5 && b.bottom - b.top >= 43.5 && b.left >= whole.left - .5 && b.right <= whole.right + .5, `${name}: a part of the balance ${JSON.stringify([b, whole])}`);
    assert.ok(parts[0].right <= parts[1].left + .5 && parts[1].right <= parts[2].left + .5, `${name}: the balance's parts overlap`);
    if (!layout) assert.ok(d.height <= viewport.height * .62, `${name}: the script stays in view (${d.height})`);
    assert.ok(await p.tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': no sideways scrolling');
    }
    assert.deepEqual(p.errors, []); await p.context.close();
  }
  // The cart in the corner works while the page is scrolled beside the viewer, and opens over it.
  for (const [width, height, view] of [[1280, 800, '&view=table'], [1440, 900, '&view=table'], [1920, 1080, '&view=table'], [1024, 768, ''], [1120, 800, ''], [1280, 1000, ''], [1440, 900, ''], [800, 1000, '']]) {
    const c = await open({ width, height }, { view }), name = `${width}x${height} ${view}`; await c.start();
    await c.tab.evaluate(() => scrollTo(0, 9999)); await c.tab.locator('.cart-panel.cart-docked').waitFor(); await c.settle();
    const cart = await c.box('.cart-panel.cart-docked'), d = await c.dock();
    assert.ok(!overlap(cart, d), `${name}: the viewer covers the cart ${JSON.stringify([cart, d])}`); assert.ok(d.bottom <= height, `${name}: the viewer's controls are in the window`);
    await c.tab.locator('.cart-panel summary').click({ timeout: 2000 });
    assert.equal(await c.tab.evaluate(() => [...document.querySelectorAll('.cart-popover button')].every(node => { const b = node.getBoundingClientRect(); return node.contains(document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)); })), true, name + ': the opened cart is over the viewer');
    if (width === 1440 && view) await c.shot('1440-table-scrolled-cart-open');
    assert.deepEqual(c.errors, []); await c.context.close();
  }
  // A demo that failed after it had loaded, and Retry: the new document is told once what to load, not for ever.
  {
    const f = await open(size); await f.start(); await f.viewer(() => window.viewer.user({ phase: 'failed' }));
    await f.tab.getByRole('button', { name: 'Retry' }).click();
    await until(() => f.viewer(() => window.viewer?.phase === 'ready' && window.viewer.applied !== null).catch(() => false), 'ready after Retry'); await f.tab.waitForTimeout(500);
    const loads = (await f.commands('load')).length; assert.ok(loads >= 1 && loads <= 3, `${loads} loads after Retry`);
    assert.deepEqual(f.errors, []); await f.context.close();
  }
  // The cart passes over the theater's bar, not over its buttons.
  for (const [width, height] of [[1024, 768], [1440, 900], [1000, 1200]]) {
    const c = await open({ width, height }, { place: 'theater' }); await c.start(); await c.tab.evaluate(() => scrollBy(0, document.querySelector('.viewer-dock').getBoundingClientRect().top - 20)); await c.tab.locator('.cart-panel.cart-docked').waitFor(); await c.settle();
    const cart = await c.box('.cart-panel.cart-docked');
    for (const button of await c.tab.locator('.viewer-dock-bar button').evaluateAll(nodes => nodes.map(node => { const { left, top, right, bottom } = node.getBoundingClientRect(); return { left, top, right, bottom }; }))) assert.ok(!overlap(cart, button), `${width}: the cart covers a layout button`);
    await c.shot(`${width}x${height}-theater-cart`); await c.context.close();
  }
  console.log(escapes.length ? 'Escape did not end real full screen here: ' + escapes.join(', ') : 'Escape ended real full screen every time');
}
console.log(`sync browser ok: ${JSON.stringify(timings)}`);

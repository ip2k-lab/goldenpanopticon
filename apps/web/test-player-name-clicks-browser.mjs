// Local browser test of players' names on the transcript page (src/player-name-clicks.ts): a profile in a
// new tab while the demo viewer is closed, spectating while it is open. Serves the built web app
// (`npm run build` first) with a synthetic API and a stub /watch/ page; no archive, network or real player.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { createScreenplayLayout } from './src/screenplay-pdf.ts';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright'); // Playwright's ESM entry (index.mjs).
const root = resolve('dist'), shots = process.env.NAME_CLICKS_SCREENSHOTS;
const DEMO = 'ab'.repeat(32);
const id = n => (76561202255225728n + BigInt(n)).toString(); // The top of the ID range, far above any account.
const A = id(987654321), B = id(4343), CAST = id(4444), GONE = id(4545); // GONE: the stub viewer cannot follow it.
const expires = new Date(Date.now() + 3_600_000).toISOString();
const base = { demo_id: DEMO, recorded_at: null, round_time_ms: null, source_ordinal: 1, words: [], map: 'test_map' };
const voice = (clip_id, speaker_name, steam_id, demo_time_ms) => ({ type: 'voice', line: { ...base, clip_id, speaker_name, steam_id, demo_time_ms,
  transcript: `dialogue of ${clip_id}`, duration_ms: 3000, audio_url: `/api/clips/${clip_id}/audio?token=tok` } });
const entries = [voice('clip-timed', 'Speaker One', A, 61_000), voice('clip-untimed', 'Speaker Two', B, null), voice('clip-unknown', 'Speaker Three', null, 150_000),
  { type: 'chat', chat: { chat_id: 'chat-1', demo_id: DEMO, source_ordinal: 4, demo_tick: 9, demo_time_ms: 160_000, round_number: null, round_time_ms: null,
    recorded_at: null, map: 'test_map', steam_id: B, handle: 'Chat Person', channel: 'all', is_dead: false, text: 'typed words' } }];
const lines = entries.flatMap(entry => entry.type === 'voice' ? [entry.line] : []);
const shared = { token: 'tok', snapshot: 'snap', expires, scope: { demoId: DEMO } };
// The sheets come from the real generator: 1 the cover (names are plain text), 2 the cast list (linked rows), 3 the script.
const COVER = 1, CASTING = 2, SCRIPT = 3, CAST_ROW = `Cast Person as Scout (${CAST})`, ABSENT_ROW = `Absent Person as Medic (${GONE})`;
const generated = 'https://papers.example.invalid'; // The generator takes only an https origin; `paper` points its links here.
const { pages } = await createScreenplayLayout(entries, await readFile('src/assets/fonts/NotoSansMono-Regular.ttf'), { publicOrigin: generated, title: '', showEvents: true,
  credits: { title: 'SYNTHETIC FILM', cast: [{ steam_id: CAST, name: 'Cast Person', classes: ['Scout'], has_voice: true }, { steam_id: GONE, name: 'Absent Person', classes: ['Medic'], has_voice: true }] } }, new AbortController().signal);
assert.equal(pages.length, SCRIPT);
const paper = number => ({ ...shared, publicationId: 'pub', policyRevision: 'pol', totalPages: pages.length, totalEntries: entries.length, contents: [],
  entries: number === SCRIPT ? entries.map((entry, index) => ({ index, entry })) : [],
  page: { ...JSON.parse(JSON.stringify(pages[number - 1]).replaceAll(generated, origin)), castAvatars: [] } });

// The stub viewer: protocol v1, records every command.
const viewer = `<!doctype html><body><script>
const v = window.viewer = { demo: new URLSearchParams(location.search).get('demo'), phase: 'ready', t: 20, playing: false, applied: null, follow: null, cause: 'clock', received: [] };
function send() { parent.postMessage({ v: 1, type: 'state', demo: v.demo, phase: v.phase, t: v.t, playing: v.playing, rate: 1, duration: 300,
  follow: v.follow, followOk: !!v.follow && v.follow !== '${GONE}', audio: 'on', applied: v.applied, cause: v.cause }, location.origin); v.cause = 'clock'; }
addEventListener('message', ({ data, source }) => { if (source !== parent || data?.v !== 1) return; v.received.push(data);
  if ('t' in data) v.t = data.t; if ('play' in data) v.playing = !!data.play; if ('follow' in data) v.follow = data.follow ?? null;
  if (data.type === 'play' || data.type === 'pause') v.playing = data.type === 'play'; if (data.type === 'follow') v.follow = data.steamId64;
  v.applied = data.id; v.cause = 'cmd'; send(); });
setTimeout(send, 30); setInterval(send, 250);
</script></body>`;

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const json = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/watch/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(viewer); return; }
  if (u.pathname === `/api/demos/${DEMO}`) return json({ id: DEMO, watchable: true, url: `https://demos.example.test/${DEMO}.dem` });
  if (u.pathname === '/api/sessions') return json({ sessions: [], total: 0, page: 0, next: false, token: 'session', watch_link: true });
  if (u.pathname === '/api/screenplay/document') return json({ ...shared, showEvents: u.searchParams.get('showEvents') === '1', entries, total_entries: entries.length });
  if (u.pathname === '/api/screenplay/paper') return json(paper(Number(u.searchParams.get('page')) || (u.searchParams.get('clip_id') ? SCRIPT : COVER)));
  if (u.pathname === '/api/screenplay') return json({ ...shared, ...(u.searchParams.get('day') ? { scope: { day: u.searchParams.get('day') } } : {}), next: null, previous: null, lines, entries, total_entries: entries.length });
  if (u.pathname.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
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
const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true, args: ['--mute-audio'] });
const checks = [];
try {
  for (const [layout, viewport] of [['paper', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }], ['table', { width: 1280, height: 900 }]]) {
    const context = await browser.newContext({ viewport, hasTouch: layout === 'mobile' });
    await context.route(url => url.origin !== origin, route => route.abort());
    await context.addInitScript(() => {
      HTMLMediaElement.prototype.play = function () { this.__playing = true; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
      HTMLMediaElement.prototype.pause = function () { this.__playing = false; };
    });
    const tab = await context.newPage(), errors = [], opened = [];
    tab.on('pageerror', error => errors.push(String(error)));
    context.on('page', page => opened.push(page));
    const start = `${origin}/#transcript?demoId=${DEMO}${layout === 'table' ? '&view=table' : ''}`;
    await tab.goto(start);
    const until = async (check, label) => { for (const end = Date.now() + 4000; !await check();) { if (Date.now() > end) assert.fail(`${layout}: timed out: ${label}`); await tab.waitForTimeout(20); } };
    const ok = label => checks.push(`${layout}: ${label}`);
    const name = label => tab.locator(`[aria-label^="${label}, "]:visible`).first();
    const press = layout === 'mobile' ? locator => locator.tap() : locator => locator.click();
    /** The action opens exactly one other tab, on that profile, with no opener, and this page stays. */
    const opens = async (act, steam, label) => {
      const before = opened.length;
      await act();
      await until(async () => opened.length === before + 1, label + ' opens a tab');
      const page = opened.at(-1);
      await page.waitForURL(url => url.hash === '#speaker/' + steam);
      assert.equal(await page.evaluate(() => window.opener), null, label + ': noopener');
      await page.close();
      assert.equal(tab.url(), start, label + ': this page stays');
      ok(label);
    };
    /** The action opens nothing and this page stays. */
    const inert = async (act, label) => {
      const before = opened.length;
      await act();
      await tab.waitForTimeout(350);
      assert.equal(opened.length, before, label + ': no new tab'); assert.equal(tab.url(), start, label + ': no navigation');
      ok(label);
    };
    /** A long press on a name by touch: its menu opens, and its click does nothing more. */
    const hold = async label => {
      await name(label).evaluate(async node => {
        node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: 200, clientY: 200 }));
        await new Promise(done => setTimeout(done, 700));
        node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
        node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      });
      await tab.getByRole('menuitem', { name: 'Details' }).waitFor();
    };
    const frame = () => tab.frames().find(f => f.url().includes('/watch/'));
    const received = () => frame().evaluate(() => window.viewer.received);
    /** The commands the action sends, without ids; nothing opens and this page stays. */
    const sends = async (act, label) => {
      await tab.waitForTimeout(350); // Let the previous command settle.
      const from = (await received()).length, tabs = opened.length;
      await act();
      await tab.waitForTimeout(350);
      assert.equal(opened.length, tabs, label + ': no new tab'); assert.equal(tab.url(), start, label + ': no navigation');
      ok(label);
      return (await received()).slice(from).map(({ v, id, ...rest }) => rest);
    };
    const page = number => layout === 'table' ? undefined : tab.locator(`[data-screenplay-root][data-page-number="${number}"]:visible`).waitFor();
    const turn = async number => { if (layout === 'table') return; await tab.locator('.physical-page-jump input').fill(String(number)); await tab.keyboard.press('Tab'); await page(number); };
    const watch = tab.getByRole('button', { name: 'Watch', exact: true });
    await watch.waitFor();
    const casting = layout !== 'table';

    // Closed: every name is a link to its profile in a new tab.
    const cover = tab.locator(`[data-screenplay-root][data-page-number="${COVER}"]:visible`).getByText('Cast Person', { exact: true });
    if (casting) {
      await inert(() => press(cover), 'closed, cover name');
      await turn(CASTING);
      await opens(() => press(name(CAST_ROW)), CAST, 'closed, cast name');
    }
    await turn(SCRIPT);
    const ONE = casting ? 'SPEAKER ONE' : 'Speaker One', TWO = casting ? 'SPEAKER TWO' : 'Speaker Two', THREE = casting ? 'SPEAKER THREE' : 'Speaker Three', CHAT = casting ? 'CHAT PERSON' : 'Chat Person';
    assert.equal(await name(ONE).getAttribute('aria-label'), `${ONE}, profile, opens in a new tab`);
    assert.equal(await tab.getByRole('link', { name: `${ONE}, profile, opens in a new tab` }).count(), 1);
    await opens(() => press(name(ONE)), A, 'closed, voice name');
    await opens(() => press(name(CHAT)), B, 'closed, chat name');
    await opens(async () => { await name(ONE).focus(); await tab.keyboard.press('Enter'); }, A, 'closed, Enter');
    assert.equal(await name(THREE).count(), 0, 'closed: a name with no Steam ID is plain text');
    if (casting) for (const who of [ONE, CHAT]) {
      await inert(() => hold(who), `closed, long press on ${who}`);
      await tab.keyboard.press('Escape');
    }

    // Opening the viewer changes the same elements in place: element, focus, page and scroll stay.
    await name(ONE).focus();
    await tab.evaluate(label => { window.__name = document.activeElement; window.__root = document.querySelector('[data-screenplay-root], .voice-line-table'); window.__label = label; }, ONE);
    const place = () => tab.evaluate(() => [window.__name.isConnected, window.__root.isConnected, document.querySelector('[data-screenplay-root]')?.dataset.pageNumber ?? null]);
    const before = await place();
    await watch.evaluate(button => button.click()); // No focus change.
    assert.equal(await tab.evaluate(() => window.__name.getAttribute('role')), 'button', 'the behaviour switches at once');
    assert.deepEqual(await place(), before); assert.equal(await tab.evaluate(() => document.activeElement === window.__name), true, 'focus stays');
    ok('opening keeps the element, focus and page');
    await tab.getByRole('button', { name: 'Play', exact: true }).waitFor();
    await until(async () => await frame()?.evaluate(() => window.viewer?.applied != null), 'viewer settled');

    // Open: a voice name sends what its line sends.
    const seek = { type: 'seek', t: 60, play: true, follow: A };
    const body = clip => casting ? tab.locator(`[data-part="body"][data-clip-id="${clip}"]:visible`) : tab.locator(`tr[data-clip-id="${clip}"] .voice-dialogue`);
    assert.equal(await name(ONE).getAttribute('aria-label'), `${ONE}, watch from this line`);
    assert.deepEqual(await sends(() => press(body('clip-timed')), 'open, the line itself'), [seek]);
    assert.deepEqual(await sends(() => press(name(ONE)), 'open, voice name = its line'), [seek]);
    for (const key of ['Enter', 'Space']) assert.deepEqual(await sends(async () => { await name(ONE).focus(); await tab.keyboard.press(key); }, 'open, ' + key), [seek]);
    if (shots) await tab.screenshot({ path: `${shots}/names-${layout}-open.png` });
    assert.deepEqual(await sends(() => press(name(THREE)), 'open, name with no Steam ID = its line'), [{ type: 'seek', t: 149, play: true, follow: null }]);
    // Untimed: the viewer pauses and the clip plays on the page, from the line and from the name.
    const clip = () => tab.evaluate(() => { const audio = document.querySelector('.line-player audio'); return audio?.__playing && audio.getAttribute('src'); });
    for (const target of [body('clip-untimed'), name(TWO)]) {
      await sends(() => press(name(ONE)), 'open, back to the timed line');
      assert.deepEqual(await sends(() => press(target), 'open, untimed'), [{ type: 'pause' }]);
      assert.match(await clip(), /clip-untimed/);
    }
    assert.equal(await name(TWO).getAttribute('aria-label'), `${TWO}, play this line`);
    // No voice line: follow from now, no seek, playing or paused.
    assert.equal(await name(CHAT).getAttribute('aria-label'), `${CHAT}, follow in the demo viewer`);
    assert.deepEqual(await sends(() => press(name(CHAT)), 'open, chat name'), [{ type: 'follow', steamId64: B }]);
    // Modified and middle clicks still open the profile.
    for (const modifiers of [['Meta'], ['Shift'], ...(process.platform === 'darwin' ? [] : [['Control']])])
      await opens(() => name(ONE).click({ modifiers }), A, `open, ${modifiers}+click`);
    await opens(() => name(ONE).click({ button: 'middle' }), A, 'open, middle click');
    await opens(() => name(CHAT).click({ modifiers: ['Meta'] }), B, 'open, Meta+click on a chat name');

    if (casting) {
      // Line and Words mode: the name still spectates.
      for (const mode of ['line', 'words', 'playback']) {
        await tab.locator('.reader-mode-select').selectOption(mode);
        assert.deepEqual(await sends(() => press(name(ONE)), `open, voice name in ${mode} mode`), [seek]);
      }
      // The keyboard timeline: one Tab stop, arrows, Enter on a voice entry, Enter and Space on a chat entry.
      const entry = part => tab.locator(`[data-entry-start="true"]:visible`).nth(part);
      await entry(0).focus();
      for (let i = 0; i < 3; i++) await tab.keyboard.press('ArrowDown');
      assert.equal(await entry(3).evaluate(node => node === document.activeElement), true, 'arrows move between entries');
      for (const key of ['Enter', 'Space']) assert.deepEqual(await sends(() => tab.keyboard.press(key), `open, ${key} on the chat entry`), [{ type: 'follow', steamId64: B }]);
      await tab.keyboard.press('Home');
      assert.deepEqual(await sends(() => tab.keyboard.press('Enter'), 'open, Enter on the voice entry'), [seek]);
      // After a click on a name, as on its line, the arrows go on from that entry, also when the click opened the profile.
      const at = async (index, label) => { assert.equal(await tab.evaluate(() => document.activeElement?.closest('[data-entry-start="true"]')?.dataset.entryIndex), String(index), label); ok(label); };
      for (const [key, next] of [['ArrowDown', 2], ['ArrowUp', 0], ['Home', 0], ['End', 3]]) for (const [what, target] of [['line', body('clip-untimed')], ['name', name(TWO)]]) {
        await press(target); await tab.keyboard.press(key);
        await at(next, `open, ${what} then ${key}`);
      }
      await press(name(CHAT)); await tab.keyboard.press('ArrowUp'); await at(2, 'open, chat name then ArrowUp');
      await opens(() => name(ONE).click({ modifiers: ['Meta'] }), A, 'open, Meta+click before an arrow');
      await tab.keyboard.press('ArrowDown'); await at(1, 'open, Meta+click then ArrowDown');
      // The context menu and Shift+F10 on a name open Details, whose name stays a profile link.
      for (const act of [() => name(ONE).click({ button: 'right' }), async () => { await name(ONE).focus(); await tab.keyboard.press('Shift+F10'); }]) {
        assert.deepEqual(await sends(act, 'open, context menu'), []);
        await tab.getByRole('menuitem', { name: 'Details' }).click();
        await opens(() => press(tab.getByRole('link', { name: 'Speaker One, profile, opens in a new tab' })), A, 'open, Details name');
        await tab.getByRole('button', { name: 'Close details' }).click();
      }
      for (const who of [ONE, CHAT]) {
        assert.deepEqual(await sends(() => hold(who), `open, long press on ${who}`), []);
        await tab.keyboard.press('Escape');
      }
      // A click that ends with text selected does nothing; the selection stays. A selection made elsewhere does not block a click.
      await sends(() => name(ONE).evaluate(node => { window.getSelection().selectAllChildren(node); node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })); }), 'open, text selected')
        .then(commands => assert.deepEqual(commands, []));
      assert.equal(await tab.evaluate(() => window.getSelection().toString()), ONE);
      await body('clip-unknown').evaluate(node => window.getSelection().selectAllChildren(node));
      assert.deepEqual(await sends(() => press(name(ONE)), 'open, click after selecting other text'), [seek]);
      await tab.evaluate(() => window.getSelection().removeAllRanges());
      if (layout === 'paper') for (const target of [body('clip-timed'), name(ONE)]) {
        assert.deepEqual(await sends(() => target.dblclick(), 'open, double click acts once, as on the line'), [seek]);
        await tab.evaluate(() => window.getSelection().removeAllRanges());
      }

      // The cast list: follow without a seek, also a player the viewer cannot follow; keyboard the same.
      await frame().evaluate(() => Object.assign(window.viewer, { t: 10, cause: 'user' })); // Before any line: the paper stays put.
      await tab.waitForTimeout(400);
      await turn(CASTING);
      assert.deepEqual(await sends(() => press(name(CAST_ROW)), 'open, cast name'), [{ type: 'follow', steamId64: CAST }]);
      assert.deepEqual(await sends(async () => { await name(CAST_ROW).focus(); await tab.keyboard.press('Enter'); }, 'open, cast name Enter'), [{ type: 'follow', steamId64: CAST }]);
      assert.deepEqual(await sends(() => press(name(ABSENT_ROW)), 'open, a player the viewer cannot follow'), [{ type: 'follow', steamId64: GONE }]);
      await tab.getByRole('button', { name: 'Pause playback' }).waitFor();
      if (shots) await tab.screenshot({ path: `${shots}/names-${layout}-cast-open.png` });
      await opens(() => name(CAST_ROW).click({ modifiers: ['Meta'] }), CAST, 'open, Meta+click on a cast name');
      await turn(COVER);
      assert.deepEqual(await sends(() => press(cover), 'open, cover name'), []);
      await turn(CASTING);
    }

    // Closing switches back at once.
    await tab.evaluate(() => { window.__root = document.querySelector('[data-screenplay-root], .voice-line-table'); });
    const any = name(casting ? CAST_ROW : ONE), steam = casting ? CAST : A;
    await tab.getByRole('button', { name: 'Close demo viewer' }).click();
    assert.equal(await any.getAttribute('role'), null); assert.equal(await tab.evaluate(() => window.__root.isConnected), true);
    await opens(() => press(any), steam, 'closed again');
    assert.deepEqual(errors, []);
    await context.close();
  }
  // A day's transcript table has no viewer: new tab too.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route(url => url.origin !== origin, route => route.abort());
  const day = await context.newPage();
  await day.goto(`${origin}/#transcript?day=2026-01-02&view=table`);
  for (const who of ['Speaker One', 'Chat Person']) {
    const [page] = await Promise.all([context.waitForEvent('page'), day.getByRole('link', { name: `${who}, profile, opens in a new tab` }).click()]);
    await page.waitForURL(/#speaker\//); await page.close();
    assert.match(day.url(), /#transcript\?day=/);
    checks.push('day table: ' + who);
  }
  await context.close();
} finally {
  await browser.close();
  server.close();
}
console.log(`player names browser ok: ${checks.length} checks`);

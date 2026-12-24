import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const supplemental = process.env.TEST_BROWSER === 'chromium';
const browser = await chromium.launch(supplemental ? {} : process.env.CHROME_EXECUTABLE
  ? { executablePath: process.env.CHROME_EXECUTABLE } : { channel: 'chrome' });
const base = process.env.TEST_BASE_URL || 'http://127.0.0.1:5198';
const ids = ['76561198000000001', '76561198000000002'];
const calls = (page, suffix) => page.evaluate(suffix => window.mememelderFixture.calls.filter(c => c.path.endsWith(suffix)), suffix);
const waitCheck = page => page.getByRole('button', { name: 'Generate preview', exact: true }).waitFor({ state: 'visible' }).then(() => page.waitForFunction(() => !document.querySelector('.remix-actions button').disabled));
async function choose(page, name = 'Fixture Alpha') {
  await page.getByRole('button', { name: new RegExp(name + '.*clips') }).click();
  await page.locator('.take-word').first().waitFor();
}
async function open(page, token = 'go') {
  await page.locator('.take-word').filter({ hasText: new RegExp(`^${token} `) }).click();
  await page.getByRole('button', { name: `Select ${token} recording 1`, exact: true }).waitFor();
}
async function fresh(viewport, mode = 'normal', options = {}) {
  const page = await browser.newPage({ viewport, acceptDownloads: true, ...options });
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  await page.goto(`${base}/test/mememelder.html?mode=${mode}`);
  await page.getByLabel('Find a speaker', { exact: true }).focus();
  return page;
}
try {
  for (const [timezoneId, locale, localYear] of [['America/Los_Angeles', 'en-US', 2025], ['Europe/Berlin', 'de-DE', 2026]]) {
    const page = await fresh({ width: 390, height: 844 }, 'midnight', { timezoneId, locale });
    await choose(page); await open(page);
    const times = await page.locator('.recording-takes time').evaluateAll(nodes => nodes.map(node => {
      const instant = '2026-01-01T00:30:00.000Z', date = new Date(instant);
      return { utc: node.getAttribute('datetime'), text: node.textContent, title: node.title,
        label: node.getAttribute('aria-label'), year: date.getFullYear(),
        expected: new Intl.DateTimeFormat(undefined, {year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'}).format(date),
        full: new Intl.DateTimeFormat(undefined, {dateStyle:'full',timeStyle:'long'}).format(date) };
    }));
    assert.equal(times.length, 2);
    for (const time of times) {
      assert.equal(time.utc, '2026-01-01T00:30:00.000Z', 'machine-readable instant stays UTC');
      assert.equal(time.text, time.expected, 'recording row uses browser locale and timezone');
      assert.equal(time.title, time.full); assert.equal(time.label, time.full);
      assert.equal(time.year, localYear, 'midnight crosses the local calendar boundary');
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(page.errors, []); await page.close();
    console.log(`${timezoneId} / ${locale}: exact-take recording timestamps are local across UTC midnight; datetime stays UTC`);
  }
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const page = await fresh(viewport, 'page-error');
    await choose(page);
    assert.equal(await page.getByLabel('Find a speaker', { exact: true }).isVisible(), false);
    const refresh = page.getByRole('button', { name: 'Choose another speaker' });
    await refresh.focus(); await page.keyboard.press('Enter');
    const search = page.getByLabel('Find a speaker', { exact: true });
    assert.equal(await search.evaluate(el => document.activeElement === el), true);
    await search.fill('slow');
    await page.waitForFunction(() => window.mememelderFixture.calls.some(c => c.query.q === 'slow'));
    await search.fill('Beta');
    await choose(page, 'Fixture Beta');
    await page.waitForTimeout(1200);
    assert.match(await page.locator('.melder-speaker').innerText(), /Fixture Beta/);
    assert.equal((await calls(page, '/speakers')).find(c => c.query.q === 'slow').aborted, true);
    await refresh.click(); await refresh.click(); await refresh.click();
    await search.fill('fail');
    await page.getByRole('alert').filter({ hasText: 'Couldn’t load speakers' }).waitFor();
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await choose(page);
    assert.equal(await page.locator('.take-word').filter({ hasText: '[' }).count(), 0);
    await open(page);
    const phrase = page.getByLabel('Your phrase', { exact: true });
    assert.equal(await phrase.inputValue(), '');
    await page.getByRole('button', { name: 'Preview go recording 1', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.word-audition audio')?.readyState >= 2);
    assert.equal(await page.locator('.recorded-vocabulary [role=alert]').count(), 0);
    assert.equal(await phrase.inputValue(), '');
    const audition = (await calls(page, '/mememelder')).at(-1).body;
    assert.equal(audition.picks[0].position, 0);
    assert.match(audition.picks[0].occurrence_id, /:1:1\+\/=$/);
    await page.getByRole('button', { name: 'Select go recording 1', exact: true }).focus();
    await page.keyboard.press('Enter');
    assert.equal(await phrase.inputValue(), 'go ');
    assert.equal(await phrase.evaluate(el => document.activeElement === el), true);
    await page.getByRole('button', { name: 'Next recordings', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Fixture page failure' }).waitFor();
    assert.equal(await page.locator('.take-excerpt').first().innerText(), 'Synthetic go recording 1.1.');
    await page.getByRole('button', { name: 'Retry recordings' }).click();
    await page.getByText('Synthetic go recording 2.1.', { exact: true }).waitFor();
    await phrase.evaluate(el => { el.focus(); el.setSelectionRange(0, 2); });
    await page.getByRole('button', { name: 'Select go recording 1', exact: true }).click();
    assert.equal(await phrase.inputValue(), 'go go ');
    await waitCheck(page);
    const checked = (await calls(page, '/check')).at(-1).body;
    assert.deepEqual(checked.picks.map(p => p.position), [0, 1]);
    assert.notEqual(checked.picks[0].occurrence_id, checked.picks[1].occurrence_id);
    assert.equal(checked.steamid, ids[0]);
    // Preview from page two cannot add another token or alter the two pins.
    await page.getByRole('button', { name: 'Preview go recording 2', exact: true }).click();
    assert.equal(await phrase.inputValue(), 'go go ');
    await page.getByRole('button', { name: 'Generate preview', exact: true }).click();
    await page.getByRole('link', { name: 'Download WAV', exact: true }).waitFor();
    // The actual shared preference must control both audio elements, and
    // changing either native control must update the shared preference.
    await page.evaluate(async () => { (await import('/src/site-audio.ts')).siteMuted.value = true; });
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].length === 2 && [...document.querySelectorAll('audio')].every(a => a.muted));
    await page.locator('.word-audition audio').evaluate(a => { a.muted = false; a.dispatchEvent(new Event('volumechange')); });
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].every(a => !a.muted) && localStorage.getItem('panopticon.site-muted') === '0');
    await page.locator('.remix-output audio').evaluate(a => { a.muted = true; a.dispatchEvent(new Event('volumechange')); });
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].every(a => a.muted) && localStorage.getItem('panopticon.site-muted') === '1');
    await page.evaluate(async () => { (await import('/src/site-audio.ts')).siteMuted.value = false; });
    await page.waitForFunction(() => [...document.querySelectorAll('audio')].every(a => !a.muted));
    const generated = (await calls(page, '/mememelder')).at(-1).body;
    assert.deepEqual(generated.picks, checked.picks);
    await page.getByRole('button', { name: 'Reroll', exact: true }).click();
    await page.getByText('New recorded takes selected. Play or download your rerolled preview.', { exact: true }).waitFor();
    const rerolled = (await calls(page, '/mememelder')).at(-1).body;
    assert.deepEqual(rerolled.picks, checked.picks);
    assert.equal(rerolled.reroll, 'opaque-reroll-selection');
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download WAV', exact: true }).click();
    const download = await downloadEvent;
    assert.equal(download.suggestedFilename(), 'Fixture-go.wav');
    const stream = await download.createReadStream(), chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const audio = Buffer.concat(chunks);
    assert.equal(audio.toString('ascii', 0, 4), 'RIFF'); assert.equal(audio.length, 4844);
    await phrase.fill('go '); // Either repeated identity could remain: both pins must drop.
    await waitCheck(page);
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, []);
    assert.equal(await page.getByRole('link', { name: 'Download WAV', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Select go recording 1', exact: true }).click();
    await waitCheck(page);
    await phrase.fill('go go missing');
    await page.getByText('Missing:', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Generate preview', exact: true }).isDisabled(), true);
    await phrase.fill('go go '); await waitCheck(page);
    await page.getByRole('button', { name: 'Find recorded alternatives', exact: true }).click();
    await page.getByRole('button', { name: 'Use phrase', exact: true }).click();
    await waitCheck(page); assert.equal(await phrase.inputValue(), 'go blue');
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, []);
    await page.getByRole('button', { name: 'blue 2', exact: true }).click();
    await waitCheck(page); assert.equal(await phrase.inputValue(), 'go blue blue ');
    await page.getByRole('button', { name: 'Select go recording 1', exact: true }).click();
    await waitCheck(page);
    await page.getByRole('button', { name: 'Fixture: switch snapshot', exact: true }).click();
    await page.waitForFunction(() => window.mememelderFixture.calls.some(c => c.path.endsWith('/check') && c.body.snapshot === 'fixture-8'));
    await waitCheck(page);
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, []);
    await page.locator('.recording-takes').waitFor({ state: 'detached' });
    await open(page);
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no horizontal overflow at ${viewport.width}`);
    const word = page.locator('.take-word').filter({ hasText: /^go / });
    assert.equal(await word.getAttribute('aria-expanded'), 'true');
    const panelBox = await page.locator('.recording-takes').boundingBox(), wordBox = await word.boundingBox();
    assert.ok(panelBox.y >= wordBox.y + wordBox.height - 1, 'panel flows below its word');
    if (process.env.EVIDENCE_DIR) await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/mememelder-${viewport.width}.png`, fullPage: true });
    assert.deepEqual(page.errors, []);
    await page.close();
    console.log(`${viewport.width}px: speaker switch/retry/stale lookup, pages/retry, preview isolation, exact repeated pins, check/generate/reroll/download, edits/completion/suggestions, snapshot reset and layout passed`);
  }
  // Acceptance regression: a known unpinned completion cannot release the
  // previously chosen recording merely because it repeats the same word.
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const page = await fresh(viewport);
    await choose(page); await open(page, 'blue');
    const phrase = page.getByLabel('Your phrase', { exact: true });
    const selectBlue = page.getByRole('button', { name: 'Select blue recording 1', exact: true });
    const previewBlue = page.getByRole('button', { name: 'Preview blue recording 1', exact: true });
    assert.equal(await previewBlue.locator('svg[aria-hidden="true"]').count(), 1);
    assert.doesNotMatch(await previewBlue.textContent(), /[▶►]/u, 'Preview uses the parent shared SVG, not a font glyph');
    await selectBlue.click(); await waitCheck(page);
    const pinned = (await calls(page, '/check')).at(-1).body.picks;
    assert.equal(pinned.length, 1); assert.equal(pinned[0].position, 0);
    await page.getByRole('button', { name: 'blue 2', exact: true }).focus();
    await page.keyboard.press('Enter'); await waitCheck(page);
    assert.equal(await phrase.inputValue(), 'blue blue ');
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, pinned,
      'check retains the original exact take and leaves the appended blue unpinned');
    await page.getByRole('button', { name: 'Generate preview', exact: true }).click();
    await page.getByRole('link', { name: 'Download WAV', exact: true }).waitFor();
    assert.deepEqual((await calls(page, '/mememelder')).at(-1).body.picks, pinned,
      'generation retains the same original opaque ID and position');

    await phrase.fill(''); await selectBlue.click(); await waitCheck(page);
    await phrase.fill('blue bl'); await waitCheck(page);
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, pinned);
    await page.getByRole('button', { name: 'blue 2', exact: true }).click(); await waitCheck(page);
    assert.equal(await phrase.inputValue(), 'blue blue ');
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, pinned,
      'known prefix replacement retains the wholly preceding repeated token');
    await page.getByRole('button', { name: 'Generate preview', exact: true }).click();
    await page.getByRole('link', { name: 'Download WAV', exact: true }).waitFor();
    assert.deepEqual((await calls(page, '/mememelder')).at(-1).body.picks, pinned);
    await phrase.fill('blue'); await waitCheck(page);
    assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, [],
      'an ambiguous manual edit still drops the old exact take');
    assert.deepEqual(page.errors, []); await page.close();
    console.log(`${viewport.width}px: pinned repeated-word autocomplete append and prefix replacement preserve check/generation picks; manual edits remain conservative; shared SVG Preview passed`);
  }
  const unchanged = await fresh({ width: 390, height: 844 }, 'no-alternate');
  await choose(unchanged);
  await unchanged.getByLabel('Your phrase', { exact: true }).fill('go blue');
  await waitCheck(unchanged);
  await unchanged.getByRole('button', { name: 'Generate preview', exact: true }).click();
  const link = unchanged.getByRole('link', { name: 'Download WAV', exact: true });
  await link.waitFor();
  const originalUrl = await link.getAttribute('href');
  const previewBytes = await unchanged.locator('.remix-output audio').evaluate(async audio => {
    await audio.play();
    return Array.from(new Uint8Array(await (await fetch(audio.src)).arrayBuffer()));
  });
  await unchanged.waitForFunction(() => document.querySelector('.remix-output audio').currentTime > 0);
  await unchanged.getByRole('button', { name: 'Reroll', exact: true }).click();
  await unchanged.getByText('No different recorded takes are available. Your preview is unchanged.', { exact: true }).waitFor();
  assert.equal(await link.getAttribute('href'), originalUrl, 'no alternate retains the same playable Blob');
  const event = unchanged.waitForEvent('download'); await link.click();
  const download = await event, chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  assert.deepEqual([...Buffer.concat(chunks)], previewBytes, 'download equals completed in-browser preview bytes');
  assert.deepEqual(unchanged.errors, []); await unchanged.close();
  console.log('No-alternate reroll retains preview; actual playback clock advances and downloaded WAV matches preview bytes');
  for (const status of [400, 409, 410]) {
    const page = await fresh({ width: 390, height: 844 });
    await choose(page); await open(page);
    await page.evaluate(status => { window.mememelderFixture.selectionStatus = status; }, status);
    await page.getByRole('button', { name: 'Select go recording 1', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: status === 410 ? 'snapshot expired' : 'selected recording' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Generate preview', exact: true }).isDisabled(), true);
    assert.equal((await calls(page, '/check')).at(-1).body.picks.length, 1);
    if (status !== 410) { // User explicitly chooses to release the exact take before random selection is possible.
      await page.getByRole('button', { name: /Clear selected takes/ }).click(); await waitCheck(page);
      assert.deepEqual((await calls(page, '/check')).at(-1).body.picks, []);
    }
    await page.close();
  }
  // A formerly valid generated preview must disappear on a policy conflict;
  // retain the explicit pin until the user releases it.
  const conflict = await fresh({ width: 390, height: 844 });
  await choose(conflict); await open(conflict);
  await conflict.getByRole('button', { name: 'Select go recording 1', exact: true }).click();
  await waitCheck(conflict);
  await conflict.getByRole('button', { name: 'Generate preview', exact: true }).click();
  await conflict.getByRole('link', { name: 'Download WAV', exact: true }).waitFor();
  await conflict.evaluate(() => { window.mememelderFixture.selectionStatus = 409; });
  await conflict.getByRole('button', { name: 'Reroll', exact: true }).click();
  await conflict.getByRole('alert').filter({ hasText: 'selected recording' }).waitFor();
  assert.equal(await conflict.getByRole('link', { name: 'Download WAV', exact: true }).count(), 0);
  assert.equal((await calls(conflict, '/mememelder')).at(-1).body.picks.length, 1);
  assert.equal(await conflict.getByRole('button', { name: 'Generate preview', exact: true }).isDisabled(), true);
  await conflict.close();
  const delayed = await fresh({ width: 390, height: 844 }, 'delayed');
  await choose(delayed);
  await delayed.locator('.take-word').filter({ hasText: /^go / }).click();
  await delayed.waitForFunction(() => window.mememelderFixture.calls.some(c => c.path.endsWith('/occurrences')));
  await delayed.locator('.take-word').filter({ hasText: /^go / }).click();
  await delayed.locator('.take-word').filter({ hasText: /^blue / }).click();
  await delayed.getByRole('button', { name: 'Select blue recording 1', exact: true }).waitFor();
  assert.match(await delayed.locator('.recording-takes').innerText(), /Synthetic blue/);
  assert.doesNotMatch(await delayed.locator('.recording-takes').innerText(), /Synthetic go/);
  await delayed.getByRole('button', { name: 'Preview blue recording 1', exact: true }).click();
  await delayed.getByRole('button', { name: 'Choose another speaker' }).click();
  await delayed.getByLabel('Find a speaker', { exact: true }).fill('Beta'); await choose(delayed, 'Fixture Beta');
  await delayed.getByRole('button', { name: 'Choose another speaker' }).click();
  await delayed.getByLabel('Find a speaker', { exact: true }).fill('Alpha'); await choose(delayed);
  await delayed.waitForTimeout(700);
  assert.equal(await delayed.locator('.word-audition').count(), 0);
  await delayed.getByLabel('Your phrase', { exact: true }).fill('go ');
  await delayed.waitForFunction(() => window.mememelderFixture.calls.some(c => c.path.endsWith('/check')));
  await delayed.getByLabel('Your phrase', { exact: true }).fill('missing');
  await delayed.getByText('Missing:', { exact: true }).waitFor();
  assert.equal(await delayed.getByRole('button', { name: 'Generate preview', exact: true }).isDisabled(), true);
  await delayed.getByLabel('Your phrase', { exact: true }).fill('go');
  await waitCheck(delayed);
  await delayed.getByRole('button', { name: 'Generate preview', exact: true }).click();
  await delayed.waitForFunction(() => window.mememelderFixture.calls.some(c => c.path === '/api/mememelder' && c.body.selection));
  await delayed.getByLabel('Your phrase', { exact: true }).fill('blue');
  await delayed.getByLabel('Your phrase', { exact: true }).fill('go');
  await waitCheck(delayed);
  assert.equal(await delayed.getByRole('link', { name: 'Download WAV', exact: true }).count(), 0, 'A to B to A edits reject old generated audio');
  assert.deepEqual(delayed.errors, []); await delayed.close();
  console.log(`400/409/410 fail visibly without substitution; delayed page, preview and check guards passed. Browser: ${supplemental ? 'supplemental headless Chromium (not real Chrome acceptance)' : 'Google Chrome'}`);
} finally { await browser.close(); }

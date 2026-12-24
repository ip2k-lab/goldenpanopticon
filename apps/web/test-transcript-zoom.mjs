/** Actual installed Chrome page zoom in an isolated disposable profile. No owner profile changes. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { chromium } from 'playwright';
const root = await mkdtemp(new URL('./.keyboard-zoom-profile-', import.meta.url).pathname);
let context;
try {
  await mkdir(root + '/Default', { recursive: true });
  // Chromium kPartitionDefaultZoomLevel; zoomFactor = 1.2 ** level.
  await writeFile(root + '/Default/Preferences', JSON.stringify({ partition: { default_zoom_level: { "x": Math.log(2) / Math.log(1.2) } } }));
  context = await chromium.launchPersistentContext(root, {
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, viewport: null, args: ['--window-size=1280,900'],
  });
  const page = context.pages()[0];
  await page.goto('http://127.0.0.1:5197/transcript-test.html');
  await page.locator('[data-word-key]').first().waitFor();
  const metrics = await page.evaluate(() => ({ width: innerWidth, dpr: devicePixelRatio, visualScale: visualViewport.scale, scroll: document.documentElement.scrollWidth }));
  assert.equal(metrics.dpr, 2, 'actual browser page zoom doubles CSS pixel ratio');
  assert.equal(metrics.width, 640, '1280 browser viewport reflows to640 CSS pixels');
  assert.equal(metrics.visualScale, 1, 'not pinch zoom');
  assert.equal(metrics.scroll, metrics.width, 'no document overflow');
  await page.locator('[data-word-key]').first().focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await page.getByText('1 selected word', { exact: true }).waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.line-player audio').waitFor();
  await page.locator('[data-word-key]').first().scrollIntoViewIfNeeded();
  console.log('Zoom layout', await page.locator('[data-word-key]').first().evaluate(el => ({ x: el.getBoundingClientRect().x, y: el.getBoundingClientRect().y, width: el.getBoundingClientRect().width, scrollY, height: innerHeight })));
  if (process.env.TRANSCRIPT_SCREENSHOTS === '1') {
    // Capture compositor pixels directly: Playwright's CSS clip ignores page zoom.
    const cdp = await context.newCDPSession(page);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile('.keyboard-zoom200.png', Buffer.from(data, 'base64'));
    await cdp.detach();
  }
  await page.getByRole('button', { name: 'Transcript help' }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('Tab to a line.', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  console.log('Installed Chrome browser page zoom200%:', JSON.stringify(metrics), 'keyboard/selection/play/help passed; no manual VoiceOver claim');
} finally {
  await context?.close();
  await rm(root, { recursive: true, force: true });
}

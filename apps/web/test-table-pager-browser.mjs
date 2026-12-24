import assert from 'node:assert/strict';
import { chromium } from 'playwright';
const browser = await chromium.launch({executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true});
try {
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  await page.goto(process.env.TEST_BASE_URL || 'http://127.0.0.1:5199/');
  await page.evaluate(async () => {
    const {createApp, h} = await import('/node_modules/.vite/deps/vue.js');
    const {default: Pager} = await import('/src/TablePager.vue');
    const host = document.createElement('div'); document.body.append(host);
    createApp({render: () => h('div', [h(Pager, {label:'Synthetic pages', count:73, offset:200, total:273}), h(Pager, {label:'Legacy pages', count:5, total:25})])}).mount(host);
  });
  const pager = page.getByRole('navigation', {name:'Synthetic pages'});
  assert.equal((await pager.locator('span').textContent()).trim(), '201–273 / 273');
  assert.equal((await page.getByRole('navigation', {name:'Legacy pages'}).locator('span').textContent()).trim(), '5 / 25');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
} finally { await browser.close(); }

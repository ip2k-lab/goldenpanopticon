import assert from 'node:assert/strict';
import { chromium } from 'playwright';
const browser = await chromium.launch({channel:'chrome', headless:true});
try {
  for (const width of [1280, 390, 320]) {
    const page = await browser.newPage({viewport:{width,height:850}});
    let requests = [];
    let lastSearch;
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/search/suggest') {
        requests.push(url.searchParams.get('q'));
        return route.fulfill({json:{suggestions:['cp_fixture']}});
      }
      if (url.pathname === '/api/search') lastSearch = url.searchParams;
      return route.fulfill({json:{count:0,clips:[],token:'fixture',next:null,snapshot:'1'}});
    });
    await page.goto('http://127.0.0.1:5264/#archive-search');
    await page.getByText('Advanced filters', {exact:true}).click();
    const form=page.locator('#archive-search');
    const map=form.getByLabel('Map', {exact:true});
    await map.fill('c'); await map.fill('cp'); await map.fill('cp_');
    await page.waitForTimeout(500);
    assert.deepEqual(requests,['cp_']);
    const list = await map.getAttribute('list');
    assert.equal(await page.locator('datalist').filter({has:page.locator('option[value="cp_fixture"]')}).locator('option').count(),1);
    await map.press('ArrowDown'); await map.press('Escape');
    await form.getByLabel('Recorded from (local, inclusive)').fill('2026-11-10');
    const from=form.getByRole('group',{name:'Round time from'});
    await from.getByLabel('Minutes').fill('2');
    await from.getByLabel('Minutes').dispatchEvent('change');
    await from.getByLabel('Seconds').fill('17.125');
    await from.getByLabel('Seconds').dispatchEvent('change');
    assert.equal(await from.getByLabel('Seconds').inputValue(),'17.125');
    await form.getByRole('button',{name:'Search archive'}).click();
    await page.waitForTimeout(100);
    assert.equal(lastSearch.get('roundFrom'),'137125');
    assert.equal(lastSearch.get('map'),'cp_');
    await from.getByRole('button',{name:'Clear Round time from'}).click();
    assert.equal(await from.getByLabel('Minutes').inputValue(),'');
    const overflow=await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow,false,`overflow at ${width}`);
    await page.close();
  }
  console.log('advanced search Chrome desktop and mobile passed');
} finally { await browser.close(); }

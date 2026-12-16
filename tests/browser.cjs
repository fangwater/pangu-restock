// Use a local headless browser. All responses are synthetic or from web/.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const fixture = JSON.parse(fs.readFileSync('examples/snapshot.example.json','utf8'));
const base = 'https://restock.test/restock/';
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', err => errors.push(err));
    let dataset = null;
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === base+'api/state') return route.fulfill({json:{dataset,id:1,date:dataset?.date,version:1,sha256:'abcd1234'}});
      const file = url.slice(base.length) || 'index.html';
      assert(['index.html','assets/app.js','assets/app.css'].includes(file));
      return route.fulfill({path:'web/'+file});
    });
    await page.goto(base);
    await page.getByText('暂无数据').waitFor();
    dataset = fixture;
    await page.reload();
    await page.locator('tbody a').first().waitFor();
    assert.equal(await page.locator('tbody a').count(), fixture.skus.length);
    await page.locator('input').fill('no-match');
    await page.getByText('查询').click();
    await page.getByText('无记录').waitFor();
    await page.getByText('重置').click();
    await page.locator('tbody a').first().click();
    await page.getByText('待到货批次').waitFor();
    await page.getByRole('link',{name:'数据源与核对'}).click();
    await page.getByText('数据质量').waitFor();
    await page.getByRole('link',{name:'映射与参数'}).click();
    await page.getByText('提前期（天）').waitFor();
    await page.setViewportSize({width:375,height:780});
    await page.getByRole('link',{name:'全仓可售总览'}).click();
    await page.getByText('库存明细').waitFor();
    assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
    assert.deepEqual(errors,[]);
    console.log('Chromium: empty state, filters, details, audit, config, mobile passed');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});

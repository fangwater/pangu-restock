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
    let dataset = null, simulate = false, jobState = 'done', jobs = 0;
    await page.route('**/*', route => {
      const url = route.request().url().split('?')[0];
      if (url === base+'api/refresh') {
        jobs++;
        assert.equal(route.request().method(),'POST');
        assert.equal(route.request().headers()['x-restock-request'],'1');
        return route.fulfill({json:{id:jobs,state:jobState,error:'截面校验失败'}});
      }
      if (url === base+'api/state') return route.fulfill({headers:{"X-Restock-Refresh":simulate?"1":"0","X-Restock-Simulate":simulate?"1":"0"},json:{dataset,id:1,date:dataset?.date,version:1,sha256:'abcd1234'}});
      const file = url.slice(base.length) || 'index.html';
      assert(['index.html','assets/boot.js','assets/engine.js','assets/app.js','assets/styles.css'].includes(file));
      return route.fulfill({path:'web/'+file});
    });
    await page.goto(base);
    await page.getByText('暂无数据截面').waitFor();
    const partial = fixture.inboundOrders[0];
    partial.status = 2;
    partial.lines[0].received = 1;
    dataset = fixture;
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('#tabs .tab').length === 7);
    const remaining = await page.evaluate(order => {
      const pos = window.PanguEngine.position({}, order.lines[0].sku, order.group);
      return pos.batches.filter(b => b.no === order.inboundNo).reduce((n,b) => n+b.qty,0);
    },partial);
    assert.equal(remaining,partial.lines[0].qty-1);
    await page.getByRole('button',{name:'单 SKU 详情'}).click();
    await page.getByText('补货建议').waitFor();
    await page.getByRole('button',{name:'销量与预测'}).click();
    await page.getByText('销量与预测').first().waitFor();
    await page.getByRole('button',{name:'店铺与平台'}).click();
    await page.getByText('店铺与平台对照').waitFor();
    await page.getByRole('button',{name:'备货建议'}).click();
    await page.getByText('断货预警与建议（全仓口径）').waitFor();
    await page.getByRole('button',{name:'数据源与核对'}).click();
    await page.getByText('数据质量清单').waitFor();
    await page.getByRole('button',{name:'映射与参数中心'}).click();
    await page.getByText('提前期四段（天）').waitFor();
    assert.equal(await page.getByText('账户中心').getAttribute('href'),'/accounts/');
    assert(await page.locator('[data-param]').first().isDisabled());
    assert.equal(await page.locator('[data-action="reset"]').count(),0);
    await page.locator('#updateBtn').click();
    await page.getByText('更新完成').waitFor();
    assert.equal(jobs,0);
    simulate = true;
    await page.reload();
    await page.getByRole('button',{name:'映射与参数中心'}).click();
    assert(await page.locator('[data-param]').first().isEnabled());
    assert.equal(await page.locator('[data-action="reset"]').count(),1);
    await page.locator('#updateBtn').click();
    await page.getByText('更新完成').waitFor();
    await page.getByText('提前期四段（天）').waitFor();
    jobState = 'failed';
    await page.locator('#updateBtn').click();
    await page.getByText('更新失败：截面校验失败').waitFor();
    assert.equal(jobs,2);
    assert(await page.locator('#updateBtn').isEnabled());
    await page.setViewportSize({width:375,height:780});
    await page.getByRole('button',{name:'可售总览'}).click();
    await page.getByText('全仓可售', {exact:false}).first().waitFor();
    assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
    assert.deepEqual(errors,[]);
    console.log('Chromium: empty state, 7 tabs, detail, sales, shop, plan, audit, config, mobile passed');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});

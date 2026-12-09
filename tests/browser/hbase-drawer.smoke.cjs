'use strict';
// Synthetic data only: no remote requests, credentials, or live clipboard are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '../..');
const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};
const ns = 'fixture_lab';
const name = 'TICKET_NORMAL_202611';
const tablePath = `/${ns}:${name}`;
const rawValue = JSON.stringify({EVENT_TYPE_ID:203020000,TICKET_ID:'9223372036854775807',COLLECT_CDR_ID:'001793672076888',
  CHARGE:'0.000', ERROR_TYPE:0, PAY_TYPE:'0021', NOTE:'synthetic-example-'.repeat(180) + 'MATCH-AT-TAIL'},null,2);
const all = Array.from({length:20}, (_, i) => ({rowKey:`sample-key-${i+1}`,cells:[{family:'d',qualifier:'',encoding:'utf8',
  timestamp:'1791874739874',value:i === 0 ? rawValue : JSON.stringify({EVENT_TYPE_ID:203020000,TICKET_ID:`fixture-${i + 1}`,CHARGE:'0.000',PAY_TYPE:'0021',ERROR_TYPE:i % 3})}]}));
const textOf = (rows) => rows.map(row => `${row.rowKey} column=d:, timestamp=1791874739874, value=${row.cells[0].value}`).join('\n');
async function verify(browser, width, height, full) {
  const page = await browser.newPage({viewport:{width,height},acceptDownloads:true});
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let releaseRead, rowKey, requestLimit;
  const firstRead = new Promise(resolve => {releaseRead = resolve;});
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {value:{writeText:async value => { window.fixtureCopied = value; }}}));
  await page.route('**/*', async route => {
    const {hostname,pathname:p} = new URL(route.request().url());
    if (hostname !== 'hbase.test') return route.abort();
    if (p.startsWith('/api/')) {
      let data = {};
      const payload = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
      if (p === '/api/status') data = {connected:true,home:'/fixture',conn:{host:'fixture',username:'test'}};
      if (p === '/api/bigdata/status') data = {connected:true,mode:'client',config:{configured:true}};
      if (p === '/api/hbase/list') data = {path:payload.path,items:payload.path === '/' ? [{name:ns,path:`/${ns}`,isDir:true}] : [{name,path:tablePath,isDir:false}]};
      if (p === '/api/hbase/scan') {
        requestLimit = payload.limit;
        await firstRead;
        if (payload.limit === 100) return route.fulfill({status:502,json:{ok:false,error:{message:'模拟读取失败'}}});
        data = payload.limit === 50 ? {limit:50,text:'ROW COLUMN+CELL\nunstructured-fixture'} : {limit:20,rows:all,text:textOf(all),truncated:true};
      }
      if (p === '/api/hbase/get') { rowKey = payload.rowKey; data = {rows:[all[0]],text:textOf([all[0]]),rowCount:1}; }
      return route.fulfill({json:{ok:true,...data}}).catch(()=>{});
    }
    const file = p === '/' ? 'public/index.html' : /^\/shared\/[\w.-]+$/.test(p) ? p.slice(1) : /^\/(?:js\/)?[\w.-]+$/.test(p) ? 'public'+p : '';
    if (!file || !mime[path.extname(file)] || !fs.existsSync(path.join(root,file))) return route.fulfill({status:404,body:''});
    return route.fulfill({contentType:mime[path.extname(file)],body:fs.readFileSync(path.join(root,file))});
  });
  try {
    await page.goto('http://hbase.test/#/resources/hbase');
    await page.locator('#hbaseList .resource-name button').getByText(ns,{exact:false}).dblclick();
    await page.locator('#hbaseList .resource-name button').getByText(name).dblclick();
    const drawer = page.locator('#hbaseScanDialog');
    const result = drawer.locator('#hbaseScanTable');
    await drawer.getByText('正在读取',{exact:true}).waitFor();
    assert.equal(await drawer.locator('#hbaseScanCopy').isDisabled(),true);
    releaseRead();
    await result.getByText('9223372036854775807',{exact:true}).waitFor();
    await drawer.getByText('当前样本：20 行', {exact:false}).waitFor();
    assert.match(await drawer.locator('#hbaseScanState').textContent(),/输出已截断/);
    const geometry = await result.evaluate(el => ({
      overflow:el.closest('.hbase-drawer-body').scrollWidth > el.closest('.hbase-drawer-body').clientWidth + 1,
      maxRow:Math.max(...Array.from(el.querySelectorAll('tbody tr'),tr => tr.getBoundingClientRect().height)),
      h:el.clientHeight, wide:el.scrollWidth > el.clientWidth,
    }));
    assert.equal(geometry.overflow,false);
    assert(geometry.maxRow <= 36, `long payload inflated row to ${geometry.maxRow}px`);
    assert(geometry.h >= 90);
    assert(geometry.wide);
    assert.equal(await result.locator('.hbase-field-code').first().textContent(),'EVENT_TYPE_ID');
    assert.match(await result.locator('tbody tr').first().textContent(),/外来帐目/);
    assert.match(await result.locator('.hbase-field-label').first().textContent(),/计费事件类型标识/);
    assert.equal(await result.locator('tbody tr').count(),20);
    if (process.env.HBASE_SCREENSHOT_DIR) {
      fs.mkdirSync(process.env.HBASE_SCREENSHOT_DIR,{recursive:true});
      await page.screenshot({animations:'disabled',path:path.join(process.env.HBASE_SCREENSHOT_DIR,`hbase-view-${width}.png`)});
    }
    if (full) {
      const expand = drawer.locator('[data-drawer-expand]');
      await expand.click();
      assert.equal(await drawer.evaluate(el => Math.round(el.getBoundingClientRect().width)),width);
      await expand.click();
      await result.evaluate(el => { el.scrollLeft=400; el.scrollTop=150; });
      const frozen = await result.evaluate(el => {
        const grid=el.getBoundingClientRect(), header=el.querySelector('thead th').getBoundingClientRect();
        return Math.abs(grid.left-header.left) <= 2 && Math.abs(grid.top-header.top) <= 2;
      });
      assert(frozen,'header and row-number corner should stay frozen while scrolling');
      const detail = drawer.locator('#hbaseCellDetail');
      const rawCell = result.getByRole('button',{name:/第 1 行 VALUE_RAW/});
      await rawCell.click();
      if (process.env.HBASE_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:path.join(process.env.HBASE_SCREENSHOT_DIR,'hbase-cell-detail.png')});
      assert.equal(await detail.locator('pre').textContent(),rawValue);
      await detail.getByRole('button',{name:'收起原值'}).click();
      assert.equal(await detail.isVisible(),false);
      assert(await rawCell.evaluate(el => document.activeElement === el));
      const search = drawer.locator('#hbaseScanSearch');
      await search.fill('MATCH-AT-TAIL');
      await drawer.getByText('1 / 1 处匹配').waitFor();
      assert.equal(await result.locator('mark.active-match').textContent(),'MATCH-AT-TAIL');
      await drawer.locator('#hbaseScanNext').click();
      await search.fill('');
      await drawer.locator('#hbaseScanCopy').click();
      assert.equal(await page.evaluate(() => window.fixtureCopied),textOf(all));
      const downloading = page.waitForEvent('download');
      await drawer.locator('#hbaseScanDownload').click();
      const download = await downloading;
      assert.equal(fs.readFileSync(await download.path(),'utf8'),textOf(all));
      const input = drawer.locator('#hbaseRowKeyInput');
      await input.fill('sample-key-1');
      await input.press('Enter');
      await drawer.getByText('当前样本：1 行',{exact:false}).waitFor();
      assert.equal(rowKey,'sample-key-1');
      await drawer.locator('#hbaseScanLimit').selectOption('50');
      await drawer.locator('#hbaseScanReload').click();
      await drawer.locator('#hbaseScanText').getByText('unstructured-fixture',{exact:false}).waitFor();
      assert.equal(requestLimit,50);
      await drawer.locator('#hbaseScanLimit').selectOption('100');
      await drawer.locator('#hbaseScanReload').click();
      await drawer.getByText('模拟读取失败',{exact:true}).last().waitFor();
      await drawer.locator('#hbaseScanLimit').selectOption('20');
      await drawer.locator('#hbaseScanRetry').click();
      await drawer.getByText('当前样本：20 行',{exact:false}).waitFor();
    }
    await drawer.getByRole('button',{name:'关闭扫描'}).click();
    assert.equal(await drawer.isVisible(),false);
    assert.deepEqual(errors,[]);
    console.log(`PASS ${width}×${height}: compact rows, reachable controls${full?', scroll, inspect, search, exact lookup, export and retry':''}`);
  } finally { releaseRead(); await page.close(); }
}
(async()=>{
  const browser=await chromium.launch();
  try { for (const [w,h] of [[1440,900],[1024,700],[683,384],[390,844]]) await verify(browser,w,h,w===1440); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});

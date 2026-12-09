'use strict';
// All requests are intercepted. No network or saved credentials are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '../..');
const out = process.env.WB_SCREENSHOTS;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };
const listing = { path: '/fixture', items: [
  {name:'billing-fixture.log', size:84994, mtime:'2026-12-08T00:34:56Z', isDir:false},
  ...['archive','exports','samples'].map(name => ({name, mtime:'2026-12-06T00:08:16Z', isDir:true})),
  ...['events-sample.csv','reconciliation.json','workbench-readme.txt'].map((name,idx) =>
    ({name, size:4096 + idx * 18115, mtime:'2026-12-07T08:21:00Z', isDir:false})),
] };
const records = Array.from({length:7}, (_, idx) => ({
  idx, BIZ_TYPE:'TEST', RECORD_ID:`DEMO-00${idx + 1}`, EVENT_TYPE:['VOICE','DATA','SMS'][idx % 3],
  STATUS: idx % 3 ? 'READY' : 'CHECKED', AMOUNT: (idx * 108 + 32).toFixed(2),
}));
const offers = Array.from({length:6}, (_, idx) => ({
  OFFER_ID: 10001 + idx, OFFER_NAME:`样例套餐 ${idx + 1}`, STATE: idx < 5 ? 'ACTIVE' : 'EXPIRED',
  EFFECT_DATE:'2026-01-01 00:00:00', EXPIRE_DATE:'2027-01-01 00:00:00',
}));
const session = {loaded:true, filename:'demo-cdr.json', revision:1, total_records:records.length};
async function run(browser, width, height, colorScheme) {
  const page = await browser.newPage({ viewport:{width,height}, colorScheme });
  const errors = [];
  page.setDefaultTimeout(7000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const {hostname, pathname:p} = new URL(route.request().url());
    if (hostname !== 'workbench.test') return route.abort();
    const fixtures = {
      '/api/config':{config:{host:'fixture',username:'demo'},connections:{}},
      '/api/status':{connected:true,home:'/fixture',conn:{host:'fixture',username:'demo'}},
      '/api/sftp/list':listing, '/api/hdfs/list':listing, '/api/hbase/namespaces':{namespaces:[]},
      '/api/bigdata/status':{mode:'ssh',config:{}},'/api/db/status':{sources:{udal:{connected:true,config:{host:'fixture'}}}},
      '/api/query/offer':{status:'complete', source:'pg', schema:'bill_inmemory', offerId:'10001', totalRows:offers.length,
        queriedAt:'2026-12-08T00:34:56Z', steps:[], data:{offers}},
      '/api/voyage/status':{connected:false,config:{}},
      '/cdr/api/session':session,
      '/cdr/api/files':{files:[{name:'demo-cdr.json',size_mb:'0.1',mtime:'示例'}]},
      '/cdr/api/records':{fields:['BIZ_TYPE','RECORD_ID','EVENT_TYPE','STATUS','AMOUNT'], records,page:1,page_size:100,total_pages:1,total:records.length,biz_filter_counts:{TEST:records.length}},'/cdr/api/export-history':{items:[]},
    };
    if (p.startsWith('/api/') || p.startsWith('/cdr/api/')) {
      const data = fixtures[p] || {};
      return route.fulfill({json:{ok:true,...data,result:data}});
    }
    const file = p==='/'?'public/index.html':p==='/cdr/'?'cdr/static/index.html':
      /^\/shared\/[\w.-]+$/.test(p)?p.slice(1):
        /^\/cdr\/static\/(?:js\/)?[\w.-]+$/.test(p)? p.slice(1):
          /^\/(?:js\/)?[\w.-]+$/.test(p)?'public'+p:'';
    const ext=path.extname(file);
    if (!mime[ext]||!fs.existsSync(path.join(root,file))) return route.fulfill({status:404,body:''});
    return route.fulfill({contentType:mime[ext],body:fs.readFileSync(path.join(root,file))});
  });
  const clicked = (selector) => page.locator(selector).click();
  const shown = (selector) => page.locator(selector).waitFor({state:'visible'});
  const noXOverflow = async (locator) => assert(await locator.evaluate(el =>
    el.scrollWidth <= el.clientWidth + 1), `horizontal overflow: ${locator}`);
  const inViewport = async (locator) => {
    await locator.scrollIntoViewIfNeeded();
    assert(await locator.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.top >= -1 && r.bottom <= innerHeight + 1 && r.left >= -1 && r.right <= innerWidth + 1;
    }), `outside viewport: ${locator}`);
  };
  const photo = async name => { if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({ path:path.join(out,width+'-'+name+'.png') });} };
  const dark = async target => assert.equal(await target.locator('html').evaluate(el=>getComputedStyle(el).colorScheme), 'dark');
  const layout = async () => {
    const result = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > innerWidth,
      nav: [...document.querySelectorAll('[data-primary-page]')].every(el=> {
        const r=el.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1;
      })
    }));
    assert.deepEqual(result,{overflow:false,nav:true});
  };
  try {
    await page.goto('http://workbench.test/');
    await shown('#workspacePage');
    assert.equal(await page.locator('.primary-sidebar').evaluate(el => {
      const nav = el.getBoundingClientRect(), main = document.querySelector('#workbenchContent').getBoundingClientRect();
      return nav.right <= main.left + 1 && nav.height > 200;
    }), width > 760, 'wide windows reserve a left navigation rail; narrow windows stack it');
    assert(await page.locator('.topbar').evaluate(el => el.getBoundingClientRect().height <= 44));
    assert.equal(await page.locator('.wb-kicker').count(), 0, 'the workbench has no decorative section labels');
    await dark(page);
    await layout();
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':focus').getAttribute('id'),'skipWorkbench');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator(':focus').getAttribute('id'),'workbenchContent');
    assert.equal(new URL(page.url()).hash,'#/resources/files');
    await page.locator('#fileList .resource-row').first().waitFor();
    await page.locator('#filesSearch').fill('billing-fixture');
    assert.equal(await page.locator('#fileList .resource-row').count(),1);
    const row = page.locator('#fileList .resource-row');
    const date = row.locator('.resource-date');
    assert.match(await date.textContent(), /2026-12-08/);
    await noXOverflow(row);
    await noXOverflow(date);
    assert.equal(await date.evaluate(el => getComputedStyle(el).fontVariantNumeric), 'tabular-nums');
    assert.equal(await page.locator('#filesSort').evaluate(el =>
      el.getBoundingClientRect().height === document.querySelector('#filesSearch').getBoundingClientRect().height), true);
    await page.locator('#filesSearch').blur();
    await inViewport(row);
    const more = row.getByRole('button', {name:'更多操作：billing-fixture.log'});
    await more.click();
    await row.locator('.row-action-menu:popover-open').getByRole('button', {name:'下载'}).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#filesSearch').fill('');
    await page.locator('#filesSearch').blur();
    assert.equal(await page.locator('#fileList .resource-row').count(), listing.items.length);
    await photo('01-resources');
    await clicked('#tabHdfs'); await shown('#hdfsPane');
    await clicked('#tabHbase'); await shown('#hbasePane');
    await clicked('[data-primary-page="query"]'); await shown('#phoneQueryForm');
    for (const [tab, form] of [['productInstance','productInstance'],['offer','offer'],['eventType','eventType'],['threshold','threshold'],['relations','relations']]) {
      await clicked(`[data-query-tab="${tab}"]`);
      await shown(`#${form}QueryForm`);
    }
    assert.equal(await page.locator('[aria-current="page"]').getAttribute('data-primary-page'),'query');
    await layout();
    if (width<531) assert.equal(await page.locator('.query-tabs').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    await photo('02-query');
    await inViewport(page.locator('#btnRelationsQuery'));
    await inViewport(page.locator('[data-query-result="relations"] .query-empty button'));
    await clicked('[data-query-tab="offer"]');
    await page.locator('#offerInput').fill('10001');
    await clicked('#btnOfferQuery');
    const offerTable = page.locator('[data-query-result="offer"] .query-table').first();
    await offerTable.getByText('样例套餐 1').waitFor();
    assert.equal(await offerTable.locator('tbody tr').count(), offers.length);
    await inViewport(offerTable.getByText('样例套餐 1'));
    await photo('06-query-results');
    await clicked('[data-primary-page="redis"]'); await shown('#redisPage');
    for (const tab of ['sync','indexes','history','snapshots']) {
      await clicked(`[data-redis-tab="${tab}"]`);
      await shown(`#redisPanel-${tab}`);
    }
    await shown('#snapshotSearch');
    await noXOverflow(page.locator('.snapshot-grid'));
    await layout(); await photo('03-redis');
    await page.goBack(); await page.waitForURL('**/#/redis/history');
    await clicked('[data-primary-page="cdr"]'); await shown('#cdrFrame');
    const frame = page.frameLocator('#cdrFrame');
    await frame.locator('#fileSelect option[value="demo-cdr.json"]').waitFor({state:'attached'});
    await dark(frame);
    await frame.locator('#recordBody').getByText('DEMO-001').waitFor();
    assert.equal(await frame.locator('#pageText').textContent(),'第 1 / 1 页');
    await layout(); await photo('04-cdr');
    const tableViewport = frame.locator('.table-wrap');
    assert(await tableViewport.evaluate(el => el.clientHeight >= 74), 'CDR table must not collapse');
    await inViewport(frame.locator('#recordBody').getByText('DEMO-001'));
    await noXOverflow(frame.locator('.filter-toolbar'));
    const buttonStyle = await frame.locator('#btnExport').evaluate(el => {
      const oldDisabled = el.disabled;
      const oldTransition = el.style.transition;
      el.style.transition = 'none';
      el.disabled = true;
      const colors = [getComputedStyle(el).backgroundColor, getComputedStyle(el).color];
      el.disabled = oldDisabled;
      el.style.transition = oldTransition;
      return colors;
    });
    assert.deepEqual(buttonStyle, ['rgb(20, 20, 24)','rgb(162, 157, 150)']);
    await frame.locator('[data-open-operation="history"]').click();
    await frame.locator('#operationsDialog[open]').waitFor();
    await frame.locator('[data-close="operationsDialog"]').click();
    await clicked('#btnConnect'); await shown('#connectionDialog[open]');
    await page.waitForFunction(()=>document.querySelector('#connectionDialog .wb-dialog__body').scrollTop===0);
    await photo('05-connections');
    const lowEmphasis = page.locator('[data-connection-use-ssh]');
    assert.equal(await lowEmphasis.evaluate(el => getComputedStyle(el).color),
      await lowEmphasis.evaluate(el => getComputedStyle(el.closest('dialog')).color));
    await noXOverflow(page.locator('#connectionDialog .wb-dialog__body'));
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#connectionDialog').isVisible(),false);
    assert.equal(await page.locator(':focus').getAttribute('id'),'btnConnect');
    assert.deepEqual(errors,[]);
    console.log('PASS',width+'×'+height,colorScheme,'resources, query, Redis, CDR and connection drawer');
  } finally { await page.close(); }
}
async function checkUpdateWindow(browser) {
  const { createUpdateProgressWindow } = require('../../desktop/update-progress-window.cjs');
  let dataUrl;
  class Window {
    webContents = { setWindowOpenHandler() {}, on() {}, send() {} };
    isDestroyed() { return false; }
    setMenu() {}
    on() {}
    show() {}
    async loadURL(url) { dataUrl = url; }
  }
  createUpdateProgressWindow({ BrowserWindow:Window, parent:() => null, log:()=>{} }).open('1.0.24');
  const page = await browser.newPage({ viewport:{width:454, height:220} });
  try {
    await page.goto(dataUrl);
    await page.evaluate(() => {
      document.querySelector('#version').textContent = '版本 1.0.24';
      document.querySelector('#percent').textContent = '100%';
      document.querySelector('#status').textContent = '已下载 120.9 MB / 120.9 MB · 12.0 MB/s';
      document.querySelector('#bar').value = 100;
    });
    assert(await page.locator('html').evaluate(el => el.scrollHeight <= innerHeight && el.scrollWidth <= innerWidth));
    assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(23, 23, 28)');
    if (out) await page.screenshot({ path:path.join(out,'454-update.png') });
    console.log('PASS isolated download progress window 454×220');
  } finally { await page.close(); }
}
(async()=>{
  const browser=await chromium.launch();
  try { await run(browser,1366,820,'light'); await run(browser,683,384,'dark'); await run(browser,390,844,'light'); await run(browser,320,720,'dark'); await checkUpdateWindow(browser); }
  finally { await browser.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });

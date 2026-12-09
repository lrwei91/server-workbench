'use strict';
// All requests are intercepted. No network or saved credentials are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '../..');
const out = process.env.WB_SCREENSHOTS;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };
const listing = { path: '/fixture', items: [{name:'billing-fixture.log', size:84, isDir:false},{name:'archive',isDir:true}] };
const session = {loaded:true, filename:'demo-cdr.json', revision:1, total_records:1};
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
      '/api/bigdata/status':{mode:'ssh',config:{}},'/api/db/status':{sources:{}},
      '/api/voyage/status':{connected:false,config:{}},
      '/cdr/api/session':session,
      '/cdr/api/files':{files:[{name:'demo-cdr.json',size_mb:'0.1',mtime:'示例'}]},
      '/cdr/api/records':{fields:['BIZ_TYPE','RECORD_ID'], records:[{idx:0,BIZ_TYPE:'TEST',RECORD_ID:'DEMO-001'}],page:1,page_size:100,total_pages:1,total:1,biz_filter_counts:{TEST:1}},'/cdr/api/export-history':{items:[]},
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
    await photo('01-resources');
    await clicked('#tabHdfs'); await shown('#hdfsPane');
    await clicked('#tabHbase'); await shown('#hbasePane');
    await clicked('[data-primary-page="query"]'); await shown('#phoneQueryForm');
    await clicked('[data-query-tab="relations"]'); await shown('#relationsQueryForm');
    assert.equal(await page.locator('[aria-current="page"]').getAttribute('data-primary-page'),'query');
    await layout();
    if (width<531) assert.equal(await page.locator('.query-tabs').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    await photo('02-query');
    await clicked('[data-primary-page="redis"]'); await shown('#redisPage');
    await clicked('[data-redis-tab="snapshots"]'); await shown('#snapshotSearch');
    await layout(); await photo('03-redis');
    await page.goBack(); await page.waitForURL('**/#/redis/archive');
    await clicked('[data-primary-page="cdr"]'); await shown('#cdrFrame');
    const frame = page.frameLocator('#cdrFrame');
    await frame.locator('#fileSelect option[value="demo-cdr.json"]').waitFor({state:'attached'});
    await dark(frame);
    await frame.locator('#recordBody').getByText('DEMO-001').waitFor();
    assert.equal(await frame.locator('#pageText').textContent(),'第 1 / 1 页');
    await layout(); await photo('04-cdr');
    await frame.locator('[data-open-operation="history"]').click();
    await frame.locator('#operationsDialog[open]').waitFor();
    await frame.locator('[data-close="operationsDialog"]').click();
    await clicked('#btnConnect'); await shown('#connectionDialog[open]');
    await page.waitForFunction(()=>document.querySelector('#connectionDialog .wb-dialog__body').scrollTop===0);
    await photo('05-connections');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#connectionDialog').isVisible(),false);
    assert.equal(await page.locator(':focus').getAttribute('id'),'btnConnect');
    assert.deepEqual(errors,[]);
    console.log('PASS',width+'×'+height,colorScheme,'resources, query, Redis, CDR and connection drawer');
  } finally { await page.close(); }
}
(async()=>{
  const browser=await chromium.launch();
  try { await run(browser,1366,820,'light'); await run(browser,683,384,'dark'); await run(browser,390,844,'light'); }
  finally { await browser.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });

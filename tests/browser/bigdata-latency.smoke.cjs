'use strict';
// All traffic is fulfilled locally in Chromium; nothing reaches remote services.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const dir=path.resolve(__dirname,'../..');
const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};
(async()=>{
  const browser=await chromium.launch();
  let releaseDb; const db=new Promise(r=>{releaseDb=r});
  let releaseScan; const pendingScan=new Promise(r=>{releaseScan=r});
  const tableName='ACCUMULATOR_FIXTURE_WITH_A_LONG_TABLE_NAME_FOR_LAYOUT';
  const tablePath=`/ns_fixture_billing_workbench:${tableName}`;
  try {
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    const reads = []; let blockingDb=true;
    let releasePreview; const preview=new Promise(r=>{releasePreview=r});
    await page.route('**/*',async r=>{
      const {hostname,pathname:p}=new URL(r.request().url());
      if(hostname!=='fixture.test')return r.abort();
      if(p.startsWith('/api/')){
        let data={};
        if(p==='/api/status')data={connected:true,home:'/test',conn:{host:'test-workbench-deliberately-long-host-name.example.invalid',username:'fixture'}};
        if(p==='/api/bigdata/status')data={mode:'ssh',config:{}};
        if(p==='/api/db/status'&&blockingDb)await db;
        if(p==='/api/hdfs/list'){
          const {path:target}=r.request().postDataJSON();reads.push(target);
          data={path:target,items:target==='/apps'?[{name:'next',path:'/apps/next',isDir:true}]:
            [{name:'preview.txt',path:'/apps/next/preview.txt',isDir:false,size:24}]};
        }
        if(p==='/api/hdfs/preview'){ await preview; data={text:'old cancelled preview'}; }
        if(p==='/api/hbase/list'){
          const {path:target}=r.request().postDataJSON();
          data={path:target,items:target==='/'?[{name:'ns',path:'/ns',isDir:true}]:[{name:tableName,path:tablePath,isDir:false}]};
        }
        if(p==='/api/hbase/scan') { await pendingScan; data={limit:20,text:'ROW COLUMN+CELL\nfixture-result'}; }
        return r.fulfill({json:{ok:true,...data}}).catch(()=>{});
      }
      const file=p==='/'?'public/index.html':/^\/shared\/[\w.-]+$/.test(p)?p.slice(1):/^\/(?:js\/)?[\w.-]+$/.test(p)?'public'+p:'';
      if(!file||!mime[path.extname(file)]||!fs.existsSync(path.join(dir,file)))return r.fulfill({status:404,body:''});
      return r.fulfill({body:fs.readFileSync(path.join(dir,file)),contentType:mime[path.extname(file)]});
    });
    await page.goto('http://fixture.test/#/resources/hdfs');
    await page.locator('#hdfsList .resource-row').first().waitFor();
    assert.equal(blockingDb,true); assert.deepEqual(reads,['/apps']);
    await page.locator('#hdfsList .resource-name button').dblclick();
    await page.locator('#hdfsList .resource-name button').filter({hasText:'preview.txt'}).waitFor();
    const cancelled=page.waitForEvent('requestfailed', {predicate:r=>r.url().endsWith('/api/hdfs/preview')});
    const started=page.waitForRequest(r=>r.url().endsWith('/api/hdfs/preview'));
    await page.locator('#hdfsList .resource-name button').dblclick(); await started;
    await page.keyboard.press('Escape'); await cancelled; releasePreview();
    assert.equal(await page.locator('#previewDialog').isVisible(),false);
    await page.locator('#hdfsPane .location-bar').getByRole('button',{name:'返回上级 HDFS 目录'}).click();
    await page.locator('#hdfsList .resource-name button').filter({hasText:'next/'}).waitFor();
    assert.deepEqual(reads,['/apps','/apps/next'],'return uses only fresh same-session listing');
    const fresh=page.waitForResponse(r=>r.url().endsWith('/api/hdfs/list'));
    await page.locator('#hdfsPane .location-bar').getByRole('button',{name:'刷新',exact:true}).click(); await fresh;
    assert.deepEqual(reads,['/apps','/apps/next','/apps'],'explicit refresh bypasses metadata');
    await page.locator('#tabHbase').click();
    await page.locator('#hbaseList .resource-name button').first().dblclick();
    await page.locator('#hbaseList .resource-name button').filter({hasText:tableName}).dblclick();
    await page.locator('#hbaseScanState').getByText('正在读取',{exact:true}).waitFor();
    for (const width of [1366, 683, 390, 320]) {
      await page.setViewportSize({width,height:720});
      const stats=await page.locator('#explorerState').evaluate(el => {
        const range=document.createRange();
        range.setStart(el.firstChild, 0);
        range.setEnd(el.firstChild, 'HBase · 正在读取'.length);
        const box=el.getBoundingClientRect(), header=el.closest('.panel-heading').getBoundingClientRect();
        const connected=el.previousElementSibling.getBoundingClientRect();
        const line=getComputedStyle(el);
        return {oneLine: line.whiteSpace==='nowrap' && box.height <= parseFloat(line.lineHeight) + 1,
          actionFits: range.getBoundingClientRect().width <= el.clientWidth + 1,
          within: box.right <= header.right && connected.right <= box.left + 1,
          truncated: el.scrollWidth > el.clientWidth,
          title:el.title};
      });
      assert.equal(stats.oneLine,true,`status wraps at ${width}px`);
      assert.equal(stats.within,true,`toolbar overflows at ${width}px`);
      assert.equal(stats.actionFits,true,`loading label clipped at ${width}px`);
      if (width <= 390) assert.equal(stats.truncated,true);
      assert.equal(stats.title,`HBase · 正在读取 · ${tablePath}`);
    }
    releaseScan();
    await page.locator('#hbaseScanText').getByText('fixture-result',{exact:false}).waitFor();
    assert.equal(await page.locator('#explorerState').getAttribute('title'),`HBase · 样本已加载 · ${tablePath}`);
    blockingDb=false; releaseDb();
    console.log('PASS: resource restores while DB is blocked; directory return avoids round trip; refresh reads fresh; preview aborts; HBase scan renders and its status remains one line at four widths.');
  } finally {releaseDb(); releaseScan(); await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});

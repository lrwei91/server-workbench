'use strict';
// Run: node tests/browser/render-bounds.bench.cjs [--baseline]. All HTTP is intercepted;
// no Workbench service, SSH host, database, Redis, or saved user profile is contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const dir = path.resolve(__dirname, '../..');
const baseline = process.argv.includes('--baseline');
const fixture = Array.from({length: 2000}, (_, i) => ({name: 'fake-' + String(i).padStart(4, '0') + '.log', size: i, isDir: false}));
const stored = new Map();
const mime = {'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.html':'text/html'};
function asset(file) {
  if (!stored.has(file)) stored.set(file, baseline
    ? execFileSync('git', ['show', '15174e0:' + file], {cwd:dir, stdio:['ignore','pipe','ignore']})
    : fs.readFileSync(path.join(dir, file)));
  return stored.get(file);
}
async function once(browser, check) {
  const page = await browser.newPage({viewport:{width:1280,height:850}});
  page.setDefaultTimeout(9000);
  let failOptional = false, sshOnline = true, statusCalls = 0, delayOld = false, releaseOld, hdfsMode = 'client';
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const {hostname,pathname:p} = new URL(route.request().url());
    if (hostname !== 'fixture.test') return route.abort();
    if (p.startsWith('/api/')) {
      let result = {};
      if (p === '/api/status') { statusCalls++; result = {connected:sshOnline,home:'/fixture',conn:{host:'fixture',username:'tester'}}; }
      if (p === '/api/connect') result = {config:{username:'tester',host:'fixture'},home:'/new-home'};
      if (p === '/api/sftp/list') {
        const requested = route.request().postDataJSON().path;
        result = requested === '/new-home' ? {path:requested,items:[{name:'new-session-only'}]} : {path:'/fixture',items:fixture};
        if (delayOld && requested === '/fixture') { await new Promise(ok=>{releaseOld=ok});result={path:'/fixture',items:[{name:'obsolete-session'}]}; }
      }
      if (p === '/api/bigdata/connect') {hdfsMode='client';result={mode:hdfsMode,connected:true,config:{configured:true}}}
      if (p === '/api/bigdata/status') result = {mode:hdfsMode,connected:hdfsMode==='client',config:{configured:true}};
      if (p === '/api/bigdata/use-ssh') {hdfsMode='ssh';result={mode:hdfsMode}}
      if (p === '/api/hdfs/list') result = {path:'/hdfs',items:[{name:hdfsMode+'-entry'}]};
      if (p === '/api/voyage/status' && failOptional) return route.fulfill({status:503,json:{ok:false,error:'fixture failure'}});
      return route.fulfill({json:{ok:true,...result}});
    }
    const file = p === '/' ? 'public/index.html' : /^\/shared\/[\w.-]+$/.test(p) ? p.slice(1)
      : /^\/(js\/)?[\w.-]+$/.test(p) ? 'public'+p : '';
    if (!file || !mime[path.extname(file)]) return route.fulfill({status:404,body:''});
    return route.fulfill({body:asset(file), contentType:mime[path.extname(file)]});
  });
  try {
    await page.goto('http://fixture.test/');
    const rows = page.locator('#fileList .resource-row');
    await rows.first().waitFor();
    const resourceNodes = await rows.count();
    const filter = await page.evaluate(() => {
      const input=document.querySelector('#filesSearch'), timings=[];
      for (const value of ['fake-0','fake-1','fake-0','fake-1','fake-0']) {
        const start=performance.now();input.value=value;input.dispatchEvent(new Event('input'));void document.querySelector('#fileList').offsetHeight;timings.push(performance.now()-start);
      }
      return timings.sort((a,b)=>a-b)[2];
    });
    if (check) {
      assert.equal(resourceNodes,100);
      await page.locator('#filesSearch').fill('');
      const nav=page.getByRole('navigation',{name:'服务器文件分页'});
      await nav.getByRole('button',{name:'末页'}).click();
      assert.equal(await rows.first().locator('.resource-name button').textContent(),'fake-1900.log');
      await page.locator('#filesSearch').fill('fake-1999');assert.equal(await rows.count(),1);
      await rows.first().getByRole('button',{name:'更多操作：fake-1999.log'}).click();
      assert.equal(await rows.first().getByRole('button',{name:'下载',exact:true}).isVisible(),true);
      await page.keyboard.press('Escape');
      await page.locator('#filesSearch').fill('');
      // Optional status failure must leave the loaded/working SSH listing in place, but an authoritative drop clears it.
      async function poll() {
        const before=statusCalls; await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await new Promise((ok,fail)=>{const started=Date.now();const t=setInterval(()=>{if(statusCalls>before){clearInterval(t);ok()}else if(Date.now()-started>8000){clearInterval(t);fail(Error('status fixture not polled'))}},20)});
        await page.waitForFunction(()=>document.querySelector('#fileList')?.getAttribute('aria-busy')!=='true');
      }
      failOptional=true; await poll();
      await page.waitForTimeout(120);
      assert.equal(await rows.count(),100);
      // Start a listing on the old connection, reconnect without releasing it, and ensure only the new home arrives.
      delayOld=true;
      const listed=page.waitForRequest(r=>r.url().endsWith('/api/sftp/list'));
      await page.locator('#btnRefresh').evaluate(button=>button.click());await listed;
      await page.locator('#btnConnect').click();
      await page.locator('[data-connection-connect="ssh"]').click();
      await page.locator('#connectionDialog').press('Escape');
      await page.locator('#fileList .resource-name button').filter({hasText:'new-session-only'}).waitFor();
      releaseOld();delayOld=false;
      assert.equal(await rows.count(),1);
      // Both modes use SSH. Switching sources must remove the old buttons and fetch the selected pane.
      await page.locator('#btnConnect').click();await page.locator('[data-connection-connect="bigdata"]').click();
      await page.locator('#connectionDialog').press('Escape');
      await page.locator('[data-tab="hdfs"]').click();
      await page.locator('#hdfsList .resource-name button').filter({hasText:'client-entry'}).waitFor();
      await page.locator('#btnConnect').click();await page.locator('[data-connection-use-ssh]').click();
      await page.locator('#connectionDialog').press('Escape');
      await page.locator('#hdfsList .resource-name button').filter({hasText:'ssh-entry'}).waitFor();
      assert.equal(await page.locator('#hdfsList').getByText('client-entry').count(),0);
      await page.locator('[data-tab="files"]').click();
      sshOnline=false;await poll();await rows.first().waitFor({state:'detached'});failOptional=false;
    }
    const query = await page.evaluate(async enforce => {
      const q=await import('/js/query-results.js');
      const host=document.body.appendChild(document.createElement('div'));q.watchQueryResults(host);
      const payload=Array.from({length:10},(_,g)=>Array.from({length:500},(_,n)=>({prod_inst_id:String(1000000+g*500+n),
        region:'fixture',value:n,kind:'simulated',account:g,flag:true,fee:10+n,state:'ok',...(n===499?{last_only:'late-column'}:{})})));
      const start=performance.now();
      host.append(...payload.map((r,g)=>q.resultSection(g===3?'产品实例':'分组'+g,r,{open:true})));
      await Promise.resolve();void host.offsetHeight;
      const elapsed=performance.now()-start,totalRows=host.querySelectorAll('tbody tr').length,nodes=host.querySelectorAll('*').length;
      if(enforce) {
        if(totalRows!==100||host.querySelectorAll('table').length!==1)throw Error('unbounded result DOM');
        if(!host.querySelector('thead')?.textContent.includes('last_only'))throw Error('lost late columns');
        const findButton=(root,name)=>[...root.querySelectorAll('button')].find(b=>b.textContent===name);
        findButton(host,'末页').click();
        const last=host.querySelector('tbody tr:last-child'); if(!last.textContent.includes('late-column'))throw Error('last data not accessible');
        let hop;document.addEventListener('workbench:instance',e=>{hop=e.detail},{once:true,capture:true});
        findButton(last,'在 Redis 中打开').click(); if(hop?.id!=='1001999'||hop.destination!=='redis')throw Error('lost instance action');
        const groups=host.querySelectorAll('.result-group-button');groups[1].click();groups[3].click();
        if(!host.querySelector('tbody tr:last-child').textContent.includes('1001999')||host.querySelectorAll('table').length!==1)throw Error('group page not retained');
        host.replaceChildren();await Promise.resolve();host.append(q.resultSection('新结果',[{id:'reset'}]));await Promise.resolve();
        if(!host.querySelector('tbody')?.textContent.includes('reset'))throw Error('new result not mounted');
      }
      host.remove();return {elapsed,totalRows,nodes};
    },check);
    assert.deepEqual(errors,[]);
    return {resourceRows:resourceNodes,resourceSearchMs:filter,queryRows:query.totalRows,queryNodes:query.nodes,queryMs:query.elapsed};
  } finally { releaseOld?.(); await page.close(); }
}
(async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});
  try {const runs=[];for(let i=0;i<3;i++)runs.push(await once(browser,!baseline && i===0));
    const median=key=>runs.map(r=>r[key]).sort((a,b)=>a-b)[1];
    console.log(JSON.stringify({base:baseline?'15174e0':'working tree',chromium:browser.version(),runs,median:{resourceSearchMs:median('resourceSearchMs'),queryMs:median('queryMs')}},null,2));}
  finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});

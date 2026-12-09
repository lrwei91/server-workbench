'use strict';
// The real application is served from the checkout; all API data is synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '../..');
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };
const checkedAt = '2026-12-09T08:00:00.000Z';
const sourceSteps = Array.from({ length: 48 }, (_, i) => ({
  name: `模拟来源步骤 ${String(i + 1).padStart(2, '0')}`, table: 'mock_table', source: 'voyage',
  schema: 'bill_inmemory', database: 'fixture-archive', readAt: checkedAt,
  status: [14,15].includes(i) ? 'error' : 'ok', count: [14,15].includes(i) ? 0 : 1,
  ...(i === 14 ? { code: 'VOYAGE_TIMEOUT', elapsedMs: 15000, message: '模拟查询超时' } :
    i === 15 ? { code: 'ARCHIVE_DEADLINE', message: '模拟档案达到耗时预算' } : { elapsedMs: 36 }),
}));

async function check(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  let scenario = 'timeout';
  page.setDefaultTimeout(7500);
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', async route => {
    const { hostname, pathname: p } = new URL(route.request().url());
    if (hostname !== 'workbench.test') return route.abort();
    if (p === '/api/query/product-instance') {
      assert.deepEqual(route.request().postDataJSON(), { productInstanceId: '900001', source: 'voyage', schema: 'bill_inmemory' });
      return route.fulfill({ json: { ok: true, result: {
        status: 'partial', source: 'voyage', schema: 'bill_inmemory', productInstanceId: '900001', totalRows: 1,
        queriedAt: checkedAt, steps: sourceSteps, data: { productInstances: [{ prod_inst_id: '900001' }] },
        ...(scenario === 'timeout' ? {} : { truncated: true, archiveCoverage: {
          limits: { nodesPerKind: 100, rounds: 2, readRows: 2000 },
          limitReasons: [scenario === 'cap' ? '累计读取达到 2000 行' : '规格主键分页游标未前进'],
          missingReferences: {},
        } }),
      } } });
    }
    if (p.startsWith('/api/')) {
      const fixtures = {
        '/api/voyage/status': { connected: true, config: {} },
        '/api/db/status': { sources: {} },
        '/api/config': { config: {}, connections: {} },
        '/api/status': { connected: false, conn: {} },
      };
      return route.fulfill({ json: { ok: true, ...fixtures[p] } });
    }
    const relative = p === '/' ? 'public/index.html' : p.startsWith('/shared/') ? p.slice(1) : 'public' + p;
    const file = path.resolve(root, relative);
    const type = mime[path.extname(file)];
    if (!file.startsWith(root + path.sep) || !type || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: type, body: fs.readFileSync(file) });
  });

  try {
    await page.goto('http://workbench.test/#/query/productInstance');
    await page.locator('#querySourceSelect').selectOption('voyage');
    await page.locator('#productInstanceInput').fill('900001');
    await page.locator('#btnProductInstanceQuery').click();
    const result = page.locator('[data-query-result="productInstance"]');
    const group = result.getByRole('button', { name: '查询步骤与数据来源 · 48 条' });
    await group.click();
    assert.equal(await result.getByText('超时 1 步', { exact: true }).count(), 1);
    assert.equal(await result.getByText('部分步骤因耗时预算未执行', { exact: true }).count(), 1);
    assert.equal(await result.getByText(/受查询上限限制/).count(), 0, 'a timeout is not a row cap');
    const table = result.locator('.query-table-wrap:visible');
    await table.scrollIntoViewIfNeeded();
    let dimensions = await table.evaluate(e => ({ client: e.clientHeight, total: e.scrollHeight }));
    assert(dimensions.client > 30 && dimensions.total > dimensions.client, `source table has a real scroll viewport at ${width}×${height}: ${JSON.stringify(dimensions)}`);
    assert.equal(await table.getAttribute('tabindex'), '0', 'table scroll area is focusable without a mouse');
    const head = table.getByRole('columnheader', { name: '步骤', exact: true });
    assert.equal(await table.getByRole('columnheader', { name: '耗时', exact: true }).count(), 1);
    assert.equal(await table.getByText('15.0 s', { exact: true }).count(), 1);
    await table.hover({ position: { x: 40, y: 48 } });
    const firstTop = (await head.boundingBox()).y;
    await page.mouse.wheel(0, 220);
    await page.waitForFunction(() => document.querySelector('[data-query-result="productInstance"] .query-table-wrap').scrollTop > 0);
    assert(Math.abs((await head.boundingBox()).y - firstTop) <= 2, 'column header remains pinned while the table scrolls');
    await table.focus();
    await page.keyboard.press('End');
    await page.waitForFunction(() => {
      const e = document.querySelector('[data-query-result="productInstance"] .query-table-wrap');
      return e.scrollTop + e.clientHeight >= e.scrollHeight - 2;
    });
    const last = await table.getByText('模拟来源步骤 48').boundingBox();
    const wrapper = await table.boundingBox();
    assert(last.y + last.height <= Math.min(height, wrapper.y + wrapper.height) + 2, 'last row can be read at the bottom');
    await result.getByRole('button', { name: /^产品实例 · 1 条/ }).click();
    await group.click();
    assert(await table.evaluate(e => e.scrollTop > 0), 'switching result groups restores the table position');
    if (width <= 800) assert(await table.evaluate(e => e.scrollWidth > e.clientWidth), 'narrow windows keep horizontal scrolling in the table');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'page has no horizontal overflow');
    if (width === 2048) {
      scenario = 'cap';
      await page.locator('#btnProductInstanceQuery').click();
      await result.getByText('部分结果受查询上限限制', { exact: true }).waitFor();
      scenario = 'cursor';
      await page.locator('#btnProductInstanceQuery').click();
      await result.getByText('查询覆盖不完整', { exact: true }).waitFor();
      assert.equal(await result.getByText(/受查询上限限制/).count(), 0, 'a stalled cursor is not a row cap');
    }
    assert.deepEqual(errors, []);
    console.log(`Archive source table: ${width}×${height}, wheel + keyboard + sticky header + retained group position`);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await chromium.launch(process.env.WB_CHROME_CHANNEL ? { channel: process.env.WB_CHROME_CHANNEL } : {});
  try {
    for (const [width, height] of [[2048,1119],[768,485],[454,650]]) await check(browser, width, height);
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });

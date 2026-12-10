'use strict';
// Actual renderer and synthetic local messages only. No request is sent to an MQ server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '../..');
const out = process.env.WB_SCREENSHOTS;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };
const sample = '{"type":"11","storage_rs":[{"PROD_INST":[{"action":"UPDATE","PROD_INST_ID":9007199254740993,"HIS_ID":0,"memo_x":"样例","UPDATE_DATE":"20261209153000"}]}]}';
async function pageAt(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, acceptDownloads: true });
  const issues = [];
  page.on('pageerror', error => issues.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedMq = text; } } });
  });
  await page.route('**/*', route => {
    const { hostname, pathname } = new URL(route.request().url());
    if (hostname !== 'workbench.test') return route.abort();
    if (pathname.startsWith('/api/')) {
      assert.equal(route.request().method(), 'GET', 'MQ editing has no write or publish endpoint');
      return route.fulfill({ json: { ok: true, connected: false, sources: {}, config: {}, connections: {} } });
    }
    const relative = pathname === '/' ? 'public/index.html' : pathname.startsWith('/shared/') ? pathname.slice(1) : 'public' + pathname;
    const absolute = path.resolve(root, relative);
    if (!absolute.startsWith(root + path.sep) || !mime[path.extname(absolute)] || !fs.existsSync(absolute)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: mime[path.extname(absolute)], body: fs.readFileSync(absolute) });
  });
  await page.goto('http://workbench.test/#/mq');
  await page.getByRole('button', { name: '档案内容', exact: true }).waitFor();
  return { page, issues };
}
async function shoot(page, name) {
  if (!out) return;
  fs.mkdirSync(out, { recursive: true });
  await page.screenshot({ path: path.join(out, name), animations: 'disabled' });
}
const click = (page, name, exact = true) => page.getByRole('button', { name, exact }).click();
const group = (page, name) => page.getByRole('group', { name: '字段分组' }).getByRole('button', { name }).click();
async function desktop(browser) {
  const { page, issues } = await pageAt(browser, 1440, 900);
  const editor = page.locator('#mqEditorPane');
  const preview = page.locator('#mqPreviewPane');
  const getOutput = () => page.locator('#mqPreviewText').textContent();
  try {
    assert.equal(await editor.isVisible(), true);
    assert.equal(await preview.isVisible(), true);
    assert.equal(await page.getByRole('combobox', { name: '选择 MQ 档案模板' }).locator('option:not([disabled])').count(), 2);
    assert.equal(await page.getByRole('button', { name: '同步身份到同表', exact: true }).count(), 0, 'row utilities are not inline');
    assert.equal(await page.getByRole('button', { name: 'ERR-02 删 storage_rs', exact: true }).count(), 0, 'negative cases are not inline');
    assert.equal(await page.locator('#mqEditorContent .mq-field-item').count() < 12, true, 'one field group at a time');
    await shoot(page, 'MQ档案编辑-桌面.png');

    await click(page, '消息头');
    await page.getByRole('heading', { name: '外层消息头' }).waitFor();
    await click(page, '异常测试');
    await click(page, 'ERR-02 删 storage_rs');
    assert.doesNotMatch(await getOutput(), /"storage_rs"/);
    await click(page, '恢复 storage_rs');
    assert.match(await getOutput(), /"storage_rs"/);
    await click(page, 'ERR-03 非法结构');
    assert.match(await getOutput(), /INVALID_STORAGE_RS/);
    await click(page, '恢复数组');
    await click(page, '档案内容');
    await page.getByRole('combobox', { name: 'action 值', exact: true }).selectOption('2');
    assert.match(await getOutput(), /"action": "DELETE"/);
    await page.getByRole('combobox', { name: 'action 值', exact: true }).selectOption('1');
    await click(page, '派生历史行');
    assert.match(await getOutput(), /"action": "INSERT"/);
    assert.equal(await page.getByRole('combobox', { name: '选择数据行' }).locator('option').count(), 2);
    await click(page, '表与行操作');
    await click(page, '删行');
    assert.equal(await page.getByRole('combobox', { name: '选择数据行' }).locator('option').count(), 1);
    await click(page, '新增档案表');
    await page.getByRole('combobox', { name: '选择要添加的档案表预设' }).selectOption('__custom__');
    await page.getByRole('textbox', { name: '自定义表名' }).fill('FIXTURE_TABLE');
    await click(page, '新增表');
    assert.match(await getOutput(), /FIXTURE_TABLE/);
    await click(page, '表与行操作');
    await click(page, '删表');
    assert.doesNotMatch(await getOutput(), /FIXTURE_TABLE/);

    await click(page, '粘贴 JSON');
    await page.locator('#mqImportText').fill('日志 内容[' + sample + ']');
    await click(page, '解析并载入');
    assert.match(await getOutput(), /"PROD_INST_ID": 9007199254740993/);
    assert.equal(await page.locator('#mqTemplateSelect').inputValue(), '__imported__');
    await group(page, '身份、号码与归属');
    await page.getByRole('textbox', { name: 'PROD_INST_ID 值', exact: true }).fill('9007199254740995');
    await click(page, '复制 JSON'); // Exercise a click before a debounced refresh, too.
    assert.match(await page.evaluate(() => window.copiedMq), /9007199254740995/);
    await group(page, '其他字段');
    const search = page.getByRole('searchbox', { name: '筛选剩余字段' });
    await search.fill('memo_x');
    await page.getByRole('textbox', { name: 'memo_x 值' }).waitFor();
    await click(page, 'memo_x 字段选项');
    await page.getByRole('combobox', { name: 'memo_x 字段类型' }).selectOption('null');
    assert.match(await getOutput(), /"memo_x": null/);
    await click(page, '新增行字段');
    await page.getByRole('textbox', { name: '新增行字段名' }).fill('new_test_field');
    await click(page, '新增字段');
    assert.match(await getOutput(), /"new_test_field": ""/);
    await click(page, 'JSON 输出选项');
    await click(page, '单行压缩');
    assert.doesNotMatch(await getOutput(), /\n/);
    await click(page, 'JSON 输出选项');
    const downloadPromise = page.waitForEvent('download');
    await click(page, '下载 .json');
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /^mq-.*\.json$/);
    assert.equal(fs.readFileSync(await download.path(), 'utf8'), await getOutput());
    await click(page, '报文来源选项');
    await page.locator('#mqFileInput').setInputFiles({ name:'fixture.json', mimeType:'application/json', buffer:Buffer.from(sample) });
    await page.waitForFunction(() => document.querySelector('#mqTemplateSelect option:checked')?.textContent === 'fixture.json');
    await click(page, '粘贴 JSON');
    await page.locator('#mqImportText').fill('[{"message_type":10802,"storage_mode":"RS","object_count":1,"storage_rs":[{"prod_inst":[{"act_id":2,"his_id":0,"prod_inst_id":9}]}]}]');
    await click(page, '解析并载入');
    assert.match(await getOutput(), /"message_type"\s*:\s*10802/);
    assert.equal(await page.getByRole('combobox', { name: '选择 MQ 档案模板' }).locator('option:not([disabled])').count(), 2);
    assert.deepEqual(issues, []);
  } finally { await page.close(); }
}
async function compact(browser, width, height) {
  const { page, issues } = await pageAt(browser, width, height);
  try {
    assert.equal(await page.locator('#mqEditorPane').isVisible(), true);
    assert.equal(await page.locator('#mqPreviewPane').isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (width === 390) await shoot(page, 'MQ档案编辑-窄窗.png');
    await click(page, 'JSON 预览');
    await page.getByRole('heading', { name:'JSON 预览', exact:true }).waitFor();
    assert.equal(await page.locator('#mqEditorPane').isVisible(), false);
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /storage_rs/);
    await click(page, '编辑');
    await group(page, '地市与分片路由');
    assert.equal(await page.locator('#mqEditorContent .mq-field-item').count() > 0, true);
    assert.deepEqual(issues, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch();
  try {
    await desktop(browser);
    for (const [width,height] of [[1024, 500], [390, 844], [320, 720]]) await compact(browser, width, height);
  } finally { await browser.close(); }
  console.log('PASS MQ desktop + short and narrow layouts; local editing/import, fields, negative cases, copy and download');
})().catch(err => { console.error(err); process.exitCode = 1; });

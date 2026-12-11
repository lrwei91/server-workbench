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
async function pageAt(browser, width, height, { archiveQuery, mqSend, mqTopics, deviceScaleFactor = 1 } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, acceptDownloads: true, deviceScaleFactor });
  const issues = [];
  page.on('pageerror', error => issues.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedMq = text; } } });
  });
  await page.route('**/*', route => {
    const { hostname, pathname } = new URL(route.request().url());
    if (hostname !== 'workbench.test') return route.abort();
    if (pathname.startsWith('/api/')) {
      if (pathname === '/api/query/product-instance' && archiveQuery) {
        assert.equal(route.request().method(), 'POST');
        return route.fulfill({ json: { ok: true, result: archiveQuery(route.request().postDataJSON()) } });
      }
      if (pathname === '/api/mq/topics' && mqTopics) {
        return route.fulfill({ json: { ok: true, ...mqTopics() } });
      }
      if (pathname === '/api/mq/send' && mqSend) {
        assert.equal(route.request().method(), 'POST');
        return route.fulfill({ json: { ok: true, result: mqSend(route.request().postDataJSON()) } });
      }
      assert.equal(route.request().method(), 'GET', 'MQ editing sends no write request unless user confirms MQ send');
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

    await group(page, '状态与业务属性');
    const status = page.getByRole('combobox', { name: 'STATUS_CD 值', exact: true });
    assert.deepEqual(await status.locator('option').allTextContents(), [
      '100000（在用）', '120000（停机）', '140000', '109998', '109999', '自定义文本…',
    ]);
    await status.selectOption({ label: '120000（停机）' });
    assert.match(await getOutput(), /"STATUS_CD": "120000"/);
    await status.selectOption('__custom__');
    await page.getByRole('textbox', { name: 'STATUS_CD 值', exact: true }).fill('00123');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"STATUS_CD": "00123"/);
    assert.match(await page.locator('#mqPreflight').textContent(), /未满足工作簿在用表稽核条件.*STATUS_CD/);
    await click(page, 'STATUS_CD 字段选项');
    await page.getByRole('combobox', { name: 'STATUS_CD 已知值' }).selectOption({ label: '109999' });
    assert.match(await getOutput(), /"STATUS_CD": "109999"/);
    assert.doesNotMatch(await page.locator('#mqPreflight').textContent(), /未满足工作簿在用表稽核条件.*STATUS_CD/);
    const paymentMode = page.getByRole('combobox', { name: 'PAYMENT_MODE_CD 值', exact: true });
    assert.deepEqual(await paymentMode.locator('option').allTextContents(), ['2100', '1200', '1201', '自定义文本…']);
    await paymentMode.selectOption('__custom__');
    await page.getByRole('textbox', { name: 'PAYMENT_MODE_CD 值' }).fill('006');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"PAYMENT_MODE_CD": "006"/);

    await click(page, '消息头');
    await page.getByRole('heading', { name: '外层消息头' }).waitFor();
    const singleTransaction = page.getByRole('combobox', { name: 'isOneTransaction 值', exact: true });
    assert.equal(await singleTransaction.inputValue(), '0');
    await singleTransaction.selectOption('__custom__');
    assert.match(await getOutput(), /"isOneTransaction": null/, 'entering custom mode keeps the existing value until typing');
    await page.getByRole('textbox', { name: 'isOneTransaction 值' }).fill('CUSTOM');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"isOneTransaction": "CUSTOM"/);
    await click(page, '异常测试');
    await click(page, 'ERR-02 删 storage_rs');
    assert.doesNotMatch(await getOutput(), /"storage_rs"/);
    await click(page, '恢复 storage_rs');
    assert.match(await getOutput(), /"storage_rs"/);
    await click(page, 'ERR-03 非法结构');
    assert.match(await getOutput(), /INVALID_STORAGE_RS/);
    await click(page, '恢复数组');
    await click(page, '档案内容');
    await group(page, '动作与履历');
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
    assert.equal(await page.getByLabel('memo_x 字段类型', { exact: true }).textContent(), '字符串');
    assert.equal(await page.getByRole('combobox', { name: /字段类型/ }).count(), 0);
    await click(page, '新增行字段');
    await page.getByRole('textbox', { name: '新增行字段名' }).fill('new_test_field');
    await click(page, '新增字段');
    assert.doesNotMatch(await getOutput(), /"new_test_field"/);
    await page.getByRole('textbox', { name: 'new_test_field 值' }).fill('001');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"new_test_field": "001"/);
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
    await page.locator('#mqImportText').fill('[{"message_type":10802,"storage_mode":"RS","object_count":1,"storage_rs":[{"account":[{"act_id":2,"his_id":0,"account_id":9,"batch_id":"7"}]}]}]');
    await click(page, '解析并载入');
    assert.match(await getOutput(), /"message_type"\s*:\s*10802/);
    assert.equal(await page.getByRole('combobox', { name: '选择 MQ 档案模板' }).locator('option:not([disabled])').count(), 2);
    assert.match(await getOutput(), /"batch_id":"7"/, 'import leaves the original JSON unchanged');
    await group(page, '其他字段');
    const batch = page.getByRole('textbox', { name: 'batch_id 值', exact: true });
    await batch.fill('7.5');
    assert.equal(await batch.getAttribute('aria-invalid'), 'true');
    assert.match(await getOutput(), /"batch_id":"7"/);
    await batch.fill('8');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"batch_id":8/);
    await click(page, 'batch_id 字段选项');
    assert.equal(await page.getByLabel('batch_id 字段类型', { exact: true }).textContent(), '整数');
    await click(page, '置 null');
    assert.match(await getOutput(), /"batch_id":null/);
    await click(page, 'batch_id 字段选项');
    await click(page, '设值');
    assert.match(await getOutput(), /"batch_id":null/, 'enabling typed input does not inject a value');
    await batch.fill('9');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"batch_id":9/);
    await click(page, '粘贴 JSON');
    await page.locator('#mqImportText').fill('{"type":"11","storage_rs":[{"PROD_INST":[{"ACT_TYPE":"007"},{"ACT_TYPE":7}]}]}');
    await click(page, '解析并载入');
    const actType = page.getByRole('combobox', { name: 'ACT_TYPE 值', exact: true });
    assert.deepEqual(await actType.locator('option').allTextContents(), ['"007"', '自定义文本…']);
    await actType.selectOption('__custom__');
    await page.getByRole('textbox', { name: 'ACT_TYPE 值', exact: true }).fill('19');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"ACT_TYPE":"19"/);
    await click(page, 'ACT_TYPE 字段选项');
    const actTypePresets = page.getByRole('combobox', { name: 'ACT_TYPE 已知值' });
    assert.deepEqual(await actTypePresets.locator('option').allTextContents(), ['选择已知值…', '"007"']);
    await actTypePresets.selectOption({ label: '"007"' });
    assert.match(await getOutput(), /"ACT_TYPE":"007"/);
    await page.getByRole('combobox', { name: '选择数据行' }).selectOption('1');
    assert.deepEqual(await actType.locator('option').allTextContents(), ['7', '自定义文本…']);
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

async function queryArchive(browser, width, height, deviceScaleFactor) {
  const requests = [];
  const productInstanceId = '9223372036854775801';
  const { page, issues } = await pageAt(browser, width, height, { deviceScaleFactor, archiveQuery: (payload) => {
    requests.push(payload);
    const result = { productInstanceId: payload.productInstanceId, schema: payload.schema, status: 'empty', data: {} };
    if (payload.productInstanceId === '2') return { ...result, status: 'failed', steps: [{ status: 'error', message: '模拟档案查询失败' }] };
    if (payload.productInstanceId !== productInstanceId) return result;
    result.status = payload.rootOnly ? 'complete' : 'partial';
    result.data.productInstances = [
      { prod_inst_id: productInstanceId, his_id: '0', acc_nbr: '05951234567', area_code: '0595', lan_id: '  ', common_region_id: '101', update_date: '2026-12-09 10:00:00' },
      { prod_inst_id: productInstanceId, his_id: '1' },
    ];
    if (!payload.rootOnly) result.data.productAttributes =
      [{ prod_inst_attr_id: '3', prod_inst_id: productInstanceId, his_id: '0', attr_value: '00123' }];
    return result;
  } });
  const previewText = () => page.locator('#mqPreviewText').textContent();
  const dialog = page.getByRole('dialog', { name: '查询档案' });
  const instance = dialog.getByRole('textbox', { name: '产品实例 ID' });
  try {
    const initial = await previewText();
    await click(page, '查询档案');
    await instance.fill(productInstanceId);
    await click(dialog, '查询');
    await dialog.getByRole('checkbox', { name: 'PROD_INST（1 行）', exact: true }).waitFor();
    assert.equal(await previewText(), initial, 'querying leaves the editor untouched');
    assert.equal(await dialog.getByRole('checkbox', { name: 'PROD_INST（1 行）', exact: true }).isChecked(), true);
    assert.equal(await dialog.evaluate(node => node.getBoundingClientRect().width <= innerWidth && node.scrollWidth <= node.clientWidth + 1), true);
    await click(dialog, '载入到模板');
    assert.match(await previewText(), /"PROD_INST_ID": 9223372036854775801/);
    assert.doesNotMatch(await previewText(), /"HIS_ID": 1/);
    assert.doesNotMatch(await previewText(), /"LAN_ID":|"SHARDING_ID":/);
    await group(page, '地市与分片路由');
    const lanId = page.getByRole('combobox', { name: 'LAN_ID 值', exact: true });
    assert.equal(await lanId.inputValue(), '');
    assert.deepEqual(await lanId.locator('option:not([disabled])').allTextContents(), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '自定义文本…']);
    const regionId = page.getByRole('combobox', { name: 'REGION_ID 值', exact: true });
    assert.deepEqual(await regionId.locator('option').allTextContents(), ['101', '自定义文本…']);
    assert.match(await previewText(), /"REGION_ID": 101/);
    const areaCode = page.getByRole('textbox', { name: 'AREA_CODE 值', exact: true });
    await areaCode.fill('0592');
    await areaCode.press('Tab');
    assert.equal(await lanId.locator('option:checked').textContent(), '3');
    assert.match(await previewText(), /"LAN_ID": 3/);
    await lanId.selectOption('__custom__');
    await page.getByRole('textbox', { name: 'LAN_ID 值', exact: true }).fill('11');
    await areaCode.fill('0597');
    await areaCode.press('Tab');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"LAN_ID": 11/);
    await click(page, 'LAN_ID 字段选项');
    assert.equal(await page.getByLabel('LAN_ID 字段类型', { exact: true }).textContent(), '整数');
    assert.equal(await page.getByRole('combobox', { name: /字段类型/ }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '置 null', exact: true }).count(), 0);
    const knownLanIds = page.getByRole('combobox', { name: 'LAN_ID 已知值' });
    await knownLanIds.selectOption({ label: '8' });
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"LAN_ID": 8/);
    await group(page, '其他字段');
    const fieldSearch = page.getByRole('searchbox', { name: '筛选剩余字段' });
    await fieldSearch.fill('起租时间');
    await page.getByText('起租时间', { exact: true }).waitFor();
    assert.deepEqual(await page.locator('#mqEditorContent .mq-field-key').allTextContents(), ['BEGIN_RENT_DATE']);
    await fieldSearch.fill('address_id');
    await page.getByText('地址 ID', { exact: true }).waitFor();

    await click(page, '查询档案');
    await dialog.getByRole('combobox', { name: '档案来源' }).selectOption('voyage:bill_inmemory');
    await dialog.getByRole('checkbox', { name: '同时查询关联档案' }).check();
    await click(dialog, '查询');
    await dialog.getByText('查询部分完成，可从已返回的档案中选择。').waitFor();
    await dialog.getByRole('checkbox', { name: '包含历史及履历未标记的行' }).check();
    await dialog.getByRole('checkbox', { name: 'PROD_INST（2 行）', exact: true }).uncheck();
    await dialog.getByRole('checkbox', { name: 'PROD_INST_ATTR（1 行）', exact: true }).check();
    await dialog.getByRole('combobox', { name: '载入到' }).selectOption('crm-batch');
    await click(dialog, '载入到模板');
    assert.match(await previewText(), /"type": null/);
    assert.doesNotMatch(await previewText(), /"PROD_INST":/);
    await group(page, '状态与业务属性');
    await page.getByRole('textbox', { name: 'ATTR_VALUE 值' }).fill('00124');
    await click(page, '复制 JSON');
    assert.match(await page.evaluate(() => window.copiedMq), /"ATTR_VALUE": "00124"/);

    const edited = await previewText();
    await click(page, '查询档案');
    await instance.fill('1');
    await click(dialog, '查询');
    await dialog.getByText('没有找到可带入模板的档案').waitFor();
    assert.equal(await dialog.getByRole('button', { name: '载入到模板' }).isDisabled(), true);
    await instance.fill('2');
    await click(dialog, '查询');
    await dialog.getByText('模拟档案查询失败').waitFor();
    assert.equal(await dialog.getByRole('button', { name: '载入到模板' }).isDisabled(), true);
    await click(dialog, '取消');
    assert.equal(await previewText(), edited);
    assert.deepEqual(requests.slice(0, 2), [
      { productInstanceId, source: 'pg', schema: 'bill_inmemory', rootOnly: true },
      { productInstanceId, source: 'voyage', schema: 'bill_inmemory', rootOnly: false },
    ]);
    assert.deepEqual(issues, []);
  } finally { await page.close(); }
}

async function sendMqMock(browser) {
  const sent = [];
  const { page, issues } = await pageAt(browser, 1366, 768, {
    mqTopics: () => ({
      topics: ['crm_to_bill_incre_topic', 'crm_to_bill_batch_topic', 'extra_test_topic'],
      status: { connected: true, brokerReachable: true, config: { url: 'http://10.11.2.99:19081', hasPassword: true, baseConfigured: true, configured: true } },
    }),
    mqSend: (payload) => {
      sent.push(payload);
      return {
        delivered: true,
        sendStatus: 'SEND_OK',
        topic: payload.topic,
        tag: payload.tag,
        keys: payload.keys,
        delayLevel: payload.delayLevel,
        bodyBytes: Buffer.byteLength(payload.body, 'utf8'),
        msgId: 'AC190002MOCK0001',
        queueId: 3,
        queueOffset: 99,
        costMs: 14,
        error: '',
        sentAt: '2026-12-11T07:50:00Z',
        viewUrl: `http://10.11.2.99:19081/messages?msgId=AC190002MOCK0001&topic=${payload.topic}`,
        status: { connected: true, brokerReachable: true, config: { url: 'http://10.11.2.99:19081', hasPassword: true, baseConfigured: true, configured: true } },
      };
    },
  });
  try {
    await click(page, '粘贴 JSON');
    await page.locator('#mqImportText').fill(sample.replace('9007199254740993', '9007199254740995'));
    await click(page, '解析并载入');
    await click(page, '发送 MQ');
    const dialog = page.locator('#mqSendDialog');
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#mqSendTopic').inputValue(), 'crm_to_bill_incre_topic');
    await dialog.getByRole('button', { name: /crm_to_bill_batch_topic/ }).click();
    assert.equal(await page.locator('#mqSendTopic').inputValue(), 'crm_to_bill_batch_topic');
    await page.locator('#mqSendPassword').fill('demo-pass');
    await page.locator('#mqSendTag').fill('BATCH');
    await page.locator('#mqSendKeys').fill('SO-2026');
    await page.locator('#mqSendDelay').selectOption('3');
    await click(page, '确认发送消息');
    await page.locator('#mqSendResult').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#mqSendPassword').inputValue(), '');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].confirmed, true);
    assert.equal(sent[0].topic, 'crm_to_bill_batch_topic');
    assert.equal(sent[0].tag, 'BATCH');
    assert.equal(sent[0].keys, 'SO-2026');
    assert.equal(sent[0].delayLevel, 3);
    assert.match(sent[0].body, /9007199254740995/);
    await page.locator('#mqSendResult').getByRole('button', { name: '复制', exact: true }).click();
    assert.equal(await page.evaluate(() => window.copiedMq), 'AC190002MOCK0001');
    await page.locator('#btnMqLoadTopics').click();
    assert.equal(await page.locator('#mqSendTopicList option').count(), 3);
    await shoot(page, 'MQ发送弹窗-桌面.png');
    assert.deepEqual(issues, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.WORKBENCH_BROWSER_CHANNEL || undefined });
  try {
    await desktop(browser);
    await sendMqMock(browser);
    for (const [width,height] of [[1024, 500], [390, 844], [320, 720]]) await compact(browser, width, height);
    await queryArchive(browser, 1366, 768);
    await queryArchive(browser, 1024, 768);
    await queryArchive(browser, 683, 384, 2);
  } finally { await browser.close(); }
  console.log('PASS MQ editing, mock send dialog, archive query and template defaults, copy and download across desktop and compact layouts');
})().catch(err => { console.error(err); process.exitCode = 1; });

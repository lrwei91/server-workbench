const { test, expect } = require('@playwright/test');

const { createServer } = require('../../server/server');
const token = 'browser-fixture';
let server;
let origin;
test.use({ extraHTTPHeaders: { 'x-workbench-token': token },
  launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {} });
test.beforeAll(async () => {
  server = createServer({ token });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

const prefix = 'rate:SERV_SNAPSHOT:';
const setKey = prefix + '35';
const newKey = prefix + '36';
const fulfill = (route, result) => route.fulfill({ json: { ok: true, result } });

test('searches snapshot keys and creates, edits and deletes SET members with confirmation', async ({ page }) => {
  const data = new Map([[setKey, ['fixture-member']]]);
  const mutations = [], searches = [];
  await page.route('**/api/redis-snapshot/search', (route) => {
    const { query, cursor } = route.request().postDataJSON();
    searches.push([query, cursor]);
    const keys = [...data.keys()].filter((key) => query === prefix.slice(0, -1) || key.includes(query));
    return fulfill(route, { keys: query === '35' && cursor === '0' ? [] : keys, cursor: query === '35' && cursor === '0' ? '18' : '0', batches: 1,
      target: { host: 'redis-fixture', port: 16379, db: 0 } });
  });
  await page.route('**/api/redis-snapshot/detail', (route) => {
    const { key } = route.request().postDataJSON();
    const values = data.get(key);
    return fulfill(route, values ? { key, type: 'set', ttl: -1, count: values.length, cursor: '0',
      members: values.map((value) => ({ value, size: value.length })) } : { key, type: 'none' });
  });
  await page.route('**/api/redis-snapshot/mutate', (route) => {
    const { key, action, value, previous, confirmed } = route.request().postDataJSON();
    expect(confirmed).toBe(true); mutations.push(action);
    let removed = false;
    if (action === 'create') data.set(key, [value]);
    else if (action === 'add-member') data.get(key).push(value);
    else if (action === 'replace-member') data.set(key, data.get(key).map((old) => old === previous ? value : old));
    else {
      data.set(key, data.get(key).filter((old) => old !== previous));
      if (!data.get(key).length) { data.delete(key); removed = true; }
    }
    return fulfill(route, { key, removed });
  });
  await page.goto(origin + '/#/redis/snapshots');
  await expect(page.locator('#redisQueryForm')).toBeHidden();
  const panel = page.getByRole('tabpanel', { name: '快照键管理' });
  const dialog = page.locator('#snapshotDialog');
  const confirm = page.locator('#confirmDialog');
  const details = panel.getByRole('region', { name: '快照键内容' });
  await expect(panel.getByLabel('键名搜索')).toHaveValue(prefix.slice(0, -1));
  await panel.getByRole('button', { name: '查询', exact: true }).click();
  await expect(panel.getByRole('button', { name: setKey })).toBeVisible();
  await panel.getByLabel('键名搜索').fill('35');
  await panel.getByRole('button', { name: '查询', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText('查询完成');
  expect(searches.slice(1)).toEqual([['35', '0'], ['35', '18']]);
  await panel.getByRole('button', { name: setKey }).click();
  await expect(details).toContainText('fixture-member');

  await panel.getByRole('button', { name: '添加新键' }).click();
  await expect(dialog.getByLabel('键名')).toHaveValue(prefix);
  await dialog.getByLabel('键名').fill(newKey);
  await dialog.getByLabel('类型').selectOption('set');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('成员（必填）').fill('first');
  await dialog.getByRole('button', { name: '下一步' }).click();
  await expect(confirm).toContainText('DB0');
  await confirm.getByRole('button', { name: '确认执行' }).click();
  await expect(details).toContainText('first');
  await expect(panel.getByRole('status')).toContainText('键已创建');

  await details.getByRole('button', { name: '插入行' }).click();
  await dialog.getByLabel('成员（必填）').fill('second');
  await dialog.getByRole('button', { name: '下一步' }).click();
  await confirm.getByRole('button', { name: '确认执行' }).click();
  const member = (text) => details.getByRole('listitem').filter({ hasText: text });
  await member('second').getByRole('button', { name: '编辑' }).click();
  await expect(dialog.getByLabel('成员（必填）')).toHaveValue('second');
  await dialog.getByLabel('成员（必填）').fill('replaced');
  await dialog.getByRole('button', { name: '下一步' }).click();
  await confirm.getByRole('button', { name: '确认执行' }).click();
  await expect(member('replaced')).toBeVisible();

  await member('first').getByRole('button', { name: '删除' }).click();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(member('first')).toBeVisible();
  for (const value of ['first', 'replaced']) {
    await member(value).getByRole('button', { name: '删除' }).click();
    await expect(confirm).toContainText('最后一个成员');
    await confirm.getByRole('button', { name: '确认执行' }).click();
    await expect(member(value)).toHaveCount(0);
  }
  await expect(panel.getByRole('status')).toContainText('键已移除');
  expect(mutations).toEqual(['create', 'add-member', 'replace-member', 'remove-member', 'remove-member']);
});

for (const viewport of [{ width: 1024, height: 768 }, { width: 683, height: 384 }]) {
  test('snapshot layout fits the viewport at ' + viewport.width + ' CSS px', async ({ page }) => {
    await page.setViewportSize(viewport);
    const longKey = prefix + 'a'.repeat(300);
    await page.route('**/api/redis-snapshot/search', (route) => fulfill(route, { keys: [longKey], cursor: '0', batches: 1,
      target: { host: 'redis-fixture', port: 16379, db: 0 } }));
    await page.route('**/api/redis-snapshot/detail', (route) => fulfill(route, { key: longKey, type: 'string', ttl: -1,
      row: { size: 2000, value: 'b'.repeat(2000) } }));
    await page.goto(origin + '/#/redis/snapshots');
    await page.locator('#snapshotSearch').getByRole('button', { name: '查询', exact: true }).click();
    await page.getByRole('button', { name: longKey }).click();
    await page.getByRole('button', { name: '编辑值' }).click();
    await expect(page.locator('#snapshotDialog')).toBeVisible();
    expect(await page.locator('#snapshotDialog').evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await page.locator('#snapshotDialog').getByRole('button', { name: '取消' }).click();
    expect(await page.locator('.snapshot-grid').evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  });
}

test('batch connection keeps existing sources, reports blocked HDFS/HBase, and does not switch query environment', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const ssh = { host: 'ssh-fixture', username: 'fixture' };
  const pg = { host: 'pg-fixture', username: 'fixture' };
  const bigdata = { configured: true };
  const mapping = { datasourceId: 1, database: 'db-fixture', schema: 'public' };
  const voyage = { apiUrl: 'http://example.invalid/query', hasToken: true,
    mappings: { CRM3DB: mapping, CONFIGDB_CNOS_JF_TEST: mapping } };
  const posts = [];
  let voyageConnected = false;
  await page.route('**/api/**', async (route) => {
    const request = route.request(), pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST') posts.push(pathname);
    const json = (body) => route.fulfill({ json: { ok: true, ...body } });
    switch (pathname) {
      case '/api/config': return json({ config: ssh, connections: { ssh, pg, voyage, bigdata } });
      case '/api/status': return json({ connected: false });
      case '/api/bigdata/status': return json({ connected: false, mode: 'ssh', config: bigdata });
      case '/api/db/status': return json({ sources: { pg: { connected: true, config: pg } } });
      case '/api/voyage/status': return json({ connected: voyageConnected, config: voyage });
      case '/api/connect': return route.fulfill({ status: 502, json: { ok: false, error: { message: '模拟 SSH 失败' } } });
      case '/api/voyage/connect': voyageConnected = true; return json({ connected: true, config: voyage });
      default: return json({});
    }
  });
  await page.goto(origin + '/#/query/productInstance');
  await page.getByRole('button', { name: '连接管理' }).click();
  const dialog = page.locator('#connectionDialog');
  const previousSource = await page.locator('#querySourceSelect').inputValue();
  await dialog.getByRole('button', { name: '测试环境一键连接' }).click();
  const testStatus = dialog.locator('[data-connect-environment-status="test"]');
  await expect(testStatus).toContainText('保留已有连接 1 项');
  await expect(testStatus).toContainText('失败：SSH / SFTP');
  await expect(testStatus).toContainText('待配置：MySQL / UDAL、Doris');
  await expect(testStatus).toContainText('未连接：HDFS/HBase（需先连接 SSH）');
  await dialog.getByRole('button', { name: '工程环境一键连接' }).click();
  await expect(dialog.locator('[data-connect-environment-status="project"]')).toContainText('已连接 1 项');
  expect(posts).toEqual(['/api/connect', '/api/voyage/connect']);
  await expect(page.locator('#querySourceSelect')).toHaveValue(previousSource);
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
});

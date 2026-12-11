'use strict';
// Mocked end-to-end renderer check for the Nacos Config Editor workspace (no live Nacos writes).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '../..');
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };

function createMockNacosState() {
  const configs = new Map([
    ['DEFAULT_GROUP\0ibss-plca-job.yaml', {
      id: '747',
      dataId: 'ibss-plca-job.yaml',
      group: 'DEFAULT_GROUP',
      tenant: 'ibss-billing-test',
      type: 'yaml',
      appName: 'plca',
      md5: '6283cb94ea3311112222333344445555',
      content: 'server:\n  port: 8080\nbilling:\n  batchSize: 500\n',
      contentBytes: 49,
      desc: '批价任务配置',
      configTags: '',
      modifyTime: 1796972000000,
    }],
    ['SHARED_GROUP\0ibss-billing-common.yaml', {
      id: '748',
      dataId: 'ibss-billing-common.yaml',
      group: 'SHARED_GROUP',
      tenant: 'ibss-billing-test',
      type: 'yaml',
      appName: '',
      md5: '11112222333344445555666677778888',
      content: 'spring:\n  profiles:\n    active: test\n',
      contentBytes: 38,
      desc: '',
      configTags: '',
      modifyTime: 1796971000000,
    }],
  ]);
  const history = [
    {
      id: '2349',
      lastId: '-1',
      dataId: 'ibss-plca-job.yaml',
      group: 'DEFAULT_GROUP',
      tenant: 'ibss-billing-test',
      appName: 'plca',
      md5: 'aaaa1111222233334444555566667777',
      opType: 'U',
      srcUser: 'ibss_test_app',
      srcIp: '10.11.2.33',
      content: 'server:\n  port: 8079\nbilling:\n  batchSize: 200\n',
      contentBytes: 49,
      createdTime: '2026-12-11T15:03:53.000+08:00',
      lastModifiedTime: '2026-12-11T15:03:51.000+08:00',
    },
  ];
  return { connected: false, configs, history, saves: [] };
}

async function openWorkbench(browser, width, height, deviceScaleFactor = 1) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor });
  const page = await context.newPage();
  const errors = [];
  const mock = createMockNacosState();

  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });

  await page.addInitScript(() => {
    window.__copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copied = String(text); } },
    });
  });

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname.startsWith('/api/')) {
      const method = route.request().method();
      const body = method === 'POST' ? JSON.parse(route.request().postData() || '{}') : {};
      const reply = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (pathname === '/api/config') {
        return reply({
          ok: true,
          config: { host: '', port: 22, username: '', hasPassword: false },
          connections: {
            ssh: { host: '', port: 22, username: '', hasPassword: false },
            bigdata: { configured: false },
            udal: { host: '', port: 8901, username: '', hasPassword: false },
            doris: { host: '', port: 9030, username: '', hasPassword: false },
            pg: { host: '', port: 5432, username: '', hasPassword: false },
            serviceLogs: { url: 'http://10.11.2.99:23000', datasourceUid: 'uid', username: '', hasPassword: false, baseConfigured: true, configured: false },
            mqPanel: { url: 'http://10.11.2.99:19081', hasPassword: false, baseConfigured: true, configured: false },
            nacos: { url: 'http://10.11.2.24:30188/nacos', namespace: 'ibss-billing-test', username: 'ibss_test_app', hasPassword: true, baseConfigured: true, configured: true, timeoutMs: 15000 },
            voyage: { apiUrl: '', hasToken: false },
            redisArchive: { host: '', port: 16379 },
          },
          configured: true,
          errors: [],
        });
      }
      if (pathname === '/api/status') return reply({ ok: true, connected: false, conn: null, home: null });
      if (pathname === '/api/redis-sync/status') return reply({ ok: true, tables: [], schema: 'bill_inmemory', mode: 'fields-and-direct-subscriptions' });
      if (pathname === '/api/bigdata/status') return reply({ ok: true, connected: false, mode: 'ssh', config: { configured: false } });
      if (pathname === '/api/db/status') return reply({ ok: true, sources: { udal: { connected: false }, doris: { connected: false }, pg: { connected: false } }, defaults: {} });
      if (pathname === '/api/voyage/status') return reply({ ok: true, connected: false, config: {} });
      if (pathname === '/api/service-logs/status') return reply({ ok: true, connected: false, config: {} });
      if (pathname === '/api/mq/status') return reply({ ok: true, connected: false, config: {} });
      if (pathname === '/api/nacos/status') {
        return reply({
          ok: true,
          connected: mock.connected,
          username: mock.connected ? 'ibss_test_app' : '',
          namespace: 'ibss-billing-test',
          namespaceShowName: 'ibss-billing-test',
          namespaceDesc: mock.connected ? '福建计费升级测试环境' : '',
          expiresAt: mock.connected ? Date.now() + 3600000 : 0,
          config: { url: 'http://10.11.2.24:30188/nacos', namespace: 'ibss-billing-test', username: 'ibss_test_app', hasPassword: true, baseConfigured: true, configured: true, timeoutMs: 15000 },
        });
      }
      if (pathname === '/api/nacos/connect') {
        mock.connected = true;
        return reply({
          ok: true,
          connected: true,
          username: 'ibss_test_app',
          namespace: 'ibss-billing-test',
          namespaceShowName: 'ibss-billing-test',
          namespaceDesc: '福建计费升级测试环境',
          expiresAt: Date.now() + 3600000,
          config: { url: 'http://10.11.2.24:30188/nacos', namespace: 'ibss-billing-test', username: 'ibss_test_app', hasPassword: true, baseConfigured: true, configured: true, timeoutMs: 15000 },
        });
      }
      if (pathname === '/api/nacos/configs') {
        const items = [...mock.configs.values()]
          .map(({ content, ...rest }) => rest)
          .sort((a, b) => a.dataId.localeCompare(b.dataId));
        return reply({
          ok: true,
          result: {
            namespace: 'ibss-billing-test',
            namespaceShowName: 'ibss-billing-test',
            namespaceDesc: '福建计费升级测试环境',
            totalCount: items.length,
            matchedCount: items.length,
            groups: ['DEFAULT_GROUP', 'SHARED_GROUP'],
            items,
          },
        });
      }
      if (pathname === '/api/nacos/config/detail') {
        const key = `${body.group}\0${body.dataId}`;
        const item = mock.configs.get(key);
        if (!item) return reply({ ok: false, error: { code: 'NACOS_CONFIG_NOT_FOUND', message: '配置不存在' } }, 404);
        return reply({ ok: true, result: { config: item } });
      }
      if (pathname === '/api/nacos/config/save') {
        mock.saves.push(body);
        const key = `${body.group}\0${body.dataId}`;
        const updated = {
          id: mock.configs.get(key)?.id || '999',
          dataId: body.dataId,
          group: body.group,
          tenant: 'ibss-billing-test',
          type: body.type || 'yaml',
          appName: body.appName || '',
          desc: body.desc || '',
          md5: `dddd00001111222233334444555566${String(mock.saves.length).padStart(2, '0')}`,
          content: body.content,
          contentBytes: Buffer.byteLength(body.content, 'utf8'),
          configTags: '',
          modifyTime: Date.now(),
        };
        mock.configs.set(key, updated);
        return reply({ ok: true, result: { mode: body.mode, config: updated } });
      }
      if (pathname === '/api/nacos/history') {
        return reply({ ok: true, result: { totalCount: mock.history.length, pageNumber: 1, pagesAvailable: 1, items: mock.history } });
      }
      if (pathname === '/api/nacos/history/detail') {
        const found = mock.history.find((item) => item.id === String(body.nid));
        return reply({ ok: true, result: { item: found } });
      }
      return reply({ ok: false, error: { code: 'NOT_FOUND', message: pathname } }, 404);
    }

    const rel = pathname === '/' ? 'public/index.html'
      : pathname.startsWith('/shared/') ? pathname.slice(1)
      : `public${pathname}`;
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return route.fulfill({ status: 404, body: 'not found' });
    const ext = path.extname(abs);
    return route.fulfill({ status: 200, contentType: mime[ext] || 'application/octet-stream', body: fs.readFileSync(abs) });
  });

  await page.goto('http://127.0.0.1:8787/#/nacos', { waitUntil: 'domcontentloaded' });
  return { page, errors, mock, context };
}

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);
}

(async () => {
  const launchOpts = { headless: true };
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) launchOpts.executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  const browser = await chromium.launch(launchOpts);
  try {
    // 1. 1366x768 full interaction flow
    {
      const { page, errors, mock, context } = await openWorkbench(browser, 1366, 768);
      await page.locator('.nc-config-item').first().waitFor({ state: 'visible' });
      assert.equal(await page.locator('.nc-config-item').count(), 2);
      assert.match(await page.locator('.nc-ns-badge').textContent(), /ibss-billing-test/);
      await assertNoOverflow(page, '1366x768 initial');

      // Select ibss-plca-job.yaml, edit, check diff tab, confirm publish dialog
      await page.locator('.nc-config-item', { hasText: 'ibss-plca-job.yaml' }).click();
      await page.locator('#nacosEditorTextarea').waitFor({ state: 'visible' });
      const orig = await page.locator('#nacosEditorTextarea').inputValue();
      assert.match(orig, /port: 8080/);

      await page.locator('#nacosEditorTextarea').fill('server:\n  port: 9090\nbilling:\n  batchSize: 500\n');
      await page.getByRole('tab', { name: /变更对比/ }).click();
      await page.locator('.nc-diff-row--add', { hasText: 'port: 9090' }).waitFor({ state: 'visible' });
      await page.locator('.nc-diff-row--del', { hasText: 'port: 8080' }).waitFor({ state: 'visible' });

      await page.getByRole('button', { name: '预览确认并发布' }).click();
      await page.locator('#nacosDiffDialog').waitFor({ state: 'visible' });
      await page.locator('#btnNacosDiffSubmit').click();
      await page.locator('#nacosDiffDialog').waitFor({ state: 'hidden' });
      assert.equal(mock.saves.length, 1);
      assert.equal(mock.saves[0].mode, 'update');
      assert.equal(mock.saves[0].confirmed, true);

      // History tab + rollback confirmation
      await page.getByRole('tab', { name: '历史版本' }).click();
      await page.locator('.nc-history-item').first().waitFor({ state: 'visible' });
      await page.locator('.nc-history-item').first().click();
      await page.getByRole('button', { name: '回滚到此版本' }).waitFor({ state: 'visible' });
      await page.getByRole('button', { name: '回滚到此版本' }).click();
      await page.locator('#nacosDiffDialog').waitFor({ state: 'visible' });
      await page.locator('#btnNacosDiffSubmit').click();
      await page.locator('#nacosDiffDialog').waitFor({ state: 'hidden' });
      assert.equal(mock.saves.length, 2);
      assert.match(mock.saves[1].content, /port: 8079/);

      // Create new config dialog
      await page.locator('#btnNacosCreate').click();
      await page.locator('#nacosCreateDialog').waitFor({ state: 'visible' });
      await page.locator('#nacosCreateDataId').fill('ibss-extra-test.yaml');
      await page.locator('#nacosCreateContent').fill('feature:\n  enabled: true\n');
      await page.locator('#btnNacosCreateSubmit').click();
      await page.locator('#nacosCreateDialog').waitFor({ state: 'hidden' });
      assert.equal(mock.saves.length, 3);
      assert.equal(mock.saves[2].mode, 'create');
      assert.equal(await page.locator('.nc-config-item').count(), 3);

      // Verify no delete button exists anywhere on the Nacos page
      assert.equal(await page.locator('#nacosPage button', { hasText: '删除' }).count(), 0);

      assert.deepEqual(errors, []);
      await context.close();
    }

    // 2. 1024x768 layout
    {
      const { page, errors, context } = await openWorkbench(browser, 1024, 768);
      await page.locator('.nc-config-item').first().waitFor({ state: 'visible' });
      await page.locator('#nacosEditorTextarea').waitFor({ state: 'visible' });
      await assertNoOverflow(page, '1024x768');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 3. 1366x768 at 200% zoom (683x384 CSS viewport)
    {
      const { page, errors, context } = await openWorkbench(browser, 683, 384, 2);
      await page.locator('.nc-compact-switch').waitFor({ state: 'visible' });
      await page.locator('.nc-config-item').first().waitFor({ state: 'visible' });
      await assertNoOverflow(page, '200% zoom list');
      await page.locator('.nc-config-item').first().click();
      await page.locator('#nacosEditorTextarea').waitFor({ state: 'visible' });
      await assertNoOverflow(page, '200% zoom editor');
      assert.deepEqual(errors, []);
      await context.close();
    }

    console.log('PASS nacos connect, search, edit, diff, publish, history rollback, create, and responsive layouts');
  } finally {
    await browser.close();
  }
})().catch((err) => { console.error(err); process.exit(1); });

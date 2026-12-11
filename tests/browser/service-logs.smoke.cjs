'use strict';
// Mocked end-to-end renderer check for the Service Logs workspace (no live Grafana calls).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '../..');
const out = process.env.WB_SCREENSHOTS;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };

const mockServices = [
  {
    serviceName: 'idis-test-rating-cal-process-0',
    appName: 'ibss-rating-process',
    namespace: 'bill-cnos-jf',
    env: 'test',
    totalCount: 1845,
    errorCount: 2,
    warnCount: 5,
    instanceCount: 1,
    lastTimestamp: '2026-12-11 14:12:10.764000',
  },
  {
    serviceName: 'idis-test-prep-prep-normal-process-0',
    appName: 'ibss-prep-process',
    namespace: 'bill-cnos-jf',
    env: 'test',
    totalCount: 9120,
    errorCount: 0,
    warnCount: 1,
    instanceCount: 2,
    lastTimestamp: '2026-12-11 14:12:11.258000',
  },
  {
    serviceName: 'idis-prep-backend-dev-d956c447c-6gld9',
    appName: 'ibss-prep-process',
    namespace: 'bill-cnos-jf',
    env: 'dev',
    totalCount: 552,
    errorCount: 0,
    warnCount: 0,
    instanceCount: 1,
    lastTimestamp: '2026-12-11 14:10:02.000000',
  },
];

const mockLogsByService = {
  'idis-test-rating-cal-process-0': [
    {
      timestamp: '2026-12-11 14:12:10.764000',
      serviceName: 'idis-test-rating-cal-process-0',
      instanceId: 'idis-test-rating-cal-process-0',
      level: 'ERROR',
      scopeName: 'i.k.i.RatingWorker',
      traceId: '34a491c8f6b09aed29b28252b8acb7b5',
      spanId: 'span-rating-01',
      body: 'Rate batch failed for <img src=x onerror="window.__xss=1"> keyword_hit batch=101',
      logAttributes: { 'log.app_name': 'ibss-rating-process', 'log.thread': 'worker-4' },
      resourceAttributes: { 'k8s.namespace.name': 'bill-cnos-jf' },
    },
    {
      timestamp: '2026-12-11 14:12:09.100000',
      serviceName: 'idis-test-rating-cal-process-0',
      instanceId: 'idis-test-rating-cal-process-0',
      level: '',
      scopeName: '',
      traceId: '',
      spanId: '',
      body: 'raw stdout heartbeat without severity label',
      logAttributes: null,
      resourceAttributes: null,
    },
  ],
};

const mockTraceLogs = [
  {
    timestamp: '2026-12-11 14:12:08.050000',
    serviceName: 'idis-test-prep-prep-normal-process-0',
    instanceId: 'idis-test-prep-prep-normal-process-0',
    level: 'INFO',
    scopeName: 'i.k.i.PrepWorker',
    traceId: '34a491c8f6b09aed29b28252b8acb7b5',
    spanId: 'span-prep-01',
    body: 'Dispatched batch=101 to rating stage',
    logAttributes: { 'log.app_name': 'ibss-prep-process' },
    resourceAttributes: null,
  },
  mockLogsByService['idis-test-rating-cal-process-0'][0],
];

async function openWorkbench(browser, width, height, deviceScaleFactor = 1) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor });
  const errors = [];
  const calls = [];
  let connected = false;
  let config = { url: 'http://10.11.2.99:23000', datasourceUid: 'efqvy8aew3qbkf', username: '', hasPassword: false, baseConfigured: true, configured: false, timeoutMs: 20000 };

  page.setDefaultTimeout(7000);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript(() => {
    window.__copied = '';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.__copied = text; } } });
  });

  await page.route('**/*', async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.hostname !== 'workbench.test') return route.abort();
    const p = reqUrl.pathname;
    if (p.startsWith('/api/')) {
      const method = route.request().method();
      const body = method === 'POST' ? route.request().postDataJSON() : null;
      calls.push({ method, path: p, body });
      if (p === '/api/config') return route.fulfill({ json: { ok: true, config: {}, connections: { serviceLogs: config } } });
      if (p === '/api/service-logs/status') return route.fulfill({ json: { ok: true, connected, config } });
      if (p === '/api/service-logs/connect') {
        assert.equal(body.username, 'bill');
        assert.equal(body.password, 'demo-pass');
        connected = true;
        config = { ...config, username: 'bill', hasPassword: true, configured: true };
        return route.fulfill({ json: { ok: true, connected: true, config } });
      }
      if (p === '/api/service-logs/services') {
        return route.fulfill({ json: { ok: true, result: { range: body.range, from: '2026-12-11 13:12:00', to: '2026-12-11 14:14:00', timezone: 'UTC+8', durationMs: 42, queriedAt: '2026-12-11T06:12:12Z', total: mockServices.length, truncated: false, items: mockServices } } });
      }
      if (p === '/api/service-logs/instances') {
        return route.fulfill({ json: { ok: true, result: { items: [{ instanceId: body.serviceNames[0], totalCount: 100 }] } } });
      }
      if (p === '/api/service-logs/query') {
        if (body.mode === 'trace') {
          return route.fulfill({
            json: {
              ok: true,
              result: {
                mode: 'trace', range: body.range, from: '2026-12-11 13:12:00', to: '2026-12-11 14:14:00', timezone: 'UTC+8',
                traceId: body.traceId, limit: body.limit, order: body.order, hasMore: false, total: mockTraceLogs.length,
                services: [
                  { serviceName: 'idis-test-prep-prep-normal-process-0', count: 1 },
                  { serviceName: 'idis-test-rating-cal-process-0', count: 1 },
                ],
                durationMs: 28, queriedAt: '2026-12-11T06:12:13Z', items: mockTraceLogs,
              },
            },
          });
        }
        let items = mockLogsByService[body.serviceNames[0]] || mockLogsByService['idis-test-rating-cal-process-0'];
        if (Array.isArray(body.severities)) items = items.filter((item) => body.severities.includes(item.level));
        return route.fulfill({
          json: {
            ok: true,
            result: {
              mode: 'service', range: body.range, from: '2026-12-11 13:12:00', to: '2026-12-11 14:14:00', timezone: 'UTC+8',
              serviceNames: body.serviceNames, limit: body.limit, order: body.order, hasMore: false, total: items.length,
              services: [{ serviceName: body.serviceNames[0], count: items.length }],
              durationMs: 19, queriedAt: '2026-12-11T06:12:12Z', items,
            },
          },
        });
      }
      return route.fulfill({ json: { ok: true, connected: false, sources: {}, config: {}, connections: {} } });
    }
    const relative = p === '/' ? 'public/index.html' : p.startsWith('/shared/') ? p.slice(1) : 'public' + p;
    const absolute = path.resolve(root, relative);
    if (!absolute.startsWith(root + path.sep) || !mime[path.extname(absolute)] || !fs.existsSync(absolute)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: mime[path.extname(absolute)], body: fs.readFileSync(absolute) });
  });

  await page.goto('http://workbench.test/#/serviceLogs');
  await page.locator('#serviceLogsPage').waitFor({ state: 'visible' });
  return { page, errors, calls };
}

async function assertNoOverflow(page, label) {
  const result = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
  }));
  assert.equal(result.overflow, false, `${label}: horizontal overflow ${result.scrollWidth} > ${result.innerWidth}`);
}

async function shoot(page, name) {
  if (!out) return;
  fs.mkdirSync(out, { recursive: true });
  await page.screenshot({ path: path.join(out, name), animations: 'disabled' });
}

(async () => {
  const browser = await chromium.launch({ headless: true, channel: process.env.WORKBENCH_BROWSER_CHANNEL || 'msedge' });
  try {
    // 1. Desktop 1366x768 full flow
    {
      const { page, errors, calls } = await openWorkbench(browser, 1366, 768);
      await assertNoOverflow(page, '1366x768 disconnected');
      await page.locator('#slBtnConnSettings').click();
      await page.locator('#connectionDialog').waitFor({ state: 'visible' });
      await page.locator('#serviceLogsUserInput').fill('bill');
      await page.locator('#serviceLogsPassInput').fill('demo-pass');
      await page.locator('[data-connection-connect="serviceLogs"]').click();
      await page.waitForFunction(() => document.querySelector('#serviceLogsPassInput').value === '');
      await page.locator('[data-dialog-close="connectionDialog"]').click();

      await page.locator('.sl-service-item').first().waitFor({ state: 'visible' });
      assert.equal(await page.locator('.sl-service-item').count(), 3);
      assert.equal(await page.evaluate(() => window.__xss || false), false);
      assert.equal((await page.locator('.sl-log-body').first().textContent()).includes('<img src=x'), true);
      await assertNoOverflow(page, '1366x768 service logs');

      // Filter by env = dev
      await page.getByRole('group', { name: '环境过滤' }).getByRole('button', { name: 'dev' }).click();
      assert.equal(await page.locator('.sl-service-item').count(), 1);
      await page.getByRole('group', { name: '环境过滤' }).getByRole('button', { name: '全部' }).click();

      // App grouping mode
      await page.getByRole('group', { name: '分组方式' }).getByRole('button', { name: '按应用' }).click();
      assert.equal(await page.locator('.sl-app-group').count(), 2);
      await page.getByRole('group', { name: '分组方式' }).getByRole('button', { name: '按 Pod' }).click();

      // Select rating pod explicitly and test keyword highlight + empty severity filter + detail expand
      await page.locator('.sl-service-item', { hasText: 'idis-test-rating-cal-process-0' }).click();
      await page.locator('#slKeyword').fill('keyword_hit');
      await page.locator('#slBtnQuery').click();
      await page.locator('mark.sl-mark', { hasText: 'keyword_hit' }).waitFor({ state: 'visible' });
      await page.locator('.sl-row-toggle').first().click();
      await page.locator('.sl-log-detail pre').first().waitFor({ state: 'visible' });
      assert.equal(await page.locator('#slLogStatus').textContent(), '');
      const headerSingleRow = await page.evaluate(() => {
        const left = document.querySelector('.sl-heading-left').getBoundingClientRect();
        const right = document.querySelector('.sl-heading-controls').getBoundingClientRect();
        return Math.abs(left.top - right.top) < 16;
      });
      assert.equal(headerSingleRow, true, '1366x768 header controls should stay on one row');
      await shoot(page, 'service-logs-1366.png');

      // Empty severity toggle
      await page.getByRole('group', { name: '日志级别多选' }).getByRole('button', { name: '空级别' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.sl-log-row').length === 1);
      const lastLevelQuery = calls.filter((c) => c.path === '/api/service-logs/query').at(-1);
      assert.deepEqual(lastLevelQuery.body.severities, ['']);
      await page.getByRole('group', { name: '日志级别多选' }).getByRole('button', { name: '全部级别' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.sl-log-row').length === 2);

      // Copy logs
      await page.locator('#slBtnCopyLogs').click();
      assert.match(await page.evaluate(() => window.__copied), /idis-test-rating-cal-process-0/);

      // Trace cross-process lookup via inline badge clears row-narrowing keyword while preserving it for return
      await page.locator('.sl-trace-link').first().click();
      await page.locator('#slTraceBanner').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#slKeyword').inputValue(), '');
      assert.equal(await page.locator('#slLogStatus').textContent(), '');
      assert.match(await page.locator('#slTraceBanner').textContent(), /命中 2 个进程/);
      await shoot(page, 'service-logs-trace-1366.png');

      // Client-side trace process chip filter
      await page.getByRole('group', { name: '按命中进程过滤' }).getByRole('button', { name: /idis-test-prep-prep-normal-process-0/ }).click();
      assert.equal(await page.locator('.sl-log-row').count(), 1);

      // Return to process logs restores service selection and keyword
      await page.getByRole('button', { name: '返回进程日志' }).click();
      await page.locator('#slTraceBanner').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#slKeyword').inputValue(), 'keyword_hit');
      assert.match(await page.locator('#slContextTitle').textContent(), /idis-test-rating-cal-process-0/);

      // Custom time range disables auto-refresh selector
      await page.locator('#slRangeSelect').selectOption('custom');
      await page.locator('#slCustomRangeBar').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#slAutoRefresh').isDisabled(), true);
      await page.locator('#slRangeSelect').selectOption('1h');
      assert.equal(await page.locator('#slAutoRefresh').isDisabled(), false);

      assert.deepEqual(errors, []);
      await page.close();
    }

    // 2. 1024x768 layout
    {
      const { page, errors } = await openWorkbench(browser, 1024, 768);
      await page.locator('#slBtnConnSettings').click();
      await page.locator('#serviceLogsUserInput').fill('bill');
      await page.locator('#serviceLogsPassInput').fill('demo-pass');
      await page.locator('[data-connection-connect="serviceLogs"]').click();
      await page.locator('[data-dialog-close="connectionDialog"]').click();
      await page.locator('.sl-service-item').first().waitFor({ state: 'visible' });
      await assertNoOverflow(page, '1024x768');
      await shoot(page, 'service-logs-1024.png');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // 3. 1366x768 at 200% zoom (683x384 CSS viewport, dpr 2)
    {
      const { page, errors } = await openWorkbench(browser, 683, 384, 2);
      await page.locator('#slBtnConnSettings').click();
      await page.locator('#serviceLogsUserInput').fill('bill');
      await page.locator('#serviceLogsPassInput').fill('demo-pass');
      await page.locator('[data-connection-connect="serviceLogs"]').click();
      await page.locator('[data-dialog-close="connectionDialog"]').click();
      await page.locator('.sl-compact-switch').waitFor({ state: 'visible' });
      await page.locator('.sl-service-item').first().waitFor({ state: 'visible' });
      await assertNoOverflow(page, '200% zoom services');
      await page.locator('.sl-service-item').first().click();
      await page.locator('.sl-log-row').first().waitFor({ state: 'visible' });
      await assertNoOverflow(page, '200% zoom logs');
      await shoot(page, 'service-logs-zoom200.png');
      assert.deepEqual(errors, []);
      await page.close();
    }

    console.log('PASS service logs connect, grouping, filtering, trace lookup, copy, and responsive layouts');
  } finally {
    await browser.close();
  }
})().catch((err) => { console.error(err); process.exit(1); });

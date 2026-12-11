const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ServiceLogsManager,
  escapeSqlString,
  escapeLikePattern,
  resolveTimeWindow,
  buildLogsQuery,
  parseGrafanaFrame,
  detectEnvironment,
  FUTURE_BUFFER_MS,
} = require('../../server/service-logs');

const FIXED_NOW = Date.UTC(2026, 11, 11, 6, 10, 0); // 2026-12-11 14:10:00 +08:00

function makeConfig(overrides = {}) {
  return {
    url: 'http://grafana.example:23000/',
    datasourceUid: 'efqvy8aew3qbkf',
    username: 'viewer',
    password: 'TOP_SECRET_PASSWORD',
    timeoutMs: 2000,
    ...overrides,
  };
}

function makeResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return typeof payload === 'string' ? payload : JSON.stringify(payload); },
  };
}

function makeFrame(columns, columnValues) {
  return {
    results: {
      A: {
        frames: [{
          schema: { fields: columns.map((name) => ({ name })) },
          data: { values: columnValues },
        }],
      },
    },
  };
}

test('ServiceLogs masks password and rejects invalid SQL/time/config inputs', () => {
  const manager = new ServiceLogsManager(makeConfig(), async () => makeResponse(makeFrame(['ok'], [[1]])), () => FIXED_NOW);
  const status = manager.status();
  assert.equal(status.connected, false);
  assert.equal(status.config.url, 'http://grafana.example:23000');
  assert.equal(status.config.hasPassword, true);
  assert.equal(status.config.configured, true);
  assert.equal(JSON.stringify(status).includes('TOP_SECRET_PASSWORD'), false);

  assert.equal(escapeSqlString("a'b\\c\nd"), "'a\\'b\\\\c\\nd'");
  assert.equal(escapeLikePattern('50%_a\\b'), String.raw`'%50\\%\\_a\\\\b%'`);

  const preset = resolveTimeWindow({ range: '1h' }, FIXED_NOW);
  assert.equal(preset.from, '2026-12-11 13:10:00');
  assert.equal(preset.to, '2026-12-11 14:12:00');
  assert.equal(preset.toMs - FIXED_NOW, FUTURE_BUFFER_MS);

  const custom = resolveTimeWindow({ range: 'custom', from: '2026-12-11T10:00', to: '2026-12-11 11:30:45' }, FIXED_NOW);
  assert.equal(custom.from, '2026-12-11 10:00:00');
  assert.equal(custom.to, '2026-12-11 11:30:45');

  assert.throws(() => resolveTimeWindow({ range: '99d' }, FIXED_NOW), /不支持的时间范围/);
  assert.throws(() => resolveTimeWindow({ range: 'custom', from: '2026-02-30 10:00:00', to: '2026-03-01 10:00:00' }, FIXED_NOW), /有效的日期时间/);
  assert.throws(() => resolveTimeWindow({ range: 'custom', from: '2026-12-11 12:00:00', to: '2026-12-11 11:00:00' }, FIXED_NOW), /不能晚于/);
  assert.throws(() => resolveTimeWindow({ range: 'custom', from: '2026-10-01 00:00:00', to: '2026-12-11 00:00:00' }, FIXED_NOW), /超过 31 天/);

  assert.throws(() => buildLogsQuery({ mode: 'service', range: '1h' }, FIXED_NOW), /选择进程/);
  assert.throws(() => buildLogsQuery({ mode: 'trace', range: '1h' }, FIXED_NOW), /traceId/);
  assert.throws(() => buildLogsQuery({ mode: 'service', serviceName: 'svc-a', limit: 99999 }, FIXED_NOW), /1-5000/);

  assert.equal(detectEnvironment('idis-inmemory-backend-test-abc'), 'test');
  assert.equal(detectEnvironment('idis-prep-backend-dev-xyz'), 'dev');
  assert.equal(detectEnvironment('idis-prep-rollback-normal'), 'other');
});

test('ServiceLogs SQL preserves empty severities, escapes LIKE wildcards, and supports service vs trace modes', () => {
  const allLevels = buildLogsQuery({ mode: 'service', range: '1h', serviceName: 'svc-test-0', keyword: '100%_err', excludeKeyword: "skip'me" }, FIXED_NOW);
  assert.doesNotMatch(allLevels.sql, /severity_text IN/);
  assert.match(allLevels.sql, /service_name = 'svc-test-0'/);
  assert.equal(allLevels.sql.includes(String.raw`body LIKE '%100\\%\\_err%'`), true);
  assert.match(allLevels.sql, /body NOT LIKE '%skip\\'me%'/);
  assert.match(allLevels.sql, /ORDER BY timestamp DESC\nLIMIT 501$/);
  assert.equal(allLevels.reverseAfterSlice, false);

  const ascService = buildLogsQuery({ mode: 'service', range: '1h', serviceNames: ['svc-a', 'svc-b'], severities: ['ERROR', ''], order: 'asc', limit: 50 }, FIXED_NOW);
  assert.match(ascService.sql, /service_name IN \('svc-a', 'svc-b'\)/);
  assert.match(ascService.sql, /severity_text IN \('ERROR', ''\)/);
  assert.match(ascService.sql, /ORDER BY timestamp DESC\nLIMIT 51$/);
  assert.equal(ascService.reverseAfterSlice, true);

  const tracePlan = buildLogsQuery({ mode: 'trace', range: '6h', traceId: 'abc123trace', serviceName: 'ignored-pod' }, FIXED_NOW);
  assert.doesNotMatch(tracePlan.sql, /service_name =/);
  assert.match(tracePlan.sql, /trace_id = 'abc123trace'/);
  assert.match(tracePlan.sql, /ORDER BY timestamp ASC\nLIMIT 1001$/);
});

test('ServiceLogs connect, listServices, listInstances, and queryLogs map Grafana frames safely', async () => {
  const requests = [];
  let stage = 0;
  const payloads = [
    makeFrame(['ok'], [[1]]),
    makeFrame(
      ['service_name', 'app_name', 'namespace_name', 'total_count', 'error_count', 'warn_count', 'instance_count', 'last_timestamp'],
      [
        ['idis-rating-test-0', 'idis-prep-dev-1'],
        ['"ibss-rating"', 'ibss-prep'],
        ['bill-cnos-jf', 'bill-cnos-jf'],
        [120, 45],
        [3, 0],
        [7, 1],
        [1, 2],
        ['2026-12-11 14:09:58.123000', '2026-12-11 14:08:00.000000'],
      ],
    ),
    makeFrame(['service_instance_id', 'total_count'], [['inst-0'], [120]]),
    makeFrame(
      ['timestamp', 'service_name', 'service_instance_id', 'severity_text', 'scope_name', 'trace_id', 'span_id', 'body', 'log_attributes', 'resource_attributes'],
      [
        ['2026-12-11 14:09:59.000000', '2026-12-11 14:09:58.000000', '2026-12-11 14:09:57.000000'],
        ['idis-rating-test-0', 'idis-rating-test-0', 'idis-rating-test-0'],
        ['inst-0', 'inst-0', 'inst-0'],
        ['ERROR', '', 'INFO'],
        ['com.demo', '', 'com.demo'],
        ['tr-9', 'tr-9', ''],
        ['sp-2', 'sp-1', ''],
        ['latest line', 'middle line', 'overflow row'],
        ['{"log.thread":"main"}', '{}', 'not-json'],
        ['{"k8s.pod.name":"idis-rating-test-0"}', null, null],
      ],
    ),
  ];

  const manager = new ServiceLogsManager(makeConfig(), async (url, options) => {
    requests.push({ url, options });
    return makeResponse(payloads[stage++]);
  }, () => FIXED_NOW);

  await assert.rejects(() => manager.listServices({ range: '1h' }), (err) => err.code === 'SERVICE_LOGS_NOT_CONNECTED');

  const connected = await manager.connect();
  assert.equal(connected.connected, true);
  assert.equal(requests[0].url, 'http://grafana.example:23000/api/ds/query');
  assert.equal(requests[0].options.headers.Authorization, `Basic ${Buffer.from('viewer:TOP_SECRET_PASSWORD').toString('base64')}`);

  const services = await manager.listServices({ range: '1h' });
  assert.equal(services.total, 2);
  assert.equal(services.timezone, 'UTC+8');
  assert.deepEqual(services.items[0], {
    serviceName: 'idis-rating-test-0',
    appName: 'ibss-rating',
    namespace: 'bill-cnos-jf',
    env: 'test',
    totalCount: 120,
    errorCount: 3,
    warnCount: 7,
    instanceCount: 1,
    lastTimestamp: '2026-12-11 14:09:58.123000',
  });

  const instances = await manager.listInstances({ range: '1h', serviceName: 'idis-rating-test-0' });
  assert.deepEqual(instances.items, [{ instanceId: 'inst-0', totalCount: 120 }]);

  const logs = await manager.queryLogs({ mode: 'service', serviceName: 'idis-rating-test-0', limit: 2, order: 'asc' });
  assert.equal(logs.hasMore, true);
  assert.equal(logs.total, 2);
  assert.deepEqual(logs.items.map((item) => item.body), ['middle line', 'latest line']);
  assert.equal(logs.items[0].level, '');
  assert.deepEqual(logs.items[1].logAttributes, { 'log.thread': 'main' });
});

test('ServiceLogs keeps previous valid credentials if reconnect auth fails and propagates Grafana errors', async () => {
  let fail = false;
  const manager = new ServiceLogsManager(makeConfig(), async () => {
    if (fail) return makeResponse({ message: 'invalid username or password' }, 401);
    return makeResponse(makeFrame(['ok'], [[1]]));
  }, () => FIXED_NOW);

  await manager.connect();
  fail = true;
  await assert.rejects(() => manager.connect({ password: 'WRONG_PASSWORD' }), (err) => err.code === 'GRAFANA_AUTH_FAILED' && err.status === 401);
  assert.equal(manager.status().connected, false);
  fail = false;
  await manager.connect();
  assert.equal(manager.status().connected, true);

  assert.throws(() => parseGrafanaFrame({ results: { A: { error: 'syntax error' } } }), (err) => err.code === 'GRAFANA_QUERY_FAILED');
  assert.deepEqual(parseGrafanaFrame({ results: { A: { frames: [] } } }), []);
});

test('ServiceLogs maps cancellation and timeout cleanly', async () => {
  const manager = new ServiceLogsManager(makeConfig({ timeoutMs: 30 }), async (_url, options) => {
    if (options.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  }, () => FIXED_NOW);
  manager.connected = true;
  const controller = new AbortController();
  const pending = manager.listServices({ range: '1h' }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (err) => err.code === 'QUERY_CANCELLED');
});

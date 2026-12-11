'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const { NacosManager, NacosError, normalizeUrl, maskConfig, validateSavePayload } = require('../../server/nacos');
const { createServer, nacos } = require('../../server/server');

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => String(Buffer.byteLength(text, 'utf8')) },
    async text() { return text; },
  };
}

function createFakeNacosFetch() {
  const store = new Map([
    ['DEFAULT_GROUP\0ibss-plca-job.yaml', {
      id: '101', dataId: 'ibss-plca-job.yaml', group: 'DEFAULT_GROUP', tenant: 'ibss-billing-test',
      type: 'yaml', appName: 'plca', md5: 'aaaa1111bbbb2222cccc3333dddd4444',
      content: 'server:\n  port: 8080\n', desc: '批价任务配置', modifyTime: 1796972000000,
    }],
    ['SHARED_GROUP\0ibss-billing-common.yaml', {
      id: '102', dataId: 'ibss-billing-common.yaml', group: 'SHARED_GROUP', tenant: 'ibss-billing-test',
      type: 'yaml', appName: '', md5: '11112222333344445555666677778888',
      content: 'spring:\n  profiles: test\n', desc: '', modifyTime: 1796971000000,
    }],
  ]);
  const history = [
    {
      id: '2349', lastId: '-1', dataId: 'ibss-plca-job.yaml', group: 'DEFAULT_GROUP', tenant: 'ibss-billing-test',
      appName: 'plca', md5: '00001111222233334444555566667777', opType: 'U', srcUser: 'ibss_test_app', srcIp: '10.11.2.33',
      content: 'server:\n  port: 8079\n', createdTime: '2026-12-11T15:03:53.000+08:00', lastModifiedTime: '2026-12-11T15:03:51.000+08:00',
    },
  ];
  const calls = [];
  let rev = 1;

  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    calls.push({ method, pathname: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body: options.body || '' });

    if (method === 'POST' && parsed.pathname === '/nacos/v1/auth/login') {
      const params = new URLSearchParams(options.body || '');
      if (params.get('username') === 'ibss_test_app' && params.get('password') === 'secret-pass') {
        return jsonResponse({ accessToken: 'tok-valid', tokenTtl: 18000, globalAdmin: false, username: 'ibss_test_app' });
      }
      return jsonResponse({ message: 'unknown user' }, 403);
    }

    if (parsed.searchParams.get('accessToken') !== 'tok-valid') {
      return jsonResponse({ message: 'token expired' }, 403);
    }

    if (method === 'GET' && parsed.pathname === '/nacos/v1/console/namespaces') {
      return jsonResponse({
        code: 200,
        data: [
          { namespace: 'ibss-billing', namespaceShowName: 'ibss-billing', namespaceDesc: '福建计费生产环境' },
          { namespace: 'ibss-billing-test', namespaceShowName: 'ibss-billing-test', namespaceDesc: '福建计费升级测试环境' },
        ],
      });
    }

    if (method === 'GET' && parsed.pathname === '/nacos/v1/cs/configs') {
      if (parsed.searchParams.get('show') === 'all') {
        const key = `${parsed.searchParams.get('group')}\0${parsed.searchParams.get('dataId')}`;
        const item = store.get(key);
        if (!item) return jsonResponse('', 200);
        return jsonResponse(item);
      }
      const items = [...store.values()];
      return jsonResponse({ totalCount: items.length, pageNumber: 1, pagesAvailable: 1, pageItems: items });
    }

    if (method === 'POST' && parsed.pathname === '/nacos/v1/cs/configs') {
      const form = new URLSearchParams(options.body || '');
      const key = `${form.get('group')}\0${form.get('dataId')}`;
      rev += 1;
      store.set(key, {
        id: store.get(key)?.id || String(200 + rev),
        dataId: form.get('dataId'),
        group: form.get('group'),
        tenant: form.get('tenant'),
        type: form.get('type') || 'yaml',
        appName: form.get('appName') || '',
        desc: form.get('desc') || '',
        content: form.get('content') || '',
        md5: `ffff00001111222233334444555566${String(rev).padStart(2, '0')}`,
        modifyTime: 1796979000000 + rev,
      });
      return jsonResponse('true', 200);
    }

    if (method === 'GET' && parsed.pathname === '/nacos/v1/cs/history') {
      const nid = parsed.searchParams.get('nid');
      if (nid) {
        const found = history.find((item) => item.id === nid);
        if (!found) return jsonResponse('', 404);
        return jsonResponse(found);
      }
      return jsonResponse({ totalCount: history.length, pageNumber: 1, pagesAvailable: 1, pageItems: history });
    }

    return jsonResponse({ message: 'not found' }, 404);
  };

  return { fetchImpl, store, calls };
}

test('normalizeUrl and maskConfig strip console hash and never expose password', () => {
  assert.equal(
    normalizeUrl('http://10.11.2.24:30188/nacos/#/configurationManagement?namespace=ibss-billing-test'),
    'http://10.11.2.24:30188/nacos',
  );
  assert.equal(normalizeUrl('ftp://10.11.2.24:30188/nacos'), '');
  const masked = maskConfig({
    url: 'http://10.11.2.24:30188/nacos/',
    namespace: 'ibss-billing-test',
    username: 'ibss_test_app',
    password: 'super-secret-password',
  });
  assert.equal(masked.url, 'http://10.11.2.24:30188/nacos');
  assert.equal(masked.namespace, 'ibss-billing-test');
  assert.equal(masked.hasPassword, true);
  assert.equal(masked.configured, true);
  assert.equal(Object.hasOwn(masked, 'password'), false);
});

test('NacosManager connects, lists, reads, edits with optimistic lock, creates without overwrite, and loads history', async () => {
  const { fetchImpl, store, calls } = createFakeNacosFetch();
  const mgr = new NacosManager({
    url: 'http://10.11.2.24:30188/nacos',
    namespace: 'ibss-billing-test',
    username: 'ibss_test_app',
    password: 'secret-pass',
  }, fetchImpl);

  const st = await mgr.connect();
  assert.equal(st.connected, true);
  assert.equal(st.namespace, 'ibss-billing-test');
  assert.equal(st.namespaceDesc, '福建计费升级测试环境');

  const list = await mgr.listConfigs();
  assert.equal(list.totalCount, 2);
  assert.deepEqual(list.groups, ['DEFAULT_GROUP', 'SHARED_GROUP']);
  assert.deepEqual(list.items.map((item) => item.dataId), ['ibss-billing-common.yaml', 'ibss-plca-job.yaml']);

  const detail = await mgr.getConfig({ dataId: 'ibss-plca-job.yaml', group: 'DEFAULT_GROUP' });
  assert.equal(detail.config.content, 'server:\n  port: 8080\n');

  // Must require confirmation
  assert.throws(() => validateSavePayload({ mode: 'update', dataId: 'ibss-plca-job.yaml', group: 'DEFAULT_GROUP', content: 'a: 1' }), (err) => err instanceof NacosError && err.code === 'CONFIRMATION_REQUIRED');

  // Optimistic lock rejects stale expectedMd5
  await assert.rejects(
    () => mgr.saveConfig({
      mode: 'update',
      dataId: 'ibss-plca-job.yaml',
      group: 'DEFAULT_GROUP',
      type: 'yaml',
      content: 'server:\n  port: 9090\n',
      expectedMd5: '99999999999999999999999999999999',
      confirmed: true,
    }),
    (err) => err instanceof NacosError && err.status === 409 && err.code === 'NACOS_CONFIG_CONFLICT',
  );

  // Update succeeds and locks tenant to ibss-billing-test
  const saved = await mgr.saveConfig({
    mode: 'update',
    dataId: 'ibss-plca-job.yaml',
    group: 'DEFAULT_GROUP',
    type: 'yaml',
    content: 'server:\n  port: 9090\n',
    expectedMd5: detail.config.md5,
    confirmed: true,
  });
  assert.equal(saved.config.content, 'server:\n  port: 9090\n');
  const postCall = calls.filter((c) => c.method === 'POST' && c.pathname === '/nacos/v1/cs/configs').pop();
  assert.equal(new URLSearchParams(postCall.body).get('tenant'), 'ibss-billing-test');

  // Create rejects existing config
  await assert.rejects(
    () => mgr.saveConfig({
      mode: 'create',
      dataId: 'ibss-plca-job.yaml',
      group: 'DEFAULT_GROUP',
      type: 'yaml',
      content: 'x: 1\n',
      confirmed: true,
    }),
    (err) => err instanceof NacosError && err.status === 409 && err.code === 'NACOS_CONFIG_EXISTS',
  );

  // Create succeeds for brand new config
  const created = await mgr.saveConfig({
    mode: 'create',
    dataId: 'ibss-new-test.yaml',
    group: 'SHARED_GROUP',
    type: 'yaml',
    content: 'enabled: true\n',
    confirmed: true,
  });
  assert.equal(created.mode, 'create');
  assert.equal(store.has('SHARED_GROUP\0ibss-new-test.yaml'), true);

  // History list and detail
  const hist = await mgr.listHistory({ dataId: 'ibss-plca-job.yaml', group: 'DEFAULT_GROUP' });
  assert.equal(hist.totalCount, 1);
  assert.equal(hist.items[0].id, '2349');
  const histDetail = await mgr.getHistoryDetail({ nid: '2349', dataId: 'ibss-plca-job.yaml', group: 'DEFAULT_GROUP' });
  assert.equal(histDetail.item.content, 'server:\n  port: 8079\n');

  await mgr.disconnect();
  assert.equal(mgr.status().connected, false);
});

test('NacosManager surfaces invalid credentials as 401 NACOS_AUTH_FAILED', async () => {
  const { fetchImpl } = createFakeNacosFetch();
  const mgr = new NacosManager({
    url: 'http://10.11.2.24:30188/nacos',
    namespace: 'ibss-billing-test',
    username: 'ibss_test_app',
    password: 'wrong',
  }, fetchImpl);
  await assert.rejects(() => mgr.connect(), (err) => err instanceof NacosError && err.status === 401 && err.code === 'NACOS_AUTH_FAILED');
});

test('HTTP server exposes Nacos routes, blocks cross-origin save, and exposes no delete route', async () => {
  const token = 'test-nacos-token';
  const server = createServer({ token });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  function req(method, urlPath, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === null ? null : JSON.stringify(body);
      const r = http.request({
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          'x-workbench-token': token,
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...extraHeaders,
        },
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  }

  try {
    const cfg = await req('GET', '/api/config');
    assert.equal(cfg.status, 200);
    assert.ok(cfg.body.connections.nacos);
    assert.equal(Object.hasOwn(cfg.body.connections.nacos, 'password'), false);

    const status = await req('GET', '/api/nacos/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, true);

    const crossOriginSave = await req('POST', '/api/nacos/config/save', { mode: 'update', dataId: 'a.yaml', group: 'DEFAULT_GROUP', content: 'x: 1', confirmed: true }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossOriginSave.status, 403);
    assert.equal(crossOriginSave.body.error.code, 'CROSS_ORIGIN_WRITE');

    const del = await req('POST', '/api/nacos/config/delete', { dataId: 'a.yaml', group: 'DEFAULT_GROUP' });
    assert.equal(del.status, 404);
  } finally {
    await nacos.disconnect();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('nacos-diff computes unified line hunks and validates YAML/JSON/Properties', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../public/js/nacos-diff.js'), 'utf8').replace(/^export /mg, '');
  const context = vm.createContext({ Uint32Array });
  vm.runInContext(source, context);
  const diff = vm.runInContext("computeLineDiff('a: 1\\nb: 2\\nc: 3\\n', 'a: 1\\nb: 20\\nc: 3\\nd: 4\\n')", context);
  assert.equal(diff.changed, true);
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.equal(diff.hunks.length, 1);

  const same = vm.runInContext("computeLineDiff('a: 1\\r\\nb: 2', 'a: 1\\nb: 2')", context);
  assert.equal(same.changed, false);

  const yamlWarn = vm.runInContext("validateConfigContent('server:\\n\\tport: 8080\\n', 'yaml')", context);
  assert.equal(yamlWarn.error, '');
  assert.equal(yamlWarn.warnings.length, 1);

  const jsonErr = vm.runInContext("validateConfigContent('{ invalid', 'json')", context);
  assert.match(jsonErr.error, /JSON 语法错误/);

  const propWarn = vm.runInContext("validateConfigContent('key=val\\nbad_line_without_sep\\n', 'properties')", context);
  assert.equal(propWarn.warnings.length, 1);
});

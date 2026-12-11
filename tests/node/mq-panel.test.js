const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MqPanelManager,
  PRESET_TOPICS,
  MAX_MESSAGE_BODY_BYTES,
  normalizeUrl,
  maskConfig,
  filterTopics,
  validateSendPayload,
} = require('../../server/mq-panel');

const FIXED_NOW = Date.UTC(2026, 11, 11, 7, 45, 0);

function makeConfig(overrides = {}) {
  return {
    url: 'http://10.11.2.99:19081/probe/',
    password: 'MQ_SECRET_PASSWORD',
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

test('MqPanel normalizes probe suffix, masks password, filters system topics, and validates payload', () => {
  assert.equal(normalizeUrl('http://10.11.2.99:19081/probe/'), 'http://10.11.2.99:19081');
  assert.equal(normalizeUrl('ftp://10.11.2.99:19081'), '');
  const masked = maskConfig(makeConfig());
  assert.equal(masked.url, 'http://10.11.2.99:19081');
  assert.equal(masked.hasPassword, true);
  assert.equal(masked.configured, true);
  assert.equal(JSON.stringify(masked).includes('MQ_SECRET_PASSWORD'), false);

  const topics = filterTopics([
    { topic: '%RETRY%group_a' },
    { topic: '%DLQ%group_a' },
    { topic: 'SCHEDULE_TOPIC_XXXX' },
    { topic: 'rmq_sys_REVOCATION' },
    { topic: 'TBW102' },
    { topic: 'zeta_topic' },
    { topic: 'crm_to_bill_incre_topic' },
    { topic: 'alpha_topic' },
  ]);
  assert.deepEqual(topics, [...PRESET_TOPICS, 'alpha_topic', 'zeta_topic']);

  assert.throws(() => validateSendPayload({ topic: 't', body: '{}', confirmed: false }), (e) => e.code === 'CONFIRMATION_REQUIRED');
  assert.throws(() => validateSendPayload({ topic: ' ', body: '{}', confirmed: true }), /Topic/);
  assert.throws(() => validateSendPayload({ topic: 'bad topic', body: '{}', confirmed: true }), /Topic/);
  assert.throws(() => validateSendPayload({ topic: 't', tag: 'a\nb', body: '{}', confirmed: true }), /Tag/);
  assert.throws(() => validateSendPayload({ topic: 't', delayLevel: 19, body: '{}', confirmed: true }), /0-18/);
  assert.throws(() => validateSendPayload({ topic: 't', delayLevel: 1.5, body: '{}', confirmed: true }), /0-18/);
  assert.throws(() => validateSendPayload({ topic: 't', body: '   ', confirmed: true }), /Body/);
  assert.throws(() => validateSendPayload({ topic: 't', body: 'x'.repeat(MAX_MESSAGE_BODY_BYTES + 1), confirmed: true }), (e) => e.code === 'MQ_BODY_TOO_LARGE');

  const valid = validateSendPayload({ topic: ' crm_to_bill_incre_topic ', tag: ' TAG_A ', keys: ' SO123 ', delayLevel: '3', body: '[{"id":9007199254740995}]', confirmed: true });
  assert.equal(valid.topic, 'crm_to_bill_incre_topic');
  assert.equal(valid.tag, 'TAG_A');
  assert.equal(valid.keys, 'SO123');
  assert.equal(valid.delayLevel, 3);
  assert.equal(valid.body, '[{"id":9007199254740995}]');
});

test('MqPanel logs in, lists topics, preserves verbatim long-integer JSON on send, and logs out on disconnect', async () => {
  const calls = [];
  const manager = new MqPanelManager(makeConfig(), async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/api/auth/check')) return makeResponse({ authEnabled: true, loggedIn: false, expiresAt: 0 });
    if (url.endsWith('/api/auth/login')) return makeResponse({ success: true, token: 'SECRET_JWT_1', expiresAt: FIXED_NOW + 3600e3 });
    if (url.endsWith('/api/config')) return makeResponse({ brokerReachable: true });
    if (url.endsWith('/api/topics')) return makeResponse([{ topic: 'crm_to_bill_batch_topic' }, { topic: 'custom_topic' }, { topic: '%RETRY%x' }]);
    if (url.endsWith('/api/message/send')) return makeResponse({ sendStatus: 'SEND_OK', msgId: 'MSG-001', queueId: 2, queueOffset: 42, costMs: 11 });
    if (url.endsWith('/api/auth/logout')) return makeResponse({ success: true });
    throw new Error(`Unexpected URL: ${url}`);
  }, () => FIXED_NOW);

  const status = await manager.connect();
  assert.equal(status.connected, true);
  assert.equal(status.brokerReachable, true);
  assert.equal(JSON.stringify(status).includes('SECRET_JWT_1'), false);
  assert.equal(JSON.stringify(status).includes('MQ_SECRET_PASSWORD'), false);

  const listed = await manager.listTopics();
  assert.deepEqual(listed.topics, ['crm_to_bill_incre_topic', 'crm_to_bill_batch_topic', 'custom_topic']);

  const rawBody = '[{"PROD_INST_ID": 9007199254740995, "AREA_CODE": "0597"}]';
  const receipt = await manager.sendMessage({
    topic: 'crm_to_bill_incre_topic',
    tag: 'INC',
    keys: 'SO-1',
    delayLevel: 2,
    body: rawBody,
    confirmed: true,
  });
  assert.equal(receipt.delivered, true);
  assert.equal(receipt.msgId, 'MSG-001');
  assert.equal(receipt.queueId, 2);
  assert.equal(receipt.queueOffset, 42);
  assert.equal(receipt.costMs, 11);
  assert.equal(receipt.viewUrl, 'http://10.11.2.99:19081/messages?msgId=MSG-001&topic=crm_to_bill_incre_topic');
  assert.equal(JSON.stringify(receipt).includes('SECRET_JWT_1'), false);

  const sendCall = calls.find((item) => item.url.endsWith('/api/message/send'));
  assert.equal(sendCall.headers.Authorization, 'Bearer SECRET_JWT_1');
  assert.deepEqual(sendCall.body, { topic: 'crm_to_bill_incre_topic', tag: 'INC', keys: 'SO-1', delayLevel: 2, body: rawBody });

  await manager.disconnect();
  assert.equal(manager.status().connected, false);
  assert.equal(calls.at(-1).url.endsWith('/api/auth/logout'), true);
});

test('MqPanel re-authenticates once on 401 before dispatch, but never retries 500 or timeout on send', async () => {
  let loginSeq = 0;
  let sendSeq = 0;
  let sendMode = '401-once';
  const manager = new MqPanelManager(makeConfig({ timeoutMs: 30 }), async (url, options = {}) => {
    if (url.endsWith('/api/auth/check')) return makeResponse({ authEnabled: true, loggedIn: false, expiresAt: 0 });
    if (url.endsWith('/api/auth/login')) {
      loginSeq++;
      const parsed = JSON.parse(options.body);
      if (parsed.password === 'WRONG') return makeResponse({ success: false, message: '密码错误' }, 401);
      return makeResponse({ success: true, token: `TOK_${loginSeq}`, expiresAt: FIXED_NOW + 3600e3 });
    }
    if (url.endsWith('/api/config')) return makeResponse({ brokerReachable: true });
    if (url.endsWith('/api/message/send')) {
      sendSeq++;
      if (sendMode === '401-once' && sendSeq === 1) return makeResponse({ message: 'unauthorized' }, 401);
      if (sendMode === '500') return makeResponse({ message: 'broker down' }, 500);
      if (sendMode === 'timeout') {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
      return makeResponse({ sendStatus: 'SEND_OK', msgId: `M-${sendSeq}`, queueId: 0, queueOffset: 1, costMs: 5 });
    }
    return makeResponse({ success: true });
  }, () => FIXED_NOW);

  const ok = await manager.sendMessage({ topic: 'crm_to_bill_batch_topic', body: '[{}]', confirmed: true });
  assert.equal(ok.delivered, true);
  assert.equal(loginSeq, 2);
  assert.equal(sendSeq, 2);

  // Wrong override password does not wipe an already valid session.
  await assert.rejects(() => manager.connect({ password: 'WRONG' }), (e) => e.code === 'MQ_PANEL_AUTH_FAILED');
  assert.equal(manager.status().connected, true);

  sendMode = '500';
  const before500 = sendSeq;
  await assert.rejects(() => manager.sendMessage({ topic: 'crm_to_bill_batch_topic', body: '[{}]', confirmed: true }), (e) => e.code === 'MQ_SEND_FAILED');
  assert.equal(sendSeq, before500 + 1);

  sendMode = 'timeout';
  const beforeTimeout = sendSeq;
  await assert.rejects(() => manager.sendMessage({ topic: 'crm_to_bill_batch_topic', body: '[{}]', confirmed: true }), (e) => e.code === 'MQ_PANEL_TIMEOUT' && /结果未知/.test(e.message));
  assert.equal(sendSeq, beforeTimeout + 1);
});

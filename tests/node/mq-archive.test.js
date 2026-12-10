const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/mq-archive.js'), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

const EXPECTED_CRM_TOP_KEYS = [
  'acctBalanceInfo', 'acctChgInfo', 'allOrderItems', 'custSoNumber', 'isOneTransaction',
  'latnId', 'maps', 'oneTimeCharges', 'orderItems', 'orgLatnId', 'preEnd',
  'sendDate', 'serialId', 'storage_rs', 'transactionId', 'type',
];

const EXPECTED_CRM_PROD_INST_KEYS = [
  'ACCOUNT', 'ACC_NUM', 'ACC_PROD_INST_ID', 'ACT_DATE', 'ADDRESS_DESC', 'ADDRESS_ID',
  'AREA_CODE', 'BEGIN_RENT_DATE', 'BILL_PROD_TYPE', 'BUSI_MOD_DATE', 'COMMUNITY_ID',
  'CREATE_DATE', 'CREATE_ORG_ID', 'CREATE_STAFF', 'DISTRIBUTOR_ID', 'DVERSION',
  'EXCH_ID', 'EXT_ACC_PROD_INST_ID', 'EXT_PROD_INST_ID', 'FIRST_FINISH_DATE',
  'GRP_PROD_NBR', 'HIS_ID', 'IMPORTANT_LEVEL', 'LAN_ID', 'LAST_ORDER_ITEM_ID',
  'OWNER_CUST_ID', 'PAYMENT_MODE_CD', 'PAY_CYCLE', 'POINT_OWNER_ID', 'PROD_COMP_TYPE',
  'PROD_FUNC_TYPE', 'PROD_ID', 'PROD_INST_ID', 'PROD_INST_PWD', 'PROD_USE_TYPE',
  'REC_UPDATE_DATE', 'REGION_ID', 'REMARK', 'SHARDING_ID', 'SRC_EXCH_CODE',
  'STATUS_CD', 'STATUS_DATE', 'STOP_RENT_DATE', 'STOP_STATUS', 'UPDATE_DATE',
  'UPDATE_STAFF', 'USE_CUST_ID', 'VERSION', 'action', 'executeTime', 'multiArea',
];

test('CRM raw increment and batch presets keep all 16 envelope keys and 51 PROD_INST keys with exact protocol types', async () => {
  const { MQ_TEMPLATES, createTemplateDocument, validateMqDocument, stringifyLosslessMqJson } = await import(moduleUrl);
  const fixedNow = new Date('2026-12-09T02:05:00.000Z');

  const incre = createTemplateDocument('crm-incre', fixedNow);
  assert.equal(Array.isArray(incre), true);
  assert.deepEqual(Object.keys(incre[0]), EXPECTED_CRM_TOP_KEYS);
  assert.equal(incre[0].type, '11');
  assert.equal(incre[0].latnId, '597');
  assert.equal(incre[0].sendDate, '20261209100500');
  const increRows = incre[0].storage_rs[0].PROD_INST;
  assert.deepEqual(MQ_TEMPLATES.map(t => t.id), ['crm-incre', 'crm-batch']);
  assert.equal(increRows.length, 1);
  assert.deepEqual(Object.keys(increRows[0]), EXPECTED_CRM_PROD_INST_KEYS);
  assert.equal(increRows[0].action, 'UPDATE');
  assert.equal(increRows[0].HIS_ID, 0);
  assert.equal(increRows[0].REC_UPDATE_DATE, null);
  assert.deepEqual(validateMqDocument(incre), []);

  const batchActive = createTemplateDocument('crm-batch', fixedNow);
  assert.deepEqual(Object.keys(batchActive[0]), EXPECTED_CRM_TOP_KEYS);
  assert.equal(batchActive[0].type, null);
  assert.equal(batchActive[0].latnId, null);
  assert.equal(batchActive[0].orgLatnId, null);
  assert.equal(batchActive[0].isOneTransaction, 'N');
  assert.deepEqual(Object.keys(batchActive[0].storage_rs[0].PROD_INST[0]), EXPECTED_CRM_PROD_INST_KEYS);
  assert.equal(batchActive[0].storage_rs[0].PROD_INST[0].HIS_ID, 0);
  assert.deepEqual(validateMqDocument(batchActive), []);

  assert.doesNotMatch(stringifyLosslessMqJson(incre), /undefined/);
});

test('old forward payloads still import and keep the original fields and numbers', async () => {
  const { detectDocumentFormat, validateMqDocument, parseLosslessMqJson, stringifyLosslessMqJson } = await import(moduleUrl);
  for (const message_type of [10801, 10802, 10999]) {
    const raw = JSON.stringify([{ message_type, storage_mode: 'RS', object_count: 1,
      storage_rs: [{ prod_inst: [{ prod_inst_id: 1000000001, his_id: 0, act_id: 2 }] }] }]);
    const doc = parseLosslessMqJson(raw).value;
    assert.equal(detectDocumentFormat(doc[0]), 'internal-forward');
    assert.equal(doc[0].message_type, message_type);
    assert.equal(stringifyLosslessMqJson(doc, { compact: true }), raw);
    assert.equal(validateMqDocument(doc).some(x => x.code === 'MQ-01'), false);
  }
});

test('lossless JSON parser preserves unsafe 64-bit integers, strips log wrapper, and reports duplicate keys', async () => {
  const { parseLosslessMqJson, stringifyLosslessMqJson, isRawInt, parseTypedInput } = await import(moduleUrl);
  const big = '9223372036854775801';
  const raw = `2026-09-08 查询到未处理的MQ信息 msg=1 内容[{"type":"11","storage_rs":[{"PROD_INST":[{"PROD_INST_ID":${big},"HIS_ID":0,"HIS_ID":0,"UPDATE_DATE":"20261209100500"}]}]}]`;
  const parsed = parseLosslessMqJson(raw);
  assert.equal(parsed.strippedLogWrapper, true);
  assert.equal(parsed.isArrayRoot, false);
  assert.equal(parsed.preservedBigIntCount, 1);
  assert.equal(parsed.duplicateKeys.length, 1);
  assert.equal(isRawInt(parsed.value.storage_rs[0].PROD_INST[0].PROD_INST_ID), true);
  const compact = stringifyLosslessMqJson(parsed.value, { compact: true });
  assert.ok(compact.includes(`"PROD_INST_ID":${big}`));
  assert.equal(compact.includes(`"${big}"`), false);

  const wrappedArray = parseLosslessMqJson(`内容[[{"type":"11","storage_rs":[]}]]`);
  assert.equal(wrappedArray.strippedLogWrapper, true);
  assert.equal(wrappedArray.isArrayRoot, true);

  const editedBig = parseTypedInput('9007199254740999', 'number');
  assert.equal(stringifyLosslessMqJson({ id: editedBig }, { compact: true }), '{"id":9007199254740999}');
  assert.equal(parseTypedInput('', 'string'), '');
  assert.equal(parseTypedInput('anything', 'null'), null);
  assert.throws(() => parseTypedInput('', 'number'), /不能为空/);
});

test('timestamp shifting, history row cloning, identity sync, and preflight checks cover increment/batch test scenarios', async () => {
  const { createTemplateDocument, createPresetRow, shiftTimestamp14, cloneAsHistoryRow, syncIdentityToTable, validateMqDocument } = await import(moduleUrl);
  assert.equal(shiftTimestamp14('20261209235959', 1), '20261210000000');
  assert.equal(shiftTimestamp14('20261209000000', -1), '20261208235959');
  assert.equal(shiftTimestamp14('20260230120000', 1), null);

  const doc = createTemplateDocument('crm-batch', new Date('2026-12-09T02:05:00.000Z'));
  const rows = doc[0].storage_rs[0].PROD_INST;
  const hist = cloneAsHistoryRow(rows[0], false, new Date('2026-12-09T02:06:00.000Z'));
  assert.equal(hist.action, 'INSERT');
  assert.notEqual(hist.HIS_ID, 0);
  assert.equal(hist.REC_UPDATE_DATE, rows[0].UPDATE_DATE);
  rows.push(hist);
  rows[0].PROD_INST_ID = 888800001;
  rows[0].SHARDING_ID = 777700001;
  assert.equal(syncIdentityToTable(rows, 0), 1);
  assert.equal(rows[1].PROD_INST_ID, 888800001);
  assert.equal(rows[1].SHARDING_ID, 777700001);

  // 触发多项离线预检（不抛错，供负向测试参考）
  doc[0].type = '11';
  doc[0].latnId = '591';
  rows[0].AREA_CODE = '0597';
  rows[1].HIS_ID = 0;
  rows[0].UPDATE_DATE = '20260231999999';
  const ivpn = createPresetRow('IVPN_CONFIG', false);
  ivpn.ACC_NBR = '';
  doc[0].storage_rs.push({ IVPN_CONFIG: [ivpn] });
  const codes = new Set(validateMqDocument(doc).map((item) => item.code));
  for (const code of ['IS-03', 'CH-02', 'PK-02', 'TM-05', 'OB-11']) {
    assert.ok(codes.has(code), `expected preflight code ${code}, got ${[...codes]}`);
  }
});

test('account preset passes preflight without false missing alias primary key', async () => {
  const { createTemplateDocument, createPresetRow, validateMqDocument } = await import(moduleUrl);
  const doc = createTemplateDocument('crm-batch', new Date('2026-12-09T02:05:00.000Z'));
  doc[0].storage_rs.push({ ACCOUNT: [createPresetRow('ACCOUNT', false, new Date('2026-12-09T02:05:00.000Z'))] });
  assert.deepEqual(validateMqDocument(doc), []);
});

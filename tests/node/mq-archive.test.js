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

test('all preset archive fields have Chinese display names', async () => {
  const { MQ_TABLE_PRESETS, createPresetRow, getRowFieldMeta } = await import(moduleUrl);
  for (const preset of MQ_TABLE_PRESETS) {
    for (const [table, forward] of [[preset.crmTable, false], [preset.billTable, true]]) {
      for (const key of Object.keys(createPresetRow(table, forward))) {
        assert.match(getRowFieldMeta(key)?.label || '', /\p{Script=Han}/u, `${table}.${key}`);
      }
    }
  }
});

test('every preset field resolves to a fixed type without using the current value', async () => {
  const { MQ_TABLE_PRESETS, createPresetRow, getMqRowFieldType, getMqBillColumnType, matchesMqFieldType } = await import(moduleUrl);
  for (const preset of MQ_TABLE_PRESETS) {
    for (const [table, format] of [[preset.crmTable, 'crm-raw'], [preset.billTable, 'internal-forward']]) {
      for (const [key, value] of Object.entries(createPresetRow(table, format === 'internal-forward'))) {
        const type = getMqRowFieldType(table, key, format);
        assert.ok(type, `${table}.${key}`);
        if (value != null) assert.ok(matchesMqFieldType(value, type), `${table}.${key}: ${type}`);
      }
    }
  }
  assert.equal(getMqRowFieldType('PROD_INST', 'STATUS_CD'), 'string');
  assert.equal(getMqRowFieldType('PROD_INST', 'BILL_PROD_TYPE'), 'string');
  assert.equal(getMqRowFieldType('prod_inst', 'dcs_status_cd', 'internal-forward'), 'integer');
  assert.equal(getMqRowFieldType('prod_inst', 'dcs_ibs_prod_type', 'internal-forward'), 'integer');
  assert.equal(getMqBillColumnType('account', 'batch_id'), 'integer');
  assert.equal(getMqBillColumnType('prod_inst', 'batch_id'), 'string');
  assert.equal(getMqBillColumnType('prod_inst_acct', 'payment_limit'), 'integer');
  assert.equal(getMqBillColumnType('ivpn_config', 'serv_id'), undefined);
  assert.equal(getMqRowFieldType('IVPN_CONFIG', 'SERV_ID'), 'integer');
});

test('fixed types validate input without retyping imported JSON or clipping long integers', async () => {
  const { parseTypedInput, parseLosslessMqJson, stringifyLosslessMqJson, validateMqDocument } = await import(moduleUrl);
  assert.throws(() => parseTypedInput('8.5', 'integer'), /整数/);
  assert.throws(() => parseTypedInput('008', 'integer'), /前导零/);
  assert.equal(stringifyLosslessMqJson(parseTypedInput('9223372036854775801', 'integer')), '9223372036854775801');
  assert.equal(parseTypedInput('0597', 'string'), '0597');
  assert.throws(() => parseTypedInput('2', 'array'), /数组/);
  assert.throws(() => parseTypedInput('[]', 'object'), /对象/);
  assert.deepEqual(parseTypedInput('[]', 'array'), []);
  const text = '[{"type":"11","storage_rs":[{"PROD_INST":[{"PROD_INST_ID":"01","LAN_ID":8,"STATUS_CD":100000,"AREA_CODE":"0597","ACT_DATE":null}]}]}]';
  const { value } = parseLosslessMqJson(text);
  const messages = validateMqDocument(value).map(issue => issue.message);
  assert.ok(messages.some(message => /PROD_INST_ID 应为整数/.test(message)));
  assert.ok(messages.some(message => /STATUS_CD 应为字符串/.test(message)));
  assert.ok(!messages.some(message => /ACT_DATE 应为/.test(message)));
  assert.equal(stringifyLosslessMqJson(value, { compact: true }), text);
});

test('workbook dropdowns separate table, current/history and CRM/forward field types', async () => {
  const { getRowFieldMeta } = await import(moduleUrl);
  const values = (field, table, context) => getRowFieldMeta(field, table, undefined, context).options?.map(({ value }) => value);
  assert.deepEqual(values('STATUS_CD', 'PROD_INST'), ['100000', '120000', '140000', '109998', '109999']);
  assert.ok(values('STATUS_CD', 'PROD_INST', { row: { HIS_ID: '21' } }).includes('110000'));
  assert.deepEqual(values('STATUS_CD', 'PROD_INST_ATTR'), ['1000']);
  assert.deepEqual(values('STATUS_CD', 'PROD_INST_ATTR', { row: { his_id: 21 } }), ['1000', '1100']);
  assert.deepEqual(values('LAN_ID', 'PROD_INST'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (const table of ['PAYMENT_PLAN', 'ACCOUNT', 'PROD_INST_REL']) {
    assert.deepEqual(values('LAN_ID', table), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  }
  assert.equal(values('LAN_ID', 'PROD_INST', { format: 'internal-forward' }), undefined);
  assert.deepEqual(values('PAYMENT_METHOD', 'PAYMENT_PLAN'), [2, 9, 51, 90]);
  assert.deepEqual(values('ACCOUNT_AREA_GRADE', 'ACCOUNT'), ['10']);
  assert.deepEqual(values('EXT_FLAG', 'OFFER_PROD_INST_REL'), [1]);
  assert.equal(values('dcs_status_cd', 'prod_inst', { format: 'internal-forward' }), undefined);
});

test('workbook preflight checks per-table scope without filtering or retyping the test message', async () => {
  const { MQ_TABLE_PRESETS, createTemplateDocument, createPresetRow, validateMqDocument, stringifyLosslessMqJson } = await import(moduleUrl);
  const doc = createTemplateDocument('crm-batch');
  const audit = () => validateMqDocument(doc).filter(({ code }) => code === 'AUDIT-01').map(({ message }) => message);
  for (const { crmTable } of MQ_TABLE_PRESETS) {
    doc[0].storage_rs = [{ [crmTable]: [createPresetRow(crmTable, false)] }];
    assert.deepEqual(validateMqDocument(doc), [], crmTable);
  }
  const check = (table, fields) => {
    doc[0].storage_rs = [{ [table]: [Object.assign(createPresetRow(table, false), fields)] }];
    return audit();
  };
  assert.match(check('PROD_INST', { LAN_ID: 11 })[0], /LAN_ID 应为 1–10/);
  assert.match(stringifyLosslessMqJson(doc), /"LAN_ID": 11/);
  assert.match(check('PROD_INST', { LAN_ID: [8] })[0], /LAN_ID 应为 1–10/);
  assert.match(check('PROD_INST', { STATUS_CD: '110000' })[0], /STATUS_CD/);
  assert.deepEqual(check('PROD_INST', { STATUS_CD: '110000', HIS_ID: 1 }), []);
  assert.match(check('OFFER_INST', { STATUS_CD: '1100' })[0], /STATUS_CD/);
  assert.deepEqual(check('OFFER_INST', { STATUS_CD: '1100', HIS_ID: 1 }), []);
  assert.match(check('PROD_INST_ATTR', { ATTR_ID: 2000000000 })[0], /ATTR_ID/);
  assert.deepEqual(check('OFFER_INST_ATTR', { ATTR_ID: 1999999999 }), []);
  assert.equal(check('PAYMENT_PLAN', { PAYMENT_METHOD: 4, LAN_ID: 8 }).length, 2);
  assert.deepEqual(check('ACCOUNT', { LAN_ID: 15 }), []);
  assert.match(check('ACCOUNT', { LAN_ID: 6 })[0], /ACCOUNT_AREA_GRADE/);
  assert.deepEqual(check('ACCOUNT', { LAN_ID: 6, ACCOUNT_AREA_GRADE: '10' }), []);
  assert.match(check('ACCOUNT', { LAN_ID: 6, ACCOUNT_AREA_GRADE: '10', HIS_ID: 1 })[0], /历史行/);
  assert.match(check('PROD_INST_REL', { LAN_ID: 15, REL_TYPE: '999' })[0], /REL_TYPE/);
  assert.deepEqual(check('PROD_INST_REL', { LAN_ID: 15 }), []);
  assert.match(check('OFFER_PROD_INST_REL', { STATUS_CD: '1299', EXT_FLAG: 1 })[0], /REC_UPDATE_DATE/);
  assert.match(check('OFFER_PROD_INST_REL', { STATUS_CD: '1299', EXT_FLAG: 0, HIS_ID: 1 })[0], /EXT_FLAG/);
  assert.deepEqual(check('OFFER_PROD_INST_REL', { STATUS_CD: '1299', EXT_FLAG: 1, HIS_ID: 1 }), []);
});

test('ACT_TYPE suggestions are collected from the imported table and distinguish JSON types', async () => {
  const { getImportedActTypes, getRowFieldMeta, parseLosslessMqJson } = await import(moduleUrl);
  const { value } = parseLosslessMqJson('{"storage_rs":[{"PROD_INST":[{"ACT_TYPE":"007"},{"act_type":7},{"ACT_TYPE":"007"},{"ACT_TYPE":null}]},{"account":[{"ACT_TYPE":"A"}]}]}');
  const suggestions = getImportedActTypes(value);
  assert.deepEqual(suggestions.get('prod_inst').map(({ type, value }) => [type, value]), [['string', '007'], ['number', 7]]);
  assert.deepEqual(suggestions.get('account').map(({ value }) => value), ['A']);
  assert.deepEqual(getRowFieldMeta('ACT_TYPE').options, []);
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
  rows[0].LAN_ID = null;
  syncIdentityToTable(rows, 0);
  assert.equal(rows[1].LAN_ID, 8);
  assert.ok(validateMqDocument(doc).some(issue => issue.message.includes('LAN_ID 为空或缺失')));
  rows[0].LAN_ID = '8';
  assert.ok(validateMqDocument(doc).some(issue => issue.message.includes('LAN_ID 应为整数')));
  rows[0].LAN_ID = 8;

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

test('archive defaults include selected CRM tables and preserve source values and history', async () => {
  const { createArchiveTemplateDocument, getMqArchiveTables, stringifyLosslessMqJson } = await import(moduleUrl);
  const instanceId = '9223372036854775801';
  const now = new Date('2026-12-09T02:05:00Z');
  const result = { schema: 'bill_inmemory', data: {
    productInstances: [
      { prod_inst_id: instanceId, his_id: '0', acc_nbr: '05971234567', account: '', lan_id: null, rec_update_date: null,
        area_code: '0595', product_id: '123', dcs_status_cd: 100021, update_date: '2026-12-09 02:00:00.123+00',
        last_order_item_id: '9223372036854775802', unknown_db_field: 'ignored' },
      { prod_inst_id: instanceId, his_id: '21', rec_update_date: '2026-12-08 18:00:00' },
    ],
    relatedProductInstances: [{ prod_inst_id: '456', his_id: '0' }],
    accountRelations: [{ prod_inst_acct_id: '77', prod_inst_id: instanceId, account_id: '55', his_id: 0, update_date: null }],
    accountRelationsMirror: [{ prod_inst_acct_id: '78', his_id: 0 }],
    accounts: [{ account_id: '55', his_id: 0 }],
  } };
  const [incre] = createArchiveTemplateDocument('crm-incre', result, ['prod_inst'], { now });
  assert.equal(incre.type, '11');
  assert.equal(incre.latnId, '595');
  assert.equal(incre.orgLatnId, '595');
  assert.equal(incre.storage_rs.length, 1);
  assert.equal(incre.storage_rs[0].PROD_INST.length, 1);
  const [row] = incre.storage_rs[0].PROD_INST;
  assert.deepEqual(Object.keys(row), EXPECTED_CRM_PROD_INST_KEYS);
  assert.equal(row.ACC_NUM, '05971234567');
  assert.equal(row.ACCOUNT, '');
  assert.equal(row.OWNER_CUST_ID, undefined);
  assert.equal(row.LAN_ID, undefined);
  assert.equal(row.REC_UPDATE_DATE, null);
  assert.equal(row.PROD_ID, 123);
  assert.equal(row.STATUS_CD, '100021');
  assert.equal(row.UPDATE_DATE, '20261209100000');
  assert.equal(row.executeTime, '20261209100500');
  const payload = stringifyLosslessMqJson(incre, { compact: true });
  assert.match(payload, new RegExp(`"PROD_INST_ID":${instanceId}`));
  assert.doesNotMatch(payload, /"LAN_ID":|"OWNER_CUST_ID":/);
  assert.match(payload, /"REC_UPDATE_DATE":null/);
  assert.equal(stringifyLosslessMqJson(incre.allOrderItems, { compact: true }), '[9223372036854775802]');
  const [batch] = createArchiveTemplateDocument('crm-batch', result, ['prod_inst', 'prod_inst_acct'], { includeHistory: true, now });
  assert.equal(batch.latnId, null);
  assert.equal(batch.storage_rs[0].PROD_INST.length, 2);
  assert.equal(batch.storage_rs[0].PROD_INST[1].HIS_ID, 21);
  assert.equal(batch.storage_rs[0].PROD_INST[1].REC_UPDATE_DATE, '20261208180000');
  assert.equal(batch.storage_rs[1].PROD_INST_ACCT_REL[0].ACCT_ID, 55);
  assert.equal(batch.storage_rs[1].PROD_INST_ACCT_REL[0].PROD_INST_ACCT_REL_ID, 77);
  assert.equal(batch.storage_rs[1].PROD_INST_ACCT_REL[0].UPDATE_DATE, undefined);
  assert.deepEqual(getMqArchiveTables(result).map(({ id, rows }) => [id, rows.length]), [['prod_inst', 1], ['prod_inst_acct', 1], ['account', 1]]);
});

test('CRM archive rows carry actual LAN_ID and leave absent history and routing values for editing', async () => {
  const { createArchiveTemplateDocument, stringifyLosslessMqJson, validateMqDocument } = await import(moduleUrl);
  const result = { schema: 'crmv3', data: {
    productInstances: [{ PROD_INST_ID: '451', ACC_NUM: '001002', LAN_ID: '8', UPDATE_DATE: '20261209100000' }],
    offerObjectInstanceRelations: [{ OFFER_OBJ_INST_REL_ID: '121', OFFER_INST_ID: '21' }],
  } };
  const [msg] = createArchiveTemplateDocument('crm-batch', result, ['prod_inst', 'prod_offer_member_inst']);
  assert.equal(msg.storage_rs[0].PROD_INST[0].HIS_ID, undefined);
  assert.equal(msg.storage_rs[0].PROD_INST[0].LAN_ID, 8);
  assert.equal(msg.storage_rs[0].PROD_INST[0].ACC_NUM, '001002');
  assert.equal(msg.latnId, null);
  assert.equal(msg.storage_rs[1].OFFER_OBJ_INST_REL[0].MEMBER_INST_ID, 121);
  const incre = createArchiveTemplateDocument('crm-incre', result, ['prod_inst']);
  assert.doesNotMatch(stringifyLosslessMqJson(incre), /"latnId":|"orgLatnId":/);
  assert.ok(validateMqDocument(incre).some(issue => issue.message.includes('外层 latnId 为空或缺失')));
  assert.throws(() => createArchiveTemplateDocument('crm-batch', result, ['account']), /请选择/);
});

test('archive defaults omit blank required fields without replacing source values or inferring local-network IDs', async () => {
  const { createArchiveTemplateDocument, stringifyLosslessMqJson } = await import(moduleUrl);
  const result = { schema: 'bill_inmemory', data: {
    productInstances: [{ prod_inst_id: '42', his_id: '0', lan_id: '', area_code: ' ', sharding_id: '', update_date: '  ', area_id: 8, rec_update_date: null }],
    paymentPlans: [{ payment_plan: 3, his_id: 0, lan_id: 5, payment_method_id: 90, dcs_status_cd: '1200' }],
  } };
  const doc = createArchiveTemplateDocument('crm-incre', result, ['prod_inst', 'payment_plan']);
  const payload = JSON.parse(stringifyLosslessMqJson(doc))[0];
  const prod = payload.storage_rs[0].PROD_INST[0];
  assert.equal(payload.latnId, undefined);
  for (const key of ['LAN_ID', 'AREA_CODE', 'SHARDING_ID', 'UPDATE_DATE']) assert.equal(Object.hasOwn(prod, key), false, key);
  assert.equal(prod.REC_UPDATE_DATE, null);
  const payment = payload.storage_rs[1].PAYMENT_PLAN[0];
  assert.equal(payment.PAYMENT_METHOD, 90);
  assert.equal(payment.LAN_ID, 5);
  assert.equal(payment.STATUS_CD, '1200');
});

test('LAN defaults use known or unique archive pairs; unknown and conflicting areas stay pending', async () => {
  const { createArchiveTemplateDocument, fillMissingMqLanId, getMqLanDefaults } = await import(moduleUrl);
  const result = { schema: 'bill_inmemory', data: { productInstances: [
    { prod_inst_id: 1, his_id: 0, area_code: '0592', lan_id: ' ', area_id: 592 },
    { prod_inst_id: 1, his_id: 1, area_code: '0597' },
    { prod_inst_id: 1, his_id: 2, area_code: '0595' },
    { prod_inst_id: 1, his_id: 3, area_code: '0599' },
    { prod_inst_id: 1, his_id: 4, area_code: '0599', lan_id: 9 },
    { prod_inst_id: 1, his_id: 5, area_code: '0594' },
    { prod_inst_id: 1, his_id: 6, area_code: '0594', lan_id: 4 },
    { prod_inst_id: 1, his_id: 7, area_code: '0594', lan_id: 5 },
  ] } };
  const [env] = createArchiveTemplateDocument('crm-batch', result, ['prod_inst'], { includeHistory: true });
  assert.deepEqual(env.storage_rs[0].PROD_INST.map(row => row.LAN_ID), [3, 8, undefined, 9, 9, undefined, 4, 5]);
  const defaults = getMqLanDefaults();
  const row = { AREA_CODE: '597', LAN_ID: null };
  assert.equal(fillMissingMqLanId(row, defaults), 'LAN_ID');
  assert.equal(row.LAN_ID, 8);
  row.AREA_CODE = '0592';
  assert.equal(fillMissingMqLanId(row, defaults), null);
  assert.equal(row.LAN_ID, 8);
  assert.equal(fillMissingMqLanId({ AREA_CODE: '0597' }, defaults), null);
});

test('REGION_ID reads same-row CRM or Bill product region and offers observed values per table', async () => {
  const { createArchiveTemplateDocument, getMqRegionOptions, getRowFieldMeta } = await import(moduleUrl);
  const result = { schema: 'bill_inmemory', data: { productInstances: [
    { prod_inst_id: 1, his_id: 0, common_region_id: '101', region_code: '57' },
    { prod_inst_id: 1, his_id: 1, region_id: '71', common_region_id: '102' },
    { prod_inst_id: 1, his_id: 2, common_region_id: '101' },
    { prod_inst_id: 1, his_id: 3, region_code: '88', area_id: 8 },
  ], offerInstances: [{ prod_offer_inst_id: 2, his_id: 0, region_cd: '57' }] } };
  const [env] = createArchiveTemplateDocument('crm-batch', result, ['prod_inst', 'prod_offer_inst'], { includeHistory: true });
  assert.deepEqual(env.storage_rs[0].PROD_INST.map(row => row.REGION_ID), [101, 71, 101, undefined]);
  assert.equal(env.storage_rs[1].OFFER_INST[0].REGION_ID, undefined);
  const observed = getMqRegionOptions(env);
  assert.deepEqual(observed.get('prod_inst').map(({ value }) => value), [71, 101]);
  assert.equal(observed.has('offer_inst'), false);
  assert.equal(getRowFieldMeta('REGION_ID', 'PROD_INST', undefined, { regionOptions: observed.get('prod_inst') }).showKnownValues, true);
  const [crm] = createArchiveTemplateDocument('crm-batch', { ...result, schema: 'crmv3' }, ['prod_inst']);
  assert.equal(crm.storage_rs[0].PROD_INST[0].REGION_ID, undefined);
});

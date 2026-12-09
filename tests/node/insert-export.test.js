const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/insert-export.js'), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

test('Voyage results generate table-mapped INSERT statements without losing source values', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const sql = generateInsertScript({
    source: 'voyage', schema: 'bill_inmemory', phone: '18900000000', data: {
      productInstances: [
        { prod_inst_id: '9007199254740993', remark: "O'Reilly\\测试", nullable: null, create_date: '2026-09-16T07:14:18Z', display_name: '修复值', display_name__RAW: '原始值' },
        { prod_inst_id: '2', remark: '第二行', extra_col: 'x' },
      ],
      offers: [{ offer_id: '800010088', offer_name: '套餐' }],
    },
  }, { generatedAt: '2026-09-16T16:00:00.000+08:00' });
  assert.match(sql, /-- 目标：PostgreSQL 数据库 bill_cnos_jftest，Schema bill_inmemory/);
  assert.match(sql, /\nBEGIN;\n/); assert.match(sql, /\nCOMMIT;\n/);
  assert.match(sql, /-- 来源：工程环境 Voyage \| Schema：bill_inmemory \| 表：prod_inst \| 2 行/);
  assert.match(sql, /INSERT INTO "bill_inmemory"\."prod_inst" \("prod_inst_id", "remark", "nullable", "create_date", "display_name", "extra_col"\) VALUES/);
  assert.match(sql, /'9007199254740993'/);
  assert.match(sql, /E'O''Reilly\\\\测试'/);
  assert.match(sql, /NULL/);
  assert.match(sql, /'2026-09-16T07:14:18Z'/);
  assert.match(sql, /'原始值'/);
  assert.doesNotMatch(sql, /display_name__RAW|修复值/);
  assert.match(sql, /\('2', '第二行', NULL, NULL, NULL, 'x'\);/);
  assert.match(sql, /-- 来源：工程环境 Voyage \| Schema：bill_inmemory \| 表：offer_ces \| 1 行/);
  assert.doesNotMatch(sql, /来源逻辑库|CRM3DB|CONFIGDB_CNOS_JF_TEST/);
  assert.doesNotMatch(sql, /`/);
});

test('INSERT export rejects test-source results and explains empty Voyage results', async () => {
  const { generateInsertScript, hasInsertRows, sqlLiteral } = await import(moduleUrl);
  assert.throws(() => generateInsertScript({ source: 'udal', data: {} }), /仅工程环境 Voyage/);
  assert.equal(hasInsertRows({ source: 'voyage', data: { accounts: [] } }), false);
  assert.match(generateInsertScript({ source: 'voyage', productInstanceId: '1', data: {} }, { generatedAt: 'TIME' }), /没有可导出的数据行/);
  assert.equal(sqlLiteral(true), 'TRUE');
  assert.equal(sqlLiteral(false), 'FALSE');
  assert.equal(sqlLiteral(undefined), 'NULL');
  assert.equal(sqlLiteral("O'Reilly"), "'O''Reilly'");
  assert.equal(sqlLiteral('a\\b'), "E'a\\\\b'");
  const mysql = generateInsertScript({ source: 'voyage', data: { productInstances: [{ prod_inst_id: '1' }] } }, { target: 'mysql', generatedAt: 'TIME' });
  assert.match(mysql, /INSERT INTO `prod_inst` \(`prod_inst_id`\) VALUES/);
  assert.match(mysql, /-- 目标逻辑库：CRM3DB \| 表：prod_inst \| 1 行/);
  const postgres = generateInsertScript({ source: 'voyage', schema: 'crmv3', data: { productInstances: [{ prod_inst_id: '1' }] } }, { generatedAt: 'TIME' });
  assert.match(postgres, /-- 来源：工程环境 Voyage \| Schema：crmv3 \| 表：prod_inst \| 1 行/);
  const withoutSchema = generateInsertScript({ source: 'voyage', data: { productInstances: [{ prod_inst_id: '1' }] } }, { generatedAt: 'TIME' });
  assert.match(withoutSchema, /-- 来源：工程环境 Voyage \| 表：prod_inst \| 1 行/);
  assert.equal(sqlLiteral(true, 'mysql'), '1');
});

test('threshold Voyage results map back to relationship, product, and attribute tables', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const sql = generateInsertScript({ source: 'voyage', aProductInstanceId: '48243980', data: {
    relationships: [{ a_prod_inst_id: '48243980', z_prod_inst_id: '3134581391' }],
    terminalProducts: [{ prod_inst_id: '3134581391', prod_id: '900178630' }],
    thresholdAttributes: [{ prod_inst_id: '3134581391', attr_id: '800053985', threshold_level: '80%' }],
  } }, { generatedAt: 'TIME' });
  assert.match(sql, /表：prod_inst_rel/);
  assert.match(sql, /"prod_inst_a_id", "prod_inst_z_id"/);
  assert.match(sql, /表：prod_inst \| 1 行/);
  assert.match(sql, /表：prod_inst_attr/);
  assert.doesNotMatch(sql, /threshold_level|80%/);
});

test('product archive extensions export to their source tables and deduplicate shared product rows', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const shared = { prod_inst_id: '11', prod_id: '101' };
  const sql = generateInsertScript({ source: 'voyage', productInstanceId: '11', data: {
    productInstances: [shared], accessProductInstances: [shared], relatedProductInstances: [{ prod_inst_id: '12', prod_id: '102' }],
    productRelationships: [{ a_prod_inst_id: '11', z_prod_inst_id: '12' }],
    productAttributes: [{ prod_inst_id: '11', attr_id: '800000251' }],
    productStates: [{ prod_inst_id: '11', status_cd: '1000' }],
    offerInstanceAttributes: [{ offer_inst_id: '701', attr_id: '1' }],
    offerInstanceFees: [{ offer_inst_id: '701', fee: '10.00' }],
    offerInstanceRelationships: [{ a_offer_inst_id: '701', z_offer_inst_id: '702' }],
    relatedOfferInstances: [{ offer_inst_id: '702', offer_id: '801' }],
    offerInstanceFeeAttributes: [{ offer_inst_fee_info_id: 'F701', attr_id: '2' }],
    offerObjectInstanceRelations: [{ offer_inst_id: '701', obj_inst_id: 'O1' }],
    offerResourceInstanceRelations: [{ offer_inst_id: '701', res_inst_id: 'R1' }],
    offerInstanceAssurances: [{ offer_inst_id: '701', assure_id: 'A1' }],
    offerCouponInstanceRelations: [{ offer_inst_id: '701', coupon_inst_id: 'C1' }],
    skuInstances: [{ offer_inst_id: '701', sku_inst_id: 'S1' }],
    valueAddedOrderRelations: [{ offer_inst_id: '701', order_id: 'V1' }],
  } }, { generatedAt: 'TIME' });
  assert.match(sql, /表：prod_inst \| 2 行/);
  assert.match(sql, /表：prod_inst_rel \| 1 行/);
  assert.match(sql, /表：prod_inst_attr \| 1 行/);
  assert.match(sql, /表：prod_inst_state \| 1 行/);
  assert.match(sql, /表：prod_offer_inst_attr \| 1 行/);
  assert.match(sql, /表：offer_inst_fee_info \| 1 行/);
  assert.match(sql, /表：prod_offer_inst_rel \| 1 行/);
  assert.match(sql, /表：prod_offer_inst \| 1 行/);
  assert.match(sql, /表：offer_inst_fee_attr \| 1 行/);
  assert.match(sql, /表：offer_obj_inst_rel \| 1 行/);
  assert.match(sql, /表：offer_res_inst_rel \| 1 行/);
  assert.match(sql, /表：offer_inst_assure \| 1 行/);
  assert.match(sql, /表：offer_coupon_inst_rel \| 1 行/);
  assert.match(sql, /表：sku_inst \| 1 行/);
  assert.match(sql, /表：va_order_rel \| 1 行/);
  assert.match(sql, /INSERT INTO "bill_inmemory"\."prod_offer_inst" \("prod_offer_inst_id", "prod_offer_id"\) VALUES/);
});

test('PostgreSQL bill_inmemory export maps the observed subscription tables and columns', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const sql = generateInsertScript({ source: 'voyage', productInstanceId: '125424', data: {
    productRelationships: [{ a_prod_inst_id: '125424', z_prod_inst_id: '1' }],
    accountRelations: [{ prod_inst_acct_id: '10', account_id: '20', prod_inst_id: '125424' }],
    offerRelations: [{ offer_prod_inst_rel_id: '30', prod_offer_inst_id: '40', prod_inst_id: '125424' }],
    offerInstances: [{ prod_offer_inst_id: '40', prod_offer_id: '50' }],
    offerInstanceAttributes: [{ prod_offer_inst_attr_id: '60', prod_offer_inst_id: '40' }],
  } }, { generatedAt: 'TIME' });
  for (const table of ['prod_inst_rel', 'prod_inst_acct', 'offer_prod_inst_rel', 'prod_offer_inst', 'prod_offer_inst_attr']) {
    assert.match(sql, new RegExp(`INSERT INTO "bill_inmemory"\\."${table}"`));
  }
  assert.match(sql, /"prod_inst_a_id", "prod_inst_z_id"/);
  assert.doesNotMatch(sql, /"dcs"\.|"offer_inst"|"prod_inst_acct_rel"/);
});

test('INSERT export retains historical versions and maps sale relationship endpoints, with partial-result warning', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const first = { prod_inst_id: '9007199254740993', his_id: '1' };
  const sql = generateInsertScript({ source: 'voyage', productInstanceId: first.prod_inst_id, status: 'partial',
    archiveCoverage: { limits: { nodesPerKind: 100, rounds: 8, readRows: 5000 } }, data: {
      productInstances: [first, { ...first, his_id: '2' }], relatedProductInstances: [first],
      offerInstanceRelationships: [{ offer_inst_rel_id: '31', a_offer_inst_id: '701', z_offer_inst_id: '702', his_id: '1' }],
      accounts: [{ acct_id: '501', his_id: '1' }],
    } }, { generatedAt: 'TIME' });
  assert.match(sql, /表：prod_inst \| 2 行/);
  assert.match(sql, /'9007199254740993', '1'/); assert.match(sql, /'9007199254740993', '2'/);
  assert.match(sql, /"prod_offer_inst_rel_id", "rela_prod_offer_inst_id", "related_prod_offer_inst_id", "his_id"/);
  assert.match(sql, /"account_id", "his_id"/);
  assert.match(sql, /保留工程库现存的全部 his_id 版本/); assert.match(sql, /本脚本不代表完整档案/);
});

const billArchiveResult = (data) => ({
  source: 'voyage', schema: 'bill_inmemory', productInstanceId: '9007199254740993',
  archiveCoverage: { mode: 'direct-instance-relations', limits: { nodesPerKind: 100, rounds: 8, readRows: 5000 } },
  data,
});

test('test PG instance archive projects the exact missing version column with all 105 rows still aligned', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const tables = [
    ['accounts', 'account', 'acct_id', 'account_id'],
    ['offerRelations', 'offer_prod_inst_rel', 'offer_prod_inst_rel_id'],
    ['productInstances', 'prod_inst', 'prod_inst_id'],
    ['accountRelations', 'prod_inst_acct', 'prod_inst_acct_rel_id', 'prod_inst_acct_id'],
    ['productAttributes', 'prod_inst_attr', 'prod_inst_attr_id'],
    ['productRelationships', 'prod_inst_rel', 'prod_inst_rel_id'],
    ['offerInstances', 'prod_offer_inst', 'offer_inst_id', 'prod_offer_inst_id'],
    ['offerInstanceAttributes', 'prod_offer_inst_attr', 'offer_inst_attr_id', 'prod_offer_inst_attr_id'],
    ['offerInstanceRelationships', 'prod_offer_inst_rel', 'offer_inst_rel_id', 'prod_offer_inst_rel_id'],
    ['offers', 'offer_ces', 'offer_id'],
  ];
  const id = '9007199254740993';
  const data = Object.fromEntries(tables.map(([key, , pk]) => [key, Array.from({ length: key === 'offers' ? 6 : 11 },
    (_, i) => ({ [pk]: id, version: key === 'offers' ? i : null, his_id: String(i), version_cd: `code-${i}`, dversion: 100 + i, remark: "O'Reilly" }))]));
  const sql = generateInsertScript(billArchiveResult(data), { generatedAt: 'TIME' });
  const lines = sql.split('\n');

  for (const [key, table, pk, targetPk = pk] of tables) {
    const start = lines.findIndex((line) => line.startsWith(`INSERT INTO "bill_inmemory"."${table}"`));
    assert.notEqual(start, -1, table);
    const keepVersion = key === 'offers';
    assert.equal(lines[start], `INSERT INTO "bill_inmemory"."${table}" ("${targetPk}", ${keepVersion ? '"version", ' : ''}"his_id", "version_cd", "dversion", "remark") VALUES`);
    assert.deepEqual(lines.slice(start + 1, start + 1 + data[key].length), data[key].map((_, i, rows) =>
      `  ('${id}', ${keepVersion ? `${i}, ` : ''}'${i}', 'code-${i}', ${100 + i}, 'O''Reilly')${i === rows.length - 1 ? ';' : ','}`));
  }
  assert.equal(lines.filter((line) => line.startsWith('INSERT INTO ')).length, 10);
  assert.equal(lines.filter((line) => line.startsWith('  (')).length, 105);
  assert.equal(lines.filter((line) => line === 'BEGIN;').length, 1);
  assert.equal(lines.filter((line) => line === 'COMMIT;').length, 1);
  assert.match(sql, /\nCOMMIT;\n\n-- 合计：105 行$/);
  assert.doesNotMatch(sql, /-- 警告/);
  assert.equal(data.productInstances[0].version, null);
});

test('PG export warns about non-null omissions, keeps row count and leaves unknown columns intact', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const base = { prod_inst_id: '1', his_id: '2', future_col: 'keep version text' };
  const sql = generateInsertScript(billArchiveResult({
    productInstances: [{ ...base, version: null }, { ...base, version: 0 }, { ...base, version: false },
      { ...base, version: null, version__RAW: 'raw-version' }],
    productStates: [{ prod_inst_id: '1', version: 7 }],
  }), { generatedAt: 'TIME' });
  assert.match(sql, /-- 警告：目标表 prod_inst 缺少 version 列，3 行非 NULL 原值未写入脚本。[^\n]*\n\nBEGIN;/);
  assert.ok(sql.includes('INSERT INTO "bill_inmemory"."prod_inst" ("prod_inst_id", "his_id", "future_col") VALUES'));
  assert.equal(sql.split('\n').filter((line) => line.startsWith("  ('1', '2', 'keep version text')")).length, 4);
  assert.match(sql, /INSERT INTO "bill_inmemory"\."prod_inst_state" \("prod_inst_id", "version"\) VALUES\n  \('1', 7\);/);
  assert.doesNotMatch(sql, /raw-version/);
  assert.match(sql, /-- 合计：5 行$/);
});

test('version is retained in MySQL and in PG exports outside the Voyage bill_inmemory instance archive', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const data = { productInstances: [{ prod_inst_id: '1', version: 3 }] };
  const result = billArchiveResult(data);
  const mysql = generateInsertScript(result, { target: 'mysql', generatedAt: 'TIME' });
  assert.ok(mysql.includes("INSERT INTO `prod_inst` (`prod_inst_id`, `version`) VALUES\n  ('1', 3);"));
  assert.doesNotMatch(mysql, /BEGIN;|COMMIT;|-- 警告/);
  for (const other of [{ ...result, schema: 'crmv3' }, { source: 'voyage', schema: 'bill_inmemory', phone: '10000', data }]) {
    const pg = generateInsertScript(other, { generatedAt: 'TIME' });
    assert.ok(pg.includes('INSERT INTO "bill_inmemory"."prod_inst" ("prod_inst_id", "version") VALUES\n  (\'1\', 3);'));
    assert.doesNotMatch(pg, /-- 警告/);
  }
});

test('supplementary archive, mirror, and spec tables export to PostgreSQL and MySQL targets', async () => {
  const { generateInsertScript } = await import(moduleUrl);
  const result = billArchiveResult({
    productRelationshipsMirror: [{ prod_inst_rel_id: '1', prod_inst_a_id: '11', prod_inst_z_id: '12', his_id: '0' }],
    accountRelationsMirror: [{ prod_inst_acct_id: '2', prod_inst_id: '11', account_id: '501', his_id: '0' }],
    offerRelationsMirror: [{ offer_prod_inst_rel_id: '3', prod_inst_id: '11', prod_offer_inst_id: '701', his_id: '0' }],
    offerInstanceRelationshipsMirror: [{ prod_offer_inst_rel_id: '4', rela_prod_offer_inst_id: '701', related_prod_offer_inst_id: '702', his_id: '0' }],
    paymentPlans: [{ payment_plan: '5', account_id: '501', payment_account: 'PAY-1', his_id: '0' }],
    offerMemberInstances: [{ member_inst_id: '6', prod_offer_inst_id: '701', class_id: '1', member_id: '900', his_id: '0' }],
    vpnPhs2cdma: [{ prod_offer_inst_id: '701', instance_id: '7', acc_nbr: '18900000001', his_id: '0' }],
    ivpnConfigs: [{ acc_nbr: '05971234567', relation_id: '8', area_code: '0597', his_id: '0' }],
    productDefinitions: [{ prod_id: '1001', prod_name: '接入产品' }],
    offerProductSpecRelations: [{ offer_prod_rel_id: '9', offer_id: '801', prod_id: '1001' }],
    offerSpecRelations: [{ offer_rel_id: '10', a_offer_id: '801', z_offer_id: '802' }],
    productSpecRelations: [{ prod_rel_id: '11', a_prod_id: '1001', z_prod_id: '1002' }],
    offerObjectSpecRelations: [{ offer_obj_rel_id: '12', offer_id: '801', obj_type: '1', obj_id: '99' }],
  });
  const pg = generateInsertScript(result, { generatedAt: 'TIME' });
  for (const table of ['prod_inst_rel_z', 'prod_inst_acct_z', 'offer_prod_inst_rel_z', 'prod_offer_inst_rel_z', 'payment_plan', 'prod_offer_member_inst', 'vpn_phs2cdma', 'ivpn_config', 'product', 'offer_prod_rel', 'offer_rel', 'prod_rel', 'offer_obj_rel']) {
    assert.match(pg, new RegExp(`INSERT INTO "bill_inmemory"\\."${table}"`));
  }
  assert.match(pg, /-- 合计：13 行$/);
  const mysql = generateInsertScript(result, { target: 'mysql', generatedAt: 'TIME' });
  assert.match(mysql, /-- 目标逻辑库：CONFIGDB_CNOS_JF_TEST \| 表：offer_prod_rel \| 1 行/);
  assert.match(mysql, /-- 目标逻辑库：CRM3DB \| 表：prod_rel \| 1 行/);
});

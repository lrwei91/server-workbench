const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { queryProductInstance } = require('../../server/phone-query');

const ROOT = '9007199254740993';
const options = { source: 'voyage', schema: 'bill_inmemory' };
const compare = (a, b) => /^\d+$/.test(String(a)) && /^\d+$/.test(String(b))
  ? (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0) : String(a).localeCompare(String(b));
function fixture(tables, { failTable } = {}) {
  const calls = [];
  return { calls, async query(source, database, sql, values, queryOptions) {
    calls.push({ source, database, sql, values, options: queryOptions });
    assert.match(sql, /^SELECT \* FROM \w+ WHERE /);
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|DROP|TRUNCATE|JOIN)\b/i);
    assert.equal(source, 'voyage'); assert.equal(database, 'CRM3DB'); assert.equal(queryOptions.schema, 'bill_inmemory');
    const table = sql.match(/FROM (\w+)/)[1];
    if (table === failTable) throw new Error('模拟档案分支失败');
    const hisMatch = sql.match(/ORDER BY ([\w, ]+), his_id NULLS FIRST/);
    const whereRaw = sql.split(' WHERE ')[1].split(' ORDER BY ')[0];
    const limit = Number(sql.match(/LIMIT (\d+)$/)[1]);
    const where = hisMatch ? whereRaw.split(') AND (')[0] : whereRaw.split(/ AND \w+ > \?$/)[0];
    const clauses = [...where.matchAll(/(\w+) (?:IN \(([^)]+)\)|= (\?))/g)];
    let used = 0;
    const filters = clauses.map((match) => {
      const count = (match[2] || match[3]).split('?').length - 1;
      const ids = values.slice(used, used + count).map(String); used += count;
      return (row) => ids.includes(String(row[match[1]]));
    });
    let rows = (tables[table] || []).filter((row) => filters.some((filter) => filter(row)));
    if (!hisMatch) {
      const pk = sql.match(/ORDER BY (\w+) LIMIT/)[1];
      if (values.length > used) rows = rows.filter((row) => compare(row[pk], values[used]) > 0);
      return rows.sort((a, b) => compare(a[pk], b[pk])).slice(0, limit);
    }
    const keyCols = hisMatch[1].split(',').map((col) => col.trim());
    if (values.length > used) {
      const lastKeys = keyCols.map((_, index) => values[used + (index * (index + 1)) / 2 + index]);
      const hasHisGt = /his_id > \?/.test(sql);
      const lastHis = hasHisGt ? values[values.length - 1] : null;
      rows = rows.filter((row) => {
        for (let index = 0; index < keyCols.length; index++) {
          const cmp = compare(row[keyCols[index]], lastKeys[index]);
          if (cmp !== 0) return cmp > 0;
        }
        return row.his_id != null && (lastHis == null || compare(row.his_id, lastHis) > 0);
      });
    }
    return rows.sort((a, b) => {
      for (const col of keyCols) {
        const cmp = compare(a[col], b[col]);
        if (cmp !== 0) return cmp;
      }
      return a.his_id == null ? (b.his_id == null ? 0 : -1) : b.his_id == null ? 1 : compare(a.his_id, b.his_id);
    }).slice(0, limit);
  } };
}

test('root-only archive query returns available versions without reading related tables', async () => {
  const tables = graphTables();
  const db = fixture(tables);
  const result = await queryProductInstance(db, ROOT, { ...options, rootOnly: true });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.data, { productInstances: tables.prod_inst.filter((row) => row.prod_inst_id === ROOT) });
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /FROM prod_inst WHERE/);
  assert.deepEqual(db.calls[0].values, [ROOT]);
});

function graphTables() {
  return {
    prod_inst: [{ prod_inst_id: ROOT, his_id: '1' }, { prod_inst_id: ROOT, his_id: '2' },
      { prod_inst_id: '200', his_id: '1' }, { prod_inst_id: '200', his_id: '2' },
      { prod_inst_id: '300', his_id: '1' }, { prod_inst_id: '400', his_id: '1' }, { prod_inst_id: '999', his_id: '1' }],
    prod_inst_rel: [{ prod_inst_rel_id: '11', prod_inst_a_id: ROOT, prod_inst_z_id: '200', his_id: '1' },
      { prod_inst_rel_id: '12', prod_inst_a_id: '300', prod_inst_z_id: '200', his_id: '1' },
      { prod_inst_rel_id: '13', prod_inst_a_id: '300', prod_inst_z_id: ROOT, his_id: '1' }],
    prod_inst_attr: [{ prod_inst_attr_id: '21', prod_inst_id: ROOT, his_id: '1' }, { prod_inst_attr_id: '21', prod_inst_id: ROOT, his_id: '2' },
      { prod_inst_attr_id: '22', prod_inst_id: '200', his_id: '1' }, { prod_inst_attr_id: '23', prod_inst_id: '400', his_id: '1' }],
    prod_inst_acct: [{ prod_inst_acct_id: '31', prod_inst_id: ROOT, account_id: '501', his_id: '1' },
      { prod_inst_acct_id: '32', prod_inst_id: '400', account_id: '502', his_id: '1' }],
    account: [{ account_id: '501', his_id: '1' }, { account_id: '501', his_id: '2' }, { account_id: '502', his_id: '1' }],
    offer_prod_inst_rel: [{ offer_prod_inst_rel_id: '41', prod_inst_id: ROOT, prod_offer_inst_id: '701', his_id: '1' },
      { offer_prod_inst_rel_id: '42', prod_inst_id: '200', prod_offer_inst_id: '702', his_id: '1' },
      { offer_prod_inst_rel_id: '43', prod_inst_id: '400', prod_offer_inst_id: '703', his_id: '1' }],
    prod_offer_inst: [{ prod_offer_inst_id: '701', prod_offer_id: '801', his_id: '1' }, { prod_offer_inst_id: '701', prod_offer_id: '801', his_id: '2' },
      { prod_offer_inst_id: '702', prod_offer_id: '801', his_id: '1' }, { prod_offer_inst_id: '703', prod_offer_id: '802', his_id: '1' }],
    prod_offer_inst_rel: [{ prod_offer_inst_rel_id: '51', rela_prod_offer_inst_id: '702', related_prod_offer_inst_id: '701', his_id: '1' },
      { prod_offer_inst_rel_id: '52', rela_prod_offer_inst_id: '702', related_prod_offer_inst_id: '703', his_id: '1' },
      { prod_offer_inst_rel_id: '53', rela_prod_offer_inst_id: '703', related_prod_offer_inst_id: '701', his_id: '1' }],
    prod_offer_inst_attr: [{ prod_offer_inst_attr_id: '61', prod_offer_inst_id: '701', his_id: '1' },
      { prod_offer_inst_attr_id: '62', prod_offer_inst_id: '702', his_id: '1' }, { prod_offer_inst_attr_id: '63', prod_offer_inst_id: '703', his_id: '1' }],
    offer_ces: [{ offer_id: '801' }, { offer_id: '802' }],
  };
}

test('engineering instance archive follows both product and sale graphs, preserves histories and reads account/offer IDs', async () => {
  const tables = graphTables();
  tables.prod_inst[0].version = null;
  const db = fixture(tables); const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.status, 'complete'); assert.equal(result.truncated, false);
  assert.equal(result.data.productInstances.length, 2);
  assert.deepEqual(result.data.relatedProductInstances.map((row) => row.prod_inst_id), ['200', '200', '300']);
  assert.equal(result.data.productRelationships.length, 2); assert.equal(result.data.productAttributes.length, 3);
  assert.equal(result.data.accountRelations.length, 1); assert.equal(result.data.accounts.length, 2);
  assert.equal(result.data.offerRelations.length, 1); assert.equal(result.data.offerInstances.length, 2);
  assert.deepEqual(result.data.relatedOfferInstances.map((row) => row.prod_offer_inst_id).sort(), ['702', '703']);
  assert.equal(result.data.offerInstanceRelationships.length, 2); assert.equal(result.data.offerInstanceAttributes.length, 3);
  assert.equal(result.data.offerInstanceRelationships.some((row) => row.prod_offer_inst_rel_id === '52'), false);
  assert.ok(db.calls.some((call) => /FROM prod_offer_inst_rel WHERE \(rela_prod_offer_inst_id.* OR related_prod_offer_inst_id/.test(call.sql)));
  assert.deepEqual(result.data.offers.map((row) => row.offer_id), ['801', '802']);
  assert.equal(result.archiveCoverage.productInstanceCount, 3); assert.equal(result.archiveCoverage.offerInstanceCount, 3);
  assert.equal(result.archiveCoverage.mode, 'direct-instance-relations');
  assert.equal(Object.values(result.archiveCoverage.missingReferences).flat().length, 0);
  for (const [logicalTable, physicalTable] of [['prod_inst_acct_rel', 'prod_inst_acct'], ['offer_inst', 'prod_offer_inst'], ['offer_inst_rel', 'prod_offer_inst_rel']]) {
    assert.ok(result.steps.some((step) => step.tableMap?.some((mapping) => mapping.logicalTable === logicalTable && mapping.physicalTable === physicalTable)));
  }
  assert.equal(db.calls.some((call) => call.values.includes('999')), false);
  assert.equal(db.calls.filter((call) => call.sql.startsWith('SELECT * FROM prod_inst WHERE')).length, 2);
  assert.ok(db.calls.filter((call) => /FROM prod_inst_rel WHERE/.test(call.sql)).every((call) => call.values.every((id) => id === ROOT)));
  assert.equal(db.calls.some((call) => /FROM offer_prod_inst_rel WHERE \(prod_offer_inst_id/.test(call.sql)), false);
  assert.equal(result.totalRows, Object.values(result.data).flat().length);
  const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/insert-export.js'), 'utf8');
  const { generateInsertScript } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const exportSql = generateInsertScript(result, { generatedAt: 'TIME' });
  assert.equal(result.data.productInstances[0].version, null);
  assert.match(exportSql, /INSERT INTO "bill_inmemory"\."prod_inst" \("prod_inst_id", "his_id"\) VALUES/);
  for (const [table, count] of [['prod_inst', 5], ['prod_offer_inst', 4], ['prod_offer_inst_rel', 2], ['account', 2]]) assert.ok(exportSql.includes(`表：${table} | ${count} 行`));
  assert.match(exportSql, /"prod_offer_inst_rel_id", "rela_prod_offer_inst_id", "related_prod_offer_inst_id", "his_id"/);
});

test('shared parent with thousands of sibling products does not expand the root archive', async () => {
  const tables = graphTables();
  for (let index = 0; index < 2862; index++) {
    tables.prod_inst_rel.push({ prod_inst_rel_id: String(1000 + index), prod_inst_a_id: '300', prod_inst_z_id: String(10000 + index), his_id: '1' });
    tables.prod_inst.push({ prod_inst_id: String(10000 + index), his_id: '1' });
  }
  const db = fixture(tables); const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.status, 'complete'); assert.equal(result.truncated, false);
  assert.equal(result.data.productRelationships.length, 2);
  assert.equal(result.archiveCoverage.productInstanceCount, 3);
  assert.equal(result.archiveCoverage.rounds, 2);
  assert.ok(result.archiveCoverage.readRows < 50);
  assert.equal(db.calls.some((call) => call.values.includes('10000')), false);
});

test('engineering archive paginates beyond 500 rows by ID and his_id, including null history', async () => {
  const rows = Array.from({ length: 501 }, (_, index) => ({ prod_inst_id: ROOT, his_id: index === 0 ? null : String(index) }));
  const db = fixture({ prod_inst: rows }); const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.data.productInstances.length, 501); assert.equal(result.status, 'complete'); assert.equal(result.truncated, false);
  const pages = db.calls.filter((call) => /FROM prod_inst WHERE/.test(call.sql));
  assert.equal(pages.length, 2); assert.match(pages[1].sql, /his_id > \?/);
  assert.deepEqual(pages[1].values, [ROOT, ROOT, ROOT, '499']);
  assert.equal(result.data.productInstances.at(-1).his_id, '500');
});

test('engineering archive paginates null histories and reports a depth boundary', async () => {
  const tables = { prod_inst: [{ prod_inst_id: ROOT, his_id: '1' }], prod_inst_attr: Array.from({ length: 501 }, (_, index) => ({
    prod_inst_attr_id: String(index + 1), prod_inst_id: ROOT, his_id: null,
  })) };
  const db = fixture(tables); const paged = await queryProductInstance(db, ROOT, options);
  assert.equal(paged.status, 'complete'); assert.equal(paged.data.productAttributes.length, 501);
  assert.ok(db.calls.some((call) => /his_id IS NOT NULL/.test(call.sql)));
  tables.prod_inst_attr = []; tables.prod_inst_rel = [];
  for (let index = 1; index <= 10; index++) {
    tables.prod_inst.push({ prod_inst_id: String(index), his_id: '1' });
    tables.prod_inst_rel.push({ prod_inst_rel_id: String(index), prod_inst_a_id: index === 1 ? ROOT : String(index - 1), prod_inst_z_id: String(index), his_id: '1' });
  }
  const capped = await queryProductInstance(fixture(tables), ROOT, options);
  assert.equal(capped.status, 'complete'); assert.equal(capped.archiveCoverage.rounds, 2);
  assert.deepEqual(capped.data.relatedProductInstances.map((row) => row.prod_inst_id), ['1']);
});

test('engineering archive surfaces unresolved references and retains healthy branches after errors', async () => {
  const tables = graphTables(); tables.account = []; tables.offer_ces = [{ offer_id: '801' }];
  const result = await queryProductInstance(fixture(tables, { failTable: 'prod_inst_attr' }), ROOT, options);
  assert.equal(result.status, 'partial'); assert.equal(result.data.offerInstanceRelationships.length, 2);
  assert.deepEqual(result.archiveCoverage.missingReferences.accounts, ['501']);
  assert.deepEqual(result.archiveCoverage.missingReferences.offers, ['802']);
  assert.ok(result.steps.some((step) => step.status === 'error' && step.message === '模拟档案分支失败'));
});

test('engineering graph bounds node expansion and reports partial instead of silently claiming completeness', async () => {
  const tables = { prod_inst: [{ prod_inst_id: ROOT, his_id: '1' }], prod_inst_rel: [] };
  for (let index = 1; index <= 105; index++) {
    const id = String(index); tables.prod_inst.push({ prod_inst_id: id, his_id: '1' });
    tables.prod_inst_rel.push({ prod_inst_rel_id: id, prod_inst_a_id: ROOT, prod_inst_z_id: id, his_id: '1' });
  }
  const result = await queryProductInstance(fixture(tables), ROOT, options);
  assert.equal(result.status, 'partial'); assert.equal(result.truncated, true);
  assert.equal(result.archiveCoverage.productInstanceCount, 100); assert.equal(result.data.relatedProductInstances.length, 99);
  assert.ok(result.archiveCoverage.limitReasons.includes('关联产品超过 100 个 ID'));
});

test('engineering archive treats an empty root distinctly and propagates cancellation/disconnection', async () => {
  const result = await queryProductInstance(fixture({}), ROOT, options); assert.equal(result.status, 'empty');
  assert.equal(result.steps.length, 1);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(queryProductInstance(fixture({}), ROOT, { ...options, signal: controller.signal }), /查询已取消/);
  await assert.rejects(queryProductInstance({ query: async () => { throw new Error('Voyage 在线数据库尚未连接'); } }, ROOT, options), /尚未连接/);
});

test('engineering archive stops at row budget and flags a stalled page cursor', async () => {
  const rows = Array.from({ length: 5001 }, (_, index) => ({ prod_inst_id: ROOT, his_id: String(index) }));
  const db = fixture({ prod_inst: rows }); const capped = await queryProductInstance(db, ROOT, options);
  assert.equal(capped.data.productInstances.length, 5000); assert.equal(capped.status, 'partial'); assert.equal(capped.truncated, true);
  assert.equal(capped.archiveCoverage.readRows, 5000); assert.equal(db.calls.length, 10);
  const stalled = await queryProductInstance({ query: async (_source, _database, sql) => /FROM prod_inst WHERE/.test(sql) ? Array.from({ length: 500 }, () => ({ prod_inst_id: ROOT, his_id: '1' })) : [] }, ROOT, options);
  assert.equal(stalled.status, 'partial'); assert.equal(stalled.truncated, true);
  assert.ok(stalled.steps.some((step) => step.name.endsWith('分页游标') && step.status === 'error'));
});

test('instance archive queries supplementary Bill tables, _Z mirrors, composite pagination, and spec relations', async () => {
  const tables = graphTables();
  tables.prod_inst[0].acc_nbr = '05971234567';
  tables.prod_inst[0].product_id = '1001';
  tables.prod_inst[0].owner_cust_id = '900';
  tables.account[0].cust_id = '900';
  tables.prod_inst_rel_z = [{ prod_inst_rel_id: '11', prod_inst_a_id: ROOT, prod_inst_z_id: '200', his_id: '1' }];
  tables.prod_inst_acct_z = [{ prod_inst_acct_id: '31', prod_inst_id: ROOT, account_id: '501', his_id: '1' }];
  tables.offer_prod_inst_rel_z = [{ offer_prod_inst_rel_id: '41', prod_inst_id: ROOT, prod_offer_inst_id: '701', his_id: '1' }];
  tables.prod_offer_inst_rel_z = [{ prod_offer_inst_rel_id: '51', rela_prod_offer_inst_id: '702', related_prod_offer_inst_id: '701', his_id: '1' }];
  tables.payment_plan = [{ payment_plan: '6001', account_id: '501', dcs_payment_bank_id: '1', payment_account: 'PAY-001', his_id: '0' }];
  tables.prod_offer_member_inst = [
    { member_inst_id: '7001', prod_offer_inst_id: '701', class_id: '1', member_id: '900', his_id: '0' },
    { member_inst_id: '7002', prod_offer_inst_id: '888', class_id: '137', member_id: '501', his_id: '0' },
    { member_inst_id: '7003', prod_offer_inst_id: '889', class_id: '2001', payment_account: 'PAY-001', his_id: '0' },
  ];
  tables.vpn_phs2cdma = Array.from({ length: 501 }, (_, i) => ({
    prod_offer_inst_id: '701', instance_id: String(i + 1), acc_nbr: `1890000${i}`, his_id: '0',
  }));
  tables.ivpn_config = [{ acc_nbr: '05971234567', relation_id: '9001', area_code: '0597', his_id: '0' }];
  tables.offer_obj_rel = [{ offer_obj_rel_id: '1401', offer_id: '801', obj_type: '10', obj_id: '99' }];

  const db = fixture(tables);
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.status, 'complete');
  assert.equal(result.data.productRelationshipsMirror.length, 1);
  assert.equal(result.data.accountRelationsMirror.length, 1);
  assert.equal(result.data.offerRelationsMirror.length, 1);
  assert.equal(result.data.offerInstanceRelationshipsMirror.length, 1);
  assert.equal(result.data.paymentPlans.length, 1);
  assert.deepEqual(result.data.offerMemberInstances.map((row) => row.member_inst_id).sort(), ['7001', '7002', '7003']);
  assert.equal(result.data.vpnPhs2cdma.length, 501);
  assert.equal(result.data.ivpnConfigs.length, 1);
  assert.equal(result.data.offerObjectSpecRelations.length, 1);
  assert.equal(db.calls.some((call) => /\bFROM (?:product|offer_prod_rel|offer_rel|prod_rel)\b/i.test(call.sql)), false);
  assert.ok(db.calls.some((call) => /FROM vpn_phs2cdma WHERE.*ORDER BY prod_offer_inst_id, instance_id, his_id NULLS FIRST/.test(call.sql)));
  assert.equal(db.calls.filter((call) => /FROM vpn_phs2cdma WHERE/.test(call.sql)).length, 2);
  assert.ok(db.calls.some((call) => /FROM ivpn_config WHERE.*ORDER BY acc_nbr, relation_id, his_id NULLS FIRST/.test(call.sql)));

  const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/insert-export.js'), 'utf8');
  const { generateInsertScript } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const exportSql = generateInsertScript(result, { generatedAt: 'TIME' });
  for (const table of ['prod_inst_rel_z', 'prod_inst_acct_z', 'offer_prod_inst_rel_z', 'prod_offer_inst_rel_z', 'payment_plan', 'prod_offer_member_inst', 'vpn_phs2cdma', 'ivpn_config', 'offer_obj_rel']) {
    assert.match(exportSql, new RegExp(`INSERT INTO "bill_inmemory"\\."${table}"`));
  }
});

test('spec relations advance a scoped primary-key cursor beyond 500 without inventing a cap at exactly 500 rows', async () => {
  const tables = graphTables();
  tables.offer_obj_rel = Array.from({ length: 505 }, (_, index) => ({ offer_obj_rel_id: String(index + 1), offer_id: '801', obj_type: '10', obj_id: String(index + 1) }));
  const db = fixture(tables);
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.status, 'complete');
  assert.equal(result.truncated, false);
  assert.deepEqual(result.archiveCoverage.limitReasons, []);
  assert.equal(result.data.offerObjectSpecRelations.length, 505);
  const pages = db.calls.filter((call) => /FROM offer_obj_rel WHERE/.test(call.sql));
  assert.equal(pages.length, 2);
  assert.match(pages[1].sql, /offer_id IN \(\?, \?\) AND offer_obj_rel_id > \? ORDER BY offer_obj_rel_id LIMIT 500$/);
  assert.deepEqual(pages[1].values, ['801', '802', '500']);

  const exact = graphTables();
  exact.offer_obj_rel = Array.from({ length: 500 }, (_, index) => ({ offer_obj_rel_id: String(index + 1), offer_id: '801', obj_type: '10', obj_id: String(index + 1) }));
  const exactResult = await queryProductInstance(fixture(exact), ROOT, options);
  assert.equal(exactResult.status, 'complete');
  assert.equal(exactResult.truncated, false);
  assert.equal(exactResult.data.offerObjectSpecRelations.length, 500);
  assert.equal(exactResult.steps.find((step) => /销售品规格对象关系.*页2/.test(step.name)).status, 'empty');
});

test('Voyage mirror reads physical directions concurrently, reports the timeout, and retains returned rows and later spec data', async () => {
  const tables = graphTables();
  tables.prod_offer_inst_rel_z = [
    { prod_offer_inst_rel_id: '91', rela_prod_offer_inst_id: '701', related_prod_offer_inst_id: '701', his_id: '1' },
    { prod_offer_inst_rel_id: '92', rela_prod_offer_inst_id: '702', related_prod_offer_inst_id: '701', his_id: '1' },
  ];
  const db = fixture(tables); const query = db.query;
  let bothStarted;
  const both = new Promise((resolve) => { bothStarted = resolve; });
  const mirror = [];
  db.query = async (...args) => {
    const [, , sql, values, queryOptions] = args;
    if (!/FROM prod_offer_inst_rel_z /.test(sql)) return query(...args);
    assert.ok(db.calls.some((call) => /FROM offer_ces /.test(call.sql)), 'the optional mirror must not delay the earlier spec reads');
    mirror.push({ sql, values, queryOptions });
    if (mirror.length === 2) bothStarted();
    await both;
    if (/WHERE \(rela_prod_offer_inst_id /.test(sql)) throw Object.assign(new Error('Voyage 查询超过 15 秒'), { code: 'VOYAGE_TIMEOUT' });
    return query(...args);
  };
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(mirror.length, 2);
  assert.ok(mirror.every(({ sql, values, queryOptions }) => !sql.includes(' OR ') && values.length === 1 && queryOptions.timeout <= 15000));
  assert.equal(result.status, 'partial');
  assert.equal(result.truncated, false);
  assert.equal(result.data.offerInstanceRelationshipsMirror.length, 2);
  assert.equal(result.data.offers.length, 2);
  assert.deepEqual(result.steps.filter((step) => step.table === 'prod_offer_inst_rel_z').map((step) => step.status), ['error', 'ok']);
  const error = result.steps.find((step) => step.code === 'VOYAGE_TIMEOUT');
  assert.match(error.name, /源端/);
  assert.ok(error.elapsedMs >= 0);
  const healthy = await queryProductInstance(fixture(tables), ROOT, options);
  assert.equal(healthy.status, 'complete');
  assert.deepEqual(healthy.data.offerInstanceRelationshipsMirror.map((row) => row.prod_offer_inst_rel_id), ['91', '92']);
});

test('archive soft deadline preserves collected Voyage rows and stops additional database reads', async (t) => {
  let now = 500000;
  t.mock.method(Date, 'now', () => now);
  const db = fixture(graphTables());
  const query = db.query;
  db.query = async (...args) => {
    const rows = await query(...args);
    if (/FROM prod_inst_attr /.test(args[2])) now += 51500;
    return rows;
  };
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.status, 'partial');
  assert.equal(result.truncated, false);
  assert.equal(result.data.productInstances.length, 2);
  assert.equal(result.data.productAttributes.length, 2);
  assert.ok(db.calls.some(({ sql }) => /FROM prod_inst_attr /.test(sql)));
  assert.equal(db.calls.some(({ sql }) => /FROM (?:prod_offer_inst|prod_offer_inst_rel_z|offer_ces) /.test(sql)), false);
  const skipped = result.steps.filter((step) => step.code === 'ARCHIVE_DEADLINE');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].elapsedMs, undefined);
});

test('spec archive reports the specific relation left incomplete at the cumulative row cap', async () => {
  const tables = graphTables();
  tables.offer_obj_rel = Array.from({ length: 5200 }, (_, index) => ({ offer_obj_rel_id: String(index + 1), offer_id: '801', obj_type: '10', obj_id: String(index + 1) }));
  const db = fixture(tables);
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.status, 'partial');
  assert.equal(result.truncated, true);
  assert.equal(result.archiveCoverage.readRows, 5000);
  assert.ok(result.data.offerObjectSpecRelations.length > 4500);
  assert.ok(result.archiveCoverage.limitReasons.some((reason) => /销售品规格对象关系.*累计读取/.test(reason)));
  const last = db.calls.filter((call) => /FROM offer_obj_rel /.test(call.sql)).at(-1);
  assert.ok(Number(last.sql.match(/LIMIT (\d+)$/)[1]) < 500);
});

test('external cancellation aborts both concurrent mirror reads and never returns stale partial data', async () => {
  const db = fixture(graphTables()); const query = db.query; const controller = new AbortController();
  let mirrorCalls = 0;
  db.query = (...args) => {
    if (!/FROM prod_offer_inst_rel_z /.test(args[2])) return query(...args);
    return new Promise((_resolve, reject) => {
      const signal = args[4].signal;
      assert.equal(signal, controller.signal);
      signal.addEventListener('abort', () => reject(Object.assign(new Error('查询已取消'), { code: 'QUERY_CANCELLED' })), { once: true });
      if (++mirrorCalls === 2) controller.abort();
    });
  };
  await assert.rejects(queryProductInstance(db, ROOT, { ...options, signal: controller.signal }), { code: 'QUERY_CANCELLED' });
  assert.equal(mirrorCalls, 2);
});

test('Voyage batches independent reads up to four at a time without changing completed data', async () => {
  const tables = graphTables();
  tables.prod_inst[0].product_id = '1001';
  tables.product = [{ prod_id: '1001' }];
  const reference = await queryProductInstance(fixture(tables), ROOT, options);
  const db = fixture(tables);
  const original = db.query;
  let active = 0;
  let highWater = 0;
  const started = [];
  db.query = async (...args) => {
    active++;
    const table = args[2].match(/FROM (\w+)/)[1];
    started.push(table);
    highWater = Math.max(highWater, active);
    try {
      await new Promise(resolve => setImmediate(resolve));
      return await original(...args);
    } finally { active--; }
  };
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(highWater, 4);
  assert.deepEqual(started.slice(0, 5), ['prod_inst', 'prod_inst_rel', 'prod_inst_attr', 'prod_inst_acct', 'offer_prod_inst_rel']);
  assert.deepEqual(result.data, reference.data);
  assert.deepEqual(result.archiveCoverage, reference.archiveCoverage);
  assert.equal(result.status, reference.status);
});

test('Voyage reserves rows before concurrent reads and serializes the final lookahead at the 5000 row limit', async () => {
  const tables = graphTables();
  // Several independent tables compete for the remaining budget.
  tables.prod_offer_member_inst = Array.from({ length: 6000 }, (_, i) => ({ member_inst_id: String(i + 1), prod_offer_inst_id: '701', his_id: '1' }));
  tables.vpn_phs2cdma = Array.from({ length: 6000 }, (_, i) => ({ prod_offer_inst_id: '701', instance_id: String(i + 1), his_id: '1' }));
  const db = fixture(tables);
  const original = db.query;
  let pending = 0;
  let fetched = 0;
  let lookaheads = 0;
  db.query = async (...args) => {
    const limit = Number(args[2].match(/LIMIT (\d+)$/)[1]);
    const currentWindow = pending + limit;
    assert.ok(fetched + currentWindow <= 5001, 'admitted pages stay within 5000 rows plus at most one final probe');
    if (fetched + currentWindow === 5001) { assert.equal(pending, 0); lookaheads++; }
    pending += limit;
    try {
      await new Promise(resolve => setImmediate(resolve));
      const rows = await original(...args);
      fetched += rows.length;
      return rows;
    } finally { pending -= limit; }
  };
  const result = await queryProductInstance(db, ROOT, options);
  assert.equal(result.archiveCoverage.readRows, 5000);
  assert.equal(fetched, 5001);
  assert.equal(lookaheads, 1);
  assert.equal(result.truncated, true);
  assert.ok(result.archiveCoverage.limitReasons.some(reason => reason.includes('累计读取达到 5000')));
});

test('archive wording repair memo is exact, bounded and passed only for the current query', () => {
  const { repairBusinessText } = require('../../server/encoding');
  const iconv = require('iconv-lite');
  const malformed = iconv.decode(Buffer.from('中文档案', 'utf8'), 'gb18030');
  const input = [{ offer_name: malformed }, { offer_name: malformed }, { offer_name: '班车' }];
  const memo = new Map();
  assert.deepEqual(repairBusinessText(input, memo), repairBusinessText(input));
  assert.deepEqual(input[0], { offer_name: malformed }, 'original query row was not mutated');
  assert.equal(memo.get(malformed), '中文档案');
  repairBusinessText(Array.from({ length: 1100 }, (_, i) => ({ offer_name: '字' + i })), memo);
  assert.equal(memo.size, 1024);
});

test('Voyage cancellation prevents follow-on pages and later groups from reaching the backend', async () => {
  const db = fixture(graphTables());
  const query = db.query;
  const controller = new AbortController();
  let waiting = 0;
  db.query = (...args) => {
    if (/FROM prod_inst /.test(args[2]) && !waiting) return query(...args);
    assert.match(args[2], /FROM (prod_inst_rel|prod_inst_attr|prod_inst_acct|offer_prod_inst_rel) /);
    const signal = args[4].signal;
    assert.equal(signal, controller.signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('查询已取消'), { code: 'QUERY_CANCELLED' })), { once: true });
      if (++waiting === 4) controller.abort();
    });
  };
  await assert.rejects(queryProductInstance(db, ROOT, { ...options, signal: controller.signal }), { code: 'QUERY_CANCELLED' });
  assert.equal(waiting, 4);
});

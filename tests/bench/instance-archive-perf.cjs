'use strict';
// Synthetic, equal inputs: compare the previous and current archive code with controlled latency.
// Usage: NODE_PATH=... node tests/bench/instance-archive-perf.cjs /path/to/baseline/server/phone-query.js
const assert = require('node:assert/strict');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const target = process.argv[2];
if (!target) throw Error('Pass the baseline phone-query.js path');
const baseline = require(path.resolve(target)).queryProductInstance;
const current = require('../../server/phone-query').queryProductInstance;
const parseBefore = require(path.join(path.dirname(path.resolve(target)), 'voyage')).parseVoyageJson;
const parseAfter = require('../../server/voyage').parseVoyageJson;
const opts = { source: 'voyage', schema: 'bill_inmemory' };
const root = '900001';
const label = '融合通信住宅宽带基础产品长期有效优惠标准资费'.repeat(3);
const seq = (n, fn) => Array.from({ length: n }, (_, i) => fn(String(i + 1)));
const tables = {
  prod_inst: [
    { prod_inst_id: root, product_id: '901', acc_nbr: '12345678', owner_cust_id: '501', his_id: '1' },
    { prod_inst_id: '902001', product_id: '902', his_id: '1' },
  ],
  prod_inst_rel: [{ prod_inst_rel_id: '1', prod_inst_a_id: root, prod_inst_z_id: '902001', his_id: '1' }],
  prod_inst_attr: seq(200, id => ({ prod_inst_attr_id: id, prod_inst_id: root, his_id: '1', alias_name: label })),
  prod_inst_acct: [{ prod_inst_acct_id: '1', prod_inst_id: root, account_id: '601', his_id: '1' }],
  account: [{ account_id: '601', cust_id: '501', his_id: '1' }],
  offer_prod_inst_rel: [{ offer_prod_inst_rel_id: '1', prod_inst_id: root, prod_offer_inst_id: '701', his_id: '1' }],
  prod_offer_inst: [{ prod_offer_inst_id: '701', prod_offer_id: '801', his_id: '1' }, { prod_offer_inst_id: '702', prod_offer_id: '802', his_id: '1' }],
  prod_offer_inst_rel: [{ prod_offer_inst_rel_id: '1', rela_prod_offer_inst_id: '701', related_prod_offer_inst_id: '702', his_id: '1' }],
  prod_offer_inst_rel_z: [{ prod_offer_inst_rel_id: '1', rela_prod_offer_inst_id: '701', related_prod_offer_inst_id: '702', his_id: '1' }],
  prod_offer_inst_attr: seq(180, id => ({ prod_offer_inst_attr_id: id, prod_offer_inst_id: '701', his_id: '1', offer_name: label })),
  payment_plan: [{ payment_plan: '201', account_id: '601', payment_account: 'test-account', his_id: '1' }],
  product: ['901','902'].map(prod_id => ({ prod_id, prod_name: label })),
  offer_ces: ['801','802'].map(offer_id => ({ offer_id, offer_name: label })),
  offer_prod_rel: seq(505, id => ({ offer_prod_rel_id: id, offer_id: '801', prod_id: '901', prod_name: label })),
  offer_rel: seq(540, id => ({ offer_rel_id: id, a_offer_id: '801', z_offer_id: '802', offer_desc: label })),
};
function fixture(latency) {
  let active = 0; let peak = 0; let calls = 0; let rawRows = 0;
  return {
    stats: () => ({ calls, peak, rawRows }),
    async query(_source, _database, sql, values, { signal }) {
      calls++;
      active++;
      peak = Math.max(peak, active);
      try {
        if (latency) await delay(latency, undefined, { signal });
        const [, table, where, order, limit] = sql.match(/^SELECT \* FROM (\w+) WHERE (.+) ORDER BY (.+) LIMIT (\d+)$/);
        let used = 0;
        const match = where.split(/\) AND \(| AND \w+ > \?$/)[0];
        const filters = [...match.matchAll(/(\w+) (?:IN \(([^)]+)\)|= (\?))/g)].map(([, field, ins, eq]) => {
          const count = (ins || eq).split('?').length - 1;
          const ids = new Set(values.slice(used, used += count).map(String));
          return row => ids.has(String(row[field]));
        });
        // All generated tables are pre-sorted by unique primary key and have one version.
        const key = order.split(',')[0];
        const cursor = values[used];
        const rows = (tables[table] || []).filter(row => filters.some(filter => filter(row)) &&
          (cursor == null || Number(row[key]) > Number(cursor))).slice(0, Number(limit));
        rawRows += rows.length;
        return rows;
      } finally { active--; }
    },
  };
}
async function sample(fn, ms) {
  const db = fixture(ms);
  const start = performance.now();
  const result = await fn(db, root, opts);
  return { elapsed: performance.now() - start, ...db.stats(), result: {
    data: result.data, status: result.status, truncated: result.truncated, coverage: result.archiveCoverage,
  } };
}
const median = items => [...items].sort((a,b) => a-b)[Math.floor(items.length/2)];
(async () => {
  await sample(baseline, 0);
  await sample(current, 0);
  for (const [latency, repetitions] of [[35, 5], [0, 19]]) {
    const before = [], after = [];
    for (let n = 0; n < repetitions; n++) {
      const pair = n%2 ? [await sample(current, latency), await sample(baseline, latency)].reverse()
        : [await sample(baseline, latency), await sample(current, latency)];
      assert.deepEqual(pair[1].result, pair[0].result, 'same archive rows, coverage and output');
      assert.equal(pair[1].result.status, 'complete');
      assert.equal(pair[1].calls, pair[0].calls, 'same number of database requests');
      assert.equal(pair[1].rawRows, pair[0].rawRows, 'same number of raw rows read');
      before.push(pair[0]); after.push(pair[1]);
    }
    const a = median(before.map(s => s.elapsed)), b = median(after.map(s => s.elapsed));
    console.log(JSON.stringify({ latencyMs: latency, repetitions, calls: after[0].calls, rawRows: after[0].rawRows,
      peakBefore: before[0].peak, peakAfter: after[0].peak, beforeMs: +a.toFixed(2), afterMs: +b.toFixed(2), speedup: +(a/b).toFixed(2) }));
  }
  for (const [shape, rows] of [
    ['safe', seq(500, id => `[${id},${JSON.stringify(label.repeat(5))},true]`)],
    ['mixed', seq(500, id => `[${9007199254740992n + BigInt(id)},${JSON.stringify(label.repeat(5) + ' "10000000000000000" ' + String.fromCharCode(92))},12.5e2]`)],
  ]) {
    const data = '{"code":0,"data":[{"columns":["id","label","value"],"rows":[' + rows.join(',') + ']}]}';
    assert.deepEqual(parseBefore(data), parseAfter(data));
    const timing = fn => { const t = performance.now(); fn(data); return performance.now()-t; };
    const before = [], after = [];
    for (let i = 0; i < 25; i++) {
      if (i % 2) { after.push(timing(parseAfter)); before.push(timing(parseBefore)); }
      else { before.push(timing(parseBefore)); after.push(timing(parseAfter)); }
    }
    const a = median(before), b = median(after);
    console.log(JSON.stringify({ parser: shape, bytes: Buffer.byteLength(data), rows: rows.length,
      beforeMs: +a.toFixed(3), afterMs: +b.toFixed(3), speedup: +(a/b).toFixed(2) }));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

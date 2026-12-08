const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const moduleCode = (src) => 'data:text/javascript;base64,' + Buffer.from(src).toString('base64');
const url = moduleCode(fs.readFileSync(path.join(__dirname,'../../shared/ui.js'),'utf8'));

test('cached date formatting preserves both precision modes, UTC+8 annotation and invalid inputs', async () => {
  const { formatDate } = await import(url);
  for (const data of [
    [null, {}, '—'], ['', {}, '—'], [0, {}, '—'], ['bad-date', {}, 'bad-date'],
    ['2026-01-01T16:00:00.123Z', {}, '2026-01-02 00:00:00'],
    ['2026-01-01T16:00:00.123Z', {milliseconds:true,withZone:true}, '2026-01-02 00:00:00.123 +08:00'],
    ['2026-12-31T16:00:00.005Z', {withZone:true}, '2027-01-01 00:00:00 +08:00'],
    ['2026-12-31T16:00:00.005Z', {milliseconds:true}, '2027-01-01 00:00:00.005'],
  ]) assert.equal(formatDate(data[0],data[1]),data[2]);
});

test('formatting a batch constructs at most two Intl formatters', () => {
  const report = execFileSync(process.execPath, ['--input-type=module','-e', `
    const C = Intl.DateTimeFormat; let n = 0;
    Intl.DateTimeFormat = class extends C { constructor(...args) { super(...args); n++; } };
    const {formatDate}=await import(${JSON.stringify(url)});
    for(let i=0;i<100;i++)formatDate(new Date(1770000000000+i*123).toISOString(), {milliseconds:Boolean(i%2),withZone:Boolean(i%3)});
    console.log(n);
  `], {encoding:'utf8'});
  assert.equal(Number(report),2);
});

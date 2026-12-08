'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RedisSocket, encodeCommand } = require('../../server/redis-archive');

// In-memory normal driver events, not a live Redis connection. No data is written to a network.
function client() {
  const c = new RedisSocket({timeoutMs:1000});
  c.socket = {write() {}, destroy() {}};
  return c;
}
function send(c, frame, step) {
  for (let i = 0; i < frame.length; i += step) c.onData(frame.subarray(i, i + step));
}
test('RESP bulk data is binary and stable across boundaries inside the header, body and CRLF', async () => {
  const raw = Buffer.from([0, 13, 10, 0xff, 0xf0, 0x2a, 0x24, 0x20]);
  const frame = Buffer.concat([Buffer.from('$' + raw.length + '\r\n'), raw, Buffer.from('\r\n')]);
  for (let step=1; step<=frame.length; step++) {
    const c=client(), received=c.command(['GET','fixture']);
    send(c,frame,step);assert.deepEqual(await received,raw);
  }
});
test('coalesced and fragmented replies keep FIFO ordering, nil values, errors and nested data', async () => {
  const c=client(), results=Promise.allSettled(Array.from({length:6},()=>c.command(['PING'])));
  const nested=encodeCommand([Buffer.from('node-a'),Buffer.from([0xfe,0,0x24])]);
  const bytes = Buffer.concat([Buffer.from('+OK\r\n$0\r\n\r\n$-1\r\n-ERR fixture\r\n*2\r\n:12\r\n'),nested,Buffer.from(':55\r\n')]);
  send(c,bytes,3);
  const r=await results;
  assert.equal(r[0].value,'OK');assert.deepEqual(r[1].value,Buffer.alloc(0));assert.equal(r[2].value,null);
  assert.equal(r[3].reason.code,'REDIS_COMMAND_FAILED');assert.deepEqual(r[4].value,[12,[Buffer.from('node-a'),Buffer.from([0xfe,0,0x24])]]);
  assert.equal(r[5].value,55);
});
test('later frame growth never recycles held bulk values, even if a following reply starts on its previous slab', async () => {
  const c=client(), a=c.command(['GET','a']), b=c.command(['GET','b']), payload=Buffer.alloc(1024*1024,0xf1);
  c.onData(Buffer.from('$4\r\nAB'));c.onData(Buffer.from('CD\r\n$'));const kept=await a;
  c.onData(Buffer.from(String(payload.length)+'\r\n'));send(c,payload,257);c.onData(Buffer.from('\r\n'));
  assert.ok((await b).equals(payload));assert.equal(kept.toString(),'ABCD');
  const again=c.command(['PING']);c.onData(Buffer.from('+PONG\r\n'));assert.equal(await again,'PONG');assert.equal(kept.toString(),'ABCD');
});
test('disconnect rejects every waiting command and drops the incomplete response', async () => {
  const c=client(), results=Promise.allSettled([c.command(['GET','a']),c.command(['PING'])]);
  send(c,Buffer.from('$35232\r\nexample'),3);const cause=Object.assign(new Error('offline fixture closed'),{code:'CLOSED'});
  c.failPending(cause);assert.deepEqual((await results).map(result=>result.reason),[cause,cause]);assert.equal(c.receive,null);
});
test('fragmented top-level binary reply copies at most four payloads, independent of timing', async () => {
  const n=256*1024, payload=Buffer.alloc(n,0x5a), c=client(), pending=c.command(['GET','fixture']);
  const wire=Buffer.concat([Buffer.from('$'+n+'\r\n'),payload,Buffer.from('\r\n')]);
  // Count receiver-owned copies only during synchronous onData. No other test executes in this process here.
  const concat=Buffer.concat, copy=Buffer.prototype.copy;let bytes=0;
  try {
    Buffer.concat=function(arr,...args){bytes+=arr.reduce((total,b)=>total+b.length,0);return concat.call(this,arr,...args);};
    Buffer.prototype.copy=function(...args){const copied=copy.apply(this,args);bytes+=copied;return copied;};
    send(c,wire,1024);
  } finally {Buffer.concat=concat;Buffer.prototype.copy=copy;}
  assert.deepEqual(await pending,payload);
  assert.ok(bytes<=4*wire.length,'fragmented receiver copied '+bytes+' for '+wire.length+' wire bytes');
});

const assert=require('node:assert/strict');
const test=require('node:test');
const {PassThrough,Writable}=require('node:stream');
const {relayCommandDownload}=require('../../server/download-relay');
function fixture({wait=false}={}) {
  const remote=new PassThrough({autoDestroy:false,emitClose:false});
  remote.stderr=new PassThrough();
  const chunks=[], replies=[];
  const pending=[];
  const client=new Writable({highWaterMark:1,write(chunk,_enc,next){
    chunks.push(chunk);
    if(wait)pending.push(next);else next();
  }});
  const run=relayCommandDownload(remote,client,{
    begin(){replies.push(200);client.headersSent=true},
    fail(detail,code){replies.push({detail,code});client.end()},
  });
  return {remote,client,chunks,replies,run,finishWrite:()=>pending.shift()?.()};
}
test('backpressure pauses SSH reads, success waits for command exit and output drain',async()=>{
  const d=fixture({wait:true});
  const block=Buffer.alloc(64 * 1024);
  d.remote.write(block);
  d.remote.write(block);
  d.remote.end(block);
  await new Promise(setImmediate);
  assert.equal(d.remote.isPaused(),true);
  d.remote.emit('close',0);
  assert.equal(d.client.writableEnded,false);
  for(let i=0;i<3;i++){d.finishWrite();await new Promise(setImmediate);}
  await d.run;
  assert.deepEqual(d.replies,[200]);
  assert.equal(Buffer.concat(d.chunks).length,3 * block.length);
  assert.equal(d.client.writableEnded,true);
});
test('zero-byte successful download differs from command failure; diagnostic text is bounded',async()=>{
  const empty=fixture();
  empty.remote.end();empty.remote.emit('close',0);
  await empty.run;
  assert.deepEqual(empty.replies,[200]);
  const bad=fixture();
  bad.remote.stderr.write(Buffer.alloc(20000,'x'));
  bad.remote.end();bad.remote.emit('close',1);
  await bad.run;
  assert.equal(bad.replies[0].detail.length,8192);
  assert.equal(bad.replies[0].code,1);
});
test('client cancellation destroys the remote channel without waiting for a close callback',async()=>{
  const d=fixture();
  d.client.destroy();
  await d.run;
  assert.equal(d.remote.destroyed,true);
  assert.deepEqual(d.replies,[]);
});

const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable, PassThrough } = require('node:stream');
const test = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const sftp = require('../../server/sftp');
const ssh = require('../../server/ssh');
const { createServer } = require('../../server/server');

test('SFTP download sends one response, cleans up on browser abort and never replays a partial stream', async t => {
  const before = Object.getOwnPropertyDescriptor(ssh,'conn');
  Object.defineProperty(ssh,'conn',{configurable:true,get:()=>({})});
  t.after(()=>Object.defineProperty(ssh,'conn',before));
  let stream, calls = 0;
  const channel = {
    stat(_file, cb){ cb(null,{ isFile:()=>true, size:4 }); },
    createReadStream(){ return stream; }
  };
  t.mock.method(sftp,'withSftp',async (op,options)=>{
    calls++;
    assert.equal(options.retry,false);
    return op(channel);
  });
  const server = createServer({token:'fixture'});
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const url='http://127.0.0.1:'+server.address().port+'/api/sftp/download?path=%2Ftest.bin';
  stream=Readable.from([Buffer.from('test')]);
  const full=await fetch(url,{headers:{'x-workbench-token':'fixture'}});
  assert.equal(full.status,200);
  assert.equal(full.headers.get('content-length'),'4');
  assert.equal(await full.text(),'test');
  assert.equal(calls,1);

  stream=new PassThrough();
  const cancelled=stream;
  const closed=new Promise(r=>cancelled.once('close',r));
  await new Promise((resolve,reject)=>{
    const client=http.get(url,{headers:{'x-workbench-token':'fixture'}}, res=>{
      res.once('data',b=>{assert.equal(b.toString(),'te');client.destroy();resolve()});
      res.on('error',()=>{});
    });
    client.once('error',reject);
    setImmediate(()=>cancelled.write('te'));
  });
  await Promise.race([closed,wait(1500).then(()=>{throw Error('remote stream not closed')})]);
  assert.equal(cancelled.destroyed,true);
  assert.equal(calls,2);
});

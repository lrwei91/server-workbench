'use strict';
// Offline exclusively: modules receive local stubs; no SSH server, HTTP listener or config file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
function isolated(name, stubs) {
  const filename = path.join(__dirname, '../../server', name + '.js');
  const m = new Module(filename, module); m.filename = filename;
  m.require = (k) => Object.hasOwn(stubs, k) ? stubs[k] : require(k);
  m._compile(fs.readFileSync(filename, 'utf8'), filename); return m.exports;
}
const tick = () => new Promise(r => setImmediate(r));
function channel(fields={}) { return Object.assign(new EventEmitter(), { closed:0, destroy() { this.closed++; this.emit('close'); } }, fields); }
function files(ssh, config={}) { return isolated('sftp',{'./ssh':ssh,'./config-loader':{ssh:{timeoutMs:500,...config}}}); }

test('48 cold SFTP readers share one channel; reconnect and obsolete late callback cannot cross sessions',async()=>{
  let opens=0, cb;const a=channel(), b=channel(), stale=channel();
  const ssh={conn:Object.assign(new EventEmitter(),{sftp(f){opens++; cb=f;}})};
  const sftp=files(ssh);const group=Array.from({length:48},()=>sftp.getSftp());
  cb(null,a);assert.equal(opens,1);assert((await Promise.all(group)).every(c=>c===a));
  a.emit('close');const old=sftp.getSftp(); const late=cb;
  ssh.conn={sftp(f){queueMicrotask(()=>f(null,b))}};
  assert.equal(await sftp.getSftp(), b);late(null,stale);await assert.rejects(old,/已变更/);assert.equal(stale.closed,1);
  assert.equal(await sftp.getSftp(), b);
});
test('non-directory and permissions do not discard the shared SFTP channel; writes never retry',async()=>{
  let opens=0, writeOps=0;
  const a=channel({stat(_p,cb){cb(null,{isDirectory:()=>false})},mkdir(_p,_o,cb){writeOps++;cb(Object.assign(Error('denied'),{code:3}))}});
  const sftp=files({conn:{sftp(cb){opens++;cb(null,a)}}});
  await assert.rejects(sftp.sftpList('/test'),/不是文件夹/);await assert.rejects(sftp.sftpMkdir('/test'),/denied/);
  assert.equal(await sftp.getSftp(),a);assert.equal(opens,1);assert.equal(writeOps,1);
});
test('a dropped transport is retired, and the same session retries an idempotent read once',async()=>{
  const cs=[channel({stat(_p,f){f(Object.assign(Error('closed'),{code:7}))}}),channel({stat(_p,f){f(null,'ok')}})];let n=0;
  const sftp=files({conn:{sftp(f){f(null,cs[n++])}}});
  assert.equal(await sftp.sftpStat('/a'),'ok');assert.equal(n,2);assert.equal(cs[0].closed,1);
});
test('SFTP previews distinguish empty, exact limit, split overflow and premature close; EOF does not wait for handle close',async()=>{
  let file;const sftp=files({conn:{sftp(cb){cb(null,channel({createReadStream(_p,{start,end}){
    assert.equal(start,0);assert.equal(end,1024);const r=new PassThrough({emitClose:false});
    queueMicrotask(()=>{ if(file===null) {r.emit('close');return;} for (const part of file) r.write(part);r.end(); });return r;
  }}));}}});
  for(const [parts,expected,truncated] of [[[],0,false],[[Buffer.alloc(1024,97)],1024,false],[[Buffer.alloc(1024,97),Buffer.from('b')],1024,true],[[Buffer.alloc(2000,97)],1024,true]]){
    file=parts; const got=await sftp.sftpPreview('/file',1024);assert.equal(got.truncated,truncated);assert.equal(got.bytes,expected);assert.equal(got.text,'a'.repeat(expected));
  }
  file=null;await assert.rejects(sftp.sftpPreview('/file',1024),/文件结束前中断/);
});
test('stalled preview closes only its own handle, leaving an unrelated healthy channel usable',async()=>{
  const hanging=new PassThrough();let opens=0;
  const a=channel({createReadStream:()=>hanging,stat(_p,cb){cb(null,'still live')}});
  const sftp=files({conn:{sftp(cb){opens++;cb(null,a)}}},{execTimeoutMs:15});
  await assert.rejects(sftp.sftpPreview('/file',1024),/预览超时/);
  assert.equal(hanging.destroyed,true);assert.equal(a.closed,0);assert.equal(await sftp.sftpStat('/other'),'still live');assert.equal(opens,1);
});
test('a late SFTP handshake after timeout cannot replace the new successful channel',async()=>{
  const expired=channel(),good=channel();let late,opens=0;
  const sftp=files({conn:{sftp(cb){if(++opens===1) late=cb; else cb(null,good)}}},{timeoutMs:10});
  assert.equal(await sftp.getSftp(),good);late(null,expired);
  assert.equal(expired.closed,1);assert.equal(await sftp.getSftp(),good);assert.equal(opens,2);
});
test('list parser preserves names with spaces, wide characters, trailing slashes, types, root and final line without newline',async()=>{
  const names = ['Found 3 items','-rw-r--r--  1 u g 13 2026-01-02 10:36 /apps/daily/bill 明细','drwxr-xr-x  - u g 0 2026-01-01 09:16 /','drwxr-xr-x  - u g 0 2026-01-01 09:16 /apps/logs///'];
  let out=names.join('\n');const stubs={'./ssh':{execCommand:async()=>({code:0,stdout:out})},'./config-loader':{}};
  const hdfs=isolated('hdfs',stubs),hbase=isolated('hbase',stubs);
  const result=await hdfs.hdfsList('/');assert.deepEqual(result.map(r=>r.name),['/','logs','bill 明细']);assert.equal(result[1].path,'/apps/logs///');assert.equal(result[2].size,13);
  out=['Version 42','Took 1.2 seconds','TABLE','a','', ' b ', '2 row(s)', 'unused'].join('\r\n');
  assert.deepEqual((await hbase.hbaseList('/ns')).items.map(x=>x.name),['a','b']);
});
function client(send) {
  let destroyed=0, cancels=0;
  const ssh={conn:{}},sock={destroy(){destroyed++}};
  const http={Agent:class {},request(_o,cb){const req=new EventEmitter();req.write=()=>{};req.end=()=>queueMicrotask(()=>send(cb));req.destroy=()=>{};return req;}};
  const {BigdataClientManager}=isolated('bigdata-client',{'http':http,'./ssh':ssh,'./config-loader':{bigdataClient:{defaultMode:'client',timeoutMs:2000}}});
  const manager=new BigdataClientManager({ssh});manager.connectedSsh=ssh.conn;manager.openTunnel=async()=>({channel:sock,transport:'direct'});
  manager.cancelRemote=async()=>{cancels++};return {manager,get destroyed(){return destroyed},get cancels(){return cancels}};
}
test('interrupted response rejects immediately, clears inflight and destroys tunnel; disconnect cannot leave a silent HTTP promise pending',async()=>{
  let started;const remote=new PassThrough();remote.statusCode=200;const c=client(cb=>{started=true;cb(remote)});
  const req=c.manager.hdfsList('/');await tick();assert(started);remote.write('{');remote.emit('aborted');remote.emit('error',Error('closed'));
  await assert.rejects(req,/响应中断/);assert.equal(c.manager.inflight.size,0);assert.equal(c.destroyed,1);
  const silent=client(()=>{});const pending=silent.manager.hbaseList('/');await tick();silent.manager.disconnect();
  await assert.rejects(pending,{code:'QUERY_CANCELLED'});assert.equal(silent.manager.inflight.size,0);assert.equal(silent.destroyed,1);assert.equal(silent.cancels,1);
});
test('HDFS download errors retain only the 64 KiB diagnostic prefix, and a successful download waits for writable completion',async()=>{
  const remote=new PassThrough();remote.statusCode=503;const c=client(cb=>{cb(remote);remote.end(Buffer.alloc(256*1024,97));});
  await assert.rejects(c.manager.pipeHdfsDownload('/file',{}),e=>e.status===503&&e.message.length===64*1024+1&&e.message.endsWith('…'));
  assert.equal(c.destroyed,1);
  const ok=new PassThrough();ok.statusCode=200;ok.headers={};const d=client(cb=>{cb(ok);ok.end(Buffer.from('abcdef'));});
  let final,done=false;const output=[];const dst=new Writable({write(chunk,_enc,cb){output.push(chunk);cb()},final(cb){final=cb}});dst.writeHead=()=>{};
  const ac=new AbortController();dst.once('close',()=>ac.abort());const result=d.manager.pipeHdfsDownload('/file',dst,{signal:ac.signal}).then(()=>{done=true});
  await tick();assert.equal(done,false);assert.equal(d.manager.inflight.size,1);final();await result;
  assert.equal(Buffer.concat(output).toString(),'abcdef');assert.equal(d.manager.inflight.size,0);assert.equal(d.cancels,0);
});

test('HDFS first listing does not issue an extra JVM command or retry timeout/missing paths', async () => {
  const calls = [];
  let response = { stdout: '', stderr: 'No such file or directory', code: 1 };
  const hdfs = isolated('hdfs', {'./ssh':{execCommand:async (...args)=>{calls.push(args);return response;}},
    './config-loader':{ hdfsTimeoutMs:1200 }});
  const abort = new AbortController();
  await assert.rejects(hdfs.hdfsList('/missing', {signal:abort.signal}), /不存在/);
  response = { stdout:'', stderr:'', code:124, timedOut:true };
  await assert.rejects(hdfs.hdfsList('/slow', {signal:abort.signal}), /超时/);
  assert.deepEqual(calls.map(([command,timeout,{signal}])=>[command,timeout,signal]), [
    ["hadoop fs -ls '/missing'",1200,abort.signal],["hadoop fs -ls '/slow'",1200,abort.signal]
  ]);
});

test('SSH read cancellation handles pending and opened channels and safely decodes split UTF-8', async () => {
  let client, pending;
  class Client extends EventEmitter {
    constructor() { super(); client=this; }
    connect() { queueMicrotask(()=>this.emit('ready')); }
    end() {}
    exec(command, cb) { if(command!=='echo $HOME') pending=cb; }
  }
  const ssh = isolated('ssh', {ssh2:{Client},'./config-loader':{ssh:{timeoutMs:1000, execTimeoutMs:1000, execMaxTimeoutMs:2000}}});
  await ssh.connect({host:'fixture',username:'demo'});
  const makeChannel=()=>Object.assign(new EventEmitter(),{closed:0,close(){this.closed++; this.emit('close',0);}});
  const a=new AbortController(), first=ssh.execCommand('read fixture',1500,{signal:a.signal});
  a.abort(); await assert.rejects(first,{code:'QUERY_CANCELLED'});
  const late=makeChannel(); pending(null,late); assert.equal(late.closed,1);
  const b=new AbortController(), second=ssh.execCommand('read fixture',1500,{signal:b.signal});
  const open=makeChannel(); pending(null,open); b.abort();
  await assert.rejects(second,{code:'QUERY_CANCELLED'});assert.equal(open.closed,1);
  const third=ssh.execCommand('read fixture',1500);
  const text=makeChannel(), bytes=Buffer.from('账单');
  pending(null,text); text.emit('data',bytes.subarray(0,2)); text.emit('data',bytes.subarray(2)); text.emit('close',0);
  assert.equal((await third).stdout,'账单');
  assert.equal(client.listenerCount('error'),2,'commands must not add connection-level listeners');
  ssh.disconnect();
});

test('HDFS preview uses byte limits without replacement glyphs and detects an upstream missing file', async () => {
  let response={code:0,stdout:'账单',stderr:''};
  const adapter=isolated('hdfs',{'./ssh':{execCommand:async()=>response},'./config-loader':{}});
  const data=await adapter.hdfsPreview('/fixture.txt',4);
  assert.equal(data.text,'账');assert.equal(data.truncated,true);
  response={code:0,stdout:'',stderr:'cat: No such file or directory'};
  await assert.rejects(adapter.hdfsPreview('/missing',4),/不存在/);
  response={code:0,stdout:'',stderr:''};
  assert.equal((await adapter.hdfsPreview('/empty',4)).text,'');
});

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDatabaseManager } = require('../../server/database');
function pending() { let resolve,reject; const promise = new Promise((r,j)=>{resolve=r;reject=j}); return { promise, resolve, reject }; }
function rig() {
  const pools=[];
  const mysql={createPool(options) {
    const step=pending();
    const pool={options,step,closed:false,async query(){return step.promise},async end(){this.closed=true}};
    pools.push(pool);return pool;
  }};
  return {pools, manager:createDatabaseManager(mysql)};
}
const cfg=(host,port=3606)=>({host,username:'local-fixture',password:'not-a-secret',port});
const queryTurn=()=>new Promise(resolve=>setImmediate(resolve));

test('new source is validated without interrupting the current source, and failed candidates are retired',async()=>{
  const {manager,pools}=rig();
  const first=manager.connect('doris',cfg('stable'));
  pools[0].step.resolve();
  await first;
  await assert.rejects(manager.connect('doris',cfg('invalid',70000)),/端口/);
  assert.equal(manager.status().doris.config.host,'stable');
  const attempt=manager.connect('doris',cfg('candidate'));
  assert.equal(manager.status().doris.config.host,'stable');
  pools[1].step.reject(new Error('socket offline'));
  await assert.rejects(attempt,/socket offline/);
  assert.equal(pools[1].closed,true);
  assert.equal(pools[0].closed,false);
  assert.equal(manager.status().doris.config.host,'stable');
  await manager.closeAll();
  assert.equal(pools[0].closed,true);
});

test('explicit disconnect invalidates an in-flight connection and prevents a late callback from reconnecting',async()=>{
  const {manager,pools}=rig();
  const attempt=manager.connect('doris',cfg('pending'));
  await manager.disconnect('doris');
  pools[0].step.resolve();
  await assert.rejects(attempt,/已过期/);
  assert.equal(manager.status().doris.connected,false);
  assert.equal(pools[0].closed,true);
});

test('UDAL starts both predefined schema probes concurrently and awaits all before cleanup',async()=>{
  const {manager,pools}=rig();
  let started=0;
  const original=manager.mysql.createPool;
  manager.mysql.createPool=options=>{
    const pool=original(options), query=pool.query;
    pool.query=function(){started++;return query.call(this)};
    return pool;
  };
  const attempt=manager.connect('udal',cfg('parallel'));
  await queryTurn();
  assert.equal(pools.length,2);
  assert.equal(started,2);
  pools[0].step.reject(new Error('schema unavailable'));
  await queryTurn();
  assert.equal(pools.some(p=>p.closed),false);
  pools[1].step.resolve();
  await assert.rejects(attempt,/schema unavailable/);
  assert.equal(pools.every(p=>p.closed),true);
});

test('a request that was cancelled before starting MySQL SQL returns the idle connection to its pool',async()=>{
  let released=0,destroyed=0,performed=0;
  const pool={async query(){},async end(){},async getConnection(){return {
    async query(){performed++;return [[]]},
    release(){released++},
    destroy(){destroyed++},
  }}};
  const manager=createDatabaseManager({createPool:()=>pool});
  await manager.connect('doris',cfg('fixture'));
  const controller=new AbortController();
  const request=manager.query('doris','','SELECT 1',[],{signal:controller.signal});
  controller.abort();
  await assert.rejects(request,/取消/);
  assert.deepEqual({released,destroyed,performed},{released:1,destroyed:0,performed:0});
  await manager.closeAll();
});

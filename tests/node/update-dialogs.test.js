'use strict';
// Electron/updater boundaries are fakes. No feed, installer, real app profile or OS UI is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { configureUpdates } = require('../../desktop/updates.cjs');
const { createUpdateProgressWindow, progressState } = require('../../desktop/update-progress-window.cjs');

function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve = a; reject = b; }); return {promise, resolve, reject}; }
const tick = () => new Promise(r => setImmediate(r));
function flow(opt = {}) {
  const updater = new EventEmitter(),calls = [];
  const record = (name) => (...args) => { calls.push([name, ...args]); };
  updater.checkForUpdates = async () => { calls.push(['check']); return {isUpdateAvailable:true, updateInfo:{version:'1.2.3',releaseNotes:'<b>example</b>'}}; };
  updater.downloadUpdate = async (token) => { calls.push(['download',token]); };
  const ctrl = configureUpdates({updater, packaged:true,
    confirm:async (title, _message, action) => { calls.push(['prompt',title,action]);return true; },
    notify:async (title) => calls.push(['notice',title]), progress:record('bar'),log:record('log'),
    install:async () => calls.push(['install']),
    progressWindow:{open:record('open'),show:record('show'),update:record('update'),close:record('close')},...opt});
  return {updater,calls,ctrl};
}
test('explicit available (without optional token) prompts, shows progress before first byte, reinspects without starting another transfer', async () => {
  const {updater,calls,ctrl}=flow(),d=deferred();
  updater.downloadUpdate = (token) => { calls.push(['download',token]);return d.promise; };
  const done=ctrl.check(); await tick();
  assert.deepEqual(calls.slice(0,5),[['check'],['prompt','发现新版本 1.2.3','下载更新'],['bar',2],['open','1.2.3'],['download',undefined]]);
  const reported={percent:40,transferred:40,total:100};updater.emit('download-progress',reported);
  assert.deepEqual(calls.slice(-2),[['bar',0.4],['update',reported]]);
  await ctrl.check(true); await ctrl.check(false);
  assert.deepEqual(calls.slice(-1),[['show']]);assert.equal(calls.filter(x=>x[0]==='check').length,1);
  updater.emit('update-downloaded');assert.ok(!calls.some(x=>x[0]==='install')); // wait for the verified promise
  d.resolve(['fixture.exe']);await done;
  assert.deepEqual(calls.slice(-4),[['close'],['bar',-1],['prompt','更新已下载','重启并安装'],['install']]);
  const n=calls.length;updater.emit('download-progress',{percent:100});assert.equal(calls.length,n);
});
test('explicit not-available wins over a stale token/event, and an empty response is not called latest',async()=>{
  const {updater,calls,ctrl}=flow();
  updater.checkForUpdates=async()=>{updater.emit('update-available',{version:'9.0.0'});return {isUpdateAvailable:false,cancellationToken:{}}};
  await ctrl.check(true);updater.checkForUpdates=async()=>null;await ctrl.check(true);
  assert.deepEqual(calls,[['notice','已是最新版本'],['notice','无法检查更新']]);
});
test('manual check joins a pending automatic check; a native error event does not unlock until promise settles',async()=>{
  const {updater,calls,ctrl}=flow(),d=deferred();let checks=0;
  updater.checkForUpdates=()=>{checks++;return d.promise};
  const auto=ctrl.check(false);updater.emit('error',new Error('fixture'));await ctrl.check(true);assert.equal(checks,1);
  d.reject(new Error('not online'));await auto;
  assert.ok(calls.some(x=>x[0]==='notice'&&x[1]==='更新失败'));
  updater.checkForUpdates=async()=>({isUpdateAvailable:false});await ctrl.check(true);
  assert.deepEqual(calls.at(-1),['notice','已是最新版本']);
});
test('approved automatic transfer failure closes progress, alerts user and permits retry without installing', async()=>{
  const {updater,calls,ctrl}=flow();updater.downloadUpdate=async()=>{throw new Error('fixture')};
  await ctrl.check();await ctrl.check();
  assert.equal(calls.filter(x=>x[0]==='open').length,2);
  assert.equal(calls.filter(x=>x[0]==='close').length,2);
  assert.equal(calls.filter(x=>x[0]==='notice'&&x[1]==='更新失败').length,2);
  assert.ok(!calls.some(x=>x[0]==='install'));
});
test('postponed restart keeps verified download and simultaneous retry cannot show another restart dialog',async()=>{
  let prompts=0;const d=deferred();
  const {calls,ctrl}=flow({confirm:async()=>{prompts++;if(prompts===1)return true;if(prompts===2)return false;return d.promise}});
  await ctrl.check(true);await ctrl.check();assert.equal(prompts,2);
  const waiting=ctrl.check(true);await ctrl.check(true);assert.equal(prompts,3);
  assert.equal(calls.filter(x=>x[0]==='download').length,1);assert.ok(!calls.some(x=>x[0]==='install'));
  d.resolve(true);await waiting;assert.ok(calls.some(x=>x[0]==='install'));
});

class FakeWindow extends EventEmitter {
  static made=[];
  constructor(options){super();this.options=options;this.webContents=new EventEmitter();this.sent=[];this.shown=0;this.focused=0;this.loading=deferred();this.webContents.send=(...args)=>this.sent.push(args);this.webContents.setWindowOpenHandler=fn=>this.openHandler=fn;FakeWindow.made.push(this)}
  setMenu() {} isDestroyed(){return Boolean(this.dead)} isMinimized(){return false} show(){this.shown++} focus(){this.focused++}
  loadURL(url){this.url=url;return this.loading.promise} destroy(){this.dead=true;this.emit('closed')}
}
test('isolated local popup shows indeterminate, survives hide/reopen with latest progress, closes before restart',async()=>{
  FakeWindow.made=[];let restored=0;const owner={isMinimized:()=>!restored,isDestroyed:()=>false,restore:()=>restored++};
  const ui=createUpdateProgressWindow({BrowserWindow:FakeWindow,parent:()=>owner,log:()=>{}});
  ui.open('v1');const a=FakeWindow.made[0];a.loading.resolve();await tick();
  assert.equal(restored,1);assert.equal(a.shown,1);assert.equal(a.options.parent,owner);assert.equal(a.options.modal,false);
  assert.equal(a.options.webPreferences.sandbox,true);assert.equal(a.options.webPreferences.nodeIntegration,false);
  assert.equal(a.openHandler().action,'deny');assert.match(a.url,/^data:text\/html/);
  assert.deepEqual(a.sent.at(-1),['workbench:download-progress',{version:'v1',percent:null,status:'正在准备下载…'}]);
  a.destroy();ui.update({percent:42,transferred:512*1024,total:1024*1024,bytesPerSecond:1024});
  assert.equal(FakeWindow.made.length,1);ui.show();const b=FakeWindow.made[1];b.loading.resolve();await tick();
  assert.deepEqual(b.sent.at(-1)[1],{version:'v1',percent:42,status:'已下载 512 KB / 1.0 MB · 1 KB/s'});
  ui.close();ui.show();assert.equal(b.dead,true);assert.equal(FakeWindow.made.length,2);
  ui.open('v2');const late=FakeWindow.made[2];ui.close();late.loading.resolve();await tick();assert.equal(late.shown,0);
});
test('preload uses textContent and handles indeterminate/known progress without exposing an update IPC action',()=>{
  const bus=new EventEmitter(),nodes=new Map();let close=0;
  const el=id=>{if(!nodes.has(id))nodes.set(id,{removeAttribute(k){delete this[k]},addEventListener(e,f){this[e]=f}});return nodes.get(id)};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../../desktop/update-progress-preload.cjs'),'utf8'),{
    require:k=>{assert.equal(k,'electron');return {ipcRenderer:bus}},
    window:{addEventListener:(e,fn)=>{assert.equal(e,'DOMContentLoaded');fn()},close:()=>close++},document:{getElementById:el}});
  const render=s=>bus.emit('workbench:download-progress',{},s);
  render(progressState('<b>fixture</b>',{percent:120,transferred:0}));
  assert.equal(el('version').textContent,'Server Workbench <b>fixture</b>');assert.equal(el('version').innerHTML,undefined);
  assert.equal(el('bar').value,100);assert.equal(el('percent').textContent,'100%');
  render(progressState('v2',{percent:NaN}));assert.equal(el('bar').value,undefined);assert.equal(el('percent').textContent,'');
  el('background').click();assert.equal(close,1);
});

'use strict';
const path = require('node:path');
const CHANNEL = 'workbench:download-progress';
const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>下载工作台更新</title><style>
*{box-sizing:border-box}body{color-scheme:dark;margin:0;padding:20px 24px;background:#17171c;color:#ece9e2;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
h1{font-size:20px;line-height:1.25;margin:0 0 4px}p{margin:0;color:#c1bdb7}header,.foot{display:flex;justify-content:space-between;align-items:center;gap:12px}
#percent{color:#ff8a6e;font-size:20px;font-variant-numeric:tabular-nums}progress{display:block;width:100%;height:10px;margin:16px 0 8px;accent-color:#ff8a6e}
.foot{margin-top:16px}.hint{font-size:12px;max-width:280px}button{min-height:36px;font:600 13px/1.4 "Segoe UI","Microsoft YaHei",sans-serif;color:#ece9e2;background:#1e1e25;border:1px solid #62616b;border-radius:8px;padding:4px 12px;white-space:nowrap;cursor:pointer}button:focus-visible{outline:2px solid #ffb39f;outline-offset:2px}
</style></head><body><header><div><h1>正在下载更新</h1><p id="version"></p></div><strong id="percent"></strong></header>
<progress id="bar" max="100" aria-label="更新下载进度"></progress><p id="status" role="status">正在准备下载…</p>
<div class="foot"><p class="hint">关闭此窗口不会取消下载。可在「更新 → 检查更新」查看进度。</p><button id="background" type="button">后台下载</button></div></body></html>`;
const PAGE_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(page);
const positive = (n) => Number.isFinite(n) && n >= 0 ? n : null;
function formatBytes(n) {
  const mb = 1024 * 1024;
  return n < 1024 ? `${Math.round(n)} B` : n < mb ? `${Math.round(n / 1024)} KB` : `${(n / mb).toFixed(1)} MB`;
}
function progressState(version, info = {}) {
  const pct = positive(info?.percent), got = positive(info?.transferred), total = positive(info?.total), rate = positive(info?.bytesPerSecond);
  const percent = pct === null ? null : Math.min(100, Math.round(pct));
  let status = got !== null ? `已下载 ${formatBytes(got)}${total > 0 ? ' / ' + formatBytes(total) : ''}` : '正在准备下载…';
  if (rate > 0) status += ` · ${formatBytes(rate)}/s`;
  return { version: String(version).slice(0, 100), percent, status };
}

// No renderer access to the updater or CDR/backend tokens: this sandboxed window
// receives display-only data over its own webContents, with no inbound main-process IPC.
function createUpdateProgressWindow({ BrowserWindow, parent, log }) {
  let win = null, ready = false, state = null;
  function paint() {
    if (ready && state && win && !win.isDestroyed()) win.webContents.send(CHANNEL, state);
  }
  function show() {
    if (!state) return;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      if (ready) { win.show(); win.focus(); }
      return;
    }
    const owner = parent();
    if (owner && !owner.isDestroyed() && owner.isMinimized()) owner.restore();
    const child = new BrowserWindow({
      title: '下载工作台更新', width: 454, height: 220, useContentSize: true, show: false, parent: owner && !owner.isDestroyed() ? owner : undefined,
      modal: false, resizable: false, maximizable: false, fullscreenable: false, autoHideMenuBar: true, backgroundColor: '#17171c',
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'update-progress-preload.cjs') },
    });
    win = child; ready = false;
    child.setMenu(null);
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', (event) => event.preventDefault());
    child.on('closed', () => { if (win === child) { win = null; ready = false; } });
    child.loadURL(PAGE_URL).then(() => {
      if (win !== child || !state || child.isDestroyed()) return;
      ready = true; paint(); child.show();
    }, (error) => {
      if (win === child && !child.isDestroyed()) { log(error); child.destroy(); }
    });
  }
  return {
    open(version) { state = progressState(version); show(); },
    update(info) { if (state) { state = progressState(state.version, info); paint(); } },
    show,
    close() {
      state = null; ready = false; const child = win; win = null;
      if (child && !child.isDestroyed()) child.destroy();
    },
  };
}
module.exports = { createUpdateProgressWindow, progressState };

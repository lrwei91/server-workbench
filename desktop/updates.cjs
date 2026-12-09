'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { NsisUpdater } = require('electron-updater');
const { notesText } = require('./runtime.cjs');

class WorkbenchNsisUpdater extends NsisUpdater {
  async differentialDownloadInstaller(...args) {
    // electron-updater 6.8.9 may retain current.blockmap across a manual install,
    // or populate it when a new version is downloaded but not yet installed.
    // The index carries no version label; fetch the published map for the running version.
    try {
      await fs.unlink(path.join(this.downloadedUpdateHelper.cacheDir, 'current.blockmap'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.warn(`无法清理未标注版本的增量索引（${error.code || 'UNKNOWN'}），改用全量下载。`);
        return true; // NSIS updater verifies the full package using its normal path.
      }
    }
    return super.differentialDownloadInstaller(...args);
  }
}

// Downloads and installation each require an explicit user decision. The taskbar is a
// secondary indicator; the modeless progress window remains reopenable from the menu.
function configureUpdates({ updater, packaged, notify, confirm, install, progress, progressWindow, log }) {
  let phase = 'idle', latest = null, observed = null, manualRequested = false;
  updater.autoDownload = false;
  updater.disableDifferentialDownload = true; // Only the latest installer is hosted.
  updater.autoInstallOnAppQuit = false;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;

  // Pinned electron-updater emits an error AND rejects the active promise. Keep the
  // busy lock until the owner settles, otherwise another menu click can race it.
  updater.on('error', log);
  updater.on('update-available', (info) => { if (phase === 'checking') observed = info; });
  updater.on('download-progress', (info) => {
    if (phase !== 'downloading') return;
    progress(Number.isFinite(info?.percent) ? Math.max(0, Math.min(1, info.percent / 100)) : 2);
    progressWindow?.update(info);
  });

  async function offerInstall() {
    if (phase !== 'ready') return;
    phase = 'install-prompt';
    try {
      if (await confirm('更新已下载', `版本 ${latest.version} 已准备就绪。现在重启并安装？未导出的话单会另行提示。`, '重启并安装')) await install();
    } catch (error) {
      log(error);
      await notify('未能开始安装', '已保留下载的更新，请从「更新 → 检查更新」再次尝试安装。');
    } finally {
      phase = 'ready'; // A dismissed restart prompt or dirty-session veto keeps the verified package.
    }
  }
  async function check(isManual = false) {
    if (!packaged) { if (isManual) await notify('开发模式', '更新检查仅在安装版启用。'); return; }
    if (phase === 'ready') { if (isManual) await offerInstall(); return; }
    if (phase !== 'idle') {
      if (isManual && phase === 'checking') manualRequested = true; // user joins the automatic check
      if (isManual && phase === 'downloading') progressWindow?.show();
      return;
    }
    phase = 'checking'; manualRequested = isManual; observed = null;
    let approved = false;
    try {
      const result = await updater.checkForUpdates();
      if (!result && !observed) {
        if (manualRequested) await notify('无法检查更新', '本次没有取得更新结果。请检查更新日志后重试。');
        return;
      }
      // cancellationToken controls a transfer, not update eligibility. The explicit
      // result is authoritative, even if a stale token or earlier event is present.
      const available = result?.isUpdateAvailable ?? Boolean(observed || result?.cancellationToken);
      if (!available) { if (manualRequested) await notify('已是最新版本', '当前没有可用更新。'); return; }
      const info = result?.updateInfo || observed;
      if (!info || typeof info.version !== 'string' || !info.version.trim()) throw new Error('更新元数据缺少版本号');
      phase = 'download-prompt';
      const notes = notesText(info.releaseNotes);
      if (!await confirm(`发现新版本 ${info.version}`, `${notes ? notes + '\n\n' : ''}现在下载更新？下载完成后会再次询问是否重启安装。`, '下载更新')) return;
      approved = true; phase = 'downloading';
      try {
        progress(2); // Indeterminate until the first byte/progress event, including differential/cache paths.
        progressWindow?.open(info.version);
        await updater.downloadUpdate(result?.cancellationToken);
      } finally {
        progressWindow?.close(); progress(-1);
      }
      latest = { version: info.version };
      phase = 'ready';
      await offerInstall();
    } catch (error) {
      log(error);
      if (manualRequested || approved) await notify('更新失败', '未完成本次更新。请检查网络及桌面更新日志，然后从「更新 → 检查更新」重试。');
    } finally {
      if (phase !== 'ready') phase = 'idle';
      observed = null; manualRequested = false;
    }
  }
  return { check };
}
module.exports = { configureUpdates, WorkbenchNsisUpdater };

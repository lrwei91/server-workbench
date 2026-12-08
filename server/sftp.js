/** Structured SFTP operations with a reused channel. */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ssh = require('./ssh');

let sftpChannel = null;
let sftpConnRef = null;

let opening = null;
const { ssh: sshConfig } = require('./config-loader');

function closeChannel(channel) {
  try { channel?.destroy(); } catch (_) { /* already closed */ }
}
function sessionChanged() { return new Error('SSH 连接已变更，请在当前连接中重试'); }

function openSftpOnce(connection) {
  return new Promise((resolve, reject) => {
    let done = false;
    function finish(error, channel) {
      if (done) { if (channel) closeChannel(channel); return; }
      done = true; clearTimeout(timer); connection.off?.('close', closed); connection.off?.('end', closed);
      if (error || connection !== ssh.conn) { closeChannel(channel); reject(error || sessionChanged()); return; }
      sftpChannel = channel; sftpConnRef = connection;
      const invalidate = () => { if (sftpChannel === channel) { sftpChannel = null; sftpConnRef = null; } };
      channel.on('close', invalidate); channel.on('error', invalidate); resolve(channel);
    }
    const closed = () => finish(sessionChanged());
    const timer = setTimeout(() => finish(new Error('建立 SFTP 通道超时')), sshConfig.timeoutMs || 15000);
    connection.once?.('close', closed); connection.once?.('end', closed);
    try { connection.sftp(finish); } catch (error) { finish(error); }
  });
}

async function getSftp(connection = ssh.conn) {
  if (!connection) throw new Error('尚未连接服务器：请先点击右上角【连接】按钮');
  if (connection !== ssh.conn) throw sessionChanged();
  if (sftpConnRef && sftpConnRef !== connection) { const old = sftpChannel; sftpChannel = null; sftpConnRef = null; closeChannel(old); }
  if (sftpChannel) return sftpChannel;
  if (opening?.connection === connection) return opening.promise;
  // Share the entire cold-open + retry sequence, scoped strictly to its SSH session.
  const entry = { connection, promise: null };
  opening = entry;
  entry.promise = (async () => {
    try { return await openSftpOnce(connection); }
    catch (first) {
      if (connection !== ssh.conn) throw sessionChanged();
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (connection !== ssh.conn) throw sessionChanged();
      try { return await openSftpOnce(connection); }
      catch (second) { throw new Error('SFTP 通道建立失败：' + (second?.message || first?.message || second)); }
    }
  })().finally(() => { if (opening === entry) opening = null; });
  return entry.promise;
}

async function withSftp(operation, { retry = true } = {}) {
  const connection = ssh.conn, channel = await getSftp(connection);
  try { return await operation(channel); }
  catch (error) {
    if (!retry || connection !== ssh.conn) throw error;
    // Normal filesystem errors (missing file, permissions, non-directory) do not
    // mean that the shared transport is bad; don't tear down other users' channel.
    const lost = channel !== sftpChannel || [6, 7, 'ECONNRESET', 'EPIPE', 'ENOTCONN'].includes(error?.code)
      || /channel (?:is )?(?:closed|not open)|no response from server|connection (?:closed|lost|reset)/i.test(error?.message || '');
    if (!lost) throw error;
    if (sftpChannel === channel) { sftpChannel = null; sftpConnRef = null; closeChannel(channel); }
    return operation(await getSftp(connection));
  }
}

function call(channel, method, ...args) {
  return new Promise((resolve, reject) => {
    channel[method](...args, (err, result) => err ? reject(err) : resolve(result));
  });
}

function utc8IsoFromEpochSeconds(seconds) {
  return new Date(Number(seconds) * 1000 + 8 * 60 * 60 * 1000).toISOString().replace('Z', '+08:00');
}

function sftpList(remotePath) {
  return withSftp(async (sftp) => {
    const st = await call(sftp, 'stat', remotePath);
    if (!st.isDirectory()) throw new Error('该路径不是文件夹：' + remotePath);
    const list = await call(sftp, 'readdir', remotePath);
    return list.map((entry) => {
      const attrs = entry.attrs || {};
      const mode = attrs.mode == null ? 0 : attrs.mode;
      return {
        name: entry.filename,
        isDir: (mode & 0o170000) === 0o040000 || (entry.longname || '')[0] === 'd',
        isLink: (entry.longname || '')[0] === 'l',
        size: Number(attrs.size) || 0,
        mtime: attrs.mtime ? utc8IsoFromEpochSeconds(attrs.mtime) : '',
        longname: entry.longname || '',
      };
    }).sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name));
  }).catch((error) => { throw new Error('读取目录失败：' + (error?.message || error)); });
}

function sftpRealpath(remotePath) {
  return withSftp(async (sftp) => {
    try { return await call(sftp, 'realpath', remotePath); }
    catch (_) { return remotePath; }
  });
}

function sftpStat(remotePath) { return withSftp((sftp) => call(sftp, 'stat', remotePath)); }

function sftpMkdir(remotePath) { return withSftp((sftp) => call(sftp, 'mkdir', remotePath, { mode: 0o755 }), { retry: false }); }
// 独占创建，避免“新建文件”误把已有文件截断。
function sftpTouch(remotePath) { return withSftp((sftp) => call(sftp, 'open', remotePath, 'wx').then((handle) => call(sftp, 'close', handle)), { retry: false }); }
function sftpDelete(remotePath, kind = 'file') {
  const method = kind === 'dir' ? 'rmdir' : 'unlink';
  return withSftp((sftp) => call(sftp, method, remotePath), { retry: false });
}

async function sftpPreview(remotePath, maxBytes = 256 * 1024) {
  const limit = Math.max(1024, Math.min(Number(maxBytes) || 256 * 1024, 2 * 1024 * 1024));
  return withSftp((sftp) => new Promise((resolve, reject) => {
    // end is inclusive: one extra byte distinguishes exactly-at-limit from truncation.
    const stream = sftp.createReadStream(remotePath, { start: 0, end: limit });
    const chunks = []; let size = 0, done = false;
    const fail = (err) => { if (!done) { done = true; clearTimeout(idle); reject(err); } };
    // This deadline bounds only this preview, not its shared SFTP channel. Refresh
    // on progress so genuinely slow transfers are not mistaken for hung handles.
    const idle = setTimeout(() => { fail(new Error('SFTP 文件预览超时')); stream.destroy(); }, sshConfig.execTimeoutMs || 30000);
    const finish = (truncated) => {
      if (done) return;
      done = true; clearTimeout(idle);
      resolve({ text: Buffer.concat(chunks, size).toString('utf8'), truncated, bytes: size });
    };
    stream.on('data', (chunk) => {
      if (done) return;
      if (chunk.length) idle.refresh();
      const take = Math.min(chunk.length, limit - size);
      if (take) { chunks.push(take === chunk.length ? chunk : chunk.subarray(0,take)); size += take; }
      if (take < chunk.length) { finish(true); stream.destroy(); }
    });
    stream.once('end', () => finish(false));
    stream.once('error', fail);
    stream.once('close', () => fail(new Error('SFTP 预览在文件结束前中断')));
  }));
}

// 把内存中的文件内容通过 SFTP 写入远端目录（先落本地临时文件再 fastPut，兼容大文件）
async function sftpUpload(remoteDir, fileName, buffer) {
  const dir = await sftpRealpath(remoteDir);
  const safe = String(fileName || '').replace(/[\\/]/g, '').trim();
  if (!safe) throw new Error('文件名不合法：不能包含路径分隔符且不能为空');
  const remotePath = `${dir.replace(/\/+$/, '')}/${safe}`;
  const tmpPath = path.join(os.tmpdir(), `wb-upload-${crypto.randomBytes(6).toString('hex')}-${safe}`);
  fs.writeFileSync(tmpPath, buffer);
  try {
    await withSftp((sftp) => new Promise((resolve, reject) => {
      sftp.fastPut(tmpPath, remotePath, (err) => err ? reject(err) : resolve());
    }), { retry: false });
    return { remotePath, fileName: safe, size: buffer.length };
  } finally {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
  }
}

module.exports = { getSftp, withSftp, sftpList, sftpRealpath, sftpStat, sftpMkdir, sftpTouch, sftpDelete, sftpPreview, sftpUpload, utc8IsoFromEpochSeconds };

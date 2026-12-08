/** HDFS/HBase 常驻客户端服务适配器：通过现有 SSH 会话创建逐请求加密通道。 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const config = require('./config-loader');
const ssh = require('./ssh');
const { pipeline } = require('node:stream');

class BigdataClientError extends Error {
  constructor(message, { status = 502, code = 'BIGDATA_CLIENT_ERROR', retryable = true } = {}) {
    super(message); this.status = status; this.code = code; this.retryable = retryable;
  }
}

const SSH_ADMINISTRATIVELY_PROHIBITED = 1;
// Remote error pages are diagnostics, not a file download; retain only their beginning.
const MAX_DOWNLOAD_ERROR_BYTES = 64 * 1024;
const cancelled = () => new BigdataClientError('查询已取消', { status: 499, code: 'QUERY_CANCELLED', retryable: false });

function requestId() { return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`; }
function formBody(values = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== null) params.set(key, String(value));
  return params.toString();
}

class BigdataClientManager {
  constructor(options = {}) {
    this.config = { ...config.bigdataClient, ...(options.config || {}) };
    this.ssh = options.ssh || ssh;
    this.mode = this.config.defaultMode === 'client' ? 'client' : 'ssh';
    this.connectedSsh = null;
    this.relaySsh = null;
    this.connectAttempt = null;
    this.generation = 0;
    this.inflight = new Map();
  }

  defaults() {
    return {
      remoteHost: this.config.remoteHost,
      remotePort: Number(this.config.remotePort),
      timeoutMs: Number(this.config.timeoutMs),
      listCacheMs: Number(this.config.listCacheMs),
      defaultMode: this.config.defaultMode,
      configured: Boolean(this.config.remoteHost && this.config.remotePort && this.config.token),
      hasToken: Boolean(this.config.token),
    };
  }

  status() {
    const connection = this.ssh.conn;
    if (this.connectedSsh !== connection) this.connectedSsh = null;
    if (this.relaySsh !== connection) this.relaySsh = null;
    return { connected: Boolean(this.connectedSsh), mode: this.mode, config: this.defaults() };
  }
  usingClient() { return this.mode === 'client'; }

  async connect() {
    if (!this.defaults().configured) throw new BigdataClientError('HDFS/HBase 客户端服务待配置，请补充 BIGDATA_CLIENT_TOKEN', { status: 400, code: 'BIGDATA_CLIENT_NOT_CONFIGURED', retryable: false });
    if (!this.ssh.conn) throw new BigdataClientError('请先连接 SSH，客户端服务通过 SSH 加密通道访问', { status: 409, code: 'SSH_NOT_CONNECTED', retryable: false });
    this.mode = 'client';
    const connection = this.ssh.conn;
    this.connectAttempt?.abort();
    const attempt = new AbortController();
    this.connectAttempt = attempt;
    this.connectedSsh = null;
    const timing = {}, started = performance.now();
    try {
      const health = await this.request('/health', {}, {
        method: 'GET', allowDisconnected: true, timeoutMs: Math.min(Number(this.config.timeoutMs) || 30000, 15000),
        signal: attempt.signal, skipCancel: true, timing,
      });
      if (attempt.signal.aborted || this.ssh.conn !== connection) throw cancelled();
      if (!health || health.status !== 'ok') throw new Error('健康检查响应无效');
      this.connectedSsh = connection;
      const totalMs = Math.round(performance.now() - started);
      return { ...this.status(), timing: { ...timing, totalMs, healthMs: Math.max(0, totalMs - timing.tunnelMs) } };
    } catch (error) {
      if (error instanceof BigdataClientError) throw error;
      throw new BigdataClientError(`HDFS/HBase 客户端服务连接失败：${error.message}`);
    } finally {
      if (this.connectAttempt === attempt) this.connectAttempt = null;
    }
  }

  useSshMode() { this.disconnect(); this.mode = 'ssh'; return this.status(); }
  disconnect() {
    this.connectAttempt?.abort();
    this.connectedSsh = null;
    this.generation += 1;
    const active = [...this.inflight.entries()];
    for (const [, entry] of active) entry.destroy?.();
    this.inflight.clear();
    for (const [id, entry] of active) if (entry.canCancel && entry.connection === this.ssh.conn) void this.cancelRemote(id);
    return this.status();
  }

  async openTunnel({ signal, timeoutMs }) {
    const activeConnection = this.ssh.conn, generation = this.generation;
    const current = () => this.ssh.conn === activeConnection && this.generation === generation;
    if (!activeConnection) throw new BigdataClientError('SSH 加密通道未连接', { status: 409, code: 'SSH_NOT_CONNECTED', retryable: false });
    if (signal?.aborted) throw cancelled();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, channel, transport) => {
        if (settled) { channel?.destroy(); return; }
        settled = true;
        clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
        if (error || !current()) { channel?.destroy(); reject(error || cancelled()); }
        else resolve({ channel, transport });
      };
      const onAbort = () => finish(cancelled());
      const timer = setTimeout(() => finish(new BigdataClientError('建立 SSH 客户端通道超时，请检查 SSH 网络和服务端口', { status: 504, code: 'BIGDATA_TUNNEL_TIMEOUT' })), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      const host = String(this.config.remoteHost || '');
      const port = Number(this.config.remotePort);
      const relay = (directError) => {
        if (settled) return;
        if (!current()) return finish(cancelled());
        if (!/^[A-Za-z0-9._:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || typeof activeConnection.exec !== 'function') {
          return finish(new BigdataClientError(`建立客户端服务通道失败：${directError?.message || '中继配置无效'}`));
        }
        // 保留原有固定中继；只有 SSH 明确返回策略禁用才在当前会话跳过后续直连试探。
        try {
          activeConnection.exec(`exec nc ${host} ${port}`, (error, channel) => {
            if (error) return finish(new BigdataClientError(`建立客户端服务通道失败：${error.message}`));
            if (!settled && current() && directError?.reason === SSH_ADMINISTRATIVELY_PROHIBITED) this.relaySsh = activeConnection;
            finish(null, channel, 'relay');
          });
        } catch (error) { finish(new BigdataClientError(`建立客户端服务通道失败：${error.message}`)); }
      };
      if (this.relaySsh === activeConnection) return relay();
      try {
        activeConnection.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
          if (error) return relay(error);
          finish(null, stream, 'direct');
        });
      } catch (error) { finish(new BigdataClientError(`建立客户端服务通道失败：${error.message}`)); }
    });
  }

  async cancelRemote(id) {
    try { await this.request('/v1/requests/cancel', { id }, { allowDisconnected: true, timeoutMs: 3000, skipCancel: true }); } catch (_) {}
  }

  async request(endpoint, values = {}, options = {}) {
    if (!options.allowDisconnected && (!this.status().connected || !this.usingClient())) throw new BigdataClientError('HDFS/HBase 客户端服务尚未连接', { status: 409, code: 'BIGDATA_CLIENT_NOT_CONNECTED', retryable: false });
    const id = options.requestId || requestId();
    const method = options.method || 'POST';
    const body = method === 'GET' ? '' : formBody(values);
    const timeoutMs = Math.max(1000, Number(options.timeoutMs || this.config.timeoutMs) || 30000);
    const started = performance.now(), connection = this.ssh.conn, generation = this.generation;
    const { channel, transport } = await this.openTunnel({ signal: options.signal, timeoutMs });
    if (options.signal?.aborted || connection !== this.ssh.conn || generation !== this.generation) { channel.destroy(); throw cancelled(); }
    const tunnelMs = Math.round(performance.now() - started);
    if (options.timing) Object.assign(options.timing, { tunnelMs, transport });
    const remainingMs = Math.max(1, timeoutMs - tunnelMs);
    return new Promise((resolve, reject) => {
      let settled = false; let responseBytes = 0; const chunks = [];
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); this.inflight.delete(id); if (error) reject(error); else resolve(value); };
      const agent = new http.Agent({ keepAlive: false }); agent.createConnection = () => channel;
      const req = http.request({ method, path: endpoint, host: this.config.remoteHost, port: Number(this.config.remotePort), agent, headers: { Authorization: `Bearer ${this.config.token}`, 'X-Request-Id': id, 'X-Request-Timeout-Ms': String(remainingMs), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
        const fail = (error) => { if (settled) return; finish(new BigdataClientError('客户端服务响应中断：' + error.message)); destroy(); };
        res.once('aborted', () => fail(new Error('提前断开')));
        res.once('error', fail);
        res.on('data', (chunk) => {
          if (settled) return;
          responseBytes += chunk.length;
          if (responseBytes <= 16 * 1024 * 1024) chunks.push(chunk);
          else fail(new Error('响应超过 16 MiB'));
        });
        res.on('end', () => {
          if (settled) return;
          let payload = {}; const raw = Buffer.concat(chunks).toString('utf8');
          try { payload = raw ? JSON.parse(raw) : {}; } catch (_) { return finish(new BigdataClientError('客户端服务返回了非 JSON 响应', { code: 'BIGDATA_CLIENT_INVALID_RESPONSE' })); }
          if ((res.statusCode || 500) >= 400) return finish(new BigdataClientError(payload?.error?.message || payload?.message || `客户端服务请求失败（HTTP ${res.statusCode}）`, { status: res.statusCode || 502, code: payload?.error?.code || 'BIGDATA_CLIENT_REQUEST_FAILED', retryable: (res.statusCode || 500) >= 500 }));
          finish(null, payload);
        });
      });
      const destroy = () => { try { req.destroy(); } catch (_) {} try { channel.destroy(); } catch (_) {} };
      this.inflight.set(id, { destroy: () => { finish(cancelled()); destroy(); }, connection, canCancel: !options.skipCancel });
      const onAbort = () => { if (settled) return; finish(cancelled()); destroy(); if (!options.skipCancel && this.ssh.conn === connection) void this.cancelRemote(id); };
      const timer = setTimeout(() => { destroy(); if (!options.skipCancel && this.ssh.conn === connection) void this.cancelRemote(id); finish(new BigdataClientError(`${endpoint === '/health' ? 'SSH 通道已建立，但客户端健康检查未及时响应' : '客户端服务请求超时'}（总超时 ${Math.round(timeoutMs / 1000)} 秒）`, { status: 504, code: 'BIGDATA_CLIENT_TIMEOUT' })); }, remainingMs);
      req.on('error', (error) => finish(error instanceof BigdataClientError ? error : new BigdataClientError(`客户端服务请求失败：${error.message}`)));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) return onAbort();
      if (body) req.write(body);
      req.end();
    });
  }

  async hdfsList(path, { signal } = {}) { return this.request('/v1/hdfs/list', { path }, { signal }); }
  async hdfsPreview(path, maxBytes = 262144, { signal } = {}) {
    const result = await this.request('/v1/hdfs/preview', { path, maxBytes: Math.min(Math.max(Number(maxBytes) || 262144, 1), 262144) }, { signal });
    if (result.base64 !== undefined) result.text = Buffer.from(String(result.base64), 'base64').toString('utf8');
    delete result.base64;
    return result;
  }
  async hdfsUpload(localPath, hdfsDir, { signal } = {}) { return this.request('/v1/hdfs/upload', { localPath, hdfsDir }, { signal, timeoutMs: Math.max(Number(this.config.timeoutMs) || 30000, 200000) }); }
  async hdfsDelete(path, kind, { signal } = {}) { return this.request('/v1/hdfs/delete', { path, kind }, { signal }); }
  async hbaseList(path, { refresh = false, signal } = {}) { return this.request('/v1/hbase/list', { path, refresh: refresh ? 'true' : 'false' }, { signal }); }
  async hbaseScan(path, limit = 20, { signal } = {}) { return this.request('/v1/hbase/scan', { path, limit: Math.min(Math.max(Number(limit) || 20, 1), 200) }, { signal, timeoutMs: Math.max(Number(this.config.timeoutMs) || 30000, 120000) }); }
  async hbaseGet(path, rowKey, { signal } = {}) { return this.request('/v1/hbase/get', { path, rowKey }, { signal }); }

  async pipeHdfsDownload(path, response, { signal } = {}) {
    if (!this.status().connected || !this.usingClient()) throw new BigdataClientError('HDFS/HBase 客户端服务尚未连接', { status: 409, code: 'BIGDATA_CLIENT_NOT_CONNECTED', retryable: false });
    const id = requestId(), started = performance.now(), connection = this.ssh.conn, generation = this.generation;
    const timeoutMs = Math.max(Number(this.config.timeoutMs) || 30000, 120000);
    const { channel } = await this.openTunnel({ signal, timeoutMs });
    if (signal?.aborted || connection !== this.ssh.conn || generation !== this.generation) { channel.destroy(); throw cancelled(); }
    const remainingMs = Math.max(1, timeoutMs - Math.round(performance.now() - started));
    const query = new URLSearchParams({ path }).toString();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.inflight.delete(id); if (error) reject(error); else resolve(); };
      const agent = new http.Agent({ keepAlive: false }); agent.createConnection = () => channel;
      const req = http.request({ method: 'GET', path: `/v1/hdfs/download?${query}`, host: this.config.remoteHost, port: Number(this.config.remotePort), agent, headers: { Authorization: `Bearer ${this.config.token}`, 'X-Request-Id': id, 'X-Request-Timeout-Ms': String(remainingMs) } }, (remote) => {
        if ((remote.statusCode || 500) >= 400) {
          const chunks = []; let bytes = 0;
          function rejectBody(truncated = false) {
            if (settled) return;
            const message = Buffer.concat(chunks, bytes).toString('utf8') + (truncated ? '…' : '');
            finish(new BigdataClientError(message || `下载失败（HTTP ${remote.statusCode}）`, { status: remote.statusCode || 502 }));
            if (truncated) destroy();
          }
          remote.on('data', (chunk) => {
            if (settled) return;
            const take = Math.min(chunk.length, MAX_DOWNLOAD_ERROR_BYTES - bytes);
            if (take) { chunks.push(take === chunk.length ? chunk : Buffer.from(chunk.subarray(0, take))); bytes += take; }
            if (take < chunk.length) rejectBody(true);
          });
          remote.once('end', () => rejectBody());
          const fail = (reason) => { if (!settled) { finish(new BigdataClientError(reason)); destroy(); } };
          remote.once('error', (error) => fail('HDFS 下载响应中断：' + error.message));
          remote.once('aborted', () => fail('HDFS 下载响应提前断开'));
          return;
        }
        response.writeHead(200, { 'Content-Type': remote.headers['content-type'] || 'application/octet-stream', ...(remote.headers['content-length'] ? { 'Content-Length': remote.headers['content-length'] } : {}), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.split('/').filter(Boolean).pop() || 'download.bin')}` });
        // A completed upstream read is not a completed download until the writable finishes.
        // Pipeline also closes the other side on a broken or cancelled downstream.
        pipeline(remote, response, (error) => finish(error ? new BigdataClientError('HDFS 下载中断：' + error.message) : null));
      });
      const destroy = () => { try { req.destroy(); } catch (_) {} try { channel.destroy(); } catch (_) {} };
      this.inflight.set(id, { destroy: () => { finish(cancelled()); destroy(); }, connection, canCancel: true });
      const onAbort = () => { if (settled || response.writableFinished) return; finish(cancelled()); destroy(); if (this.ssh.conn === connection) void this.cancelRemote(id); };
      const timer = setTimeout(() => { destroy(); if (this.ssh.conn === connection) void this.cancelRemote(id); finish(new BigdataClientError('HDFS 下载超时', { status: 504, code: 'BIGDATA_CLIENT_TIMEOUT' })); }, remainingMs);
      signal?.addEventListener('abort', onAbort, { once: true }); req.on('error', (error) => finish(new BigdataClientError(`HDFS 下载失败：${error.message}`))); if (signal?.aborted) return onAbort(); req.end();
    });
  }
}

const manager = new BigdataClientManager();
module.exports = { BigdataClientManager, BigdataClientError, manager, formBody };

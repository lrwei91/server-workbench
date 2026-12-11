/** Local HTTP bridge for the PC workbench. */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const { relayCommandDownload } = require('./download-relay');

const config = require('./config-loader');
const ssh = require('./ssh');
const sftp = require('./sftp');
const hdfs = require('./hdfs');
const hbase = require('./hbase');
const proxy = require('./proxy');
const { manager: database } = require('./database');
const phoneQuery = require('./phone-query');
const { queryArchiveRelations } = require('./archive-relations');
const { VoyageManager } = require('./voyage');
const { ServiceLogsManager } = require('./service-logs');
const { MqPanelManager } = require('./mq-panel');
const { NacosManager } = require('./nacos');
const { manager: bigdata } = require('./bigdata-client');
const { RedisArchiveService } = require('./redis-archive');
const { PgRedisSync, TABLES: SYNC_TABLES } = require('./pg-redis-sync');
const { RedisIndexes } = require('./redis-indexes');
const { RedisSnapshots } = require('./redis-snapshots');
const voyage = new VoyageManager(config.voyage);
const serviceLogs = new ServiceLogsManager(config.serviceLogs);
const mqPanel = new MqPanelManager(config.mqPanel);
const nacos = new NacosManager(config.nacos);
const redisArchive = new RedisArchiveService(config.redisArchive);
const redisSnapshots = new RedisSnapshots(redisArchive);
const redisSync = new PgRedisSync({ database, redis: redisArchive, backupDir: path.join(config.resolveLogDir(), 'pg-redis-sync') });
const redisIndexes = new RedisIndexes({ database, redis: redisArchive, auditDir: path.join(config.resolveLogDir(), 'redis-indexes') });

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');
const MAX_BODY_BYTES = 1024 * 1024;

class RequestError extends Error {
  constructor(status, code, message, retryable = false, details = null) { super(message); this.status = status; this.code = code; this.retryable = retryable; this.details = details; }
}
function errorBody(error) { return { ok: false, error: { code: error.code || 'INTERNAL_ERROR', message: error.message || '服务器内部错误', retryable: Boolean(error.retryable), ...(error.details ? { details: error.details } : {}) } }; }
function sendJson(res, status, body) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}
function asRequestError(error) {
  if (error instanceof RequestError) return error;
  if (Number.isInteger(error?.status) && error?.code) return new RequestError(error.status, error.code, error.message, Boolean(error.retryable), error.details || null);
  const raw = String(error?.message || error || '');
  if (/未安装 ssh2/i.test(raw)) return new RequestError(503, 'DEPENDENCY_MISSING', 'Node 依赖 ssh2 未安装，请先运行 npm install', false);
  if (/缺少主机|缺少.*用户名|连接配置/i.test(raw)) return new RequestError(400, 'INVALID_CONNECTION_CONFIG', '请填写有效的 SSH 主机、端口和用户名');
  if (/连接请求已过期/i.test(raw)) return new RequestError(409, 'STALE_CONNECTION_REQUEST', '连接请求已过期，请重试', true);
  if (/认证失败/i.test(raw)) return new RequestError(401, 'AUTH_FAILED', 'SSH 认证失败，请检查用户名和密码', false);
  if (/已拦截|交互式终端/i.test(raw)) return new RequestError(403, 'COMMAND_BLOCKED', raw, false);
  if (/MySQL \/ UDAL 尚未连接|Doris 尚未连接|PostgreSQL 尚未连接/i.test(raw)) return new RequestError(409, 'DB_NOT_CONNECTED', raw, false);
  if (/尚未连接|NOT_CONNECTED/i.test(raw)) return new RequestError(409, 'NOT_CONNECTED', '尚未连接服务器，请先点击连接');
  if (/连接超时|超时：/i.test(raw)) return new RequestError(504, 'REMOTE_TIMEOUT', raw, true);
  if (/连接被拒绝|网络不可达|无法解析主机/i.test(raw)) return new RequestError(502, 'REMOTE_CONNECTION', raw, true);
  if (/^HDFS .*超时/i.test(raw)) return new RequestError(504, 'HDFS_TIMEOUT', raw, true);
  if (/timeout|timed? out|超时/i.test(raw)) return new RequestError(504, 'REMOTE_TIMEOUT', '远端服务响应超时，请稍后重试', true);
  if (/^HDFS 目标已存在同名文件：/i.test(raw)) return new RequestError(409, 'HDFS_TARGET_EXISTS', raw, false);
  if (/^HDFS 目录非空/i.test(raw)) return new RequestError(409, 'HDFS_DIRECTORY_NOT_EMPTY', raw, false);
  if (/^HDFS 上不存在该路径：|^本地文件不存在或 HDFS 目标目录不存在：/i.test(raw)) return new RequestError(404, 'HDFS_PATH_NOT_FOUND', raw, false);
  if (/^HDFS (?:上传|删除|列目录)失败：/i.test(raw)) return new RequestError(502, 'HDFS_OPERATION_FAILED', raw, true);
  if (/数据源必须是|数据库地址、端口和账号|手机号或接入号码|客户 ID|产品实例 ID/i.test(raw)) return new RequestError(400, 'INVALID_INPUT', raw, false);
  if (/查询已取消/i.test(raw)) return new RequestError(499, 'QUERY_CANCELLED', '查询已取消', false);
  if (error?.code === '28P01' || /Access denied|ER_ACCESS_DENIED_ERROR/i.test(raw)) return new RequestError(401, 'DB_AUTH_FAILED', '数据库认证失败，请检查账号和密码', false);
  if (/ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|getaddrinfo|connect ETIMEDOUT/i.test(raw)) return new RequestError(502, 'DB_CONNECTION_FAILED', '数据库连接失败，请检查地址、端口和网络', true);
  if (/^(?:HBase .+包含不支持的字符|HBase 路径格式|扫描表路径格式)/i.test(raw)) return new RequestError(400, 'HBASE_INVALID_PATH', raw, false);
  if (/SFTP|SSH|hadoop|hbase|ECONN|EHOST|ENET|channel/i.test(raw)) return new RequestError(502, 'REMOTE_ERROR', '远端服务请求失败，请检查连接后重试', true);
  return new RequestError(500, 'INTERNAL_ERROR', '服务器内部错误，请稍后重试', true);
}
function sendError(res, error) { const normalized = asRequestError(error); sendJson(res, normalized.status, errorBody(normalized)); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    const length = Number(req.headers['content-length'] || 0);
    if (length > MAX_BODY_BYTES) return reject(new RequestError(413, 'BODY_TOO_LARGE', '请求体不能超过 1 MiB'));
    let raw = '';
    let bytes = 0;
    let rejected = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (rejected) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) { rejected = true; req.resume(); reject(new RequestError(413, 'BODY_TOO_LARGE', '请求体不能超过 1 MiB')); return; }
      raw += chunk;
    });
    req.on('error', (error) => { if (!rejected) { rejected = true; reject(error); } });
    req.on('end', () => {
      if (rejected) return;
      try { if (!raw.trim()) return resolve({}); const value = JSON.parse(raw); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); resolve(value); }
      catch (_) { rejected = true; reject(new RequestError(400, 'INVALID_JSON', '请求体必须是合法 JSON 对象')); }
    });
  });
}
function assertObject(body, fields = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'INVALID_BODY', '请求体必须是对象');
  const unknown = Object.keys(body).filter((key) => !fields.includes(key));
  if (unknown.length) throw new RequestError(400, 'UNKNOWN_FIELD', `不支持的字段：${unknown.join(', ')}`);
}
// 读取原始二进制请求体（用于本地文件上传），按字节上限保护内存
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const limit = Number(maxBytes) || 1024 * 1024;
    const length = Number(req.headers['content-length'] || 0);
    if (length > limit) return reject(new RequestError(413, 'BODY_TOO_LARGE', `上传文件不能超过 ${Math.round(limit / 1024 / 1024)} MiB`));
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) { req.resume(); return reject(new RequestError(413, 'BODY_TOO_LARGE', `上传文件不能超过 ${Math.round(limit / 1024 / 1024)} MiB`)); }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function requireString(value, name, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw new RequestError(400, 'INVALID_INPUT', `${name} 必须是非空字符串`);
  return value.trim();
}
function requireQuerySource(value) {
  const source = value === undefined ? 'pg' : requireString(value, 'source').toLowerCase();
  if (!['pg', 'voyage'].includes(source)) throw new RequestError(400, 'INVALID_INPUT', 'source 必须是 pg 或 voyage');
  return source;
}
function requireQuerySchema(value, source) {
  if (source === 'pg') {
    if (value !== undefined && value !== 'bill_inmemory') throw new RequestError(400, 'INVALID_INPUT', '档案查询 schema 固定为 bill_inmemory');
    return 'bill_inmemory';
  }
  const schema = value === undefined ? 'bill_inmemory' : requireString(value, 'schema');
  if (!['bill_inmemory', 'crmv3'].includes(schema)) throw new RequestError(400, 'INVALID_INPUT', 'schema 必须是 bill_inmemory 或 crmv3');
  return schema;
}
function queryManager(source) { return source === 'voyage' ? voyage : database; }
function requireConnected() { if (!ssh.conn) throw new RequestError(409, 'NOT_CONNECTED', '尚未连接服务器，请先点击连接'); }
function requireSameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, 'CROSS_ORIGIN_WRITE', '跨站同步请求已拦截');
  if (req.headers.origin) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch (_) { throw new RequestError(403, 'CROSS_ORIGIN_WRITE', '请求来源格式错误'); }
    if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host) throw new RequestError(403, 'CROSS_ORIGIN_WRITE', '请在本地工作台确认同步');
  }
}
function runQueryRequest(req, res, work, options = {}) {
  return runAbortableRequest(req, res, work, {
    timeoutMs: 60000, timeoutCode: 'DB_QUERY_TIMEOUT', timeoutMessage: '数据库聚合查询超过 60 秒', ...options,
  });
}
async function runAbortableRequest(req, res, work, { timeoutMs = 120000, timeoutCode = 'REMOTE_TIMEOUT', timeoutMessage = '远端服务响应超时' } = {}) {
  const controller = new AbortController(); let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const abort = () => controller.abort(); const close = () => { if (!res.writableEnded) controller.abort(); };
  req.once('aborted', abort); res.once('close', close);
  try { return await work(controller.signal); }
  catch (error) { if (timedOut) throw new RequestError(504, timeoutCode, timeoutMessage, true); throw error; }
  finally { clearTimeout(timer); req.off('aborted', abort); res.off('close', close); }
}
function safeRemotePath(value) {
  const target = ssh.expandTilde(requireString(value, 'path'));
  const normalized = path.posix.normalize(target);
  if (!target || normalized === '/' || normalized === '.') throw new RequestError(400, 'ROOT_PATH_PROTECTED', '根路径不允许执行该操作');
  return target;
}
function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml; charset=utf-8';
  return 'application/octet-stream';
}
async function staticFile(res, base, relative) {
  const resolved = path.resolve(base, relative);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return sendJson(res, 403, errorBody(new RequestError(403, 'FORBIDDEN', '资源路径不合法')));
  let file;
  try {
    file = await fs.promises.open(resolved, 'r');
    if (!(await file.stat()).isFile()) {
      await file.close();
      return sendJson(res, 404, errorBody(new RequestError(404, 'NOT_FOUND', '资源不存在')));
    }
  } catch (error) {
    if (file) await file.close();
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return sendJson(res, 404, errorBody(new RequestError(404, 'NOT_FOUND', '资源不存在')));
    throw error;
  }
  res.writeHead(200, { 'Content-Type': contentType(resolved), 'Cache-Control': 'no-cache' });
  pipeline(file.createReadStream(), res, () => {});
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/health') return sendJson(res, 200, { ok: true });
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return staticFile(res, PUBLIC_DIR, 'index.html');
  if (req.method === 'GET' && (p === '/style.css' || p === '/favicon.svg')) return staticFile(res, PUBLIC_DIR, p.slice(1));
  if (req.method === 'GET' && p.startsWith('/js/')) return staticFile(res, path.join(PUBLIC_DIR, 'js'), p.slice(4));
  if (req.method === 'GET' && p.startsWith('/shared/')) return staticFile(res, SHARED_DIR, p.slice(8));
  if (p === '/cdr' || p === '/cdr/' || p.startsWith('/cdr/')) return proxy.proxyToCdr(req, res, p === '/cdr' || p === '/cdr/' ? '/' : p.slice(4));

  if (req.method === 'GET' && p === '/api/config') {
    const hdfsTimeoutMs = Math.max(1000, Number(config.hdfsTimeoutMs) || 90000);
    const hbaseTimeoutMs = Math.max(1000, Number(config.hbaseTimeoutMs) || 120000);
    return sendJson(res, 200, {
      ok: true,
      config: ssh.maskConfig(ssh.DEFAULT_CONFIG),
      connections: { ssh: ssh.maskConfig(ssh.DEFAULT_CONFIG), bigdata: bigdata.defaults(), ...database.defaults(), serviceLogs: serviceLogs.defaults(), mqPanel: mqPanel.defaults(), nacos: nacos.defaults(), voyage: voyage.defaults(), redisArchive: redisArchive.defaults() },
      configured: !config.isExample,
      errors: config.validate(),
      timeouts: { hdfsListMs: hdfsTimeoutMs + 10000, hbaseScanMs: hbaseTimeoutMs + 10000 },
    });
  }
  if (req.method === 'GET' && p === '/api/status') return sendJson(res, 200, { ok: true, connected: Boolean(ssh.conn), conn: ssh.connInfo ? ssh.maskConfig(ssh.connInfo) : null, home: ssh.home || null });
  if (req.method === 'GET' && p === '/api/bigdata/status') return sendJson(res, 200, { ok: true, ...bigdata.status() });
  if (req.method === 'POST' && p === '/api/bigdata/connect') {
    const body = await readBody(req); assertObject(body, []); const result = await bigdata.connect(); return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'POST' && p === '/api/bigdata/use-ssh') {
    const body = await readBody(req); assertObject(body, []); return sendJson(res, 200, { ok: true, ...bigdata.useSshMode() });
  }
  if (req.method === 'GET' && p === '/api/db/status') return sendJson(res, 200, { ok: true, sources: database.status(), defaults: database.defaults() });
  if (req.method === 'GET' && p === '/api/voyage/status') return sendJson(res, 200, { ok: true, ...voyage.status() });
  if (req.method === 'POST' && p === '/api/voyage/connect') {
    const body = await readBody(req); assertObject(body, ['token']);
    if (body.token !== undefined && typeof body.token !== 'string') throw new RequestError(400, 'INVALID_INPUT', 'token 必须是字符串');
    const result = await voyage.connect(body.token === undefined ? {} : { token: body.token }); return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'GET' && p === '/api/service-logs/status') return sendJson(res, 200, { ok: true, ...serviceLogs.status() });
  if (req.method === 'POST' && p === '/api/service-logs/connect') {
    const body = await readBody(req); assertObject(body, ['url', 'datasourceUid', 'username', 'password']);
    for (const field of ['url', 'datasourceUid', 'username', 'password']) if (body[field] !== undefined && typeof body[field] !== 'string') throw new RequestError(400, 'INVALID_INPUT', `${field} 必须是字符串`);
    const result = await serviceLogs.connect(body); return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'POST' && p === '/api/service-logs/services') {
    const body = await readBody(req); assertObject(body, ['range', 'from', 'to']);
    const result = await runAbortableRequest(req, res, (signal) => serviceLogs.listServices(body, { signal }), { timeoutMs: Math.max(config.serviceLogs.timeoutMs + 2000, 30000), timeoutCode: 'GRAFANA_TIMEOUT', timeoutMessage: '服务日志进程列表查询超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/service-logs/instances') {
    const body = await readBody(req); assertObject(body, ['range', 'from', 'to', 'serviceName', 'serviceNames']);
    const result = await runAbortableRequest(req, res, (signal) => serviceLogs.listInstances(body, { signal }), { timeoutMs: Math.max(config.serviceLogs.timeoutMs + 2000, 30000), timeoutCode: 'GRAFANA_TIMEOUT', timeoutMessage: '服务实例列表查询超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/service-logs/query') {
    const body = await readBody(req); assertObject(body, ['mode', 'range', 'from', 'to', 'serviceName', 'serviceNames', 'instanceId', 'severities', 'keyword', 'excludeKeyword', 'traceId', 'spanId', 'limit', 'order']);
    const result = await runAbortableRequest(req, res, (signal) => serviceLogs.queryLogs(body, { signal }), { timeoutMs: Math.max(config.serviceLogs.timeoutMs + 2000, 30000), timeoutCode: 'GRAFANA_TIMEOUT', timeoutMessage: '服务日志明细查询超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'GET' && p === '/api/mq/status') return sendJson(res, 200, { ok: true, ...mqPanel.status() });
  if (req.method === 'POST' && p === '/api/mq/connect') {
    const body = await readBody(req); assertObject(body, ['url', 'password']);
    for (const field of ['url', 'password']) if (body[field] !== undefined && typeof body[field] !== 'string') throw new RequestError(400, 'INVALID_INPUT', `${field} 必须是字符串`);
    const result = await runAbortableRequest(req, res, (signal) => mqPanel.connect(body, { signal }), { timeoutMs: Math.max(config.mqPanel.timeoutMs + 2000, 20000), timeoutCode: 'MQ_PANEL_TIMEOUT', timeoutMessage: 'MQ 面板连接超时' });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'GET' && p === '/api/mq/topics') {
    const result = await runAbortableRequest(req, res, (signal) => mqPanel.listTopics({ signal }), { timeoutMs: Math.max(config.mqPanel.timeoutMs + 2000, 20000), timeoutCode: 'MQ_PANEL_TIMEOUT', timeoutMessage: '获取 MQ Topic 列表超时' });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'POST' && p === '/api/mq/send') {
    requireSameOrigin(req);
    const body = await readBody(req); assertObject(body, ['topic', 'tag', 'keys', 'delayLevel', 'body', 'confirmed', 'password']);
    const result = await runAbortableRequest(req, res, (signal) => mqPanel.sendMessage(body, { signal }), { timeoutMs: Math.max(config.mqPanel.timeoutMs + 2000, 20000), timeoutCode: 'MQ_PANEL_TIMEOUT', timeoutMessage: 'MQ 发送请求超时，服务端投递结果未知' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'GET' && p === '/api/nacos/status') return sendJson(res, 200, { ok: true, ...nacos.status() });
  if (req.method === 'POST' && p === '/api/nacos/connect') {
    const body = await readBody(req); assertObject(body, ['url', 'namespace', 'username', 'password']);
    for (const field of ['url', 'namespace', 'username', 'password']) if (body[field] !== undefined && typeof body[field] !== 'string') throw new RequestError(400, 'INVALID_INPUT', `${field} 必须是字符串`);
    const result = await runAbortableRequest(req, res, (signal) => nacos.connect(body, { signal }), { timeoutMs: Math.max(config.nacos.timeoutMs + 2000, 20000), timeoutCode: 'NACOS_TIMEOUT', timeoutMessage: 'Nacos 连接超时' });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'POST' && p === '/api/nacos/configs') {
    const body = await readBody(req); assertObject(body, ['keyword', 'group']);
    for (const field of ['keyword', 'group']) if (body[field] !== undefined && typeof body[field] !== 'string') throw new RequestError(400, 'INVALID_INPUT', `${field} 必须是字符串`);
    const result = await runAbortableRequest(req, res, (signal) => nacos.listConfigs(body, { signal }), { timeoutMs: Math.max(config.nacos.timeoutMs + 2000, 20000), timeoutCode: 'NACOS_TIMEOUT', timeoutMessage: '读取 Nacos 配置列表超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/nacos/config/detail') {
    const body = await readBody(req); assertObject(body, ['dataId', 'group']);
    const result = await runAbortableRequest(req, res, (signal) => nacos.getConfig(body, { signal }), { timeoutMs: Math.max(config.nacos.timeoutMs + 2000, 20000), timeoutCode: 'NACOS_TIMEOUT', timeoutMessage: '读取 Nacos 配置详情超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/nacos/config/save') {
    requireSameOrigin(req);
    const body = await readBody(req); assertObject(body, ['mode', 'dataId', 'group', 'type', 'content', 'appName', 'desc', 'expectedMd5', 'confirmed']);
    const result = await runAbortableRequest(req, res, (signal) => nacos.saveConfig(body, { signal }), { timeoutMs: Math.max(config.nacos.timeoutMs + 5000, 25000), timeoutCode: 'NACOS_PUBLISH_TIMEOUT', timeoutMessage: '发布请求超时，远端是否已生效未知，请刷新确认' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/nacos/history') {
    const body = await readBody(req); assertObject(body, ['dataId', 'group', 'pageNo', 'pageSize']);
    const result = await runAbortableRequest(req, res, (signal) => nacos.listHistory(body, { signal }), { timeoutMs: Math.max(config.nacos.timeoutMs + 2000, 20000), timeoutCode: 'NACOS_TIMEOUT', timeoutMessage: '读取 Nacos 历史版本超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/nacos/history/detail') {
    const body = await readBody(req); assertObject(body, ['nid', 'dataId', 'group']);
    const result = await runAbortableRequest(req, res, (signal) => nacos.getHistoryDetail(body, { signal }), { timeoutMs: Math.max(config.nacos.timeoutMs + 2000, 20000), timeoutCode: 'NACOS_TIMEOUT', timeoutMessage: '读取 Nacos 历史版本详情超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-snapshot/search') {
    const body = await readBody(req); assertObject(body, ['query', 'cursor']);
    const result = await runQueryRequest(req, res, (signal) => redisSnapshots.search(body, signal));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-snapshot/detail') {
    const body = await readBody(req); assertObject(body, ['key', 'cursor']);
    const result = await runQueryRequest(req, res, (signal) => redisSnapshots.detail(body, signal));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-snapshot/mutate') {
    requireSameOrigin(req); const body = await readBody(req); assertObject(body, ['key', 'action', 'type', 'previous', 'value', 'confirmed']);
    const result = await runQueryRequest(req, res, (signal) => redisSnapshots.mutate(body, signal));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-index/lookup') {
    const body = await readBody(req); assertObject(body, ['inputType', 'value']);
    const result = await runQueryRequest(req, res, (signal) => redisIndexes.lookup(body.inputType, body.value, { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-index/preview') {
    const body = await readBody(req); assertObject(body, ['productInstanceId']);
    const result = await runQueryRequest(req, res, (signal) => redisIndexes.preview(requireString(body.productInstanceId, 'productInstanceId'), { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-index/apply') {
    requireSameOrigin(req); const body = await readBody(req); assertObject(body, ['previewId', 'confirmed']);
    const result = await runQueryRequest(req, res, (signal) => redisIndexes.apply(requireString(body.previewId, 'previewId'), body.confirmed, { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'GET' && p === '/api/redis-sync/status') return sendJson(res, 200, { ok: true, tables: SYNC_TABLES.map(({ table, group }) => ({ table, group })), schema: 'bill_inmemory', mode: 'fields-and-direct-subscriptions' });
  if (req.method === 'POST' && p === '/api/redis-sync/preview') {
    const body = await readBody(req); assertObject(body, ['key', 'tables', 'timestampZone']);
    const result = await runQueryRequest(req, res, (signal) => redisSync.preview(requireString(body.key, 'key'), { tables: body.tables, timestampZone: body.timestampZone }, { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-sync/history') {
    const body = await readBody(req); assertObject(body, ['key']);
    return sendJson(res, 200, { ok: true, result: await redisSync.history(requireString(body.key, 'key')) });
  }
  if (req.method === 'POST' && p === '/api/redis-sync/apply') {
    requireSameOrigin(req); const body = await readBody(req); assertObject(body, ['previewId', 'confirmed']);
    const result = await runQueryRequest(req, res, (signal) => redisSync.apply(requireString(body.previewId, 'previewId'), body.confirmed, { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/redis-sync/restore') {
    requireSameOrigin(req); const body = await readBody(req); assertObject(body, ['backupId', 'confirmed']);
    const result = await runQueryRequest(req, res, (signal) => redisSync.restore(requireString(body.backupId, 'backupId'), body.confirmed, { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/db/connect') {
    const body = await readBody(req); assertObject(body, ['source', 'host', 'port', 'username', 'password', 'database']);
    const source = requireString(body.source, 'source');
    for (const field of ['host', 'username', 'password', 'database']) if (body[field] !== undefined && typeof body[field] !== 'string') throw new RequestError(400, 'INVALID_INPUT', `${field} 必须是字符串`);
    if (body.port !== undefined && (!Number.isInteger(Number(body.port)) || Number(body.port) < 1 || Number(body.port) > 65535)) throw new RequestError(400, 'INVALID_INPUT', 'port 必须是 1-65535 的整数');
    const connected = await database.connect(source, body); return sendJson(res, 200, { ok: true, source: source.toLowerCase(), config: connected });
  }
  if (req.method === 'POST' && p === '/api/query/phone') {
    const body = await readBody(req); assertObject(body, ['phone', 'source', 'schema']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryPhone(queryManager(source), requireString(body.phone, 'phone'), { signal, source, schema })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/relations') {
    const body = await readBody(req); assertObject(body, ['mode', 'id', 'peerProductInstanceId', 'peerAccountId']);
    const result = await runQueryRequest(req, res, (signal) => queryArchiveRelations(database, body, { signal }));
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/product-instance') {
    const body = await readBody(req); assertObject(body, ['productInstanceId', 'source', 'schema', 'rootOnly']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    if (body.rootOnly !== undefined && typeof body.rootOnly !== 'boolean') throw new RequestError(400, 'INVALID_INPUT', 'rootOnly 必须是布尔值');
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryProductInstance(queryManager(source), requireString(body.productInstanceId, 'productInstanceId'), { signal, source, schema, rootOnly: body.rootOnly })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/threshold') {
    const body = await readBody(req); assertObject(body, ['aProductInstanceId', 'source', 'schema']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryThreshold(queryManager(source), requireString(body.aProductInstanceId, 'aProductInstanceId'), { signal, source, schema })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/customer-products') {
    const body = await readBody(req); assertObject(body, ['customerId', 'source', 'schema']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryCustomerProducts(queryManager(source), body.customerId, { signal, source, schema })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/account-candidates') {
    const body = await readBody(req); assertObject(body, ['productInstanceId', 'customerId', 'source', 'schema']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryAccountCandidates(queryManager(source), body, { signal, source, schema })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/event-type') {
    const body = await readBody(req); assertObject(body, ['eventTypeId', 'source', 'schema', 'offerName']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    const offerName = body.offerName === undefined ? undefined : requireString(body.offerName, 'offerName');
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryEventType(queryManager(source), requireString(body.eventTypeId, 'eventTypeId'), { signal, source, schema, offerName })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/offer') {
    const body = await readBody(req); assertObject(body, ['offerId', 'source', 'schema']); const source = requireQuerySource(body.source); const schema = requireQuerySchema(body.schema, source);
    const result = await runQueryRequest(req, res, (signal) => phoneQuery.queryOffer(queryManager(source), requireString(body.offerId, 'offerId'), { signal, source, schema })); return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/query/redis') {
    const body = await readBody(req); assertObject(body, ['key']);
    const result = await runQueryRequest(req, res, (signal) => redisArchive.query(requireString(body.key, 'key'), { signal }), { timeoutMs: config.redisArchive.timeoutMs + 1000, timeoutCode: 'REDIS_QUERY_TIMEOUT', timeoutMessage: 'Redis 档案查询超时' });
    return sendJson(res, 200, { ok: true, result });
  }
  if (req.method === 'POST' && p === '/api/connect') {
    const body = await readBody(req); assertObject(body, ['host', 'port', 'username', 'password']);
    if (body.host !== undefined && typeof body.host !== 'string') throw new RequestError(400, 'INVALID_INPUT', 'host 必须是字符串');
    if (body.port !== undefined && (!Number.isInteger(Number(body.port)) || Number(body.port) < 1 || Number(body.port) > 65535)) throw new RequestError(400, 'INVALID_INPUT', 'port 必须是 1-65535 的整数');
    if (body.username !== undefined && typeof body.username !== 'string') throw new RequestError(400, 'INVALID_INPUT', 'username 必须是字符串');
    if (body.password !== undefined && typeof body.password !== 'string') throw new RequestError(400, 'INVALID_INPUT', 'password 必须是字符串');
    const cfg = await ssh.connect(body);
    let home = '~';
    try { const result = await ssh.execCommand('echo $HOME'); home = result.stdout?.trim().split('\n').pop() || '~'; } catch (_) {}
    return sendJson(res, 200, { ok: true, config: cfg, home });
  }
  if (req.method === 'POST' && p === '/api/sftp/list') {
    const body = await readBody(req); assertObject(body, ['path']); requireConnected(); if (body.path !== undefined && typeof body.path !== 'string') throw new RequestError(400, 'INVALID_INPUT', 'path 必须是字符串');
    const target = ssh.expandTilde(body.path || '~'); const abs = await sftp.sftpRealpath(target); const items = await sftp.sftpList(abs);
    return sendJson(res, 200, { ok: true, path: abs, items });
  }
  if (req.method === 'POST' && p === '/api/sftp/preview') {
    const body = await readBody(req); assertObject(body, ['path', 'maxBytes']); requireConnected();
    const target = safeRemotePath(body.path); const result = await sftp.sftpPreview(target, body.maxBytes);
    return sendJson(res, 200, { ok: true, path: target, ...result });
  }
  if (req.method === 'POST' && p === '/api/sftp/mkdir') {
    const body = await readBody(req); assertObject(body, ['path']); requireConnected(); const target = safeRemotePath(body.path); await sftp.sftpMkdir(target); return sendJson(res, 201, { ok: true, path: target });
  }
  if (req.method === 'POST' && p === '/api/sftp/touch') {
    const body = await readBody(req); assertObject(body, ['path']); requireConnected(); const target = safeRemotePath(body.path); await sftp.sftpTouch(target); return sendJson(res, 201, { ok: true, path: target });
  }
  if (req.method === 'POST' && p === '/api/sftp/delete') {
    const body = await readBody(req); assertObject(body, ['path', 'kind', 'confirmed']); requireConnected();
    const kind = body.kind === 'dir' ? 'dir' : body.kind === 'file' ? 'file' : null;
    if (!kind) throw new RequestError(400, 'INVALID_INPUT', 'kind 必须是 file 或 dir');
    if (body.confirmed !== true) throw new RequestError(409, 'CONFIRMATION_REQUIRED', '删除操作需要确认');
    const target = safeRemotePath(body.path); await sftp.sftpDelete(target, kind); return sendJson(res, 200, { ok: true, path: target, kind });
  }
  if (req.method === 'POST' && p === '/api/sftp/upload') {
    requireConnected();
    const dir = ssh.expandTilde(requireString(req.headers['x-target-dir'], 'x-target-dir'));
    const fileName = decodeURIComponent(requireString(req.headers['x-file-name'], 'x-file-name'));
    if (/[\\/]/.test(fileName)) throw new RequestError(400, 'INVALID_INPUT', '文件名不能包含路径分隔符');
    const buffer = await readRawBody(req, config.uploadMaxBytes || 50 * 1024 * 1024);
    if (!buffer.length) throw new RequestError(400, 'EMPTY_FILE', '不能上传空文件');
    const result = await sftp.sftpUpload(dir, fileName, buffer); return sendJson(res, 200, { ok: true, ...result });
  }
  if (req.method === 'GET' && p === '/api/sftp/download') {
    requireConnected();
    const filePath = ssh.expandTilde(requireString(url.searchParams.get('path'), 'path'));
    const fileName = filePath.split('/').filter(Boolean).pop() || 'download.bin';
    return sftp.withSftp(async (channel) => {
      const stat = await new Promise((resolve, reject) => channel.stat(filePath, (err, value) => err ? reject(err) : resolve(value)));
      if (res.destroyed) return;
      if (!stat.isFile()) throw new RequestError(400, 'NOT_A_FILE', '该路径不是普通文件');
      const stream = channel.createReadStream(filePath);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}` });
      // Pipeline propagates a browser close to the remote source and preserves backpressure.
      // Once the response starts, retrying would duplicate bytes or send a second header.
      await new Promise((resolve, reject) => pipeline(stream, res, (err) => err ? reject(err) : resolve()));
    }, { retry: false });
  }
  if (req.method === 'POST' && p === '/api/hdfs/list') {
    const body = await readBody(req); assertObject(body, ['path']); const target = String(body.path || '/').trim() || '/'; if (!target.startsWith('/')) throw new RequestError(400, 'INVALID_INPUT', 'HDFS 路径必须以 / 开头');
    if (bigdata.usingClient()) {
      const result = await runAbortableRequest(req, res, (signal) => bigdata.hdfsList(target, { signal }), { timeoutMs: Math.max(Number(config.bigdataClient.timeoutMs) || 30000, 90000), timeoutCode: 'HDFS_TIMEOUT', timeoutMessage: 'HDFS 列目录超时' });
      return sendJson(res, 200, { ok: true, ...result, path: result.path || target, items: Array.isArray(result.items) ? result.items : [], source: 'client' });
    }
    requireConnected(); const started = Date.now(); const items = await runAbortableRequest(req, res, (signal) => hdfs.hdfsList(target, { signal }), { timeoutMs: config.hdfsTimeoutMs || 90000, timeoutCode: 'HDFS_TIMEOUT', timeoutMessage: 'HDFS 列目录超时' }); return sendJson(res, 200, { ok: true, path: target, items, source: 'ssh-cli', cached: false, readAt: new Date().toISOString(), durationMs: Date.now() - started });
  }
  if (req.method === 'POST' && p === '/api/hdfs/preview') {
    const body = await readBody(req); assertObject(body, ['path', 'maxBytes']); const target = requireString(body.path, 'path');
    if (bigdata.usingClient()) { const result = await runAbortableRequest(req, res, (signal) => bigdata.hdfsPreview(target, body.maxBytes, { signal }), { timeoutMs: Math.max(Number(config.bigdataClient.timeoutMs) || 30000, 90000), timeoutCode: 'HDFS_TIMEOUT', timeoutMessage: 'HDFS 文件预览超时' }); return sendJson(res, 200, { ok: true, path: target, source: 'client', ...result }); }
    requireConnected(); const started = Date.now(); const result = await runAbortableRequest(req, res, (signal) => hdfs.hdfsPreview(target, body.maxBytes, { signal }), { timeoutMs: config.hdfsTimeoutMs || 90000, timeoutCode: 'HDFS_TIMEOUT', timeoutMessage: 'HDFS 文件预览超时' }); return sendJson(res, 200, { ok: true, path: target, source: 'ssh-cli', cached: false, readAt: new Date().toISOString(), durationMs: Date.now() - started, ...result });
  }
  if (req.method === 'POST' && p === '/api/hdfs/upload') {
    const body = await readBody(req); assertObject(body, ['localPath', 'hdfsDir']); requireConnected();
    const localPath = ssh.expandTilde(requireString(body.localPath, 'localPath'));
    const hdfsDir = requireString(body.hdfsDir, 'hdfsDir'); if (!hdfsDir.startsWith('/')) throw new RequestError(400, 'INVALID_INPUT', 'HDFS 目标目录必须以 / 开头');
    if (bigdata.usingClient()) { const result = await runAbortableRequest(req, res, (signal) => bigdata.hdfsUpload(localPath, hdfsDir, { signal }), { timeoutMs: 210000, timeoutCode: 'HDFS_TIMEOUT', timeoutMessage: 'HDFS 上传超时' }); return sendJson(res, 200, { ok: true, ...result, source: 'client' }); }
    const result = await hdfs.hdfsUpload(localPath, hdfsDir); return sendJson(res, 200, { ok: true, ...result });
  }
  // 常驻客户端服务没有新建接口，这两个操作固定走 SSH 命令链路，因此需要 SSH 已连接
  if (req.method === 'POST' && (p === '/api/hdfs/mkdir' || p === '/api/hdfs/touch')) {
    const body = await readBody(req); assertObject(body, ['dir', 'name']); requireConnected();
    const dir = requireString(body.dir, 'dir'); if (!dir.startsWith('/')) throw new RequestError(400, 'INVALID_INPUT', 'HDFS 目录必须以 / 开头');
    const name = requireString(body.name, 'name', { allowEmpty: false });
    if (/[\\/]/.test(name) || name === '.' || name === '..') throw new RequestError(400, 'INVALID_INPUT', '名称不能包含路径分隔符，也不能是 . 或 ..');
    const result = p.endsWith('/mkdir') ? await hdfs.hdfsMkdir(dir, name) : await hdfs.hdfsTouch(dir, name);
    return sendJson(res, 200, { ok: true, ...result, source: 'ssh-cli' });
  }
  if (req.method === 'POST' && p === '/api/hdfs/delete') {
    const body = await readBody(req); assertObject(body, ['path', 'kind', 'confirmed']);
    const target = requireString(body.path, 'path'); if (!target.startsWith('/')) throw new RequestError(400, 'INVALID_INPUT', 'HDFS 路径必须以 / 开头');
    if (target === '/') throw new RequestError(400, 'HDFS_ROOT_DELETE_BLOCKED', 'HDFS 根目录不允许删除');
    const kind = body.kind === 'file' ? 'file' : body.kind === 'dir' ? 'dir' : null; if (!kind) throw new RequestError(400, 'INVALID_INPUT', 'kind 必须是 file 或 dir');
    if (body.confirmed !== true) throw new RequestError(409, 'CONFIRMATION_REQUIRED', 'HDFS 删除操作需要确认');
    if (bigdata.usingClient()) { const result = await runAbortableRequest(req, res, (signal) => bigdata.hdfsDelete(target, kind, { signal }), { timeoutMs: Math.max(Number(config.bigdataClient.timeoutMs) || 30000, 90000), timeoutCode: 'HDFS_TIMEOUT', timeoutMessage: 'HDFS 删除超时' }); return sendJson(res, 200, { ok: true, ...result, source: 'client' }); }
    requireConnected(); const result = await hdfs.hdfsDelete(target, kind); return sendJson(res, 200, { ok: true, ...result, source: 'ssh-cli' });
  }
  if (req.method === 'GET' && p === '/api/hdfs/download') {
    const hpath = String(url.searchParams.get('path') || '').trim(); if (!hpath.startsWith('/')) throw new RequestError(400, 'INVALID_INPUT', '缺少合法的 HDFS 路径');
    if (bigdata.usingClient()) { const controller = new AbortController(); const abort = () => controller.abort(); req.once('aborted', abort); res.once('close', abort); try { return await bigdata.pipeHdfsDownload(hpath, res, { signal: controller.signal }); } finally { req.off('aborted', abort); res.off('close', abort); } }
    requireConnected(); const fileName = hpath.split('/').filter(Boolean).pop() || 'download.bin';
    return new Promise((resolve) => ssh.conn.exec('hadoop fs -cat ' + hdfs.shellQuote(hpath), (err, stream) => {
      if (err) { sendError(res, new RequestError(502, 'HDFS_EXEC_FAILED', err.message, true)); resolve(); return; }
      void relayCommandDownload(stream, res, {
        begin: () => res.writeHead(200, { 'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}` }),
        fail: (detail, code) => sendError(res, new RequestError(/is a directory/i.test(detail) ? 400 : 404,
          'HDFS_DOWNLOAD_FAILED', detail || `下载失败（退出码 ${code ?? '未知'}）`, true)),
      }).then(resolve);
    }));
  }
  if (req.method === 'POST' && p === '/api/hbase/list') {
    const body = await readBody(req); assertObject(body, ['path', 'refresh']); const target = String(body.path || '/').trim() || '/';
    if (body.refresh !== undefined && typeof body.refresh !== 'boolean') throw new RequestError(400, 'INVALID_INPUT', 'refresh 必须是布尔值');
    if (bigdata.usingClient()) { const result = await runAbortableRequest(req, res, (signal) => bigdata.hbaseList(target, { refresh: Boolean(body.refresh), signal }), { timeoutMs: Math.max(Number(config.bigdataClient.timeoutMs) || 30000, 90000), timeoutCode: 'HBASE_TIMEOUT', timeoutMessage: 'HBase 列表读取超时' }); return sendJson(res, 200, { ok: true, ...result, path: result.path || target, items: Array.isArray(result.items) ? result.items : [], source: 'client' }); }
    requireConnected(); const started = Date.now(); const result = await runAbortableRequest(req, res, (signal) => hbase.hbaseList(target, { signal }), { timeoutMs: config.hbaseTimeoutMs || 120000, timeoutCode: 'HBASE_TIMEOUT', timeoutMessage: 'HBase 列表读取超时' }); return sendJson(res, 200, { ok: true, path: result.path, items: result.items, source: 'ssh-cli', cached: false, readAt: new Date().toISOString(), durationMs: Date.now() - started });
  }
  if (req.method === 'POST' && p === '/api/hbase/scan') {
    const body = await readBody(req); assertObject(body, ['path', 'limit']); const target = requireString(body.path, 'path'); const limit = Math.min(Math.max(Number(body.limit) || 20, 1), 200);
    if (bigdata.usingClient()) { const result = await runAbortableRequest(req, res, (signal) => bigdata.hbaseScan(target, limit, { signal }), { timeoutMs: 130000, timeoutCode: 'HBASE_TIMEOUT', timeoutMessage: 'HBase 扫描超时' }); return sendJson(res, 200, { ok: true, ...result, source: 'client' }); }
    requireConnected(); const started = Date.now(); const result = await runAbortableRequest(req, res, (signal) => hbase.hbaseScan(target, limit, { signal }), { timeoutMs: config.hbaseTimeoutMs || 120000, timeoutCode: 'HBASE_TIMEOUT', timeoutMessage: 'HBase 扫描超时' }); return sendJson(res, 200, { ok: true, ...result, source: 'ssh-cli', cached: false, readAt: new Date().toISOString(), durationMs: Date.now() - started });
  }
  if (req.method === 'POST' && p === '/api/hbase/get') {
    const body = await readBody(req); assertObject(body, ['path', 'rowKey']); const target = requireString(body.path, 'path'); const rowKey = requireString(body.rowKey, 'rowKey');
    if (!bigdata.usingClient()) throw new RequestError(409, 'BIGDATA_CLIENT_REQUIRED', 'RowKey 精确查询需要切换到 HDFS/HBase 客户端服务');
    const result = await runAbortableRequest(req, res, (signal) => bigdata.hbaseGet(target, rowKey, { signal }), { timeoutMs: 60000, timeoutCode: 'HBASE_TIMEOUT', timeoutMessage: 'HBase RowKey 查询超时' });
    return sendJson(res, 200, { ok: true, ...result, source: 'client' });
  }
  return sendError(res, new RequestError(404, 'NOT_FOUND', `接口不存在: ${p}`));
}

function createServer({ token = '' } = {}) {
  if (!token) throw new Error('createServer 需要会话 token（桌面会话模式为唯一模式）');
  return http.createServer((req, res) => {
    if (req.headers['x-workbench-token'] !== token || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) {
      return sendError(res, new RequestError(403, 'DESKTOP_SESSION_REQUIRED', '桌面会话验证失败'));
    }
    handle(req, res).catch((error) => sendError(res, error));
  });
}
async function shutdownServices() {
  bigdata.disconnect();
  ssh.disconnect();
  await Promise.allSettled([database.closeAll(), voyage.disconnect(), serviceLogs.disconnect(), mqPanel.disconnect(), nacos.disconnect()]);
}
module.exports = { createServer, shutdownServices, handle, RequestError, asRequestError, MAX_BODY_BYTES, voyage, serviceLogs, mqPanel, nacos, bigdata };

'use strict';

const DEFAULT_GRAFANA_URL = 'http://10.11.2.99:23000';
const DEFAULT_DATASOURCE_UID = 'efqvy8aew3qbkf';
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_SERVICES = 500;
const MAX_SERVICE_GROUP_SIZE = 50;
const MAX_INSTANCES = 200;
const DEFAULT_LIMIT = 500;
const DEFAULT_TRACE_LIMIT = 1000;
const MAX_LIMIT = 5000;
const MAX_TEXT_LENGTH = 500;
const MAX_RANGE_MS = 31 * 24 * 3600 * 1000;
// Compensate for slight skew between Doris NOW() and log collector timestamps when querying up to "now".
const FUTURE_BUFFER_MS = 2 * 60 * 1000;
const UTC8_OFFSET_MS = 8 * 3600 * 1000;
const LOG_TABLE = 'oteldb.otel_logs';
const DATASOURCE_UID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATETIME_UTC8_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/;

const RANGE_PRESETS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 3600 * 1000,
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
});

class ServiceLogsError extends Error {
  constructor(status, code, message, retryable = false, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

function normalizeUrl(raw) {
  const text = String(raw || '').trim().replace(/\/+$/, '');
  if (!text) return '';
  let parsed;
  try { parsed = new URL(text); } catch (_) { return ''; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return '';
  return text;
}

function maskConfig(config = {}) {
  const url = normalizeUrl(config.url);
  const datasourceUid = String(config.datasourceUid || '').trim();
  const validUid = DATASOURCE_UID_RE.test(datasourceUid);
  const username = String(config.username || '').trim();
  const hasPassword = Boolean(String(config.password || ''));
  return {
    url: url || String(config.url || '').trim(),
    datasourceUid,
    username,
    hasPassword,
    baseConfigured: Boolean(url && validUid),
    configured: Boolean(url && validUid && username && hasPassword),
    timeoutMs: Math.max(1000, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS),
  };
}

function escapeSqlString(value, maxLength = MAX_TEXT_LENGTH) {
  if (typeof value !== 'string') throw new ServiceLogsError(400, 'INVALID_INPUT', '日志查询参数必须是字符串');
  if (value.length > maxLength) throw new ServiceLogsError(400, 'INVALID_INPUT', `日志查询参数长度不能超过 ${maxLength} 个字符`);
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\0/g, '\\0')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\x1a/g, '\\Z');
  return `'${escaped}'`;
}

function escapeLikePattern(value, maxLength = MAX_TEXT_LENGTH) {
  if (typeof value !== 'string') throw new ServiceLogsError(400, 'INVALID_INPUT', '关键字必须是字符串');
  if (value.length > maxLength) throw new ServiceLogsError(400, 'INVALID_INPUT', `关键字长度不能超过 ${maxLength} 个字符`);
  const escapedWildcards = value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return escapeSqlString(`%${escapedWildcards}%`, maxLength * 2 + 2);
}

function formatUtc8(ms) {
  const date = new Date(ms + UTC8_OFFSET_MS);
  if (Number.isNaN(date.getTime())) throw new ServiceLogsError(400, 'INVALID_TIME_RANGE', '时间范围格式无效');
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function parseUtc8DateTime(value, label) {
  const text = String(value || '').trim();
  const match = DATETIME_UTC8_RE.exec(text);
  if (!match) throw new ServiceLogsError(400, 'INVALID_TIME_RANGE', `${label} 格式需为 YYYY-MM-DD HH:mm:ss（UTC+8）`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - UTC8_OFFSET_MS;
  const check = new Date(utcMs + UTC8_OFFSET_MS);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    throw new ServiceLogsError(400, 'INVALID_TIME_RANGE', `${label} 不是有效的日期时间`);
  }
  const pad = (n) => String(n).padStart(2, '0');
  const fraction = match[7] ? `.${match[7]}` : '';
  return { ms: utcMs, text: `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}` };
}

function resolveTimeWindow(params = {}, nowMs = Date.now()) {
  const range = params.range === undefined || params.range === '' ? '1h' : String(params.range).trim();
  if (range === 'custom') {
    const start = parseUtc8DateTime(params.from, '开始时间');
    const end = parseUtc8DateTime(params.to, '结束时间');
    if (start.ms > end.ms) throw new ServiceLogsError(400, 'INVALID_TIME_RANGE', '开始时间不能晚于结束时间');
    if (end.ms - start.ms > MAX_RANGE_MS) throw new ServiceLogsError(400, 'INVALID_TIME_RANGE', '自定义时间跨度不能超过 31 天');
    return { range: 'custom', from: start.text, to: end.text, fromMs: start.ms, toMs: end.ms };
  }
  const duration = RANGE_PRESETS[range];
  if (!duration) throw new ServiceLogsError(400, 'INVALID_TIME_RANGE', `不支持的时间范围：${range}`);
  const fromMs = nowMs - duration;
  const toMs = nowMs + FUTURE_BUFFER_MS;
  return { range, from: formatUtc8(fromMs), to: formatUtc8(toMs), fromMs, toMs };
}

function normalizeServiceScope(params = {}, { required = false } = {}) {
  const list = [];
  if (params.serviceNames !== undefined) {
    if (!Array.isArray(params.serviceNames)) throw new ServiceLogsError(400, 'INVALID_INPUT', 'serviceNames 必须是字符串数组');
    for (const item of params.serviceNames) {
      if (typeof item !== 'string' || !item.trim()) throw new ServiceLogsError(400, 'INVALID_INPUT', 'serviceNames 只能包含非空服务名');
      const trimmed = item.trim();
      if (!list.includes(trimmed)) list.push(trimmed);
    }
    if (list.length > MAX_SERVICE_GROUP_SIZE) throw new ServiceLogsError(400, 'INVALID_INPUT', `单次最多同时查询 ${MAX_SERVICE_GROUP_SIZE} 个进程`);
  }
  if (params.serviceName !== undefined && params.serviceName !== null && params.serviceName !== '') {
    if (typeof params.serviceName !== 'string') throw new ServiceLogsError(400, 'INVALID_INPUT', 'serviceName 必须是字符串');
    const trimmed = params.serviceName.trim();
    if (trimmed && !list.includes(trimmed)) list.unshift(trimmed);
  }
  if (required && !list.length) throw new ServiceLogsError(400, 'INVALID_INPUT', '请先选择进程或应用分组');
  return list;
}

function serviceScopeClause(names) {
  if (!names.length) return '';
  if (names.length === 1) return `service_name = ${escapeSqlString(names[0], 200)}`;
  return `service_name IN (${names.map((name) => escapeSqlString(name, 200)).join(', ')})`;
}

function detectEnvironment(serviceName) {
  const text = String(serviceName || '');
  if (/(?:^|-)test(?:-|$)/i.test(text)) return 'test';
  if (/(?:^|-)dev(?:-|$)/i.test(text)) return 'dev';
  if (/(?:^|-)prod(?:-|$)/i.test(text)) return 'prod';
  return 'other';
}

function cleanVariantText(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      return typeof parsed === 'string' ? parsed.trim() : text;
    } catch (_) { return text; }
  }
  return text === 'null' ? '' : text;
}

function parseJsonAttribute(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  const text = String(value).trim();
  if (!text || text === 'null' || text === '{}') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : text;
  } catch (_) {
    return text;
  }
}

function buildServicesSql(window) {
  return [
    'SELECT',
    '  service_name,',
    "  MAX(CAST(log_attributes['log.app_name'] AS STRING)) AS app_name,",
    "  MAX(CAST(resource_attributes['k8s.namespace.name'] AS STRING)) AS namespace_name,",
    '  COUNT(*) AS total_count,',
    "  SUM(CASE WHEN severity_text = 'ERROR' THEN 1 ELSE 0 END) AS error_count,",
    "  SUM(CASE WHEN severity_text = 'WARN' THEN 1 ELSE 0 END) AS warn_count,",
    '  COUNT(DISTINCT service_instance_id) AS instance_count,',
    '  CAST(MAX(timestamp) AS STRING) AS last_timestamp',
    `FROM ${LOG_TABLE}`,
    `WHERE timestamp BETWEEN ${escapeSqlString(window.from, 32)} AND ${escapeSqlString(window.to, 32)}`,
    'GROUP BY service_name',
    'ORDER BY last_timestamp DESC',
    `LIMIT ${MAX_SERVICES + 1}`,
  ].join('\n');
}

function buildInstancesSql(window, serviceNames) {
  return [
    'SELECT',
    '  service_instance_id,',
    '  COUNT(*) AS total_count',
    `FROM ${LOG_TABLE}`,
    `WHERE timestamp BETWEEN ${escapeSqlString(window.from, 32)} AND ${escapeSqlString(window.to, 32)}`,
    `  AND ${serviceScopeClause(serviceNames)}`,
    'GROUP BY service_instance_id',
    'ORDER BY service_instance_id ASC',
    `LIMIT ${MAX_INSTANCES + 1}`,
  ].join('\n');
}

function normalizeOptionalString(value, field, maxLength = MAX_TEXT_LENGTH) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ServiceLogsError(400, 'INVALID_INPUT', `${field} 必须是字符串`);
  if (value.length > maxLength) throw new ServiceLogsError(400, 'INVALID_INPUT', `${field} 长度不能超过 ${maxLength} 个字符`);
  return value;
}

function normalizeSeverities(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new ServiceLogsError(400, 'INVALID_INPUT', 'severities 必须是字符串数组');
  if (!value.length) return null;
  if (value.length > 20) throw new ServiceLogsError(400, 'INVALID_INPUT', '日志级别筛选数量过多');
  const unique = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 32) throw new ServiceLogsError(400, 'INVALID_INPUT', '日志级别格式无效');
    if (!unique.includes(item)) unique.push(item);
  }
  return unique;
}

function buildLogsQuery(params = {}, nowMs = Date.now()) {
  const mode = params.mode === undefined || params.mode === '' ? 'service' : String(params.mode).trim().toLowerCase();
  if (!['service', 'trace'].includes(mode)) throw new ServiceLogsError(400, 'INVALID_INPUT', 'mode 必须是 service 或 trace');
  const window = resolveTimeWindow(params, nowMs);
  const serviceNames = mode === 'trace' ? [] : normalizeServiceScope(params, { required: true });
  const instanceId = mode === 'trace' ? '' : normalizeOptionalString(params.instanceId, 'instanceId', 200).trim();
  const severities = normalizeSeverities(params.severities);
  const keyword = normalizeOptionalString(params.keyword, 'keyword', MAX_TEXT_LENGTH).trim();
  const excludeKeyword = normalizeOptionalString(params.excludeKeyword, 'excludeKeyword', MAX_TEXT_LENGTH).trim();
  const traceId = normalizeOptionalString(params.traceId, 'traceId', 200).trim();
  const spanId = normalizeOptionalString(params.spanId, 'spanId', 200).trim();
  if (mode === 'trace' && !traceId) throw new ServiceLogsError(400, 'INVALID_INPUT', 'Trace 跨进程反查需要填写 traceId');
  const defaultLimit = mode === 'trace' ? DEFAULT_TRACE_LIMIT : DEFAULT_LIMIT;
  const rawLimit = params.limit === undefined || params.limit === '' ? defaultLimit : Number(params.limit);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LIMIT) {
    throw new ServiceLogsError(400, 'INVALID_INPUT', `limit 必须是 1-${MAX_LIMIT} 的整数`);
  }
  const order = params.order === undefined || params.order === ''
    ? (mode === 'trace' ? 'asc' : 'desc')
    : String(params.order).trim().toLowerCase();
  if (!['asc', 'desc'].includes(order)) throw new ServiceLogsError(400, 'INVALID_INPUT', 'order 必须是 asc 或 desc');

  const where = [`timestamp BETWEEN ${escapeSqlString(window.from, 32)} AND ${escapeSqlString(window.to, 32)}`];
  if (serviceNames.length) where.push(serviceScopeClause(serviceNames));
  if (instanceId) where.push(`service_instance_id = ${escapeSqlString(instanceId, 200)}`);
  if (severities) where.push(`severity_text IN (${severities.map((level) => escapeSqlString(level, 32)).join(', ')})`);
  if (keyword) where.push(`body LIKE ${escapeLikePattern(keyword)}`);
  if (excludeKeyword) where.push(`(body IS NULL OR body NOT LIKE ${escapeLikePattern(excludeKeyword)})`);
  if (traceId) where.push(`trace_id = ${escapeSqlString(traceId, 200)}`);
  if (spanId) where.push(`span_id = ${escapeSqlString(spanId, 200)}`);

  // For service mode always fetch the newest matching rows before optional ascending sort in Node.
  const sqlOrder = mode === 'trace' ? (order === 'desc' ? 'DESC' : 'ASC') : 'DESC';
  const sql = [
    'SELECT',
    '  CAST(timestamp AS STRING) AS timestamp,',
    '  service_name,',
    '  service_instance_id,',
    '  severity_text,',
    '  scope_name,',
    '  trace_id,',
    '  span_id,',
    '  body,',
    '  CAST(log_attributes AS STRING) AS log_attributes,',
    '  CAST(resource_attributes AS STRING) AS resource_attributes',
    `FROM ${LOG_TABLE}`,
    `WHERE ${where.join('\n  AND ')}`,
    `ORDER BY timestamp ${sqlOrder}`,
    `LIMIT ${rawLimit + 1}`,
  ].join('\n');

  return { mode, window, serviceNames, instanceId, severities, keyword, excludeKeyword, traceId, spanId, limit: rawLimit, order, reverseAfterSlice: mode === 'service' && order === 'asc', sql };
}

function parseGrafanaFrame(payload, refId = 'A') {
  const result = payload?.results?.[refId];
  if (!result || typeof result !== 'object') {
    throw new ServiceLogsError(502, 'GRAFANA_INVALID_RESPONSE', 'Grafana 查询响应缺少结果集', true);
  }
  if (result.error) {
    throw new ServiceLogsError(502, 'GRAFANA_QUERY_FAILED', String(result.error), false);
  }
  const frame = Array.isArray(result.frames) ? result.frames[0] : null;
  if (!frame) return [];
  const fields = Array.isArray(frame.schema?.fields) ? frame.schema.fields : null;
  const values = Array.isArray(frame.data?.values) ? frame.data.values : null;
  if (!fields || !values) {
    throw new ServiceLogsError(502, 'GRAFANA_INVALID_RESPONSE', 'Grafana 数据帧缺少 fields 或 values', true);
  }
  if (!fields.length || !values.length) return [];
  const rowCount = Array.isArray(values[0]) ? values[0].length : 0;
  const rows = new Array(rowCount);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row = {};
    for (let colIndex = 0; colIndex < fields.length; colIndex++) {
      row[fields[colIndex].name] = values[colIndex]?.[rowIndex] ?? null;
    }
    rows[rowIndex] = row;
  }
  return rows;
}

class ServiceLogsManager {
  constructor(config = {}, fetchImpl = globalThis.fetch, nowImpl = () => Date.now()) {
    this.config = {
      url: String(config.url ?? DEFAULT_GRAFANA_URL).trim(),
      datasourceUid: String(config.datasourceUid ?? DEFAULT_DATASOURCE_UID).trim(),
      username: String(config.username || '').trim(),
      password: String(config.password || ''),
      timeoutMs: Math.max(1000, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS),
    };
    this.fetch = fetchImpl;
    this.now = nowImpl;
    this.connected = false;
    this.generation = 0;
    this.active = new Set();
  }

  defaults() { return maskConfig(this.config); }
  status() { return { connected: this.connected, config: this.defaults() }; }

  validateConfig(candidate = this.config) {
    const url = normalizeUrl(candidate.url);
    if (!url) throw new ServiceLogsError(400, 'SERVICE_LOGS_NOT_CONFIGURED', 'Grafana 地址无效，请配置 http/https 的 GRAFANA_URL');
    const datasourceUid = String(candidate.datasourceUid || '').trim();
    if (!DATASOURCE_UID_RE.test(datasourceUid)) throw new ServiceLogsError(400, 'SERVICE_LOGS_NOT_CONFIGURED', 'Grafana 数据源 UID 无效，请检查 GRAFANA_DATASOURCE_UID');
    const username = String(candidate.username || '').trim();
    const password = String(candidate.password || '');
    if (!username || !password) throw new ServiceLogsError(409, 'SERVICE_LOGS_NOT_CONFIGURED', '服务日志账号或密码未配置，请在连接设置中输入或在 .env 填写 GRAFANA_USERNAME / GRAFANA_PASSWORD');
    return { url, datasourceUid, username, password, timeoutMs: Math.max(1000, Number(candidate.timeoutMs) || DEFAULT_TIMEOUT_MS) };
  }

  async connect(options = {}) {
    const next = { ...this.config };
    if (options.url !== undefined) {
      const url = normalizeUrl(options.url);
      if (!url) throw new ServiceLogsError(400, 'INVALID_INPUT', 'Grafana 地址必须是合法的 http 或 https URL');
      next.url = url;
    }
    if (options.datasourceUid !== undefined) {
      const uid = String(options.datasourceUid || '').trim();
      if (!DATASOURCE_UID_RE.test(uid)) throw new ServiceLogsError(400, 'INVALID_INPUT', 'Grafana 数据源 UID 仅支持字母、数字、下划线和连字符');
      next.datasourceUid = uid;
    }
    if (options.username !== undefined) {
      const username = String(options.username || '').trim();
      if (!username) throw new ServiceLogsError(400, 'INVALID_INPUT', 'Grafana 账号不能为空');
      next.username = username;
    }
    if (options.password !== undefined) {
      const password = String(options.password || '');
      if (!password) throw new ServiceLogsError(400, 'INVALID_INPUT', 'Grafana 密码不能为空');
      next.password = password;
    }
    const validated = this.validateConfig(next);
    const generation = ++this.generation;
    await this.abortActive();
    try {
      await this.executeSql('SELECT 1 AS ok', { fromMs: this.now() - 60000, toMs: this.now() }, { allowDisconnected: true, credentials: validated });
      if (generation !== this.generation) throw new ServiceLogsError(409, 'STALE_SERVICE_LOGS_CONNECTION', '服务日志连接请求已过期，请重试', true);
      this.config = validated;
      this.connected = true;
      return this.status();
    } catch (error) {
      if (generation === this.generation) this.connected = false;
      throw error;
    }
  }

  async abortActive() {
    for (const controller of this.active) controller.abort();
    this.active.clear();
  }

  async disconnect() {
    ++this.generation;
    this.connected = false;
    await this.abortActive();
  }

  async executeSql(rawSql, window, options = {}) {
    if (!options.allowDisconnected && !this.connected) {
      throw new ServiceLogsError(409, 'SERVICE_LOGS_NOT_CONNECTED', '服务日志尚未连接，请先点击连接');
    }
    const cfg = options.credentials || this.validateConfig();
    const auth = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timedOut = false;
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    this.active.add(controller);
    const timeoutMs = Math.max(1000, Number(options.timeout) || cfg.timeoutMs);
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
      const response = await this.fetch(`${cfg.url}/api/ds/query`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: auth,
        },
        body: JSON.stringify({
          from: String(window.fromMs),
          to: String(window.toMs),
          queries: [{
            refId: 'A',
            datasource: { type: 'mysql', uid: cfg.datasourceUid },
            rawSql,
            format: 'table',
            rawQuery: true,
          }],
        }),
      });
      const raw = await response.text();
      if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
        throw new ServiceLogsError(502, 'GRAFANA_RESPONSE_TOO_LARGE', '日志查询结果超过 16 MiB，请缩小时间范围或减少条数上限', false);
      }
      if (response.status === 401 || response.status === 403) {
        throw new ServiceLogsError(401, 'GRAFANA_AUTH_FAILED', 'Grafana 认证失败或无数据源查询权限，请检查账号和密码', false);
      }
      let payload = null;
      try { payload = JSON.parse(raw); } catch (_) {}
      if (response.status === 404) {
        throw new ServiceLogsError(404, 'GRAFANA_DATASOURCE_NOT_FOUND', String(payload?.message || '未找到目标 Grafana 数据源'), false);
      }
      if (!response.ok) {
        const detail = payload?.results?.A?.error || payload?.message || `HTTP ${response.status}`;
        throw new ServiceLogsError(502, 'GRAFANA_HTTP_ERROR', `Grafana 查询失败（${detail}）`, response.status >= 500);
      }
      if (!payload || typeof payload !== 'object') {
        throw new ServiceLogsError(502, 'GRAFANA_INVALID_RESPONSE', 'Grafana 返回了不可识别的 JSON', true);
      }
      return parseGrafanaFrame(payload, 'A');
    } catch (error) {
      if (timedOut) throw new ServiceLogsError(504, 'GRAFANA_TIMEOUT', `Grafana 查询超过 ${Math.round(timeoutMs / 1000)} 秒，请缩小时间范围后重试`, true);
      if (controller.signal.aborted) throw Object.assign(new Error('查询已取消'), { code: 'QUERY_CANCELLED' });
      if (error instanceof ServiceLogsError) throw error;
      throw new ServiceLogsError(502, 'GRAFANA_CONNECTION_FAILED', '无法连接 Grafana 服务，请检查地址和内网连通性', true);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener?.('abort', abort);
      this.active.delete(controller);
    }
  }

  async listServices(params = {}, options = {}) {
    const started = this.now();
    const window = resolveTimeWindow(params, started);
    const rows = await this.executeSql(buildServicesSql(window), window, options);
    const truncated = rows.length > MAX_SERVICES;
    const sliced = truncated ? rows.slice(0, MAX_SERVICES) : rows;
    const items = sliced
      .map((row) => {
        const serviceName = String(row.service_name || '').trim();
        return {
          serviceName,
          appName: cleanVariantText(row.app_name),
          namespace: cleanVariantText(row.namespace_name),
          env: detectEnvironment(serviceName),
          totalCount: Number(row.total_count) || 0,
          errorCount: Number(row.error_count) || 0,
          warnCount: Number(row.warn_count) || 0,
          instanceCount: Number(row.instance_count) || 0,
          lastTimestamp: String(row.last_timestamp || ''),
        };
      })
      .filter((item) => item.serviceName);
    return {
      range: window.range,
      from: window.from,
      to: window.to,
      timezone: 'UTC+8',
      durationMs: Math.max(0, this.now() - started),
      queriedAt: new Date(this.now()).toISOString(),
      total: items.length,
      truncated,
      items,
    };
  }

  async listInstances(params = {}, options = {}) {
    const started = this.now();
    const window = resolveTimeWindow(params, started);
    const serviceNames = normalizeServiceScope(params, { required: true });
    const rows = await this.executeSql(buildInstancesSql(window, serviceNames), window, options);
    const truncated = rows.length > MAX_INSTANCES;
    const items = (truncated ? rows.slice(0, MAX_INSTANCES) : rows).map((row) => ({
      instanceId: String(row.service_instance_id ?? ''),
      totalCount: Number(row.total_count) || 0,
    }));
    return {
      range: window.range,
      from: window.from,
      to: window.to,
      serviceNames,
      truncated,
      items,
    };
  }

  async queryLogs(params = {}, options = {}) {
    const started = this.now();
    const plan = buildLogsQuery(params, started);
    const rows = await this.executeSql(plan.sql, plan.window, options);
    const hasMore = rows.length > plan.limit;
    const sliced = hasMore ? rows.slice(0, plan.limit) : rows;
    if (plan.reverseAfterSlice) sliced.reverse();
    const serviceCounts = new Map();
    const items = sliced.map((row) => {
      const serviceName = String(row.service_name || '');
      if (serviceName) serviceCounts.set(serviceName, (serviceCounts.get(serviceName) || 0) + 1);
      return {
        timestamp: String(row.timestamp || ''),
        serviceName,
        instanceId: String(row.service_instance_id || ''),
        level: row.severity_text === null || row.severity_text === undefined ? '' : String(row.severity_text),
        scopeName: String(row.scope_name || ''),
        traceId: String(row.trace_id || ''),
        spanId: String(row.span_id || ''),
        body: row.body === null || row.body === undefined ? '' : String(row.body),
        logAttributes: parseJsonAttribute(row.log_attributes),
        resourceAttributes: parseJsonAttribute(row.resource_attributes),
      };
    });
    const services = [...serviceCounts.entries()]
      .map(([serviceName, count]) => ({ serviceName, count }))
      .sort((a, b) => b.count - a.count || a.serviceName.localeCompare(b.serviceName));
    return {
      mode: plan.mode,
      range: plan.window.range,
      from: plan.window.from,
      to: plan.window.to,
      timezone: 'UTC+8',
      serviceNames: plan.serviceNames,
      traceId: plan.traceId,
      limit: plan.limit,
      order: plan.order,
      hasMore,
      total: items.length,
      services,
      durationMs: Math.max(0, this.now() - started),
      queriedAt: new Date(this.now()).toISOString(),
      items,
    };
  }
}

module.exports = {
  DEFAULT_GRAFANA_URL,
  DEFAULT_DATASOURCE_UID,
  DEFAULT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_SERVICES,
  MAX_SERVICE_GROUP_SIZE,
  MAX_INSTANCES,
  DEFAULT_LIMIT,
  DEFAULT_TRACE_LIMIT,
  MAX_LIMIT,
  FUTURE_BUFFER_MS,
  RANGE_PRESETS,
  LOG_TABLE,
  ServiceLogsError,
  ServiceLogsManager,
  normalizeUrl,
  maskConfig,
  escapeSqlString,
  escapeLikePattern,
  formatUtc8,
  parseUtc8DateTime,
  resolveTimeWindow,
  detectEnvironment,
  buildServicesSql,
  buildInstancesSql,
  buildLogsQuery,
  parseGrafanaFrame,
};

'use strict';

const DEFAULT_NACOS_URL = 'http://10.11.2.24:30188/nacos';
const DEFAULT_NACOS_NAMESPACE = 'ibss-billing-test';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CONTENT_BYTES = 512 * 1024;
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;
const HISTORY_PAGE_SIZE = 20;

const DATA_ID_RE = /^[A-Za-z0-9_.:-]{1,255}$/;
const GROUP_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const NAMESPACE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ALLOWED_TYPES = Object.freeze(['yaml', 'properties', 'json', 'xml', 'text', 'html', 'toml']);
const PRESET_GROUPS = Object.freeze(['DEFAULT_GROUP', 'SHARED_GROUP']);

class NacosError extends Error {
  constructor(status, code, message, retryable = false, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  let parsed;
  try { parsed = new URL(text); } catch (_) { return ''; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function normalizeNamespace(raw, fallback = DEFAULT_NACOS_NAMESPACE) {
  const text = String(raw ?? '').trim() || fallback;
  return NAMESPACE_RE.test(text) ? text : '';
}

function maskConfig(config = {}) {
  const url = normalizeUrl(config.url);
  const namespace = normalizeNamespace(config.namespace, DEFAULT_NACOS_NAMESPACE);
  const username = String(config.username || '').trim();
  const hasPassword = Boolean(String(config.password || ''));
  return {
    url: url || String(config.url || '').trim(),
    namespace,
    username,
    hasPassword,
    baseConfigured: Boolean(url && namespace),
    configured: Boolean(url && namespace && username && hasPassword),
    timeoutMs: Math.max(1000, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS),
    allowedTypes: [...ALLOWED_TYPES],
    presetGroups: [...PRESET_GROUPS],
  };
}

function validateDataId(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new NacosError(400, 'INVALID_INPUT', 'Data ID 不能为空');
  }
  const dataId = value.trim();
  if (!DATA_ID_RE.test(dataId)) {
    throw new NacosError(400, 'INVALID_INPUT', 'Data ID 仅支持字母、数字及 _ . : -，长度不超过 255');
  }
  return dataId;
}

function validateGroup(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new NacosError(400, 'INVALID_INPUT', 'Group 不能为空');
  }
  const group = value.trim();
  if (!GROUP_RE.test(group)) {
    throw new NacosError(400, 'INVALID_INPUT', 'Group 仅支持字母、数字及 _ . : -，长度不超过 128');
  }
  return group;
}

function validateType(value) {
  const normalized = String(value ?? 'yaml').trim().toLowerCase() || 'yaml';
  if (!ALLOWED_TYPES.includes(normalized)) {
    throw new NacosError(400, 'INVALID_INPUT', `不支持的配置格式：${normalized}`);
  }
  return normalized;
}

function validateOptionalLine(value, label, maxLength) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new NacosError(400, 'INVALID_INPUT', `${label} 必须是字符串`);
  if (value.length > maxLength || /[\r\n]/.test(value)) {
    throw new NacosError(400, 'INVALID_INPUT', `${label} 必须是 ${maxLength} 字符以内的单行文本`);
  }
  return value.trim();
}

function validateSavePayload(params = {}) {
  if (params.confirmed !== true) {
    throw new NacosError(409, 'CONFIRMATION_REQUIRED', '发布 Nacos 配置前需要明确确认');
  }
  const mode = params.mode === 'create' ? 'create' : params.mode === 'update' ? 'update' : null;
  if (!mode) throw new NacosError(400, 'INVALID_INPUT', 'mode 必须是 create 或 update');
  const dataId = validateDataId(params.dataId);
  const group = validateGroup(params.group);
  const type = validateType(params.type);
  if (typeof params.content !== 'string') {
    throw new NacosError(400, 'INVALID_INPUT', '配置内容必须是字符串');
  }
  const contentBytes = Buffer.byteLength(params.content, 'utf8');
  if (contentBytes > MAX_CONTENT_BYTES) {
    throw new NacosError(413, 'NACOS_CONTENT_TOO_LARGE', `配置内容不能超过 ${Math.round(MAX_CONTENT_BYTES / 1024)} KiB`);
  }
  const appName = validateOptionalLine(params.appName, '归属应用', 128);
  const desc = validateOptionalLine(params.desc, '配置描述', 256);
  const expectedMd5 = params.expectedMd5 === undefined || params.expectedMd5 === null ? '' : String(params.expectedMd5).trim();
  if (expectedMd5 && !/^[a-fA-F0-9]{16,64}$/.test(expectedMd5)) {
    throw new NacosError(400, 'INVALID_INPUT', 'expectedMd5 格式无效');
  }
  return { mode, dataId, group, type, content: params.content, contentBytes, appName, desc, expectedMd5 };
}

function formatDetail(raw, fallbackNamespace) {
  if (!raw || typeof raw !== 'object' || !raw.dataId) return null;
  const content = typeof raw.content === 'string' ? raw.content : '';
  return {
    id: raw.id !== undefined && raw.id !== null ? String(raw.id) : '',
    dataId: String(raw.dataId),
    group: String(raw.group || 'DEFAULT_GROUP'),
    tenant: String(raw.tenant || fallbackNamespace || ''),
    type: String(raw.type || 'text').toLowerCase(),
    appName: String(raw.appName || ''),
    md5: String(raw.md5 || ''),
    content,
    contentBytes: Buffer.byteLength(content, 'utf8'),
    desc: String(raw.desc || ''),
    configTags: String(raw.configTags || ''),
    createTime: raw.createTime ?? null,
    modifyTime: raw.modifyTime ?? null,
    createUser: String(raw.createUser || ''),
    createIp: String(raw.createIp || ''),
  };
}

function formatHistoryItem(raw, includeContent = false) {
  const opRaw = String(raw?.opType || '').trim().toUpperCase();
  const base = {
    id: raw?.id !== undefined && raw?.id !== null ? String(raw.id) : '',
    lastId: raw?.lastId !== undefined && raw?.lastId !== null ? String(raw.lastId) : '',
    dataId: String(raw?.dataId || ''),
    group: String(raw?.group || ''),
    tenant: String(raw?.tenant || ''),
    appName: String(raw?.appName || ''),
    md5: String(raw?.md5 || ''),
    opType: opRaw || 'U',
    srcUser: String(raw?.srcUser || ''),
    srcIp: String(raw?.srcIp || ''),
    createdTime: raw?.createdTime ?? null,
    lastModifiedTime: raw?.lastModifiedTime ?? null,
  };
  if (includeContent) {
    base.content = typeof raw?.content === 'string' ? raw.content : '';
    base.contentBytes = Buffer.byteLength(base.content, 'utf8');
  }
  return base;
}

function sortGroups(groups) {
  const unique = [...new Set(groups.filter(Boolean))];
  return unique.sort((a, b) => {
    const ai = PRESET_GROUPS.indexOf(a);
    const bi = PRESET_GROUPS.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    }
    return a.localeCompare(b);
  });
}

class NacosManager {
  constructor(config = {}, fetchImpl = globalThis.fetch, nowImpl = () => Date.now()) {
    this.config = {
      url: String(config.url ?? DEFAULT_NACOS_URL).trim(),
      namespace: normalizeNamespace(config.namespace, DEFAULT_NACOS_NAMESPACE) || DEFAULT_NACOS_NAMESPACE,
      username: String(config.username || '').trim(),
      password: String(config.password || ''),
      timeoutMs: Math.max(1000, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS),
    };
    this.fetch = fetchImpl;
    this.now = nowImpl;
    this.connected = false;
    this.token = '';
    this.expiresAt = 0;
    this.namespaceShowName = this.config.namespace;
    this.namespaceDesc = '';
    this.generation = 0;
    this.active = new Set();
    this.loginInFlight = null;
  }

  defaults() { return maskConfig(this.config); }

  hasFreshToken() {
    if (!this.connected || !this.token) return false;
    return !this.expiresAt || this.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now();
  }

  status() {
    const expired = this.connected && this.expiresAt > 0 && this.expiresAt <= this.now();
    const active = this.connected && !expired;
    return {
      connected: active,
      username: active ? this.config.username : '',
      namespace: this.config.namespace,
      namespaceShowName: active ? (this.namespaceShowName || this.config.namespace) : this.config.namespace,
      namespaceDesc: active ? this.namespaceDesc : '',
      expiresAt: active ? this.expiresAt : 0,
      config: this.defaults(),
    };
  }

  validateBase(candidate = this.config) {
    const url = normalizeUrl(candidate.url);
    if (!url) throw new NacosError(400, 'NACOS_NOT_CONFIGURED', 'Nacos 地址无效，请配置 http/https 的 NACOS_URL');
    const namespace = normalizeNamespace(candidate.namespace, DEFAULT_NACOS_NAMESPACE);
    if (!namespace) throw new NacosError(400, 'NACOS_NOT_CONFIGURED', 'Nacos 命名空间格式无效，请检查 NACOS_NAMESPACE');
    return {
      url,
      namespace,
      username: String(candidate.username || '').trim(),
      password: String(candidate.password || ''),
      timeoutMs: Math.max(1000, Number(candidate.timeoutMs) || DEFAULT_TIMEOUT_MS),
    };
  }

  async requestRaw(fullUrl, { method = 'GET', formBody = null, timeoutMs, signal } = {}) {
    if (typeof this.fetch !== 'function') {
      throw new NacosError(500, 'FETCH_UNAVAILABLE', '当前 Node 运行时不支持 fetch');
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timedOut = false;
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', abort, { once: true });
    this.active.add(controller);
    const limitMs = Math.max(1000, Number(timeoutMs) || this.config.timeoutMs);
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, limitMs);
    try {
      const headers = { Accept: 'application/json, text/plain, */*' };
      let body;
      if (formBody !== null) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
        body = formBody.toString();
      }
      const response = await this.fetch(fullUrl, {
        method,
        signal: controller.signal,
        headers,
        body,
      });
      const text = await this.readText(response);
      let json = null;
      if (text.trim()) {
        try { json = JSON.parse(text); } catch (_) { json = null; }
      }
      return { status: response.status, ok: response.ok, text, json };
    } catch (error) {
      if (error instanceof NacosError) throw error;
      if (timedOut) throw new NacosError(504, 'NACOS_TIMEOUT', 'Nacos 服务响应超时，请稍后重试', true);
      if (signal?.aborted || error?.name === 'AbortError') throw new NacosError(499, 'QUERY_CANCELLED', '请求已取消', false);
      throw new NacosError(502, 'NACOS_UNREACHABLE', '无法连接 Nacos 服务，请检查地址和内网连通性', true);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      this.active.delete(controller);
    }
  }

  async readText(response) {
    const contentLength = Number(response.headers?.get?.('content-length') || 0);
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new NacosError(502, 'NACOS_RESPONSE_TOO_LARGE', 'Nacos 返回内容超出限制');
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new NacosError(502, 'NACOS_RESPONSE_TOO_LARGE', 'Nacos 返回内容超出限制');
      }
      return text;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > MAX_RESPONSE_BYTES) {
          try { await reader.cancel(); } catch (_) {}
          throw new NacosError(502, 'NACOS_RESPONSE_TOO_LARGE', 'Nacos 返回内容超出限制');
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async login(candidate, { signal } = {}) {
    if (!candidate.username || !candidate.password) {
      throw new NacosError(400, 'NACOS_CREDENTIALS_REQUIRED', '请填写 Nacos 账号和密码，或在本机 .env 配置 NACOS_USERNAME / NACOS_PASSWORD');
    }
    const form = new URLSearchParams();
    form.set('username', candidate.username);
    form.set('password', candidate.password);
    const res = await this.requestRaw(`${candidate.url}/v1/auth/login`, {
      method: 'POST',
      formBody: form,
      timeoutMs: candidate.timeoutMs,
      signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new NacosError(401, 'NACOS_AUTH_FAILED', 'Nacos 账号或密码错误，登录被拒绝');
    }
    if (!res.ok || !res.json || typeof res.json.accessToken !== 'string' || !res.json.accessToken) {
      const message = String(res.json?.message || res.text || '').trim();
      throw new NacosError(502, 'NACOS_LOGIN_FAILED', message ? `Nacos 登录失败：${message.slice(0, 160)}` : `Nacos 登录失败（HTTP ${res.status}）`, res.status >= 500);
    }
    const ttlSec = Math.max(60, Number(res.json.tokenTtl) || 18000);
    return {
      accessToken: res.json.accessToken,
      expiresAt: this.now() + ttlSec * 1000,
    };
  }

  async fetchNamespaceMeta(candidate, token, { signal } = {}) {
    try {
      const url = `${candidate.url}/v1/console/namespaces?accessToken=${encodeURIComponent(token)}`;
      const res = await this.requestRaw(url, { timeoutMs: candidate.timeoutMs, signal });
      if (!res.ok || !Array.isArray(res.json?.data)) return null;
      const found = res.json.data.find((item) => String(item?.namespace || '') === candidate.namespace);
      if (!found) return null;
      return {
        namespaceShowName: String(found.namespaceShowName || candidate.namespace),
        namespaceDesc: String(found.namespaceDesc || ''),
      };
    } catch (_) {
      return null;
    }
  }

  async connect(overrides = {}, { signal } = {}) {
    const candidate = this.validateBase({
      url: overrides.url !== undefined && overrides.url !== '' ? overrides.url : this.config.url,
      namespace: overrides.namespace !== undefined && overrides.namespace !== '' ? overrides.namespace : this.config.namespace,
      username: overrides.username !== undefined && overrides.username !== '' ? overrides.username : this.config.username,
      password: overrides.password !== undefined && overrides.password !== '' ? overrides.password : this.config.password,
      timeoutMs: this.config.timeoutMs,
    });
    const generation = ++this.generation;
    const auth = await this.login(candidate, { signal });
    const nsMeta = await this.fetchNamespaceMeta(candidate, auth.accessToken, { signal });
    if (generation !== this.generation) {
      throw new NacosError(409, 'STALE_CONNECTION_REQUEST', 'Nacos 连接请求已过期，请重试', true);
    }
    this.config = candidate;
    this.connected = true;
    this.token = auth.accessToken;
    this.expiresAt = auth.expiresAt;
    this.namespaceShowName = nsMeta?.namespaceShowName || candidate.namespace;
    this.namespaceDesc = nsMeta?.namespaceDesc || '';
    return this.status();
  }

  async ensureToken({ forceRefresh = false, signal } = {}) {
    if (!forceRefresh && this.hasFreshToken()) return this.token;
    if (!this.config.username || !this.config.password) {
      throw new NacosError(409, 'NACOS_NOT_CONNECTED', '尚未连接 Nacos，请先在连接设置中登录');
    }
    if (!this.loginInFlight) {
      const candidate = this.validateBase(this.config);
      const generation = this.generation;
      this.loginInFlight = this.login(candidate, { signal })
        .then((auth) => {
          if (generation === this.generation) {
            this.connected = true;
            this.token = auth.accessToken;
            this.expiresAt = auth.expiresAt;
          }
          return auth.accessToken;
        })
        .catch((error) => {
          if (generation === this.generation && error?.status === 401) {
            this.connected = false;
            this.token = '';
            this.expiresAt = 0;
          }
          throw error;
        })
        .finally(() => { this.loginInFlight = null; });
    }
    return this.loginInFlight;
  }

  async callAuthed(pathAndQuery, { method = 'GET', formBody = null, retryAuth = true, signal } = {}) {
    const candidate = this.validateBase(this.config);
    const execute = async (token) => {
      const sep = pathAndQuery.includes('?') ? '&' : '?';
      const fullUrl = `${candidate.url}${pathAndQuery}${sep}accessToken=${encodeURIComponent(token)}`;
      return this.requestRaw(fullUrl, { method, formBody, timeoutMs: candidate.timeoutMs, signal });
    };
    let token = await this.ensureToken({ signal });
    let res = await execute(token);
    if ((res.status === 401 || res.status === 403) && retryAuth) {
      token = await this.ensureToken({ forceRefresh: true, signal });
      res = await execute(token);
    }
    if (res.status === 401 || res.status === 403) {
      const msg = String(res.json?.message || res.text || '').trim();
      throw new NacosError(403, 'NACOS_FORBIDDEN', msg ? `Nacos 鉴权或权限不足：${msg.slice(0, 140)}` : 'Nacos 鉴权失败或当前账号无权操作该命名空间');
    }
    return res;
  }

  async listConfigs(params = {}, { signal } = {}) {
    const candidate = this.validateBase(this.config);
    const keyword = typeof params.keyword === 'string' ? params.keyword.trim().toLowerCase() : '';
    const groupFilter = typeof params.group === 'string' ? params.group.trim() : '';

    const allItems = [];
    let totalCount = 0;
    for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo += 1) {
      const qs = new URLSearchParams({
        dataId: '',
        group: '',
        appName: '',
        config_tags: '',
        pageNo: String(pageNo),
        pageSize: String(PAGE_SIZE),
        tenant: candidate.namespace,
        search: 'blur',
      });
      const res = await this.callAuthed(`/v1/cs/configs?${qs.toString()}`, { signal });
      if (!res.ok || !res.json || !Array.isArray(res.json.pageItems)) {
        throw new NacosError(502, 'NACOS_LIST_FAILED', `读取 Nacos 配置列表失败（HTTP ${res.status}）`, res.status >= 500);
      }
      totalCount = Number(res.json.totalCount) || res.json.pageItems.length;
      for (const item of res.json.pageItems) {
        if (!item?.dataId) continue;
        allItems.push({
          id: item.id !== undefined && item.id !== null ? String(item.id) : '',
          dataId: String(item.dataId),
          group: String(item.group || 'DEFAULT_GROUP'),
          type: String(item.type || 'text').toLowerCase(),
          appName: String(item.appName || ''),
          tenant: String(item.tenant || candidate.namespace),
          contentBytes: typeof item.content === 'string' ? Buffer.byteLength(item.content, 'utf8') : 0,
        });
      }
      const pagesAvailable = Math.max(1, Number(res.json.pagesAvailable) || 1);
      if (pageNo >= pagesAvailable || allItems.length >= totalCount) break;
    }

    const groups = sortGroups(allItems.map((item) => item.group));
    const filtered = allItems
      .filter((item) => (!groupFilter || item.group === groupFilter))
      .filter((item) => {
        if (!keyword) return true;
        return item.dataId.toLowerCase().includes(keyword)
          || item.group.toLowerCase().includes(keyword)
          || item.appName.toLowerCase().includes(keyword);
      })
      .sort((a, b) => a.dataId.localeCompare(b.dataId) || a.group.localeCompare(b.group));

    return {
      namespace: candidate.namespace,
      namespaceShowName: this.namespaceShowName || candidate.namespace,
      namespaceDesc: this.namespaceDesc || '',
      totalCount,
      matchedCount: filtered.length,
      truncated: totalCount > allItems.length,
      groups,
      items: filtered,
    };
  }

  async fetchConfigDetailRaw(dataId, group, { signal } = {}) {
    const candidate = this.validateBase(this.config);
    const qs = new URLSearchParams({
      show: 'all',
      dataId,
      group,
      tenant: candidate.namespace,
    });
    const res = await this.callAuthed(`/v1/cs/configs?${qs.toString()}`, { signal });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new NacosError(502, 'NACOS_READ_FAILED', `读取配置详情失败（HTTP ${res.status}）`, res.status >= 500);
    }
    if (!res.text.trim() || res.text.trim() === 'null') return null;
    if (!res.json || typeof res.json !== 'object') {
      throw new NacosError(502, 'NACOS_READ_FAILED', 'Nacos 返回的配置详情格式异常');
    }
    return formatDetail(res.json, candidate.namespace);
  }

  async getConfig(params = {}, { signal } = {}) {
    const dataId = validateDataId(params.dataId);
    const group = validateGroup(params.group);
    const detail = await this.fetchConfigDetailRaw(dataId, group, { signal });
    if (!detail) {
      throw new NacosError(404, 'NACOS_CONFIG_NOT_FOUND', `配置 ${dataId}（${group}）不存在`);
    }
    return { config: detail };
  }

  async saveConfig(params = {}, { signal } = {}) {
    const payload = validateSavePayload(params);
    const candidate = this.validateBase(this.config);

    // Pre-flight check: prevent silent overwrite on create and detect remote concurrent edits on update.
    const existing = await this.fetchConfigDetailRaw(payload.dataId, payload.group, { signal });
    if (payload.mode === 'create') {
      if (existing) {
        throw new NacosError(409, 'NACOS_CONFIG_EXISTS', `配置 ${payload.dataId}（${payload.group}）已存在，请直接在列表中编辑`);
      }
    } else {
      if (!existing) {
        throw new NacosError(404, 'NACOS_CONFIG_NOT_FOUND', `远端配置 ${payload.dataId}（${payload.group}）不存在，可能已被删除`);
      }
      if (payload.expectedMd5 && existing.md5 && existing.md5 !== payload.expectedMd5) {
        throw new NacosError(
          409,
          'NACOS_CONFIG_CONFLICT',
          '远端配置已被他人修改，请先刷新远端最新内容后再合并保存',
          false,
          { remoteMd5: existing.md5, remoteModifyTime: existing.modifyTime },
        );
      }
    }

    const form = new URLSearchParams();
    form.set('tenant', candidate.namespace);
    form.set('dataId', payload.dataId);
    form.set('group', payload.group);
    form.set('content', payload.content);
    form.set('type', payload.type);
    if (payload.appName) form.set('appName', payload.appName);
    if (payload.desc) form.set('desc', payload.desc);

    let res;
    try {
      res = await this.callAuthed('/v1/cs/configs', {
        method: 'POST',
        formBody: form,
        retryAuth: false,
        signal,
      });
    } catch (error) {
      if (error instanceof NacosError && error.code === 'NACOS_TIMEOUT') {
        throw new NacosError(504, 'NACOS_PUBLISH_TIMEOUT', '发布请求超时，远端是否已生效未知，请刷新确认后再操作', false);
      }
      throw error;
    }

    const bodyText = res.text.trim().toLowerCase();
    const accepted = res.ok && (res.json === true || bodyText === 'true' || res.json?.data === true);
    if (!accepted) {
      const reason = String(res.json?.message || res.text || '').trim();
      throw new NacosError(502, 'NACOS_PUBLISH_FAILED', reason ? `发布失败：${reason.slice(0, 160)}` : `发布失败（HTTP ${res.status}）`, res.status >= 500);
    }

    const updated = await this.fetchConfigDetailRaw(payload.dataId, payload.group, { signal });
    return {
      mode: payload.mode,
      publishedAt: new Date(this.now()).toISOString(),
      config: updated || {
        id: existing?.id || '',
        dataId: payload.dataId,
        group: payload.group,
        tenant: candidate.namespace,
        type: payload.type,
        appName: payload.appName,
        md5: '',
        content: payload.content,
        contentBytes: payload.contentBytes,
        desc: payload.desc,
        configTags: '',
        createTime: existing?.createTime ?? null,
        modifyTime: this.now(),
        createUser: existing?.createUser || candidate.username,
        createIp: existing?.createIp || '',
      },
    };
  }

  async listHistory(params = {}, { signal } = {}) {
    const dataId = validateDataId(params.dataId);
    const group = validateGroup(params.group);
    const pageNo = Math.max(1, Math.min(100, Number(params.pageNo) || 1));
    const pageSize = Math.max(1, Math.min(50, Number(params.pageSize) || HISTORY_PAGE_SIZE));
    const candidate = this.validateBase(this.config);
    const qs = new URLSearchParams({
      search: 'accurate',
      dataId,
      group,
      tenant: candidate.namespace,
      pageNo: String(pageNo),
      pageSize: String(pageSize),
    });
    const res = await this.callAuthed(`/v1/cs/history?${qs.toString()}`, { signal });
    if (!res.ok || !res.json || !Array.isArray(res.json.pageItems)) {
      throw new NacosError(502, 'NACOS_HISTORY_FAILED', `读取历史版本列表失败（HTTP ${res.status}）`, res.status >= 500);
    }
    return {
      dataId,
      group,
      namespace: candidate.namespace,
      totalCount: Number(res.json.totalCount) || 0,
      pageNumber: Number(res.json.pageNumber) || pageNo,
      pagesAvailable: Math.max(1, Number(res.json.pagesAvailable) || 1),
      items: res.json.pageItems.map((item) => formatHistoryItem(item, false)),
    };
  }

  async getHistoryDetail(params = {}, { signal } = {}) {
    const nid = String(params.nid ?? '').trim();
    if (!/^\d{1,30}$/.test(nid)) {
      throw new NacosError(400, 'INVALID_INPUT', '历史版本 ID（nid）必须是数字');
    }
    const dataId = validateDataId(params.dataId);
    const group = validateGroup(params.group);
    const candidate = this.validateBase(this.config);
    const qs = new URLSearchParams({
      nid,
      dataId,
      group,
      tenant: candidate.namespace,
    });
    const res = await this.callAuthed(`/v1/cs/history?${qs.toString()}`, { signal });
    if (res.status === 404 || !res.text.trim() || res.text.trim() === 'null') {
      throw new NacosError(404, 'NACOS_HISTORY_NOT_FOUND', `历史版本 #${nid} 不存在`);
    }
    if (!res.ok || !res.json || typeof res.json !== 'object') {
      throw new NacosError(502, 'NACOS_HISTORY_FAILED', `读取历史版本详情失败（HTTP ${res.status}）`, res.status >= 500);
    }
    return { item: formatHistoryItem(res.json, true) };
  }

  async disconnect() {
    this.generation += 1;
    this.connected = false;
    this.token = '';
    this.expiresAt = 0;
    this.namespaceDesc = '';
    this.loginInFlight = null;
    for (const controller of this.active) {
      try { controller.abort(); } catch (_) {}
    }
    this.active.clear();
  }
}

module.exports = {
  NacosManager,
  NacosError,
  DEFAULT_NACOS_URL,
  DEFAULT_NACOS_NAMESPACE,
  ALLOWED_TYPES,
  PRESET_GROUPS,
  MAX_CONTENT_BYTES,
  normalizeUrl,
  normalizeNamespace,
  maskConfig,
  validateSavePayload,
};

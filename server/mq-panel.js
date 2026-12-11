'use strict';

const DEFAULT_MQ_PANEL_URL = 'http://10.11.2.99:19081';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGE_BODY_BYTES = 768 * 1024;
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
const MIN_DELAY_LEVEL = 0;
const MAX_DELAY_LEVEL = 18;
const PRESET_TOPICS = Object.freeze([
  'crm_to_bill_incre_topic',
  'crm_to_bill_batch_topic',
]);
const SYSTEM_TOPIC_PREFIXES = ['%RETRY%', '%DLQ%', 'SCHEDULE_TOPIC_', 'rmq_sys_'];
const SYSTEM_TOPIC_EXACT = new Set(['TBW102', 'OFFSET_MOVED_MESSAGE', '__transaction_state_log']);

class MqPanelError extends Error {
  constructor(status, code, message, retryable = false, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

function normalizeUrl(raw) {
  const text = String(raw || '').trim().replace(/\/+$/, '').replace(/\/probe$/i, '');
  if (!text) return '';
  let parsed;
  try { parsed = new URL(text); } catch (_) { return ''; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return '';
  return text;
}

function maskConfig(config = {}) {
  const url = normalizeUrl(config.url);
  const hasPassword = Boolean(String(config.password || ''));
  return {
    url: url || String(config.url || '').trim(),
    hasPassword,
    baseConfigured: Boolean(url),
    configured: Boolean(url && hasPassword),
    timeoutMs: Math.max(1000, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS),
    presetTopics: [...PRESET_TOPICS],
  };
}

function filterTopics(rawList) {
  const discovered = [];
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      const name = typeof item === 'string' ? item.trim() : String(item?.topic || '').trim();
      if (!name) continue;
      if (SYSTEM_TOPIC_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      if (SYSTEM_TOPIC_EXACT.has(name)) continue;
      if (!PRESET_TOPICS.includes(name) && !discovered.includes(name)) discovered.push(name);
    }
  }
  discovered.sort((a, b) => a.localeCompare(b));
  return [...PRESET_TOPICS, ...discovered];
}

function validateSendPayload(params = {}) {
  if (params.confirmed !== true) {
    throw new MqPanelError(409, 'CONFIRMATION_REQUIRED', '发送 MQ 消息前需要明确确认');
  }
  if (typeof params.topic !== 'string' || !params.topic.trim()) {
    throw new MqPanelError(400, 'INVALID_INPUT', 'Topic 不能为空');
  }
  const topic = params.topic.trim();
  if (topic.length > 255 || /[\r\n\s]/.test(topic)) {
    throw new MqPanelError(400, 'INVALID_INPUT', 'Topic 格式无效，不能包含空白或换行字符');
  }
  const tag = params.tag === undefined || params.tag === null ? '' : params.tag;
  const keys = params.keys === undefined || params.keys === null ? '' : params.keys;
  if (typeof tag !== 'string' || tag.length > 255 || /[\r\n]/.test(tag)) {
    throw new MqPanelError(400, 'INVALID_INPUT', 'Tag 必须是 255 字符以内的单行字符串');
  }
  if (typeof keys !== 'string' || keys.length > 512 || /[\r\n]/.test(keys)) {
    throw new MqPanelError(400, 'INVALID_INPUT', 'Keys 必须是 512 字符以内的单行字符串');
  }
  const delayLevel = params.delayLevel === undefined || params.delayLevel === '' ? 0 : Number(params.delayLevel);
  if (!Number.isInteger(delayLevel) || delayLevel < MIN_DELAY_LEVEL || delayLevel > MAX_DELAY_LEVEL) {
    throw new MqPanelError(400, 'INVALID_INPUT', `延迟级别必须是 ${MIN_DELAY_LEVEL}-${MAX_DELAY_LEVEL} 的整数`);
  }
  if (typeof params.body !== 'string' || !params.body.trim()) {
    throw new MqPanelError(400, 'INVALID_INPUT', '消息 Body 不能为空');
  }
  const bodyBytes = Buffer.byteLength(params.body, 'utf8');
  if (bodyBytes > MAX_MESSAGE_BODY_BYTES) {
    throw new MqPanelError(413, 'MQ_BODY_TOO_LARGE', `消息 Body 不能超过 ${Math.round(MAX_MESSAGE_BODY_BYTES / 1024)} KiB`);
  }
  return { topic, tag: tag.trim(), keys: keys.trim(), delayLevel, body: params.body, bodyBytes };
}

class MqPanelManager {
  constructor(config = {}, fetchImpl = globalThis.fetch, nowImpl = () => Date.now()) {
    this.config = {
      url: String(config.url ?? DEFAULT_MQ_PANEL_URL).trim(),
      password: String(config.password || ''),
      timeoutMs: Math.max(1000, Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS),
    };
    this.fetch = fetchImpl;
    this.now = nowImpl;
    this.connected = false;
    this.authEnabled = true;
    this.token = '';
    this.expiresAt = 0;
    this.brokerReachable = null;
    this.generation = 0;
    this.active = new Set();
    this.loginInFlight = null;
  }

  defaults() { return maskConfig(this.config); }

  hasFreshToken() {
    if (!this.authEnabled) return this.connected;
    if (!this.token) return false;
    return !this.expiresAt || this.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now();
  }

  status() {
    const expired = this.connected && this.authEnabled && this.expiresAt > 0 && this.expiresAt <= this.now();
    return {
      connected: this.connected && !expired,
      authEnabled: this.authEnabled,
      expiresAt: this.connected && !expired ? this.expiresAt : 0,
      brokerReachable: this.connected && !expired ? this.brokerReachable : null,
      config: this.defaults(),
    };
  }

  validateBase(candidate = this.config) {
    const url = normalizeUrl(candidate.url);
    if (!url) throw new MqPanelError(400, 'MQ_PANEL_NOT_CONFIGURED', 'MQ 面板地址无效，请配置 http/https 的 MQ_PANEL_URL');
    return {
      url,
      password: String(candidate.password || ''),
      timeoutMs: Math.max(1000, Number(candidate.timeoutMs) || DEFAULT_TIMEOUT_MS),
    };
  }

  async requestJson(baseUrl, apiPath, { method = 'GET', body, token = '', timeoutMs, signal } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timedOut = false;
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', abort, { once: true });
    this.active.add(controller);
    const limitMs = Math.max(1000, Number(timeoutMs) || this.config.timeoutMs);
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, limitMs);
    try {
      const headers = { Accept: 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await this.fetch(`${baseUrl}/api${apiPath}`, {
        method,
        signal: controller.signal,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const raw = await response.text();
      if (Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BYTES) {
        throw new MqPanelError(502, 'MQ_PANEL_RESPONSE_TOO_LARGE', 'MQ 面板响应超过 2 MiB', false);
      }
      let payload = null;
      try { payload = raw ? JSON.parse(raw) : null; } catch (_) {}
      return { status: response.status, ok: response.ok, payload, raw };
    } catch (error) {
      if (timedOut) {
        const isSend = apiPath === '/message/send';
        throw new MqPanelError(
          504,
          'MQ_PANEL_TIMEOUT',
          isSend
            ? `MQ 发送请求超过 ${Math.round(limitMs / 1000)} 秒，服务端投递结果未知，请先核查日志再决定是否重发`
            : `MQ 面板请求超过 ${Math.round(limitMs / 1000)} 秒`,
          !isSend,
        );
      }
      if (controller.signal.aborted) throw Object.assign(new Error('请求已取消'), { code: 'QUERY_CANCELLED' });
      if (error instanceof MqPanelError) throw error;
      throw new MqPanelError(502, 'MQ_PANEL_CONNECTION_FAILED', '无法连接 MQ 面板服务，请检查地址和内网连通性', true);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abort);
      this.active.delete(controller);
    }
  }

  async authenticate(candidate, signal) {
    const check = await this.requestJson(candidate.url, '/auth/check', { timeoutMs: candidate.timeoutMs, signal });
    if (!check.ok || !check.payload || typeof check.payload !== 'object') {
      throw new MqPanelError(502, 'MQ_PANEL_HTTP_ERROR', `检查 MQ 面板认证状态失败（HTTP ${check.status}）`, check.status >= 500);
    }
    const authEnabled = Boolean(check.payload.authEnabled);
    let token = '';
    let expiresAt = 0;
    if (authEnabled) {
      if (!candidate.password) {
        throw new MqPanelError(409, 'MQ_PANEL_NOT_CONFIGURED', 'MQ 面板密码未配置，请输入面板密码或在 .env 中填写 MQ_PANEL_PASSWORD');
      }
      const login = await this.requestJson(candidate.url, '/auth/login', {
        method: 'POST',
        body: { password: candidate.password },
        timeoutMs: candidate.timeoutMs,
        signal,
      });
      if (login.status === 401 || login.status === 403 || login.payload?.success === false) {
        throw new MqPanelError(401, 'MQ_PANEL_AUTH_FAILED', String(login.payload?.message || 'MQ 面板密码错误'), false);
      }
      if (!login.ok || typeof login.payload?.token !== 'string' || !login.payload.token) {
        throw new MqPanelError(502, 'MQ_PANEL_INVALID_RESPONSE', 'MQ 面板登录响应缺少有效 Token', true);
      }
      token = login.payload.token;
      expiresAt = Number(login.payload.expiresAt) || 0;
    }
    let brokerReachable = null;
    try {
      const cfg = await this.requestJson(candidate.url, '/config', { token, timeoutMs: candidate.timeoutMs, signal });
      if (cfg.ok && typeof cfg.payload?.brokerReachable === 'boolean') brokerReachable = cfg.payload.brokerReachable;
    } catch (_) {
      // Broker health hint is supplementary; authentication itself already succeeded.
    }
    return { authEnabled, token, expiresAt, brokerReachable };
  }

  async connect(options = {}, { signal } = {}) {
    const next = { ...this.config };
    if (options.url !== undefined) {
      const url = normalizeUrl(options.url);
      if (!url) throw new MqPanelError(400, 'INVALID_INPUT', 'MQ 面板地址必须是合法的 http 或 https URL');
      next.url = url;
    }
    if (options.password !== undefined) {
      if (typeof options.password !== 'string' || !options.password) {
        throw new MqPanelError(400, 'INVALID_INPUT', 'MQ 面板密码不能为空');
      }
      next.password = options.password;
    }
    const validated = this.validateBase(next);
    const generation = ++this.generation;
    const prevToken = this.token;
    const prevUrl = normalizeUrl(this.config.url);
    try {
      const session = await this.authenticate(validated, signal);
      if (generation !== this.generation) {
        throw new MqPanelError(409, 'STALE_MQ_PANEL_CONNECTION', 'MQ 面板连接请求已过期，请重试', true);
      }
      this.config = validated;
      this.authEnabled = session.authEnabled;
      this.token = session.token;
      this.expiresAt = session.expiresAt;
      this.brokerReachable = session.brokerReachable;
      this.connected = true;
      if (prevToken && prevToken !== session.token && prevUrl) {
        void this.requestJson(prevUrl, '/auth/logout', { method: 'POST', token: prevToken, timeoutMs: 2000 }).catch(() => {});
      }
      return this.status();
    } catch (error) {
      if (generation === this.generation && error.code === 'MQ_PANEL_AUTH_FAILED' && options.password === undefined) {
        this.connected = false;
        this.token = '';
        this.expiresAt = 0;
      }
      throw error;
    }
  }

  async ensureSession({ password, signal } = {}) {
    if (password !== undefined && password !== '') {
      await this.connect({ password }, { signal });
      return;
    }
    if (this.hasFreshToken()) return;
    if (!this.loginInFlight) {
      this.loginInFlight = this.connect({}, { signal }).finally(() => { this.loginInFlight = null; });
    }
    await this.loginInFlight;
  }

  async withAuth(work, { password, signal } = {}) {
    await this.ensureSession({ password, signal });
    const baseUrl = this.validateBase().url;
    const first = await work(baseUrl, this.token);
    // An HTTP 401 from auth middleware rejects the request before RocketMQ dispatch, so one re-login is safe.
    if (first.status === 401 && this.authEnabled) {
      this.connected = false;
      this.token = '';
      this.expiresAt = 0;
      if (!this.config.password) {
        throw new MqPanelError(401, 'MQ_PANEL_AUTH_FAILED', 'MQ 面板登录已过期，请重新输入密码', false);
      }
      await this.ensureSession({ signal });
      return work(this.validateBase().url, this.token);
    }
    return first;
  }

  async listTopics({ signal } = {}) {
    const res = await this.withAuth(
      (baseUrl, token) => this.requestJson(baseUrl, '/topics', { token, timeoutMs: this.config.timeoutMs, signal }),
      { signal },
    );
    if (res.status === 401 || res.status === 403) {
      throw new MqPanelError(401, 'MQ_PANEL_AUTH_FAILED', 'MQ 面板认证失败，请重新连接', false);
    }
    if (!res.ok) {
      throw new MqPanelError(502, 'MQ_PANEL_HTTP_ERROR', String(res.payload?.message || `获取 Topic 列表失败（HTTP ${res.status}）`), res.status >= 500);
    }
    return { topics: filterTopics(res.payload), presetTopics: [...PRESET_TOPICS], status: this.status() };
  }

  async sendMessage(params = {}, { signal } = {}) {
    const payload = validateSendPayload(params);
    if (params.password !== undefined && typeof params.password !== 'string') {
      throw new MqPanelError(400, 'INVALID_INPUT', 'password 必须是字符串');
    }
    const res = await this.withAuth(
      (baseUrl, token) => this.requestJson(baseUrl, '/message/send', {
        method: 'POST',
        token,
        timeoutMs: this.config.timeoutMs,
        signal,
        body: {
          topic: payload.topic,
          tag: payload.tag,
          keys: payload.keys,
          body: payload.body,
          delayLevel: payload.delayLevel,
        },
      }),
      { password: params.password, signal },
    );
    if (res.status === 401 || res.status === 403) {
      throw new MqPanelError(401, 'MQ_PANEL_AUTH_FAILED', String(res.payload?.message || 'MQ 面板认证失败，请检查密码'), false);
    }
    if (!res.ok || !res.payload || typeof res.payload !== 'object') {
      throw new MqPanelError(502, 'MQ_SEND_FAILED', String(res.payload?.error || res.payload?.message || `发送 MQ 消息失败（HTTP ${res.status}）`), false);
    }
    const data = res.payload;
    const sendStatus = String(data.sendStatus || (data.error ? 'FAILED' : 'UNKNOWN'));
    const msgId = data.msgId ? String(data.msgId) : '';
    const baseUrl = this.validateBase().url;
    return {
      delivered: sendStatus === 'SEND_OK',
      sendStatus,
      topic: payload.topic,
      tag: payload.tag,
      keys: payload.keys,
      delayLevel: payload.delayLevel,
      bodyBytes: payload.bodyBytes,
      msgId,
      queueId: data.queueId ?? null,
      queueOffset: data.queueOffset ?? null,
      costMs: data.costMs ?? null,
      error: data.error ? String(data.error) : '',
      sentAt: new Date(this.now()).toISOString(),
      viewUrl: msgId ? `${baseUrl}/messages?msgId=${encodeURIComponent(msgId)}&topic=${encodeURIComponent(payload.topic)}` : '',
      status: this.status(),
    };
  }

  async disconnect() {
    ++this.generation;
    const token = this.token;
    const url = normalizeUrl(this.config.url);
    this.connected = false;
    this.token = '';
    this.expiresAt = 0;
    this.brokerReachable = null;
    for (const controller of this.active) controller.abort();
    this.active.clear();
    if (token && url) {
      await this.requestJson(url, '/auth/logout', { method: 'POST', token, timeoutMs: 2000 }).catch(() => {});
    }
  }
}

module.exports = {
  DEFAULT_MQ_PANEL_URL,
  DEFAULT_TIMEOUT_MS,
  MAX_MESSAGE_BODY_BYTES,
  MIN_DELAY_LEVEL,
  MAX_DELAY_LEVEL,
  PRESET_TOPICS,
  MqPanelError,
  MqPanelManager,
  normalizeUrl,
  maskConfig,
  filterTopics,
  validateSendPayload,
};

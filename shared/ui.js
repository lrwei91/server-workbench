/** Shared browser primitives for the workbench and CDR tool. */
export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'REQUEST_FAILED', retryable = false, details = null } = {}) { super(message); this.name = 'ApiError'; this.status = status; this.code = code; this.retryable = retryable; this.details = details; }
}

function timeoutSignal(ms, signal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(0, Number(ms) || 30000));
  const forward = () => controller.abort();
  if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener('abort', forward, { once: true }); }
  return { signal: controller.signal, isTimeout: () => timedOut, dispose: () => { clearTimeout(timer); signal?.removeEventListener('abort', forward); } };
}

export async function apiRequest(url, options = {}) {
  const { timeout = 30000, signal, ...fetchOptions } = options;
  const timed = timeoutSignal(timeout, signal);
  try {
    const response = await fetch(url, { ...fetchOptions, signal: timed.signal, headers: { Accept: 'application/json', ...(fetchOptions.headers || {}) } });
    const type = response.headers.get('content-type') || '';
    const payload = type.includes('application/json') ? await response.json().catch(() => null) : await response.text();
    if (!response.ok || (payload && payload.ok === false)) {
      const err = payload?.error;
      const normalized = typeof err === 'object' && err ? err : { code: 'REQUEST_FAILED', message: typeof err === 'string' ? err : response.statusText || '请求失败' };
      throw new ApiError(normalized.message || '请求失败', { status: response.status, code: normalized.code || 'REQUEST_FAILED', retryable: Boolean(normalized.retryable), details: normalized.details || payload });
    }
    return payload;
  } catch (error) {
    if (error?.name === 'AbortError') {
      if (timed.isTimeout()) throw new ApiError('请求超时，请点击「重试」', { code: 'REQUEST_TIMEOUT', retryable: true });
      throw new ApiError('请求已取消', { code: 'REQUEST_ABORTED', retryable: true });
    }
    if (error instanceof ApiError) throw error;
    throw new ApiError(error?.message || '网络请求失败', { code: 'NETWORK_ERROR', retryable: true });
  } finally { timed.dispose(); }
}
export const getJson = (url, options = {}) => apiRequest(url, { ...options, method: 'GET' });
export const postJson = (url, body, options = {}) => apiRequest(url, { ...options, method: 'POST', headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, body: JSON.stringify(body ?? {}) });
export function setText(node, value) { if (node) node.textContent = value == null ? '' : String(value); return node; }
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'on') Object.entries(value).forEach(([event, handler]) => node.addEventListener(event, handler));
    else if (key in node && !key.startsWith('aria-') && !key.startsWith('data-')) node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) { if (child == null || child === false) continue; node.append(child.nodeType ? child : document.createTextNode(String(child))); }
  return node;
}
export function announce(node, message, tone = 'info') { if (!node) return; node.dataset.tone = tone; node.textContent = message || ''; }
export function formatBytes(value) { const n = Number(value); if (!Number.isFinite(n)) return '—'; if (n < 1024) return `${n} B`; if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`; if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`; return `${(n / 1024 ** 3).toFixed(1)} GiB`; }
// Two fixed UTC+8 formatters; reusing them avoids an ICU instance for every visible row.
const DATE_FORMAT = { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' };
let wholeSecondsFormatter;
let millisecondFormatter;
function dateFormatter(milliseconds) {
  if (!milliseconds) return wholeSecondsFormatter ??= new Intl.DateTimeFormat('en-CA', DATE_FORMAT);
  return millisecondFormatter ??= new Intl.DateTimeFormat('en-CA', { ...DATE_FORMAT, fractionalSecondDigits: 3 });
}
export function formatDate(value, { withZone = false, milliseconds = false } = {}) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  let year, month, day, hour, minute, second, fractionalSecond;
  for (const part of dateFormatter(milliseconds).formatToParts(date)) {
    switch (part.type) {
      case 'year': year = part.value; break;
      case 'month': month = part.value; break;
      case 'day': day = part.value; break;
      case 'hour': hour = part.value; break;
      case 'minute': minute = part.value; break;
      case 'second': second = part.value; break;
      case 'fractionalSecond': fractionalSecond = part.value; break;
    }
  }
  return `${year}-${month}-${day} ${hour}:${minute}:${second}${milliseconds ? `.${fractionalSecond}` : ''}${withZone ? ' +08:00' : ''}`;
}
export function createRequestGate() { let seq = 0; let controller = null; return { next() { controller?.abort(); controller = new AbortController(); const id = ++seq; return { id, signal: controller.signal, isCurrent: () => id === seq }; }, cancel() { controller?.abort(); controller = null; ++seq; } }; }
export class DialogController {
  constructor(dialog) { this.dialog = dialog; this.previous = null; this.onCancel = this.onCancel.bind(this); }
  get isOpen() { return Boolean(this.dialog?.open); }
  open(initialFocus) {
    if (!this.dialog) return null;
    // 幂等：已在打开状态时直接返回，避免重复 showModal() 抛 InvalidStateError 打断后续流程
    if (this.dialog.open) return this.dialog;
    this.previous = document.activeElement;
    this.dialog.addEventListener('cancel', this.onCancel);
    try {
      if (typeof this.dialog.showModal === 'function') this.dialog.showModal();
      else this.dialog.setAttribute('open', '');
    } catch (_) { if (!this.dialog.open) this.dialog.setAttribute('open', ''); }
    queueMicrotask(() => {
      const target = initialFocus || this.dialog.querySelector('[autofocus],button,input,select,textarea,[tabindex]:not([tabindex="-1"])');
      // 焦点不能落到 iframe 内部（会吞掉父文档的 Esc/交互），必要时退回聚焦弹窗自身
      if (target && target.closest?.('iframe')) this.dialog.focus?.();
      else target?.focus?.();
    });
    return this.dialog;
  }
  close() {
    if (!this.dialog) return null;
    this.dialog.removeEventListener('cancel', this.onCancel);
    try { if (this.dialog.open && typeof this.dialog.close === 'function') this.dialog.close(); } catch (_) {}
    // 兜底：无论何种方式关闭，确保 open 属性被清除（幂等，可安全重复调用）
    this.dialog.removeAttribute('open');
    queueMicrotask(() => this.previous?.focus?.());
    return this.dialog;
  }
  onCancel(event) { event.preventDefault(); this.close(); }
}

/** Roving tab focus shared by resource, query, Redis and CDR tool tabs. */
export function initTabKeyboard(root = document) {
  root.addEventListener('keydown', event => {
    const tab = event.target.closest('[role="tab"]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = $$('[role="tab"]', tab.closest('[role="tablist"]')).filter(item => !item.disabled);
    const index = tabs.indexOf(tab);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault(); tabs[next]?.click(); tabs[next]?.focus();
  });
  root.addEventListener('click', event => {
    const tab = event.target.closest('[role="tab"]');
    if (tab) $$('[role="tab"]', tab.closest('[role="tablist"]')).forEach(item => { item.tabIndex = item === tab ? 0 : -1; });
  });
  $$('[role="tablist"]', root).forEach(list => $$('[role="tab"]', list).forEach((tab, index) => { tab.tabIndex = tab.getAttribute('aria-selected') === 'true' || (index === 0 && !list.querySelector('[aria-selected="true"]')) ? 0 : -1; }));
}

export function initDrawerControls(root = document) {
  root.addEventListener('click', event => {
    const button = event.target.closest('[data-drawer-expand]');
    if (!button) return;
    const drawer = document.getElementById(button.dataset.drawerExpand);
    const expanded = drawer.classList.toggle('expanded');
    button.textContent = expanded ? '收起' : '展开';
    button.setAttribute('aria-expanded', String(expanded));
  });
}

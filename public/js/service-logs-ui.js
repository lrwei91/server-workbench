import { $, announce, createRequestGate, el, getJson, postJson, setText } from '/shared/ui.js';

const LEVEL_OPTIONS = [
  { value: 'ERROR', label: 'ERROR' },
  { value: 'WARN', label: 'WARN' },
  { value: 'INFO', label: 'INFO' },
  { value: 'DEBUG', label: 'DEBUG' },
  { value: '', label: '空级别' },
];
const RANGE_OPTIONS = [
  { value: '15m', label: '近 15 分钟' },
  { value: '1h', label: '近 1 小时' },
  { value: '6h', label: '近 6 小时' },
  { value: '24h', label: '近 24 小时' },
  { value: '7d', label: '近 7 天' },
  { value: 'custom', label: '自定义 (UTC+8)' },
];
const REFRESH_OPTIONS = [
  { value: '0', label: '手动刷新' },
  { value: '10', label: '自动 10 秒' },
  { value: '30', label: '自动 30 秒' },
  { value: '60', label: '自动 60 秒' },
];
const LIMIT_OPTIONS = [100, 200, 500, 1000, 2000, 5000];
const ENV_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'test', label: 'test' },
  { value: 'dev', label: 'dev' },
];
const TRACE_SWATCHES = ['#ff8a6e', '#9dbfff', '#8bd8aa', '#f0c57b', '#d4a5ff', '#7fd4d4'];
const RENDER_BATCH = 200;
const UTC8_OFFSET_MS = 8 * 3600 * 1000;
const numberFormat = new Intl.NumberFormat('zh-CN');

function formatCount(value) { return numberFormat.format(Number(value) || 0); }

function toUtc8InputValue(ms) {
  return new Date(ms + UTC8_OFFSET_MS).toISOString().slice(0, 19);
}

function formatLogTime(raw, { short = false } = {}) {
  const text = String(raw || '').trim();
  if (!text) return '—';
  const normalized = text.replace(/\.(\d{3})000$/, '.$1').replace(/\.000$/, '');
  if (short) {
    const match = /\d{2}:\d{2}:\d{2}/.exec(normalized);
    return match ? match[0] : normalized;
  }
  return normalized;
}

function levelKey(level) {
  const upper = String(level || '').trim().toUpperCase();
  if (upper === 'ERROR' || upper === 'FATAL') return 'error';
  if (upper === 'WARN' || upper === 'WARNING') return 'warn';
  if (upper === 'INFO') return 'info';
  if (upper === 'DEBUG' || upper === 'TRACE') return 'debug';
  return 'empty';
}

function levelLabel(level) {
  const text = String(level || '').trim();
  return text || '空';
}

function formatLineForCopy(item) {
  const parts = [`[${formatLogTime(item.timestamp)}]`, `[${levelLabel(item.level)}]`, `[${item.serviceName || '-'}]`];
  if (item.traceId) parts.push(`[trace=${item.traceId}]`);
  return `${parts.join(' ')} ${String(item.body || '').replace(/\r?\n$/, '')}`;
}

function formatJsonBlock(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch (_) { return String(value); }
}

function serviceColor(name) {
  let hash = 0;
  const text = String(name || '');
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return TRACE_SWATCHES[hash % TRACE_SWATCHES.length];
}

function shortTrace(traceId) {
  const text = String(traceId || '');
  return text.length > 14 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text;
}

function appendHighlighted(container, text, keyword) {
  const source = String(text || '');
  const needle = String(keyword || '').trim();
  if (!needle) { container.textContent = source; return; }
  const lowerSource = source.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const fragment = document.createDocumentFragment();
  let cursor = 0;
  let hits = 0;
  while (cursor < source.length && hits < 200) {
    const found = lowerSource.indexOf(lowerNeedle, cursor);
    if (found < 0) break;
    if (found > cursor) fragment.append(document.createTextNode(source.slice(cursor, found)));
    fragment.append(el('mark', { class: 'sl-mark', text: source.slice(found, found + needle.length) }));
    cursor = found + needle.length;
    hits++;
  }
  if (cursor < source.length) fragment.append(document.createTextNode(source.slice(cursor)));
  container.replaceChildren(fragment);
}

async function copyText(text, label, toast) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制${label}`, 'ok');
  } catch (_) {
    toast(`复制${label}失败，请检查剪贴板权限`, 'err');
  }
}

export function initServiceLogs({ root, state, openConnections, connectSource, renderConnectionList, toast }) {
  if (!root) return { activate() {}, deactivate() {}, syncConnection() {}, restoreStatus: async () => {}, onConnected() {} };

  const gates = {
    services: createRequestGate(),
    instances: createRequestGate(),
    logs: createRequestGate(),
  };

  const view = {
    active: false,
    compactPane: 'services',
    range: '1h',
    customFrom: '',
    customTo: '',
    autoRefreshSec: 0,
    refreshTimer: null,
    refreshRunning: false,
    serviceFilter: '',
    envFilter: 'all',
    groupMode: 'pod',
    sortBy: 'recent',
    collapsedApps: new Set(),
    servicesLoading: false,
    servicesError: '',
    servicesResult: null,
    selection: null, // { kind: 'pod'|'app', label: string, serviceNames: string[] }
    instances: [],
    instancesKey: '',
    mode: 'service', // 'service' | 'trace'
    previousServiceView: null,
    instanceId: '',
    selectedLevels: new Set(), // empty => all levels (including empty string)
    keyword: '',
    excludeKeyword: '',
    traceId: '',
    spanId: '',
    limit: 500,
    order: 'desc',
    wrap: true,
    traceServiceFilter: '',
    logsLoading: false,
    logsError: '',
    logsResult: null,
    renderedLimit: RENDER_BATCH,
    expandedKeys: new Set(),
    lastRefreshedAt: '',
  };

  const statusDot = el('span', { class: 'status-dot', 'aria-hidden': 'true' });
  const statusLabel = el('span', { id: 'slConnectionLabel', text: '未连接' });
  const btnConnect = el('button', { id: 'slBtnConnect', class: 'wb-button primary', type: 'button', text: '连接', on: { click: () => void handleConnectClick() } });
  const btnConnSettings = el('button', { id: 'slBtnConnSettings', class: 'wb-button ghost', type: 'button', text: '设置', on: { click: () => openConnections('serviceLogs') } });
  const rangeSelect = el('select', { id: 'slRangeSelect', class: 'wb-field', 'aria-label': '日志时间范围', on: { change: () => handleRangeChange() } },
    RANGE_OPTIONS.map((opt) => el('option', { value: opt.value, text: opt.label, selected: opt.value === view.range })));
  const refreshSelect = el('select', { id: 'slAutoRefresh', class: 'wb-field', 'aria-label': '自动刷新间隔', on: { change: () => handleAutoRefreshChange() } },
    REFRESH_OPTIONS.map((opt) => el('option', { value: opt.value, text: opt.label })));
  const btnRefresh = el('button', { id: 'slBtnRefresh', class: 'wb-button', type: 'button', text: '刷新', on: { click: () => void handleManualRefresh() } });
  const btnCancel = el('button', { id: 'slBtnCancel', class: 'wb-button ghost hidden', type: 'button', text: '取消', on: { click: () => cancelAll() } });

  const customFromInput = el('input', { id: 'slCustomFrom', class: 'wb-field', type: 'datetime-local', step: '1', 'aria-label': '开始时间（UTC+8）' });
  const customToInput = el('input', { id: 'slCustomTo', class: 'wb-field', type: 'datetime-local', step: '1', 'aria-label': '结束时间（UTC+8）' });
  const btnApplyCustom = el('button', { id: 'slApplyCustom', class: 'wb-button primary', type: 'button', text: '应用时间段', on: { click: () => void applyCustomRange() } });
  const customRangeBar = el('div', { id: 'slCustomRangeBar', class: 'sl-custom-range hidden' },
    el('label', { class: 'sl-inline-label' }, el('span', { text: '开始 (UTC+8)' }), customFromInput),
    el('label', { class: 'sl-inline-label' }, el('span', { text: '结束 (UTC+8)' }), customToInput),
    btnApplyCustom,
    el('span', { class: 'sl-hint', text: '按北京时间匹配 Doris 原始 timestamp，跨度不超过 31 天' }),
  );

  const compactServicesBtn = el('button', { class: 'wb-button', type: 'button', 'aria-pressed': 'true', text: '进程列表', on: { click: () => setCompactPane('services') } });
  const compactLogsBtn = el('button', { class: 'wb-button', type: 'button', 'aria-pressed': 'false', text: '日志明细', on: { click: () => setCompactPane('logs') } });
  const compactSwitch = el('div', { class: 'sl-compact-switch', role: 'group', 'aria-label': '切换视图' }, compactServicesBtn, compactLogsBtn);

  const serviceFilterInput = el('input', {
    id: 'slServiceFilter',
    class: 'wb-field',
    type: 'search',
    autocomplete: 'off',
    placeholder: '筛选进程名或应用名',
    'aria-label': '筛选进程名或应用名',
    on: { input: () => { view.serviceFilter = serviceFilterInput.value.trim().toLowerCase(); renderServiceList(); } },
  });
  const envButtons = new Map();
  const envGroup = el('div', { class: 'sl-chip-group', role: 'group', 'aria-label': '环境过滤' },
    ENV_OPTIONS.map((opt) => {
      const btn = el('button', {
        class: 'sl-chip',
        type: 'button',
        'aria-pressed': String(opt.value === view.envFilter),
        text: opt.label,
        on: { click: () => { view.envFilter = opt.value; syncSidebarControls(); renderServiceList(); } },
      });
      envButtons.set(opt.value, btn);
      return btn;
    }));
  const groupPodBtn = el('button', { class: 'sl-chip', type: 'button', 'aria-pressed': 'true', text: '按 Pod', on: { click: () => { view.groupMode = 'pod'; syncSidebarControls(); renderServiceList(); } } });
  const groupAppBtn = el('button', { class: 'sl-chip', type: 'button', 'aria-pressed': 'false', text: '按应用', on: { click: () => { view.groupMode = 'app'; syncSidebarControls(); renderServiceList(); } } });
  const sortSelect = el('select', {
    id: 'slServiceSort',
    class: 'wb-field sl-compact-select',
    'aria-label': '进程排序方式',
    on: { change: () => { view.sortBy = sortSelect.value; renderServiceList(); } },
  },
    el('option', { value: 'recent', text: '最近活跃' }),
    el('option', { value: 'errors', text: 'ERROR 优先' }),
    el('option', { value: 'volume', text: '日志量' }),
  );
  const serviceStats = el('div', { id: 'slServiceStats', class: 'sl-sidebar-stats', 'aria-live': 'polite' });
  const serviceList = el('div', { id: 'slServiceList', class: 'sl-service-list', 'aria-live': 'polite' });

  const sidebar = el('aside', { id: 'slSidebar', class: 'sl-sidebar', 'aria-label': '活跃进程汇总' },
    el('div', { class: 'sl-sidebar-tools' },
      serviceFilterInput,
      el('div', { class: 'sl-sidebar-row' }, envGroup, el('div', { class: 'sl-chip-group', role: 'group', 'aria-label': '分组方式' }, groupPodBtn, groupAppBtn)),
      el('div', { class: 'sl-sidebar-row sl-sidebar-row--meta' }, serviceStats, sortSelect),
    ),
    serviceList,
  );

  const keywordInput = el('input', { id: 'slKeyword', class: 'wb-field', type: 'search', autocomplete: 'off', placeholder: '包含关键字', 'aria-label': '包含关键字' });
  const excludeInput = el('input', { id: 'slExcludeKeyword', class: 'wb-field', type: 'search', autocomplete: 'off', placeholder: '排除关键字', 'aria-label': '排除关键字' });
  const traceInput = el('input', { id: 'slTraceId', class: 'wb-field sl-mono', type: 'search', autocomplete: 'off', placeholder: 'Trace ID（支持跨进程反查）', 'aria-label': 'Trace ID' });
  const btnTraceLookup = el('button', { id: 'slBtnTraceLookup', class: 'wb-button', type: 'button', text: '反查 Trace', title: '忽略当前进程，按 Trace ID 跨所有进程查询日志', on: { click: () => void lookupTraceFromInput() } });
  const spanInput = el('input', { id: 'slSpanId', class: 'wb-field sl-mono', type: 'search', autocomplete: 'off', placeholder: 'Span ID', 'aria-label': 'Span ID' });
  const instanceSelect = el('select', { id: 'slInstanceSelect', class: 'wb-field sl-instance-select', 'aria-label': '实例筛选', on: { change: () => { view.instanceId = instanceSelect.value; void fetchLogs(); } } },
    el('option', { value: '', text: '全部实例' }));
  const limitSelect = el('select', { id: 'slLimitSelect', class: 'wb-field sl-compact-select', 'aria-label': '查询条数上限', on: { change: () => { view.limit = Number(limitSelect.value) || 500; void fetchLogs(); } } },
    LIMIT_OPTIONS.map((n) => el('option', { value: String(n), text: `${n} 条`, selected: n === view.limit })));
  const btnOrder = el('button', { id: 'slBtnOrder', class: 'wb-button', type: 'button', text: '最新在前', on: { click: () => toggleOrder() } });
  const btnWrap = el('button', { id: 'slBtnWrap', class: 'wb-button ghost', type: 'button', 'aria-pressed': 'true', text: '自动换行', on: { click: () => toggleWrap() } });
  const btnCopyLogs = el('button', { id: 'slBtnCopyLogs', class: 'wb-button ghost', type: 'button', text: '复制日志', disabled: true, on: { click: () => void copyVisibleLogs() } });
  const btnResetFilters = el('button', { id: 'slBtnResetFilters', class: 'wb-button ghost', type: 'button', text: '重置', on: { click: () => resetFilters() } });
  const btnQuery = el('button', { id: 'slBtnQuery', class: 'wb-button primary', type: 'submit', text: '查询' });

  const levelButtons = new Map();
  const levelAllBtn = el('button', { class: 'sl-chip', type: 'button', 'aria-pressed': 'true', text: '全部级别', on: { click: () => { view.selectedLevels.clear(); syncLevelChips(); void fetchLogs(); } } });
  const levelGroup = el('div', { class: 'sl-chip-group', role: 'group', 'aria-label': '日志级别多选' },
    levelAllBtn,
    ...LEVEL_OPTIONS.map((opt) => {
      const btn = el('button', {
        class: `sl-chip sl-chip--${levelKey(opt.value)}`,
        type: 'button',
        'aria-pressed': 'false',
        text: opt.label,
        on: {
          click: () => {
            if (view.selectedLevels.has(opt.value)) view.selectedLevels.delete(opt.value);
            else view.selectedLevels.add(opt.value);
            syncLevelChips();
            void fetchLogs();
          },
        },
      });
      levelButtons.set(opt.value, btn);
      return btn;
    }),
  );

  const filterForm = el('form', {
    id: 'slFilterForm',
    class: 'sl-filters',
    on: {
      submit: (event) => {
        event.preventDefault();
        readFilterInputs();
        if (view.mode === 'trace' && !view.traceId) {
          toast('请输入 Trace ID，或点击「返回进程日志」', 'err');
          traceInput.focus();
          return;
        }
        void fetchLogs();
      },
    },
  },
    el('div', { class: 'sl-filter-row' },
      keywordInput,
      excludeInput,
      el('div', { class: 'sl-trace-field' }, traceInput, btnTraceLookup),
      spanInput,
      btnQuery,
      btnResetFilters,
    ),
    el('div', { class: 'sl-filter-row sl-filter-row--secondary' },
      instanceSelect,
      levelGroup,
      el('div', { class: 'sl-filter-actions' }, limitSelect, btnOrder, btnWrap, btnCopyLogs),
    ),
  );

  const traceBanner = el('div', { id: 'slTraceBanner', class: 'sl-trace-banner hidden', 'aria-live': 'polite' });
  const contextTitle = el('strong', { id: 'slContextTitle', class: 'sl-context-title', text: '未选择进程' });
  const contextMeta = el('span', { id: 'slContextMeta', class: 'sl-context-meta' });
  const logStatus = el('span', { id: 'slLogStatus', class: 'wb-status', role: 'status', 'aria-live': 'polite' });
  const contextBar = el('div', { class: 'sl-context-bar' },
    el('div', { class: 'sl-context-heading' }, contextTitle, contextMeta),
    logStatus,
  );
  const logList = el('div', { id: 'slLogList', class: 'sl-log-list', 'aria-live': 'polite' });

  const mainPane = el('section', { id: 'slMainPane', class: 'sl-main', 'aria-label': '日志明细' },
    filterForm,
    traceBanner,
    contextBar,
    logList,
  );

  const headingBar = el('header', { class: 'feature-page-heading sl-heading' },
    el('div', { class: 'sl-heading-left' },
      el('h1', { id: 'serviceLogsPageTitle', text: '服务日志' }),
      el('div', { class: 'resource-connection sl-conn-pill', 'aria-live': 'polite' }, statusDot, statusLabel),
    ),
    el('div', { class: 'sl-heading-controls' },
      rangeSelect,
      refreshSelect,
      btnRefresh,
      btnCancel,
      btnConnect,
      btnConnSettings,
    ),
  );

  const workspace = el('div', { class: 'sl-workspace' }, sidebar, mainPane);
  root.dataset.slView = view.compactPane;
  root.replaceChildren(headingBar, customRangeBar, compactSwitch, workspace);

  function isConnected() { return Boolean(state.serviceLogs?.connected); }
  function currentConfig() { return state.serviceLogs?.config || state.connectionProfiles?.serviceLogs || {}; }

  function setCompactPane(pane) {
    view.compactPane = pane === 'logs' ? 'logs' : 'services';
    root.dataset.slView = view.compactPane;
    compactServicesBtn.setAttribute('aria-pressed', String(view.compactPane === 'services'));
    compactLogsBtn.setAttribute('aria-pressed', String(view.compactPane === 'logs'));
  }

  function updateCompactLabels() {
    const svcCount = view.servicesResult?.items?.length;
    const logCount = visibleLogItems().length;
    setText(compactServicesBtn, svcCount != null ? `进程列表 (${svcCount})` : '进程列表');
    setText(compactLogsBtn, view.logsResult ? `日志明细 (${logCount})` : '日志明细');
  }

  function syncSidebarControls() {
    for (const [value, btn] of envButtons) btn.setAttribute('aria-pressed', String(view.envFilter === value));
    groupPodBtn.setAttribute('aria-pressed', String(view.groupMode === 'pod'));
    groupAppBtn.setAttribute('aria-pressed', String(view.groupMode === 'app'));
  }

  function syncLevelChips() {
    levelAllBtn.setAttribute('aria-pressed', String(view.selectedLevels.size === 0));
    for (const [value, btn] of levelButtons) btn.setAttribute('aria-pressed', String(view.selectedLevels.has(value)));
  }

  function syncToolbarState() {
    const busy = view.servicesLoading || view.logsLoading;
    btnCancel.classList.toggle('hidden', !busy);
    setText(btnOrder, view.order === 'asc' ? '正序阅读' : '最新在前');
    btnWrap.setAttribute('aria-pressed', String(view.wrap));
    logList.classList.toggle('sl-nowrap', !view.wrap);
    instanceSelect.disabled = view.mode === 'trace' || !view.selection;
    limitSelect.value = String(view.limit);
    const custom = view.range === 'custom';
    refreshSelect.disabled = custom;
    refreshSelect.title = custom ? '自定义固定时间段下不自动刷新' : '按设定间隔串行刷新，离开页面或隐藏时自动暂停';
    btnCopyLogs.disabled = visibleLogItems().length === 0;
  }

  function syncConnection() {
    const connected = isConnected();
    const cfg = currentConfig();
    statusDot.classList.toggle('on', connected);
    if (connected) {
      let host = cfg.url || '';
      try { host = new URL(cfg.url).host; } catch (_) {}
      setText(statusLabel, host ? `已连接 · ${host}` : '已连接');
      btnConnect.classList.add('hidden');
      setText(btnConnSettings, '连接设置');
    } else if (cfg.configured) {
      setText(statusLabel, '未连接（已读取配置）');
      btnConnect.classList.remove('hidden');
      setText(btnConnect, '连接');
      btnConnect.disabled = false;
      setText(btnConnSettings, '设置');
    } else {
      setText(statusLabel, '待配置账号');
      btnConnect.classList.add('hidden');
      setText(btnConnSettings, '配置并连接');
    }
    syncAutoRefresh();
    if (!connected && !view.servicesResult) {
      renderServiceList();
      renderLogs();
    }
  }

  function clearRefreshTimer() {
    clearTimeout(view.refreshTimer);
    view.refreshTimer = null;
  }

  function canAutoRefresh() {
    return view.active && !document.hidden && isConnected() && view.autoRefreshSec > 0 && view.range !== 'custom';
  }

  function syncAutoRefresh() {
    clearRefreshTimer();
    if (!canAutoRefresh() || view.refreshRunning) return;
    view.refreshTimer = setTimeout(() => { void runAutoRefresh(); }, view.autoRefreshSec * 1000);
  }

  async function runAutoRefresh() {
    if (!canAutoRefresh() || view.refreshRunning) return;
    view.refreshRunning = true;
    try {
      if (view.mode === 'trace' && view.traceId) {
        await fetchLogs({ silent: true, resetRendered: false });
      } else {
        await fetchServices({ silent: true, autoSelect: !view.selection });
        if (view.active && isConnected() && view.mode === 'service' && view.selection) {
          await fetchLogs({ silent: true, resetRendered: false });
        }
      }
    } finally {
      view.refreshRunning = false;
      syncAutoRefresh();
    }
  }

  function timePayload() {
    if (view.range === 'custom') {
      return {
        range: 'custom',
        from: view.customFrom.replace('T', ' '),
        to: view.customTo.replace('T', ' '),
      };
    }
    return { range: view.range };
  }

  function ensureCustomDefaults() {
    if (view.customFrom && view.customTo) return;
    const now = Date.now();
    view.customFrom = toUtc8InputValue(now - 3600 * 1000);
    view.customTo = toUtc8InputValue(now);
    customFromInput.value = view.customFrom;
    customToInput.value = view.customTo;
  }

  function handleRangeChange() {
    view.range = rangeSelect.value;
    const isCustom = view.range === 'custom';
    customRangeBar.classList.toggle('hidden', !isCustom);
    syncToolbarState();
    syncAutoRefresh();
    if (isCustom) {
      ensureCustomDefaults();
      customFromInput.focus();
      return;
    }
    if (isConnected()) void refreshCurrentScope();
  }

  async function applyCustomRange() {
    const from = customFromInput.value.trim();
    const to = customToInput.value.trim();
    if (!from || !to) { toast('请填写完整的开始和结束时间（UTC+8）', 'err'); return; }
    if (from > to) { toast('开始时间不能晚于结束时间', 'err'); return; }
    view.customFrom = from;
    view.customTo = to;
    if (!await ensureConnected()) return;
    await refreshCurrentScope();
  }

  function handleAutoRefreshChange() {
    view.autoRefreshSec = Math.max(0, Number(refreshSelect.value) || 0);
    syncAutoRefresh();
    updateContextBar();
  }

  function readFilterInputs() {
    view.keyword = keywordInput.value.trim();
    view.excludeKeyword = excludeInput.value.trim();
    view.traceId = traceInput.value.trim();
    view.spanId = spanInput.value.trim();
  }

  function writeFilterInputs() {
    keywordInput.value = view.keyword;
    excludeInput.value = view.excludeKeyword;
    traceInput.value = view.traceId;
    spanInput.value = view.spanId;
    instanceSelect.value = view.instanceId;
    limitSelect.value = String(view.limit);
    syncLevelChips();
    syncToolbarState();
  }

  async function handleConnectClick() {
    if (!currentConfig().configured) { openConnections('serviceLogs'); return; }
    btnConnect.disabled = true;
    setText(btnConnect, '连接中…');
    try {
      const ok = await connectSource('serviceLogs');
      if (ok && view.active) await refreshCurrentScope();
    } finally {
      syncConnection();
    }
  }

  async function ensureConnected() {
    if (isConnected()) return true;
    if (currentConfig().configured) {
      const ok = await connectSource('serviceLogs');
      syncConnection();
      return ok;
    }
    openConnections('serviceLogs');
    toast('请先在连接设置中填写 Grafana 账号和密码', 'err');
    return false;
  }

  async function handleManualRefresh() {
    if (!await ensureConnected()) return;
    await refreshCurrentScope();
  }

  async function refreshCurrentScope() {
    view.instancesKey = '';
    if (view.mode === 'trace' && view.traceId) {
      await Promise.all([fetchServices({ silent: true, autoSelect: false }), fetchLogs()]);
      return;
    }
    await fetchServices({ autoSelect: true });
    if (view.selection && isConnected() && view.mode === 'service') {
      await Promise.all([fetchInstances(), fetchLogs()]);
    }
  }

  function cancelAll() {
    gates.services.cancel();
    gates.instances.cancel();
    gates.logs.cancel();
    view.servicesLoading = false;
    view.logsLoading = false;
    announce(logStatus, '已取消当前查询', 'info');
    syncToolbarState();
    renderServiceList();
    if (!view.logsResult) renderLogs();
  }

  function filteredServices() {
    const items = view.servicesResult?.items || [];
    const filtered = items.filter((item) => {
      if (view.envFilter !== 'all' && item.env !== view.envFilter) return false;
      if (view.serviceFilter) {
        const hay = `${item.serviceName} ${item.appName} ${item.namespace}`.toLowerCase();
        if (!hay.includes(view.serviceFilter)) return false;
      }
      return true;
    });
    const compare = {
      recent: (a, b) => b.lastTimestamp.localeCompare(a.lastTimestamp) || b.totalCount - a.totalCount,
      errors: (a, b) => (b.errorCount - a.errorCount) || (b.warnCount - a.warnCount) || b.lastTimestamp.localeCompare(a.lastTimestamp),
      volume: (a, b) => (b.totalCount - a.totalCount) || b.lastTimestamp.localeCompare(a.lastTimestamp),
    }[view.sortBy] || ((a, b) => b.lastTimestamp.localeCompare(a.lastTimestamp));
    return filtered.sort(compare);
  }

  function reconcileSelection(items) {
    if (!view.selection) return false;
    const present = new Set(items.map((item) => item.serviceName));
    if (view.selection.kind === 'pod') {
      return present.has(view.selection.serviceNames[0]);
    }
    const matching = items.filter((item) => (item.appName || '未标注应用') === view.selection.label).map((item) => item.serviceName);
    if (!matching.length) return false;
    view.selection = { kind: 'app', label: view.selection.label, serviceNames: matching.slice(0, 50) };
    return true;
  }

  async function fetchServices({ silent = false, autoSelect = false } = {}) {
    if (!isConnected()) return;
    const req = gates.services.next();
    view.servicesLoading = true;
    if (!silent) {
      view.servicesError = '';
      if (!view.servicesResult) setText(serviceStats, '正在加载进程…');
    }
    syncToolbarState();
    try {
      const response = await postJson('/api/service-logs/services', timePayload(), { signal: req.signal, timeout: 35000 });
      if (!req.isCurrent()) return;
      view.servicesResult = response.result || { items: [] };
      view.servicesError = '';
      view.lastRefreshedAt = formatLogTime(toUtc8InputValue(Date.now()), { short: true });
      const items = view.servicesResult.items || [];
      if (items.length && autoSelect && view.mode === 'service') {
        const kept = reconcileSelection(items);
        if (!kept) {
          const candidates = filteredServices();
          const pick = candidates[0] || items[0];
          view.selection = { kind: 'pod', label: pick.serviceName, serviceNames: [pick.serviceName] };
          view.instanceId = '';
          view.instancesKey = '';
        }
      }
      renderServiceList();
      updateContextBar();
    } catch (error) {
      if (!req.isCurrent() || error.code === 'REQUEST_ABORTED' || error.code === 'QUERY_CANCELLED') return;
      view.servicesError = error.message || '加载进程列表失败';
      if (error.code === 'GRAFANA_AUTH_FAILED' || error.code === 'SERVICE_LOGS_NOT_CONNECTED') {
        state.serviceLogs.connected = false;
        syncConnection();
        renderConnectionList();
      }
      renderServiceList();
      if (!silent) announce(logStatus, view.servicesError, 'error');
    } finally {
      if (req.isCurrent()) {
        view.servicesLoading = false;
        syncToolbarState();
        updateCompactLabels();
        syncAutoRefresh();
      }
    }
  }

  async function fetchInstances() {
    if (!isConnected() || !view.selection || view.mode === 'trace') return;
    const scope = view.selection.serviceNames;
    const cacheKey = JSON.stringify([timePayload(), scope]);
    if (cacheKey === view.instancesKey) return;
    const req = gates.instances.next();
    try {
      const response = await postJson('/api/service-logs/instances', { ...timePayload(), serviceNames: scope }, { signal: req.signal, timeout: 35000 });
      if (!req.isCurrent()) return;
      view.instances = response.result?.items || [];
      view.instancesKey = cacheKey;
      renderInstanceOptions();
    } catch (error) {
      if (!req.isCurrent() || error.code === 'REQUEST_ABORTED' || error.code === 'QUERY_CANCELLED') return;
      view.instances = [];
      renderInstanceOptions();
    }
  }

  function renderInstanceOptions() {
    const previous = view.instanceId;
    const options = [el('option', { value: '', text: view.instances.length ? `全部实例 (${view.instances.length})` : '全部实例' })];
    for (const item of view.instances) {
      const label = item.instanceId || '(空实例)';
      options.push(el('option', { value: item.instanceId, text: `${label} (${formatCount(item.totalCount)})` }));
    }
    instanceSelect.replaceChildren(...options);
    if (previous && view.instances.some((item) => item.instanceId === previous)) {
      instanceSelect.value = previous;
    } else {
      view.instanceId = '';
      instanceSelect.value = '';
    }
  }

  async function fetchLogs({ silent = false, resetRendered = true } = {}) {
    if (!isConnected()) return;
    if (view.mode === 'service' && !view.selection) {
      view.logsResult = null;
      renderLogs();
      return;
    }
    if (view.mode === 'trace' && !view.traceId) return;
    const req = gates.logs.next();
    view.logsLoading = true;
    view.logsError = '';
    if (!silent) {
      announce(logStatus, view.mode === 'trace' ? `正在跨进程反查 Trace ${shortTrace(view.traceId)}…` : '正在查询日志…', 'info');
      if (!view.logsResult) logList.replaceChildren(el('div', { class: 'sl-empty' }, el('strong', { text: '查询中…' })));
    }
    syncToolbarState();
    const payload = {
      ...timePayload(),
      mode: view.mode,
      limit: view.limit,
      order: view.order,
    };
    if (view.mode === 'service') {
      payload.serviceNames = view.selection.serviceNames;
      if (view.instanceId) payload.instanceId = view.instanceId;
    }
    if (view.selectedLevels.size > 0) payload.severities = [...view.selectedLevels];
    if (view.keyword) payload.keyword = view.keyword;
    if (view.excludeKeyword) payload.excludeKeyword = view.excludeKeyword;
    if (view.traceId) payload.traceId = view.traceId;
    if (view.spanId) payload.spanId = view.spanId;
    try {
      const response = await postJson('/api/service-logs/query', payload, { signal: req.signal, timeout: 35000 });
      if (!req.isCurrent()) return;
      view.logsResult = response.result || { items: [], services: [], total: 0, hasMore: false };
      view.logsError = '';
      view.lastRefreshedAt = formatLogTime(toUtc8InputValue(Date.now()), { short: true });
      if (resetRendered) {
        view.renderedLimit = RENDER_BATCH;
        view.expandedKeys.clear();
      }
      if (view.traceServiceFilter && !(view.logsResult.services || []).some((s) => s.serviceName === view.traceServiceFilter)) {
        view.traceServiceFilter = '';
      }
      renderTraceBanner();
      updateContextBar();
      renderLogs();
    } catch (error) {
      if (!req.isCurrent() || error.code === 'REQUEST_ABORTED' || error.code === 'QUERY_CANCELLED') return;
      view.logsError = error.message || '日志查询失败';
      if (error.code === 'GRAFANA_AUTH_FAILED' || error.code === 'SERVICE_LOGS_NOT_CONNECTED') {
        state.serviceLogs.connected = false;
        syncConnection();
        renderConnectionList();
      }
      announce(logStatus, view.logsError, 'error');
      renderLogs();
    } finally {
      if (req.isCurrent()) {
        view.logsLoading = false;
        updateContextBar();
        syncToolbarState();
        updateCompactLabels();
        syncAutoRefresh();
      }
    }
  }

  function selectScope(selection) {
    const leavingTrace = view.mode === 'trace';
    view.mode = 'service';
    view.previousServiceView = null;
    view.traceServiceFilter = '';
    if (leavingTrace) {
      view.traceId = '';
      view.spanId = '';
      view.order = 'desc';
      writeFilterInputs();
    }
    view.selection = selection;
    view.instanceId = '';
    view.instances = [];
    view.instancesKey = '';
    renderInstanceOptions();
    renderServiceList();
    renderTraceBanner();
    setCompactPane('logs');
    void Promise.all([fetchInstances(), fetchLogs()]);
  }

  async function enterTraceLookup(traceId, { keepSpan = false } = {}) {
    const target = String(traceId || '').trim();
    if (!target) { toast('请输入要反查的 Trace ID', 'err'); return; }
    if (!await ensureConnected()) return;
    if (view.mode !== 'trace') {
      view.previousServiceView = {
        selection: view.selection ? { ...view.selection, serviceNames: [...view.selection.serviceNames] } : null,
        instanceId: view.instanceId,
        selectedLevels: new Set(view.selectedLevels),
        keyword: view.keyword,
        excludeKeyword: view.excludeKeyword,
        traceId: view.traceId,
        spanId: view.spanId,
        limit: view.limit,
        order: view.order,
      };
    }
    view.mode = 'trace';
    view.traceId = target;
    if (!keepSpan) {
      view.spanId = '';
      view.keyword = '';
      view.excludeKeyword = '';
      view.selectedLevels.clear();
    }
    view.traceServiceFilter = '';
    view.order = 'asc';
    if (view.limit < 1000) view.limit = 1000;
    writeFilterInputs();
    renderServiceList();
    renderTraceBanner();
    setCompactPane('logs');
    await fetchLogs();
  }

  async function lookupTraceFromInput() {
    readFilterInputs();
    await enterTraceLookup(view.traceId, { keepSpan: Boolean(view.spanId) });
  }

  function exitTraceLookup() {
    const prev = view.previousServiceView;
    view.mode = 'service';
    view.previousServiceView = null;
    view.traceServiceFilter = '';
    if (prev) {
      view.selection = prev.selection;
      view.instanceId = prev.instanceId;
      view.selectedLevels = new Set(prev.selectedLevels);
      view.keyword = prev.keyword;
      view.excludeKeyword = prev.excludeKeyword;
      view.traceId = prev.traceId;
      view.spanId = prev.spanId;
      view.limit = prev.limit;
      view.order = prev.order;
    } else {
      view.traceId = '';
      view.spanId = '';
      view.order = 'desc';
    }
    writeFilterInputs();
    renderTraceBanner();
    renderServiceList();
    if (view.selection && isConnected()) void Promise.all([fetchInstances(), fetchLogs()]);
    else { view.logsResult = null; updateContextBar(); renderLogs(); }
  }

  function toggleOrder() {
    view.order = view.order === 'asc' ? 'desc' : 'asc';
    syncToolbarState();
    if (isConnected() && (view.selection || (view.mode === 'trace' && view.traceId))) void fetchLogs();
  }

  function toggleWrap() {
    view.wrap = !view.wrap;
    syncToolbarState();
  }

  function resetFilters() {
    view.keyword = '';
    view.excludeKeyword = '';
    view.spanId = '';
    view.selectedLevels.clear();
    if (view.mode === 'service') {
      view.traceId = '';
      view.instanceId = '';
    } else {
      view.traceServiceFilter = '';
    }
    writeFilterInputs();
    renderTraceBanner();
    if (isConnected() && (view.selection || (view.mode === 'trace' && view.traceId))) void fetchLogs();
  }

  function visibleLogItems() {
    const items = view.logsResult?.items || [];
    if (view.mode === 'trace' && view.traceServiceFilter) {
      return items.filter((item) => item.serviceName === view.traceServiceFilter);
    }
    return items;
  }

  async function copyVisibleLogs() {
    const items = visibleLogItems();
    if (!items.length) return;
    await copyText(items.map(formatLineForCopy).join('\n'), ` ${items.length} 条日志`, toast);
  }

  function isPodSelected(serviceName) {
    return view.mode === 'service' && view.selection?.kind === 'pod' && view.selection.serviceNames[0] === serviceName;
  }

  function isAppSelected(appLabel) {
    return view.mode === 'service' && view.selection?.kind === 'app' && view.selection.label === appLabel;
  }

  function renderPodButton(item, { nested = false } = {}) {
    const selected = isPodSelected(item.serviceName);
    const badges = [];
    if (item.env === 'test' || item.env === 'dev' || item.env === 'prod') {
      badges.push(el('span', { class: `sl-tag sl-tag--env-${item.env}`, text: item.env }));
    }
    if (item.errorCount > 0) badges.push(el('span', { class: 'sl-tag sl-tag--error', text: `ERR ${formatCount(item.errorCount)}` }));
    if (item.warnCount > 0) badges.push(el('span', { class: 'sl-tag sl-tag--warn', text: `WARN ${formatCount(item.warnCount)}` }));
    return el('button', {
      class: `sl-service-item${nested ? ' sl-service-item--nested' : ''}${selected ? ' active' : ''}`,
      type: 'button',
      'aria-pressed': String(selected),
      title: `${item.serviceName}${item.appName ? `\n应用：${item.appName}` : ''}\n最近日志：${formatLogTime(item.lastTimestamp)} (UTC+8)`,
      on: { click: () => selectScope({ kind: 'pod', label: item.serviceName, serviceNames: [item.serviceName] }) },
    },
      el('span', { class: 'sl-service-name sl-mono', text: item.serviceName }),
      el('span', { class: 'sl-service-meta' },
        el('span', { class: 'sl-mono', text: formatLogTime(item.lastTimestamp, { short: true }) }),
        el('span', { class: 'sl-mono', text: `${formatCount(item.totalCount)} 条` }),
        ...badges,
      ),
    );
  }

  function renderServiceList() {
    if (!isConnected() && !view.servicesResult) {
      setText(serviceStats, '未连接');
      const cfg = currentConfig();
      serviceList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '服务日志未连接' }),
        el('span', { text: cfg.configured ? '点击连接后拉取当前时间窗口内的活跃进程与日志汇总。' : '通过本地 Node 代理查询 Grafana dogstack2，请先配置账号和密码。' }),
        el('button', { class: 'wb-button primary', type: 'button', text: cfg.configured ? '立即连接' : '打开连接设置', on: { click: () => void handleConnectClick() } }),
      ));
      return;
    }
    if (view.servicesError && !view.servicesResult) {
      setText(serviceStats, '加载失败');
      serviceList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '获取进程汇总失败' }),
        el('span', { text: view.servicesError }),
        el('button', { class: 'wb-button primary', type: 'button', text: '重试', on: { click: () => void handleManualRefresh() } }),
      ));
      return;
    }
    const items = filteredServices();
    const allCount = view.servicesResult?.items?.length || 0;
    const totalLogs = items.reduce((sum, item) => sum + item.totalCount, 0);
    const totalErrors = items.reduce((sum, item) => sum + item.errorCount, 0);
    setText(serviceStats, `${items.length}${items.length !== allCount ? `/${allCount}` : ''} 个进程 · ${formatCount(totalLogs)} 条${totalErrors ? ` · ${formatCount(totalErrors)} ERR` : ''}`);
    if (!items.length) {
      serviceList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: allCount ? '没有匹配的进程' : '该时间段暂无日志进程' }),
        el('span', { text: allCount ? '可清空搜索词或切换环境过滤。' : '可扩大上方时间范围后重新刷新。' }),
      ));
      return;
    }
    const fragment = document.createDocumentFragment();
    if (view.servicesResult?.truncated) {
      fragment.append(el('div', { class: 'sl-sidebar-notice', text: `仅展示最近活跃的前 ${allCount} 个进程` }));
    }
    if (view.groupMode === 'app') {
      const groups = new Map();
      for (const item of items) {
        const key = item.appName || '未标注应用';
        let group = groups.get(key);
        if (!group) {
          group = { label: key, items: [], totalCount: 0, errorCount: 0, warnCount: 0, lastTimestamp: '' };
          groups.set(key, group);
        }
        group.items.push(item);
        group.totalCount += item.totalCount;
        group.errorCount += item.errorCount;
        group.warnCount += item.warnCount;
        if (item.lastTimestamp > group.lastTimestamp) group.lastTimestamp = item.lastTimestamp;
      }
      for (const group of groups.values()) {
        const collapsed = view.collapsedApps.has(group.label);
        const selected = isAppSelected(group.label);
        const header = el('div', { class: 'sl-app-header' },
          el('button', {
            class: 'sl-app-toggle',
            type: 'button',
            'aria-expanded': String(!collapsed),
            'aria-label': `${collapsed ? '展开' : '折叠'} ${group.label}`,
            text: collapsed ? '▸' : '▾',
            on: { click: () => { if (collapsed) view.collapsedApps.delete(group.label); else view.collapsedApps.add(group.label); renderServiceList(); } },
          }),
          el('button', {
            class: `sl-app-button${selected ? ' active' : ''}`,
            type: 'button',
            'aria-pressed': String(selected),
            title: `汇总查看应用 ${group.label} 下的 ${Math.min(group.items.length, 50)} 个 Pod`,
            on: { click: () => selectScope({ kind: 'app', label: group.label, serviceNames: group.items.slice(0, 50).map((item) => item.serviceName) }) },
          },
            el('span', { class: 'sl-service-name', text: group.label }),
            el('span', { class: 'sl-service-meta' },
              el('span', { text: `${group.items.length} Pod` }),
              el('span', { class: 'sl-mono', text: `${formatCount(group.totalCount)} 条` }),
              group.errorCount > 0 ? el('span', { class: 'sl-tag sl-tag--error', text: `ERR ${formatCount(group.errorCount)}` }) : null,
            ),
          ),
        );
        const box = el('div', { class: 'sl-app-group' }, header);
        if (!collapsed) {
          for (const item of group.items) box.append(renderPodButton(item, { nested: true }));
        }
        fragment.append(box);
      }
    } else {
      for (const item of items) fragment.append(renderPodButton(item));
    }
    serviceList.replaceChildren(fragment);
  }

  function renderTraceBanner() {
    if (view.mode !== 'trace') {
      traceBanner.classList.add('hidden');
      traceBanner.replaceChildren();
      return;
    }
    const result = view.logsResult;
    const services = result?.services || [];
    const chips = services.length > 1
      ? el('div', { class: 'sl-trace-services', role: 'group', 'aria-label': '按命中进程过滤' },
        el('button', {
          class: 'sl-chip',
          type: 'button',
          'aria-pressed': String(!view.traceServiceFilter),
          text: `全部进程 (${formatCount(result.total)})`,
          on: { click: () => { view.traceServiceFilter = ''; view.renderedLimit = RENDER_BATCH; renderTraceBanner(); renderLogs(); updateCompactLabels(); } },
        }),
        ...services.map((svc) => el('button', {
          class: 'sl-chip sl-trace-svc-chip',
          type: 'button',
          'aria-pressed': String(view.traceServiceFilter === svc.serviceName),
          on: { click: () => { view.traceServiceFilter = view.traceServiceFilter === svc.serviceName ? '' : svc.serviceName; view.renderedLimit = RENDER_BATCH; renderTraceBanner(); renderLogs(); updateCompactLabels(); } },
        },
          el('span', { class: 'sl-svc-dot', style: `background:${serviceColor(svc.serviceName)}`, 'aria-hidden': 'true' }),
          `${svc.serviceName} (${formatCount(svc.count)})`,
        )),
      )
      : null;

    traceBanner.replaceChildren(
      el('div', { class: 'sl-trace-banner-top' },
        el('div', { class: 'sl-trace-title' },
          el('strong', { text: '跨进程 Trace 反查' }),
          el('code', { class: 'sl-mono', text: view.traceId }),
          result ? el('span', { class: 'sl-context-meta', text: `命中 ${services.length} 个进程 · ${formatCount(result.total)} 条` }) : null,
        ),
        el('div', { class: 'sl-trace-actions' },
          el('button', { class: 'wb-button ghost', type: 'button', text: '复制 Trace ID', on: { click: () => void copyText(view.traceId, 'Trace ID', toast) } }),
          el('button', { class: 'wb-button', type: 'button', text: '返回进程日志', on: { click: () => exitTraceLookup() } }),
        ),
      ),
      chips,
    );
    traceBanner.classList.remove('hidden');
  }

  function updateContextBar() {
    if (view.mode === 'trace') {
      setText(contextTitle, `Trace · ${shortTrace(view.traceId)}`);
      contextTitle.title = view.traceId;
    } else if (view.selection) {
      const label = view.selection.kind === 'app'
        ? `应用 · ${view.selection.label}（${view.selection.serviceNames.length} 个 Pod）`
        : view.selection.label;
      setText(contextTitle, label);
      contextTitle.title = view.selection.serviceNames.join('\n');
    } else {
      setText(contextTitle, '未选择进程');
      contextTitle.title = '';
    }
    const metaParts = [];
    if (view.logsResult) {
      metaParts.push(`${formatCount(view.logsResult.total)} 条${view.logsResult.hasMore ? '（已达上限，仍有更多）' : ''}`);
      metaParts.push(`${view.logsResult.durationMs} ms`);
    }
    metaParts.push('UTC+8');
    if (view.lastRefreshedAt) metaParts.push(`更新于 ${view.lastRefreshedAt}`);
    if (view.autoRefreshSec > 0 && view.range !== 'custom' && isConnected()) metaParts.push(`自动 ${view.autoRefreshSec}s`);
    setText(contextMeta, metaParts.join(' · '));
    if (!view.logsLoading && !view.logsError) announce(logStatus, '', 'info');
  }

  function buildDetailNode(item) {
    const pairs = [
      ['时间 (UTC+8)', item.timestamp || '—'],
      ['进程', item.serviceName || '—'],
      ['实例', item.instanceId || '—'],
      ['级别', levelLabel(item.level)],
      ['Scope', item.scopeName || '—'],
    ];
    const grid = el('dl', { class: 'sl-detail-grid' },
      ...pairs.map(([k, v]) => el('div', {}, el('dt', { text: k }), el('dd', { class: 'sl-mono', text: v }))),
    );
    if (item.traceId) {
      grid.append(el('div', {},
        el('dt', { text: 'Trace ID' }),
        el('dd', { class: 'sl-detail-inline' },
          el('code', { class: 'sl-mono', text: item.traceId }),
          el('button', { class: 'sl-mini-action', type: 'button', text: '跨进程反查', on: { click: () => void enterTraceLookup(item.traceId) } }),
          el('button', { class: 'sl-mini-action', type: 'button', text: '复制', on: { click: () => void copyText(item.traceId, 'Trace ID', toast) } }),
        ),
      ));
    }
    if (item.spanId) {
      grid.append(el('div', {},
        el('dt', { text: 'Span ID' }),
        el('dd', { class: 'sl-detail-inline' },
          el('code', { class: 'sl-mono', text: item.spanId }),
          el('button', { class: 'sl-mini-action', type: 'button', text: '按 Span 筛选', on: { click: () => { view.spanId = item.spanId; spanInput.value = item.spanId; void fetchLogs(); } } }),
          el('button', { class: 'sl-mini-action', type: 'button', text: '复制', on: { click: () => void copyText(item.spanId, 'Span ID', toast) } }),
        ),
      ));
    }
    const detail = el('div', { class: 'sl-log-detail' }, grid);
    const logAttrText = formatJsonBlock(item.logAttributes);
    if (logAttrText) {
      detail.append(el('div', { class: 'sl-attr-block' }, el('strong', { text: 'log_attributes' }), el('pre', { class: 'sl-mono', text: logAttrText })));
    }
    const resAttrText = formatJsonBlock(item.resourceAttributes);
    if (resAttrText) {
      detail.append(el('div', { class: 'sl-attr-block' }, el('strong', { text: 'resource_attributes' }), el('pre', { class: 'sl-mono', text: resAttrText })));
    }
    return detail;
  }

  function renderLogs() {
    updateContextBar();
    syncToolbarState();
    if (!isConnected() && !view.logsResult) {
      logList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '等待连接服务日志' }),
        el('span', { text: '连接后可按进程或应用查看实时日志，支持自动刷新与 Trace ID 跨进程反查。' }),
      ));
      return;
    }
    if (view.logsError && !view.logsResult) {
      logList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '日志查询失败' }),
        el('span', { text: view.logsError }),
        el('button', { class: 'wb-button primary', type: 'button', text: '重试', on: { click: () => void fetchLogs() } }),
      ));
      return;
    }
    if (view.mode === 'service' && !view.selection) {
      logList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '请从左侧选择进程' }),
        el('span', { text: '点击任意 Pod 或应用分组即可加载日志；也可直接在上方输入 Trace ID 跨进程反查。' }),
      ));
      return;
    }
    const items = visibleLogItems();
    if (!items.length) {
      const expandButtons = view.mode === 'trace' && view.range !== '24h' && view.range !== '7d'
        ? el('div', { class: 'sl-empty-actions' },
          ...['1h', '6h', '24h'].filter((r) => r !== view.range).map((r) => el('button', {
            class: 'wb-button',
            type: 'button',
            text: `扩大到${RANGE_OPTIONS.find((o) => o.value === r)?.label || r}`,
            on: { click: () => { view.range = r; rangeSelect.value = r; customRangeBar.classList.add('hidden'); void fetchLogs(); } },
          })),
        )
        : null;
      logList.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: view.mode === 'trace' ? '当前时间范围内未命中该 Trace' : '暂无匹配日志' }),
        el('span', { text: view.mode === 'trace' ? 'Trace 可能落在更早时间窗口，可尝试扩大时间范围或检查 Trace ID。' : '请尝试调整时间范围、日志级别或关键字条件。' }),
        expandButtons,
      ));
      return;
    }

    const showServiceBadge = view.mode === 'trace' || (view.selection?.serviceNames?.length || 0) > 1;
    const count = Math.min(items.length, view.renderedLimit);
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const item = items[i];
      const rowKey = `${item.timestamp}|${item.serviceName}|${item.spanId}|${i}`;
      const expanded = view.expandedKeys.has(rowKey);
      const lvl = levelKey(item.level);
      const toggleBtn = el('button', {
        class: 'sl-row-toggle',
        type: 'button',
        'aria-expanded': String(expanded),
        'aria-label': expanded ? '收起日志详情' : '展开日志详情',
        text: expanded ? '▾' : '▸',
      });
      const bodyNode = el('div', { class: 'sl-log-body sl-mono' });
      appendHighlighted(bodyNode, item.body.replace(/\r?\n$/, ''), view.keyword);
      const head = el('div', { class: 'sl-log-head' },
        toggleBtn,
        el('span', { class: 'sl-log-time sl-mono', text: formatLogTime(item.timestamp), title: `${item.timestamp} (UTC+8)` }),
        el('span', { class: `sl-level sl-level--${lvl}`, text: levelLabel(item.level) }),
        showServiceBadge ? el('span', { class: 'sl-row-service sl-mono', title: item.serviceName },
          el('span', { class: 'sl-svc-dot', style: `background:${serviceColor(item.serviceName)}`, 'aria-hidden': 'true' }),
          item.serviceName,
        ) : null,
        item.traceId ? el('button', {
          class: 'sl-trace-link sl-mono',
          type: 'button',
          title: `跨进程反查 Trace：${item.traceId}`,
          text: `trace ${shortTrace(item.traceId)}`,
          on: { click: () => void enterTraceLookup(item.traceId) },
        }) : null,
        el('button', {
          class: 'sl-mini-action sl-row-copy',
          type: 'button',
          text: '复制',
          on: { click: () => void copyText(formatLineForCopy(item), '日志行', toast) },
        }),
      );
      const row = el('article', { class: `sl-log-row sl-log-row--${lvl}${expanded ? ' expanded' : ''}` }, head, bodyNode);
      if (expanded) row.append(buildDetailNode(item));
      toggleBtn.addEventListener('click', () => {
        const nextOpen = !view.expandedKeys.has(rowKey);
        if (nextOpen) {
          view.expandedKeys.add(rowKey);
          row.classList.add('expanded');
          row.append(buildDetailNode(item));
        } else {
          view.expandedKeys.delete(rowKey);
          row.classList.remove('expanded');
          row.querySelector('.sl-log-detail')?.remove();
        }
        toggleBtn.setAttribute('aria-expanded', String(nextOpen));
        toggleBtn.setAttribute('aria-label', nextOpen ? '收起日志详情' : '展开日志详情');
        toggleBtn.textContent = nextOpen ? '▾' : '▸';
      });
      fragment.append(row);
    }
    if (items.length > count) {
      const remaining = items.length - count;
      fragment.append(el('div', { class: 'sl-more-bar' },
        el('span', { text: `已渲染 ${formatCount(count)} / ${formatCount(items.length)} 条` }),
        el('button', { class: 'wb-button', type: 'button', text: `再显示 ${Math.min(RENDER_BATCH, remaining)} 条`, on: { click: () => { view.renderedLimit += RENDER_BATCH; renderLogs(); } } }),
        el('button', { class: 'wb-button ghost', type: 'button', text: '显示全部', on: { click: () => { view.renderedLimit = items.length; renderLogs(); } } }),
      ));
    }
    logList.replaceChildren(fragment);
  }

  async function restoreStatus() {
    try {
      const response = await getJson('/api/service-logs/status');
      state.connectionProfiles.serviceLogs = response.config || state.connectionProfiles.serviceLogs;
      state.serviceLogs = { connected: Boolean(response.connected), config: response.config || state.connectionProfiles.serviceLogs };
      syncConnection();
      renderConnectionList();
      if (view.active && state.serviceLogs.connected && !view.servicesResult) void refreshCurrentScope();
    } catch (_) {
      syncConnection();
    }
  }

  function onConnected() {
    syncConnection();
    if (view.active) void refreshCurrentScope();
  }

  function activate() {
    view.active = true;
    syncConnection();
    if (isConnected() && !view.servicesResult && !view.servicesLoading) {
      void refreshCurrentScope();
    } else {
      syncAutoRefresh();
    }
  }

  function deactivate() {
    view.active = false;
    clearRefreshTimer();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearRefreshTimer();
    else syncAutoRefresh();
  });

  syncSidebarControls();
  syncLevelChips();
  syncToolbarState();
  syncConnection();
  renderServiceList();
  renderLogs();

  return { activate, deactivate, syncConnection, restoreStatus, onConnected };
}

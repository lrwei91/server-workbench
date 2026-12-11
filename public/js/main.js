import { initConnections, DB_SOURCE_LABEL } from '/js/connections.js';
import { initNavigation } from '/js/navigation.js';
import { initResourcePaths, compactResourceActions, renderBreadcrumbs, createListPager } from '/js/resource-ui.js';
import { switchRedisTab } from '/js/redis-ui.js';
import { displayValue, rowField, resultSection, watchQueryResults } from '/js/query-results.js';
import { $, $$, announce, initTabKeyboard, initDrawerControls, createRequestGate, DialogController, el, formatBytes, formatDate, getJson, postJson, setText } from '/shared/ui.js';
import { formatHbaseScanText, isBatchInfoTable, isMonthlyAccumulatorDetailTable, isTicketDispatchTable, isTicketNormalTable } from '/js/hbase-scan-format.js';
import { generateInsertScript, hasInsertRows, INSERT_TABLES } from '/js/insert-export.js';
import { redisArchiveLabel, redisTimestampText } from '/js/redis-labels.js';
import { initRedisSync } from '/js/redis-sync.js';
import { initRedisIndexes } from '/js/redis-indexes.js';
import { initRedisSnapshots } from '/js/redis-snapshots.js';
import { initMqArchive } from '/js/mq-archive-ui.js';
import { initServiceLogs } from '/js/service-logs-ui.js';
import { initNacos } from '/js/nacos-ui.js';

const HDFS_UPLOAD_TIMEOUT = 200000;
const DEFAULT_RESOURCE_TIMEOUTS = { filesListMs: 30000, hdfsListMs: 100000, hbaseScanMs: 130000 };
const RESOURCE_META = {
  files: { listId: 'fileList', searchId: 'filesSearch', matchId: 'filesMatch', sortId: 'filesSort', retryId: 'filesRetry', favoriteButtonId: 'filesFavoriteButton', label: '服务器文件' },
  hdfs: { listId: 'hdfsList', searchId: 'hdfsSearch', matchId: 'hdfsMatch', sortId: 'hdfsSort', retryId: 'hdfsRetry', favoriteButtonId: 'hdfsFavoriteButton', label: 'HDFS' },
  hbase: { listId: 'hbaseList', searchId: 'hbaseSearch', matchId: 'hbaseMatch', sortId: 'hbaseSort', retryId: 'hbaseRetry', favoriteButtonId: 'hbaseFavoriteButton', label: 'HBase' },
};
const FAVORITES_KEY = 'wb_favorites_v1';
const FAVORITE_KIND_LABEL = { files: '服务器文件', hdfs: 'HDFS', hbase: 'HBase' };
// Session-only directory metadata; never store file contents or table samples.
const bigdataListings = new Map();
const LIST_TTL_MS = 10000;
const listingKey = (kind, path) => JSON.stringify([kind, state.sshRevision, state.bigdata.mode, path]);
const resourceCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
function makeResourceState() { return { items: [], page: 0, cache: null, pager: null, query: '', sortKey: 'name', sortDirection: 'asc', loading: false, startedAt: 0, progressTimer: null, error: '' }; }

const state = {
  connected: false, config: null, home: '~', cwd: '~', hdfsCwd: localStorage.getItem('wb_hdfs_cwd') || '/apps', hbaseCwd: localStorage.getItem('wb_hbase_cwd') || '/',
  pendingConfirm: null, pendingName: null, insertExportResult: null,
  gates: { files: createRequestGate(), hdfs: createRequestGate(), hbase: createRequestGate(), scan: createRequestGate(), preview: createRequestGate(), phone: createRequestGate(), productInstance: createRequestGate(), offer: createRequestGate(), eventType: createRequestGate(), threshold: createRequestGate(), relations: createRequestGate(), redis: createRequestGate() }, statusTimer: null, statusRunning: false, sshRevision: 0, pendingUpload: null, loaded: { files: false, hdfs: false, hbase: false },
  annotations: {}, pendingAnnotationPath: '', pendingAnnotationKind: '',
  timeouts: { ...DEFAULT_RESOURCE_TIMEOUTS },
  resources: { files: makeResourceState(), hdfs: makeResourceState(), hbase: makeResourceState() },
  favorites: [],
  pendingFavorite: null,
  hbaseScan: { tablePath: '', limit: 20, queryKind: 'scan', rowKey: '', rawText: '', displayText: '', table: null, structured: false, parsedCount: 0, skippedCount: 0, truncated: false, loading: false, startedAt: 0, progressTimer: null, error: '', matchIndex: 0 },
  databases: { udal: { connected: false, config: null, password: '' }, doris: { connected: false, config: null, password: '' }, pg: { connected: false, config: null, password: '' } },
  voyage: { connected: false, config: null },
  serviceLogs: { connected: false, config: null },
  mqPanel: { connected: false, expiresAt: 0, brokerReachable: null, config: null },
  nacos: { connected: false, username: '', namespace: 'ibss-billing-test', namespaceShowName: 'ibss-billing-test', namespaceDesc: '', expiresAt: 0, config: null },
  bigdata: { connected: false, mode: 'ssh', config: null },
  connectionProfiles: { ssh: null, bigdata: null, udal: null, doris: null, pg: null, serviceLogs: null, mqPanel: null, nacos: null, voyage: null }, connectionErrors: { ssh: '', bigdata: '', udal: '', doris: '', pg: '', serviceLogs: '', mqPanel: '', nacos: '', voyage: '' },
  activeQuery: 'phone', phoneQuery: { running: false, result: null, message: '', tone: '' }, productInstanceQuery: { running: false, result: null, message: '', tone: '' }, offerQuery: { running: false, result: null, message: '', tone: '' }, eventTypeQuery: { running: false, result: null, message: '', tone: '' }, thresholdQuery: { running: false, result: null, message: '', tone: '' }, relationsQuery: { running: false, result: null, message: '', tone: '' }, redisQuery: { running: false, result: null, message: '', tone: '' },
};
const ANNOTATIONS_KEY = 'wb_annotations';
// 业务侧默认备注字典：本地未自定义时展示；用户手动保存即覆盖（清空可置空字符串表示不使用默认）
const DEFAULT_ANNOTATIONS = {
  // HDFS 目录流转规范（来源：目录流转规则文档）
  '/apps/bill_cnos_jf_test/prep/normal/input': '输入（测试数据入口，程序自动拉取）',
  '/apps/bill_cnos_jf_test/prep/normal/working': '处理中（在途）',
  '/apps/bill_cnos_jf_test/prep/normal/archive': '归档（处理完成）',
  '/apps/bill_cnos_jf_test/prep/normal/errstyle': '错误样式（格式错误的话单）',
  '/apps/bill_cnos_jf_test/prep/normal/overLoad': '重单（重复话单）',
  '/apps/bill_cnos_jf_test/prep/normal/upload': '上传',

  // HBase 命名空间
  '/ns_cnos': '生产话单环境（话单/HBase 业务表）',
  '/ns_aibcp_dev': '开发环境（量本/账户）',
  '/ns_bill_cnos_jf': '生产话单',
  '/ns_bill_cnos_jf_test': '测试话单',
  '/ns_ffcmp': 'FF 全网比对',

  // 话单类型表（事件类型 → 表名 → 业务含义）
  '/ns_cnos/TICKET_CDMA_GROUP_597_2606': 'CDMA分组话单 (206080000)',
  '/ns_cnos/TICKET_CDMA_VOICE_597_2606': 'CDMA语音话单 (206070000)',
  '/ns_cnos/TICKET_CDMA_SMS_597_2606': 'CDMA短信话单 (206110000)',
  '/ns_cnos/TICKET_CDMA_OPERA_597_2606': 'CDMA增值业务话单 (206120000)',
  '/ns_cnos/TICKET_DATA_597_2606': '数据业务话单 (202010000)',
  '/ns_cnos/TICKET_VOICE_597_2606': '语音话单 (201010000)',
  '/ns_cnos/TICKET_IN_597_2606': '智能网话单 (205060000)',
  '/ns_cnos/TICKET_INFO_STATION_597_2606': '信息台话单 (203030000)',
  '/ns_cnos/TICKET_IVPN_597_2606': '综合VPN话单 (206190000)',
  '/ns_cnos/TICKET_COMM_VOICE_597_2606': '协同通信语音 (204210000)',
  '/ns_cnos/TICKET_BLOC_NCR_597_2606': '彩铃话单 (204350000)',
  '/ns_cnos/TICKET_COMM_SMS_597_2606': '协同通信短信 (204220100)',
  '/ns_cnos/TICKET_QBUG_597_2606': '全国商务领航 (204470000)',
  '/ns_cnos/TICKET_BNG_597_2606': '商务领航声讯外包 (204410000)',
  '/ns_cnos/TICKET_ROAM_VOICE_597_2606': '国漫语音 (208520000)',
  '/ns_cnos/TICKET_ROAM_DATA_597_2606': '国漫数据 (208530000)',
  '/ns_cnos/TICKET_ROAM_SMS_597_2606': '国漫短信 (208540000)',
  '/ns_cnos/TICKET_ROAM_PACKAGE_597_2606': '国漫套餐费 (208550000)',
  '/ns_cnos/TICKET_ABNORMAL': '异常单',
  '/ns_cnos/TICKET_OTHER': '不计费话单',

  // 分发表
  '/ns_cnos/TICKET_DISPATCH_FILE': '分发表（未处理；STRA→策略中心，MR→话单入库）',
  '/ns_cnos/TICKET_DISPATCHED_FILE': '分发表（已处理）',

  // 量本表
  '/ns_cnos/ACCUMULATOR_0': '永久累积量表（长期有效）',
  '/ns_cnos/ACCUMULATOR_202606': '量本主表（Qualifier 六段字段；24A=独享，其他编码=共享；ACCUM 100=结转，200=初始化）',
  '/ns_cnos/ACCUMULATOR_DETAIL_202606': '量本从表（量本明细）',

  // 批次表（pro_ 前缀=在途，无前缀=已完成；major/minor = 主/子）
  '/ns_cnos/pro_preproc_batch_major_info': '采预批次主表（在途）',
  '/ns_cnos/pro_preproc_batch_minor_info': '采预批次子表（在途）',
  '/ns_cnos/preproc_batch_major_info': '采预批次主表（已完成）',
  '/ns_cnos/preproc_batch_minor_info': '采预批次子表（已完成）',
  '/ns_cnos/pro_rating_batch_major_info': '批价批次主表（在途）',
  '/ns_cnos/pro_rating_batch_minor_info': '批价批次子表（在途）',
  '/ns_cnos/rating_batch_major_info': '批价批次主表（已完成）',
  '/ns_cnos/rating_batch_minor_info': '批价批次子表（已完成）',

  // 采预排重表
  '/ns_cnos/source_file_index_202608': '采预排重表（同文件重跑会被排重；改文件名或清表可处理）',
};
function loadAnnotations() { try { return JSON.parse(localStorage.getItem(ANNOTATIONS_KEY) || '{}') || {}; } catch (_) { return {}; } }
function saveAnnotations(map) { localStorage.setItem(ANNOTATIONS_KEY, JSON.stringify(map)); }
// 用户自定义优先（localStorage），其次默认业务字典；显式空字符串表示用户主动清空（覆盖默认）
function getAlias(path) { const override = (state.annotations || {})[path]; if (override !== undefined) return override; return DEFAULT_ANNOTATIONS[path] || ''; }
function setAlias(path, text) { state.annotations = { ...state.annotations, [path]: text }; saveAnnotations(state.annotations); }
function removeAlias(path) { const next = { ...state.annotations }; delete next[path]; state.annotations = next; saveAnnotations(state.annotations); }

// HBase 表默认备注（按表名匹配，与 namespace 解耦）。
// 背景：测试环境 HBase 命名空间实际为 ns_aibcp_dev / ns_bill_cnos_jf_test / ns_ffcmp 等，
// 没有字典里写的 ns_cnos；且表行路径是 /ns:表名（冒号分隔），字典键是 /ns/表名（斜杠），
// 原「/ns_cnos/表名」形式的表备注在实际环境永远不会命中。改为表名级兜底后，
// 同表名出现在任何 namespace（aibcp/测试话单/FF 比对）都会显示业务备注。
const DEFAULT_TABLE_ALIASES = {
  // 话单类型表（事件类型 → 表名 → 业务含义）
  TICKET_CDMA_GROUP_597_2606: 'CDMA分组话单 (206080000)',
  TICKET_CDMA_VOICE_597_2606: 'CDMA语音话单 (206070000)',
  TICKET_CDMA_SMS_597_2606: 'CDMA短信话单 (206110000)',
  TICKET_CDMA_OPERA_597_2606: 'CDMA增值业务话单 (206120000)',
  TICKET_DATA_597_2606: '数据业务话单 (202010000)',
  TICKET_VOICE_597_2606: '语音话单 (201010000)',
  TICKET_IN_597_2606: '智能网话单 (205060000)',
  TICKET_INFO_STATION_597_2606: '信息台话单 (203030000)',
  TICKET_IVPN_597_2606: '综合VPN话单 (206190000)',
  TICKET_COMM_VOICE_597_2606: '协同通信语音 (204210000)',
  TICKET_BLOC_NCR_597_2606: '彩铃话单 (204350000)',
  TICKET_COMM_SMS_597_2606: '协同通信短信 (204220100)',
  TICKET_QBUG_597_2606: '全国商务领航 (204470000)',
  TICKET_BNG_597_2606: '商务领航声讯外包 (204410000)',
  TICKET_ROAM_VOICE_597_2606: '国漫语音 (208520000)',
  TICKET_ROAM_DATA_597_2606: '国漫数据 (208530000)',
  TICKET_ROAM_SMS_597_2606: '国漫短信 (208540000)',
  TICKET_ROAM_PACKAGE_597_2606: '国漫套餐费 (208550000)',
  TICKET_ABNORMAL: '异常单',
  TICKET_OTHER: '不计费话单',
  TICKET_DISPATCH_FILE: '分发表（未处理；STRA→策略中心，MR→话单入库）',
  TICKET_DISPATCHED_FILE: '分发表（已处理）',
  ACCUMULATOR_0: '永久累积量表（长期有效）',
  ACCUMULATION_0: '永久累积量表（长期有效）',
  // 批次表（pro_ 前缀=在途，无前缀=已完成；major/minor = 主/子）
  pro_preproc_batch_major_info: '采预批次主表（在途）',
  pro_preproc_batch_minor_info: '采预批次子表（在途）',
  preproc_batch_major_info: '采预批次主表（已完成）',
  preproc_batch_minor_info: '采预批次子表（已完成）',
  pro_rating_batch_major_info: '批价批次主表（在途）',
  pro_rating_batch_minor_info: '批价批次子表（在途）',
  rating_batch_major_info: '批价批次主表（已完成）',
  rating_batch_minor_info: '批价批次子表（已完成）',
};
// 账期类动态表名（量本/排重按月建表无法穷举）与试算 TRY_/plcatest 变体用规则兜底
function tableDefaultAlias(name) {
  const raw = String(name || '');
  const direct = DEFAULT_TABLE_ALIASES[raw]; if (direct) return direct;
  const tryLabel = raw.startsWith('TRY_') ? '试算 ' : '';
  const core = (raw.startsWith('TRY_') ? raw.slice(4) : raw).replace(/_plcatest$/, '');
  const viaCore = DEFAULT_TABLE_ALIASES[core]; if (viaCore) return tryLabel + viaCore;
  if (/^(ACCUMULATOR|ACCUMULATION)_DETAIL(_0|_\d{6})$/.test(core)) return tryLabel + '量本从表（量本明细字段拼在 RowKey，Qualifier 为空）';
  if (/^(ACCUMULATOR|ACCUMULATION)_0$/.test(core)) return tryLabel + '永久累积量表（长期有效）';
  if (/^(ACCUMULATOR|ACCUMULATION)_\d{6}$/.test(core)) return tryLabel + '量本主表（Qualifier 六段字段；24A=独享，其他编码=共享；ACCUM 100=结转，200=初始化）';
  if (/^source_file_index_\d{6}$/.test(core)) return tryLabel + '采预排重表（同文件重跑会被排重；改文件名或清表可处理）';
  return '';
}
// 生效备注文案（命中顺序）：用户自定义(按路径，含显式清空) → 默认路径字典 → HBase 表名默认
function aliasTextFor(path, tableName) {
  if (Object.prototype.hasOwnProperty.call(state.annotations || {}, path)) return state.annotations[path];
  const def = DEFAULT_ANNOTATIONS[path]; if (def) return def;
  if (tableName) return tableDefaultAlias(tableName);
  return '';
}
// 备注文案拆分为「短名（内容）」三段式：
//   label  = 括号前短名（列表行内始终显示）
//   status = 括号内的状态类关键词（在途/已处理/已完成/未处理/长期有效…）→ 关键信息，行内保留
//   desc   = 括号内完整内容（查看弹窗展示；含状态，信息最全）
// 无括号或括号内无状态词时 status 为空 → 括号内容整体视为说明，只进查看弹窗
function splitAliasText(text) {
  const value = String(text || '').trim();
  const match = value.match(/^(.*?)\s*[（(](.*)[）)]\s*$/);
  if (!match) return { label: value, status: '', desc: '' };
  const label = match[1].trim() || value;
  const inner = match[2].trim();
  // 注意：不能用 \b 做词边界 —— JS 里 CJK 不属于 \w，汉字与串尾/分隔符之间不构成边界，永远匹配失败
  const statusMatch = inner.match(/^(在途|已处理|未处理|已完成|进行中|待处理|长期有效)(?:[；;，,]|$)/);
  return statusMatch ? { label, status: statusMatch[1], desc: inner } : { label, status: '', desc: inner };
}
function rowAlias(item, kind, fullPath) {
  return aliasTextFor(fullPath, kind === 'hbase' && !item.isDir ? String(item.name || '') : '');
}

const dialogs = new Map(['connectionDialog', 'confirmDialog', 'nameDialog', 'uploadDialog', 'annotationDialog', 'previewDialog', 'hbaseScanDialog', 'insertDialog', 'mqImportDialog', 'mqSendDialog', 'mqArchiveQueryDialog', 'favoriteDialog', 'snapshotDialog', 'nacosDiffDialog', 'nacosCreateDialog'].map((id) => [id, new DialogController(document.getElementById(id))]));
let serviceLogsController = null;
let mqArchiveController = null;
let nacosController = null;
const { renderConnectionList, connectSource, useSshBigdataMode, renderDbStatus, openConnections } = initConnections({ state, setConnected, refreshFiles, resetResourceState, refreshActiveBigdata, renderBigdataSource, onServiceLogsChanged: ({ connected }) => { if (connected) serviceLogsController?.onConnected(); else serviceLogsController?.syncConnection(); }, onMqPanelChanged: () => { mqArchiveController?.syncSendTarget?.(); }, onNacosChanged: ({ connected }) => { if (connected) nacosController?.onConnected(); else nacosController?.syncConnection(); }, clearQueryResult, syncQuerySchemaControl, activeDatabaseSource, openDialog, toast });
function openDialog(id, focus) {
  // 单 modal 约束：开新弹窗前先收起其它已打开的弹窗。否则两层 modal 叠加时，
  // 下层弹窗的「关闭」按钮点击会被上层 backdrop 截获，表现为「点击完全无反应」。
  for (const [otherId, controller] of dialogs) { if (otherId !== id && controller.isOpen) closeDialog(otherId); }
  dialogs.get(id)?.open(focus);
}
function closeDialog(id) {
  if (id === 'hbaseScanDialog') cancelHbaseScan();
  if (id === 'previewDialog') state.gates.preview.cancel();
  dialogs.get(id)?.close();
}
// 关闭按钮统一走 document 级事件委托：即使按钮被动态重建/替换、或监听器因任何原因丢失，点击始终可被捕获
document.addEventListener('click', (event) => {
  const button = event.target.closest?.('[data-dialog-close]');
  if (!button) return;
  const id = button.dataset.dialogClose;
  if (id && dialogs.has(id)) closeDialog(id);
});
document.getElementById('hbaseScanDialog')?.addEventListener('close', () => cancelHbaseScan());
let navigation;

function icon(name, label = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', label ? 'false' : 'true'); svg.classList.add('row-icon');
  if (label) svg.setAttribute('aria-label', label);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', `/shared/icons.svg#${name}`); svg.append(use); return svg;
}
function toast(message, tone = '') { const node = el('div', { class: `toast ${tone}`, text: message }); $('#toast').append(node); setTimeout(() => node.remove(), 3600); }
function status(message, tone = 'info') {
  const node = $('#explorerState');
  node.title = message || '';
  announce(node, message, tone);
  announce($('#live'), message, tone);
}
function hbaseStatus(tablePath, action, tone = 'info') {
  status(`HBase · ${action} · ${tablePath}`, tone);
}
// 若整段输出是 JSON，则按 2 空格缩进美化（一行一个结构）；否则原样返回，不影响普通日志
// 支持四种情况：(1) 完整 JSON / (2) 多行 NDJSON（每行一个 JSON）/ (3) 末尾被截断的 JSON（启发式补全）/ (4) 普通文本原样返回
function prettifyJson(text) {
  const raw = String(text == null ? '' : text);
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return text;
  const tryParse = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };
  const format = (value) => JSON.stringify(value, null, 2);
  // 1. 直接 parse（单行紧凑 JSON 或已格式化 JSON）
  const direct = tryParse(trimmed);
  if (direct !== null) return format(direct);
  // 2. NDJSON：多行多对象，每行单独 parse 后逐个格式化
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) {
    const parsed = lines.map(tryParse);
    if (parsed.every((value) => value !== null)) {
      return parsed.map((value) => format(value)).join('\n\n');
    }
  }
  // 3. 启发式补全截断：跟踪未闭合的 "、(、[、{ 深度，按相反顺序补齐
  const stack = []; let i = 0; let inString = false; let escaped = false;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) { escaped = false; }
      else if (ch === '\\') { escaped = true; }
      else if (ch === '"') { inString = false; stack.pop(); }
    } else if (ch === '"') { inString = true; stack.push('"'); }
    else if (ch === '{' || ch === '[') { stack.push(ch === '{' ? '}' : ']'); }
    i++;
  }
  if (stack.length > 0) {
    const suffix = stack.reverse().join('');
    const value = tryParse(trimmed + suffix);
    if (value !== null) return format(value);
  }
  return text;
}
function pathJoin(dir, name) { return `${dir.replace(/\/+$/, '') || '/'}/${name}`.replace(/^\/\//, '/'); }
function currentResourcePath(kind) { return kind === 'files' ? state.cwd : kind === 'hdfs' ? state.hdfsCwd : state.hbaseCwd; }
function setCurrentResourcePath(kind, value) {
  if (kind === 'files') state.cwd = value;
  else if (kind === 'hdfs') { state.hdfsCwd = value; localStorage.setItem('wb_hdfs_cwd', value); }
  else { state.hbaseCwd = value; localStorage.setItem('wb_hbase_cwd', value); }
}
function resourceState(kind) { return state.resources[kind]; }
function resourceNode(kind) { return $(`#${RESOURCE_META[kind].listId}`); }
function resourceStatusNode(kind) { return $(`#${kind}State`); }
function clearResourceTimer(view) { if (view?.progressTimer) { clearInterval(view.progressTimer); view.progressTimer = null; } }

function favoriteServerKey() {
  const configured = state.config || {};
  const host = String(configured.host || '').trim().toLowerCase();
  const port = Number(configured.port || 22);
  const username = String(configured.username || '').trim();
  return host || username ? `${host}|${port}|${username}` : 'unconfigured';
}
function readFavoriteStore() {
  try {
    const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return {}; }
}
function loadFavoritesForCurrentServer() {
  const entries = readFavoriteStore()[favoriteServerKey()];
  if (!Array.isArray(entries)) return [];
  return entries.filter((item) => FAVORITE_KIND_LABEL[item?.kind] && typeof item.path === 'string' && item.path).map((item) => ({
    kind: item.kind, path: item.path, label: typeof item.label === 'string' ? item.label : '', updatedAt: Number(item.updatedAt) || 0,
  }));
}
function saveFavorites() {
  const store = readFavoriteStore();
  store[favoriteServerKey()] = state.favorites.map(({ kind, path, label, updatedAt }) => ({ kind, path, label, updatedAt }));
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(store));
}
function favoriteId(kind, path) { return `${kind}:${path}`; }
function findFavorite(kind, path) { return state.favorites.find((item) => item.kind === kind && item.path === path) || null; }
function favoriteDefaultLabel(kind, path) {
  const value = String(path || '').replace(/\/+$/, '') || '/';
  if (kind === 'hbase' && value.includes(':')) {
    const tableName = value.slice(value.indexOf(':') + 1);
    const alias = aliasTextFor(value, tableName);
    if (alias) return splitAliasText(alias).label || tableName;
    return tableName;
  }
  const alias = getAlias(value);
  if (alias) return kind === 'hbase' ? splitAliasText(alias).label : alias;
  if (kind === 'files' && (value === '~' || value === '/')) return '主目录';
  const parts = value.split('/').filter(Boolean);
  return parts.pop() || (kind === 'files' ? '主目录' : '/');
}
function isFavorite(kind, path) { return Boolean(findFavorite(kind, path)); }
function renderFavorites() {
  const list = $('#favoritesList');
  if (!list) return;
  setText($('#favoritesCount'), state.favorites.length ? `${state.favorites.length} 项` : '');
  list.replaceChildren();
  if (!state.favorites.length) { list.append(el('span', { class: 'favorite-empty', text: '收藏当前目录或 HBase 表后会显示在这里' })); return; }
  state.favorites.forEach((favorite) => {
    const label = favorite.label || favoriteDefaultLabel(favorite.kind, favorite.path);
    const open = el('button', { class: 'favorite-open', type: 'button', text: `${FAVORITE_KIND_LABEL[favorite.kind]} · ${label}`, title: favorite.path, 'aria-label': `打开${FAVORITE_KIND_LABEL[favorite.kind]}：${favorite.path}` });
    open.addEventListener('click', () => openFavorite(favorite));
    const remove = el('button', { class: 'favorite-remove', type: 'button', text: '×', title: '取消收藏', 'aria-label': `取消收藏：${label}` });
    remove.addEventListener('click', (event) => { event.stopPropagation(); removeFavorite(favorite.kind, favorite.path); });
    list.append(el('span', { class: 'favorite-item' }, open, remove));
  });
}
function updateFavoriteButtons() {
  Object.entries(RESOURCE_META).forEach(([kind, meta]) => {
    const button = $(`#${meta.favoriteButtonId}`);
    if (!button) return;
    const path = currentResourcePath(kind);
    const table = kind === 'hbase' && path.includes(':');
    const label = table ? '当前表' : '当前目录';
    setText(button, `${isFavorite(kind, path) ? '★ 已收藏' : '☆ 收藏'}${label}`);
    button.title = path;
  });
}
function openFavoriteDialog(kind, path = currentResourcePath(kind)) {
  if (!state.connected) { toast('请先连接服务器', 'err'); return; }
  const value = String(path || '').trim();
  if (!value) { toast('当前位置为空，无法收藏', 'err'); return; }
  const existing = findFavorite(kind, value);
  state.pendingFavorite = { kind, path: value };
  setText($('#favoriteKind'), `${FAVORITE_KIND_LABEL[kind]} · ${value}`);
  $('#favoritePath').value = value;
  $('#favoriteLabel').value = existing?.label || favoriteDefaultLabel(kind, value);
  $('#favoriteLabel').removeAttribute('aria-invalid');
  setText($('#favoriteError'), '');
  $('#btnFavoriteRemove').classList.toggle('hidden', !existing);
  openDialog('favoriteDialog', $('#favoriteLabel'));
}
function removeFavorite(kind, path) {
  const before = state.favorites.length;
  state.favorites = state.favorites.filter((item) => !(item.kind === kind && item.path === path));
  if (state.favorites.length === before) return;
  saveFavorites(); renderFavorites(); updateFavoriteButtons();
  if (state.pendingFavorite?.kind === kind && state.pendingFavorite?.path === path) { state.pendingFavorite = null; closeDialog('favoriteDialog'); }
  toast('已取消收藏', 'ok');
}
function openFavorite(favorite) {
  if (!state.connected) { toast('请先连接服务器', 'err'); return; }
  const { kind, path } = favorite;
  if (kind !== 'hbase') { switchTab(kind, { load: false }); void navigateResource(kind, path); return; }
  switchTab('hbase', { load: false });
  if (path.includes(':')) {
    const namespace = path.replace(/^\/+/, '').split(':')[0];
    navigateResource('hbase', `/${namespace}`);
    void scanHbase(path);
  } else navigateResource('hbase', path);
}
function startResourceLoading(kind) {
  const view = resourceState(kind);
  clearResourceTimer(view);
  view.loading = true; view.error = ''; view.startedAt = Date.now();
  resourceNode(kind)?.setAttribute('aria-busy', 'true');
  status('正在刷新');
  if (!view.items.length) renderResourceView(kind);
}
function finishResourceLoading(kind, error = null) {
  const view = resourceState(kind);
  clearResourceTimer(view); view.loading = false; view.startedAt = 0; view.error = error?.message || '';
  resourceNode(kind)?.setAttribute('aria-busy', 'false');
  const retry = $(`#${RESOURCE_META[kind].retryId}`);
  retry?.classList.toggle('hidden', !error);
  announce(resourceStatusNode(kind), error?.message || '', error ? 'error' : 'success');
}
function resourceSearchText(item, kind) {
  const path = item.path || pathJoin(currentResourcePath(kind), item.name || '');
  return `${item.name || ''}\n${path}\n${rowAlias(item, kind, path)}`.toLocaleLowerCase('zh-CN');
}
function resourceSortValue(item, key) {
  if (key === 'size') return Number.isFinite(Number(item.size)) ? Number(item.size) : 0;
  if (key === 'mtime') {
    const parsed = Date.parse(item.mtime || '');
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return String(item.name || '');
}
function sortResourceItems(items, kind) {
  const view = resourceState(kind);
  const sorted = [...items];
  const direction = view.sortDirection === 'desc' ? -1 : 1;
  sorted.sort((a, b) => {
    const dirs = Number(Boolean(b.isDir)) - Number(Boolean(a.isDir));
    if (dirs) return dirs;
    let comparison;
    if (view.sortKey === 'name') comparison = resourceCollator.compare(resourceSortValue(a, 'name'), resourceSortValue(b, 'name'));
    else comparison = resourceSortValue(a, view.sortKey) - resourceSortValue(b, view.sortKey);
    if (!comparison) comparison = resourceCollator.compare(String(a.path || a.name || ''), String(b.path || b.name || ''));
    return comparison * direction;
  });
  return sorted;
}
function renderResourceView(kind) {
  const view = resourceState(kind);
  const list = resourceNode(kind);
  if (!list) return;
  const query = view.query.trim().toLocaleLowerCase('zh-CN');
  if (!view.pager) {
    view.pager = createListPager(RESOURCE_META[kind].label + '分页', index => {
      view.page = index; renderResourceView(kind); list.scrollTop = 0;
    });
    list.before(view.pager.node);
  }
  const path = currentResourcePath(kind);
  let cache = view.cache;
  if (!cache || cache.items !== view.items || cache.sortKey !== view.sortKey || cache.sortDirection !== view.sortDirection
    || cache.path !== path || cache.annotations !== state.annotations) {
    cache = view.cache = { items: view.items, sorted: sortResourceItems(view.items, kind), sortKey: view.sortKey,
      sortDirection: view.sortDirection, path, annotations: state.annotations, labels: new WeakMap() };
  }
  if (cache.query !== query) {
    cache.query = query;
    cache.filtered = query ? cache.sorted.filter(item => {
      if (!cache.labels.has(item)) cache.labels.set(item, resourceSearchText(item, kind));
      return cache.labels.get(item).includes(query);
    }) : cache.sorted;
  }
  const filtered = cache.filtered;
  const { page, start, end } = view.pager.update(filtered.length, view.page);
  view.page = page;
  setText($(`#${RESOURCE_META[kind].matchId}`), query ? `匹配 ${filtered.length} / ${view.items.length} 项` : '');
  if (view.loading && !view.items.length) { list.replaceChildren(el('div', { class: 'empty-tip', text: '正在读取目录…' })); return; }
  if (view.error && !view.items.length) { list.replaceChildren(el('div', { class: 'empty-tip', text: view.error })); return; }
  if (!view.items.length) { list.replaceChildren(el('div', { class: 'empty-tip', text: '该目录为空' })); return; }
  if (!filtered.length) { list.replaceChildren(el('div', { class: 'empty-tip', text: '当前列表没有匹配项' })); return; }
  list.replaceChildren(...filtered.slice(start, end).map((item) => resourceRow(item, kind)));
  updateFavoriteButtons();
}
// Native Escape can bypass closeDialog().
$('#previewDialog').addEventListener('close', () => {
  if (!$('#previewDialog').open) state.gates.preview.cancel();
});
$('#hbaseScanDialog').addEventListener('close', () => {
  if (!$('#hbaseScanDialog').open && state.hbaseScan.loading) cancelHbaseScan();
});

function resetResourceState(kind, { clearItems = true, clearSearch = true } = {}) {
  const view = resourceState(kind);
  clearResourceTimer(view); view.loading = false; view.error = ''; view.startedAt = 0;
  state.gates[kind].cancel();
  if (clearItems) {
    view.cache = null; view.page = 0; view.pager?.update(0, 0); view.items = []; state.loaded[kind] = false;
    setText($(`#${RESOURCE_META[kind].matchId}`), '');
    resourceNode(kind)?.replaceChildren(el('div', { class: 'empty-tip', text: '尚未读取目录' }));
  }
  if (clearSearch) { view.query = ''; const input = $(`#${RESOURCE_META[kind].searchId}`); if (input) input.value = ''; }
  resourceNode(kind)?.setAttribute('aria-busy', 'false');
  $(`#${RESOURCE_META[kind].retryId}`)?.classList.add('hidden');
  announce(resourceStatusNode(kind), '', 'info');
}
function navigateResource(kind, path) {
  const value = String(path || '').trim() || (kind === 'files' ? state.home || '~' : '/');
  setCurrentResourcePath(kind, value);
  resetResourceState(kind, { clearItems: true, clearSearch: true });
  if (kind === 'files') $('#pathInput').value = value;
  if (kind === 'hdfs') $('#hdfsPathInput').value = value;
  if (kind === 'hbase') $('#hbasePathInput').value = value;
  renderResourceView(kind); updateFavoriteButtons();
  return refreshResource(kind);
}

function setConnected(connected, cfg = null) {
  state.sshRevision++; bigdataListings.clear(); state.gates.preview.cancel();
  if (dialogs.get('previewDialog')?.isOpen) closeDialog('previewDialog');
  state.connected = connected; if (cfg) state.config = cfg;
  const dot = $('#statusDot'); dot.className = `status-dot ${connected ? 'on' : ''}`;
  setText($('#statusText'), connected ? `已连接 · ${state.config?.host || ''} · ${state.config?.username || ''}` : '未连接');
  const button = $('#btnConnect'); setText(button, '连接管理');
  renderBigdataSource();
  ['files', 'hdfs', 'hbase'].forEach((kind) => { resetResourceState(kind); });
  if (dialogs.get('hbaseScanDialog')?.isOpen) closeDialog('hbaseScanDialog');
  cancelHbaseScan(); state.hbaseScan.rawText = ''; state.hbaseScan.displayText = ''; state.hbaseScan.table = null; state.hbaseScan.structured = false; state.hbaseScan.parsedCount = 0; state.hbaseScan.skippedCount = 0; state.hbaseScan.truncated = false; state.hbaseScan.error = ''; state.hbaseScan.tablePath = '';
  if (connected) { state.favorites = loadFavoritesForCurrentServer(); renderFavorites(); updateFavoriteButtons(); return; }
  $('#fileList').replaceChildren(el('div', { class: 'empty-tip', text: '尚未连接服务器\n请先打开连接设置' }));
  $('#hdfsList').replaceChildren(el('div', { class: 'empty-tip', text: '尚未连接服务器' }));
  $('#hbaseList').replaceChildren(el('div', { class: 'empty-tip', text: '尚未连接服务器' }));
  renderFavorites(); updateFavoriteButtons();
}

function resourceConnected(kind) {
  if (kind === 'files') return state.connected;
  return state.connected && (state.bigdata.mode !== 'client' || state.bigdata.connected);
}
function refreshActiveBigdata() {
  bigdataListings.clear();
  const route = navigation?.current();
  if (route?.page === 'resources' && ['hdfs','hbase'].includes(route.tab) && resourceConnected(route.tab)) void refreshResource(route.tab);
}
function renderBigdataSource() {
  const tab = document.querySelector('[data-tab][aria-selected="true"]')?.dataset.tab || 'files';
  const client = tab !== 'files' && state.bigdata.mode === 'client';
  const connected = resourceConnected(tab);
  $('#statusDot').className = `status-dot ${connected ? 'on' : ''}`;
  const source = tab === 'files' ? 'SSH / SFTP' : client ? '常驻客户端' : 'SSH 命令';
  const detail = connected ? '已连接' : client && !state.bigdata.config?.configured ? '待配置' : '未连接';
  const label = `${source} · ${detail}${connected && !client && state.config?.host ? ` · ${state.config.host}` : ''}`;
  const node = $('#statusText');
  node.title = label;
  setText(node, label);
}

function resourceRow(item, kind) {
  const fullPath = item.path || pathJoin(currentResourcePath(kind), item.name); const nameButton = el('button', { type: 'button', class: item.isDir ? 'dir' : '', text: `${item.name}${item.isDir ? '/' : ''}`, title: fullPath });
  const nameCell = el('div', { class: 'resource-name' }, icon(item.isDir ? 'folder' : 'file'), nameButton);
  const alias = rowAlias(item, kind, fullPath); if (alias) { const split = kind === 'hbase' && !item.isDir ? splitAliasText(alias) : null; const inlineLabel = split ? (split.status ? `${split.label}（${split.status}）` : split.label) : alias; nameCell.append(el('span', { class: 'dir-alias', text: `[${inlineLabel}]`, title: alias })); }
  const modified = item.mtime ? formatDate(item.mtime) : '—';
  const row = el('div', { class: 'resource-row' }, nameCell, el('span', { class: 'resource-size', text: item.isDir ? '—' : (kind === 'hbase' ? '表' : formatBytes(item.size)) }), el('span', { class: 'resource-date', text: modified, title: item.mtime ? `${modified} +08:00` : '—' }), el('div', { class: 'resource-actions' }));
  const actions = row.querySelector('.resource-actions');
  if (kind === 'hbase') {
    if (item.isDir) { const enter = el('button', { class: 'fact', type: 'button', text: '进入' }); enter.addEventListener('click', () => navigateResource('hbase', fullPath)); actions.append(enter); const note = el('button', { class: 'fact', type: 'button', text: '备注' }); note.addEventListener('click', () => openAnnotationDialog(fullPath, rowAlias(item, kind, fullPath), kind)); actions.append(note); }
    else {
      const scan = el('button', { class: 'fact', type: 'button', text: '查看' }); scan.addEventListener('click', () => scanHbase(fullPath));
      const download = el('button', { class: 'fact', type: 'button', text: '下载' }); download.addEventListener('click', () => { void downloadHbaseTable(fullPath); });
      const note = el('button', { class: 'fact', type: 'button', text: '备注' }); note.addEventListener('click', () => openAnnotationDialog(fullPath, rowAlias(item, kind, fullPath), kind));
      const favorite = el('button', { class: 'fact', type: 'button', text: isFavorite('hbase', fullPath) ? '★' : '☆', title: isFavorite('hbase', fullPath) ? '编辑收藏' : '收藏表', 'aria-label': isFavorite('hbase', fullPath) ? '编辑收藏' : '收藏表' }); favorite.addEventListener('click', () => openFavoriteDialog('hbase', fullPath));
      actions.append(scan, download, note, favorite);
    }
    nameButton.addEventListener('dblclick', () => item.isDir ? navigateResource('hbase', fullPath) : scanHbase(fullPath));
    compactResourceActions(actions, item.name); return row;
  }
  if (item.isDir) { const enter = el('button', { class: 'fact', type: 'button', text: '进入' }); enter.addEventListener('click', () => navigateResource(kind, fullPath)); const note = el('button', { class: 'fact', type: 'button', text: '备注' }); note.addEventListener('click', () => openAnnotationDialog(fullPath, getAlias(fullPath), kind)); actions.append(enter); actions.append(note); if (kind === 'files' || kind === 'hdfs') { const remove = el('button', { class: 'fact danger', type: 'button', text: '删除' }); remove.addEventListener('click', () => confirmDelete(fullPath, 'dir', kind)); actions.append(remove); } }
  else { const view = el('button', { class: 'fact', type: 'button', text: '查看' }); view.addEventListener('click', () => previewRemote(fullPath, kind)); const download = el('button', { class: 'fact', type: 'button', text: '下载' }); download.addEventListener('click', () => downloadRemote(fullPath, kind)); actions.append(view, download); if (kind === 'files' || kind === 'hdfs') { const remove = el('button', { class: 'fact danger', type: 'button', text: '删除' }); remove.addEventListener('click', () => confirmDelete(fullPath, 'file', kind)); actions.append(remove); if (kind === 'files') { const upload = el('button', { class: 'fact', type: 'button', text: '上传到 HDFS' }); upload.addEventListener('click', () => openUploadDialog(fullPath)); actions.append(upload); } } }
  nameButton.addEventListener('dblclick', () => item.isDir ? navigateResource(kind, fullPath) : previewRemote(fullPath, kind)); compactResourceActions(actions, item.name); return row;
}
async function refreshResource(kind, { refresh = false } = {}) {
  if (!resourceConnected(kind) || (resourceState(kind).loading && !(kind !== 'files' && refresh))) { if (!resourceConnected(kind)) toast(kind === 'files' || state.bigdata.mode === 'ssh' ? '请先连接 SSH' : '请先连接 HDFS/HBase 客户端服务', 'err'); return null; }
  const request = state.gates[kind].next();
  const path = currentResourcePath(kind);
  const meta = RESOURCE_META[kind];
  const key = kind === 'files' ? null : listingKey(kind, path);
  const cached = key && !refresh ? bigdataListings.get(key) : null;
  const reuse = cached && Date.now() - cached.at < LIST_TTL_MS;
  if (refresh && key) bigdataListings.delete(key);
  if (!reuse) startResourceLoading(kind);
  try {
    const result = reuse ? cached.result : kind === 'files'
      ? await postJson('/api/sftp/list', { path }, { signal: request.signal, timeout: state.timeouts.filesListMs })
      : kind === 'hdfs'
        ? await postJson('/api/hdfs/list', { path }, { signal: request.signal, timeout: state.timeouts.hdfsListMs })
        : await postJson('/api/hbase/list', { path, refresh }, { signal: request.signal, timeout: state.timeouts.hbaseScanMs });
    if (!request.isCurrent()) return result;
    if (key && !reuse && Array.isArray(result.items) && result.items.length <= 2000) {
      bigdataListings.delete(key);
      bigdataListings.set(key, { at: Date.now(), result });
      while (bigdataListings.size > 8) bigdataListings.delete(bigdataListings.keys().next().value);
    }
    const current = result.path || path;
    setCurrentResourcePath(kind, current);
    resourceState(kind).items = Array.isArray(result.items) ? result.items : [];
    state.loaded[kind] = true;
    if (kind === 'files') { $('#pathInput').value = current; renderBreadcrumbs($('#crumbs'), current, state.home || '~', (value) => navigateResource('files', value)); }
    if (kind === 'hdfs') { $('#hdfsPathInput').value = current; renderBreadcrumbs($('#hdfsCrumbs'), current, '/', (value) => navigateResource('hdfs', value)); }
    if (kind === 'hbase') { $('#hbasePathInput').value = current; renderBreadcrumbs($('#hbaseCrumbs'), current, '/', (value) => navigateResource('hbase', value)); }
    finishResourceLoading(kind); renderResourceView(kind); updateFavoriteButtons();
    status(`${meta.label} · ${resourceState(kind).items.length} 项${reuse ? ' · 刚读取' : ''}`, 'success');
    return result;
  } catch (error) {
    if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return null;
    finishResourceLoading(kind, error); renderResourceView(kind); status(error.message, 'error');
    return null;
  }
}
function refreshFiles(options) { return refreshResource('files', options); }
function refreshHdfs(options) { return refreshResource('hdfs', options); }
function refreshHbase(options) { return refreshResource('hbase', options); }

function findTextMatches(text, query) {
  const value = String(text || ''); const needle = String(query || '').trim().toLocaleLowerCase('zh-CN');
  if (!needle) return [];
  const haystack = value.toLocaleLowerCase('zh-CN'); const matches = []; let from = 0; let index;
  while ((index = haystack.indexOf(needle, from)) >= 0) { matches.push(index); from = index + needle.length; }
  return matches;
}
function renderHighlightedText(node, text, query, activeIndex = 0) {
  node.replaceChildren();
  const value = String(text || ''); const matches = findTextMatches(value, query);
  if (!value) { node.append(document.createTextNode('（无数据）')); return matches; }
  if (!matches.length) { node.append(document.createTextNode(value)); return matches; }
  const length = String(query || '').trim().length; let cursor = 0;
  matches.forEach((start, index) => { if (start > cursor) node.append(document.createTextNode(value.slice(cursor, start))); node.append(el('mark', { class: index === activeIndex ? 'active-match' : '', text: value.slice(start, start + length) })); cursor = start + length; });
  if (cursor < value.length) node.append(document.createTextNode(value.slice(cursor)));
  return matches;
}
let hbaseCellTrigger = null;
function closeHbaseCellDetail(restoreFocus = false) {
  $('#hbaseCellDetail').hidden = true;
  setText($('#hbaseCellTitle'), '');
  setText($('#hbaseCellValue'), '');
  if (restoreFocus) (hbaseCellTrigger?.isConnected ? hbaseCellTrigger : $('#hbaseScanTable')).focus();
  hbaseCellTrigger = null;
}
function openHbaseCellDetail(trigger, row, column, value) {
  hbaseCellTrigger = trigger;
  setText($('#hbaseCellTitle'), `第 ${row} 行 · ${column}`);
  setText($('#hbaseCellValue'), value);
  $('#hbaseCellDetail').hidden = false;
  $('#hbaseCellValue').scrollTop = 0;
  $('#hbaseCellValue').focus();
}
function renderHbaseTextSlice(node, value, hits, active, needleLength, start, end) {
  let cursor = start;
  if (start > 0 && node.classList.contains('hbase-cell-value')) node.append('…');
  hits.forEach((hit, index) => {
    const from = Math.max(hit, start), to = Math.min(hit + needleLength, end);
    if (from >= to) return;
    if (cursor < from) node.append(value.slice(cursor, from));
    node.append(el('mark', { class: index === active ? 'active-match' : '', text: value.slice(from, to) }));
    cursor = to;
  });
  if (cursor < end) node.append(value.slice(cursor, end));
  if (end < value.length && node.classList.contains('hbase-cell-value')) node.append('…');
}
function renderHbaseScan() {
  const scan = state.hbaseScan; const query = $('#hbaseScanSearch').value.trim(); const text = query ? hbaseScanSearchText(scan) : scan.displayText;
  const matches = findTextMatches(text, query); scan.matchIndex = matches.length ? Math.min(scan.matchIndex, matches.length - 1) : 0;
  setText($('#hbaseScanMatch'), !query ? '' : matches.length ? `${scan.matchIndex + 1} / ${matches.length} 处匹配` : '未找到匹配');
  $('#hbaseScanPrev').disabled = !matches.length; $('#hbaseScanNext').disabled = !matches.length;
  const tableView = Boolean(scan.displayText && scan.table?.rows.length);
  const container = $('#hbaseScanTable');
  const raw = $('#hbaseScanText');
  raw.classList.toggle('hidden', tableView);
  container.classList.toggle('hidden', !tableView);
  container.setAttribute('aria-busy', String(scan.loading));
  container.replaceChildren();
  if (tableView) {
    let offset = 0;
    const cols = scan.table.columns.map((column) => {
      const split = /^(.+?)[（(].*[）)]$/.exec(column);
      const code = split?.[1] || column;
      const width = /VALUE_RAW|SOURCE_PATH|ROW_KEY/i.test(code) ? 224 : /ID$|^TIMESTAMP$/i.test(code) ? 166 : Math.max(104, Math.min(184, code.length * 8 + 24));
      return { column, code, width };
    });
    const sourceIndex = hbaseSourcePathIndex(scan.table);
    const widths = [44, ...cols.map(({width}) => width), ...(sourceIndex >= 0 ? [104] : [])];
    const table = el('table', { class: 'hbase-result-table', 'aria-label': 'HBase 查询结果' });
    table.style.width = `${widths.reduce((sum, n) => sum + n, 0)}px`;
    const colgroup = el('colgroup');
    widths.forEach((width) => { const col = el('col'); col.style.width = `${width}px`; colgroup.append(col); });
    table.append(colgroup);
    const headings = cols.map(({column,code}) => {
      const th = el('th', { scope: 'col', title: column });
      const hits = findTextMatches(column, query), active = scan.matchIndex - offset;
      offset += hits.length;
      const name = el('span', { class: 'hbase-field-code' });
      renderHbaseTextSlice(name, column, hits, active, query.length, 0, code.length);
      th.append(name);
      if (code.length !== column.length) {
        const description = el('span', { class: 'hbase-field-label' });
        renderHbaseTextSlice(description, column, hits, active, query.length, code.length, column.length);
        th.append(description);
      }
      return th;
    });
    table.append(el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: '#' }), ...headings, ...(sourceIndex >= 0 ? [el('th', { scope: 'col', text: '操作' })] : []))));
    const bodyCell = (rawValue, col, row) => {
      const value = String(rawValue ?? '—');
      const td = el('td');
      const hits = findTextMatches(value, query), active = scan.matchIndex - offset;
      offset += hits.length;
      const span = el('span', { class: 'hbase-cell-value' });
      // Bound the preview independently from the value used for search and export.
      const previewEnd = (from, availableWidth) => {
        let end = from;
        while (end < value.length) {
          const point = value.codePointAt(end);
          availableWidth -= point > 0xff ? 12 : 7.5;
          if (availableWidth < 0) break;
          end += point > 0xffff ? 2 : 1;
        }
        return end;
      };
      const fit = previewEnd(0, col.width - 18);
      const expandable = fit < value.length || /[\r\n\t]/.test(value);
      let start = expandable && hits[active] != null ? Math.max(0, hits[active] - 5) : 0;
      if (start > 0 && value.charCodeAt(start) >= 0xdc00 && value.charCodeAt(start) <= 0xdfff) start -= 1;
      const end = expandable ? previewEnd(start, col.width - 40) : value.length;
      renderHbaseTextSlice(span, value, hits, active, query.length, start, end);
      if (!expandable) { td.append(span); return td; }
      const button = el('button', { type: 'button', class: 'hbase-cell-open', title: '查看完整值',
        'aria-label': `查看第 ${row} 行 ${col.column} 的原值`, 'aria-controls': 'hbaseCellDetail' },
        span, el('span', { 'aria-hidden': 'true', text: '↗' }));
      button.addEventListener('click', () => openHbaseCellDetail(button, row, col.column, value));
      td.append(button);
      return td;
    };
    table.append(el('tbody', {}, ...scan.table.rows.map((row, index) => {
      const cells = [el('th', { scope: 'row', text: index + 1 }), ...row.map((value, i) => bodyCell(value, cols[i], index + 1))];
      if (sourceIndex >= 0) {
        const sourcePath = String(row[sourceIndex] || '').trim();
        if (sourcePath.startsWith('/')) { const downloadSource = el('button', { class: 'fact', type: 'button', text: '下载源文件' }); downloadSource.addEventListener('click', () => downloadRemote(sourcePath, 'hdfs')); cells.push(el('td', {}, downloadSource)); }
        else cells.push(el('td', { text: '—' }));
      }
      return el('tr', {}, ...cells);
    })));
    container.append(table);
  } else if (scan.loading && !text) setText(raw, '正在读取…');
  else if (scan.error && !scan.displayText) setText(raw, '读取失败，请重试。');
  else renderHighlightedText(raw, scan.displayText || '', query, scan.matchIndex);
  const formatSource = isTicketNormalTable(scan.tablePath) ? 'HBase 单元格' : isBatchInfoTable(scan.tablePath) ? 'RowKey 与列族 batch_info' : isMonthlyAccumulatorDetailTable(scan.tablePath) || isTicketDispatchTable(scan.tablePath) ? 'RowKey' : '列族 f 的 Qualifier';
  const formatNote = scan.structured ? `从 ${formatSource} 解析 ${scan.parsedCount} 条。` : '';
  const ticketNote = scan.structured && isTicketNormalTable(scan.tablePath) ? '字段备注来自对应字典；未映射字段保留在原始值。' : '';
  setText($('#hbaseScanNotice'), `${formatNote}${ticketNote}搜索仅覆盖当前样本。复制和下载保留原始输出，不受表格省略显示影响。`);
  const summary = tableView ? `当前样本：${scan.table.rows.length} 行 · ${scan.table.columns.length} 列` : (scan.rawText ? '原始文本' : '无结果');
  const flags = [scan.skippedCount ? `${scan.skippedCount} 条未解析` : '', scan.truncated ? '输出已截断' : ''].filter(Boolean);
  announce($('#hbaseScanState'), scan.loading ? '正在读取' : scan.error || [summary, ...flags].join(' · '), scan.error ? 'error' : flags.length ? 'warning' : 'info');
  const rowKeyAvailable = state.bigdata.mode === 'client' && state.bigdata.connected;
  $('#hbaseScanReload').disabled = scan.loading || !scan.tablePath; $('#hbaseScanLimit').disabled = scan.loading;
  $('#hbaseRowKeyInput').disabled = !rowKeyAvailable; $('#hbaseRowKeyQuery').disabled = scan.loading || !rowKeyAvailable;
  setText($('#hbaseRowKeyHint'), rowKeyAvailable ? '' : '仅常驻客户端可用');
  $('#hbaseScanCopy').disabled = scan.loading || !scan.rawText; $('#hbaseScanDownload').disabled = scan.loading || !scan.rawText;
  $('#hbaseScanRetry').classList.toggle('hidden', !scan.error || scan.loading);
  const meta = scan.tablePath ? `${scan.tablePath.replace(/^\/+/, '')}${scan.queryKind === 'get' ? ` · RowKey ${scan.rowKey}` : ''}` : '';
  const metaNode = $('#hbaseScanMeta');
  setText(metaNode, meta);
  metaNode.title = meta;
}
function hbaseScanSearchText(scan) {
  return scan.displayText && scan.table?.rows.length ? [...scan.table.columns, ...scan.table.rows.flat()].join('\n') : scan.displayText || '';
}
function clearHbaseScanTimer() { if (state.hbaseScan.progressTimer) { clearInterval(state.hbaseScan.progressTimer); state.hbaseScan.progressTimer = null; } }
function cancelHbaseScan() { closeHbaseCellDetail(); clearHbaseScanTimer(); state.hbaseScan.loading = false; state.hbaseScan.startedAt = 0; state.gates.scan.cancel(); }
function startHbaseScanLoading(tablePath, limit) {
  const scan = state.hbaseScan; const sameTable = scan.tablePath === tablePath;
  closeHbaseCellDetail(); clearHbaseScanTimer(); scan.tablePath = tablePath; scan.limit = limit; scan.queryKind = 'scan'; scan.rowKey = ''; scan.loading = true; scan.startedAt = Date.now(); scan.error = ''; scan.matchIndex = 0;
  if (!sameTable) { scan.rawText = ''; scan.displayText = ''; scan.table = null; scan.structured = false; scan.parsedCount = 0; scan.skippedCount = 0; scan.truncated = false; $('#hbaseScanSearch').value = ''; }
  $('#hbaseScanLimit').value = String(limit); renderHbaseScan(); hbaseStatus(tablePath, '正在读取');
}
function finishHbaseScan(error = null) { const scan = state.hbaseScan; clearHbaseScanTimer(); scan.loading = false; scan.startedAt = 0; scan.error = error?.message || ''; renderHbaseScan(); }
async function loadHbaseSample(tablePath, limit) {
  const request = state.gates.scan.next(); startHbaseScanLoading(tablePath, limit);
  try {
    const result = await postJson('/api/hbase/scan', { path: tablePath, limit }, { signal: request.signal, timeout: state.timeouts.hbaseScanMs });
    if (!request.isCurrent()) return null;
    const scan = state.hbaseScan; scan.tablePath = tablePath; scan.limit = Number(result.limit) || limit; scan.rawText = String(result.text || ''); scan.truncated = Boolean(result.truncated);
    const formatted = formatHbaseScanText(tablePath, scan.rawText, result.rows); scan.table = formatted.table; scan.structured = formatted.structured; scan.parsedCount = formatted.parsedCount; scan.skippedCount = formatted.skippedCount;
    scan.displayText = formatted.structured ? formatted.text : (scan.rawText ? (scan.truncated ? scan.rawText : (prettifyJson(scan.rawText) || scan.rawText)) : '');
    finishHbaseScan(); hbaseStatus(tablePath, '样本已加载', 'success'); return result;
  } catch (error) {
    if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return null;
    finishHbaseScan(error); status(error.message, 'error'); return null;
  }
}
function scanHbase(tablePath) {
  const value = String(tablePath || '').trim(); if (!value) return;
  const sameTable = state.hbaseScan.tablePath === value;
  const tableName = value.split(':').pop() || ''; const desc = aliasTextFor(value, tableName); const descLine = desc ? splitAliasText(desc).desc : '';
  setText($('#hbaseScanTitle'), 'HBase 表查看'); setText($('#hbaseScanDesc'), descLine ? `说明：${descLine}` : '');
  if (!sameTable) { state.hbaseScan.rawText = ''; state.hbaseScan.displayText = ''; state.hbaseScan.table = null; state.hbaseScan.structured = false; state.hbaseScan.parsedCount = 0; state.hbaseScan.skippedCount = 0; state.hbaseScan.truncated = false; state.hbaseScan.error = ''; $('#hbaseScanSearch').value = ''; }
  openDialog('hbaseScanDialog'); void loadHbaseSample(value, sameTable ? state.hbaseScan.limit : 20);
}
function moveHbaseScanMatch(delta) {
  const scan = state.hbaseScan; const matches = findTextMatches(hbaseScanSearchText(scan), $('#hbaseScanSearch').value.trim());
  if (!matches.length) return;
  scan.matchIndex = (scan.matchIndex + delta + matches.length) % matches.length; renderHbaseScan();
  requestAnimationFrame(() => $('#hbaseScanDialog mark.active-match')?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' }));
}
async function previewRemote(remotePath, kind) {
  openDialog('previewDialog');
  const request = state.gates.preview.next();
  setText($('#previewTitle'), kind === 'hdfs' ? 'HDFS 文件预览' : '文件预览');
  setText($('#previewMeta'), remotePath); setText($('#previewText'), '正在读取…');
  try {
    const endpoint = kind === 'files' ? '/api/sftp/preview' : '/api/hdfs/preview';
    const timeout = kind === 'files' ? 30000 : state.timeouts.hdfsListMs;
    const result = await postJson(endpoint, { path: remotePath, maxBytes: 262144 }, { signal: request.signal, timeout });
    if (!request.isCurrent()) return;
    const text = String(result.text || '');
    setText($('#previewText'), (result.truncated ? text : prettifyJson(text)) || '（空文件）');
    if (result.truncated) setText($('#previewMeta'), `${remotePath} · 已显示前 256 KiB，内容已截断`);
    status(`${kind === 'hdfs' ? 'HDFS' : '服务器文件'} · 已预览 ${remotePath}`, 'success');
  } catch (error) {
    if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return;
    setText($('#previewText'), error.message); status(error.message, 'error');
  }
}
function downloadRemote(remotePath, kind) { const a = document.createElement('a'); a.href = `${kind === 'hdfs' ? '/api/hdfs/download' : '/api/sftp/download'}?path=${encodeURIComponent(remotePath)}`; a.download = ''; document.body.append(a); a.click(); a.remove(); toast(`开始下载：${remotePath.split('/').pop()}`, 'ok'); }
function downloadTextFile(fileName, text) { const blob = new Blob([String(text || '')], { type: 'text/plain;charset=utf-8' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = fileName; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
function hbaseTableFileName(tablePath, suffix = '') { const base = String(tablePath || 'hbase').replace(/^\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'hbase'; return `${base}${suffix}.txt`; }
async function downloadHbaseTable(tablePath) {
  const limit = 200;
  toast(`正在读取表数据（最多 ${limit} 行）…`);
  try {
    const result = await postJson('/api/hbase/scan', { path: tablePath, limit }, { timeout: state.timeouts.hbaseScanMs });
    const fileName = hbaseTableFileName(tablePath);
    downloadTextFile(fileName, String(result.text || ''));
    toast(`已下载：${fileName}`, 'ok');
    hbaseStatus(tablePath, `已下载原始结果（最多 ${limit} 行）`, 'success');
  } catch (error) { toast(error.message, 'err'); status(error.message, 'error'); }
}
function downloadHbaseScanRaw() {
  const scan = state.hbaseScan;
  if (scan.loading) return toast('正在读取，请稍后再下载', 'err');
  if (!scan.rawText) return toast('暂无可下载的原始结果', 'err');
  const suffix = scan.queryKind === 'get' && scan.rowKey ? `_rowkey_${String(scan.rowKey).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)}` : '';
  const fileName = hbaseTableFileName(scan.tablePath, suffix);
  downloadTextFile(fileName, scan.rawText);
  toast(`已下载：${fileName}`, 'ok');
}
function hbaseSourcePathIndex(table) {
  if (!table?.columns) return -1;
  return table.columns.findIndex((column) => /SOURCE_PATH/.test(column) || column.includes('源文件'));
}
async function uploadLocalFile(file, { thenHdfs = false } = {}) {
  if (!state.connected) { toast('请先连接服务器', 'err'); return; }
  const targetDir = state.cwd;
  status(`正在上传 ${file.name}…`);
  try {
    const buf = await file.arrayBuffer();
    const res = await fetch('/api/sftp/upload', { method: 'POST', headers: { 'X-Target-Dir': targetDir, 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' }, body: buf });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) throw new Error(json.error?.message || `上传失败（HTTP ${res.status}）`);
    toast(`已上传到 ${json.remotePath}`, 'ok');
    status(`已上传 ${file.name} · ${formatBytes(json.size)}`, 'success');
    refreshFiles();
    if (thenHdfs) openUploadDialog(json.remotePath);
  } catch (error) {
    status(`上传失败 · ${error.message}`, 'error');
    toast(error.message, 'err');
  }
}
function openUploadDialog(localPath) { state.pendingUpload = localPath; $('#uploadLocal').value = localPath; $('#uploadDir').value = state.hdfsCwd; $('#uploadDir').removeAttribute('aria-invalid'); setText($('#uploadError'), ''); openDialog('uploadDialog', $('#uploadDir')); }
function openAnnotationDialog(path, currentAlias, kind = '') { state.pendingAnnotationPath = path; state.pendingAnnotationKind = kind; $('#annotationPath').value = path; $('#annotationAlias').value = currentAlias || ''; $('#annotationAlias').removeAttribute('aria-invalid'); setText($('#annotationError'), ''); $('#btnAnnotationRemove').style.display = currentAlias ? '' : 'none'; openDialog('annotationDialog', $('#annotationAlias')); }
function refreshAnnotationView() { const kind = state.pendingAnnotationKind; if (kind && state.loaded[kind]) renderResourceView(kind); renderFavorites(); updateFavoriteButtons(); state.pendingAnnotationPath = ''; state.pendingAnnotationKind = ''; }
$('#btnAnnotationSave').addEventListener('click', () => { const text = $('#annotationAlias').value.trim(); if (text.length > 40) { $('#annotationAlias').setAttribute('aria-invalid', 'true'); setText($('#annotationError'), '备注最多 40 个字符'); return; } const path = state.pendingAnnotationPath; if (!path) { setText($('#annotationError'), '路径为空'); return; } setAlias(path, text); closeDialog('annotationDialog'); toast(text ? `已保存备注：${text}` : '已清空备注', 'ok'); refreshAnnotationView(); });
$('#btnAnnotationRemove').addEventListener('click', () => { const path = state.pendingAnnotationPath; if (!path) return; removeAlias(path); closeDialog('annotationDialog'); toast('已删除备注', 'ok'); refreshAnnotationView(); });
$('#annotationAlias').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); $('#btnAnnotationSave').click(); } });
$('#btnFavoriteSave').addEventListener('click', () => {
  const pending = state.pendingFavorite; const label = $('#favoriteLabel').value.trim();
  if (!pending) { setText($('#favoriteError'), '收藏位置为空'); return; }
  if (label.length > 60) { $('#favoriteLabel').setAttribute('aria-invalid', 'true'); setText($('#favoriteError'), '显示名称最多 60 个字符'); return; }
  $('#favoriteLabel').removeAttribute('aria-invalid');
  const next = { ...pending, label, updatedAt: Date.now() };
  state.favorites = [next, ...state.favorites.filter((item) => favoriteId(item.kind, item.path) !== favoriteId(next.kind, next.path))];
  saveFavorites(); renderFavorites(); updateFavoriteButtons(); state.pendingFavorite = null; closeDialog('favoriteDialog'); toast('已保存收藏', 'ok');
});
$('#btnFavoriteRemove').addEventListener('click', () => { const pending = state.pendingFavorite; if (pending) removeFavorite(pending.kind, pending.path); });
$('#favoriteLabel').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); $('#btnFavoriteSave').click(); } });
$('#btnUploadSubmit').addEventListener('click', async () => {
  const localPath = state.pendingUpload;
  const hdfsDir = $('#uploadDir').value.trim();
  const submit = $('#btnUploadSubmit');
  if (!localPath) { setText($('#uploadError'), '未指定要上传的文件'); return; }
  if (!hdfsDir.startsWith('/')) { $('#uploadDir').setAttribute('aria-invalid', 'true'); setText($('#uploadError'), 'HDFS 目标目录必须以 / 开头'); return; }
  $('#uploadDir').removeAttribute('aria-invalid');
  submit.disabled = true;
  setText(submit, '上传中…');
  try {
    // 常驻客户端直接复用 FileSystem；SSH 命令模式仍需兼容冷启动和大文件传输。
    const result = await postJson('/api/hdfs/upload', { localPath, hdfsDir }, { timeout: HDFS_UPLOAD_TIMEOUT });
    closeDialog('uploadDialog'); toast(`已上传到 ${result.hdfsPath}`, 'ok');
    bigdataListings.clear();
    if (state.hdfsCwd.replace(/\/+$/, '') === hdfsDir.replace(/\/+$/, '')) refreshHdfs({ refresh: true });
  } catch (error) { setText($('#uploadError'), error.message); }
  finally { submit.disabled = false; setText(submit, '上传'); }
});
function confirmDelete(remotePath, kind, resource = 'files') { const isHdfs = resource === 'hdfs'; state.pendingConfirm = { action: async () => { await postJson(isHdfs ? '/api/hdfs/delete' : '/api/sftp/delete', { path: remotePath, kind, confirmed: true }, { timeout: isHdfs ? state.timeouts.hdfsListMs : 30000 }); toast('删除成功', 'ok'); if (isHdfs) refreshHdfs({ refresh: true }); else refreshFiles(); } }; setText($('#confirmTitle'), `确认删除${isHdfs ? ' HDFS ' : ''}${kind === 'dir' ? '空目录' : '文件'}`); setText($('#confirmMessage'), kind === 'dir' ? '仅允许删除空目录，操作不可恢复，请确认目标路径正确。' : '删除不可恢复，请确认目标路径正确。'); setText($('#confirmTarget'), remotePath); openDialog('confirmDialog', $('#btnConfirmAction')); }
$('#confirmDialog').addEventListener('close', () => { const pending = state.pendingConfirm; state.pendingConfirm = null; pending?.onCancel?.(); });
$('#btnConfirmAction').addEventListener('click', async () => { const pending = state.pendingConfirm; state.pendingConfirm = null; closeDialog('confirmDialog'); if (!pending) return; try { await pending.action(); } catch (error) { toast(error.message, 'err'); } });

function openNameDialog(kind, resource = 'files') {
  state.pendingName = { kind, resource };
  const cwd = resource === 'hdfs' ? state.hdfsCwd : state.cwd;
  setText($('#nameTitle'), kind === 'mkdir' ? '新建目录' : '新建文件');
  setText($('#nameLabel'), `${kind === 'mkdir' ? '目录' : '文件'}名称（当前${resource === 'hdfs' ? ' HDFS ' : ''}目录：${cwd}）`);
  $('#nameInput').value = ''; setText($('#nameError'), '');
  openDialog('nameDialog', $('#nameInput'));
}
$('#btnNameSubmit').addEventListener('click', async () => { const name = $('#nameInput').value.trim(); const invalid = !name || /[\\/]/.test(name) || name === '.' || name === '..'; $('#nameInput').toggleAttribute('aria-invalid', invalid); if (invalid) { setText($('#nameError'), '请输入不含路径分隔符的名称'); return; } const pending = state.pendingName; const kind = pending.kind; const isHdfs = pending.resource === 'hdfs'; try { const result = isHdfs ? await postJson(`/api/hdfs/${kind}`, { dir: state.hdfsCwd, name }) : await postJson(`/api/sftp/${kind}`, { path: pathJoin(state.cwd, name) }); closeDialog('nameDialog'); toast(kind === 'mkdir' ? '目录已创建' : '文件已创建', 'ok'); status(`${kind === 'mkdir' ? '目录' : '文件'}已创建：${isHdfs ? result.path : pathJoin(state.cwd, name)}`, 'success'); if (isHdfs) void refreshHdfs({ refresh: true }); else refreshFiles(); } catch (error) { setText($('#nameError'), error.message); } });

$('#btnConnect').addEventListener('click', () => { openConnections(undefined, { overview: true }); });

Object.keys(RESOURCE_META).forEach((kind) => {
  const meta = RESOURCE_META[kind]; const view = resourceState(kind); const search = $(`#${meta.searchId}`); const sort = $(`#${meta.sortId}`);
  search?.addEventListener('input', () => { view.query = search.value; view.page = 0; renderResourceView(kind); resourceNode(kind).scrollTop = 0; });
  sort?.addEventListener('change', () => { const [sortKey, sortDirection] = sort.value.split('-'); view.sortKey = sortKey; view.sortDirection = sortDirection; view.page = 0; renderResourceView(kind); resourceNode(kind).scrollTop = 0; });
  $(`#${meta.retryId}`)?.addEventListener('click', () => { void refreshResource(kind, { refresh: true }); });
  $(`#${meta.favoriteButtonId}`)?.addEventListener('click', () => openFavoriteDialog(kind));
});
function switchTab(tab, { load = true } = {}) { if (navigation && navigation.current()?.tab !== tab) navigation.navigate('resources', tab); $$('.tabs .tab').forEach((button) => { const active = button.dataset.tab === tab; button.classList.toggle('active', active); button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1; }); $('#filesPane').classList.toggle('hidden', tab !== 'files'); $('#hdfsPane').classList.toggle('hidden', tab !== 'hdfs'); $('#hbasePane').classList.toggle('hidden', tab !== 'hbase'); renderBigdataSource(); if (load && tab === 'hdfs' && resourceConnected('hdfs') && !state.loaded.hdfs) void refreshHdfs(); if (load && tab === 'hbase' && resourceConnected('hbase') && !state.loaded.hbase) void refreshHbase(); }

$('#btnRefresh').addEventListener('click', () => { void refreshFiles({ refresh: true }); }); $('#btnHdfsRefresh').addEventListener('click', () => { void refreshHdfs({ refresh: true }); }); $('#btnMkdir').addEventListener('click', () => state.connected ? openNameDialog('mkdir') : toast('请先连接服务器', 'err')); $('#btnTouch').addEventListener('click', () => state.connected ? openNameDialog('touch') : toast('请先连接服务器', 'err'));
$('#btnUploadLocal').addEventListener('click', () => { if (!state.connected) { toast('请先连接服务器', 'err'); return; } const input = $('#localFileInput'); input.value = ''; input.click(); });
$('#localFileInput').addEventListener('change', () => { const file = $('#localFileInput').files && $('#localFileInput').files[0]; if (!file) return; void uploadLocalFile(file); });
$('#btnHdfsMkdir').addEventListener('click', () => state.connected ? openNameDialog('mkdir', 'hdfs') : toast('请先连接服务器', 'err'));
$('#btnHdfsTouch').addEventListener('click', () => state.connected ? openNameDialog('touch', 'hdfs') : toast('请先连接服务器', 'err'));
// HDFS 上传：本机文件先落到服务器当前目录，再弹出 HDFS 上传框确认目标目录
$('#btnHdfsUploadLocal').addEventListener('click', () => { if (!state.connected) { toast('请先连接服务器', 'err'); return; } const input = $('#hdfsLocalFileInput'); input.value = ''; input.click(); });
$('#hdfsLocalFileInput').addEventListener('change', () => { const file = $('#hdfsLocalFileInput').files && $('#hdfsLocalFileInput').files[0]; if (!file) return; void uploadLocalFile(file, { thenHdfs: true }); });
$('#btnUp').addEventListener('click', () => { if (state.cwd === '~' || state.cwd === state.home) return; void navigateResource('files', state.cwd.replace(/\/[^/]+\/?$/, '') || '/'); }); $('#btnHdfsUp').addEventListener('click', () => { if (state.hdfsCwd !== '/') void navigateResource('hdfs', state.hdfsCwd.replace(/\/[^/]+\/?$/, '') || '/'); });
$('#btnHbaseRefresh').addEventListener('click', () => { void refreshHbase({ refresh: true }); }); $('#btnHbaseUp').addEventListener('click', () => { if (state.hbaseCwd !== '/') void navigateResource('hbase', '/'); }); $('#btnHbaseGoto').addEventListener('click', () => { const value = $('#hbasePathInput').value.trim(); if (!value) return; if (value !== '/' && !/^\/[^/]+$/.test(value)) return toast('HBase 路径只能为 / 或 /namespace', 'err'); void navigateResource('hbase', value); }); $('#hbasePathInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') $('#btnHbaseGoto').click(); });
$('#btnGoto').addEventListener('click', () => { const value = $('#pathInput').value.trim(); if (value) void navigateResource('files', value); }); $('#pathInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') $('#btnGoto').click(); }); $('#btnHdfsGoto').addEventListener('click', () => { const value = $('#hdfsPathInput').value.trim(); if (!value.startsWith('/')) return toast('HDFS 路径必须以 / 开头', 'err'); void navigateResource('hdfs', value); }); $('#hdfsPathInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') $('#btnHdfsGoto').click(); }); $$('[data-hdfs-path]').forEach((button) => button.addEventListener('click', () => { switchTab('hdfs', { load: false }); void navigateResource('hdfs', button.dataset.hdfsPath); }));
$('#hbaseCellClose').addEventListener('click', () => closeHbaseCellDetail(true));
$('#hbaseScanSearch').addEventListener('input', () => { closeHbaseCellDetail(); state.hbaseScan.matchIndex = 0; renderHbaseScan(); });
$('#hbaseScanPrev').addEventListener('click', () => moveHbaseScanMatch(-1)); $('#hbaseScanNext').addEventListener('click', () => moveHbaseScanMatch(1));
$('#hbaseScanReload').addEventListener('click', () => { if (state.hbaseScan.tablePath) void loadHbaseSample(state.hbaseScan.tablePath, Number($('#hbaseScanLimit').value) || 20); });
$('#hbaseScanRetry').addEventListener('click', () => { if (state.hbaseScan.tablePath) void loadHbaseSample(state.hbaseScan.tablePath, Number($('#hbaseScanLimit').value) || state.hbaseScan.limit); });
$('#hbaseRowKeyQuery').addEventListener('click', () => { const rowKey = $('#hbaseRowKeyInput').value; if (!rowKey) return toast('请输入完整 RowKey', 'err'); if (!state.hbaseScan.tablePath) return; void loadHbaseRowKey(state.hbaseScan.tablePath, rowKey); });
$('#hbaseRowKeyInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); $('#hbaseRowKeyQuery').click(); } });
$('#hbaseScanCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(state.hbaseScan.rawText || ''); toast('已复制原始结果', 'ok'); } catch (_) { toast('复制失败，请手动选择文本', 'err'); } });
$('#hbaseScanDownload').addEventListener('click', () => downloadHbaseScanRaw());
$('#insertSqlCopy').addEventListener('click', async () => { try { const sql = $('#insertSqlText').textContent || ''; await navigator.clipboard.writeText(sql); setText($('#insertSqlCopyState'), `已复制 ${sql.length.toLocaleString('zh-CN')} 个字符`); toast('INSERT 语句已复制', 'ok'); } catch (_) { setText($('#insertSqlCopyState'), '复制失败，请手动选择文本'); toast('复制失败，请手动选择文本', 'err'); } });
$('#insertTargetSelect').addEventListener('change', () => { if (state.insertExportResult) { renderInsertExport(state.insertExportResult); setText($('#insertSqlCopyState'), ''); } });


async function loadHbaseRowKey(tablePath, rowKey) {
  const request = state.gates.scan.next(); const scan = state.hbaseScan;
  closeHbaseCellDetail();
  scan.rawText = ''; scan.displayText = ''; scan.table = null; scan.structured = false; scan.parsedCount = 0; scan.skippedCount = 0; scan.truncated = false;
  clearHbaseScanTimer(); scan.tablePath = tablePath; scan.queryKind = 'get'; scan.rowKey = rowKey; scan.loading = true; scan.startedAt = Date.now(); scan.error = ''; scan.matchIndex = 0; renderHbaseScan();
  const update = () => { renderHbaseScan(); hbaseStatus(tablePath, '正在查询 RowKey'); }; update(); scan.progressTimer = setInterval(update, 1000);
  try {
    const result = await postJson('/api/hbase/get', { path: tablePath, rowKey }, { signal: request.signal, timeout: 60000 });
    if (!request.isCurrent()) return null;
    scan.rawText = String(result.text || ''); scan.truncated = Boolean(result.truncated); scan.structured = false; scan.parsedCount = Number(result.rowCount) || 0; scan.skippedCount = 0;
    const formatted = formatHbaseScanText(tablePath, scan.rawText, result.rows); scan.table = formatted.table; scan.structured = formatted.structured; scan.parsedCount = formatted.parsedCount || scan.parsedCount; scan.skippedCount = formatted.skippedCount; scan.displayText = formatted.structured ? formatted.text : (scan.rawText || '（未找到该 RowKey）');
    finishHbaseScan(); hbaseStatus(tablePath, 'RowKey 查询完成', 'success'); return result;
  } catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return null; finishHbaseScan(error); status(error.message, 'error'); return null; }
}
let voyageQuerySchema = 'bill_inmemory';
function activeDatabaseSource() { return $('#querySourceSelect').value === 'voyage' ? 'voyage' : 'pg'; }
function activeDatabaseSchema(source = activeDatabaseSource()) { return source === 'voyage' ? $('#querySchemaSelect').value : 'bill_inmemory'; }
function querySourcePayload(source = activeDatabaseSource(), schema = activeDatabaseSchema(source)) { return { source, schema }; }
function isDatabaseSourceConnected(source = activeDatabaseSource()) { return source === 'voyage' ? Boolean(state.voyage.connected) : Boolean(state.databases[source]?.connected); }
function databaseSourceName(source = activeDatabaseSource()) { return DB_SOURCE_LABEL[source] || source; }
async function fetchInstanceArchive(payload, signal) {
  const { result } = await postJson('/api/query/product-instance', payload, { signal, timeout: 60000 });
  return result;
}
function syncQuerySchemaControl() {
  renderDbStatus();
  const source = activeDatabaseSource(), engineering = source === 'voyage', relations = state.activeQuery === 'relations';
  $('#querySourceSelect').disabled = relations;
  $('#querySchemaSelect').disabled = relations || !engineering;
  $('#querySchemaSelect').value = engineering ? voyageQuerySchema : 'bill_inmemory';
  setText($('#querySourceNote'), relations ? '关系链查询固定使用测试 PG 档案 / MySQL 配置；此环境选择不作用于关系链。' : engineering ? `工程环境：Voyage · Schema ${voyageQuerySchema}（档案与配置均经 Voyage 读取）` : '测试档案：PostgreSQL · bill_inmemory；配置：MySQL / UDAL · CONFIGDB_CNOS_JF_TEST');
  $('#productInstanceQueryForm .query-help').textContent = engineering ? `按 prod_inst_id 查询工程环境 Voyage · ${voyageQuerySchema} 档案，包含扩展资料、_Z 镜像与销售品规格定义，保留关联查询步骤与实际来源。` : '按 prod_inst_id 查询 PG 档案，保留历史版本、直接产品/销售品关系及 _Z 镜像、属性、账户/支付方案、非产品成员与 VPN/IVPN 独立资料；销售品定义与定价计划查 MySQL。';
  $('#offerQueryForm .query-help').textContent = engineering ? '通过工程环境 Voyage 查询套餐及订购实例，使用当前 Schema，不要求连接测试 MySQL。' : '按 offer_id 查 MySQL 套餐定义与定价计划，再经 PG 销售品实例、产品关系反查订购用户；规格 ID 与销售品实例 ID 分开使用。';
  $('#eventTypeQueryForm .query-help').textContent = engineering ? '通过工程环境 Voyage 查询事件配置与关联实例，使用当前 Schema。' : '事件格式、入库路由与定价关联查 MySQL，关联的销售品及产品实例查 PG；套餐请使用 offer_id 查询。';
  $('#thresholdQueryForm .query-help').textContent = `从${engineering ? `工程环境 Voyage · ${voyageQuerySchema}` : '测试 PG'}查询 A/Z 关系，筛选产品规格 900178630，并返回六档提醒实例属性。`;
}
document.querySelectorAll('[data-query-result]').forEach(watchQueryResults);
const QUERY_NAMES = ['phone', 'productInstance', 'offer', 'eventType', 'threshold', 'relations'];
const QUERY_CONTROLS = {
  phone: ['btnPhoneQuery', 'btnPhoneCancel'], productInstance: ['btnProductInstanceQuery', 'btnProductInstanceCancel'], offer: ['btnOfferQuery', 'btnOfferCancel'], eventType: ['btnEventTypeQuery', 'btnEventTypeCancel'], threshold: ['btnThresholdQuery', 'btnThresholdCancel'], relations: ['btnRelationsQuery', 'btnRelationsCancel'],
};
function queryModel(query = state.activeQuery) { return state[`${query}Query`]; }
function queryResultRoot(query = state.activeQuery) { return document.querySelector(`[data-query-result="${query}"]`); }
function queryHint(query) { if (activeDatabaseSource() === 'voyage' && query !== 'relations') return `连接工程环境 Voyage · Schema ${activeDatabaseSchema()}，按当前环境查询${{ phone: '业务号码', productInstance: '产品实例', offer: '套餐', eventType: '事件类型', threshold: '提醒属性' }[query]}。`; return query === 'offer' ? '套餐定义查 MySQL，订购实例查 PG；输入套餐规格 offer_id。' : query === 'eventType' ? '事件配置查 MySQL，订购实例查 PG；请选择事件类型。' : query === 'relations' ? '选择关系链，输入对应实例或账户 ID；档案查 PG，配置查 MySQL。' : query === 'threshold' ? '连接 PostgreSQL，再输入 A 端产品实例 ID，读取提醒实例属性。' : query === 'productInstance' ? '连接 PostgreSQL 查实例档案，MySQL 补充配置；请输入产品实例 ID。' : '连接 PostgreSQL 查档案，MySQL 补充配置；输入业务号码定位产品实例。'; }
function renderQueryEmpty(query) {
  const actions = [el('button', { class: 'wb-button primary', type: 'button', text: '打开连接设置', on: { click: () => { openConnections(); } } })];
  queryResultRoot(query).replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '等待查询' }), el('span', { text: queryHint(query) }), ...actions));
}
function syncActiveQueryView() {
  $$('[data-query-result]').forEach((panel) => panel.classList.toggle('hidden', panel.dataset.queryResult !== state.activeQuery));
  const model = queryModel(); setText($('#queryState'), model.message || ''); $('#queryState').dataset.tone = model.tone || '';
}
function clearQueryResult({ all = false } = {}) {
  const queries = all ? QUERY_NAMES : [state.activeQuery];
  for (const query of queries) {
    state.gates[query].cancel(); const model = queryModel(query); model.running = false; model.result = null; model.message = ''; model.tone = '';
    const [submitId, cancelId] = QUERY_CONTROLS[query]; $(`#${submitId}`).disabled = false; $(`#${cancelId}`).classList.add('hidden'); renderQueryEmpty(query);
  }
  syncActiveQueryView();
}
function setQueryState(message, tone = '', query = state.activeQuery) { const model = queryModel(query); model.message = message; model.tone = tone; if (query === state.activeQuery) { setText($('#queryState'), message); $('#queryState').dataset.tone = tone; } }
const RESULT_TABLE_BY_KEY = Object.freeze(Object.fromEntries(INSERT_TABLES.map(({ dataKey, table }) => [dataKey, table])));
const STEP_TABLE_RULES = Object.freeze([
  [/源事件类型映射/, 'source_event_type_format'], [/基础事件类型格式/, 'ratable_event_type_format'], [/事件格式定义/, 'ratable_event_format'],
  [/事件格式字段/, 'ratable_event_format_item'], [/资源属性定义/, 'tpr_resource_attr'], [/详单入库目标表/, 'TPL_INDB_TABLE_PG'],
  [/事件定价策略/, 'event_pricing_strategy'], [/定价组合/, 'pricing_combine'], [/定价对象/, 'pricing_object'],
  [/事件关联套餐定义/, 'offer'], [/事件关联套餐实例/, 'offer_inst'], [/套餐实例产品关系/, 'offer_prod_inst_rel'], [/拥有套餐的产品实例/, 'prod_inst'],
  [/定价计划/, 'pricing_plan'], [/销售品规格对象关系/, 'offer_obj_rel'], [/销售品定义/, 'offer'],
  [/销售品实例关系镜像/, 'prod_offer_inst_rel_z'], [/销售品实例关系/, 'offer_inst_rel'], [/关联销售品实例/, 'offer_inst'],
  [/销售品非产品成员/, 'prod_offer_member_inst'], [/VPN 独立资料/, 'vpn_phs2cdma'], [/IVPN 独立资料/, 'ivpn_config'], [/支付方案/, 'payment_plan'],
  [/销售品实例费用属性/, 'offer_inst_fee_attr'], [/销售品实例属性/, 'offer_inst_attr'], [/销售品实例费用/, 'offer_inst_fee_info'],
  [/销售品关联对象/, 'offer_obj_inst_rel'], [/销售品关联资源/, 'offer_res_inst_rel'], [/销售品实例担保/, 'offer_inst_assure'],
  [/销售品优惠券关系/, 'offer_coupon_inst_rel'], [/SKU 实例/, 'sku_inst'], [/增值业务订购关系/, 'va_order_rel'],
  [/销售品实例/, 'offer_inst'], [/产品销售品关系镜像/, 'offer_prod_inst_rel_z'], [/产品销售品关系|销售品关联产品关系/, 'offer_prod_inst_rel'],
  [/产品账户关系镜像/, 'prod_inst_acct_z'], [/产品账户关系/, 'prod_inst_acct_rel'], [/账户|查账户候选/, 'account'], [/产品定义/, 'product'], [/档位提醒配置|产品实例属性/, 'prod_inst_attr'],
  [/产品实例关系镜像/, 'prod_inst_rel_z'], [/A\/Z 产品实例关系|产品实例关系/, 'prod_inst_rel'], [/产品实例状态/, 'prod_inst_state'], [/产品实例扩展/, 'prod_inst_ext'],
  [/产品实例联系人/, 'prod_inst_contact'], [/产品实例付费方式/, 'prod_inst_paymode'], [/产品实例接入号码/, 'prod_inst_acc_num'],
  [/产品号码关联/, 'prod_inst_acc_nbr_rela'], [/产品实例参与人/, 'prod_inst_party'], [/产品资源实例关系/, 'prod_res_inst_rel'],
  [/关联产品实例|接入产品实例|终端产品实例|号码产品实例|产品实例档案|同客户其他产品/, 'prod_inst'],
]);
function physicalTable(result, logicalTable) {
  if (!logicalTable) return '';
  for (const step of result?.steps || []) {
    const mapped = (step.tableMap || []).find((item) => item.logicalTable === logicalTable);
    if (mapped) return mapped.physicalTable;
  }
  return logicalTable;
}
function resultTable(dataKey, result) { return physicalTable(result, RESULT_TABLE_BY_KEY[dataKey] || ''); }
function tableForStep(name) { return STEP_TABLE_RULES.find(([pattern]) => pattern.test(String(name || '')))?.[1] || '—'; }
function queryStepRow(step) { const physicalTables = (step.tableMap || []).map((item) => item.physicalTable).join(', '); const mappedColumns = (step.columnMap || []).map((item) => `${item.logicalColumn}→${item.physicalColumn}`).join(', '); return { 步骤: step.name, 逻辑表: tableForStep(step.name), 实际表: step.table || physicalTables || tableForStep(step.name), 字段映射: mappedColumns || '—', 状态: step.status, 行数: step.count, 数据源: step.source, 逻辑库: step.database, Schema: step.schema || '—', 读取时间: step.readAt, 错误: step.message || '' }; }
function appendFailedSteps(root, steps) {
  const failed = (steps || []).filter((step) => step.status === 'error'); if (!failed.length) return;
  const list = el('ul', { class: 'query-step-list' });
  failed.forEach((step) => { const table = tableForStep(step.name); const physical = (step.tableMap || []).map((item) => item.physicalTable).join(', '); list.append(el('li', { class: 'query-step error' }, el('strong', { text: table === '—' ? step.name : `${step.name} · ${table}${physical ? ` → ${physical}` : ''}` }), el('span', { text: `${step.database} · ${step.message}` }))); });
  root.append(list);
}
function renderStructuredValue(value, label = '档案内容', depth = 0, translateLabel = null, formatLeaf = null, rawKey = '') {
  if (value === null || value === undefined || typeof value !== 'object') return el('div', { class: 'archive-leaf' }, el('strong', { text: label }), el('span', { text: formatLeaf?.(value, rawKey) ?? displayValue(value, label) }));
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : Object.entries(value);
  const details = el('details', { class: `archive-node archive-depth-${Math.min(depth, 4)}`, ...(depth < 1 ? { open: '' } : {}) }, el('summary', { text: `${label} · ${Array.isArray(value) ? '数组' : '对象'} · ${entries.length} 项` }));
  const body = el('div', { class: 'archive-node-body' });
  if (!entries.length) body.append(el('div', { class: 'query-section-empty', text: '空对象或空数组' }));
  entries.forEach(([key, item]) => body.append(renderStructuredValue(item, translateLabel ? translateLabel(key, depth + 1) : key, depth + 1, translateLabel, formatLeaf, key)));
  details.append(body); return details;
}
function renderRedisResult(result) {
  state.redisQuery.result = result; const root = $('#redisResults'); root.replaceChildren();
  const statusText = result.status === 'complete' ? '解密完成' : result.status === 'empty' ? '无匹配' : '查询失败';
  root.append(el('div', { class: 'query-summary' },
    el('span', { class: `summary-chip ${result.status === 'complete' ? '' : 'warn'}`, text: statusText }),
    el('span', { class: 'summary-chip', text: 'Redis 档案' }),
    el('span', { class: 'summary-chip', text: `主键 ${result.key}` }),
    el('span', { class: 'summary-chip', text: `产品实例 ${result.productInstanceId}` }),
    ...(result.status === 'complete' ? [
      el('span', { class: 'summary-chip', text: `压缩 ${formatBytes(result.compressedBytes || 0)}` }),
      el('span', { class: 'summary-chip', text: `解密 ${formatBytes(result.decodedBytes || 0)}` }),
      el('span', { class: 'summary-chip', text: `前缀 ${result.prefixHex || '—'}` }),
    ] : []),
    el('span', { class: 'summary-chip', text: formatDate(result.readAt, { withZone: true, milliseconds: true }) }),
  ));
  if (result.status === 'complete') root.append(renderStructuredValue(result.data, 'Redis 档案', 0, redisArchiveLabel, redisTimestampText));
  else root.append(el('div', { class: 'query-empty' }, el('strong', { text: statusText }), el('span', { text: 'Redis 中未找到该 rate:cpp 主键。' })));
}
function setRedisState(message, tone = '') { setText($('#redisState'), message); $('#redisState').dataset.tone = tone; }
function renderRedisEmpty() { $('#redisResults').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '等待查询' }), el('span', { text: '输入产品实例 ID 或 rate:cpp 完整主键，查询后自动解密。' }))); }
function renderInsertExport(result) {
  const target = $('#insertTargetSelect').value;
  const sql = generateInsertScript(result, { target }); setText($('#insertSqlText'), sql);
  const identifier = result.productInstanceId ? `产品实例 ${result.productInstanceId}` : result.aProductInstanceId ? `A 端产品实例 ${result.aProductInstanceId}` : `业务号码 ${result.phone}`;
  setText($('#insertSqlMeta'), `${identifier} · ${result.totalRows || 0} 行查询结果 · ${target === 'postgres' ? 'PostgreSQL bill_cnos_jftest / bill_inmemory' : 'MySQL / UDAL 原逻辑库'} · 仅生成脚本，不直接写入`);
}
function openInsertExport(result) {
  try {
    state.insertExportResult = result; renderInsertExport(result);
    openDialog('insertDialog', $('#insertSqlCopy'));
  } catch (error) { toast(error.message, 'err'); }
}
function renderQueryResult(result) {
  const query = result.productInstanceId ? 'productInstance' : 'phone'; queryModel(query).result = result; const root = queryResultRoot(query); root.replaceChildren(); const data = result.data || {};
  const statusText = { complete: '查询完成', partial: '部分完成', empty: '无匹配', failed: '查询失败' }[result.status] || result.status;
  const identifier = result.productInstanceId ? `产品实例 ${result.productInstanceId}` : `业务号码 ${result.phone}`;
  const limits = result.archiveCoverage?.limitReasons || [];
  const summary = el('div', { class: 'query-summary' }, el('span', { class: `summary-chip ${result.status === 'partial' ? 'warn' : result.status === 'failed' ? 'err' : ''}`, text: statusText }), el('span', { class: 'summary-chip', text: databaseSourceName(result.source) }), ...(result.schema ? [el('span', { class: 'summary-chip', text: `Schema ${result.schema}` })] : []), el('span', { class: 'summary-chip', text: identifier }), el('span', { class: 'summary-chip', text: `共 ${result.totalRows || 0} 行` }), el('span', { class: 'summary-chip', text: formatDate(result.queriedAt, { withZone: true, milliseconds: true }) }));
  if (result.truncated) {
    const reachedCap = !limits.length || limits.some(reason => /达到|超过|未读完/.test(reason));
    summary.append(el('span', {
      class: 'summary-chip warn',
      text: query === 'phone' ? '结果已达上限' : reachedCap ? '部分结果受查询上限限制' : '查询覆盖不完整',
      title: limits.join('；') || '请查看查询范围与覆盖',
    }));
  }
  if (query === 'productInstance') {
    const failures = (result.steps || []).filter(step => step.status === 'error');
    const budgetSkipped = failures.filter(step => /^ARCHIVE_(?:MIRROR_)?DEADLINE$/.test(step.code || '')).length;
    const timedOut = failures.filter(step => !/^ARCHIVE_(?:MIRROR_)?DEADLINE$/.test(step.code || '') &&
      (/TIMEOUT/.test(step.code || '') || /超时|查询超过/.test(step.message || ''))).length;
    const otherFailed = failures.length - timedOut - budgetSkipped;
    if (timedOut) summary.append(el('span', { class: 'summary-chip warn', text: `超时 ${timedOut} 步`, title: '错误详见查询步骤与数据来源，已返回的数据仍可查看' }));
    if (budgetSkipped) summary.append(el('span', { class: 'summary-chip warn', text: '部分步骤因耗时预算未执行', title: '已返回的数据仍可查看' }));
    if (otherFailed) summary.append(el('span', { class: 'summary-chip warn', text: `其他失败 ${otherFailed} 步`, title: '错误详见查询步骤与数据来源' }));
  }
  if (result.source === 'voyage') summary.append(el('button', { class: 'wb-button primary query-export-button', type: 'button', text: '导出 INSERT', disabled: !hasInsertRows(result), title: hasInsertRows(result) ? '生成同步到测试环境的 INSERT 语句' : '当前结果没有可导出的数据', on: { click: () => openInsertExport(result) } }));
  root.append(summary);
  appendFailedSteps(root, result.steps);
  if (result.archiveCoverage) {
    const coverage = result.archiveCoverage;
    root.append(resultSection('查询范围与覆盖', [{
      范围: '根实例及一跳直接产品关系；根实例销售品及其一跳关系；关联节点不展开兄弟实例',
      历史版本: '保留所选档案源现存的全部 his_id 版本；不代表当前有效履历或 Redis 精确快照',
      产品实例数: coverage.productInstanceCount, 销售品实例数: coverage.offerInstanceCount, 展开轮数: coverage.rounds,
      上限: `${coverage.limits.nodesPerKind} 个产品与销售品 ID / ${coverage.limits.rounds} 轮 / ${coverage.limits.readRows} 行读取`,
      截断原因: coverage.limitReasons.join('；') || (result.truncated ? '累计读取达到上限' : '未触达上限'),
    }]));
    const labels = { productInstances: '产品实例', offerInstances: '销售品实例', accounts: '账户', offers: '销售品定义' };
    root.append(resultSection('关联引用未返回', Object.entries(coverage.missingReferences).flatMap(([kind, ids]) => ids.map((id) => ({ 档案类型: labels[kind] || kind, 引用ID: id }))), { open: true }));
  }
  root.append(resultSection('查询步骤与数据来源', (result.steps || []).map(step => {
    const row = queryStepRow(step);
    if (query === 'phone') return row;
    const { 错误, ...fields } = row;
    const elapsed = step.elapsedMs;
    const 耗时 = !Number.isFinite(elapsed) ? '—' : elapsed < 1000 ? `${elapsed} ms` : `${(elapsed / 1000).toFixed(1)} s`;
    return { ...fields, 耗时, 错误 };
  })));
  const customerId = rowField(data.productInstances?.[0], 'OWNER_CUST_ID'); const productInstanceId = rowField(data.productInstances?.[0], 'prod_inst_id');
  const customerButton = el('button', { class: 'wb-button', type: 'button', text: '查看同客户其他产品', disabled: !customerId, on: { click: () => loadCustomerProducts(customerId, result.source, query, result.schema) } });
  const candidateButton = el('button', { class: 'wb-button', type: 'button', text: '辅助定位账户', disabled: !customerId && !productInstanceId, on: { click: () => loadAccountCandidates(productInstanceId, customerId, result.source, query, result.schema) } });
  root.append(
    resultSection('产品实例', data.productInstances, { open: true, actions: [customerButton], table: resultTable('productInstances', result) }), resultSection('产品定义', data.productDefinitions, { table: resultTable('productDefinitions', result) }),
    resultSection('接入产品实例', data.accessProductInstances, { table: resultTable('accessProductInstances', result) }), resultSection('产品实例关系', data.productRelationships, { open: true, table: resultTable('productRelationships', result) }),
    resultSection('产品实例关系镜像', data.productRelationshipsMirror, { table: resultTable('productRelationshipsMirror', result) }), resultSection('关联产品实例', data.relatedProductInstances, { table: resultTable('relatedProductInstances', result) }),
    resultSection('产品实例属性', data.productAttributes, { open: true, table: resultTable('productAttributes', result) }),
    resultSection('产品实例状态', data.productStates, { table: resultTable('productStates', result) }), resultSection('产品实例扩展', data.productExtensions, { table: resultTable('productExtensions', result) }),
    resultSection('产品实例联系人', data.productContacts, { table: resultTable('productContacts', result) }), resultSection('产品实例付费方式', data.productPaymodes, { table: resultTable('productPaymodes', result) }),
    resultSection('产品实例接入号码', data.productAccessNumbers, { table: resultTable('productAccessNumbers', result) }), resultSection('产品号码关联', data.productNumberRelations, { table: resultTable('productNumberRelations', result) }),
    resultSection('产品实例参与人', data.productParties, { table: resultTable('productParties', result) }), resultSection('产品资源实例关系', data.productResourceRelations, { table: resultTable('productResourceRelations', result) }),
    resultSection('账户付费关系', data.accountRelations, { open: true, actions: data.productInstances?.length && !data.accountRelations?.length ? [candidateButton] : [], table: resultTable('accountRelations', result) }),
    resultSection('账户付费关系镜像', data.accountRelationsMirror, { table: resultTable('accountRelationsMirror', result) }),
    resultSection('账户与合同', data.accounts, { open: true, table: resultTable('accounts', result) }), resultSection('支付方案', data.paymentPlans, { table: resultTable('paymentPlans', result) }),
    resultSection('产品与销售品关系', data.offerRelations, { table: resultTable('offerRelations', result) }), resultSection('产品与销售品关系镜像', data.offerRelationsMirror, { table: resultTable('offerRelationsMirror', result) }),
    resultSection('销售品实例', data.offerInstances, { table: resultTable('offerInstances', result) }),
    resultSection('销售品实例关系', data.offerInstanceRelationships, { table: resultTable('offerInstanceRelationships', result) }), resultSection('销售品实例关系镜像', data.offerInstanceRelationshipsMirror, { table: resultTable('offerInstanceRelationshipsMirror', result) }),
    resultSection('关联销售品实例', data.relatedOfferInstances, { table: resultTable('relatedOfferInstances', result) }),
    resultSection('销售品实例属性', data.offerInstanceAttributes, { table: resultTable('offerInstanceAttributes', result) }), resultSection('销售品非产品成员', data.offerMemberInstances, { table: resultTable('offerMemberInstances', result) }),
    resultSection('VPN 独立资料', data.vpnPhs2cdma, { table: resultTable('vpnPhs2cdma', result) }), resultSection('IVPN 独立资料', data.ivpnConfigs, { table: resultTable('ivpnConfigs', result) }),
    resultSection('销售品实例费用', data.offerInstanceFees, { table: resultTable('offerInstanceFees', result) }),
    resultSection('销售品实例费用属性', data.offerInstanceFeeAttributes, { table: resultTable('offerInstanceFeeAttributes', result) }), resultSection('销售品关联对象', data.offerObjectInstanceRelations, { table: resultTable('offerObjectInstanceRelations', result) }),
    resultSection('销售品关联资源', data.offerResourceInstanceRelations, { table: resultTable('offerResourceInstanceRelations', result) }), resultSection('销售品实例担保', data.offerInstanceAssurances, { table: resultTable('offerInstanceAssurances', result) }),
    resultSection('销售品优惠券关系', data.offerCouponInstanceRelations, { table: resultTable('offerCouponInstanceRelations', result) }), resultSection('SKU 实例', data.skuInstances, { table: resultTable('skuInstances', result) }),
    resultSection('增值业务订购关系', data.valueAddedOrderRelations, { table: resultTable('valueAddedOrderRelations', result) }),
    resultSection('套餐 / 销售品定义', data.offers, { open: true, table: resultTable('offers', result) }), resultSection('定价计划', data.pricingPlans, { table: resultTable('pricingPlans', result) }),
    resultSection('销售品规格对象关系', data.offerObjectSpecRelations, { table: resultTable('offerObjectSpecRelations', result) }),
  );
}
function renderThresholdResult(result) {
  state.thresholdQuery.result = result; const root = queryResultRoot('threshold'); root.replaceChildren(); const data = result.data || {};
  const statusText = { complete: '查询完成', partial: '部分完成', empty: '无匹配', failed: '查询失败' }[result.status] || result.status;
  const summary = el('div', { class: 'query-summary' }, el('span', { class: `summary-chip ${result.status === 'partial' ? 'warn' : result.status === 'failed' ? 'err' : ''}`, text: statusText }), el('span', { class: 'summary-chip', text: databaseSourceName(result.source) }), ...(result.schema ? [el('span', { class: 'summary-chip', text: `Schema ${result.schema}` })] : []), el('span', { class: 'summary-chip', text: `A 端实例 ${result.aProductInstanceId}` }), el('span', { class: 'summary-chip', text: `终端产品规格 ${result.productId}` }), el('span', { class: 'summary-chip', text: `共 ${result.totalRows || 0} 行` }), el('span', { class: 'summary-chip', text: formatDate(result.queriedAt, { withZone: true, milliseconds: true }) }), ...(result.truncated ? [el('span', { class: 'summary-chip warn', text: '结果已达上限' })] : []));
  if (result.source === 'voyage') summary.append(el('button', { class: 'wb-button primary query-export-button', type: 'button', text: '导出 INSERT', disabled: !hasInsertRows(result), title: hasInsertRows(result) ? '生成同步到测试环境的 INSERT 语句' : '当前结果没有可导出的数据', on: { click: () => openInsertExport(result) } }));
  root.append(summary);
  appendFailedSteps(root, result.steps);
  root.append(
    resultSection('查询步骤与数据来源', (result.steps || []).map(queryStepRow), { open: false }),
    resultSection('A/Z 产品实例关系', data.relationships, { open: true, table: resultTable('relationships', result) }),
    resultSection('符合规格的终端产品实例', data.terminalProducts, { open: true, table: resultTable('terminalProducts', result) }),
    resultSection('档位提醒配置', data.thresholdAttributes, { open: true, table: resultTable('thresholdAttributes', result) }),
  );
}
function renderOfferResult(result) {
  state.offerQuery.result = result; const root = queryResultRoot('offer'); root.replaceChildren(); const data = result.data || {};
  const statusText = { complete: '查询完成', partial: '部分完成', empty: '无匹配', failed: '查询失败' }[result.status] || result.status;
  root.append(el('div', { class: 'query-summary' },
    el('span', { class: `summary-chip ${result.status === 'partial' ? 'warn' : result.status === 'failed' ? 'err' : ''}`, text: statusText }),
    el('span', { class: 'summary-chip', text: databaseSourceName(result.source) }),
    ...(result.schema ? [el('span', { class: 'summary-chip', text: `Schema ${result.schema}` })] : []),
    el('span', { class: 'summary-chip', text: `套餐 offer_id ${result.offerId}` }),
    el('span', { class: 'summary-chip', text: `订购用户 ${new Set((data.subscribers || []).map((row) => String(rowField(row, 'OWNER_CUST_ID') || '')).filter(Boolean)).size} 个` }),
    el('span', { class: 'summary-chip', text: `共 ${result.totalRows || 0} 行` }),
    el('span', { class: 'summary-chip', text: formatDate(result.queriedAt, { withZone: true, milliseconds: true }) }),
    ...(result.truncated ? [el('span', { class: 'summary-chip warn', text: '结果已达上限' })] : []),
  ));
  appendFailedSteps(root, result.steps);
  const archiveAction = (row) => { const id = rowField(row, 'PROD_INST_ID'); return el('button', { class: 'wb-button', type: 'button', text: '查看档案', disabled: !id, on: { click: () => {
    document.dispatchEvent(new CustomEvent('workbench:instance', { detail: { id: String(id || ''), destination: 'query' } }));
  } } }); };
  root.append(
    resultSection('查询步骤与数据来源', (result.steps || []).map(queryStepRow)),
    resultSection('套餐 / 销售品定义', data.offers, { open: true, table: physicalTable(result, 'offer') }),
    resultSection('订购用户汇总', data.subscribers, { open: true, table: '聚合结果', rowAction: archiveAction }),
    resultSection('套餐实例', data.offerInstances, { open: true, table: physicalTable(result, 'offer_inst') }),
    resultSection('套餐实例与产品实例关系', data.offerRelations, { open: true, table: physicalTable(result, 'offer_prod_inst_rel') }),
    resultSection('销售品实例属性', data.offerInstanceAttributes, { table: 'prod_offer_inst_attr' }),
    resultSection('订购套餐的产品实例', data.productInstances, { open: true, table: physicalTable(result, 'prod_inst'), rowAction: archiveAction }),
    resultSection('关联定价计划', data.pricingPlans, { table: physicalTable(result, 'pricing_plan') }),
  );
  if (result.status === 'empty') root.append(el('div', { class: 'query-empty' }, el('strong', { text: '没有查到该 offer_id 的套餐' })));
}
function renderEventTypeResult(result) {
  state.eventTypeQuery.result = result; const root = queryResultRoot('eventType'); root.replaceChildren(); const data = result.data || {}; const definition = result.definition || {};
  const subscriberCount = new Set((data.subscribers || []).map((row) => String(rowField(row, 'OWNER_CUST_ID') || '')).filter(Boolean)).size;
  const statusText = { complete: '查询完成', partial: '部分完成', empty: '无匹配', failed: '查询失败', unavailable: '待补充关联' }[result.status] || result.status;
  root.append(el('div', { class: 'query-summary' },
    el('span', { class: `summary-chip ${result.status === 'partial' ? 'warn' : result.status === 'failed' ? 'err' : ''}`, text: statusText }),
    el('span', { class: 'summary-chip', text: databaseSourceName(result.source) }),
    ...(result.schema ? [el('span', { class: 'summary-chip', text: `Schema ${result.schema}` })] : []),
    el('span', { class: 'summary-chip', text: `事件类型 ${result.eventTypeId}` }),
    el('span', { class: 'summary-chip', text: definition.name || '未收录类型' }),
    ...(result.offerNameQuery ? [el('span', { class: 'summary-chip', text: `套餐名 ${result.offerNameQuery}` })] : []),
    ...(definition.targetTable ? [el('span', { class: 'summary-chip', text: definition.targetTable })] : []),
    ...(result.eventTypeFamily ? [el('span', { class: 'summary-chip', text: `定价事件族 ${result.eventTypeFamily.start}–${String(BigInt(result.eventTypeFamily.endExclusive) - 1n)}` })] : []),
    el('span', { class: 'summary-chip', text: `订购用户 ${subscriberCount} 个` }),
    el('span', { class: 'summary-chip', text: `产品实例 ${data.productInstances?.length || 0} 个` }),
    el('span', { class: 'summary-chip', text: `共 ${result.totalRows || 0} 行` }),
    el('span', { class: 'summary-chip', text: formatDate(result.queriedAt, { withZone: true, milliseconds: true }) }),
    ...(result.subscriptionSampled ? [el('span', { class: 'summary-chip warn', text: '套餐与订阅实例按上限抽样' })] : []),
  ));
  appendFailedSteps(root, result.steps);
  const archiveAction = (row) => {
    const id = rowField(row, 'PROD_INST_ID');
    return el('button', { class: 'wb-button', type: 'button', text: '查看档案', disabled: !id, on: { click: () => {
      document.dispatchEvent(new CustomEvent('workbench:instance', { detail: { id: String(id || ''), destination: 'query' } }));
    } } });
  };
  root.append(
    resultSection('查询步骤与数据来源', (result.steps || []).map(queryStepRow)),
    resultSection('订购用户汇总', data.subscribers, { open: true, table: '聚合结果', rowAction: archiveAction }),
    resultSection('关联套餐 / 销售品定义', data.offers, { open: true, table: physicalTable(result, 'offer') }),
    resultSection('拥有套餐的销售品实例', data.offerInstances, { open: true, table: physicalTable(result, 'offer_inst') }),
    resultSection('套餐实例与产品实例关系', data.offerRelations, { open: true, table: physicalTable(result, 'offer_prod_inst_rel') }),
    resultSection('销售品实例属性', data.offerInstanceAttributes, { open: true, table: 'prod_offer_inst_attr' }),
    resultSection('拥有套餐的产品实例', data.productInstances, { open: true, table: physicalTable(result, 'prod_inst'), rowAction: archiveAction }),
    resultSection('关联定价计划', data.pricingPlans, { table: physicalTable(result, 'pricing_plan') }),
    resultSection('事件定价策略族', data.eventPricingStrategies, { table: 'event_pricing_strategy' }),
    resultSection('事件定价组合', data.pricingCombines, { table: 'pricing_combine' }),
    resultSection('事件定价对象', data.pricingObjects, { table: 'pricing_object' }),
    resultSection('源事件类型映射', data.eventTypeMappings, { open: true, table: 'source_event_type_format' }),
    resultSection('事件类型格式', data.eventTypeFormats, { open: true, table: 'ratable_event_type_format' }),
    resultSection('事件格式定义', data.eventFormats, { table: 'ratable_event_format' }),
    resultSection('事件格式字段', data.eventFormatItems, { open: true, table: 'ratable_event_format_item' }),
    resultSection('资源属性定义', data.resourceAttributes, { table: 'tpr_resource_attr' }),
    resultSection('详单入库目标表', data.targetTables, { open: true, table: 'TPL_INDB_TABLE_PG' }),
  );
  if (result.status !== 'failed' && !data.productInstances?.length) root.append(el('div', { class: 'query-empty' }, el('strong', { text: '未找到拥有该套餐的产品实例' }), el('span', { text: result.source === 'voyage' ? '请核对工程环境套餐名称；可查看销售品定义、实例及关系步骤定位断点。' : data.eventPricingStrategies?.length ? '已查到事件定价配置，但定价计划、套餐定义或实例关系链未返回匹配数据；可查看上方分步结果定位断点。' : '该事件类型暂未返回定价策略关联；事件格式与入库配置仍保留在上方。' })));
  if (result.status === 'empty') root.append(el('div', { class: 'query-empty' }, el('strong', { text: '没有查到事件类型配置与关联档案' }), el('span', { text: '请核对查询环境、Schema 和事件类型配置。' })));
}
async function loadCustomerProducts(customerId, source = activeDatabaseSource(), query = state.activeQuery, schema = activeDatabaseSchema(source)) {
  const request = state.gates[query].next();
  try { setQueryState('正在查询同客户其他产品…', '', query); const response = await postJson('/api/query/customer-products', { customerId, ...querySourcePayload(source, schema) }, { signal: request.signal, timeout: 60000 }); if (!request.isCurrent()) return; const phones = [...new Set(response.result.rows.map((row) => rowField(row, 'acc_num') || rowField(row, 'acc_nbr')).filter(Boolean))]; const actions = phones.map((phone) => el('button', { class: 'wb-button', type: 'button', text: `查询 ${phone}`, on: { click: () => { $('#phoneInput').value = phone; switchQueryTab('phone'); $('#phoneQueryForm').requestSubmit(); } } })); const section = resultSection('同客户其他产品（按需展开）', response.result.rows, { open: true, actions }); queryResultRoot(query).append(section); setQueryState(`同客户产品已加载 · ${response.result.rows.length} 条`, 'success', query); } catch (error) { if (request.isCurrent()) setQueryState(error.message, 'error', query); }
}
async function loadAccountCandidates(productInstanceId, customerId, source = activeDatabaseSource(), query = state.activeQuery, schema = activeDatabaseSchema(source)) { const request = state.gates[query].next(); try { setQueryState('正在辅助定位账户…', '', query); const response = await postJson('/api/query/account-candidates', { productInstanceId: String(productInstanceId || ''), customerId: String(customerId || ''), ...querySourcePayload(source, schema) }, { signal: request.signal, timeout: 60000 }); if (!request.isCurrent()) return; queryResultRoot(query).append(resultSection('账户候选（非付费关系结论）', response.result.rows, { open: true })); setQueryState(`账户候选已加载 · ${response.result.rows.length} 条`, 'success', query); } catch (error) { if (request.isCurrent()) setQueryState(error.message, 'error', query); } }
async function restoreDatabaseStatus() { try { const response = await getJson('/api/db/status'); for (const source of ['udal', 'doris', 'pg']) { const item = response.sources?.[source] || {}; state.connectionProfiles[source] = response.defaults?.[source] || state.connectionProfiles[source]; state.databases[source] = { connected: Boolean(item.connected), config: item.config, password: '' }; } renderDbStatus(); renderConnectionList(); } catch (_) { renderDbStatus(); } }
async function restoreVoyageStatus() { try { const response = await getJson('/api/voyage/status'); state.connectionProfiles.voyage = response.config || state.connectionProfiles.voyage; state.voyage = { connected: Boolean(response.connected), config: response.config || state.connectionProfiles.voyage }; renderDbStatus(); renderConnectionList(); } catch (_) { renderDbStatus(); } }
async function restoreBigdataStatus() { try { const response = await getJson('/api/bigdata/status'); state.connectionProfiles.bigdata = response.config || state.connectionProfiles.bigdata; state.bigdata = { connected: Boolean(response.connected), mode: response.mode || 'ssh', config: response.config || state.connectionProfiles.bigdata }; renderBigdataSource(); renderConnectionList(); } catch (_) { renderBigdataSource(); } }
async function submitPhoneQuery(event) {
  event?.preventDefault(); const phone = $('#phoneInput').value.trim(); const source = activeDatabaseSource(); const schema = activeDatabaseSchema(source); if (!phone) { setQueryState('请输入业务号码', 'error', 'phone'); return; } if (!isDatabaseSourceConnected(source)) { setQueryState(`请先连接${databaseSourceName(source)}`, 'error', 'phone'); openConnections(); return; }
  const request = state.gates.phone.next(); state.phoneQuery.running = true; state.phoneQuery.result = null; $('#btnPhoneQuery').disabled = true; $('#btnPhoneCancel').classList.remove('hidden'); setQueryState('正在按业务号码定位产品实例…', '', 'phone'); queryResultRoot('phone').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' }), el('span', { text: source === 'voyage' ? `工程环境 · Voyage · Schema ${schema} · 正在读取档案` : `PostgreSQL · Schema ${schema} · 正在读取档案；配置由 MySQL 补充` })));
  try { const response = await postJson('/api/query/phone', { phone, ...querySourcePayload(source, schema) }, { signal: request.signal, timeout: 60000 }); if (!request.isCurrent()) return; renderQueryResult(response.result); setQueryState(response.result.status === 'partial' ? '查询部分完成，请查看缺失或失败步骤' : response.result.status === 'empty' ? '没有找到匹配号码' : '查询完成', response.result.status === 'complete' ? 'success' : '', 'phone'); }
  catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return; setQueryState(error.message, 'error', 'phone'); queryResultRoot('phone').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message }))); }
  finally { if (request.isCurrent()) { state.phoneQuery.running = false; $('#btnPhoneQuery').disabled = false; $('#btnPhoneCancel').classList.add('hidden'); } }
}
async function submitProductInstanceQuery(event) {
  event?.preventDefault(); const productInstanceId = $('#productInstanceInput').value.trim(); const source = activeDatabaseSource(); const schema = activeDatabaseSchema(source); if (!/^\d+$/.test(productInstanceId)) { setQueryState('请输入数字格式的产品实例 ID', 'error', 'productInstance'); return; } if (!isDatabaseSourceConnected(source)) { setQueryState(`请先连接${databaseSourceName(source)}`, 'error', 'productInstance'); openConnections(); return; }
  const request = state.gates.productInstance.next(); state.productInstanceQuery.running = true; state.productInstanceQuery.result = null; $('#btnProductInstanceQuery').disabled = true; $('#btnProductInstanceCancel').classList.remove('hidden'); setQueryState('正在按产品实例关联链查询档案…', '', 'productInstance'); queryResultRoot('productInstance').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' }), el('span', { text: `${databaseSourceName(source)} · 正在聚合产品、账户与销售品档案` })));
  try { const result = await fetchInstanceArchive({ productInstanceId, ...querySourcePayload(source, schema) }, request.signal); if (!request.isCurrent()) return; renderQueryResult(result); setQueryState(result.status === 'partial' ? '查询部分完成，请查看缺失或失败步骤' : result.status === 'empty' ? '没有找到该产品实例' : '查询完成', result.status === 'complete' ? 'success' : '', 'productInstance'); }
  catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return; setQueryState(error.message, 'error', 'productInstance'); queryResultRoot('productInstance').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message })));
  } finally { if (request.isCurrent()) { state.productInstanceQuery.running = false; $('#btnProductInstanceQuery').disabled = false; $('#btnProductInstanceCancel').classList.add('hidden'); } }
}
async function submitOfferQuery(event) {
  event?.preventDefault(); const offerId = $('#offerInput').value.trim(); const source = activeDatabaseSource(); const schema = activeDatabaseSchema(source);
  if (!/^\d+$/.test(offerId)) { setQueryState('请输入数字格式的套餐 offer_id', 'error', 'offer'); return; }
  if (!isDatabaseSourceConnected(source === 'voyage' ? 'voyage' : 'udal')) { setQueryState(source === 'voyage' ? '请先连接工程环境 Voyage' : '请先连接 MySQL / UDAL 读取配置定义', 'error', 'offer'); openConnections(); return; }
  const request = state.gates.offer.next(); state.offerQuery.running = true; state.offerQuery.result = null; $('#btnOfferQuery').disabled = true; $('#btnOfferCancel').classList.remove('hidden'); setQueryState('正在按 offer_id 查询套餐…', '', 'offer'); queryResultRoot('offer').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' })));
  try { const response = await postJson('/api/query/offer', { offerId, ...querySourcePayload(source, schema) }, { signal: request.signal, timeout: 60000 }); if (!request.isCurrent()) return; renderOfferResult(response.result); const hasFailedSteps = response.result.steps?.some((step) => step.status === 'error'); setQueryState(response.result.status === 'partial' ? (hasFailedSteps ? '查询部分完成，请查看失败步骤' : '查询完成，结果已按上限截取') : response.result.status === 'empty' ? '没有找到该 offer_id 的套餐' : '查询完成', response.result.status === 'complete' || (response.result.status === 'partial' && !hasFailedSteps) ? 'success' : '', 'offer'); }
  catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return; setQueryState(error.message, 'error', 'offer'); queryResultRoot('offer').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message }))); }
  finally { if (request.isCurrent()) { state.offerQuery.running = false; $('#btnOfferQuery').disabled = false; $('#btnOfferCancel').classList.add('hidden'); } }
}
async function submitEventTypeQuery(event) {
  event?.preventDefault(); const eventTypeId = $('#eventTypeInput').value.trim(); const source = activeDatabaseSource(); const schema = activeDatabaseSchema(source); if (!/^\d+$/.test(eventTypeId)) { setQueryState('请选择正确的事件类型', 'error', 'eventType'); return; } if (!isDatabaseSourceConnected(source === 'voyage' ? 'voyage' : 'udal')) { setQueryState(source === 'voyage' ? '请先连接工程环境 Voyage' : '请先连接 MySQL / UDAL 读取配置定义', 'error', 'eventType'); openConnections(); return; }
  const request = state.gates.eventType.next(); state.eventTypeQuery.running = true; state.eventTypeQuery.result = null; $('#btnEventTypeQuery').disabled = true; $('#btnEventTypeCancel').classList.remove('hidden'); setQueryState('正在查询事件类型配置与关联档案…', '', 'eventType'); queryResultRoot('eventType').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' }), el('span', { text: `${databaseSourceName(source)} · 正在读取套餐与实例关联` })));
  try { const response = await postJson('/api/query/event-type', { eventTypeId, ...querySourcePayload(source, schema) }, { signal: request.signal, timeout: 60000 }); if (!request.isCurrent()) return; renderEventTypeResult(response.result); const hasFailedSteps = response.result.steps?.some((step) => step.status === 'error'); setQueryState(response.result.status === 'partial' ? (hasFailedSteps ? '查询部分完成，请查看失败步骤' : '查询完成，结果已按上限抽样') : response.result.status === 'empty' ? '没有找到事件类型配置' : '查询完成', response.result.status === 'complete' || (response.result.status === 'partial' && !hasFailedSteps) ? 'success' : '', 'eventType'); }
  catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return; setQueryState(error.message, 'error', 'eventType'); queryResultRoot('eventType').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message })));
  } finally { if (request.isCurrent()) { state.eventTypeQuery.running = false; $('#btnEventTypeQuery').disabled = false; $('#btnEventTypeCancel').classList.add('hidden'); } }
}
async function submitThresholdQuery(event) {
  event?.preventDefault(); const aProductInstanceId = $('#thresholdProductInput').value.trim(); const source = activeDatabaseSource(); const schema = activeDatabaseSchema(source); if (!aProductInstanceId) { setQueryState('请输入 A 端产品实例 ID', 'error', 'threshold'); return; } if (!isDatabaseSourceConnected(source)) { setQueryState(`请先连接${databaseSourceName(source)}`, 'error', 'threshold'); openConnections(); return; }
  const request = state.gates.threshold.next(); state.thresholdQuery.running = true; state.thresholdQuery.result = null; $('#btnThresholdQuery').disabled = true; $('#btnThresholdCancel').classList.remove('hidden'); setQueryState('正在查询 A/Z 关系与档位提醒配置…', '', 'threshold'); queryResultRoot('threshold').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' }), el('span', { text: `${databaseSourceName(source)} · 正在读取 bill_inmemory 的产品关系、终端产品与实例属性` })));
  try { const response = await postJson('/api/query/threshold', { aProductInstanceId, ...querySourcePayload(source, schema) }, { signal: request.signal, timeout: 60000 }); if (!request.isCurrent()) return; renderThresholdResult(response.result); setQueryState(response.result.status === 'partial' ? '查询部分完成，请查看缺失或失败步骤' : response.result.status === 'empty' ? '没有找到符合条件的终端产品或档位配置' : '查询完成', response.result.status === 'complete' ? 'success' : '', 'threshold'); }
  catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return; setQueryState(error.message, 'error', 'threshold'); queryResultRoot('threshold').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message })));
  } finally { if (request.isCurrent()) { state.thresholdQuery.running = false; $('#btnThresholdQuery').disabled = false; $('#btnThresholdCancel').classList.add('hidden'); } }
}
function syncRelationInputs() {
  const mode = $('#relationModeInput').value;
  const account = ['customer-offers', 'account-offers', 'bank-offers', 'account-products'].includes(mode);
  const product = ['product-offers', 'function-offers', 'group-offers'].includes(mode);
  setText($('#relationIdLabel'), account ? '电信账户 ID（群查询使用默认账户）' : product ? '产品实例 ID' : '销售品实例 ID（prod_offer_inst_id）');
  $('#relationPeerFields').classList.toggle('hidden', mode !== 'inner-call');
  $('#relationPeerInput').required = mode === 'inner-call';
}
function renderRelationsResult(result) {
  state.relationsQuery.result = result;
  const root = queryResultRoot('relations'); root.replaceChildren();
  const labels = { productInstances: ['产品实例', 'prod_inst'], productRelationships: ['产品实例关系', 'prod_inst_rel'],
    offerRelations: ['产品销售品关系', 'offer_prod_inst_rel'], offerInstances: ['销售品实例', 'prod_offer_inst'],
    offerInstanceRelationships: ['销售品实例关系', 'prod_offer_inst_rel'], members: ['非产品销售品成员', 'prod_offer_member_inst'],
    accounts: ['账户', 'account'], accountRelations: ['产品账户关系', 'prod_inst_acct'], paymentPlans: ['支付方案', 'payment_plan'],
    functionOfferCandidates: ['功能类销售品候选 10030', 'prod_offer_inst'], offers: ['销售品配置定义 · MySQL', 'offer'],
    pricingPlans: ['定价计划 · MySQL', 'pricing_plan'], typeRules: ['销售品类型与入口规则', '规则提示'],
    directMatches: ['对端直接成员匹配', 'offer_prod_inst_rel'], parentMatches: ['对端群主候选匹配', 'offer_prod_inst_rel'],
    optionalMatches: ['Z端销售品对端成员候选（核对类型30010）', 'offer_prod_inst_rel'],
    accountMatches: ['对端账户群匹配', 'prod_offer_member_inst'], customerMatches: ['对端客户群匹配', 'prod_offer_member_inst'], bankMatches: ['对端银行群匹配', 'prod_offer_member_inst'] };
  const status = { complete: '关系查询完成', partial: '部分完成', empty: '无匹配', failed: '查询失败' }[result.status];
  root.append(el('div', { class: 'query-summary' }, el('span', { class: 'summary-chip', text: status }), el('span', { class: 'summary-chip', text: result.definition?.name || result.mode }), el('span', { class: 'summary-chip', text: `标识 ${result.id}` }), el('span', { class: 'summary-chip', text: `共 ${result.totalRows || 0} 行 · PG档案 / MySQL配置` })));
  root.append(el('p', { class: 'query-help', text: result.definition?.chain || '' }), el('p', { class: 'query-help', text: result.notice || '' }));
  appendFailedSteps(root, result.steps);
  root.append(resultSection('查询步骤与数据来源', (result.steps || []).map(queryStepRow)));
  for (const [key, rows] of Object.entries(result.data || {})) {
    const [title, table] = labels[key] || [key, ''];
    root.append(resultSection(title, rows, { open: true, table }));
  }
  if (result.status === 'empty') root.append(el('p', { class: 'query-help', text: '该关系链未返回候选，请核对实例 ID 与关系方向。' }));
}
async function submitRelationsQuery(event) {
  event?.preventDefault();
  const mode = $('#relationModeInput').value; const id = $('#relationIdInput').value.trim();
  const peerProductInstanceId = $('#relationPeerInput').value.trim(); const peerAccountId = $('#relationPeerAccountInput').value.trim();
  if (!/^\d+$/.test(id) || (mode === 'inner-call' && (!/^\d+$/.test(peerProductInstanceId) || (peerAccountId && !/^\d+$/.test(peerAccountId))))) { setQueryState('请输入对应的数字实例或账户 ID，非业务号码', 'error', 'relations'); return; }
  if (!isDatabaseSourceConnected('pg')) { setQueryState('请先连接 PostgreSQL 查询档案', 'error', 'relations'); openConnections(); return; }
  const request = state.gates.relations.next(); state.relationsQuery.running = true; state.relationsQuery.result = null;
  $('#btnRelationsQuery').disabled = true; $('#btnRelationsCancel').classList.remove('hidden'); setQueryState('正在分步读取关系链…', '', 'relations');
  queryResultRoot('relations').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' }), el('span', { text: 'PG 档案关系 · MySQL 配置定义' })));
  try {
    const payload = { mode, id, ...(mode === 'inner-call' ? { peerProductInstanceId, peerAccountId } : {}) };
    const response = await postJson('/api/query/relations', payload, { signal: request.signal, timeout: 60000 });
    if (!request.isCurrent()) return;
    renderRelationsResult(response.result);
    setQueryState({ complete: '关系查询完成；结果为原始候选', partial: '部分完成，请查看上限或失败步骤', empty: '未找到关系候选', failed: '查询失败，请查看失败步骤' }[response.result.status], response.result.status === 'complete' ? 'success' : response.result.status === 'failed' ? 'error' : '', 'relations');
  } catch (error) {
    if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return;
    setQueryState(error.message, 'error', 'relations'); queryResultRoot('relations').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message })));
  } finally { if (request.isCurrent()) { state.relationsQuery.running = false; $('#btnRelationsQuery').disabled = false; $('#btnRelationsCancel').classList.add('hidden'); } }
}
async function submitRedisQuery(event, { afterWrite = false } = {}) {
  event?.preventDefault(); if ((state.redisWriting && !afterWrite) || state.redisQuery.running) return; const key = $('#redisKeyInput').value.trim();
  if (!/^(?:rate:cpp:)?[0-9]+$/.test(key)) { setRedisState('请输入产品实例 ID 或 rate:cpp:{产品实例ID}', 'error'); return; }
  const request = state.gates.redis.next(); state.redisQuery.running = true; state.redisQuery.result = null; $('#btnRedisQuery').disabled = true; $('#btnRedisCancel').classList.remove('hidden'); setRedisState('正在读取并解密 Redis 档案…'); $('#redisResults').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询中' }), el('span', { text: '正在读取 rate:cpp 值并执行 LZ4 解压' })));
  try { const response = await postJson('/api/query/redis', { key }, { signal: request.signal, timeout: 20000 }); if (!request.isCurrent()) return; renderRedisResult(response.result); setRedisState(response.result.status === 'complete' ? 'Redis 档案解密完成' : 'Redis 中没有该档案主键', response.result.status === 'complete' ? 'success' : ''); }
  catch (error) { if (!request.isCurrent() || error.code === 'REQUEST_ABORTED') return; setRedisState(error.message, 'error'); $('#redisResults').replaceChildren(el('div', { class: 'query-empty' }, el('strong', { text: '查询失败' }), el('span', { text: error.message })));
  } finally { if (request.isCurrent()) { state.redisQuery.running = false; $('#btnRedisQuery').disabled = false; $('#btnRedisCancel').classList.add('hidden'); } }
}
function switchQueryTab(query) { if (navigation && navigation.current()?.tab !== query) navigation.navigate('query', query); state.activeQuery = QUERY_NAMES.includes(query) ? query : 'phone'; $$('[data-query-tab]').forEach((button) => { const active = button.dataset.queryTab === state.activeQuery; button.classList.toggle('active', active); button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1; }); $$('[data-query-pane]').forEach((pane) => pane.classList.toggle('hidden', pane.dataset.queryPane !== state.activeQuery)); syncQuerySchemaControl(); syncActiveQueryView(); }
document.querySelector('[data-open-connection-settings]')?.addEventListener('click', () => { openConnections(); });
$$('[data-connection-connect]').forEach((button) => button.addEventListener('click', () => void connectSource(button.dataset.connectionConnect)));
async function restoreMqPanelStatus() {
  try {
    const response = await getJson('/api/mq/status');
    state.connectionProfiles.mqPanel = response.config || state.connectionProfiles.mqPanel;
    state.mqPanel = { connected: Boolean(response.connected), expiresAt: Number(response.expiresAt) || 0, brokerReachable: response.brokerReachable ?? null, config: response.config || state.connectionProfiles.mqPanel };
    mqArchiveController?.syncSendTarget?.();
    renderConnectionList();
  } catch (_) {}
}
$('#voyageTokenInput')?.addEventListener('input', () => { state.connectionErrors.voyage = ''; renderConnectionList(); });
$('#serviceLogsUserInput')?.addEventListener('input', () => { state.connectionErrors.serviceLogs = ''; renderConnectionList(); });
$('#serviceLogsPassInput')?.addEventListener('input', () => { state.connectionErrors.serviceLogs = ''; renderConnectionList(); });
$('#mqPanelPassInput')?.addEventListener('input', () => { state.connectionErrors.mqPanel = ''; renderConnectionList(); });
$('#nacosUserInput')?.addEventListener('input', () => { state.connectionErrors.nacos = ''; renderConnectionList(); });
$('#nacosPassInput')?.addEventListener('input', () => { state.connectionErrors.nacos = ''; renderConnectionList(); });
$('#querySourceSelect').addEventListener('change', () => { syncQuerySchemaControl(); clearQueryResult({ all: true }); });
$('#querySchemaSelect').addEventListener('change', () => { voyageQuerySchema = $('#querySchemaSelect').value; syncQuerySchemaControl(); clearQueryResult({ all: true }); });
document.querySelector('[data-connection-use-ssh]')?.addEventListener('click', () => void useSshBigdataMode());

$('#phoneQueryForm').addEventListener('submit', submitPhoneQuery); $('#btnPhoneCancel').addEventListener('click', () => { state.gates.phone.cancel(); state.phoneQuery.running = false; $('#btnPhoneQuery').disabled = false; $('#btnPhoneCancel').classList.add('hidden'); setQueryState('查询已取消', '', 'phone'); });
$('#productInstanceQueryForm').addEventListener('submit', submitProductInstanceQuery); $('#btnProductInstanceCancel').addEventListener('click', () => { state.gates.productInstance.cancel(); state.productInstanceQuery.running = false; $('#btnProductInstanceQuery').disabled = false; $('#btnProductInstanceCancel').classList.add('hidden'); setQueryState('查询已取消', '', 'productInstance'); });
$('#offerQueryForm').addEventListener('submit', submitOfferQuery); $('#btnOfferCancel').addEventListener('click', () => { state.gates.offer.cancel(); state.offerQuery.running = false; $('#btnOfferQuery').disabled = false; $('#btnOfferCancel').classList.add('hidden'); setQueryState('查询已取消', '', 'offer'); });
$('#eventTypeQueryForm').addEventListener('submit', submitEventTypeQuery); $('#btnEventTypeCancel').addEventListener('click', () => { state.gates.eventType.cancel(); state.eventTypeQuery.running = false; $('#btnEventTypeQuery').disabled = false; $('#btnEventTypeCancel').classList.add('hidden'); setQueryState('查询已取消', '', 'eventType'); });
$('#thresholdQueryForm').addEventListener('submit', submitThresholdQuery); $('#btnThresholdCancel').addEventListener('click', () => { state.gates.threshold.cancel(); state.thresholdQuery.running = false; $('#btnThresholdQuery').disabled = false; $('#btnThresholdCancel').classList.add('hidden'); setQueryState('查询已取消', '', 'threshold'); }); $('#btnQueryReset').addEventListener('click', () => clearQueryResult());
$('#redisKeyInput').addEventListener('input', () => { state.gates.redis.cancel(); state.redisQuery.running = false; state.redisQuery.result = null; $('#btnRedisQuery').disabled = false; $('#btnRedisCancel').classList.add('hidden'); setRedisState('目标已变化，请重新查询'); renderRedisEmpty(); $('#redisHandoff').classList.add('hidden'); });
$('#redisQueryForm').addEventListener('submit', event => {
  event.preventDefault();
  const task = $('#redisPage').dataset.task;
  if (task === 'sync') $('#btnRedisSyncPreview').click();
  else if (task === 'history') $('#btnRedisSyncHistory').click();
  else void submitRedisQuery(event);
}); $('#btnRedisCancel').addEventListener('click', () => { state.gates.redis.cancel(); state.redisQuery.running = false; $('#btnRedisQuery').disabled = false; $('#btnRedisCancel').classList.add('hidden'); setRedisState('查询已取消'); });
$('#relationsQueryForm').addEventListener('submit', submitRelationsQuery);
$('#btnRelationsCancel').addEventListener('click', () => { state.gates.relations.cancel(); state.relationsQuery.running = false; $('#btnRelationsQuery').disabled = false; $('#btnRelationsCancel').classList.add('hidden'); setQueryState('查询已取消', '', 'relations'); });
$('#relationModeInput').addEventListener('change', syncRelationInputs);
syncRelationInputs();
syncQuerySchemaControl();
clearQueryResult({ all: true });
renderRedisEmpty();
const redisActions = {
  isWriting: () => Boolean(state.redisWriting),
  acquireWrite: () => { if (state.redisWriting) return false; state.redisWriting = true; document.dispatchEvent(new Event('redis:write-state')); return true; },
  releaseWrite: () => { state.redisWriting = false; document.dispatchEvent(new Event('redis:write-state')); },
  refresh: () => submitRedisQuery(null, { afterWrite: true }),
  openConnections: () => { openConnections(); },
  confirm: (target, message, action) => {
    state.pendingConfirm = { action }; setText($('#confirmTitle'), '确认 Redis 档案操作');
    setText($('#confirmMessage'), message); setText($('#confirmTarget'), target); openDialog('confirmDialog', $('#btnConfirmAction'));
  },
};
initRedisSync(redisActions);
initRedisIndexes(redisActions);
initRedisSnapshots({ ...redisActions, openDialog, closeDialog, getTarget: () => state.connectionProfiles.redisArchive });
mqArchiveController = initMqArchive({
  openDialog, closeDialog, toast, fetchInstanceArchive, openConnections,
  getArchiveSource: () => `${activeDatabaseSource()}:${activeDatabaseSchema()}`,
  getMqPanelStatus: () => ({ ...state.mqPanel, config: state.mqPanel.config || state.connectionProfiles.mqPanel || {} }),
  applyMqPanelStatus: (next) => {
    if (!next) return;
    state.connectionProfiles.mqPanel = next.config || state.connectionProfiles.mqPanel;
    state.mqPanel = { connected: Boolean(next.connected), expiresAt: Number(next.expiresAt) || 0, brokerReachable: next.brokerReachable ?? null, config: next.config || state.connectionProfiles.mqPanel };
    renderConnectionList();
  },
});
serviceLogsController = initServiceLogs({
  root: $('#serviceLogsPage'),
  state,
  openConnections,
  connectSource,
  renderConnectionList,
  toast,
});
nacosController = initNacos({
  state,
  openConnections,
  openDialog,
  closeDialog,
  confirmAction: (title, message, target) => new Promise((resolve) => {
    state.pendingConfirm = { action: () => resolve(true), onCancel: () => resolve(false) };
    setText($('#confirmTitle'), title);
    setText($('#confirmMessage'), message);
    setText($('#confirmTarget'), target);
    openDialog('confirmDialog', $('#btnConfirmAction'));
  }),
  toast,
});

initTabKeyboard(); initDrawerControls(); initResourcePaths();
navigation = initNavigation({ onChange: ({ page, tab }) => {
  for (const [id, controller] of dialogs) if (controller.isOpen) closeDialog(id);
  document.querySelectorAll(':popover-open').forEach(node => node.hidePopover());
  if (page === 'resources') switchTab(tab);
  if (page === 'query') { switchQueryTab(tab); renderDbStatus(); }
  if (page === 'redis') switchRedisTab(tab);
  if (page === 'serviceLogs') serviceLogsController.activate(); else serviceLogsController.deactivate();
  if (page === 'nacos') nacosController.activate(); else nacosController.deactivate();
  if (page === 'cdr' && !$('#cdrFrame').getAttribute('src')) $('#cdrFrame').src = '/cdr/?embedded=1';
} });
document.addEventListener('workbench:instance', event => {
  const { id, destination } = event.detail;
  if (!/^\d{1,20}$/.test(String(id))) return;
  if (destination === 'redis') {
    if ($('#redisKeyInput').disabled || state.redisWriting) { toast('Redis 操作进行中，请等待完成后再切换目标', 'err'); return; }
    const source = activeDatabaseSource() === 'voyage' ? `工程环境 Voyage · ${activeDatabaseSchema()}` : '测试环境 PostgreSQL';
    $('#redisKeyInput').value = String(id); $('#redisKeyInput').dispatchEvent(new Event('input', { bubbles: true }));
    const note = $('#redisHandoff'); note.textContent = `来自 ${source} 的产品实例 ${id}。查询目标为本地配置的 Redis DB；请核对目标后发起查询。`; note.classList.remove('hidden');
    navigation.navigate('redis', 'archive');
  } else {
    $('#productInstanceInput').value = String(id); navigation.navigate('query', 'productInstance'); $('#productInstanceInput').focus();
  }
});

async function checkStatus() {
  if (document.hidden || state.statusRunning) return;
  state.statusRunning = true;
  const revision = state.sshRevision, bigdataBefore = state.bigdata, voyageBefore = state.voyage, serviceLogsBefore = state.serviceLogs, mqPanelBefore = state.mqPanel, nacosBefore = state.nacos;
  const databasesBefore = { ...state.databases };
  try {
    // A Voyage/DB status outage is not evidence that the active SSH session was disconnected.
    const parts = await Promise.allSettled(['/api/status', '/api/bigdata/status', '/api/db/status', '/api/voyage/status', '/api/service-logs/status', '/api/mq/status', '/api/nacos/status'].map(url => getJson(url)));
    const [ssh, bigdata, db, voyage, serviceLogs, mqPanel, nacos] = parts.map(part => part.status === 'fulfilled' ? part.value : null);
    if (revision === state.sshRevision && state.connected) {
      if (ssh?.connected === false) { setConnected(false); toast('远程连接已断开', 'err'); }
      else if (parts.every(part => part.status === 'rejected')) { setConnected(false); toast('本地桥接服务不可用', 'err'); }
    }
    if (bigdata && revision === state.sshRevision && state.bigdata === bigdataBefore) state.bigdata = { connected: Boolean(bigdata.connected), mode: bigdata.mode || 'ssh', config: bigdata.config || state.bigdata.config };
    for (const source of ['udal', 'doris', 'pg']) {
      const item = db?.sources?.[source];
      if (item && state.databases[source] === databasesBefore[source]) { state.databases[source].connected = Boolean(item.connected); state.databases[source].config = item.config || state.databases[source].config; }
    }
    if (voyage && state.voyage === voyageBefore) state.voyage = { connected: Boolean(voyage.connected), config: voyage.config || state.voyage.config };
    if (serviceLogs && state.serviceLogs === serviceLogsBefore) state.serviceLogs = { connected: Boolean(serviceLogs.connected), config: serviceLogs.config || state.serviceLogs.config };
    if (mqPanel && state.mqPanel === mqPanelBefore) state.mqPanel = { connected: Boolean(mqPanel.connected), expiresAt: Number(mqPanel.expiresAt) || 0, brokerReachable: mqPanel.brokerReachable ?? null, config: mqPanel.config || state.mqPanel.config };
    if (nacos && state.nacos === nacosBefore) state.nacos = { connected: Boolean(nacos.connected), username: nacos.username || '', namespace: nacos.namespace || state.nacos.namespace, namespaceShowName: nacos.namespaceShowName || state.nacos.namespaceShowName, namespaceDesc: nacos.namespaceDesc || '', expiresAt: Number(nacos.expiresAt) || 0, config: nacos.config || state.nacos.config };
    renderBigdataSource(); renderDbStatus(); serviceLogsController.syncConnection(); mqArchiveController?.syncSendTarget?.(); nacosController?.syncConnection(); renderConnectionList();
  } finally {
    state.statusRunning = false;
    if (!document.hidden) state.statusTimer = setTimeout(checkStatus, 5000);
  }
}
document.addEventListener('visibilitychange', () => { clearTimeout(state.statusTimer); if (!document.hidden) checkStatus(); });

$('#pathInput').value = state.cwd; $('#hdfsPathInput').value = state.hdfsCwd; $('#hbasePathInput').value = state.hbaseCwd;
renderBreadcrumbs($('#crumbs'), state.cwd, state.home, (value) => navigateResource('files', value)); renderBreadcrumbs($('#hdfsCrumbs'), state.hdfsCwd, '/', (value) => navigateResource('hdfs', value)); renderBreadcrumbs($('#hbaseCrumbs'), state.hbaseCwd, '/', (value) => navigateResource('hbase', value)); renderFavorites(); updateFavoriteButtons();
(async function init() {
  state.annotations = loadAnnotations();
  try {
    const cfg = await getJson('/api/config'); state.config = cfg.config || null; state.connectionProfiles = { ...state.connectionProfiles, ...(cfg.connections || {}), ssh: cfg.connections?.ssh || cfg.config || null };
    const configuredTimeouts = cfg.timeouts || {};
    state.timeouts = { filesListMs: DEFAULT_RESOURCE_TIMEOUTS.filesListMs, hdfsListMs: Number(configuredTimeouts.hdfsListMs) || DEFAULT_RESOURCE_TIMEOUTS.hdfsListMs, hbaseScanMs: Number(configuredTimeouts.hbaseScanMs) || DEFAULT_RESOURCE_TIMEOUTS.hbaseScanMs };
    state.favorites = loadFavoritesForCurrentServer(); renderFavorites(); updateFavoriteButtons(); renderBigdataSource(); serviceLogsController.syncConnection(); mqArchiveController?.syncSendTarget?.(); nacosController?.syncConnection(); renderConnectionList();
  } catch (_) {}
  const querySelect = $('#querySourceSelect');
  let querySourceTouched = false;
  const markSourceTouched = () => { querySourceTouched = true; };
  querySelect.addEventListener('change', markSourceTouched, { once: true });
  const queryReady = Promise.all([restoreDatabaseStatus(), restoreVoyageStatus(), serviceLogsController.restoreStatus(), restoreMqPanelStatus(), nacosController.restoreStatus()]);
  await Promise.all([restoreBigdataStatus(), restoreSession()]);
  const route = navigation.current();
  if (route.page === 'resources' && route.tab !== 'files' && resourceConnected(route.tab) && !state.loaded[route.tab]) void refreshResource(route.tab);
  await queryReady;
  querySelect.removeEventListener('change', markSourceTouched);
  if (!querySourceTouched && !state.databases.pg.connected && state.voyage.connected) { querySelect.value = 'voyage'; syncQuerySchemaControl(); clearQueryResult({ all: true }); }
  checkStatus();
})();

// 页面刷新/重开后恢复仍存活在 Node 进程里的 SSH 会话；新连接统一由连接弹窗发起。
async function restoreSession() {
  try {
    const connectionStatus = await getJson('/api/status');
    if (connectionStatus?.connected) {
      // 后端 SSH 会话仍在：直接恢复前端状态，不重新认证
      const conn = connectionStatus.conn || state.connectionProfiles.ssh || {};
      setConnected(true, conn);
      state.home = connectionStatus.home || '~';
      state.cwd = state.home;
      renderConnectionList(); renderBigdataSource();
      status(`已恢复连接 · ${conn.host || ''}`, 'success');
      if ($('#filesPane') && !$('#filesPane').classList.contains('hidden')) void refreshFiles();
    }
  } catch (_) { /* 桥接服务不可用：保持默认未连接状态 */ }
}

// Focus the workspace without changing the hash-based route.
document.getElementById('skipWorkbench').addEventListener('click', () => {
  document.getElementById('workbenchContent').focus();
});

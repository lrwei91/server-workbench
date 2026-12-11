import { $, el, postJson, setText } from '/shared/ui.js';
export const DB_SOURCE_LABEL = { udal: '测试环境 · MySQL / UDAL', doris: 'Doris', pg: '测试环境 · PostgreSQL', voyage: '工程环境 · Voyage' };

const ENVIRONMENTS = {
  test: { label: '测试环境', sources: ['ssh', 'bigdata', 'udal', 'doris', 'pg', 'serviceLogs', 'mqPanel', 'nacos'] },
  project: { label: '工程环境', sources: ['voyage'] },
};
const SOURCE_NAMES = { ssh: 'SSH / SFTP', bigdata: 'HDFS/HBase', udal: 'MySQL / UDAL', doris: 'Doris', pg: 'PostgreSQL', serviceLogs: '服务日志', mqPanel: 'MQ 发送面板', nacos: 'Nacos 配置', voyage: 'Voyage' };
const environmentFor = (source) => source === 'voyage' ? 'project' : 'test';

export function initConnections({ state, setConnected, refreshFiles, resetResourceState, refreshActiveBigdata, renderBigdataSource, onServiceLogsChanged, onMqPanelChanged, onNacosChanged, clearQueryResult, syncQuerySchemaControl, activeDatabaseSource, openDialog, toast }) {
const connecting = new Set(), connectingEnvironments = new Set();
const sourceButton = (source) => $(`[data-connection-connect="${source}"]`);

function connectionConfig(source) {
  if (source === 'ssh') return state.config || state.connectionProfiles.ssh || {};
  if (source === 'bigdata') return state.bigdata.config || state.connectionProfiles.bigdata || {};
  if (source === 'voyage') return state.voyage.config || state.connectionProfiles.voyage || {};
  if (source === 'serviceLogs') return state.serviceLogs.config || state.connectionProfiles.serviceLogs || {};
  if (source === 'mqPanel') return state.mqPanel.config || state.connectionProfiles.mqPanel || {};
  if (source === 'nacos') return state.nacos.config || state.connectionProfiles.nacos || {};
  return state.databases[source].config || state.connectionProfiles[source] || {};
}
function sourceConnected(source) {
  if (source === 'ssh') return state.connected;
  if (source === 'bigdata') return state.connected && state.bigdata.connected;
  if (source === 'voyage') return state.voyage.connected;
  if (source === 'serviceLogs') return state.serviceLogs.connected;
  if (source === 'mqPanel') return state.mqPanel.connected;
  if (source === 'nacos') return state.nacos.connected;
  return state.databases[source].connected;
}
function nacosAvailability(config) {
  const baseConfigured = Boolean(config.baseConfigured ?? (config.url && config.namespace));
  const hasUsername = Boolean(config.username || $('#nacosUserInput')?.value.trim());
  const hasPassword = Boolean(config.hasPassword || $('#nacosPassInput')?.value);
  return { baseConfigured, hasCredentials: hasUsername && hasPassword };
}
function mqPanelAvailability(config) {
  const baseConfigured = Boolean(config.baseConfigured ?? config.url);
  const hasPassword = Boolean(config.hasPassword || $('#mqPanelPassInput')?.value);
  return { baseConfigured, hasPassword };
}
function serviceLogsAvailability(config) {
  const baseConfigured = Boolean(config.baseConfigured ?? (config.url && config.datasourceUid));
  const hasUsername = Boolean(config.username || $('#serviceLogsUserInput')?.value.trim());
  const hasPassword = Boolean(config.hasPassword || $('#serviceLogsPassInput')?.value);
  return { baseConfigured, hasCredentials: hasUsername && hasPassword };
}
function voyageAvailability(config) {
  const valid = (item) => Number.isInteger(Number(item?.datasourceId)) && Number(item.datasourceId) > 0 && Boolean(item.database && item.schema);
  return {
    baseConfigured: Boolean(config.apiUrl && valid(config.mappings?.CRM3DB) && valid(config.mappings?.CONFIGDB_CNOS_JF_TEST)),
    hasUsableToken: Boolean(config.hasToken || $('#voyageTokenInput')?.value.trim()),
  };
}
function sourceConfigured(source) {
  const config = connectionConfig(source);
  if (source === 'bigdata') return Boolean(config.configured);
  if (source === 'voyage') {
    const { baseConfigured, hasUsableToken } = voyageAvailability(config);
    return baseConfigured && hasUsableToken;
  }
  if (source === 'serviceLogs') {
    const { baseConfigured, hasCredentials } = serviceLogsAvailability(config);
    return baseConfigured && hasCredentials;
  }
  if (source === 'mqPanel') {
    const { baseConfigured, hasPassword } = mqPanelAvailability(config);
    return baseConfigured && hasPassword;
  }
  if (source === 'nacos') {
    const { baseConfigured, hasCredentials } = nacosAvailability(config);
    return baseConfigured && hasCredentials;
  }
  return Boolean(config.host && config.username);
}
function renderConnectionList() {
  for (const source of ['ssh', 'bigdata', 'udal', 'doris', 'pg', 'serviceLogs', 'mqPanel', 'nacos', 'voyage']) {
    const errorNode = document.querySelector(`[data-connection-error="${source}"]`);
    if (errorNode) errorNode.dataset.tone = state.connectionErrors[source] ? 'error' : 'info';
    const config = connectionConfig(source); const connected = sourceConnected(source);
    if (connecting.has(source)) { const button = document.querySelector(`[data-connection-connect="${source}"]`); if (button) { button.disabled = true; setText(button, '连接中…'); } continue; }
    if (source === 'bigdata') {
      const configured = Boolean(config.configured); const clientMode = state.bigdata.mode === 'client';
      const values = { endpoint: `${config.remoteHost || '127.0.0.1'}:${config.remotePort || '—'}`, token: config.hasToken ? '已配置' : '未配置', defaultMode: config.defaultMode === 'client' ? '常驻客户端' : 'SSH 命令', cache: `${Math.round((Number(config.listCacheMs) || 30000) / 1000)} 秒`, timeout: `${Math.round((Number(config.timeoutMs) || 30000) / 1000)} 秒` };
      for (const [field, value] of Object.entries(values)) setText(document.querySelector(`[data-connection-field="bigdata.${field}"]`), value);
      document.querySelector('[data-connection-dot="bigdata"]')?.classList.toggle('on', connected);
      setText(document.querySelector('[data-connection-status="bigdata"]'), connected ? '已连接' : clientMode ? (configured ? '未连接' : '待配置') : 'SSH 命令模式');
      setText(document.querySelector('[data-connection-error="bigdata"]'), state.connectionErrors.bigdata || (configured ? 'HDFS 内容与 HBase 扫描实时读取；命名空间和表列表缓存 30 秒。' : '请在本机 .env 配置 BIGDATA_CLIENT_TOKEN。'));
      const button = document.querySelector('[data-connection-connect="bigdata"]'); if (button) { button.disabled = !configured || !state.connected; setText(button, configured ? (connected ? '重新连接' : '连接客户端') : '待配置'); }
      document.querySelector('[data-connection-use-ssh]')?.classList.toggle('primary', !clientMode);
      continue;
    }
    if (source === 'voyage') {
      const mapping = config.mappings?.CRM3DB || {};
      const { baseConfigured, hasUsableToken } = voyageAvailability(config);
      const configured = baseConfigured && hasUsableToken;
      const values = { apiUrl: config.apiUrl || '—', datasource: mapping.datasourceId || '—', database: mapping.database && mapping.schema ? `${mapping.database} / ${mapping.schema}` : '—', token: config.hasToken ? '已配置' : '未配置', timeoutMs: `${Math.round((Number(config.timeoutMs) || 15000) / 1000)} 秒` };
      for (const [field, value] of Object.entries(values)) { const node = document.querySelector(`[data-connection-field="voyage.${field}"]`); setText(node, value); if (field === 'apiUrl') node?.setAttribute('title', value); }
      document.querySelector('[data-connection-dot="voyage"]')?.classList.toggle('on', connected);
      setText(document.querySelector('[data-connection-status="voyage"]'), connected ? '已连接' : !baseConfigured ? '待配置' : '未连接');
      setText(document.querySelector('[data-connection-error="voyage"]'), state.connectionErrors.voyage || (!baseConfigured ? '请在本机 .env 补充 Voyage 接口与数据源映射。' : config.hasToken ? '使用固定只读 SQL 模板查询工程环境。' : '请输入 VOYAGE_TOKEN，或在本机 .env 配置。'));
      const button = document.querySelector('[data-connection-connect="voyage"]'); if (button) { button.disabled = !configured; setText(button, !baseConfigured ? '待配置' : !hasUsableToken ? '请输入 Token' : connected ? '重新连接' : '连接'); }
      continue;
    }
    if (source === 'serviceLogs') {
      const { baseConfigured, hasCredentials } = serviceLogsAvailability(config);
      const configured = baseConfigured && hasCredentials;
      const values = { url: config.url || '—', datasourceUid: config.datasourceUid || '—', username: config.username || '—', password: config.hasPassword ? '已配置' : '未配置', timeoutMs: `${Math.round((Number(config.timeoutMs) || 20000) / 1000)} 秒` };
      for (const [field, value] of Object.entries(values)) { const node = document.querySelector(`[data-connection-field="serviceLogs.${field}"]`); setText(node, value); if (field === 'url') node?.setAttribute('title', value); }
      document.querySelector('[data-connection-dot="serviceLogs"]')?.classList.toggle('on', connected);
      setText(document.querySelector('[data-connection-status="serviceLogs"]'), connected ? '已连接' : !baseConfigured ? '待配置' : '未连接');
      setText(document.querySelector('[data-connection-error="serviceLogs"]'), state.connectionErrors.serviceLogs || (!baseConfigured ? '请在本机 .env 配置 GRAFANA_URL 与 GRAFANA_DATASOURCE_UID。' : config.configured ? '通过本地 Node 代理只读查询 Grafana，不暴露账号密码。' : '请输入 Grafana 账号密码，或在本机 .env 配置 GRAFANA_USERNAME / GRAFANA_PASSWORD。'));
      const button = document.querySelector('[data-connection-connect="serviceLogs"]'); if (button) { button.disabled = !configured; setText(button, !baseConfigured ? '待配置' : !hasCredentials ? '请输入凭据' : connected ? '重新连接' : '连接'); }
      continue;
    }
    if (source === 'mqPanel') {
      const { baseConfigured, hasPassword } = mqPanelAvailability(config);
      const configured = baseConfigured && hasPassword;
      const brokerText = state.mqPanel.brokerReachable === true ? '可达' : state.mqPanel.brokerReachable === false ? '不可达（降级）' : '—';
      const values = { url: config.url || '—', password: config.hasPassword ? '已配置' : '未配置', broker: brokerText, timeoutMs: `${Math.round((Number(config.timeoutMs) || 15000) / 1000)} 秒` };
      for (const [field, value] of Object.entries(values)) { const node = document.querySelector(`[data-connection-field="mqPanel.${field}"]`); setText(node, value); if (field === 'url') node?.setAttribute('title', value); }
      document.querySelector('[data-connection-dot="mqPanel"]')?.classList.toggle('on', connected);
      setText(document.querySelector('[data-connection-status="mqPanel"]'), connected ? '已连接' : !baseConfigured ? '待配置' : '未连接');
      setText(document.querySelector('[data-connection-error="mqPanel"]'), state.connectionErrors.mqPanel || (!baseConfigured ? '请在本机 .env 配置 MQ_PANEL_URL。' : config.configured ? '通过本地 Node 代理登录并转发 MQ 发送请求。' : '请输入 MQ 面板密码，或在本机 .env 配置 MQ_PANEL_PASSWORD。'));
      const button = document.querySelector('[data-connection-connect="mqPanel"]'); if (button) { button.disabled = !configured; setText(button, !baseConfigured ? '待配置' : !hasPassword ? '请输入密码' : connected ? '重新连接' : '连接'); }
      continue;
    }
    if (source === 'nacos') {
      const { baseConfigured, hasCredentials } = nacosAvailability(config);
      const configured = baseConfigured && hasCredentials;
      const values = { url: config.url || '—', namespace: config.namespace || 'ibss-billing-test', username: config.username || '—', password: config.hasPassword ? '已配置' : '未配置', timeoutMs: `${Math.round((Number(config.timeoutMs) || 15000) / 1000)} 秒` };
      for (const [field, value] of Object.entries(values)) { const node = document.querySelector(`[data-connection-field="nacos.${field}"]`); setText(node, value); if (field === 'url') node?.setAttribute('title', value); }
      document.querySelector('[data-connection-dot="nacos"]')?.classList.toggle('on', connected);
      setText(document.querySelector('[data-connection-status="nacos"]'), connected ? '已连接' : !baseConfigured ? '待配置' : '未连接');
      setText(document.querySelector('[data-connection-error="nacos"]'), state.connectionErrors.nacos || (!baseConfigured ? '请在本机 .env 配置 NACOS_URL 与 NACOS_NAMESPACE。' : config.configured ? '默认锁定测试命名空间，通过本地 Node 代理读写 Nacos，不暴露账号密码。' : '请输入 Nacos 账号密码，或在本机 .env 配置 NACOS_USERNAME / NACOS_PASSWORD。'));
      const button = document.querySelector('[data-connection-connect="nacos"]'); if (button) { button.disabled = !configured; setText(button, !baseConfigured ? '待配置' : !hasCredentials ? '请输入凭据' : connected ? '重新连接' : '连接'); }
      continue;
    }
    const configured = Boolean(config.host && config.username);
    const values = { host: config.host || '—', port: config.port || '—', username: config.username || '—', database: source === 'udal' ? 'CRM3DB、CONFIGDB_CNOS_JF_TEST' : config.database || '—', password: config.hasPassword ? '已配置' : '未配置' };
    for (const [field, value] of Object.entries(values)) setText(document.querySelector(`[data-connection-field="${source}.${field}"]`), value);
    document.querySelector(`[data-connection-dot="${source}"]`)?.classList.toggle('on', connected);
    setText(document.querySelector(`[data-connection-status="${source}"]`), connected ? '已连接' : configured ? '未连接' : '待配置');
    setText(document.querySelector(`[data-connection-error="${source}"]`), state.connectionErrors[source] || (source === 'pg' ? '固定档案查询与 Redis 同步从 bill_inmemory 只读；配置定义仍查 MySQL，不执行导出脚本。' : ''));
    const connectButton = document.querySelector(`[data-connection-connect="${source}"]`);
    connectButton.disabled = !connected && !configured;
    setText(connectButton, connected ? '重新连接' : configured ? '连接' : '待配置');
  }
  for (const [environment, { label, sources }] of Object.entries(ENVIRONMENTS)) {
    const batch = connectingEnvironments.has(environment);
    const button = $(`[data-connect-environment="${environment}"]`);
    button.disabled = batch || sources.some((source) => connecting.has(source));
    setText(button, batch ? `${label}连接中…` : `${label}一键连接`);
    if (batch) for (const source of sources) sourceButton(source).disabled = true;
  }
  $('[data-connection-use-ssh]').disabled = connectingEnvironments.has('test') || connecting.has('bigdata');
}
async function connectSource(source, { batch = false } = {}) {
  if (!Object.hasOwn(SOURCE_NAMES, source) || connecting.has(source)) return false;
  if (!batch && connectingEnvironments.has(environmentFor(source))) return false;
  connecting.add(source);
  state.connectionErrors[source] = ''; renderConnectionList();
  const errorNode = document.querySelector(`[data-connection-error="${source}"]`);
  errorNode.dataset.tone = 'info'; setText(errorNode, '正在连接…');
  try {
    if (source === 'ssh') {
      const response = await postJson('/api/connect', {}, { timeout: 30000 });
      state.bigdata.connected = false; // The previous client's SSH session is no longer valid.
      setConnected(true, response.config || state.connectionProfiles.ssh); state.home = response.home || '~'; state.cwd = state.home;
      renderConnectionList(); if (!batch) toast('SSH / SFTP 已连接', 'ok');
      void refreshFiles();
    } else if (source === 'bigdata') {
      const response = await postJson('/api/bigdata/connect', {}, { timeout: 30000 }); state.bigdata = { connected: Boolean(response.connected), mode: response.mode || 'client', config: response.config || state.connectionProfiles.bigdata };
      ['hdfs', 'hbase'].forEach((kind) => resetResourceState(kind)); renderBigdataSource(); renderConnectionList(); refreshActiveBigdata();
      const timing = response.timing;
      if (!batch) toast(timing ? `客户端已连接 · SSH${timing.transport === 'relay' ? '中继' : '直连'} ${timing.tunnelMs} ms · 健康检查 ${timing.healthMs} ms` : 'HDFS/HBase 常驻客户端服务已连接', 'ok');
    } else if (source === 'voyage') {
      const token = $('#voyageTokenInput')?.value.trim() || '';
      if (!batch) clearQueryResult({ all: true });
      const response = await postJson('/api/voyage/connect', token ? { token } : {}, { timeout: 30000 });
      state.voyage = { connected: Boolean(response.connected), config: response.config || state.connectionProfiles.voyage };
      state.connectionProfiles.voyage = response.config || state.connectionProfiles.voyage;
      if (!batch) { $('#querySourceSelect').value = 'voyage'; syncQuerySchemaControl(); clearQueryResult({ all: true }); }
      renderConnectionList(); renderDbStatus(); if (!batch) toast('工程环境 Voyage 在线数据库已连接', 'ok');
    } else if (source === 'serviceLogs') {
      const username = $('#serviceLogsUserInput')?.value.trim() || '';
      const password = $('#serviceLogsPassInput')?.value || '';
      const payload = {};
      if (username) payload.username = username;
      if (password) payload.password = password;
      const response = await postJson('/api/service-logs/connect', payload, { timeout: 30000 });
      state.serviceLogs = { connected: Boolean(response.connected), config: response.config || state.connectionProfiles.serviceLogs };
      state.connectionProfiles.serviceLogs = response.config || state.connectionProfiles.serviceLogs;
      renderConnectionList(); onServiceLogsChanged?.({ connected: true }); if (!batch) toast('服务日志（Grafana）已连接', 'ok');
    } else if (source === 'mqPanel') {
      const password = $('#mqPanelPassInput')?.value || '';
      const response = await postJson('/api/mq/connect', password ? { password } : {}, { timeout: 25000 });
      state.mqPanel = { connected: Boolean(response.connected), expiresAt: Number(response.expiresAt) || 0, brokerReachable: response.brokerReachable ?? null, config: response.config || state.connectionProfiles.mqPanel };
      state.connectionProfiles.mqPanel = response.config || state.connectionProfiles.mqPanel;
      renderConnectionList(); onMqPanelChanged?.(); if (!batch) toast('MQ 发送面板已连接', 'ok');
    } else if (source === 'nacos') {
      const username = $('#nacosUserInput')?.value.trim() || '';
      const password = $('#nacosPassInput')?.value || '';
      const payload = {};
      if (username) payload.username = username;
      if (password) payload.password = password;
      const response = await postJson('/api/nacos/connect', payload, { timeout: 25000 });
      state.nacos = { connected: Boolean(response.connected), username: response.username || '', namespace: response.namespace || 'ibss-billing-test', namespaceShowName: response.namespaceShowName || response.namespace || 'ibss-billing-test', namespaceDesc: response.namespaceDesc || '', expiresAt: Number(response.expiresAt) || 0, config: response.config || state.connectionProfiles.nacos };
      state.connectionProfiles.nacos = response.config || state.connectionProfiles.nacos;
      renderConnectionList(); onNacosChanged?.({ connected: true }); if (!batch) toast('Nacos 配置中心已连接', 'ok');
    } else {
      if (!batch) clearQueryResult({ all: true });
      const response = await postJson('/api/db/connect', { source }, { timeout: 30000 });
      state.databases[source] = { connected: true, config: response.config || state.connectionProfiles[source], password: '' };
      if (source === 'pg' && !batch) { $('#querySourceSelect').value = 'pg'; syncQuerySchemaControl(); clearQueryResult({ all: true }); }
      renderConnectionList(); renderDbStatus(); if (!batch) toast(`${DB_SOURCE_LABEL[source]} 已连接`, 'ok');
    }
    return sourceConnected(source);
  } catch (error) {
    state.connectionErrors[source] = error.message;
    if (source === 'ssh') setConnected(false); else if (source === 'bigdata') state.bigdata = { connected: false, mode: 'client', config: state.bigdata.config || state.connectionProfiles.bigdata }; else if (source === 'voyage') state.voyage = { connected: false, config: state.voyage.config || state.connectionProfiles.voyage }; else if (source === 'serviceLogs') { state.serviceLogs = { connected: false, config: state.serviceLogs.config || state.connectionProfiles.serviceLogs }; onServiceLogsChanged?.({ connected: false }); } else if (source === 'mqPanel') { state.mqPanel = { connected: false, expiresAt: 0, brokerReachable: null, config: state.mqPanel.config || state.connectionProfiles.mqPanel }; onMqPanelChanged?.(); } else if (source === 'nacos') { state.nacos = { connected: false, username: '', namespace: state.nacos.namespace || 'ibss-billing-test', namespaceShowName: state.nacos.namespace || 'ibss-billing-test', namespaceDesc: '', expiresAt: 0, config: state.nacos.config || state.connectionProfiles.nacos }; onNacosChanged?.({ connected: false }); } else state.databases[source] = { connected: false, config: state.databases[source].config || state.connectionProfiles[source], password: '' };
    renderConnectionList(); renderDbStatus(); if (!batch) toast(error.message, 'err');
    return false;
  } finally { connecting.delete(source); if (source === 'voyage' && $('#voyageTokenInput')) $('#voyageTokenInput').value = ''; if (source === 'serviceLogs' && $('#serviceLogsPassInput')) $('#serviceLogsPassInput').value = ''; if (source === 'mqPanel' && $('#mqPanelPassInput')) $('#mqPanelPassInput').value = ''; if (source === 'nacos' && $('#nacosPassInput')) $('#nacosPassInput').value = ''; renderConnectionList(); }
}
async function connectEnvironment(environment) {
  const group = ENVIRONMENTS[environment];
  if (!group || connectingEnvironments.has(environment) || group.sources.some((source) => connecting.has(source))) return;
  const summary = $(`[data-connect-environment-status="${environment}"]`);
  $(`[data-connection-environment="${environment}"]`).open = true;
  connectingEnvironments.add(environment);
  summary.dataset.tone = 'info'; setText(summary, '正在连接该环境…');
  renderConnectionList();
  async function connectOne(source) {
    const replacingToken = source === 'voyage' && Boolean($('#voyageTokenInput')?.value.trim());
    const replacingLogCreds = source === 'serviceLogs' && Boolean($('#serviceLogsUserInput')?.value.trim() || $('#serviceLogsPassInput')?.value);
    const replacingMqPass = source === 'mqPanel' && Boolean($('#mqPanelPassInput')?.value);
    const replacingNacosCreds = source === 'nacos' && Boolean($('#nacosUserInput')?.value.trim() || $('#nacosPassInput')?.value);
    if (sourceConnected(source) && !replacingToken && !replacingLogCreds && !replacingMqPass && !replacingNacosCreds) return 'kept';
    if (!sourceConfigured(source)) return 'unconfigured';
    if (source === 'bigdata' && !sourceConnected('ssh')) return 'dependency';
    return await connectSource(source, { batch: true }) ? 'success' : 'failed';
  }
  try {
    const work = new Map();
    for (const source of group.sources) {
      if (source !== 'bigdata') work.set(source, connectOne(source));
      else work.set(source, work.get('ssh').then(() => connectOne(source)));
    }
    const outcomes = new Map(await Promise.all([...work].map(async ([source, result]) => [source, await result])));
    const names = (outcome) => group.sources.filter((source) => outcomes.get(source) === outcome).map((source) => SOURCE_NAMES[source]);
    const enabled = names('success'), kept = names('kept'), failed = names('failed'), missing = names('unconfigured'), blocked = names('dependency');
    const parts = [];
    if (enabled.length) parts.push(`已连接 ${enabled.length} 项`);
    if (kept.length) parts.push(`保留已有连接 ${kept.length} 项`);
    if (failed.length) parts.push(`失败：${failed.join('、')}`);
    if (missing.length) parts.push(`待配置：${missing.join('、')}`);
    if (blocked.length) parts.push(`未连接：${blocked.join('、')}（需先连接 SSH）`);
    summary.dataset.tone = failed.length || blocked.length ? 'error' : 'info';
    setText(summary, parts.join('；'));
  } finally {
    connectingEnvironments.delete(environment); renderConnectionList();
  }
}

for (const environment of Object.keys(ENVIRONMENTS)) {
  $(`[data-connect-environment="${environment}"]`).addEventListener('click', () => void connectEnvironment(environment));
}

async function useSshBigdataMode() {
  try { const response = await postJson('/api/bigdata/use-ssh', {}); state.bigdata = { connected: false, mode: 'ssh', config: response.config || state.bigdata.config || state.connectionProfiles.bigdata }; state.connectionErrors.bigdata = ''; ['hdfs', 'hbase'].forEach((kind) => resetResourceState(kind)); renderBigdataSource(); renderConnectionList(); refreshActiveBigdata(); toast('HDFS/HBase 已切换为 SSH 命令模式', 'ok'); }
  catch (error) { state.connectionErrors.bigdata = error.message; renderConnectionList(); toast(error.message, 'err'); }
}
function renderDbStatus() {
  const root = $('#dbStatusCards'); root.replaceChildren();
  for (const source of (activeDatabaseSource() === 'voyage' && state.activeQuery !== 'relations' ? [] : ['pg', 'udal'])) {
    const item = state.databases[source]; const config = item.config || state.connectionProfiles[source] || {}; const detail = item.connected ? `${config.host || ''}:${config.port || ''} · ${config.username || ''}` : config.host && config.username ? '未连接' : '待配置';
    root.append(el('button', { class: 'db-status-card', type: 'button', on: { click: () => { openConnections(source); } } }, el('span', { class: `status-dot ${item.connected ? 'on' : ''}`, 'aria-hidden': 'true' }), el('span', { class: 'db-status-copy' }, el('strong', { text: DB_SOURCE_LABEL[source] }), el('small', { text: detail }))));
  }
  if (activeDatabaseSource() !== 'voyage' || state.activeQuery === 'relations') return;
  const voyageConfig = state.voyage.config || state.connectionProfiles.voyage || {}; const voyageDetail = state.voyage.connected ? '工程环境 · 已连接' : voyageConfig.configured ? '工程环境 · 未连接' : '工程环境 · 待配置';
  root.append(el('button', { class: 'db-status-card', type: 'button', on: { click: () => { openConnections('voyage'); } } }, el('span', { class: `status-dot ${state.voyage.connected ? 'on' : ''}`, 'aria-hidden': 'true' }), el('span', { class: 'db-status-copy' }, el('strong', { text: DB_SOURCE_LABEL.voyage }), el('small', { text: voyageDetail }))));
}

function openConnections(source, { overview = false } = {}) {
  if (!source) {
    const page = document.querySelector('[data-primary-page][aria-current="page"]')?.dataset.primaryPage;
    source = page === 'workspace' ? 'ssh' : page === 'serviceLogs' ? 'serviceLogs' : page === 'mq' ? 'mqPanel' : page === 'nacos' ? 'nacos' : page === 'query' && activeDatabaseSource() === 'voyage' && state.activeQuery !== 'relations' ? 'voyage' : 'pg';
  }
  renderConnectionList();
  const target = document.querySelector(`[data-connection-source="${source}"]`);
  const group = target?.closest('details');
  document.querySelectorAll('.connection-environment').forEach(item => { item.open = item === group; });
  const overviewButton = document.querySelector('[data-connect-environment="test"]');
  const body = document.querySelector('#connectionDialog .wb-dialog__body');
  openDialog('connectionDialog', overview ? overviewButton : target?.querySelector('button'));
  requestAnimationFrame(() => {
    if (overview && body) body.scrollTop = 0;
    else target?.scrollIntoView({ block: 'nearest' });
  });
}
return { renderConnectionList, connectSource, useSshBigdataMode, renderDbStatus, openConnections };
}

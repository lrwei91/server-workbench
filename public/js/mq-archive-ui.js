import { $, announce, createRequestGate, el, formatBytes, formatDate, getJson, postJson, setText } from '/shared/ui.js';
import {
  MQ_GROUPS, MQ_TEMPLATES, MQ_TABLE_PRESETS, ENVELOPE_FIELD_META, MQ_FIELD_TYPE_LABELS,
  cloneMqValue, cloneAsHistoryRow, countTotalRows, createArchiveTemplateDocument, createPresetRow, createTemplateDocument,
  detectDocumentFormat, fillMissingMqLanId, generateHistoryId, generateMessageId, generateSerialId,
  getEnvelope, getImportedActTypes, getMqArchiveTables, getMqEnvelopeFieldType, getMqNonNullEnvelopeFields, getMqNonNullRowFields,
  getMqRowFieldType, getMqValueInputType, matchesMqFieldType,
  getMqLanDefaults, getMqRegionOptions, getRowFieldMeta, getStorageEntries, nowTimestamp14,
  parseLosslessMqJson, parseTypedInput, rawIntText, shiftTimestamp14,
  stringifyLosslessMqJson, syncIdentityToTable, validateMqDocument,
  valueToInputText, valueTypeOf,
} from '/js/mq-archive.js';

function rowChipLabel(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return `#${index + 1} 非对象`;
  const act = Object.hasOwn(row, 'action') ? row.action
    : Object.hasOwn(row, 'act_id') ? ({ 1: 'INSERT(1)', 2: 'UPDATE(2)', 3: 'DELETE(3)' }[row.act_id] || `act=${row.act_id}`)
      : '';
  const hisKey = Object.keys(row).find((k) => k.toLowerCase() === 'his_id');
  const his = hisKey !== undefined ? (row[hisKey] === null ? 'his=null' : rawIntText(row[hisKey]) === '0' ? '当前(0)' : `历史(${rawIntText(row[hisKey])})`) : '';
  return [`#${index + 1}`, act, his].filter(Boolean).join(' · ');
}

function optionMatches(option, value) {
  if (option.type === 'null') return value === null;
  if (option.type === 'number') return valueTypeOf(value) === 'number' && rawIntText(value) === rawIntText(option.value);
  return value === option.value;
}

function initArchiveQuery({ openDialog, closeDialog, fetchInstanceArchive, getArchiveSource, applyDocument }) {
  const dialog = $('#mqArchiveQueryDialog');
  const instanceId = $('#mqArchiveInstanceId');
  const sourceSelect = $('#mqArchiveSource');
  const templateSelect = $('#mqArchiveTemplate');
  const relations = $('#mqArchiveIncludeRelations');
  const history = $('#mqArchiveIncludeHistory');
  const resultPane = $('#mqArchiveQueryResult');
  const tableList = $('#mqArchiveTables');
  const status = $('#mqArchiveQueryStatus');
  const queryButton = $('#btnMqRunArchiveQuery');
  const applyButton = $('#btnMqApplyArchive');
  const gate = createRequestGate();
  const selected = new Set();
  let result = null;

  for (const { id, name } of MQ_TEMPLATES) templateSelect.add(new Option(name, id));

  function clearResult() {
    gate.cancel();
    result = null;
    selected.clear();
    selected.add('prod_inst');
    history.checked = false;
    resultPane.classList.add('hidden');
    tableList.replaceChildren();
    queryButton.disabled = false;
    applyButton.disabled = true;
    announce(status, '');
  }

  function renderTables() {
    const tables = getMqArchiveTables(result, { includeHistory: history.checked });
    const syncApply = () => { applyButton.disabled = !tables.some(({ id }) => selected.has(id)); };
    tableList.replaceChildren(...tables.map(({ id, crmTable, rows }) => {
      const checkbox = el('input', { type: 'checkbox', checked: selected.has(id), on: { change: () => {
        if (checkbox.checked) selected.add(id);
        else selected.delete(id);
        syncApply();
      } } });
      return el('label', {}, checkbox, ' ', el('code', { text: crmTable }), `（${rows.length} 行）`);
    }));
    if (!tables.length) tableList.append(el('p', { class: 'dialog-note', text: '当前筛选范围内没有记录。' }));
    syncApply();
  }

  instanceId.addEventListener('input', clearResult);
  sourceSelect.addEventListener('change', clearResult);
  relations.addEventListener('change', clearResult);
  history.addEventListener('change', renderTables);
  dialog.addEventListener('close', () => { if (!dialog.open) clearResult(); });

  $('#mqArchiveQueryForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearResult();
    const productInstanceId = instanceId.value.trim();
    if (!/^\d+$/.test(productInstanceId)) {
      announce(status, '请输入数字格式的产品实例 ID', 'error');
      instanceId.focus();
      return;
    }
    const [source, schema] = sourceSelect.value.split(':');
    const request = gate.next();
    queryButton.disabled = true;
    announce(status, '正在查询档案…');
    try {
      const archive = await fetchInstanceArchive({ productInstanceId, source, schema, rootOnly: !relations.checked }, request.signal);
      if (!request.isCurrent() || !dialog.open) return;
      if (archive.status === 'failed') {
        const step = archive.steps?.find(({ status }) => status === 'error');
        announce(status, step?.message || '档案查询失败', 'error');
        return;
      }
      if (!getMqArchiveTables(archive, { includeHistory: true }).length) {
        announce(status, '没有找到可带入模板的档案');
        return;
      }
      result = archive;
      resultPane.classList.remove('hidden');
      renderTables();
      const partial = archive.status === 'partial';
      announce(status, partial ? '查询部分完成，可从已返回的档案中选择。' : '查询完成，请勾选要带入模板的表。', partial ? 'warning' : 'success');
    } catch (error) {
      if (request.isCurrent() && dialog.open) announce(status, error.message, 'error');
    } finally {
      if (request.isCurrent()) queryButton.disabled = false;
    }
  });

  applyButton.addEventListener('click', () => {
    if (!result) return;
    try {
      const id = templateSelect.value;
      const lanDefaults = getMqLanDefaults([...(result.data?.productInstances || []), ...(result.data?.relatedProductInstances || [])]);
      const doc = createArchiveTemplateDocument(id, result, [...selected], { includeHistory: history.checked, lanDefaults });
      applyDocument(id, doc, {
        productInstanceId: result.productInstanceId,
        sourceLabel: sourceSelect.selectedOptions[0].textContent,
        partial: result.status === 'partial',
        lanDefaults,
      });
      closeDialog(dialog.id);
    } catch (error) {
      announce(status, error.message, 'error');
    }
  });

  return (templateId) => {
    clearResult();
    sourceSelect.value = getArchiveSource();
    templateSelect.value = templateId;
    openDialog(dialog.id, instanceId);
  };
}

function initMqSender({ openDialog, openConnections, toast, getMqPanelStatus, applyMqPanelStatus }) {
  const dialog = $('#mqSendDialog');
  const form = $('#mqSendForm');
  if (!dialog || !form) return { open() {}, syncTarget() {} };

  const dot = $('#mqSendDot');
  const targetText = $('#mqSendTargetText');
  const passwordRow = $('#mqSendPasswordRow');
  const passwordInput = $('#mqSendPassword');
  const topicInput = $('#mqSendTopic');
  const topicList = $('#mqSendTopicList');
  const loadTopicsBtn = $('#btnMqLoadTopics');
  const presetButtons = [...dialog.querySelectorAll('[data-mq-topic]')];
  const tagInput = $('#mqSendTag');
  const keysInput = $('#mqSendKeys');
  const delaySelect = $('#mqSendDelay');
  const warningBox = $('#mqSendWarning');
  const bodyMeta = $('#mqSendBodyMeta');
  const bodyInput = $('#mqSendBody');
  const statusEl = $('#mqSendStatus');
  const resultBox = $('#mqSendResult');
  const submitBtn = $('#btnMqSendSubmit');
  const topicsGate = createRequestGate();
  const encoder = new TextEncoder();
  let sending = false;
  let topicsLoaded = false;
  let summaryPrefix = '';

  delaySelect.replaceChildren(
    new Option('无延迟', '0'),
    ...Array.from({ length: 18 }, (_, index) => new Option(`级别 ${index + 1}`, String(index + 1))),
  );

  function panelInfo() {
    const info = getMqPanelStatus?.() || {};
    return {
      connected: Boolean(info.connected),
      brokerReachable: info.brokerReachable ?? null,
      config: info.config || {},
    };
  }

  function syncPresetChips() {
    const current = topicInput.value.trim();
    for (const button of presetButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.mqTopic === current));
    }
  }

  function syncBodyMeta() {
    const text = bodyInput.value;
    const bytes = encoder.encode(text).length;
    setText(bodyMeta, [summaryPrefix, `${text.length.toLocaleString('zh-CN')} 字符`, formatBytes(bytes)].filter(Boolean).join(' · '));
  }

  function syncTarget() {
    const { connected, brokerReachable, config } = panelInfo();
    dot.classList.toggle('on', connected);
    const endpoint = config.url || 'http://10.11.2.99:19081';
    const stateText = connected
      ? (brokerReachable === false ? '已连接（Broker 降级）' : '已连接')
      : config.hasPassword ? '未连接（发送时自动登录）' : '需输入面板密码';
    setText(targetText, `${endpoint} · ${stateText}`);
    const needPassword = !connected && !config.hasPassword;
    passwordRow.classList.toggle('hidden', !needPassword);
    passwordInput.required = needPassword;
    if (!needPassword) passwordInput.value = '';
  }

  function populateTopics(topics) {
    topicList.replaceChildren(...topics.map((name) => el('option', { value: name })));
  }

  async function refreshTopics({ silent = false } = {}) {
    const req = topicsGate.next();
    loadTopicsBtn.disabled = true;
    setText(loadTopicsBtn, '拉取中…');
    try {
      const response = await getJson('/api/mq/topics', { signal: req.signal, timeout: 20000 });
      if (!req.isCurrent() || !dialog.open) return;
      if (Array.isArray(response.topics)) {
        populateTopics(response.topics);
        topicsLoaded = true;
        if (!silent) announce(statusEl, `已加载 ${response.topics.length} 个业务 Topic`, 'success');
      }
      if (response.status) {
        applyMqPanelStatus?.(response.status);
        syncTarget();
      }
    } catch (error) {
      if (!req.isCurrent() || !dialog.open || error.code === 'REQUEST_ABORTED' || error.code === 'QUERY_CANCELLED') return;
      if (!silent) announce(statusEl, error.message || '获取 Topic 列表失败', 'error');
    } finally {
      if (req.isCurrent()) {
        loadTopicsBtn.disabled = false;
        setText(loadTopicsBtn, '刷新列表');
      }
    }
  }

  function renderResult(result) {
    const ok = Boolean(result.delivered);
    const copyField = async (value, label) => {
      try {
        await navigator.clipboard.writeText(value);
        toast(`已复制 ${label}`, 'ok');
      } catch (_) {
        toast(`复制 ${label} 失败`, 'err');
      }
    };
    const list = el('dl', { class: 'mq-send-result-grid' },
      el('div', {}, el('dt', { text: '状态' }), el('dd', {}, el('span', { class: `sl-level ${ok ? 'sl-level--info mq-send-ok' : 'sl-level--error'}`, text: result.sendStatus || 'UNKNOWN' }))),
      el('div', {}, el('dt', { text: 'Topic' }), el('dd', { class: 'mq-mono', text: result.topic })),
      el('div', {},
        el('dt', { text: 'MsgId' }),
        el('dd', { class: 'sl-detail-inline' },
          el('code', { class: 'mq-mono', text: result.msgId || '—' }),
          result.msgId ? el('button', { class: 'sl-mini-action', type: 'button', text: '复制', on: { click: () => void copyField(result.msgId, 'MsgId') } }) : null,
        )),
      el('div', {}, el('dt', { text: 'Queue / Offset' }), el('dd', { class: 'mq-mono', text: `${result.queueId ?? '—'} / ${result.queueOffset ?? '—'}` })),
      el('div', {}, el('dt', { text: '耗时' }), el('dd', { class: 'mq-mono', text: result.costMs != null ? `${result.costMs} ms` : '—' })),
      el('div', {}, el('dt', { text: '发送时间' }), el('dd', { class: 'mq-mono', text: formatDate(result.sentAt, { withZone: true }) })),
    );
    if (result.error) {
      list.append(el('div', { class: 'mq-send-result-full' }, el('dt', { text: '错误信息' }), el('dd', { class: 'mq-issue--error', text: result.error })));
    }
    if (result.viewUrl) {
      list.append(el('div', { class: 'mq-send-result-full' },
        el('dt', { text: '面板查看地址' }),
        el('dd', { class: 'sl-detail-inline' },
          el('code', { class: 'mq-mono', text: result.viewUrl }),
          el('button', { class: 'sl-mini-action', type: 'button', text: '复制链接', on: { click: () => void copyField(result.viewUrl, '面板链接') } }),
        )));
    }
    resultBox.replaceChildren(list);
    resultBox.classList.remove('hidden');
    resultBox.scrollIntoView?.({ block: 'nearest' });
  }

  for (const button of presetButtons) {
    button.addEventListener('click', () => {
      topicInput.value = button.dataset.mqTopic || '';
      syncPresetChips();
      topicInput.focus();
    });
  }
  topicInput.addEventListener('input', syncPresetChips);
  bodyInput.addEventListener('input', syncBodyMeta);
  loadTopicsBtn.addEventListener('click', () => void refreshTopics());
  $('#btnMqSendConnSettings')?.addEventListener('click', () => openConnections?.('mqPanel'));
  dialog.addEventListener('close', () => {
    topicsGate.cancel();
    passwordInput.value = '';
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sending) return;
    const topic = topicInput.value.trim();
    const body = bodyInput.value;
    if (!topic) {
      announce(statusEl, '请选择或输入目标 Topic', 'error');
      topicInput.focus();
      return;
    }
    if (!body.trim()) {
      announce(statusEl, '消息 Body 不能为空', 'error');
      bodyInput.focus();
      return;
    }
    const { connected, config } = panelInfo();
    const password = passwordInput.value;
    if (!connected && !config.hasPassword && !password) {
      announce(statusEl, '请先输入 MQ 面板密码', 'error');
      passwordInput.focus();
      return;
    }
    sending = true;
    submitBtn.disabled = true;
    setText(submitBtn, '发送中…');
    resultBox.classList.add('hidden');
    announce(statusEl, `正在发送到 ${topic}…`, 'info');
    const payload = {
      topic,
      tag: tagInput.value.trim(),
      keys: keysInput.value.trim(),
      delayLevel: Number(delaySelect.value) || 0,
      body,
      confirmed: true,
    };
    if (password) payload.password = password;
    try {
      const response = await postJson('/api/mq/send', payload, { timeout: 25000 });
      const result = response.result || {};
      if (result.status) applyMqPanelStatus?.(result.status);
      syncTarget();
      renderResult(result);
      if (result.delivered) {
        announce(statusEl, `发送成功 · MsgId ${result.msgId || '已返回'}`, 'success');
        toast(`MQ 消息已发送到 ${topic}`, 'ok');
      } else {
        announce(statusEl, `发送未确认成功：${result.error || result.sendStatus || '未知状态'}`, 'error');
        toast(`MQ 发送失败：${result.error || result.sendStatus || '未知状态'}`, 'err');
      }
    } catch (error) {
      announce(statusEl, error.message || '发送 MQ 消息失败', 'error');
      if (error.code === 'MQ_PANEL_AUTH_FAILED') {
        applyMqPanelStatus?.({ connected: false, expiresAt: 0, brokerReachable: null, config: { ...panelInfo().config, hasPassword: false, configured: false } });
        syncTarget();
      }
    } finally {
      sending = false;
      passwordInput.value = '';
      submitBtn.disabled = false;
      setText(submitBtn, '确认发送消息');
    }
  });

  return {
    syncTarget,
    open({ topic, body, summary, issues = [] }) {
      topicsGate.cancel();
      summaryPrefix = summary || '';
      topicInput.value = topic || 'crm_to_bill_incre_topic';
      syncPresetChips();
      tagInput.value = '';
      keysInput.value = '';
      delaySelect.value = '0';
      passwordInput.value = '';
      bodyInput.value = body || '';
      syncBodyMeta();
      announce(statusEl, '');
      resultBox.classList.add('hidden');
      resultBox.replaceChildren();
      if (issues.length) {
        const preview = issues.slice(0, 3).map((item) => item.message).join('；');
        warningBox.replaceChildren(
          el('strong', { text: `离线预检有 ${issues.length} 项提示` }),
          el('span', { text: `${preview}${issues.length > 3 ? '…' : ''}（如用于异常报文测试仍可继续发送）` }),
        );
        warningBox.classList.remove('hidden');
      } else {
        warningBox.classList.add('hidden');
        warningBox.replaceChildren();
      }
      const preset = panelInfo().config.presetTopics;
      if (!topicsLoaded && Array.isArray(preset) && preset.length) populateTopics(preset);
      syncTarget();
      openDialog(dialog.id, !panelInfo().connected && !panelInfo().config.hasPassword ? passwordInput : topicInput);
      if (panelInfo().connected && !topicsLoaded) void refreshTopics({ silent: true });
    },
  };
}

export function initMqArchive({ openDialog, closeDialog, toast, fetchInstanceArchive, getArchiveSource, openConnections, getMqPanelStatus, applyMqPanelStatus }) {
  const root = $('#mqEditorRoot');
  if (!root) return null;

  const state = {
    templateId: MQ_TEMPLATES[0].id,
    doc: createTemplateDocument(MQ_TEMPLATES[0].id),
    tableIdx: 0,
    rowIdx: 0,
    compact: false,
    extraFilter: '',
    editorView: 'records',
    fieldGroup: '',
    envelopeExtraOpen: false,
    duplicateKeys: [],
    preservedBigIntCount: 0,
    stashedStorageRs: null,
    stashedStorageMode: null,
    currentOutput: '',
    importedActTypes: new Map(),
    lanDefaults: getMqLanDefaults(),
    regionOptions: new Map(),
  };

  let previewCodeEl = null;
  let previewMetaEl = null;
  let preflightEl = null;
  let copyStateEl = null;
  let rowTabsEl = null;
  let envelopeCountInput = null;
  let lastPreviewTimer = null;
  let preflightDetails = null;
  let menuId = 0;
  const freeText = new WeakMap();
  const sections = [
    { id: 'records', name: '档案内容' },
    { id: 'header', name: '消息头' },
    { id: 'exceptions', name: '异常测试' },
  ];

  function popover(label, children, { text = label, focusFirst = true } = {}) {
    const id = `mq-actions-${++menuId}`;
    const body = el('div', { id, popover: 'auto', class: 'mq-popover', 'aria-label': label }, ...children);
    const trigger = el('button', {
      class: 'wb-button ghost mq-menu-trigger', type: 'button', text, 'aria-label': label,
      'aria-controls': id, 'aria-expanded': 'false',
      on: { click: () => {
        if (body.matches(':popover-open')) { body.hidePopover(); return; }
        body.showPopover();
        const bounds = trigger.getBoundingClientRect();
        body.style.left = `${Math.max(8, Math.min(bounds.right - body.offsetWidth, window.innerWidth - body.offsetWidth - 8))}px`;
        body.style.top = `${Math.max(8, Math.min(bounds.bottom + 5, window.innerHeight - body.offsetHeight - 8))}px`;
        if (focusFirst) body.querySelector('button:not(:disabled), input:not(:disabled), select:not(:disabled)')?.focus();
      } },
    });
    body.addEventListener('toggle', () => trigger.setAttribute('aria-expanded', String(body.matches(':popover-open'))));
    body.addEventListener('click', event => { if (event.target.closest('button:not(:disabled)') && body.matches(':popover-open')) body.hidePopover(); });
    return el('div', { class: 'mq-menu' }, trigger, body);
  }

  function envelope() {
    return getEnvelope(state.doc, 0);
  }

  function isForward() {
    return detectDocumentFormat(envelope()) === 'internal-forward';
  }

  function activeTableEntry() {
    const entries = getStorageEntries(envelope());
    if (!entries.length) { state.tableIdx = 0; state.rowIdx = 0; return null; }
    if (state.tableIdx >= entries.length) state.tableIdx = entries.length - 1;
    const entry = entries[state.tableIdx];
    const len = entry.rows ? entry.rows.length : 0;
    if (len === 0) state.rowIdx = 0;
    else if (state.rowIdx >= len) state.rowIdx = len - 1;
    return entry;
  }

  function envelopeSummaryText(env) {
    if (!env || typeof env !== 'object') return '';
    const pick = (k) => env[k] !== undefined ? `${k}=${stringifyLosslessMqJson(env[k], { compact: true })}` : null;
    const keys = isForward()
      ? ['message_type', 'storage_mode', 'object_count', 'message_id']
      : ['type', 'latnId', 'sendDate'];
    return keys.map(pick).filter(Boolean).join(' · ') || `${Object.keys(env).filter((k) => k !== 'storage_rs').length} 个字段`;
  }

  function refreshRowTabLabels() {
    const entry = activeTableEntry();
    if (!rowTabsEl || !entry?.rows) return;
    Array.from(rowTabsEl.options).forEach((option, idx) => {
      if (entry.rows[idx] !== undefined) option.textContent = rowChipLabel(entry.rows[idx], idx);
    });
  }

  function refreshPreview({ immediate = true } = {}) {
    const run = () => {
      const env = envelope();
      const format = detectDocumentFormat(env);
      const formatText = format === 'internal-forward' ? '内部转发' : format === 'crm-raw' ? 'CRM 原包' : '自定义 JSON';
      const entries = getStorageEntries(env);
      const totalRows = countTotalRows(env);
      const output = stringifyLosslessMqJson(state.doc, { compact: state.compact });
      state.currentOutput = output;

      if (previewCodeEl) previewCodeEl.textContent = output;
      if (previewMetaEl) {
        const size = `${entries.length} 表 · ${totalRows} 行`;
        const shape = Array.isArray(state.doc) ? `${state.doc.length} 条消息` : '单对象';
        previewMetaEl.replaceChildren(el('span', { class: 'mq-format-label', text: formatText }),
          el('span', { text: `${shape} · ${size} · ${output.length.toLocaleString('zh-CN')} 字符` }));
        if (state.preservedBigIntCount) previewMetaEl.append(el('span', { class: 'mq-precision-note', text: `长整数保真 ${state.preservedBigIntCount} 个` }));
      }

      if (preflightEl) {
        const issues = validateMqDocument(state.doc, { duplicateKeys: state.duplicateKeys });
        if (!issues.length) {
          preflightDetails = null;
          preflightEl.replaceChildren(el('span', { class: 'mq-preflight-ok', text: '离线预检通过',
            title: '未发现常见结构、重复键或时间格式问题，不代表服务端校验。' }));
        } else {
          const wasOpen = preflightDetails?.open ?? false;
          const previousFocus = preflightDetails?.querySelector('summary') === document.activeElement;
          preflightDetails = el('details', { class: 'mq-preflight-details', open: wasOpen },
            el('summary', { text: `离线预检 · ${issues.length} 项提示` }),
            el('p', { class: 'query-help', text: '仅作参考；仍可复制，用于测试异常报文。' }),
            el('ul', { class: 'mq-preflight-list' }, ...issues.map(item =>
              el('li', { class: `mq-issue mq-issue--${item.severity}` },
                el('code', { class: 'mq-issue-code', text: item.code }), el('span', { text: item.message })))));
          preflightEl.replaceChildren(preflightDetails);
          if (previousFocus) preflightDetails.querySelector('summary').focus({ preventScroll: true });
        }
      }
      refreshRowTabLabels();
      if (copyStateEl) setText(copyStateEl, '');
    };
    if (lastPreviewTimer) { clearTimeout(lastPreviewTimer); lastPreviewTimer = null; }
    if (immediate) run();
    else lastPreviewTimer = setTimeout(run, 60);
  }

  function buildFieldCard(target, key, meta, { compact = false, removable = true, nonNull = false, fieldType, onStructuralChange = renderEditor, onValueCommit } = {}) {
    const value = target[key];
    const storedType = valueTypeOf(value);
    const pending = value === undefined || (nonNull && value === null);
    const isCustom = freeText.get(target)?.has(key);
    const type = fieldType || (storedType === 'number' ? 'number' : getMqValueInputType(value)) || 'string';
    const typeName = MQ_FIELD_TYPE_LABELS[type];
    const typeMismatch = value != null && !matchesMqFieldType(value, type);
    const options = (meta?.options || []).filter(option => option.value === null ? !nonNull : matchesMqFieldType(option.value, type));
    const errorEl = el('span', { class: 'mq-field-error', role: 'alert',
      text: typeMismatch ? `原值类型与此字段不一致，编辑时按${typeName}录入` : '' });
    const actions = [];

    let inputNode;
    const matchedOption = isCustom ? null : options.find(option => optionMatches(option, value));
    const showPresetControl = matchedOption || (meta?.showKnownValues && options.length && !isCustom);
    const presetOptions = () => options.map((option, index) => el('option', {
      value: String(index), text: option.label, selected: option === matchedOption,
    }));
    const applyPreset = (index) => {
      const option = options[index];
      if (!option) return;
      freeText.get(target)?.delete(key);
      target[key] = option.value;
      onStructuralChange();
    };

    if (showPresetControl) {
      inputNode = el('select', {
        class: 'wb-field mq-mono', 'aria-label': `${key} 值`,
        on: {
          change: () => {
            if (inputNode.value === '__custom__') {
              if (!freeText.has(target)) freeText.set(target, new Set());
              freeText.get(target).add(key);
              onStructuralChange();
              return;
            }
            applyPreset(inputNode.value);
          },
        },
      },
      !matchedOption ? el('option', { value: '', disabled: true, selected: true,
        text: pending ? (nonNull ? '待填写（必填）· 选择已知值' : '待填写 · 选择已知值') : `当前值：${valueToInputText(value) || storedType}` }) : null,
      ...presetOptions(),
      el('option', { value: '__custom__', text: '自定义文本…' }));
    } else if (type === 'null' || (value === null && !pending && !isCustom)) {
      inputNode = el('input', { class: 'wb-field mq-mono', value: 'null', disabled: true, 'aria-label': `${key} 值` });
      if (fieldType) actions.push(el('button', {
        class: 'wb-button ghost mq-mini-btn', type: 'button', text: '设值',
        on: {
          click: () => {
            if (!freeText.has(target)) freeText.set(target, new Set());
            freeText.get(target).add(key);
            onStructuralChange();
          },
        },
      }));
    } else if (type === 'boolean') {
      inputNode = el('select', {
        class: 'wb-field mq-mono', 'aria-label': `${key} 值`,
        on: {
          change: () => {
            target[key] = inputNode.value === 'true';
            inputNode.removeAttribute('aria-invalid');
            setText(errorEl, '');
            refreshPreview();
          },
        },
      },
      typeof value !== 'boolean' ? el('option', { value: '', disabled: true, selected: true, text: '选择布尔值…' }) : null,
      el('option', { value: 'true', text: 'true', selected: value === true }),
      el('option', { value: 'false', text: 'false', selected: value === false }));
    } else {
      inputNode = el('input', {
        class: 'wb-field mq-mono',
        type: 'text',
        inputmode: type === 'integer' ? 'numeric' : type === 'number' ? 'decimal' : 'text',
        value: valueToInputText(value),
        placeholder: pending ? (nonNull ? '待填写（必填）' : '待填写') : meta?.placeholder || (type === 'string' ? '空字符串 ""' : ''),
        spellcheck: false,
        autocomplete: 'off',
        'aria-label': `${key} 值`,
        on: {
          ...(onValueCommit ? { change: onValueCommit } : {}),
          input: () => {
            try {
              const parsed = parseTypedInput(inputNode.value, type);
              if (nonNull && parsed === null) throw new Error('此字段需要填写实际值');
              target[key] = parsed;
              inputNode.removeAttribute('aria-invalid');
              setText(errorEl, '');
              refreshPreview({ immediate: false });
            } catch (error) {
              inputNode.setAttribute('aria-invalid', 'true');
              setText(errorEl, error.message);
            }
          },
        },
      });
    }

    if (key === 'object_count') envelopeCountInput = inputNode;

    const customPresets = options.length && !showPresetControl ? el('select', {
      class: 'wb-field mq-mono', 'aria-label': `${key} 已知值`,
      on: { change: (event) => applyPreset(event.target.value) },
    }, el('option', { value: '', text: '选择已知值…', disabled: true, selected: true }), ...presetOptions()) : null;

    if (typeMismatch) inputNode.setAttribute('aria-invalid', 'true');

    if (fieldType && !nonNull && storedType !== 'null' && value !== undefined) {
      actions.push(el('button', {
        class: 'wb-button ghost mq-mini-btn', type: 'button', text: '置 null',
        title: '清空为 null，不改变字段的录入类型',
        on: { click: () => { freeText.get(target)?.delete(key); target[key] = null; onStructuralChange(); } },
      }));
    }

    if (meta?.kind === 'time14') {
      const applyShift = (seconds) => {
        const base = typeof target[key] === 'string' ? target[key] : nowTimestamp14();
        const shifted = shiftTimestamp14(base, seconds);
        if (!shifted) {
          setText(errorEl, '需先填入有效 14 位时间串再增减秒数');
          return;
        }
        target[key] = shifted;
        onStructuralChange();
      };
      actions.push(
        el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '−1s', title: '减 1 秒（测较旧事件 TM-03）', on: { click: () => applyShift(-1) } }),
        el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '+1s', title: '加 1 秒（测较新事件 TM-01）', on: { click: () => applyShift(1) } }),
        el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '现在', title: '设为当前 UTC+8 14 位时间', on: { click: () => { target[key] = nowTimestamp14(); onStructuralChange(); } } }),
      );
    } else if (meta?.kind === 'hisId') {
      actions.push(
        el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '0(当前)', on: { click: () => { target[key] = 0; onStructuralChange(); } } }),
        el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '生成历史', on: { click: () => { target[key] = generateHistoryId(); onStructuralChange(); } } }),
      );
    } else if (meta?.kind === 'serial') {
      actions.push(el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '生成', on: { click: () => { target[key] = generateSerialId(); onStructuralChange(); } } }));
    } else if (meta?.kind === 'msgid') {
      actions.push(el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '生成', on: { click: () => { target[key] = generateMessageId(meta.prefix || 'TEST'); onStructuralChange(); } } }));
    } else if (meta?.kind === 'count') {
      actions.push(el('button', { class: 'wb-button ghost mq-mini-btn', type: 'button', text: '同步行数', on: { click: () => { target[key] = countTotalRows(envelope()); onStructuralChange(); } } }));
    }

    if (removable) {
      actions.push(el('button', {
        class: 'wb-button ghost mq-mini-btn mq-remove-btn', type: 'button', text: '移除',
        title: `删除字段 ${key}（可用于缺字段测试 MQ-02/04）`,
        on: { click: () => { delete target[key]; onStructuralChange(); } },
      }));
    }

    const settings = popover(`${key} 字段选项`, [
      el('div', { class: 'mq-popover-label' }, el('span', { text: 'JSON 类型（固定）' }),
        el('span', { 'aria-label': `${key} 字段类型`, text: typeName })),
      customPresets,
      meta?.hint ? el('span', { class: 'mq-field-hint', text: meta.hint }) : null,
      el('div', { class: 'mq-popover-actions' }, ...actions),
    ], { text: '⋯' });

    return el('div', { class: `mq-field-item${compact ? ' mq-field-item--extra' : ''}` },
      el('div', { class: 'mq-field-head' },
        meta?.label && meta.label !== key ? el('span', { class: 'mq-field-label', text: meta.label }) : null,
        el('code', { class: 'mq-field-key', text: key, title: key }),
      ),
      el('div', { class: 'mq-field-control' }, inputNode, settings),
      errorEl,
    );
  }

  function buildAddFieldBar(target, label, onAdded) {
    const nameInput = el('input', { class: 'wb-field mq-mono', placeholder: '输入新字段名（如 EXTRA_TEST_COL）', autocomplete: 'off', spellcheck: false, 'aria-label': label });
    const err = el('span', { class: 'mq-field-error', role: 'alert' });
    const add = () => {
      const key = nameInput.value.trim();
      if (!key) { setText(err, '请输入字段名'); return; }
      if (Object.hasOwn(target, key)) { setText(err, `字段 ${key} 已存在`); return; }
      Object.defineProperty(target, key, { value: undefined, enumerable: true, configurable: true, writable: true });
      nameInput.value = '';
      setText(err, '');
      onAdded();
    };
    nameInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } });
    return el('div', { class: 'mq-add-field' },
      nameInput,
      el('button', { class: 'wb-button', type: 'button', text: '新增字段', on: { click: add } }),
      err,
    );
  }

  function buildEnvelopeSection(env) {
    const group = el('section', { class: 'mq-section', 'aria-label': '消息头字段' });
    const nonNullFields = getMqNonNullEnvelopeFields(env);
    const buildHeaderField = (key, compact = false) => buildFieldCard(env, key, ENVELOPE_FIELD_META[key] || null, {
      compact, nonNull: nonNullFields.includes(key.toLowerCase()), fieldType: getMqEnvelopeFieldType(key),
    });
    envelopeCountInput = null;
    const keys = Object.keys(env).filter((k) => k !== 'storage_rs');
    const primaryKeys = keys
      .filter((k) => ENVELOPE_FIELD_META[k]?.primary)
      .sort((a, b) => (ENVELOPE_FIELD_META[a]?.order ?? 99) - (ENVELOPE_FIELD_META[b]?.order ?? 99));
    const extraKeys = keys.filter((k) => !ENVELOPE_FIELD_META[k]?.primary);
    const extraDetails = el('details', { class: 'mq-fold', open: state.envelopeExtraOpen },
      el('summary', { text: `其他消息头字段 · ${extraKeys.length}` }),
      el('div', { class: 'mq-field-grid mq-fold-body' },
        ...extraKeys.map(k => buildHeaderField(k, true))),
      buildAddFieldBar(env, '新增外层字段名', () => { state.envelopeExtraOpen = true; renderEditor(); }),
    );
    extraDetails.addEventListener('toggle', () => { if (extraDetails.isConnected) state.envelopeExtraOpen = extraDetails.open; });
    group.append(el('h2', { class: 'mq-section-title', text: '外层消息头' }),
      el('p', { class: 'mq-section-caption mq-mono', text: envelopeSummaryText(env) }),
      primaryKeys.length ? el('div', { class: 'mq-field-grid' }, ...primaryKeys.map(k => buildHeaderField(k)))
        : el('p', { class: 'query-help', text: '未识别到预设字段。可在下方展开其他消息头字段。' }),
      extraDetails);
    return group;
  }

  function buildExceptionsSection(env) {
    const forward = isForward();
    const anomalyControls = [];
    if (forward) {
      const nonRs = env.storage_mode !== 'RS';
      anomalyControls.push(el('button', {
        class: `wb-button ghost mq-mini-btn${nonRs ? ' active' : ''}`, type: 'button',
        text: nonRs ? '恢复 RS' : 'ERR-01 非 RS',
        on: {
          click: () => {
            if (env.storage_mode !== 'RS') env.storage_mode = state.stashedStorageMode ?? 'RS';
            else { state.stashedStorageMode = env.storage_mode; env.storage_mode = 'HDFS'; }
            renderEditor();
          },
        },
      }));
    }
    const missingRs = !Object.hasOwn(env, 'storage_rs');
    const invalidRs = Object.hasOwn(env, 'storage_rs') && !Array.isArray(env.storage_rs);
    anomalyControls.push(
      el('button', {
        class: `wb-button ghost mq-mini-btn${missingRs ? ' active' : ''}`, type: 'button',
        text: missingRs ? '恢复 storage_rs' : 'ERR-02 删 storage_rs',
        on: {
          click: () => {
            if (!Object.hasOwn(env, 'storage_rs')) {
              env.storage_rs = state.stashedStorageRs ? cloneMqValue(state.stashedStorageRs) : [];
            } else {
              if (Array.isArray(env.storage_rs)) state.stashedStorageRs = cloneMqValue(env.storage_rs);
              delete env.storage_rs;
            }
            renderEditor();
          },
        },
      }),
      el('button', {
        class: `wb-button ghost mq-mini-btn${invalidRs ? ' active' : ''}`, type: 'button',
        text: invalidRs ? '恢复数组' : 'ERR-03 非法结构',
        on: {
          click: () => {
            if (Object.hasOwn(env, 'storage_rs') && !Array.isArray(env.storage_rs)) {
              env.storage_rs = state.stashedStorageRs ? cloneMqValue(state.stashedStorageRs) : [];
            } else {
              if (Array.isArray(env.storage_rs)) state.stashedStorageRs = cloneMqValue(env.storage_rs);
              env.storage_rs = 'INVALID_STORAGE_RS';
            }
            renderEditor();
          },
        },
      }),
      el('button', {
        class: 'wb-button ghost mq-mini-btn', type: 'button',
        text: Array.isArray(state.doc) ? '顶层：数组 [ ]' : '顶层：对象 { }',
        title: '在顶层单元素数组 [...] 与单个对象 {...} 间切换',
        on: {
          click: () => {
            state.doc = Array.isArray(state.doc) ? state.doc[0] : [state.doc];
            renderEditor();
          },
        },
      }),
    );

    return el('section', { class: 'mq-section', 'aria-label': '异常测试操作' },
      el('h2', { class: 'mq-section-title', text: '构造异常报文' }),
      el('p', { class: 'mq-section-caption', text: '只修改当前草稿，不投递消息。再次点击已启用的异常可恢复。' }),
      el('div', { class: 'mq-inline-actions mq-anomaly-bar' }, ...anomalyControls),
    );
  }

  function buildStorageSection(env) {
    if (!Object.hasOwn(env, 'storage_rs')) {
      return el('section', { class: 'mq-section' },
        el('h2', { class: 'mq-section-title', text: '数据体 storage_rs' }),
        el('p', { class: 'query-help', text: '当前已移除 storage_rs（ERR-02 异常态）。请前往「异常测试」恢复 storage_rs。' }),
      );
    }
    if (!Array.isArray(env.storage_rs)) {
      return el('section', { class: 'mq-section' },
        el('h2', { class: 'mq-section-title', text: '数据体 storage_rs' }),
        buildFieldCard(env, 'storage_rs', { label: '非法 storage_rs 值', hint: 'ERR-03：当前为非数组结构；可在「异常测试」恢复数组' }, { removable: true }),
      );
    }

    const forward = isForward();
    const entries = getStorageEntries(env);
    const currentEntry = activeTableEntry();

    const syncObjectCountIfPresent = () => {
      if (forward && typeof env.object_count === 'number') {
        env.object_count = countTotalRows(env);
        if (envelopeCountInput) envelopeCountInput.value = String(env.object_count);
      }
    };

    const presetSelect = el('select', { class: 'wb-field mq-table-select', 'aria-label': '选择要添加的档案表预设' },
      ...MQ_TABLE_PRESETS.map((preset) => {
        const tableName = forward ? preset.billTable : preset.crmTable;
        return el('option', { value: tableName, text: `${tableName} · ${preset.label}（${preset.caseHint}）` });
      }),
      el('option', { value: '__custom__', text: '自定义表名…' }),
    );
    const customTableInput = el('input', { class: 'wb-field mq-mono mq-custom-table hidden', placeholder: '输入表名', autocomplete: 'off', spellcheck: false, 'aria-label': '自定义表名' });
    presetSelect.addEventListener('change', () => {
      customTableInput.classList.toggle('hidden', presetSelect.value !== '__custom__');
      if (presetSelect.value === '__custom__') customTableInput.focus();
    });

    const addTable = () => {
      const name = presetSelect.value === '__custom__' ? customTableInput.value.trim() : presetSelect.value;
      if (!name) { toast('请输入表名', 'err'); return; }
      const existingIndex = entries.findIndex((item) => item.tableName === name);
      if (existingIndex !== -1) {
        state.tableIdx = existingIndex;
        toast(`表 ${name} 已存在，已切换过去`, 'info');
        renderEditor();
        return;
      }
      env.storage_rs.push({ [name]: [createPresetRow(name, forward)] });
      state.tableIdx = getStorageEntries(env).length - 1;
      state.rowIdx = 0;
      syncObjectCountIfPresent();
      renderEditor();
    };

    const tablePicker = el('select', {
      class: 'wb-field mq-mono', 'aria-label': '选择档案表', disabled: !entries.length,
      on: { change: () => { state.tableIdx = Number(tablePicker.value); state.rowIdx = 0; renderEditor(); } },
    }, ...(entries.length ? entries.map((entry, idx) => el('option', {
      value: String(idx), text: `${entry.tableName} · ${entry.rows ? entry.rows.length + ' 行' : '非数组'}`, selected: idx === state.tableIdx,
    })) : [el('option', { text: '暂无档案表' })]));

    const bodyNodes = [
      el('div', { class: 'mq-record-controls' },
        el('label', { class: 'mq-control-field' }, el('span', { text: '档案表' }), tablePicker),
        popover('新增档案表', [el('div', { class: 'mq-table-add-bar' }, presetSelect, customTableInput,
          el('button', { class: 'wb-button primary', type: 'button', text: '新增表', on: { click: addTable } }))], { text: '＋ 表' }),
      ),
      !entries.length ? el('p', { class: 'mq-empty-note', text: '还没有档案表。用「＋ 表」选择一个预设或输入表名。' }) : null,
    ];

    if (currentEntry) {
      if (!currentEntry.rows) {
        bodyNodes.push(buildFieldCard(currentEntry.container, currentEntry.tableName, { label: `表 ${currentEntry.tableName}（非数组）`, hint: 'ERR-03：该表当前不是行数组' }, { removable: true }));
      } else {
        const rows = currentEntry.rows;
        const idx = state.rowIdx;
        const currentRow = rows[idx];

        rowTabsEl = el('select', {
          class: 'wb-field mq-mono', 'aria-label': '选择数据行', disabled: !rows.length,
          on: { change: () => { state.rowIdx = Number(rowTabsEl.value); renderEditor(); } },
        }, ...(rows.length ? rows.map((r, rIdx) => el('option', { value: String(rIdx), text: rowChipLabel(r, rIdx), selected: rIdx === idx }))
          : [el('option', { text: '暂无数据行' })]));
        const addRow = el('button', { class: 'wb-button ghost', type: 'button', text: '＋ 行', 'aria-label': '新增行',
          on: { click: () => { rows.push(createPresetRow(currentEntry.tableName, forward)); state.rowIdx = rows.length - 1; syncObjectCountIfPresent(); renderEditor(); } },
        });
        const rowActions = [
            el('button', {
              class: 'wb-button ghost mq-mini-btn', type: 'button', text: '复制行', disabled: !currentRow,
              on: {
                click: () => {
                  rows.splice(idx + 1, 0, cloneMqValue(currentRow));
                  state.rowIdx = idx + 1;
                  syncObjectCountIfPresent();
                  renderEditor();
                },
              },
            }),
            el('button', {
              class: 'wb-button ghost mq-mini-btn', type: 'button', text: '同步身份到同表', disabled: rows.length < 2,
              title: '将当前行的实例 ID、规格 ID、客户 ID、区号与分片同步到本表其他行（PK-03）',
              on: {
                click: () => {
                  const count = syncIdentityToTable(rows, idx);
                  renderEditor();
                  toast(`已将当前行身份与路由字段同步到其余 ${count} 行`, 'ok');
                },
              },
            }),
            el('button', {
              class: 'wb-button ghost mq-mini-btn', type: 'button', text: '上移', disabled: idx <= 0,
              title: '交换数组顺序（RC-08）',
              on: { click: () => { [rows[idx - 1], rows[idx]] = [rows[idx], rows[idx - 1]]; state.rowIdx = idx - 1; renderEditor(); } },
            }),
            el('button', {
              class: 'wb-button ghost mq-mini-btn', type: 'button', text: '下移', disabled: idx >= rows.length - 1,
              title: '交换数组顺序（RC-08）',
              on: { click: () => { [rows[idx + 1], rows[idx]] = [rows[idx], rows[idx + 1]]; state.rowIdx = idx + 1; renderEditor(); } },
            }),
            el('button', {
              class: 'wb-button ghost mq-mini-btn mq-remove-btn', type: 'button', text: '删行', disabled: !rows.length,
              on: {
                click: () => {
                  rows.splice(idx, 1);
                  state.rowIdx = Math.max(0, idx - 1);
                  syncObjectCountIfPresent();
                  renderEditor();
                },
              },
            }),
            el('button', {
              class: 'wb-button ghost mq-mini-btn mq-remove-btn', type: 'button', text: '删表',
              on: {
                click: () => {
                  delete currentEntry.container[currentEntry.tableName];
                  if (!Object.keys(currentEntry.container).length) env.storage_rs.splice(currentEntry.entryIndex, 1);
                  state.tableIdx = Math.max(0, state.tableIdx - 1);
                  state.rowIdx = 0;
                  syncObjectCountIfPresent();
                  renderEditor();
                },
              },
            }),
        ];
        bodyNodes[0].append(el('label', { class: 'mq-control-field' }, el('span', { text: '数据行' }), rowTabsEl),
          el('div', { class: 'mq-inline-actions mq-record-actions' }, addRow, popover('表与行操作', rowActions, { text: '更多' })));


        if (!currentRow || typeof currentRow !== 'object' || Array.isArray(currentRow)) {
          bodyNodes.push(el('p', { class: 'query-help', text: '当前表暂无数据行，可点击「＋ 行」。' }));
        } else {
          const allKeys = Object.keys(currentRow);
          const grouped = new Map(MQ_GROUPS.map((g) => [g.id, []]));
          const otherFields = [];
          const format = detectDocumentFormat(env);
          const nonNullFields = getMqNonNullRowFields(currentEntry.tableName, format);
          const table = currentEntry.tableName.toLowerCase();
          const actTypeOptions = state.importedActTypes.get(table);
          const getMeta = key => getRowFieldMeta(key, table, actTypeOptions, { format, row: currentRow, regionOptions: state.regionOptions.get(table) });
          const rendered = new Map();
          const buildRowField = ({ key, meta }, compact = false) => {
            const column = key.toLowerCase();
            const node = buildFieldCard(currentRow, key, meta, {
              compact, nonNull: nonNullFields.includes(column), fieldType: getMqRowFieldType(table, key, format),
              onValueCommit: column === 'area_code' && format === 'crm-raw' ? () => {
                const previous = rendered.get('lan_id');
                if (!previous || freeText.get(currentRow)?.has(previous.key)) return;
                const filled = fillMissingMqLanId(currentRow, state.lanDefaults);
                if (!filled) return;
                previous.node.replaceWith(buildRowField({ key: filled, meta: getMeta(filled) }));
                refreshPreview();
              } : undefined,
            });
            rendered.set(column, { key, node });
            return node;
          };
          for (const key of allKeys) {
            const meta = getMeta(key);
            if (meta && grouped.has(meta.group)) grouped.get(meta.group).push({ key, meta });
            else otherFields.push({ key, meta });
          }

          const groups = MQ_GROUPS.filter(group => grouped.get(group.id).length);
          const fieldOptions = [...groups.map(group => ({ ...group, total: grouped.get(group.id).length })),
            { id: 'other', title: '其他字段', total: otherFields.length }];
          if (!fieldOptions.some(option => option.id === state.fieldGroup)) state.fieldGroup = fieldOptions[0].id;
          const picker = el('div', { class: 'mq-field-groups', role: 'group', 'aria-label': '字段分组' },
            ...fieldOptions.map(group => el('button', {
              class: 'mq-segment', type: 'button', 'aria-pressed': String(group.id === state.fieldGroup),
              dataset: { mqGroup: group.id }, title: group.hint || group.title,
              on: { click: () => { state.fieldGroup = group.id; renderEditor(); $('[data-mq-group="' + group.id + '"]', root)?.focus({ preventScroll: true }); } },
            }, el('span', { text: group.title }), el('span', { class: 'mq-small-count', text: group.total }))));
          bodyNodes.push(picker);
          if (state.fieldGroup === 'other') {
            const extraListEl = el('div', { class: 'mq-field-grid' });
            const drawExtra = () => {
              const keyword = state.extraFilter.trim().toLowerCase();
              const matched = keyword ? otherFields.filter(({ key, meta }) =>
                key.toLowerCase().includes(keyword) || meta?.label?.toLowerCase().includes(keyword)) : otherFields;
              extraListEl.replaceChildren(...(matched.length ? matched.map(field => buildRowField(field, true))
                : [el('p', { class: 'mq-empty-note', text: otherFields.length ? '没有匹配的字段。' : '当前没有其他字段。' })]));
            };
            const searchInput = el('input', {
              class: 'wb-field mq-extra-search', type: 'search', value: state.extraFilter,
              placeholder: '按中文名或字段名筛选', 'aria-label': '筛选剩余字段', autocomplete: 'off',
              on: { input: () => { state.extraFilter = searchInput.value; drawExtra(); } },
            });
            const addExtra = popover('新增行字段', [buildAddFieldBar(currentRow, '新增行字段名', () => {
              state.extraFilter = ''; renderEditor();
            })], { text: '＋ 字段' });
            bodyNodes.push(el('div', { class: 'mq-extra-tools' }, otherFields.length ? searchInput : null, addExtra), extraListEl);
            drawExtra();
          } else {
            const fields = grouped.get(state.fieldGroup);
            if (state.fieldGroup === 'action') {
              bodyNodes.push(el('div', { class: 'mq-row-context' },
                el('span', { text: '每行独立选择操作类型和当前／历史履历。' }),
                el('button', { class: 'wb-button ghost', type: 'button', text: '派生历史行',
                  title: '复制当前行并生成历史履历 ID 和 INSERT 操作', on: { click: () => {
                    rows.splice(idx + 1, 0, cloneAsHistoryRow(currentRow, forward));
                    state.rowIdx = idx + 1;
                    syncObjectCountIfPresent();
                    renderEditor();
                    toast('已派生历史 INSERT 行，请核对履历时间', 'ok');
                  } } })));
            }
            bodyNodes.push(el('div', { class: 'mq-field-grid' }, ...fields.map(field => buildRowField(field))));
          }
        }
      }
    }

    return el('section', { class: 'mq-section', 'aria-label': '档案表与行记录' }, ...bodyNodes);
  }

  function renderEditor() {
    const editorCol = $('#mqEditorContent');
    if (!editorCol) return;
    const env = envelope();
    rowTabsEl = null;
    envelopeCountInput = null;
    const focusLabel = editorCol.contains(document.activeElement) && document.activeElement.getAttribute('aria-label');
    editorNav.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.section === state.editorView)));
    if (!env || typeof env !== 'object' || Array.isArray(env)) {
      editorCol.replaceChildren(el('p', { class: 'mq-empty-note', text: '当前消息首元素不是对象。请重新导入，或选择预设模板。' }));
    } else {
      editorCol.replaceChildren(state.editorView === 'header' ? buildEnvelopeSection(env)
        : state.editorView === 'exceptions' ? buildExceptionsSection(env) : buildStorageSection(env));
    }
    if (focusLabel) [...editorCol.querySelectorAll('[aria-label]')].find(node => node.getAttribute('aria-label') === focusLabel && node.matches('button, input, select'))?.focus({ preventScroll: true });
    refreshPreview();
  }

  function loadTemplate(id, { doc, archive } = {}) {
    const preset = MQ_TEMPLATES.find((item) => item.id === id) || MQ_TEMPLATES[0];
    state.templateId = preset.id;
    state.doc = doc || createTemplateDocument(preset.id);
    state.importedActTypes.clear();
    state.lanDefaults = archive?.lanDefaults || getMqLanDefaults();
    state.regionOptions = archive ? getMqRegionOptions(envelope()) : new Map();
    state.tableIdx = 0;
    state.rowIdx = 0;
    state.editorView = 'records'; state.fieldGroup = ''; state.extraFilter = '';
    state.duplicateKeys = [];
    state.preservedBigIntCount = 0;
    state.stashedStorageRs = null;
    state.stashedStorageMode = null;
    const select = $('#mqTemplateSelect');
    if (select) select.value = preset.id;
    importedOption.hidden = true;
    setMobileView('editor');
    setText($('#mqSourceSummary'), archive ? `已载入实例 ${archive.productInstanceId}${archive.partial ? '（查询部分完成）' : ''}` : '模板说明与参考 Topic');
    setText($('#mqTemplateTopic'), `Topic：${preset.topic}`);
    setText($('#mqTemplateSummary'), archive ? `档案来源：${archive.sourceLabel}。 ${preset.summary}` : preset.summary);
    renderEditor();
  }

  function applyImportedText(rawText, label = '已导入 JSON') {
    const result = parseLosslessMqJson(rawText);
    state.doc = result.value;
    state.importedActTypes = getImportedActTypes(envelope());
    state.lanDefaults = getMqLanDefaults();
    state.regionOptions = getMqRegionOptions(envelope());
    importedOption.hidden = false;
    importedOption.textContent = label;
    templateSelect.value = '__imported__';
    setMobileView('editor');
    state.tableIdx = 0;
    state.rowIdx = 0;
    state.editorView = 'records'; state.fieldGroup = ''; state.extraFilter = '';
    state.duplicateKeys = result.duplicateKeys;
    state.preservedBigIntCount = result.preservedBigIntCount;
    state.stashedStorageRs = null;
    state.stashedStorageMode = null;
    const format = detectDocumentFormat(envelope());
    const topicHint = format === 'internal-forward' ? '旧转发格式（仅保留原字段）'
      : envelope()?.type === null ? 'crm_to_bill_batch_topic（按 type=null 推断）'
        : 'crm_to_bill_incre_topic（按外层 type 推断）';
    setText($('#mqSourceSummary'), '模板说明与参考 Topic');
    setText($('#mqTemplateTopic'), `来源：${label} · 参考 Topic：${topicHint}`);
    setText($('#mqTemplateSummary'), result.strippedLogWrapper ? '已自动剥离日志中的「内容[...]」外壳；未改动未知字段及原始类型。' : '已按原始层级与类型载入；仅在当前浏览器内存中编辑，不写入本地存储。');
    renderEditor();
    const extras = [];
    if (result.strippedLogWrapper) extras.push('已剥离日志外壳');
    if (result.preservedBigIntCount) extras.push(`保真 ${result.preservedBigIntCount} 个长整数`);
    if (result.duplicateKeys.length) extras.push(`发现 ${result.duplicateKeys.length} 处重复键`);
    toast(`${label}已载入${extras.length ? `（${extras.join('，')}）` : ''}`, result.duplicateKeys.length ? 'info' : 'ok');
  }

  // 构建静态外壳
  const importedOption = el('option', { value: '__imported__', hidden: true, disabled: true });
  const templateSelect = el('select', {
    id: 'mqTemplateSelect', class: 'wb-field mq-template-select',
    'aria-label': '选择 MQ 档案模板',
    on: { change: () => loadTemplate(templateSelect.value) },
  }, ...MQ_TEMPLATES.map((tpl) => el('option', { value: tpl.id, text: tpl.name })), importedOption);

  const fileInput = el('input', {
    id: 'mqFileInput', type: 'file', accept: '.json,.txt,.log', hidden: true,
    on: {
      change: async () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) return;
        if (file.size > 4 * 1024 * 1024) { toast('文件超过 4 MiB，请截取单条 MQ 消息后再导入', 'err'); return; }
        try {
          applyImportedText(await file.text(), file.name);
        } catch (error) {
          toast(error.message, 'err');
        }
      },
    },
  });

  const btnFormatPretty = el('button', {
    class: 'wb-button mq-mini-btn primary', type: 'button', text: '格式化', 'aria-pressed': 'true',
    on: {
      click: () => {
        state.compact = false;
        btnFormatPretty.classList.add('primary'); btnFormatPretty.setAttribute('aria-pressed', 'true');
        btnFormatCompact.classList.remove('primary'); btnFormatCompact.setAttribute('aria-pressed', 'false');
        refreshPreview();
      },
    },
  });
  const btnFormatCompact = el('button', {
    class: 'wb-button mq-mini-btn', type: 'button', text: '单行压缩', 'aria-pressed': 'false',
    on: {
      click: () => {
        state.compact = true;
        btnFormatCompact.classList.add('primary'); btnFormatCompact.setAttribute('aria-pressed', 'true');
        btnFormatPretty.classList.remove('primary'); btnFormatPretty.setAttribute('aria-pressed', 'false');
        refreshPreview();
      },
    },
  });

  copyStateEl = el('span', { id: 'mqCopyState', class: 'wb-status', role: 'status', 'aria-live': 'polite' });
  previewMetaEl = el('div', { id: 'mqPreviewMeta', class: 'mq-preview-meta' });
  preflightEl = el('div', { id: 'mqPreflight', class: 'mq-preflight', 'aria-live': 'polite' });
  previewCodeEl = el('pre', { id: 'mqPreviewText', class: 'preview-text mq-preview-code', tabindex: '0', 'aria-label': '完整 MQ 消息 JSON 输出' });

  const copyOutput = async () => {
    if (lastPreviewTimer) refreshPreview();
    try {
      await navigator.clipboard.writeText(state.currentOutput || '');
      setText(copyStateEl, `已复制 ${state.currentOutput.length.toLocaleString('zh-CN')} 字符`);
      toast('完整 MQ 消息已复制', 'ok');
    } catch (_) {
      setText(copyStateEl, '复制失败，请手动选中预览文本');
      toast('复制失败，请手动选择复制', 'err');
    }
  };

  const downloadOutput = () => {
    if (lastPreviewTimer) refreshPreview();
    const blob = new Blob([state.currentOutput || ''], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `mq-${state.templateId}-${nowTimestamp14()}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const openArchiveQuery = initArchiveQuery({
    openDialog, closeDialog, fetchInstanceArchive, getArchiveSource,
    applyDocument: (id, doc, archive) => {
      loadTemplate(id, { doc, archive });
      toast(`已带入 ${countTotalRows(getEnvelope(doc))} 行档案，可继续编辑`, 'ok');
    },
  });
  const mqSender = initMqSender({ openDialog, openConnections, toast, getMqPanelStatus, applyMqPanelStatus });
  function defaultTopicForDocument() {
    const preset = MQ_TEMPLATES.find((item) => item.id === state.templateId);
    if (preset) return preset.topic;
    return envelope()?.type === null ? 'crm_to_bill_batch_topic' : 'crm_to_bill_incre_topic';
  }
  function openSendDialog() {
    refreshPreview({ immediate: true });
    const env = envelope();
    const format = detectDocumentFormat(env);
    const formatText = format === 'internal-forward' ? '内部转发' : format === 'crm-raw' ? 'CRM 原包' : '自定义 JSON';
    const entries = getStorageEntries(env);
    const issues = validateMqDocument(state.doc, { duplicateKeys: state.duplicateKeys });
    mqSender.open({
      topic: defaultTopicForDocument(),
      body: state.currentOutput,
      summary: `${formatText} · ${entries.length} 表 · ${countTotalRows(env)} 行`,
      issues,
    });
  }
  const archiveButton = el('button', { class: 'wb-button', type: 'button', text: '查询档案',
    on: { click: () => openArchiveQuery(state.templateId) } });
  const importButton = el('button', {
    id: 'btnMqImport', class: 'wb-button', type: 'button', text: '粘贴 JSON',
    on: { click: () => {
      const area = $('#mqImportText');
      if (area) area.value = '';
      setText($('#mqImportError'), '');
      openDialog('mqImportDialog', area);
    } },
  });
  const copyButton = el('button', { id: 'btnMqCopy', class: 'wb-button', type: 'button', text: '复制 JSON',
    title: '复制完整 MQ 消息 JSON', on: { click: copyOutput } });
  const sendButton = el('button', { id: 'btnMqSend', class: 'wb-button primary', type: 'button', text: '发送 MQ',
    title: '打开确认窗口并经 MQ 集群面板投递当前 JSON', on: { click: openSendDialog } });
  const sourceOptions = popover('报文来源选项', [
    el('button', { id: 'btnMqOpenFile', class: 'wb-button', type: 'button', text: '打开文件', on: { click: () => fileInput.click() } }),
    el('button', { id: 'btnMqReset', class: 'wb-button ghost', type: 'button', text: '重置为模板', on: { click: () => {
      loadTemplate(state.templateId); toast('已重置为初始脱敏模板', 'info');
    } } }),
  ], { text: '⋯' });
  const toolbar = el('div', { class: 'mq-toolbar' },
    el('label', { class: 'mq-control-field mq-toolbar-template' },
      el('span', { text: '报文来源' }), templateSelect),
    el('div', { class: 'mq-toolbar-actions' }, archiveButton, importButton, sourceOptions, copyButton, sendButton, fileInput),
  );

  const sourceInfo = el('details', { class: 'mq-source-info' },
    el('summary', { id: 'mqSourceSummary', text: '模板说明与参考 Topic' }),
    el('div', { class: 'mq-source-description' },
      el('code', { id: 'mqTemplateTopic' }), el('p', { id: 'mqTemplateSummary', class: 'query-help' })),
  );

  const editorNav = el('nav', { class: 'mq-editor-nav', 'aria-label': '编辑内容' }, ...sections.map(section =>
    el('button', { class: 'mq-segment', type: 'button', text: section.name, dataset: { section: section.id },
      'aria-pressed': String(section.id === state.editorView), 'aria-controls': 'mqEditorContent',
      on: { click: () => { state.editorView = section.id; renderEditor(); } } })));
  const mobileNav = el('div', { class: 'mq-compact-switch', role: 'group', 'aria-label': '编辑与预览' }, ...[
    { id: 'editor', text: '编辑', panel: 'mqEditorPane' }, { id: 'preview', text: 'JSON 预览', panel: 'mqPreviewPane' },
  ].map(view => el('button', { class: 'mq-segment', type: 'button', text: view.text, dataset: { mqView: view.id },
    'aria-controls': view.panel, on: { click: () => setMobileView(view.id) } })));
  function setMobileView(view) {
    root.dataset.mqView = view;
    mobileNav.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mqView === view)));
  }
  setMobileView('editor');

  const editorPane = el('div', { id: 'mqEditorPane', class: 'mq-editor-pane' },
    editorNav, el('div', { id: 'mqEditorContent', class: 'mq-editor-content' }));
  const previewPane = el('aside', { id: 'mqPreviewPane', class: 'mq-preview-pane', 'aria-label': 'JSON 输出预览与预检' },
    el('div', { class: 'mq-preview-bar' },
      el('h2', { class: 'mq-section-title', text: 'JSON 预览' }),
      popover('JSON 输出选项', [
        el('div', { class: 'mq-output-format', role: 'group', 'aria-label': 'JSON 格式' }, btnFormatPretty, btnFormatCompact),
        el('button', { id: 'btnMqDownload', class: 'wb-button', type: 'button', text: '下载 .json', on: { click: downloadOutput } }),
      ], { text: '输出选项' }),
    ),
    previewMetaEl,
    el('div', { class: 'mq-preview-status' }, preflightEl, copyStateEl),
    previewCodeEl,
  );

  root.replaceChildren(toolbar, sourceInfo, mobileNav, el('div', { class: 'mq-workspace-grid' }, editorPane, previewPane));

  // 绑定导入弹窗
  const importSubmit = $('#btnMqImportApply');
  if (importSubmit) {
    importSubmit.addEventListener('click', () => {
      try {
        applyImportedText($('#mqImportText')?.value || '', '粘贴报文');
        closeDialog('mqImportDialog');
      } catch (error) {
        setText($('#mqImportError'), error.message);
      }
    });
  }

  loadTemplate(MQ_TEMPLATES[0].id);
  return { loadTemplate, applyImportedText, refreshPreview, syncSendTarget: () => mqSender.syncTarget() };
}

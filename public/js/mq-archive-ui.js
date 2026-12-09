import { $, el, setText } from '/shared/ui.js';
import {
  MQ_GROUPS, MQ_TEMPLATES, MQ_TABLE_PRESETS, ENVELOPE_FIELD_META,
  cloneMqValue, cloneAsHistoryRow, countTotalRows, createPresetRow, createTemplateDocument,
  detectDocumentFormat, generateHistoryId, generateMessageId, generateSerialId,
  getEnvelope, getRowFieldMeta, getStorageEntries, nowTimestamp14,
  parseLosslessMqJson, parseTypedInput, rawIntText, shiftTimestamp14,
  stringifyLosslessMqJson, syncIdentityToTable, validateMqDocument,
  valueToInputText, valueTypeOf,
} from '/js/mq-archive.js';

const TYPES = [
  { value: 'string', label: 'string' },
  { value: 'number', label: 'number' },
  { value: 'null', label: 'null' },
  { value: 'boolean', label: 'boolean' },
  { value: 'json', label: 'json' },
];

function defaultValueForType(type, previous) {
  if (type === 'null') return null;
  if (type === 'boolean') return Boolean(previous);
  if (type === 'number') {
    const text = valueToInputText(previous).trim();
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) {
      try { return parseTypedInput(text, 'number'); } catch (_) {}
    }
    return 0;
  }
  if (type === 'string') return previous === null || previous === undefined ? '' : valueToInputText(previous);
  return previous && typeof previous === 'object' ? previous : [];
}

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
  if (option.type === 'number') return valueTypeOf(value) === 'number' && rawIntText(value) === String(option.value);
  return value === option.value;
}

export function initMqArchive({ openDialog, closeDialog, toast }) {
  const root = $('#mqEditorRoot');
  if (!root) return null;

  const state = {
    templateId: MQ_TEMPLATES[0].id,
    sourceLabel: MQ_TEMPLATES[0].shortName,
    doc: createTemplateDocument(MQ_TEMPLATES[0].id),
    tableIdx: 0,
    rowIdx: 0,
    compact: false,
    extraFilter: '',
    extraOpen: false,
    envelopeOpen: false,
    envelopeExtraOpen: false,
    duplicateKeys: [],
    preservedBigIntCount: 0,
    stashedStorageRs: null,
    stashedStorageMode: null,
    currentOutput: '',
  };

  let previewCodeEl = null;
  let previewMetaEl = null;
  let preflightEl = null;
  let copyStateEl = null;
  let rowTabsEl = null;
  let tableTabsEl = null;
  let envelopeSummaryEl = null;
  let envelopeCountInput = null;
  let lastPreviewTimer = null;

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
    const pick = (k) => Object.hasOwn(env, k) ? `${k}=${stringifyLosslessMqJson(env[k], { compact: true })}` : null;
    const keys = isForward()
      ? ['message_type', 'storage_mode', 'object_count', 'message_id']
      : ['type', 'latnId', 'sendDate'];
    return keys.map(pick).filter(Boolean).join(' · ') || `${Object.keys(env).filter((k) => k !== 'storage_rs').length} 个字段`;
  }

  function refreshRowTabLabels() {
    const entry = activeTableEntry();
    if (envelopeSummaryEl) setText(envelopeSummaryEl, envelopeSummaryText(envelope()));
    if (!rowTabsEl || !entry?.rows) return;
    const buttons = [...rowTabsEl.querySelectorAll('[data-mq-row-idx]')];
    buttons.forEach((btn) => {
      const idx = Number(btn.dataset.mqRowIdx);
      if (entry.rows[idx] !== undefined) btn.textContent = rowChipLabel(entry.rows[idx], idx);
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
        const chips = [
          el('span', { class: 'summary-chip', text: formatText }),
          el('span', { class: 'summary-chip', text: Array.isArray(state.doc) ? `数组 · ${state.doc.length} 条消息` : '单对象' }),
          el('span', { class: 'summary-chip', text: `${entries.length} 张表 · ${totalRows} 行` }),
          el('span', { class: 'summary-chip mq-mono', text: `${output.length.toLocaleString('zh-CN')} 字符` }),
        ];
        if (state.preservedBigIntCount > 0) {
          chips.push(el('span', { class: 'summary-chip', text: `已保真 ${state.preservedBigIntCount} 个长整数` }));
        }
        previewMetaEl.replaceChildren(...chips);
      }

      if (preflightEl) {
        const issues = validateMqDocument(state.doc, { duplicateKeys: state.duplicateKeys });
        if (!issues.length) {
          preflightEl.replaceChildren(
            el('div', { class: 'mq-preflight-ok', text: '离线预检通过 · 未发现常见结构、重复键或时间格式问题（仅作参考，不代表服务端校验）。' }),
          );
        } else {
          const list = el('ul', { class: 'mq-preflight-list' },
            ...issues.map((item) => el('li', { class: `mq-issue mq-issue--${item.severity}` },
              el('code', { class: 'mq-issue-code', text: item.code }),
              el('span', { text: item.message }),
            )),
          );
          const summary = el('summary', { text: `离线预检提示 · ${issues.length} 项（仍可复制用于负向测试）` });
          preflightEl.replaceChildren(el('details', { class: 'mq-preflight-details', open: true }, summary, list));
        }
      }
      refreshRowTabLabels();
      if (copyStateEl) setText(copyStateEl, '');
    };
    if (lastPreviewTimer) { clearTimeout(lastPreviewTimer); lastPreviewTimer = null; }
    if (immediate) run();
    else lastPreviewTimer = setTimeout(run, 60);
  }

  function buildFieldCard(target, key, meta, { compact = false, removable = true, onStructuralChange = renderEditor } = {}) {
    const value = target[key];
    const type = valueTypeOf(value);
    const errorEl = el('span', { class: 'mq-field-error', role: 'alert' });
    const actions = [];

    const typeSelect = el('select', {
      class: 'wb-field mq-type-select',
      'aria-label': `${key} 字段类型`,
      on: {
        change: () => {
          const nextType = typeSelect.value;
          target[key] = defaultValueForType(nextType, target[key]);
          onStructuralChange();
        },
      },
    }, ...TYPES.map((item) => el('option', { value: item.value, text: item.label, selected: item.value === type })));

    let inputNode;
    const matchedOption = meta?.kind === 'select' ? meta.options.find((opt) => optionMatches(opt, value)) : null;

    if (type === 'null') {
      inputNode = el('input', { class: 'wb-field mq-mono', value: 'null', disabled: true, 'aria-label': `${key} 值` });
      actions.push(el('button', {
        class: 'wb-button ghost mq-mini-btn', type: 'button', text: '设值',
        on: {
          click: () => {
            const preferred = meta?.kind === 'int' || meta?.kind === 'hisId' || meta?.kind === 'count' ? 'number'
              : meta?.kind === 'select' && meta.options.find((o) => o.type !== 'null')?.type || 'string';
            target[key] = preferred === 'number' ? 0 : '';
            onStructuralChange();
          },
        },
      }));
    } else if (type === 'boolean') {
      inputNode = el('select', {
        class: 'wb-field mq-mono', 'aria-label': `${key} 值`,
        on: {
          change: () => { target[key] = inputNode.value === 'true'; refreshPreview(); },
        },
      },
      el('option', { value: 'true', text: 'true', selected: value === true }),
      el('option', { value: 'false', text: 'false', selected: value === false }));
    } else if (meta?.kind === 'select' && matchedOption) {
      inputNode = el('select', {
        class: 'wb-field mq-mono', 'aria-label': `${key} 值`,
        on: {
          change: () => {
            if (inputNode.value === '__custom__') {
              target[key] = valueToInputText(target[key]);
              renderEditor();
              return;
            }
            const chosen = meta.options[Number(inputNode.value)];
            if (chosen) { target[key] = chosen.value; onStructuralChange(); }
          },
        },
      },
      ...meta.options.map((opt, idx) => el('option', { value: String(idx), text: opt.label, selected: opt === matchedOption })),
      el('option', { value: '__custom__', text: '自定义文本…' }));
    } else {
      inputNode = el('input', {
        class: 'wb-field mq-mono',
        type: 'text',
        value: valueToInputText(value),
        placeholder: meta?.placeholder || (type === 'string' ? '空字符串 ""' : ''),
        spellcheck: false,
        autocomplete: 'off',
        'aria-label': `${key} 值`,
        on: {
          input: () => {
            try {
              target[key] = parseTypedInput(inputNode.value, type);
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

    if (type !== 'null') {
      actions.push(el('button', {
        class: 'wb-button ghost mq-mini-btn', type: 'button', text: '置 null',
        title: '将该字段切换为 JSON null（区别于空字符串）',
        on: { click: () => { target[key] = null; onStructuralChange(); } },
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

    if (compact) {
      return el('div', { class: 'mq-extra-row' },
        el('code', { class: 'mq-extra-key', text: key, title: key }),
        typeSelect,
        el('div', { class: 'mq-extra-input' }, inputNode, errorEl),
        el('div', { class: 'mq-extra-actions' }, ...actions),
      );
    }

    return el('div', { class: 'mq-field-item' },
      el('div', { class: 'mq-field-head' },
        el('span', { class: 'mq-field-label', text: meta?.label || key }),
        el('code', { class: 'mq-field-key', text: key }),
      ),
      el('div', { class: 'mq-field-control' }, inputNode, typeSelect),
      el('div', { class: 'mq-field-foot' },
        meta?.hint ? el('span', { class: 'mq-field-hint', text: meta.hint }) : el('span'),
        el('div', { class: 'mq-field-actions' }, ...actions),
      ),
      errorEl,
    );
  }

  function buildAddFieldBar(target, label, onAdded) {
    const nameInput = el('input', { class: 'wb-field mq-mono', placeholder: '输入新字段名（如 EXTRA_TEST_COL）', autocomplete: 'off', spellcheck: false, 'aria-label': label });
    const typeSelect = el('select', { class: 'wb-field mq-type-select', 'aria-label': '新字段类型' },
      ...TYPES.map((item) => el('option', { value: item.value, text: item.label })),
    );
    const err = el('span', { class: 'mq-field-error', role: 'alert' });
    const add = () => {
      const key = nameInput.value.trim();
      if (!key) { setText(err, '请输入字段名'); return; }
      if (Object.hasOwn(target, key)) { setText(err, `字段 ${key} 已存在`); return; }
      target[key] = defaultValueForType(typeSelect.value, null);
      nameInput.value = '';
      setText(err, '');
      onAdded();
    };
    nameInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } });
    return el('div', { class: 'mq-add-field' },
      nameInput,
      typeSelect,
      el('button', { class: 'wb-button', type: 'button', text: '新增字段', on: { click: add } }),
      err,
    );
  }

  function buildEnvelopeSection(env) {
    envelopeCountInput = null;
    const keys = Object.keys(env).filter((k) => k !== 'storage_rs');
    const primaryKeys = keys
      .filter((k) => ENVELOPE_FIELD_META[k]?.primary)
      .sort((a, b) => (ENVELOPE_FIELD_META[a]?.order ?? 99) - (ENVELOPE_FIELD_META[b]?.order ?? 99));
    const extraKeys = keys.filter((k) => !ENVELOPE_FIELD_META[k]?.primary);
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

    const extraDetails = el('details', { class: 'mq-fold', ...(state.envelopeExtraOpen ? { open: true } : {}) },
      el('summary', { text: `其他外层字段与新增 · ${extraKeys.length} 个` }),
      el('div', { class: 'mq-extra-list' },
        ...(extraKeys.length
          ? extraKeys.map((k) => buildFieldCard(env, k, ENVELOPE_FIELD_META[k] || null, { compact: true }))
          : [el('p', { class: 'query-help', text: '当前无其他外层字段。' })]),
      ),
      buildAddFieldBar(env, '新增外层字段名', () => { state.envelopeExtraOpen = true; renderEditor(); }),
    );
    extraDetails.addEventListener('toggle', () => { state.envelopeExtraOpen = extraDetails.open; });

    envelopeSummaryEl = el('span', { class: 'mq-env-digest mq-mono', text: envelopeSummaryText(env) });
    const envDetails = el('details', { class: 'mq-env-fold', ...(state.envelopeOpen ? { open: true } : {}) },
      el('summary', { class: 'mq-env-summary' },
        el('span', { class: 'mq-env-title', text: '外层消息头' }),
        envelopeSummaryEl,
      ),
      el('div', { class: 'mq-env-body' },
        primaryKeys.length
          ? el('div', { class: 'mq-field-grid' }, ...primaryKeys.map((k) => buildFieldCard(env, k, ENVELOPE_FIELD_META[k])))
          : el('p', { class: 'query-help', text: '未识别到预设外层头字段，请在下方展开「其他外层字段」编辑。' }),
        extraDetails,
      ),
    );
    envDetails.addEventListener('toggle', () => { state.envelopeOpen = envDetails.open; });

    return el('section', { class: 'mq-section mq-section--envelope', 'aria-label': '外层消息头' },
      el('div', { class: 'mq-env-bar' },
        envDetails,
        el('div', { class: 'mq-inline-actions mq-anomaly-bar' }, ...anomalyControls),
      ),
    );
  }

  function buildStorageSection(env) {
    if (!Object.hasOwn(env, 'storage_rs')) {
      return el('section', { class: 'mq-section' },
        el('div', { class: 'mq-section-head' }, el('h2', { text: '数据体 storage_rs' })),
        el('p', { class: 'query-help', text: '当前已移除 storage_rs（ERR-02 异常态）。点击上方「恢复 storage_rs」可恢复表与行编辑。' }),
      );
    }
    if (!Array.isArray(env.storage_rs)) {
      return el('section', { class: 'mq-section' },
        el('div', { class: 'mq-section-head' }, el('h2', { text: '数据体 storage_rs' })),
        buildFieldCard(env, 'storage_rs', { label: '非法 storage_rs 值', hint: 'ERR-03：当前为非数组结构，可修改值或切换类型' }, { removable: true }),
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

    tableTabsEl = el('div', { class: 'mq-chip-tabs', role: 'tablist', 'aria-label': 'storage_rs 档案表' },
      ...entries.map((entry, idx) => el('button', {
        class: `mq-chip-tab${idx === state.tableIdx ? ' active' : ''}`,
        type: 'button', role: 'tab', 'aria-selected': String(idx === state.tableIdx),
        text: `${entry.tableName} · ${entry.rows ? entry.rows.length : '!'} 行`,
        on: { click: () => { state.tableIdx = idx; state.rowIdx = 0; renderEditor(); } },
      })),
    );

    const bodyNodes = [
      el('div', { class: 'mq-section-head' },
        el('h2', { text: '档案表与行（storage_rs）' }),
        el('div', { class: 'mq-table-add-bar' },
          presetSelect,
          customTableInput,
          el('button', { class: 'wb-button', type: 'button', text: '新增表', on: { click: addTable } }),
        ),
      ),
      entries.length ? tableTabsEl : el('p', { class: 'query-help', text: 'storage_rs 为空，可在右侧下拉选择档案表新增。' }),
    ];

    if (currentEntry) {
      if (!currentEntry.rows) {
        bodyNodes.push(buildFieldCard(currentEntry.container, currentEntry.tableName, { label: `表 ${currentEntry.tableName}（非数组）`, hint: 'ERR-03：该表当前不是行数组' }, { removable: true }));
      } else {
        const rows = currentEntry.rows;
        const idx = state.rowIdx;
        const currentRow = rows[idx];

        rowTabsEl = el('div', { class: 'mq-row-bar' },
          el('div', { class: 'mq-row-tabs' },
            ...rows.map((r, rIdx) => el('button', {
              class: `wb-button mq-mini-btn mq-row-btn${rIdx === idx ? ' primary' : ''}`,
              type: 'button',
              dataset: { mqRowIdx: String(rIdx) },
              text: rowChipLabel(r, rIdx),
              on: { click: () => { state.rowIdx = rIdx; renderEditor(); } },
            })),
          ),
          el('div', { class: 'mq-row-ops' },
            el('button', {
              class: 'wb-button ghost mq-mini-btn', type: 'button', text: '+ 新增行',
              on: {
                click: () => {
                  rows.push(createPresetRow(currentEntry.tableName, forward));
                  state.rowIdx = rows.length - 1;
                  syncObjectCountIfPresent();
                  renderEditor();
                },
              },
            }),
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
              class: 'wb-button ghost mq-mini-btn', type: 'button', text: '派生历史行', disabled: !currentRow,
              title: '复制当前行为历史 INSERT 行，生成非零 HIS_ID 并关闭 REC_UPDATE_DATE（CH-02）',
              on: {
                click: () => {
                  rows.splice(idx + 1, 0, cloneAsHistoryRow(currentRow, forward));
                  state.rowIdx = idx + 1;
                  syncObjectCountIfPresent();
                  renderEditor();
                  toast('已派生历史 INSERT 行，请核对旧值与状态时间', 'ok');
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
          ),
        );
        bodyNodes.push(rowTabsEl);

        if (!currentRow || typeof currentRow !== 'object' || Array.isArray(currentRow)) {
          bodyNodes.push(el('p', { class: 'query-help', text: '当前表暂无数据行，可点击「+ 新增行」。' }));
        } else {
          const allKeys = Object.keys(currentRow);
          const grouped = new Map(MQ_GROUPS.map((g) => [g.id, []]));
          const restKeys = [];
          for (const key of allKeys) {
            const meta = getRowFieldMeta(key);
            if (meta && grouped.has(meta.group)) grouped.get(meta.group).push({ key, meta });
            else restKeys.push(key);
          }

          for (const group of MQ_GROUPS) {
            const items = grouped.get(group.id);
            if (!items.length) continue;
            bodyNodes.push(el('div', { class: 'mq-group' },
              el('div', { class: 'mq-group-head' },
                el('h3', { text: group.title }),
                el('span', { class: 'mq-group-hint', text: group.hint }),
              ),
              el('div', { class: 'mq-field-grid' }, ...items.map(({ key, meta }) => buildFieldCard(currentRow, key, meta))),
            ));
          }

          const extraListEl = el('div', { class: 'mq-extra-list' });
          const drawExtra = () => {
            const keyword = state.extraFilter.trim().toLowerCase();
            const matched = keyword ? restKeys.filter((k) => k.toLowerCase().includes(keyword)) : restKeys;
            if (!matched.length) {
              extraListEl.replaceChildren(el('p', { class: 'query-help', text: restKeys.length ? '没有匹配的字段名。' : '当前行全部字段均已在上方重点分组显示。' }));
            } else {
              extraListEl.replaceChildren(...matched.map((k) => buildFieldCard(currentRow, k, null, { compact: true })));
            }
          };
          drawExtra();

          const searchInput = el('input', {
            class: 'wb-field mq-extra-search', type: 'search', value: state.extraFilter,
            placeholder: '按字段名筛选剩余字段（如 REMARK、STOP_RENT_DATE、VERSION）',
            autocomplete: 'off',
            'aria-label': '筛选剩余字段',
            on: { input: () => { state.extraFilter = searchInput.value; drawExtra(); } },
          });
          const extraDetails = el('details', { class: 'mq-fold', ...(state.extraOpen ? { open: true } : {}) },
            el('summary', { text: `其他 / 全部剩余字段与新增 · ${restKeys.length} 个` }),
            restKeys.length ? searchInput : null,
            extraListEl,
            buildAddFieldBar(currentRow, '新增行字段名', () => { state.extraOpen = true; renderEditor(); }),
          );
          extraDetails.addEventListener('toggle', () => { state.extraOpen = extraDetails.open; });
          bodyNodes.push(extraDetails);
        }
      }
    }

    return el('section', { class: 'mq-section', 'aria-label': '档案表与行记录' }, ...bodyNodes);
  }

  function renderEditor() {
    const editorCol = $('#mqEditorPane');
    if (!editorCol) return;
    const env = envelope();
    if (!env || typeof env !== 'object' || Array.isArray(env)) {
      editorCol.replaceChildren(el('p', { class: 'query-help', text: '当前消息首元素不是对象，请重新导入合法 JSON 或切换预设模板。' }));
    } else {
      editorCol.replaceChildren(buildEnvelopeSection(env), buildStorageSection(env));
    }
    refreshPreview();
  }

  function loadTemplate(id) {
    const preset = MQ_TEMPLATES.find((item) => item.id === id) || MQ_TEMPLATES[0];
    state.templateId = preset.id;
    state.sourceLabel = preset.shortName;
    state.doc = createTemplateDocument(preset.id);
    state.tableIdx = 0;
    state.rowIdx = 0;
    state.duplicateKeys = [];
    state.preservedBigIntCount = 0;
    state.stashedStorageRs = null;
    state.stashedStorageMode = null;
    const select = $('#mqTemplateSelect');
    if (select) select.value = preset.id;
    setText($('#mqTemplateTopic'), `Topic：${preset.topic}`);
    setText($('#mqTemplateSummary'), preset.summary);
    renderEditor();
  }

  function applyImportedText(rawText, label = '已导入 JSON') {
    const result = parseLosslessMqJson(rawText);
    state.doc = result.value;
    state.sourceLabel = label;
    state.tableIdx = 0;
    state.rowIdx = 0;
    state.duplicateKeys = result.duplicateKeys;
    state.preservedBigIntCount = result.preservedBigIntCount;
    state.stashedStorageRs = null;
    state.stashedStorageMode = null;
    const format = detectDocumentFormat(envelope());
    const topicHint = format === 'internal-forward' ? '内部执行队列（10801/10802）'
      : envelope()?.type === null ? 'crm_to_bill_batch_topic（按 type=null 推断）'
        : 'crm_to_bill_incre_topic（按外层 type 推断）';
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
  const templateSelect = el('select', {
    id: 'mqTemplateSelect', class: 'wb-field mq-template-select',
    'aria-label': '选择 MQ 档案模板',
    on: { change: () => loadTemplate(templateSelect.value) },
  }, ...MQ_TEMPLATES.map((tpl) => el('option', { value: tpl.id, text: tpl.name })));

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
    const blob = new Blob([state.currentOutput || ''], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `mq-${state.templateId}-${nowTimestamp14()}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const toolbar = el('div', { class: 'mq-toolbar' },
    el('label', { class: 'mq-toolbar-template' },
      el('span', { class: 'sr-only', text: '选择预设模板' }),
      templateSelect,
    ),
    el('div', { class: 'mq-toolbar-actions' },
      el('button', {
        id: 'btnMqImport', class: 'wb-button', type: 'button', text: '粘贴 JSON',
        on: {
          click: () => {
            const area = $('#mqImportText');
            if (area) area.value = '';
            setText($('#mqImportError'), '');
            openDialog('mqImportDialog', area);
          },
        },
      }),
      el('button', { id: 'btnMqOpenFile', class: 'wb-button', type: 'button', text: '打开文件', on: { click: () => fileInput.click() } }),
      el('button', { id: 'btnMqReset', class: 'wb-button ghost', type: 'button', text: '重置模板', on: { click: () => { loadTemplate(state.templateId); toast('已重置为初始脱敏模板', 'info'); } } }),
      fileInput,
    ),
  );

  const metaStrip = el('div', { class: 'mq-template-strip' },
    el('span', { id: 'mqTemplateTopic', class: 'mq-topic-badge' }),
    el('span', { id: 'mqTemplateSummary', class: 'query-help' }),
  );

  const editorPane = el('div', { id: 'mqEditorPane', class: 'mq-editor-pane' });
  const previewPane = el('aside', { class: 'mq-preview-pane', 'aria-label': 'JSON 输出预览与预检' },
    el('div', { class: 'mq-preview-bar' },
      el('div', { class: 'mq-inline-actions' }, btnFormatPretty, btnFormatCompact),
      el('div', { class: 'mq-inline-actions' },
        el('button', { id: 'btnMqDownload', class: 'wb-button', type: 'button', text: '下载 .json', on: { click: downloadOutput } }),
        el('button', { id: 'btnMqCopy', class: 'wb-button primary', type: 'button', text: '复制完整 JSON', on: { click: copyOutput } }),
      ),
    ),
    previewMetaEl,
    copyStateEl,
    preflightEl,
    previewCodeEl,
  );

  root.replaceChildren(toolbar, metaStrip, el('div', { class: 'mq-workspace-grid' }, editorPane, previewPane));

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
  return { loadTemplate, applyImportedText, refreshPreview };
}

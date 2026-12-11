import { $, announce, createRequestGate, el, getJson, postJson, setText } from '/shared/ui.js';
import { computeLineDiff, formatNacosBytes, formatNacosTime, opTypeMeta, validateConfigContent } from '/js/nacos-diff.js';

const FORMAT_OPTIONS = ['yaml', 'properties', 'json', 'xml', 'text', 'html', 'toml'];
const PRESET_GROUPS = ['DEFAULT_GROUP', 'SHARED_GROUP'];

function renderDiffBox(diff, { emptyText = '当前内容与基准版本一致，无差异。' } = {}) {
  const box = el('div', { class: 'nc-diff-view nc-mono' });
  if (!diff.changed) {
    box.append(el('div', { class: 'nc-diff-empty', text: emptyText }));
    return box;
  }
  for (const hunk of diff.hunks) {
    box.append(el('div', { class: 'nc-diff-hunk', text: hunk.header }));
    for (const row of hunk.rows) {
      const sign = row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ';
      box.append(el('div', { class: `nc-diff-row nc-diff-row--${row.type}` },
        el('span', { class: 'nc-diff-ln', text: row.oldNo === null ? '' : String(row.oldNo) }),
        el('span', { class: 'nc-diff-ln', text: row.newNo === null ? '' : String(row.newNo) }),
        el('span', { class: 'nc-diff-sign', text: sign }),
        el('span', { class: 'nc-diff-text', text: row.text || ' ' }),
      ));
    }
  }
  return box;
}

export function initNacos({ state, openConnections, openDialog, closeDialog, confirmAction, toast }) {
  const root = $('#nacosPage');
  if (!root) {
    return {
      activate() {},
      deactivate() {},
      onConnected() {},
      syncConnection() {},
      async restoreStatus() {},
    };
  }

  const listGate = createRequestGate();
  const detailGate = createRequestGate();
  const historyGate = createRequestGate();
  const historyDetailGate = createRequestGate();

  const nc = {
    active: false,
    autoConnectAttempted: false,
    compactView: 'list',
    items: [],
    groups: [],
    totalCount: 0,
    namespace: 'ibss-billing-test',
    namespaceShowName: 'ibss-billing-test',
    namespaceDesc: '',
    keyword: '',
    groupFilter: '',
    selectedKey: '', // `${group}\0${dataId}`
    remoteDetail: null,
    draft: { content: '', type: 'yaml', appName: '', desc: '' },
    subTab: 'edit', // 'edit' | 'diff' | 'history'
    diffFull: false,
    wrapLines: false,
    findQuery: '',
    findMatches: [],
    findIndex: -1,
    loadingList: false,
    loadingDetail: false,
    saving: false,
    conflict: null,
    history: {
      loadedKey: '',
      loading: false,
      pageNo: 1,
      pagesAvailable: 1,
      totalCount: 0,
      items: [],
      selectedNid: '',
      detail: null,
      detailLoading: false,
      viewMode: 'diff', // 'diff' | 'raw'
    },
    pendingSave: null,
  };

  const configKey = (item) => `${item.group}\0${item.dataId}`;

  // Build static page skeleton once.
  const connDot = el('span', { class: 'status-dot', 'aria-hidden': 'true' });
  const connText = el('span', { text: '未连接' });
  const nsBadge = el('span', { class: 'nc-ns-badge nc-mono', title: '当前已锁定命名空间，防止误改生产环境配置', text: '锁定：ibss-billing-test' });
  const btnCreate = el('button', { id: 'btnNacosCreate', class: 'wb-button primary', type: 'button', text: '新建配置' });
  const btnRefreshList = el('button', { id: 'btnNacosRefreshList', class: 'wb-button', type: 'button', text: '刷新列表' });
  const btnConnSettings = el('button', { id: 'btnNacosConnSettings', class: 'wb-button ghost', type: 'button', text: '连接设置' });

  const heading = el('header', { class: 'feature-page-heading nc-heading' },
    el('div', { class: 'nc-heading-left' },
      el('h1', { id: 'nacosPageTitle', text: 'Nacos 配置' }),
      nsBadge,
      el('div', { class: 'resource-connection nc-conn-pill', 'aria-live': 'polite' }, connDot, connText),
    ),
    el('div', { class: 'nc-heading-actions' }, btnCreate, btnRefreshList, btnConnSettings),
  );

  // Compact viewport switch (<= 960px)
  const btnCompactList = el('button', { class: 'wb-button', type: 'button', 'aria-pressed': 'true', text: '配置列表' });
  const btnCompactEditor = el('button', { class: 'wb-button', type: 'button', 'aria-pressed': 'false', text: '配置编辑' });
  const compactSwitch = el('div', { class: 'nc-compact-switch', role: 'group', 'aria-label': '视图切换' }, btnCompactList, btnCompactEditor);

  // Left sidebar
  const searchInput = el('input', {
    id: 'nacosSearchInput',
    class: 'wb-field nc-mono',
    type: 'search',
    autocomplete: 'off',
    placeholder: '搜索 Data ID / Group / 应用…',
    'aria-label': '搜索 Nacos 配置',
  });
  const groupChips = el('div', { class: 'nc-chip-group', role: 'group', 'aria-label': '按 Group 筛选' });
  const sidebarStats = el('span', { class: 'nc-sidebar-stats', 'aria-live': 'polite', text: '未加载配置' });
  const configListEl = el('div', { id: 'nacosConfigList', class: 'nc-config-list', role: 'listbox', 'aria-label': 'Nacos 配置列表' });
  const sidebar = el('aside', { class: 'nc-sidebar', 'aria-label': '配置列表' },
    el('div', { class: 'nc-sidebar-tools' }, searchInput, groupChips, el('div', { class: 'nc-sidebar-row' }, sidebarStats)),
    configListEl,
  );

  // Right workspace
  const mainPane = el('section', { class: 'nc-main', 'aria-label': '配置编辑区' });
  const workspace = el('div', { class: 'nc-workspace' }, sidebar, mainPane);

  root.replaceChildren(heading, compactSwitch, workspace);
  root.dataset.ncView = 'list';

  // Dialog elements from index.html
  const diffDialog = {
    title: $('#nacosDiffTitle'),
    meta: $('#nacosDiffMeta'),
    summary: $('#nacosDiffSummary'),
    warning: $('#nacosDiffWarning'),
    body: $('#nacosDiffContent'),
    status: $('#nacosDiffStatus'),
    submit: $('#btnNacosDiffSubmit'),
  };
  const createDialog = {
    form: $('#nacosCreateForm'),
    namespace: $('#nacosCreateNamespace'),
    dataId: $('#nacosCreateDataId'),
    group: $('#nacosCreateGroup'),
    groupList: $('#nacosCreateGroupList'),
    type: $('#nacosCreateType'),
    appName: $('#nacosCreateAppName'),
    desc: $('#nacosCreateDesc'),
    content: $('#nacosCreateContent'),
    error: $('#nacosCreateError'),
    submit: $('#btnNacosCreateSubmit'),
  };

  function setCompactView(view) {
    nc.compactView = view === 'editor' ? 'editor' : 'list';
    root.dataset.ncView = nc.compactView;
    btnCompactList.setAttribute('aria-pressed', String(nc.compactView === 'list'));
    btnCompactEditor.setAttribute('aria-pressed', String(nc.compactView === 'editor'));
  }
  btnCompactList.addEventListener('click', () => setCompactView('list'));
  btnCompactEditor.addEventListener('click', () => setCompactView('editor'));

  function isDirty() {
    if (!nc.remoteDetail) return false;
    return nc.draft.content !== nc.remoteDetail.content
      || nc.draft.type !== nc.remoteDetail.type
      || nc.draft.appName !== nc.remoteDetail.appName
      || nc.draft.desc !== nc.remoteDetail.desc;
  }

  function metadataChanges() {
    if (!nc.remoteDetail) return [];
    const changes = [];
    if (nc.draft.type !== nc.remoteDetail.type) changes.push(`格式：${nc.remoteDetail.type.toUpperCase()} → ${nc.draft.type.toUpperCase()}`);
    if (nc.draft.appName !== nc.remoteDetail.appName) changes.push(`归属应用：${nc.remoteDetail.appName || '空'} → ${nc.draft.appName || '空'}`);
    if (nc.draft.desc !== nc.remoteDetail.desc) changes.push(`描述：${nc.remoteDetail.desc || '空'} → ${nc.draft.desc || '空'}`);
    return changes;
  }

  function syncConnection() {
    const info = state.nacos || {};
    const cfg = info.config || state.connectionProfiles?.nacos || {};
    const connected = Boolean(info.connected);
    nc.namespace = info.namespace || cfg.namespace || 'ibss-billing-test';
    nc.namespaceShowName = info.namespaceShowName || nc.namespace;
    nc.namespaceDesc = info.namespaceDesc || '';

    connDot.classList.toggle('on', connected);
    if (connected) {
      setText(connText, `已连接${info.username ? ` · ${info.username}` : ''}`);
    } else if (cfg.configured) {
      setText(connText, '未连接（可自动登录）');
    } else {
      setText(connText, '待配置');
    }

    const nsLabel = nc.namespaceDesc && nc.namespaceDesc !== nc.namespace
      ? `锁定：${nc.namespace}（${nc.namespaceDesc}）`
      : `锁定：${nc.namespace}`;
    setText(nsBadge, nsLabel);
    btnCreate.disabled = !connected && !cfg.configured;
    btnRefreshList.disabled = nc.loadingList;
  }

  function filteredItems() {
    const kw = nc.keyword.trim().toLowerCase();
    return nc.items
      .filter((item) => !nc.groupFilter || item.group === nc.groupFilter)
      .filter((item) => {
        if (!kw) return true;
        return item.dataId.toLowerCase().includes(kw)
          || item.group.toLowerCase().includes(kw)
          || (item.appName || '').toLowerCase().includes(kw);
      });
  }

  function renderGroupChips() {
    groupChips.replaceChildren();
    const groups = nc.groups.length ? nc.groups : PRESET_GROUPS;
    const allChip = el('button', {
      type: 'button',
      class: 'sl-chip',
      'aria-pressed': String(nc.groupFilter === ''),
      text: `全部 (${nc.items.length})`,
      on: { click: () => { nc.groupFilter = ''; renderGroupChips(); renderConfigList(); } },
    });
    groupChips.append(allChip);
    for (const group of groups) {
      const count = nc.items.filter((item) => item.group === group).length;
      groupChips.append(el('button', {
        type: 'button',
        class: 'sl-chip nc-mono',
        'aria-pressed': String(nc.groupFilter === group),
        text: `${group} (${count})`,
        on: { click: () => { nc.groupFilter = nc.groupFilter === group ? '' : group; renderGroupChips(); renderConfigList(); } },
      }));
    }
  }

  function renderConfigList() {
    const visible = filteredItems();
    if (nc.loadingList && !nc.items.length) {
      setText(sidebarStats, '正在读取配置列表…');
      configListEl.replaceChildren(el('div', { class: 'sl-empty' }, el('span', { text: '正在加载 Nacos 配置…' })));
      return;
    }
    if (!state.nacos?.connected && !nc.items.length) {
      const cfg = state.nacos?.config || state.connectionProfiles?.nacos || {};
      setText(sidebarStats, '未连接 Nacos');
      configListEl.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '尚未连接 Nacos' }),
        el('span', { text: cfg.configured ? '点击下方按钮使用本机 .env 凭据登录并加载配置。' : '请在连接设置或 .env 中配置 NACOS_USERNAME / NACOS_PASSWORD。' }),
        el('div', { class: 'sl-empty-actions' },
          cfg.configured ? el('button', { class: 'wb-button primary', type: 'button', text: '立即连接', on: { click: () => void connectAndLoad() } }) : null,
          el('button', { class: 'wb-button', type: 'button', text: '连接设置', on: { click: () => openConnections('nacos') } }),
        ),
      ));
      return;
    }

    setText(sidebarStats, visible.length === nc.items.length
      ? `共 ${nc.items.length} 条配置`
      : `匹配 ${visible.length} / ${nc.items.length} 条`);

    if (!visible.length) {
      configListEl.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '没有匹配的配置' }),
        el('span', { text: '请调整搜索关键字或 Group 筛选条件。' }),
      ));
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of visible) {
      const key = configKey(item);
      const selected = key === nc.selectedKey;
      const dirty = selected && isDirty();
      fragment.append(el('button', {
        type: 'button',
        role: 'option',
        class: `nc-config-item ${selected ? 'active' : ''}`,
        'aria-selected': String(selected),
        on: { click: () => void selectConfig(item) },
      },
        el('div', { class: 'nc-config-item-head' },
          el('span', { class: 'nc-config-dataid nc-mono', text: item.dataId, title: item.dataId }),
          dirty ? el('span', { class: 'nc-dirty-dot', title: '有未保存的本地修改', 'aria-label': '未保存' }) : null,
        ),
        el('div', { class: 'nc-config-item-meta' },
          el('span', { class: 'nc-tag nc-tag--group nc-mono', text: item.group }),
          el('span', { class: 'nc-tag nc-tag--type nc-mono', text: (item.type || 'text').toUpperCase() }),
          item.appName ? el('span', { class: 'nc-item-app', text: item.appName }) : null,
        ),
      ));
    }
    configListEl.replaceChildren(fragment);
  }

  function updateLineNumbers(gutter, text) {
    const lineCount = Math.max(1, String(text ?? '').split('\n').length);
    const lines = new Array(lineCount);
    for (let i = 0; i < lineCount; i += 1) lines[i] = String(i + 1);
    gutter.textContent = lines.join('\n');
  }

  function computeFindMatches(text, query) {
    const q = String(query || '');
    if (!q) return [];
    const source = String(text || '').toLowerCase();
    const needle = q.toLowerCase();
    const hits = [];
    let pos = 0;
    while (pos < source.length && hits.length < 500) {
      const found = source.indexOf(needle, pos);
      if (found === -1) break;
      hits.push({ start: found, end: found + q.length });
      pos = found + Math.max(1, needle.length);
    }
    return hits;
  }

  function renderMain() {
    if (nc.loadingDetail) {
      mainPane.replaceChildren(el('div', { class: 'sl-empty' }, el('span', { text: '正在加载配置详情…' })));
      return;
    }
    if (!nc.remoteDetail) {
      mainPane.replaceChildren(el('div', { class: 'sl-empty' },
        el('strong', { text: '请选择左侧 Nacos 配置' }),
        el('span', { text: `当前命名空间已锁定为 ${nc.namespace}，支持编辑发布、变更 Diff 对比、历史版本查看/回滚与新建配置（不提供删除操作）。` }),
      ));
      return;
    }

    const detail = nc.remoteDetail;
    const dirty = isDirty();
    const diff = computeLineDiff(detail.content, nc.draft.content, { full: nc.diffFull });
    const metaDiffs = metadataChanges();
    const validation = validateConfigContent(nc.draft.content, nc.draft.type);

    const diffLabel = diff.changed
      ? `变更对比 (+${diff.added}/-${diff.removed})`
      : metaDiffs.length ? `变更对比 (元信息)` : '变更对比';

    const headerBar = el('div', { class: 'nc-editor-header' },
      el('div', { class: 'nc-editor-title-block' },
        el('div', { class: 'nc-editor-title-row' },
          el('strong', { class: 'nc-editor-dataid nc-mono', text: detail.dataId }),
          el('span', { class: 'nc-tag nc-tag--group nc-mono', text: detail.group }),
          el('span', { class: 'nc-tag nc-tag--type nc-mono', text: nc.draft.type.toUpperCase() }),
          dirty ? el('span', { class: 'nc-tag nc-tag--dirty', text: '未保存修改' }) : null,
        ),
        el('div', { class: 'nc-editor-meta-row' },
          el('span', { text: `更新时间：${formatNacosTime(detail.modifyTime)}` }),
          detail.md5 ? el('span', { class: 'nc-mono', text: `MD5：${detail.md5.slice(0, 12)}`, title: detail.md5 }) : null,
          el('span', { text: `大小：${formatNacosBytes(new TextEncoder().encode(nc.draft.content).length)}` }),
        ),
      ),
      el('div', { class: 'nc-subtabs', role: 'tablist', 'aria-label': '配置视图' },
        el('button', {
          type: 'button', role: 'tab', class: `nc-subtab ${nc.subTab === 'edit' ? 'active' : ''}`,
          'aria-selected': String(nc.subTab === 'edit'), text: '编辑内容',
          on: { click: () => { nc.subTab = 'edit'; renderMain(); } },
        }),
        el('button', {
          type: 'button', role: 'tab', class: `nc-subtab ${nc.subTab === 'diff' ? 'active' : ''}`,
          'aria-selected': String(nc.subTab === 'diff'), text: diffLabel,
          on: { click: () => { nc.subTab = 'diff'; renderMain(); } },
        }),
        el('button', {
          type: 'button', role: 'tab', class: `nc-subtab ${nc.subTab === 'history' ? 'active' : ''}`,
          'aria-selected': String(nc.subTab === 'history'), text: '历史版本',
          on: { click: () => { nc.subTab = 'history'; renderMain(); void ensureHistoryLoaded(); } },
        }),
      ),
    );

    const nodes = [headerBar];

    if (nc.conflict) {
      nodes.push(el('div', { class: 'nc-banner nc-banner--warn', role: 'alert' },
        el('span', { text: nc.conflict.message }),
        el('button', {
          type: 'button', class: 'wb-button', text: '刷新远端最新',
          on: { click: () => void reloadCurrentConfig({ force: true }) },
        }),
      ));
    }

    if (nc.subTab === 'edit') {
      nodes.push(...buildEditPane(detail, dirty, validation));
    } else if (nc.subTab === 'diff') {
      nodes.push(...buildDiffPane(diff, metaDiffs, dirty, validation));
    } else {
      nodes.push(...buildHistoryPane(detail));
    }

    mainPane.replaceChildren(...nodes);
  }

  function buildEditPane(detail, dirty, validation) {
    const typeSelect = el('select', {
      id: 'nacosEditorType',
      class: 'wb-field nc-compact-field',
      'aria-label': '配置格式',
    }, ...FORMAT_OPTIONS.map((fmt) => {
      const opt = el('option', { value: fmt, text: fmt.toUpperCase() });
      if (fmt === nc.draft.type) opt.selected = true;
      return opt;
    }));
    typeSelect.addEventListener('change', () => {
      nc.draft.type = typeSelect.value;
      renderConfigList();
      renderMain();
    });

    const findInput = el('input', {
      id: 'nacosFindInput',
      class: 'wb-field nc-compact-field nc-mono',
      type: 'search',
      placeholder: '页内查找 (Ctrl+F)',
      value: nc.findQuery,
      'aria-label': '在当前配置内查找',
    });
    const findCount = el('span', { class: 'nc-find-count nc-mono', text: '' });
    const btnFindPrev = el('button', { type: 'button', class: 'wb-button ghost nc-mini-btn', text: '↑', title: '上一处' });
    const btnFindNext = el('button', { type: 'button', class: 'wb-button ghost nc-mini-btn', text: '↓', title: '下一处' });

    const wrapCheckbox = el('input', { type: 'checkbox' });
    wrapCheckbox.checked = nc.wrapLines;
    wrapCheckbox.addEventListener('change', () => {
      nc.wrapLines = wrapCheckbox.checked;
      textarea.classList.toggle('nc-wrap', nc.wrapLines);
    });

    const appInput = el('input', { class: 'wb-field nc-compact-field', value: nc.draft.appName, placeholder: '归属应用（可选）', maxlength: '128' });
    const descInput = el('input', { class: 'wb-field nc-compact-field', value: nc.draft.desc, placeholder: '配置描述（可选）', maxlength: '256' });
    appInput.addEventListener('input', () => { nc.draft.appName = appInput.value; syncActionButtons(); });
    descInput.addEventListener('input', () => { nc.draft.desc = descInput.value; syncActionButtons(); });

    const metaDetails = el('details', { class: 'nc-meta-details' },
      el('summary', { text: '元信息' }),
      el('div', { class: 'nc-meta-fields' },
        el('label', {}, el('span', { text: '归属应用' }), appInput),
        el('label', {}, el('span', { text: '配置描述' }), descInput),
      ),
    );

    const toolbar = el('div', { class: 'nc-editor-toolbar' },
      el('label', { class: 'nc-inline-field' }, el('span', { text: '格式' }), typeSelect),
      el('div', { class: 'nc-find-box' }, findInput, findCount, btnFindPrev, btnFindNext),
      el('label', { class: 'nc-check-inline' }, wrapCheckbox, el('span', { text: '自动换行' })),
      metaDetails,
    );

    const validationBanner = el('div', { class: 'nc-banner nc-banner--error hidden', role: 'status' });
    const updateValidationBanner = () => {
      const v = validateConfigContent(nc.draft.content, nc.draft.type);
      if (v.error) {
        validationBanner.className = 'nc-banner nc-banner--error';
        setText(validationBanner, v.error);
      } else if (v.warnings.length) {
        validationBanner.className = 'nc-banner nc-banner--warn';
        setText(validationBanner, v.warnings.join('；'));
      } else {
        validationBanner.className = 'nc-banner hidden';
        setText(validationBanner, '');
      }
    };
    updateValidationBanner();

    const gutter = el('pre', { class: 'nc-gutter nc-mono', 'aria-hidden': 'true' });
    const textarea = el('textarea', {
      id: 'nacosEditorTextarea',
      class: `nc-textarea nc-mono ${nc.wrapLines ? 'nc-wrap' : ''}`,
      spellcheck: 'false',
      'aria-label': `${detail.dataId} 配置正文`,
    });
    textarea.value = nc.draft.content;
    updateLineNumbers(gutter, nc.draft.content);

    const cursorInfo = el('span', { class: 'nc-cursor-info nc-mono', text: '行 1, 列 1' });
    const updateCursor = () => {
      const pos = textarea.selectionStart || 0;
      const before = textarea.value.slice(0, pos);
      const line = before.split('\n').length;
      const col = pos - before.lastIndexOf('\n');
      setText(cursorInfo, `行 ${line}, 列 ${col}`);
    };

    const btnReset = el('button', { type: 'button', class: 'wb-button', text: '重置修改', disabled: !dirty });
    const btnReload = el('button', { type: 'button', class: 'wb-button', text: '从远端重载' });
    const btnCopy = el('button', { type: 'button', class: 'wb-button ghost', text: '复制内容' });
    const btnPublish = el('button', { id: 'btnNacosPublish', type: 'button', class: 'wb-button primary', text: '预览 Diff 并发布', disabled: !dirty || nc.saving });

    const syncActionButtons = () => {
      const changed = isDirty();
      btnReset.disabled = !changed || nc.saving;
      btnPublish.disabled = !changed || nc.saving;
    };

    const refreshFind = (jump = false) => {
      nc.findQuery = findInput.value;
      nc.findMatches = computeFindMatches(textarea.value, nc.findQuery);
      if (!nc.findMatches.length) {
        nc.findIndex = -1;
        setText(findCount, nc.findQuery ? '0/0' : '');
      } else {
        if (nc.findIndex < 0 || nc.findIndex >= nc.findMatches.length) nc.findIndex = 0;
        setText(findCount, `${nc.findIndex + 1}/${nc.findMatches.length}`);
        if (jump) jumpToFindMatch(nc.findIndex);
      }
      btnFindPrev.disabled = nc.findMatches.length === 0;
      btnFindNext.disabled = nc.findMatches.length === 0;
    };

    const jumpToFindMatch = (index) => {
      if (!nc.findMatches.length) return;
      const hit = nc.findMatches[index];
      textarea.focus();
      textarea.setSelectionRange(hit.start, hit.end);
      const lineIndex = textarea.value.slice(0, hit.start).split('\n').length - 1;
      const lineHeight = parseFloat(getComputedStyle(textarea).lineHeight) || 20;
      textarea.scrollTop = Math.max(0, lineIndex * lineHeight - textarea.clientHeight / 3);
      gutter.scrollTop = textarea.scrollTop;
      setText(findCount, `${index + 1}/${nc.findMatches.length}`);
      updateCursor();
    };

    findInput.addEventListener('input', () => { nc.findIndex = 0; refreshFind(false); });
    findInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (!nc.findMatches.length) return;
        nc.findIndex = event.shiftKey
          ? (nc.findIndex - 1 + nc.findMatches.length) % nc.findMatches.length
          : (nc.findIndex + 1) % nc.findMatches.length;
        jumpToFindMatch(nc.findIndex);
      }
    });
    btnFindPrev.addEventListener('click', () => {
      if (!nc.findMatches.length) return;
      nc.findIndex = (nc.findIndex - 1 + nc.findMatches.length) % nc.findMatches.length;
      jumpToFindMatch(nc.findIndex);
    });
    btnFindNext.addEventListener('click', () => {
      if (!nc.findMatches.length) return;
      nc.findIndex = (nc.findIndex + 1) % nc.findMatches.length;
      jumpToFindMatch(nc.findIndex);
    });
    refreshFind(false);

    textarea.addEventListener('scroll', () => { gutter.scrollTop = textarea.scrollTop; });
    textarea.addEventListener('click', updateCursor);
    textarea.addEventListener('keyup', updateCursor);
    textarea.addEventListener('input', () => {
      nc.draft.content = textarea.value;
      updateLineNumbers(gutter, textarea.value);
      updateValidationBanner();
      syncActionButtons();
      refreshFind(false);
      // Update dirty dot in sidebar without re-rendering textarea
      const activeOption = configListEl.querySelector('.nc-config-item.active .nc-config-item-head');
      if (activeOption) {
        const existingDot = activeOption.querySelector('.nc-dirty-dot');
        const changed = isDirty();
        if (changed && !existingDot) activeOption.append(el('span', { class: 'nc-dirty-dot', title: '有未保存的本地修改' }));
        else if (!changed && existingDot) existingDot.remove();
      }
    });
    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText('  ', start, end, 'end');
        textarea.dispatchEvent(new Event('input'));
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (isDirty() && !nc.saving) openPublishDiffDialog();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        findInput.focus();
        findInput.select();
      }
    });

    btnReset.addEventListener('click', () => {
      if (!nc.remoteDetail) return;
      nc.draft = {
        content: nc.remoteDetail.content,
        type: nc.remoteDetail.type,
        appName: nc.remoteDetail.appName,
        desc: nc.remoteDetail.desc,
      };
      nc.conflict = null;
      renderConfigList();
      renderMain();
      toast('已还原为远端内容', 'ok');
    });
    btnReload.addEventListener('click', () => void reloadCurrentConfig());
    btnCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(nc.draft.content);
        toast('已复制当前配置内容', 'ok');
      } catch (_) {
        toast('复制失败，请手动选中复制', 'err');
      }
    });
    btnPublish.addEventListener('click', () => openPublishDiffDialog());

    const editorShell = el('div', { class: 'nc-editor-shell' }, gutter, textarea);
    const footer = el('footer', { class: 'nc-editor-footer' },
      el('div', { class: 'nc-footer-left' }, cursorInfo, el('span', { class: 'nc-hint', text: 'Tab 缩进 2 空格 · Ctrl+S 预览发布' })),
      el('div', { class: 'nc-footer-actions' }, btnCopy, btnReset, btnReload, btnPublish),
    );

    if (validation.error) validationBanner.classList.remove('hidden');
    return [toolbar, validationBanner, editorShell, footer];
  }

  function buildDiffPane(diff, metaDiffs, dirty, validation) {
    const toggleFull = el('input', { type: 'checkbox' });
    toggleFull.checked = nc.diffFull;
    toggleFull.addEventListener('change', () => { nc.diffFull = toggleFull.checked; renderMain(); });

    const btnPublish = el('button', {
      type: 'button', class: 'wb-button primary', text: '预览确认并发布',
      disabled: !dirty || nc.saving,
      on: { click: () => openPublishDiffDialog() },
    });

    const summaryText = diff.changed
      ? `正文变更：+${diff.added} 行 / -${diff.removed} 行${metaDiffs.length ? ` · ${metaDiffs.join('；')}` : ''}`
      : metaDiffs.length ? `仅元信息变更：${metaDiffs.join('；')}` : '当前未修改，与远端完全一致';

    const bar = el('div', { class: 'nc-diff-toolbar' },
      el('span', { class: 'nc-diff-summary', text: summaryText }),
      el('div', { class: 'nc-diff-toolbar-actions' },
        el('label', { class: 'nc-check-inline' }, toggleFull, el('span', { text: '显示全文' })),
        btnPublish,
      ),
    );

    const nodes = [bar];
    if (validation.error || validation.warnings.length) {
      nodes.push(el('div', { class: `nc-banner ${validation.error ? 'nc-banner--error' : 'nc-banner--warn'}`, text: validation.error || validation.warnings.join('；') }));
    }
    nodes.push(el('div', { class: 'nc-diff-scroll' }, renderDiffBox(diff)));
    return nodes;
  }

  function buildHistoryPane(detail) {
    const h = nc.history;
    const btnReloadHistory = el('button', {
      type: 'button', class: 'wb-button', text: '刷新历史',
      disabled: h.loading,
      on: { click: () => void loadHistory(1, { force: true }) },
    });

    const bar = el('div', { class: 'nc-diff-toolbar' },
      el('span', { class: 'nc-diff-summary', text: h.loading ? '正在加载历史版本…' : `共 ${h.totalCount} 条历史记录（第 ${h.pageNo} / ${h.pagesAvailable} 页）` }),
      el('div', { class: 'nc-diff-toolbar-actions' },
        el('button', { type: 'button', class: 'wb-button ghost', text: '上一页', disabled: h.loading || h.pageNo <= 1, on: { click: () => void loadHistory(h.pageNo - 1, { force: true }) } }),
        el('button', { type: 'button', class: 'wb-button ghost', text: '下一页', disabled: h.loading || h.pageNo >= h.pagesAvailable, on: { click: () => void loadHistory(h.pageNo + 1, { force: true }) } }),
        btnReloadHistory,
      ),
    );

    const listCol = el('div', { class: 'nc-history-list' });
    if (h.loading && !h.items.length) {
      listCol.append(el('div', { class: 'sl-empty' }, el('span', { text: '正在加载历史版本…' })));
    } else if (!h.items.length) {
      listCol.append(el('div', { class: 'sl-empty' }, el('strong', { text: '暂无历史版本' }), el('span', { text: '该配置尚未产生历史修改记录。' })));
    } else {
      for (const item of h.items) {
        const meta = opTypeMeta(item.opType);
        const active = item.id === h.selectedNid;
        listCol.append(el('button', {
          type: 'button',
          class: `nc-history-item ${active ? 'active' : ''}`,
          on: { click: () => void selectHistoryItem(item) },
        },
          el('div', { class: 'nc-history-item-head' },
            el('span', { class: `nc-op-tag nc-op-tag--${meta.tone}`, text: meta.label }),
            el('span', { class: 'nc-mono nc-history-id', text: `#${item.id}` }),
            el('span', { class: 'nc-history-time', text: formatNacosTime(item.lastModifiedTime || item.createdTime) }),
          ),
          el('div', { class: 'nc-history-item-meta' },
            el('span', { text: item.srcUser ? `操作人：${item.srcUser}` : '操作人：—' }),
            item.srcIp ? el('span', { class: 'nc-mono', text: item.srcIp }) : null,
          ),
        ));
      }
    }

    const detailCol = el('div', { class: 'nc-history-detail' });
    if (h.detailLoading) {
      detailCol.append(el('div', { class: 'sl-empty' }, el('span', { text: '正在读取历史版本内容…' })));
    } else if (!h.detail) {
      detailCol.append(el('div', { class: 'sl-empty' }, el('strong', { text: '点击左侧版本查看详情' }), el('span', { text: '支持与当前远端配置对比 Diff，并可一键回滚发布。' })));
    } else {
      const hDiff = computeLineDiff(detail.content, h.detail.content);
      const canRollback = h.detail.content !== detail.content;
      const head = el('div', { class: 'nc-history-detail-head' },
        el('div', { class: 'nc-history-detail-meta' },
          el('strong', { class: 'nc-mono', text: `版本 #${h.detail.id}` }),
          el('span', { text: `${formatNacosTime(h.detail.lastModifiedTime || h.detail.createdTime)} · ${h.detail.srcUser || '—'}` }),
          el('span', { class: 'nc-mono', text: hDiff.changed ? `相对当前：+${hDiff.added} / -${hDiff.removed}` : '与当前远端内容一致' }),
        ),
        el('div', { class: 'nc-history-detail-actions' },
          el('button', {
            type: 'button', class: `sl-chip ${h.viewMode === 'diff' ? 'active' : ''}`,
            'aria-pressed': String(h.viewMode === 'diff'), text: '对比当前',
            on: { click: () => { h.viewMode = 'diff'; renderMain(); } },
          }),
          el('button', {
            type: 'button', class: `sl-chip ${h.viewMode === 'raw' ? 'active' : ''}`,
            'aria-pressed': String(h.viewMode === 'raw'), text: '查看原文',
            on: { click: () => { h.viewMode = 'raw'; renderMain(); } },
          }),
          el('button', {
            type: 'button', class: 'wb-button primary', text: '回滚到此版本',
            disabled: !canRollback || nc.saving,
            on: { click: () => openRollbackDiffDialog(h.detail) },
          }),
        ),
      );
      detailCol.append(head);
      if (h.viewMode === 'diff') {
        detailCol.append(el('div', { class: 'nc-diff-scroll' }, renderDiffBox(hDiff, { emptyText: '该历史版本与当前远端配置内容完全一致。' })));
      } else {
        detailCol.append(el('pre', { class: 'nc-raw-pre nc-mono', text: h.detail.content }));
      }
    }

    return [bar, el('div', { class: 'nc-history-grid' }, listCol, detailCol)];
  }

  function openPublishDiffDialog() {
    if (!nc.remoteDetail) return;
    const detail = nc.remoteDetail;
    const diff = computeLineDiff(detail.content, nc.draft.content);
    const metaDiffs = metadataChanges();
    const validation = validateConfigContent(nc.draft.content, nc.draft.type);

    if (validation.error) {
      toast(validation.error, 'err');
      return;
    }

    nc.pendingSave = {
      kind: 'update',
      payload: {
        mode: 'update',
        dataId: detail.dataId,
        group: detail.group,
        type: nc.draft.type,
        content: nc.draft.content,
        appName: nc.draft.appName,
        desc: nc.draft.desc,
        expectedMd5: detail.md5 || '',
        confirmed: true,
      },
    };

    setText(diffDialog.title, '确认发布 Nacos 配置变更');
    setText(diffDialog.meta, `命名空间：${nc.namespace} · Data ID：${detail.dataId} · Group：${detail.group} · 格式：${nc.draft.type.toUpperCase()}`);
    setText(diffDialog.summary, diff.changed
      ? `本次发布将新增 ${diff.added} 行、删除 ${diff.removed} 行${metaDiffs.length ? `；元信息变更：${metaDiffs.join('，')}` : ''}。`
      : `正文无变化，仅更新元信息：${metaDiffs.join('，')}。`);
    if (validation.warnings.length) {
      diffDialog.warning.classList.remove('hidden');
      setText(diffDialog.warning, `注意：${validation.warnings.join('；')}`);
    } else {
      diffDialog.warning.classList.add('hidden');
      setText(diffDialog.warning, '');
    }
    diffDialog.body.replaceChildren(renderDiffBox(diff, { emptyText: '正文无差异（仅更新配置格式或元信息）。' }));
    setText(diffDialog.status, '');
    diffDialog.status.dataset.tone = 'info';
    diffDialog.submit.disabled = false;
    setText(diffDialog.submit, '确认发布');
    openDialog('nacosDiffDialog', diffDialog.submit);
  }

  function openRollbackDiffDialog(historyItem) {
    if (!nc.remoteDetail || !historyItem) return;
    const detail = nc.remoteDetail;
    const diff = computeLineDiff(detail.content, historyItem.content);
    nc.pendingSave = {
      kind: 'rollback',
      historyId: historyItem.id,
      payload: {
        mode: 'update',
        dataId: detail.dataId,
        group: detail.group,
        type: detail.type || 'yaml',
        content: historyItem.content,
        appName: detail.appName || '',
        desc: detail.desc || '',
        expectedMd5: detail.md5 || '',
        confirmed: true,
      },
    };

    setText(diffDialog.title, `确认回滚至历史版本 #${historyItem.id}`);
    setText(diffDialog.meta, `命名空间：${nc.namespace} · Data ID：${detail.dataId} · Group：${detail.group} · 目标版本时间：${formatNacosTime(historyItem.lastModifiedTime || historyItem.createdTime)}`);
    setText(diffDialog.summary, `回滚将覆盖当前远端内容（+${diff.added} 行 / -${diff.removed} 行），并在 Nacos 生成一条新的发布记录。`);
    diffDialog.warning.classList.add('hidden');
    setText(diffDialog.warning, '');
    diffDialog.body.replaceChildren(renderDiffBox(diff));
    setText(diffDialog.status, '');
    diffDialog.status.dataset.tone = 'info';
    diffDialog.submit.disabled = false;
    setText(diffDialog.submit, '确认回滚并发布');
    openDialog('nacosDiffDialog', diffDialog.submit);
  }

  async function executePendingSave() {
    if (!nc.pendingSave || nc.saving) return;
    nc.saving = true;
    diffDialog.submit.disabled = true;
    setText(diffDialog.submit, '正在发布…');
    diffDialog.status.dataset.tone = 'info';
    setText(diffDialog.status, '正在提交到 Nacos…');
    try {
      const response = await postJson('/api/nacos/config/save', nc.pendingSave.payload, { timeout: 25000 });
      const updated = response.result?.config;
      const wasRollback = nc.pendingSave.kind === 'rollback';
      nc.pendingSave = null;
      nc.conflict = null;
      if (updated) {
        nc.remoteDetail = updated;
        nc.draft = {
          content: updated.content,
          type: updated.type || 'yaml',
          appName: updated.appName || '',
          desc: updated.desc || '',
        };
        const idx = nc.items.findIndex((item) => item.dataId === updated.dataId && item.group === updated.group);
        if (idx !== -1) {
          nc.items[idx] = { ...nc.items[idx], type: updated.type, appName: updated.appName, contentBytes: updated.contentBytes };
        }
      }
      nc.history.loadedKey = '';
      closeDialog('nacosDiffDialog');
      renderConfigList();
      renderMain();
      if (nc.subTab === 'history') void loadHistory(1, { force: true });
      toast(wasRollback ? '已回滚并发布到 Nacos' : '配置已发布到 Nacos', 'ok');
      announce('Nacos 配置发布成功');
    } catch (error) {
      diffDialog.status.dataset.tone = 'error';
      setText(diffDialog.status, error.message);
      if (error.code === 'NACOS_CONFIG_CONFLICT') {
        nc.conflict = { message: error.message };
        renderMain();
      }
      toast(error.message, 'err');
    } finally {
      nc.saving = false;
      diffDialog.submit.disabled = false;
      setText(diffDialog.submit, nc.pendingSave?.kind === 'rollback' ? '确认回滚并发布' : '确认发布');
    }
  }

  diffDialog.submit?.addEventListener('click', () => void executePendingSave());

  function openCreateDialog() {
    setText(createDialog.namespace, nc.namespace);
    createDialog.dataId.value = '';
    createDialog.group.value = nc.groupFilter || 'DEFAULT_GROUP';
    createDialog.type.value = 'yaml';
    createDialog.appName.value = '';
    createDialog.desc.value = '';
    createDialog.content.value = '';
    setText(createDialog.error, '');
    createDialog.groupList.replaceChildren(...[...new Set([...PRESET_GROUPS, ...nc.groups])].map((g) => el('option', { value: g })));
    openDialog('nacosCreateDialog', createDialog.dataId);
  }

  createDialog.form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (nc.saving) return;
    const dataId = createDialog.dataId.value.trim();
    const group = createDialog.group.value.trim();
    const type = createDialog.type.value;
    const appName = createDialog.appName.value.trim();
    const desc = createDialog.desc.value.trim();
    const content = createDialog.content.value;
    const validation = validateConfigContent(content, type);
    if (validation.error) {
      createDialog.error.dataset.tone = 'error';
      setText(createDialog.error, validation.error);
      return;
    }

    nc.saving = true;
    createDialog.submit.disabled = true;
    setText(createDialog.submit, '正在创建…');
    createDialog.error.dataset.tone = 'info';
    setText(createDialog.error, '正在校验并创建配置…');
    try {
      const response = await postJson('/api/nacos/config/save', {
        mode: 'create',
        dataId,
        group,
        type,
        content,
        appName,
        desc,
        confirmed: true,
      }, { timeout: 25000 });
      const created = response.result?.config;
      closeDialog('nacosCreateDialog');
      toast(`已创建配置 ${dataId}（${group}）`, 'ok');
      await loadConfigs({ silent: true });
      if (created) {
        nc.selectedKey = configKey(created);
        nc.remoteDetail = created;
        nc.draft = { content: created.content, type: created.type || type, appName: created.appName || '', desc: created.desc || '' };
        nc.subTab = 'edit';
        nc.conflict = null;
        setCompactView('editor');
        renderConfigList();
        renderMain();
      }
    } catch (error) {
      createDialog.error.dataset.tone = 'error';
      setText(createDialog.error, error.message);
    } finally {
      nc.saving = false;
      createDialog.submit.disabled = false;
      setText(createDialog.submit, '确认创建');
    }
  });

  document.querySelectorAll('[data-nacos-group-preset]').forEach((btn) => {
    btn.addEventListener('click', () => { createDialog.group.value = btn.dataset.nacosGroupPreset; });
  });

  async function loadConfigs({ silent = false } = {}) {
    const req = listGate.next();
    nc.loadingList = true;
    btnRefreshList.disabled = true;
    if (!nc.items.length) renderConfigList();
    try {
      const response = await postJson('/api/nacos/configs', {}, { signal: req.signal, timeout: 25000 });
      if (!req.isCurrent()) return;
      const result = response.result || {};
      nc.items = Array.isArray(result.items) ? result.items : [];
      nc.groups = Array.isArray(result.groups) ? result.groups : [];
      nc.totalCount = Number(result.totalCount) || nc.items.length;
      if (result.namespace) nc.namespace = result.namespace;
      if (result.namespaceShowName) nc.namespaceShowName = result.namespaceShowName;
      if (result.namespaceDesc !== undefined) nc.namespaceDesc = result.namespaceDesc;
      state.nacos = {
        ...state.nacos,
        connected: true,
        namespace: nc.namespace,
        namespaceShowName: nc.namespaceShowName,
        namespaceDesc: nc.namespaceDesc,
      };
      syncConnection();
      renderGroupChips();
      renderConfigList();
      if (!nc.selectedKey && nc.items.length) {
        void selectConfig(nc.items[0], { skipConfirm: true, keepCompactList: true });
      }
      if (!silent) toast(`已加载 ${nc.items.length} 条 Nacos 配置`, 'ok');
    } catch (error) {
      if (error.name === 'AbortError' || error.code === 'REQUEST_ABORTED' || !req.isCurrent()) return;
      if (error.code === 'NACOS_NOT_CONNECTED' || error.status === 401) {
        state.nacos = { ...state.nacos, connected: false };
        syncConnection();
      }
      renderConfigList();
      if (!silent) toast(error.message, 'err');
    } finally {
      if (req.isCurrent()) {
        nc.loadingList = false;
        btnRefreshList.disabled = false;
      }
    }
  }

  async function selectConfig(item, { skipConfirm = false, keepCompactList = false } = {}) {
    const key = configKey(item);
    if (key === nc.selectedKey && nc.remoteDetail && !skipConfirm) {
      if (!keepCompactList) setCompactView('editor');
      return;
    }
    if (!skipConfirm && isDirty()) {
      const ok = await confirmAction(
        '放弃未保存的修改',
        `当前配置「${nc.remoteDetail.dataId}」有未发布的本地修改，切换将丢失这些改动。确认放弃并切换吗？`,
        nc.remoteDetail.dataId,
      );
      if (!ok) return;
    }
    nc.selectedKey = key;
    nc.conflict = null;
    nc.subTab = 'edit';
    nc.history = { loadedKey: '', loading: false, pageNo: 1, pagesAvailable: 1, totalCount: 0, items: [], selectedNid: '', detail: null, detailLoading: false, viewMode: 'diff' };
    if (!keepCompactList) setCompactView('editor');
    renderConfigList();
    await loadConfigDetail(item.dataId, item.group);
  }

  async function loadConfigDetail(dataId, group) {
    const req = detailGate.next();
    nc.loadingDetail = true;
    renderMain();
    try {
      const response = await postJson('/api/nacos/config/detail', { dataId, group }, { signal: req.signal, timeout: 25000 });
      if (!req.isCurrent()) return;
      const detail = response.result?.config;
      nc.remoteDetail = detail;
      nc.draft = {
        content: detail.content,
        type: detail.type || 'yaml',
        appName: detail.appName || '',
        desc: detail.desc || '',
      };
      nc.conflict = null;
      nc.findIndex = -1;
    } catch (error) {
      if (error.name === 'AbortError' || error.code === 'REQUEST_ABORTED' || !req.isCurrent()) return;
      toast(error.message, 'err');
    } finally {
      if (req.isCurrent()) {
        nc.loadingDetail = false;
        renderConfigList();
        renderMain();
      }
    }
  }

  async function reloadCurrentConfig({ force = false } = {}) {
    if (!nc.remoteDetail) return;
    if (!force && isDirty()) {
      const ok = await confirmAction(
        '从远端重新加载',
        '重新加载将覆盖你当前的本地修改，确认继续吗？',
        nc.remoteDetail.dataId,
      );
      if (!ok) return;
    }
    await loadConfigDetail(nc.remoteDetail.dataId, nc.remoteDetail.group);
    toast('已刷新远端最新内容', 'ok');
  }

  async function ensureHistoryLoaded() {
    if (!nc.remoteDetail) return;
    const key = configKey(nc.remoteDetail);
    if (nc.history.loadedKey === key) return;
    await loadHistory(1);
  }

  async function loadHistory(pageNo = 1, { force = false } = {}) {
    if (!nc.remoteDetail) return;
    const key = configKey(nc.remoteDetail);
    if (!force && nc.history.loadedKey === key && nc.history.pageNo === pageNo) return;
    const req = historyGate.next();
    nc.history.loading = true;
    renderMain();
    try {
      const response = await postJson('/api/nacos/history', {
        dataId: nc.remoteDetail.dataId,
        group: nc.remoteDetail.group,
        pageNo,
        pageSize: 20,
      }, { signal: req.signal, timeout: 25000 });
      if (!req.isCurrent()) return;
      const result = response.result || {};
      nc.history.loadedKey = key;
      nc.history.pageNo = Number(result.pageNumber) || pageNo;
      nc.history.pagesAvailable = Math.max(1, Number(result.pagesAvailable) || 1);
      nc.history.totalCount = Number(result.totalCount) || 0;
      nc.history.items = Array.isArray(result.items) ? result.items : [];
      nc.history.selectedNid = '';
      nc.history.detail = null;
    } catch (error) {
      if (error.name === 'AbortError' || error.code === 'REQUEST_ABORTED' || !req.isCurrent()) return;
      toast(error.message, 'err');
    } finally {
      if (req.isCurrent()) {
        nc.history.loading = false;
        renderMain();
      }
    }
  }

  async function selectHistoryItem(item) {
    if (!nc.remoteDetail || !item?.id) return;
    const req = historyDetailGate.next();
    nc.history.selectedNid = item.id;
    nc.history.detail = null;
    nc.history.detailLoading = true;
    renderMain();
    try {
      const response = await postJson('/api/nacos/history/detail', {
        nid: item.id,
        dataId: nc.remoteDetail.dataId,
        group: nc.remoteDetail.group,
      }, { signal: req.signal, timeout: 25000 });
      if (!req.isCurrent()) return;
      nc.history.detail = response.result?.item || null;
    } catch (error) {
      if (error.name === 'AbortError' || error.code === 'REQUEST_ABORTED' || !req.isCurrent()) return;
      toast(error.message, 'err');
    } finally {
      if (req.isCurrent()) {
        nc.history.detailLoading = false;
        renderMain();
      }
    }
  }

  async function connectAndLoad() {
    try {
      const response = await postJson('/api/nacos/connect', {}, { timeout: 25000 });
      state.nacos = {
        connected: Boolean(response.connected),
        username: response.username || '',
        namespace: response.namespace || 'ibss-billing-test',
        namespaceShowName: response.namespaceShowName || response.namespace || 'ibss-billing-test',
        namespaceDesc: response.namespaceDesc || '',
        expiresAt: Number(response.expiresAt) || 0,
        config: response.config || state.connectionProfiles.nacos,
      };
      state.connectionProfiles.nacos = response.config || state.connectionProfiles.nacos;
      syncConnection();
      await loadConfigs({ silent: true });
    } catch (error) {
      toast(error.message, 'err');
      renderConfigList();
    }
  }

  searchInput.addEventListener('input', () => {
    nc.keyword = searchInput.value;
    renderConfigList();
  });

  btnCreate.addEventListener('click', () => {
    if (!state.nacos?.connected) {
      openConnections('nacos');
      return;
    }
    openCreateDialog();
  });
  btnRefreshList.addEventListener('click', () => {
    if (state.nacos?.connected) void loadConfigs();
    else if (state.nacos?.config?.configured || state.connectionProfiles?.nacos?.configured) void connectAndLoad();
    else openConnections('nacos');
  });
  btnConnSettings.addEventListener('click', () => openConnections('nacos'));

  async function restoreStatus() {
    try {
      const response = await getJson('/api/nacos/status');
      state.connectionProfiles.nacos = response.config || state.connectionProfiles.nacos;
      state.nacos = {
        connected: Boolean(response.connected),
        username: response.username || '',
        namespace: response.namespace || response.config?.namespace || 'ibss-billing-test',
        namespaceShowName: response.namespaceShowName || response.namespace || 'ibss-billing-test',
        namespaceDesc: response.namespaceDesc || '',
        expiresAt: Number(response.expiresAt) || 0,
        config: response.config || state.connectionProfiles.nacos,
      };
      syncConnection();
      renderConfigList();
      if (nc.active) {
        if (state.nacos.connected && !nc.items.length) {
          void loadConfigs({ silent: true });
        } else if (!state.nacos.connected && !nc.autoConnectAttempted && state.nacos.config?.configured) {
          nc.autoConnectAttempted = true;
          void connectAndLoad();
        }
      }
    } catch (_) {}
  }

  function activate() {
    nc.active = true;
    syncConnection();
    renderGroupChips();
    renderConfigList();
    renderMain();
    if (state.nacos?.connected) {
      if (!nc.items.length) void loadConfigs({ silent: true });
    } else if (!nc.autoConnectAttempted && (state.nacos?.config?.configured || state.connectionProfiles?.nacos?.configured)) {
      nc.autoConnectAttempted = true;
      void connectAndLoad();
    }
  }

  function deactivate() {
    nc.active = false;
  }

  function onConnected() {
    syncConnection();
    if (nc.active) void loadConfigs({ silent: true });
  }

  renderGroupChips();
  renderConfigList();
  renderMain();

  return { activate, deactivate, onConnected, syncConnection, restoreStatus };
}

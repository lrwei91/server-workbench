const MAX_LCS_CELLS = 2_000_000;

export function splitLines(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return [];
  return normalized.split('\n');
}

function buildCoreDiff(oldSlice, newSlice) {
  const m = oldSlice.length;
  const n = newSlice.length;
  if (!m && !n) return [];
  if (!m) return newSlice.map((text) => ({ type: 'add', text }));
  if (!n) return oldSlice.map((text) => ({ type: 'del', text }));

  if (m * n > MAX_LCS_CELLS) {
    // Bounded fallback for very large files to keep UI responsive.
    return [
      ...oldSlice.map((text) => ({ type: 'del', text })),
      ...newSlice.map((text) => ({ type: 'add', text })),
    ];
  }

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    const oldLine = oldSlice[i];
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLine === newSlice[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldSlice[i] === newSlice[j]) {
      ops.push({ type: 'eq', text: oldSlice[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      ops.push({ type: 'del', text: oldSlice[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', text: newSlice[j] });
      j += 1;
    }
  }
  while (i < m) { ops.push({ type: 'del', text: oldSlice[i] }); i += 1; }
  while (j < n) { ops.push({ type: 'add', text: newSlice[j] }); j += 1; }
  return ops;
}

export function computeLineDiff(oldText, newText, { contextLines = 3, full = false } = {}) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rawOps = [];
  for (let i = 0; i < prefix; i += 1) rawOps.push({ type: 'eq', text: oldLines[i] });
  const middleOps = buildCoreDiff(
    oldLines.slice(prefix, oldLines.length - suffix),
    newLines.slice(prefix, newLines.length - suffix),
  );
  for (const op of middleOps) rawOps.push(op);
  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) rawOps.push({ type: 'eq', text: oldLines[i] });

  let oldNo = 1;
  let newNo = 1;
  let added = 0;
  let removed = 0;
  const rows = rawOps.map((op) => {
    if (op.type === 'eq') {
      const row = { type: 'eq', oldNo, newNo, text: op.text };
      oldNo += 1;
      newNo += 1;
      return row;
    }
    if (op.type === 'del') {
      removed += 1;
      const row = { type: 'del', oldNo, newNo: null, text: op.text };
      oldNo += 1;
      return row;
    }
    added += 1;
    const row = { type: 'add', oldNo: null, newNo, text: op.text };
    newNo += 1;
    return row;
  });

  if (added === 0 && removed === 0) {
    return { changed: false, added: 0, removed: 0, hunks: [] };
  }

  if (full) {
    return { changed: true, added, removed, hunks: [{ header: `全文对比（+${added} / -${removed}）`, rows }] };
  }

  const ctx = Math.max(0, Number(contextLines) || 0);
  const changedIndices = [];
  rows.forEach((row, idx) => { if (row.type !== 'eq') changedIndices.push(idx); });

  const ranges = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(rows.length - 1, idx + ctx);
    if (ranges.length && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks = ranges.map(({ start, end }) => {
    const slice = rows.slice(start, end + 1);
    const firstOld = slice.find((r) => r.oldNo !== null)?.oldNo ?? 0;
    const firstNew = slice.find((r) => r.newNo !== null)?.newNo ?? 0;
    const oldCount = slice.filter((r) => r.oldNo !== null).length;
    const newCount = slice.filter((r) => r.newNo !== null).length;
    return {
      header: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`,
      rows: slice,
    };
  });

  return { changed: true, added, removed, hunks };
}

export function validateConfigContent(content, type = 'yaml') {
  const text = String(content ?? '');
  const fmt = String(type || 'yaml').trim().toLowerCase();
  const warnings = [];
  let error = '';

  if (fmt === 'json') {
    if (text.trim()) {
      try {
        JSON.parse(text);
      } catch (err) {
        error = `JSON 语法错误：${err.message}`;
      }
    }
  } else if (fmt === 'yaml') {
    const lines = splitLines(text);
    const tabLines = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\s*\t/.test(lines[i])) {
        tabLines.push(i + 1);
        if (tabLines.length >= 5) break;
      }
    }
    if (tabLines.length) {
      warnings.push(`YAML 第 ${tabLines.join('、')} 行存在制表符（Tab）缩进，可能导致解析失败`);
    }
  } else if (fmt === 'properties') {
    const lines = splitLines(text);
    const badLines = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
      if (!/[=:]/.test(trimmed)) {
        badLines.push(i + 1);
        if (badLines.length >= 5) break;
      }
    }
    if (badLines.length) {
      warnings.push(`Properties 第 ${badLines.join('、')} 行缺少 "=" 或 ":" 键值分隔符`);
    }
  }

  return { error, warnings };
}

export function formatNacosBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(num >= 10240 ? 1 : 2)} KiB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatNacosTime(value) {
  if (value === null || value === undefined || value === '') return '—';
  const date = typeof value === 'number' || /^\d{10,13}$/.test(String(value))
    ? new Date(Number(value) < 1e12 ? Number(value) * 1000 : Number(value))
    : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function opTypeMeta(opType) {
  const code = String(opType || '').trim().toUpperCase();
  if (code === 'I') return { code: 'I', label: '新增', tone: 'add' };
  if (code === 'D') return { code: 'D', label: '删除', tone: 'del' };
  return { code: 'U', label: '修改', tone: 'edit' };
}

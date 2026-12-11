/**
 * MQ 档案增批量消息模板、无损长整数 JSON 解析/序列化与离线预检逻辑（纯逻辑模块，零 DOM 依赖）。
 * 内置预设均为合成脱敏占位数据，字段层级与类型严格对齐档案增批量模板规范。
 */

const RAW_INT = Symbol('mqRawInt');

export const MQ_GROUPS = Object.freeze([
  { id: 'action', title: '动作与履历', hint: 'CH-02/04、UP-01/03/04/05' },
  { id: 'time', title: '时间比较与有效期', hint: 'TM-01～05' },
  { id: 'identity', title: '身份、号码与归属', hint: 'PK-03、MQ-03、OB-01～11' },
  { id: 'business', title: '状态与业务属性', hint: 'UP-01、OB-03/04/05' },
  { id: 'routing', title: '地市与分片路由', hint: 'IS-01/03/04' },
]);

export function rawInt(digits) {
  const text = String(digits).trim();
  if (!/^-?(?:0|[1-9]\d*)$/.test(text)) throw new Error('整数格式不正确');
  return Object.freeze({ [RAW_INT]: text });
}

export function isRawInt(value) {
  return Boolean(value && typeof value === 'object' && Object.hasOwn(value, RAW_INT));
}

export function rawIntText(value) {
  return isRawInt(value) ? value[RAW_INT] : String(value);
}

export function cloneMqValue(value) {
  if (isRawInt(value)) return value;
  if (Array.isArray(value)) return value.map(cloneMqValue);
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = cloneMqValue(item);
    return copy;
  }
  return value;
}

export function makeIntegerValue(text) {
  const trimmed = String(text).trim();
  if (!/^-?(?:0|[1-9]\d*)$/.test(trimmed)) throw new Error('请输入合法整数（不含小数或空格）');
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : rawInt(trimmed);
}

export function extractLogJsonShell(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) throw new Error('请输入或导入 JSON 文本');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return { text: trimmed, strippedLogWrapper: false };
  const marker = trimmed.indexOf('内容[');
  if (marker !== -1) {
    const start = marker + '内容['.length;
    const end = trimmed.lastIndexOf(']');
    if (end > start) {
      const inner = trimmed.slice(start, end).trim();
      if (inner.startsWith('{') || inner.startsWith('[')) return { text: inner, strippedLogWrapper: true };
    }
  }
  return { text: trimmed, strippedLogWrapper: false };
}

/**
 * 词法扫描 JSON：将超出 JS 安全整数范围的整数字面量替换为临时令牌以保留精度，
 * 同时记录同一 JSON 对象内重复出现的键名（对应 PK-02 检查）。
 */
export function parseLosslessMqJson(rawText) {
  const { text, strippedLogWrapper } = extractLogJsonShell(rawText);
  const tokenPrefix = `__MQ_RAW_INT_${Date.now().toString(36)}_`;
  const bigInts = new Map();
  const duplicateKeys = [];
  const stack = [];
  let rewritten = '';
  let index = 0;

  const pushContainer = (kind) => stack.push({ kind, keys: kind === 'object' ? new Set() : null, expectKey: kind === 'object', lastKey: '' });
  const top = () => stack[stack.length - 1];
  const currentPath = () => stack
    .map((frame) => (frame.kind === 'object' ? frame.lastKey : `[${frame.index ?? 0}]`))
    .filter(Boolean)
    .join('.');

  while (index < text.length) {
    const ch = text[index];
    if (/\s/.test(ch)) { rewritten += ch; index++; continue; }
    if (ch === '"') {
      let end = index + 1;
      while (end < text.length) {
        const c = text[end];
        if (c === '\\') { end += 2; continue; }
        if (c === '"') { end++; break; }
        end++;
      }
      const literal = text.slice(index, end);
      const frame = top();
      if (frame?.kind === 'object' && frame.expectKey) {
        let look = end;
        while (look < text.length && /\s/.test(text[look])) look++;
        if (text[look] === ':') {
          try {
            const keyName = JSON.parse(literal);
            frame.lastKey = keyName;
            frame.expectKey = false;
            if (frame.keys.has(keyName)) duplicateKeys.push(currentPath() || keyName);
            else frame.keys.add(keyName);
          } catch (_) {
            // 留给后续 JSON.parse 抛出标准语法错误
          }
        }
      }
      rewritten += literal;
      index = end;
      continue;
    }
    if (ch === '{') { pushContainer('object'); rewritten += ch; index++; continue; }
    if (ch === '[') { const frame = { kind: 'array', index: 0 }; stack.push(frame); rewritten += ch; index++; continue; }
    if (ch === '}' || ch === ']') { stack.pop(); rewritten += ch; index++; continue; }
    if (ch === ',') {
      const frame = top();
      if (frame?.kind === 'object') frame.expectKey = true;
      else if (frame?.kind === 'array') frame.index += 1;
      rewritten += ch;
      index++;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
      if (match) {
        const numText = match[0];
        if (!/[.eE]/.test(numText) && !Number.isSafeInteger(Number(numText))) {
          const marker = `${tokenPrefix}${bigInts.size}__`;
          bigInts.set(marker, numText);
          rewritten += JSON.stringify(marker);
        } else {
          rewritten += numText;
        }
        index += numText.length;
        continue;
      }
    }
    rewritten += ch;
    index++;
  }

  let parsed;
  try {
    parsed = JSON.parse(rewritten);
  } catch (error) {
    throw new Error(`JSON 解析失败：${error.message}`);
  }
  const restore = (node) => {
    if (typeof node === 'string' && bigInts.has(node)) return rawInt(bigInts.get(node));
    if (Array.isArray(node)) return node.map(restore);
    if (node && typeof node === 'object') {
      for (const key of Object.keys(node)) node[key] = restore(node[key]);
    }
    return node;
  };
  const value = restore(parsed);
  if (!value || typeof value !== 'object') throw new Error('MQ 消息顶层必须是 JSON 数组或 JSON 对象');
  if (Array.isArray(value) && (!value.length || !value[0] || typeof value[0] !== 'object' || Array.isArray(value[0]))) {
    throw new Error('MQ 消息数组的首个元素必须是 JSON 对象');
  }
  return {
    value,
    isArrayRoot: Array.isArray(value),
    strippedLogWrapper,
    duplicateKeys: [...new Set(duplicateKeys)],
    preservedBigIntCount: bigInts.size,
  };
}

export function stringifyLosslessMqJson(value, { compact = false, indent = 2 } = {}) {
  const pad = (depth) => (compact ? '' : ' '.repeat(depth * indent));
  const sep = compact ? ':' : ': ';
  const serialize = (node, depth) => {
    if (isRawInt(node)) return node[RAW_INT];
    if (node === null || node === undefined) return 'null';
    if (typeof node === 'number') return Number.isFinite(node) ? String(node) : 'null';
    if (typeof node === 'boolean' || typeof node === 'string') return JSON.stringify(node);
    if (Array.isArray(node)) {
      if (!node.length) return '[]';
      if (compact) return `[${node.map((item) => serialize(item, depth + 1)).join(',')}]`;
      return `[\n${node.map((item) => `${pad(depth + 1)}${serialize(item, depth + 1)}`).join(',\n')}\n${pad(depth)}]`;
    }
    const entries = Object.entries(node).filter(([, item]) => item !== undefined);
    if (!entries.length) return '{}';
    if (compact) return `{${entries.map(([k, v]) => `${JSON.stringify(k)}${sep}${serialize(v, depth + 1)}`).join(',')}}`;
    return `{\n${entries.map(([k, v]) => `${pad(depth + 1)}${JSON.stringify(k)}${sep}${serialize(v, depth + 1)}`).join(',\n')}\n${pad(depth)}}`;
  };
  return serialize(value, 0);
}

const UTC8_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23',
});

export function nowTimestamp14(date = new Date()) {
  const parts = Object.fromEntries(UTC8_PARTS.formatToParts(date).map((item) => [item.type, item.value]));
  return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
}

export function isValidTimestamp14(value) {
  if (typeof value !== 'string' || !/^\d{14}$/.test(value)) return false;
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(4, 6));
  const d = Number(value.slice(6, 8));
  const H = Number(value.slice(8, 10));
  const M = Number(value.slice(10, 12));
  const S = Number(value.slice(12, 14));
  const check = new Date(Date.UTC(y, m - 1, d, H, M, S));
  return check.getUTCFullYear() === y
    && check.getUTCMonth() === m - 1
    && check.getUTCDate() === d
    && check.getUTCHours() === H
    && check.getUTCMinutes() === M
    && check.getUTCSeconds() === S;
}

export function shiftTimestamp14(value, deltaSeconds) {
  if (!isValidTimestamp14(value)) return null;
  const base = Date.UTC(
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)) - 1,
    Number(value.slice(6, 8)),
    Number(value.slice(8, 10)),
    Number(value.slice(10, 12)),
    Number(value.slice(12, 14)),
  );
  const shifted = new Date(base + deltaSeconds * 1000);
  const two = (n) => String(n).padStart(2, '0');
  const year = String(shifted.getUTCFullYear()).padStart(4, '0');
  return `${year}${two(shifted.getUTCMonth() + 1)}${two(shifted.getUTCDate())}${two(shifted.getUTCHours())}${two(shifted.getUTCMinutes())}${two(shifted.getUTCSeconds())}`;
}

export function generateSerialId(date = new Date()) {
  const stamp = nowTimestamp14(date);
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  const tail = String(Math.floor(100000 + Math.random() * 900000));
  return `${stamp}${ms}${tail}`;
}

export function generateHistoryId(date = new Date()) {
  const suffix = String(date.getTime()).slice(-9);
  return makeIntegerValue(`90${suffix}`);
}

export function generateMessageId(prefix = 'TEST-MSG', date = new Date()) {
  const tail = String(Math.floor(1000 + Math.random() * 9000));
  return `${prefix}-${nowTimestamp14(date)}-${tail}`;
}

/** 严格保留 CRM 原始 PROD_INST 的 51 个字段顺序与类型，全部采用合成占位值。 */
function buildCrmProdInstRow({
  action = 'UPDATE',
  hisId = 0,
  statusCd = '100000',
  areaCode = '0597',
  lanId = 8,
  regionId = 57,
  paymentModeCd = '2100',
  stopStatus = '0',
  recUpdateDate = null,
  statusDate = '20261209100000',
  updateDate = '20261209100500',
  executeTime = '20261209100500',
  accNum = '18900000001',
} = {}) {
  return {
    ACCOUNT: accNum,
    ACC_NUM: accNum,
    ACC_PROD_INST_ID: 1000000001,
    ACT_DATE: null,
    ADDRESS_DESC: '',
    ADDRESS_ID: null,
    AREA_CODE: areaCode,
    BEGIN_RENT_DATE: '20260101000000',
    BILL_PROD_TYPE: '100',
    BUSI_MOD_DATE: null,
    COMMUNITY_ID: 100000001,
    CREATE_DATE: '20260101000000',
    CREATE_ORG_ID: 10,
    CREATE_STAFF: 100001,
    DISTRIBUTOR_ID: null,
    DVERSION: 1,
    EXCH_ID: null,
    EXT_ACC_PROD_INST_ID: null,
    EXT_PROD_INST_ID: null,
    FIRST_FINISH_DATE: updateDate,
    GRP_PROD_NBR: '0000000000',
    HIS_ID: hisId,
    IMPORTANT_LEVEL: null,
    LAN_ID: lanId,
    LAST_ORDER_ITEM_ID: 10000000001,
    OWNER_CUST_ID: 2000000001,
    PAYMENT_MODE_CD: paymentModeCd,
    PAY_CYCLE: '003',
    POINT_OWNER_ID: null,
    PROD_COMP_TYPE: '10',
    PROD_FUNC_TYPE: '101',
    PROD_ID: 900000001,
    PROD_INST_ID: 1000000001,
    PROD_INST_PWD: null,
    PROD_USE_TYPE: null,
    REC_UPDATE_DATE: recUpdateDate,
    REGION_ID: regionId,
    REMARK: null,
    SHARDING_ID: 2000000001,
    SRC_EXCH_CODE: null,
    STATUS_CD: statusCd,
    STATUS_DATE: statusDate,
    STOP_RENT_DATE: '21990101000000',
    STOP_STATUS: stopStatus,
    UPDATE_DATE: updateDate,
    UPDATE_STAFF: 10001,
    USE_CUST_ID: 2000000001,
    VERSION: 1,
    action,
    executeTime,
    multiArea: 'N',
  };
}

function buildForwardProdInstRow({
  actId = 2,
  hisId = 0,
  dcsStatusCd = 100000,
  areaCode = '0597',
  areaId = 597,
  recUpdateDate = '20300101000000',
  statusDate = '20261209100000',
  updateDate = '20261209100500',
  executetime = '20261209100500',
  accNbr = '18900000001',
} = {}) {
  return {
    prod_inst_id: 1000000001,
    his_id: hisId,
    act_id: actId,
    product_id: 900000001,
    owner_cust_id: 2000000001,
    acc_nbr: accNbr,
    account: accNbr,
    area_code: areaCode,
    area_id: areaId,
    common_region_id: 597,
    region_code: '57',
    product_type: '10',
    dcs_ibs_prod_type: 100,
    dcs_status_cd: dcsStatusCd,
    payment_mode_cd: '2100',
    pay_cycle: '003',
    sharding_id: 2000000001,
    create_date: '20260101000000',
    begin_rent_time: '20260101000000',
    stop_rent_time: '21990101000000',
    status_date: statusDate,
    rec_update_date: recUpdateDate,
    update_date: updateDate,
    executetime,
  };
}

export const MQ_TEMPLATES = Object.freeze([
  { id: 'crm-incre', name: '增量 · CRM 原包', topic: 'crm_to_bill_incre_topic',
    summary: '外层默认 type="11"，带地市字段。storage_rs 行内用 action 选新增、更新或删除，用 HIS_ID 区分当前与历史。' },
  { id: 'crm-batch', name: '批量 · CRM 原包', topic: 'crm_to_bill_batch_topic',
    summary: '外层默认 type、latnId、orgLatnId 为 null，isOneTransaction 为 "N"；行内操作与履历独立设置。' },
]);

export function createTemplateDocument(templateId, now = new Date()) {
  const ts = nowTimestamp14(now);
  const serialId = `${ts}001000001`;

  switch (templateId) {
    case 'crm-batch':
      return [{
        acctBalanceInfo: null,
        acctChgInfo: null,
        allOrderItems: null,
        custSoNumber: null,
        isOneTransaction: 'N',
        latnId: null,
        maps: null,
        oneTimeCharges: null,
        orderItems: null,
        orgLatnId: null,
        preEnd: null,
        sendDate: ts,
        serialId,
        storage_rs: [{
          PROD_INST: [buildCrmProdInstRow({
            action: 'UPDATE', hisId: 0, paymentModeCd: '1200', stopStatus: null, regionId: 56,
            recUpdateDate: null, statusDate: ts, updateDate: ts, executeTime: ts,
          })],
        }],
        transactionId: null,
        type: null,
      }];
    case 'crm-incre':
    default:
      return [{
        acctBalanceInfo: null,
        acctChgInfo: null,
        allOrderItems: [10000000001],
        custSoNumber: `SO${ts}01`,
        isOneTransaction: null,
        latnId: '597',
        maps: null,
        oneTimeCharges: null,
        orderItems: [],
        orgLatnId: '597',
        preEnd: null,
        sendDate: ts,
        serialId,
        storage_rs: [{
          PROD_INST: [
            buildCrmProdInstRow({ action: 'UPDATE', hisId: 0, accNum: '18900000002', recUpdateDate: null, statusDate: ts, updateDate: ts, executeTime: ts }),
          ],
        }],
        transactionId: `TX${ts}0001`,
        type: '11',
      }];
  }
}

export const MQ_TABLE_PRESETS = Object.freeze([
  { id: 'prod_inst', label: '产品实例主表', crmTable: 'PROD_INST', billTable: 'prod_inst', caseHint: 'UP-01、CH-02/04、OB-06' },
  { id: 'prod_inst_attr', label: '产品实例属性（含 IMSI）', crmTable: 'PROD_INST_ATTR', billTable: 'prod_inst_attr', caseHint: 'RS-01、OB-07/08' },
  { id: 'prod_inst_rel', label: '产品实例 A/Z 关系', crmTable: 'PROD_INST_REL', billTable: 'prod_inst_rel', caseHint: 'OB-03/04（功能 100600）' },
  { id: 'prod_inst_acct', label: '产品账户关系', crmTable: 'PROD_INST_ACCT_REL', billTable: 'prod_inst_acct', caseHint: 'OB-05 默认账户切换' },
  { id: 'account', label: '账务账户', crmTable: 'ACCOUNT', billTable: 'account', caseHint: 'OB-05' },
  { id: 'payment_plan', label: '支付方案', crmTable: 'PAYMENT_PLAN', billTable: 'payment_plan', caseHint: '银行群反查' },
  { id: 'offer_prod_inst_rel', label: '销售品-产品关系', crmTable: 'OFFER_PROD_INST_REL', billTable: 'offer_prod_inst_rel', caseHint: 'OB-01/02 成员增删' },
  { id: 'prod_offer_inst', label: '销售品实例', crmTable: 'OFFER_INST', billTable: 'prod_offer_inst', caseHint: 'OB-01/02' },
  { id: 'prod_offer_inst_attr', label: '销售品实例属性', crmTable: 'OFFER_INST_ATTR', billTable: 'prod_offer_inst_attr', caseHint: 'RS-01/02' },
  { id: 'prod_offer_inst_rel', label: '销售品实例 A/Z 关系', crmTable: 'OFFER_INST_REL', billTable: 'prod_offer_inst_rel', caseHint: 'A/Z 销售品关联' },
  { id: 'prod_offer_member_inst', label: '销售品非产品成员', crmTable: 'OFFER_OBJ_INST_REL', billTable: 'prod_offer_member_inst', caseHint: '客户/账户/银行群' },
  { id: 'vpn_phs2cdma', label: 'VPN 独立资料', crmTable: 'VPN_PHS2CDMA', billTable: 'vpn_phs2cdma', caseHint: 'OB-09 VPN 到期' },
  { id: 'ivpn_config', label: 'IVPN 独立资料', crmTable: 'IVPN_CONFIG', billTable: 'ivpn_config', caseHint: 'OB-10/11 空号码门槛' },
]);

export function createPresetRow(tableName, isForward, now = new Date()) {
  const row = buildPresetRow(tableName, isForward, now);
  if (isForward) return row;
  const rule = crmAuditRule(tableName);
  if (rule?.lan) row.LAN_ID ??= rule.lan === 'payment' ? 3 : 8;
  if (rule?.lan === 'payment') row.PAYMENT_METHOD = 2;
  if (rule?.lan === 'account') row.ACCOUNT_AREA_GRADE = undefined;
  if (rule?.status1299) row.EXT_FLAG = undefined;
  return row;
}

function buildPresetRow(tableName, isForward, now) {
  const ts = nowTimestamp14(now);
  const key = String(tableName || '').trim().toLowerCase();
  const baseAction = isForward ? { act_id: 2, his_id: 0 } : { action: 'UPDATE', HIS_ID: 0 };
  const tailTime = isForward
    ? { status_date: ts, eff_date: ts, exp_date: '20991231235959', rec_update_date: '20300101000000', update_date: ts, executetime: ts }
    : { STATUS_DATE: ts, EFF_DATE: ts, EXP_DATE: '20991231235959', REC_UPDATE_DATE: null, UPDATE_DATE: ts, executeTime: ts };

  if (key === 'prod_inst') return isForward ? buildForwardProdInstRow({ statusDate: ts, updateDate: ts, executetime: ts }) : buildCrmProdInstRow({ statusDate: ts, updateDate: ts, executeTime: ts });
  if (key === 'prod_inst_attr') {
    return isForward
      ? { prod_inst_attr_id: 3000000001, prod_inst_id: 1000000001, attr_id: 800000347, attr_value_id: null, attr_value: '460000000000001', dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { PROD_INST_ATTR_ID: 3000000001, PROD_INST_ID: 1000000001, ATTR_ID: 800000347, ATTR_VALUE_ID: null, ATTR_VALUE: '460000000000001', STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'prod_inst_rel' || key === 'prod_inst_rel_z') {
    return isForward
      ? { prod_inst_rel_id: 3100000001, prod_inst_a_id: 1000000001, prod_inst_z_id: 1000000002, relation_type_cd: '100600', role_cd: 1, dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, rel_sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { PROD_INST_REL_ID: 3100000001, A_PROD_INST_ID: 1000000001, Z_PROD_INST_ID: 1000000002, REL_TYPE: '100600', ROLE_ID: 1, STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, REL_SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'prod_inst_acct' || key === 'prod_inst_acct_rel' || key === 'prod_inst_acct_z') {
    return isForward
      ? { prod_inst_acct_id: 3200000001, prod_inst_id: 1000000001, account_id: 4000000001, def_acct_flag: '1', priority: 1, dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, rel_sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { PROD_INST_ACCT_REL_ID: 3200000001, PROD_INST_ID: 1000000001, ACCT_ID: 4000000001, DEF_ACCT_FLAG: '1', PRIORITY: 1, STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, REL_SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'account') {
    return isForward
      ? { account_id: 4000000001, cust_id: 2000000001, dcs_status_cd: 1000, area_id: 597, account_area_grade: null, sharding_id: 2000000001, ...baseAction, status_date: ts, rec_update_date: '20300101000000', update_date: ts, executetime: ts }
      : { ACCT_ID: 4000000001, CUST_ID: 2000000001, STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, ...baseAction, STATUS_DATE: ts, REC_UPDATE_DATE: null, UPDATE_DATE: ts, executeTime: ts };
  }
  if (key === 'payment_plan') {
    return isForward
      ? { payment_plan: 4100000001, account_id: 4000000001, dcs_payment_bank_id: 1, payment_account: 'PAY_TEST_0001', dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, ...baseAction, status_date: ts, rec_update_date: '20300101000000', update_date: ts, executetime: ts }
      : { PAYMENT_PLAN: 4100000001, ACCOUNT_ID: 4000000001, DCS_PAYMENT_BANK_ID: 1, PAYMENT_ACCOUNT: 'PAY_TEST_0001', STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, ...baseAction, STATUS_DATE: ts, REC_UPDATE_DATE: null, UPDATE_DATE: ts, executeTime: ts };
  }
  if (key === 'offer_prod_inst_rel' || key === 'offer_prod_inst_rel_z') {
    return isForward
      ? { offer_prod_inst_rel_id: 5000000001, prod_offer_inst_id: 6000000001, prod_inst_id: 1000000001, role_cd: 1, dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, rel_sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { OFFER_PROD_INST_REL_ID: 5000000001, OFFER_INST_ID: 6000000001, PROD_INST_ID: 1000000001, ROLE_ID: 1, STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, REL_SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'prod_offer_inst' || key === 'offer_inst') {
    return isForward
      ? { prod_offer_inst_id: 6000000001, prod_offer_id: 800000001, dcs_status_cd: 1000, area_id: 597, region_cd: 57, dcs_ibs_offer_type: 30010, offer_sub_type: null, sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { OFFER_INST_ID: 6000000001, OFFER_ID: 800000001, STATUS_CD: '1000', AREA_ID: 597, REGION_ID: 57, SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'prod_offer_inst_attr' || key === 'offer_inst_attr') {
    return isForward
      ? { prod_offer_inst_attr_id: 6100000001, prod_offer_inst_id: 6000000001, attr_id: 800000001, attr_value: '1', dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { OFFER_INST_ATTR_ID: 6100000001, OFFER_INST_ID: 6000000001, ATTR_ID: 800000001, ATTR_VALUE: '1', STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'prod_offer_inst_rel' || key === 'offer_inst_rel' || key === 'prod_offer_inst_rel_z') {
    return isForward
      ? { prod_offer_inst_rel_id: 6200000001, rela_prod_offer_inst_id: 6000000001, related_prod_offer_inst_id: 6000000002, dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, rel_sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { OFFER_INST_REL_ID: 6200000001, A_OFFER_INST_ID: 6000000001, Z_OFFER_INST_ID: 6000000002, STATUS_CD: '1000', AREA_ID: 597, SHARDING_ID: 2000000001, REL_SHARDING_ID: 2000000001, ...baseAction, ...tailTime };
  }
  if (key === 'prod_offer_member_inst' || key === 'offer_obj_inst_rel') {
    return isForward
      ? { member_inst_id: 6300000001, prod_offer_inst_id: 6000000001, member_id: 4000000001, class_id: 137, role_cd: 1, bank_serial_nbr: null, payment_account: null, dcs_status_cd: 1000, area_id: 597, sharding_id: 2000000001, ...baseAction, ...tailTime }
      : { MEMBER_INST_ID: 6300000001, PROD_OFFER_INST_ID: 6000000001, MEMBER_ID: 4000000001, CLASS_ID: 137, ROLE_CD: 1, BANK_SERIAL_NBR: null, PAYMENT_ACCOUNT: null, STATUS_CD: '1000', AREA_ID: 597, ...baseAction, ...tailTime };
  }
  if (key === 'vpn_phs2cdma') {
    return {
      ...(isForward ? { prod_offer_inst_id: 6000000001, instance_id: 1000000001, acc_nbr: '18900000001', area_code: '0597', eff_date: ts, exp_date: '20991231235959', update_date: ts, executetime: ts } : { PROD_OFFER_INST_ID: 6000000001, INSTANCE_ID: 1000000001, ACC_NBR: '18900000001', AREA_CODE: '0597', EFF_DATE: ts, EXP_DATE: '20991231235959', UPDATE_DATE: ts, executeTime: ts }),
      ...baseAction,
    };
  }
  if (key === 'ivpn_config') {
    return {
      ...(isForward ? { acc_nbr: '18900000001', relation_id: 7000000001, area_code: '0597', serv_id: 1000000001, billing_user_type: '1', eff_date: ts, exp_date: '20991231235959', update_date: ts, executetime: ts } : { ACC_NBR: '18900000001', RELATION_ID: 7000000001, AREA_CODE: '0597', SERV_ID: 1000000001, BILLING_USER_TYPE: '1', EFF_DATE: ts, EXP_DATE: '20991231235959', UPDATE_DATE: ts, executeTime: ts }),
      ...baseAction,
    };
  }
  return isForward ? { id: 1, his_id: 0, act_id: 2, update_date: ts } : { ID: 1, HIS_ID: 0, action: 'UPDATE', UPDATE_DATE: ts };
}

export const ENVELOPE_FIELD_META = Object.freeze({
  // CRM 原包外层字段
  type: { order: 1, label: '消息类型', primary: true, kind: 'select', options: [{ label: '"11"（增量）', type: 'string', value: '11' }, { label: '"10"（增量）', type: 'string', value: '10' }, { label: 'null（批量）', type: 'null', value: null }], hint: 'MQ-01：增量 "11"/"10"，批量 null' },
  latnId: { order: 2, label: '外层地市', primary: true, kind: 'text', placeholder: '如 597，批量为 null', hint: 'IS-01/03：不与行内 AREA_CODE 冲突' },
  orgLatnId: { order: 3, label: '源地市', primary: true, kind: 'text', placeholder: '如 597，批量为 null', hint: 'IS-01：批量样包通常为 null' },
  sendDate: { order: 4, label: '发送时间', primary: true, kind: 'time14', hint: '14 位串；不与 UPDATE_DATE 混用' },
  serialId: { order: 5, label: '流水号', primary: true, kind: 'serial', hint: 'RC-03：重复事件可复用' },
  custSoNumber: { order: 6, label: '客户订单号', primary: true, kind: 'text', placeholder: '批量通常为 null', hint: 'PK-03：勿残留历史订单号' },
  transactionId: { order: 7, label: '事务号', primary: true, kind: 'text', placeholder: '批量通常为 null', hint: 'PK-03 / RC-03' },
  isOneTransaction: { order: 8, label: '单事务标识', primary: true, kind: 'select', options: [{ label: 'null', type: 'null', value: null }, { label: '"N"', type: 'string', value: 'N' }, { label: '"Y"', type: 'string', value: 'Y' }], hint: '增量 null，批量 "N"' },
  // 内部转发外层字段
  message_type: { order: 1, label: '原报文类型', primary: true, kind: 'select', options: [{ label: '10801（增量）', type: 'number', value: 10801 }, { label: '10802（批量）', type: 'number', value: 10802 }], hint: '历史内部转发报文的类型。' },
  storage_mode: { order: 2, label: '承载模式', primary: true, kind: 'select', options: [{ label: '"RS"（正常）', type: 'string', value: 'RS' }, { label: '"HDFS"（异常 ERR-01）', type: 'string', value: 'HDFS' }, { label: '""（空串）', type: 'string', value: '' }], hint: 'ERR-01：非 RS 计入消息异常' },
  storage_file: { order: 3, label: '文件路径', primary: true, kind: 'text', placeholder: 'RS 模式下为空串', hint: '正常 RS 报文为 ""' },
  object_count: { order: 4, label: '对象数', primary: true, kind: 'count', hint: 'PK-01 / TSK-01：可同步总行数' },
  message_id: { order: 5, label: '内部消息标识', primary: true, kind: 'msgid', prefix: 'TEST-MSG', hint: 'E2E-01：串联消费到任务详情' },
  CrmMQID: { order: 6, label: '上游消息标识', primary: true, kind: 'msgid', prefix: 'TEST-CRM', hint: 'MQ-01：与日志 messageID 分开留证' },
  message_time: { order: 7, label: '消息时间', primary: true, kind: 'time14', hint: '14 位时间串' },
  CrmMsgStoreTime: { order: 8, label: '入库时间', primary: true, kind: 'time14', hint: '14 位时间串' },
});

const ROW_FIELD_DEFINITIONS = {
  action: { group: 'action', label: '操作类型', kind: 'select', options: [{ label: '"INSERT"（新增）', type: 'string', value: 'INSERT' }, { label: '"UPDATE"（更新）', type: 'string', value: 'UPDATE' }, { label: '"DELETE"（删除）', type: 'string', value: 'DELETE' }], hint: 'CRM 原包字符串动作' },
  act_id: { group: 'action', label: '操作码', kind: 'select', options: [{ label: '1（新增 INSERT）', type: 'number', value: 1 }, { label: '2（更新 UPDATE）', type: 'number', value: 2 }, { label: '3（删除 DELETE）', type: 'number', value: 3 }], hint: '内部转发整数动作码' },
  act_type: { group: 'action', label: '操作类型', kind: 'select', options: [], hint: '已知值来自导入时同一张表的 ACT_TYPE，保留其原始类型。' },
  his_id: { group: 'action', label: '履历 ID', kind: 'hisId', hint: '0=当前履历，非零=历史履历' },
  update_date: { group: 'time', label: '更新时间', kind: 'time14', hint: 'TM-01～05：暂定新旧比较字段' },
  status_date: { group: 'time', label: '状态生效时间', kind: 'time14', hint: '读端作生效开始，勿随意覆盖' },
  rec_update_date: { group: 'time', label: '履历结束时间', kind: 'time14', hint: '当前行 null/远未来，历史行填关闭时刻' },
  executetime: { group: 'time', label: '处理时间', kind: 'time14', hint: '14 位串，与 UPDATE_DATE 分开核对' },
  eff_date: { group: 'time', label: '生效日期', kind: 'time14', hint: 'OB-01/02/09 生效时间' },
  exp_date: { group: 'time', label: '失效日期', kind: 'time14', hint: 'OB-02/09 移除或到期时间' },
  prod_inst_id: { group: 'identity', label: '产品实例 ID', kind: 'int', hint: 'PK-03 / UP-01：非产品规格 ID' },
  acc_prod_inst_id: { group: 'identity', label: '接入产品实例 ID', kind: 'int', hint: 'PK-03：随受控实例成组替换' },
  prod_id: { group: 'identity', label: '产品规格 ID', kind: 'int', hint: '规格 ID，勿填 PROD_INST_ID' },
  product_id: { group: 'identity', label: '产品规格 ID', kind: 'int', hint: 'Bill 规格 ID，勿填 prod_inst_id' },
  owner_cust_id: { group: 'identity', label: '归属客户 ID', kind: 'int', hint: 'PK-03：常见与 SHARDING_ID 相同' },
  use_cust_id: { group: 'identity', label: '使用客户 ID', kind: 'int', hint: 'PK-03：随受控档案成组替换' },
  acc_num: { group: 'identity', label: '业务号码', kind: 'text', hint: 'OB-06：保留前导零，映射 acc_nbr' },
  acc_nbr: { group: 'identity', label: '业务号码', kind: 'text', hint: 'OB-06 / OB-10/11：IVPN 要求非空' },
  account: { group: 'identity', label: '登录账号', kind: 'text', hint: 'rate:account，非数值 ACCOUNT_ID' },
  prod_inst_attr_id: { group: 'identity', label: '产品属性行 ID', kind: 'int', hint: '属性记录主键' },
  attr_id: { group: 'business', label: '属性规格 ID', kind: 'int', hint: 'OB-07/08：IMSI 800000347 / 800000963' },
  attr_value: { group: 'business', label: '属性值', kind: 'text', hint: 'OB-07/08：换值或置空（null/"" 分测）' },
  prod_inst_rel_id: { group: 'identity', label: '产品关系 ID', kind: 'int', hint: '关系主键' },
  prod_inst_a_id: { group: 'identity', label: 'A 端产品实例 ID', kind: 'int', hint: 'OB-03/04：群主或功能接入端 A' },
  prod_inst_z_id: { group: 'identity', label: 'Z 端产品实例 ID', kind: 'int', hint: 'OB-03/04：成员或功能实例端 Z' },
  a_prod_inst_id: { group: 'identity', label: 'A 端产品实例 ID', kind: 'int', hint: 'OB-03/04' },
  z_prod_inst_id: { group: 'identity', label: 'Z 端产品实例 ID', kind: 'int', hint: 'OB-03/04' },
  relation_type_cd: { group: 'business', label: '关系类型', kind: 'select', options: [{ label: '100600（功能产品关联）', type: 'string', value: '100600' }], hint: 'OB-04：A 端接入产品 → Z 端功能产品' },
  rel_type: { group: 'business', label: '关系类型', kind: 'select', options: [{ label: '100600（功能产品关联）', type: 'string', value: '100600' }], hint: 'OB-04：A 端接入产品 → Z 端功能产品' },
  prod_inst_acct_id: { group: 'identity', label: '产品账户关系 ID', kind: 'int', hint: '账务关系主键' },
  prod_inst_acct_rel_id: { group: 'identity', label: '产品账户关系 ID', kind: 'int', hint: 'CRM 账务关系主键' },
  account_id: { group: 'identity', label: '账务账户 ID', kind: 'int', hint: '数值账户标识，非文本 ACCOUNT' },
  acct_id: { group: 'identity', label: '账务账户 ID', kind: 'int', hint: '数值账户标识，非文本 ACCOUNT' },
  cust_id: { group: 'identity', label: '客户 ID', kind: 'int', hint: '账户归属客户' },
  def_acct_flag: { group: 'business', label: '默认账户标志', kind: 'select', options: [{ label: '1', type: 'string', value: '1' }], hint: 'OB-05：模板取值，含义以目标环境字典为准' },
  priority: { group: 'business', label: '付费优先级', kind: 'int', hint: 'OB-05' },
  payment_plan: { group: 'identity', label: '支付方案 ID', kind: 'int', hint: '方案主键（不是 account_id）' },
  dcs_payment_bank_id: { group: 'identity', label: '支付银行 ID', kind: 'int', hint: '银行群组合索引入口' },
  payment_account: { group: 'identity', label: '支付账户', kind: 'text', hint: '银行群组合索引入口' },
  offer_prod_inst_rel_id: { group: 'identity', label: '订购关系 ID', kind: 'int', hint: 'OB-01/02 主键' },
  prod_offer_inst_id: { group: 'identity', label: '销售品实例 ID', kind: 'int', hint: '实例 ID，非销售品规格 ID' },
  offer_inst_id: { group: 'identity', label: '销售品实例 ID', kind: 'int', hint: '实例 ID，非销售品规格 ID' },
  prod_offer_id: { group: 'identity', label: '销售品规格 ID', kind: 'int', hint: '规格 ID，对应 offer.offer_id' },
  offer_id: { group: 'identity', label: '销售品规格 ID', kind: 'int', hint: '规格 ID，对应 offer.offer_id' },
  prod_offer_inst_attr_id: { group: 'identity', label: '销售品属性行 ID', kind: 'int', hint: '主键' },
  offer_inst_attr_id: { group: 'identity', label: '销售品属性行 ID', kind: 'int', hint: '主键' },
  prod_offer_inst_rel_id: { group: 'identity', label: '销售品关系 ID', kind: 'int', hint: '主键' },
  offer_inst_rel_id: { group: 'identity', label: '销售品关系 ID', kind: 'int', hint: '主键' },
  rela_prod_offer_inst_id: { group: 'identity', label: 'A 端销售品实例 ID', kind: 'int', hint: '销售品 A 端' },
  related_prod_offer_inst_id: { group: 'identity', label: 'Z 端销售品实例 ID', kind: 'int', hint: '销售品 Z 端' },
  a_offer_inst_id: { group: 'identity', label: 'A 端销售品实例 ID', kind: 'int', hint: '销售品 A 端' },
  z_offer_inst_id: { group: 'identity', label: 'Z 端销售品实例 ID', kind: 'int', hint: '销售品 Z 端' },
  member_inst_id: { group: 'identity', label: '非产品成员行 ID', kind: 'int', hint: 'B 版主键 / A 版索引' },
  member_id: { group: 'identity', label: '成员对象 ID', kind: 'int', hint: '随 CLASS_ID 指向客户或账户' },
  class_id: { group: 'business', label: '成员类型', kind: 'select', options: [{ label: '1（客户群）', type: 'number', value: 1 }, { label: '137（账户群）', type: 'number', value: 137 }, { label: '2001（银行群）', type: 'number', value: 2001 }], hint: '实际类码字典以目标版本为准' },
  bank_serial_nbr: { group: 'identity', label: '银行流水号', kind: 'int', hint: '银行群成员索引列' },
  instance_id: { group: 'identity', label: 'VPN 成员实例标识', kind: 'int', hint: 'OB-09：未必等同 PROD_INST_ID' },
  relation_id: { group: 'identity', label: 'IVPN 关系标识', kind: 'int', hint: 'OB-10/11 主键之一' },
  serv_id: { group: 'identity', label: '计费号码产品标识', kind: 'int', hint: 'OB-10：未必等同 PROD_INST_ID' },
  billing_user_type: { group: 'business', label: '计费用户类型', kind: 'select', options: [{ label: '1', type: 'string', value: '1' }], hint: 'OB-10：模板取值' },
  role_cd: { group: 'business', label: '成员角色', kind: 'select', options: [{ label: '1', type: 'number', value: 1 }], hint: 'OB-01/02：模板取值，角色含义以目标表为准' },
  role_id: { group: 'business', label: '成员角色', kind: 'select', options: [{ label: '1', type: 'number', value: 1 }], hint: 'OB-01/02：模板取值，角色含义以目标表为准' },
  status_cd: { group: 'business', label: '业务状态', kind: 'text', hint: 'UP-01：字符串状态码' },
  dcs_status_cd: { group: 'business', label: '业务状态', kind: 'int', hint: 'UP-01：Bill 整数状态码' },
  prod_comp_type: { group: 'business', label: '产品构成类型', kind: 'select', options: [{ label: '"10"（原子接入）', type: 'string', value: '10' }, { label: '"13"（群主）', type: 'string', value: '13' }], hint: 'OB-03：映射 Bill product_type' },
  product_type: { group: 'business', label: '产品构成类型', kind: 'select', options: [{ label: '"10"（原子接入）', type: 'string', value: '10' }, { label: '"13"（群主）', type: 'string', value: '13' }], hint: 'OB-03：影响 rate:cpp 筛选' },
  bill_prod_type: { group: 'business', label: '计费产品类型', kind: 'select', options: [{ label: '"100"（原子接入）', type: 'string', value: '100' }, { label: '"200"（功能产品）', type: 'string', value: '200' }], hint: 'OB-04：映射 dcs_ibs_prod_type' },
  dcs_ibs_prod_type: { group: 'business', label: '计费产品类型', kind: 'select', options: [{ label: '100（原子接入）', type: 'number', value: 100 }, { label: '200（功能产品）', type: 'number', value: 200 }], hint: 'OB-04：影响功能分支反查' },
  dcs_ibs_offer_type: { group: 'business', label: '计费销售品类型', kind: 'select', options: [10030, 30010, 30020, 30030].map(value => ({ label: String(value), type: 'number', value })), hint: '关系链查询中使用的类型码' },
  payment_mode_cd: { group: 'business', label: '付费模式', kind: 'select', options: ['2100', '1200', '1201'].map(value => ({ label: value, type: 'string', value })), hint: '模板取值，含义以目标环境字典为准' },
  payment_method: { group: 'business', label: '支付方式', kind: 'int' },
  ext_flag: { group: 'business', label: '扩展标识', kind: 'int' },
  pay_cycle: { group: 'business', label: '账期周期', kind: 'select', options: [{ label: '003', type: 'string', value: '003' }], hint: '模板取值，保留前导零' },
  stop_status: { group: 'business', label: '停机状态', kind: 'select', options: [{ label: '0', type: 'string', value: '0' }, { label: 'null（空值）', type: 'null', value: null }], hint: '模板取值' },
  area_code: { group: 'routing', label: '区号', kind: 'text', hint: 'IS-01/03：保留前导零（如 "0597"）' },
  lan_id: { group: 'routing', label: '本地网', kind: 'int', hint: '按目标档案填写本地网整数 ID。缺值时，已知区号可自动补值。' },
  area_id: { group: 'routing', label: '地市 ID', kind: 'int', hint: 'IS-01/04' },
  region_id: { group: 'routing', label: '区域 ID', kind: 'int', hint: '取同一条档案的区域 ID；下拉仅列当前档案或导入报文中实际出现的值。' },
  region_code: { group: 'routing', label: '区域编码', kind: 'text', hint: 'IS-01' },
  common_region_id: { group: 'routing', label: '公共区域 ID', kind: 'int', hint: 'IS-01' },
  sharding_id: { group: 'routing', label: '分片标识', kind: 'int', hint: 'PK-03：按基线实值填，勿由区号推断' },
  rel_sharding_id: { group: 'routing', label: 'Z 端分片', kind: 'int', hint: '关系表对端分片' },
  // 这些较少使用的字段在「其他字段」中显示。
  account_area_grade: { group: 'business', label: '账户区域等级', kind: 'text' },
  act_date: { label: '激活时间', kind: 'time14' },
  address_desc: { label: '地址描述', kind: 'text' },
  address_id: { label: '地址 ID', kind: 'int' },
  attr_value_id: { label: '属性值 ID', kind: 'int' },
  begin_rent_date: { label: '起租时间', kind: 'time14' },
  begin_rent_time: { label: '起租时间', kind: 'time14' },
  busi_mod_date: { label: '业务变更时间', kind: 'time14' },
  community_id: { label: '小区 ID', kind: 'int' },
  create_date: { label: '创建时间', kind: 'time14' },
  create_org_id: { label: '创建组织 ID', kind: 'int' },
  create_staff: { label: '创建人员 ID', kind: 'int' },
  distributor_id: { label: '经销商 ID', kind: 'int' },
  dversion: { label: '数据版本', kind: 'int' },
  exch_id: { label: '交换局 ID', kind: 'int' },
  ext_acc_prod_inst_id: { label: '外部接入产品实例 ID', kind: 'int' },
  ext_prod_inst_id: { label: '外部产品实例 ID', kind: 'int' },
  first_finish_date: { label: '首次竣工时间', kind: 'time14' },
  grp_prod_nbr: { label: '集团产品号码', kind: 'text' },
  important_level: { label: '重要级别', kind: 'text' },
  last_order_item_id: { label: '最近订单项 ID', kind: 'int' },
  multiarea: { label: '跨地市标识', kind: 'select', options: [{ label: 'N', type: 'string', value: 'N' }], hint: '模板取值' },
  offer_sub_type: { label: '销售品子类型', kind: 'text' },
  point_owner_id: { label: '积分归属方 ID', kind: 'int' },
  prod_func_type: { label: '产品功能类型', kind: 'select', options: [{ label: '101', type: 'string', value: '101' }], hint: '模板取值' },
  prod_inst_pwd: { label: '产品实例密码', kind: 'text' },
  prod_use_type: { label: '产品用途类型', kind: 'text' },
  region_cd: { label: '区域编码' },
  remark: { label: '备注', kind: 'text' },
  src_exch_code: { label: '源交换局编码', kind: 'text' },
  stop_rent_date: { label: '停租时间', kind: 'time14' },
  stop_rent_time: { label: '停租时间', kind: 'time14' },
  update_staff: { label: '更新人员 ID', kind: 'int' },
  version: { label: '版本号' },
};

// 工作簿1.xlsx / Sheet1!E2:E23：CRM 稽核 SQL 的行内条件，不是完整的报文协议或状态字典。
const CRM_AUDIT_RULES = Object.freeze({
  offer_obj_inst_rel: { lan: 'range', status: ['1000', '1100'] },
  offer_inst_rel: { lan: 'range', status: ['1000', '1100', '1300'] },
  offer_inst: { lan: 'range', status: ['1000', '1300', '1097'], historicStatus: ['1000', '1100', '1300', '1097', '2100'] },
  account: { lan: 'account', status: ['1000', '1100', '1300'] },
  prod_inst: { lan: 'range', status: ['100000', '120000', '140000', '109998', '109999'], historicStatus: ['100000', '120000', '140000', '109998', '109999', '110000'] },
  prod_inst_attr: { lan: 'range', status: ['1000'], historicStatus: ['1000', '1100'], attrMax: 2000000000 },
  payment_plan: { lan: 'payment', status: ['1000', '1100', '1300'], paymentMethods: [2, 9, 51, 90] },
  offer_prod_inst_rel: { lan: 'range', status: ['1000', '1100', '1299'], status1299: true },
  offer_inst_attr: { lan: 'range', status: ['1000', '1300'], historicStatus: ['1000', '1100', '1300'], attrMax: 2000000000 },
  prod_inst_acct_rel: { lan: 'range', status: ['1000', '1100'] },
  prod_inst_rel: { status: ['1000', '1100'], relTypes: ['109939', '109951', '109920', '100600', '109930', '100300'] },
});
const AUDIT_LAN_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
// Existing project examples: 厦门 3 / 龙岩 8. Do not extrapolate the other business codes.
const KNOWN_AREA_LANS = [['0592', 3], ['0597', 8]];
const PROD_INST_STATUS_LABELS = { '100000': '100000（在用）', '120000': '120000（停机）' };

function crmAuditRule(tableName) {
  const table = tableName.trim().toLowerCase();
  return Object.hasOwn(CRM_AUDIT_RULES, table) ? CRM_AUDIT_RULES[table] : null;
}

function mqAuditCode(value) {
  return typeof value === 'string' || Number.isSafeInteger(value) || isRawInt(value) ? rawIntText(value) : '';
}

function normalizeMqAreaCode(value) {
  const text = mqAuditCode(value).trim();
  return /^0?\d{3}$/.test(text) ? text.padStart(4, '0') : '';
}

export function getMqLanDefaults(rows = []) {
  const defaults = new Map(KNOWN_AREA_LANS);
  const observed = new Map();
  for (const row of rows) {
    const area = normalizeMqAreaCode(rowFieldCI(row, 'area_code'));
    const value = mqAuditCode(rowFieldCI(row, 'lan_id')).trim();
    if (!area || !/^\d+$/.test(value)) continue;
    const lan = Number(value);
    if (!observed.has(area)) observed.set(area, new Set());
    observed.get(area).add(lan);
  }
  for (const [area, values] of observed) {
    const [lan] = values;
    if (values.size === 1 && AUDIT_LAN_IDS.includes(lan)) defaults.set(area, lan);
    else defaults.delete(area);
  }
  return defaults;
}

export function fillMissingMqLanId(row, defaults) {
  const key = Object.keys(row).find(key => key.toLowerCase() === 'lan_id');
  if (key === undefined || !isBlankMqField(row[key])) return null;
  const lan = defaults.get(normalizeMqAreaCode(rowFieldCI(row, 'area_code')));
  if (lan === undefined) return null;
  row[key] = lan;
  return key;
}

export function getMqRegionOptions(envelope) {
  const values = new Map();
  for (const { tableName, rows } of getStorageEntries(envelope)) {
    const table = tableName.toLowerCase();
    if (!values.has(table)) values.set(table, new Set());
    for (const row of rows || []) {
      const region = mqAuditCode(rowFieldCI(row, 'region_id')).trim();
      if (/^\d+$/.test(region)) values.get(table).add(BigInt(region));
    }
  }
  return new Map([...values].filter(([, ids]) => ids.size).map(([table, ids]) => [table,
    [...ids].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(id => ({ type: 'number', label: String(id), value: makeIntegerValue(String(id)) })),
  ]));
}

function isMqHistoryRow(row) {
  const history = mqAuditCode(rowFieldCI(row, 'his_id'));
  return /^-?\d+$/.test(history) && BigInt(history) !== 0n;
}

function crmAuditFields(rule) {
  if (!rule) return [];
  return ['status_cd', ...(rule.lan ? ['lan_id'] : []),
    ...(rule.lan === 'account' ? ['account_area_grade'] : []),
    ...(rule.paymentMethods ? ['payment_method'] : []), ...(rule.status1299 ? ['ext_flag'] : []),
    ...(rule.attrMax ? ['attr_id'] : []), ...(rule.relTypes ? ['rel_type'] : [])];
}

export function getRowFieldMeta(key, tableName = '', actTypeOptions, { format = 'crm-raw', row, regionOptions } = {}) {
  const column = String(key || '').toLowerCase();
  if (column === 'act_type' && actTypeOptions?.length) return { ...ROW_FIELD_DEFINITIONS.act_type, options: actTypeOptions };
  const meta = ROW_FIELD_DEFINITIONS[column] || null;
  const rule = format === 'crm-raw' && crmAuditRule(tableName);
  const history = isMqHistoryRow(row);
  if (column === 'region_id' && regionOptions?.length) return { ...meta, options: regionOptions, showKnownValues: true };
  if (column === 'lan_id' && format === 'crm-raw') {
    const scope = rule?.lan === 'range' ? '工作簿稽核范围：1–10。' : rule?.lan === 'payment' ? '工作簿支付方案只取 LAN_ID = 3。'
      : rule?.lan === 'account' ? (history ? '工作簿账户历史行排除 LAN_ID = 6。' : '在用账户 LAN_ID = 6 时，区域等级须为 10。') : '';
    return { ...meta, hint: `${meta.hint}${scope}`, showKnownValues: true,
      options: AUDIT_LAN_IDS.map(value => ({ label: String(value), type: 'number', value })) };
  }
  if (!rule) return meta;
  let values, hint, labels = {};
  if (column === 'status_cd') {
    values = (history && rule.historicStatus) || rule.status;
    labels = tableName.toLowerCase() === 'prod_inst' ? PROD_INST_STATUS_LABELS : {};
    hint = `工作簿${history ? '历史' : '在用'}表稽核状态；其他状态可自定义用于测试。${rule.status1299 ? '1299 另有扩展标识条件。' : ''}`;
  } else if (column === 'payment_method' && rule.paymentMethods) {
    values = rule.paymentMethods; hint = '工作簿支付方案稽核范围。';
  } else if (column === 'rel_type' && rule.relTypes) {
    values = rule.relTypes; hint = '工作簿产品关系稽核范围。';
  } else if (column === 'account_area_grade' && rule.lan === 'account' && !history) {
    values = ['10']; hint = '只有在用账户 LAN_ID = 6 时才要求等级为 10。';
  } else if (column === 'ext_flag' && rule.status1299) {
    values = [1]; hint = '仅 STATUS_CD = 1299 时要求 EXT_FLAG = 1。';
  } else if (column === 'attr_id' && rule.attrMax) {
    hint = `${meta.hint}；工作簿稽核要求小于 ${rule.attrMax}。`;
  }
  if (values) return { ...meta, kind: 'select', hint, options: values.map(value => ({
    label: labels[value] || meta?.options?.find(option => option.value === value)?.label || String(value), type: typeof value, value,
  })) };
  return hint ? { ...meta, hint } : meta;
}

export function getEnvelope(doc, messageIndex = 0) {
  return Array.isArray(doc) ? doc[messageIndex] : doc;
}

export function detectDocumentFormat(envelope) {
  if (!envelope || typeof envelope !== 'object') return 'generic';
  if (Object.hasOwn(envelope, 'message_type') || Object.hasOwn(envelope, 'storage_mode') || Object.hasOwn(envelope, 'CrmMQID')) {
    return 'internal-forward';
  }
  if (Object.hasOwn(envelope, 'type') || Object.hasOwn(envelope, 'sendDate') || Object.hasOwn(envelope, 'serialId')) {
    return 'crm-raw';
  }
  return 'generic';
}

export function getStorageEntries(envelope) {
  if (!envelope || !Array.isArray(envelope.storage_rs)) return [];
  const entries = [];
  envelope.storage_rs.forEach((item, entryIndex) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const keys = Object.keys(item);
    for (const tableName of keys) {
      const rows = Array.isArray(item[tableName]) ? item[tableName] : null;
      entries.push({ entryIndex, tableName, rows, container: item });
    }
  });
  return entries;
}

export function getImportedActTypes(envelope) {
  const valuesByTable = new Map();
  for (const { tableName, rows } of getStorageEntries(envelope)) {
    const key = tableName.toLowerCase();
    const options = valuesByTable.get(key) || new Map();
    for (const row of rows || []) {
      const value = rowFieldCI(row, 'act_type');
      const type = valueTypeOf(value);
      if (type !== 'string' && type !== 'number') continue;
      const literal = stringifyLosslessMqJson(value, { compact: true });
      options.set(literal, { label: literal, value, type });
    }
    if (options.size) valuesByTable.set(key, options);
  }
  return new Map([...valuesByTable].map(([table, options]) => [table, [...options.values()]]));
}

export function countTotalRows(envelope) {
  return getStorageEntries(envelope).reduce((sum, entry) => sum + (entry.rows ? entry.rows.length : 0), 0);
}

export function valueTypeOf(value) {
  if (value === null) return 'null';
  if (isRawInt(value) || typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  return 'json';
}

export function getMqValueInputType(value) {
  if (value === undefined) return undefined;
  if (isRawInt(value) || Number.isInteger(value)) return 'integer';
  if (Array.isArray(value)) return 'array';
  if (value !== null && typeof value === 'object') return 'object';
  return valueTypeOf(value);
}

export const MQ_FIELD_TYPE_LABELS = Object.freeze({
  integer: '整数', number: '数值', string: '字符串', boolean: '布尔值', array: '数组', object: '对象', null: 'null',
});

export function matchesMqFieldType(value, type) {
  const actual = getMqValueInputType(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

function appendMqFieldTypeIssue(issues, label, value, type) {
  if (type && value != null && !matchesMqFieldType(value, type)) {
    issues.push({ severity: 'warn', code: 'PK-03',
      message: `${label} 应为${MQ_FIELD_TYPE_LABELS[type]}，原值为${MQ_FIELD_TYPE_LABELS[getMqValueInputType(value)]}，尚未改动` });
  }
}

function fieldMetaType(meta) {
  if (['int', 'hisId', 'count'].includes(meta?.kind)) return 'integer';
  if (['text', 'time14', 'serial', 'msgid'].includes(meta?.kind)) return 'string';
  const types = new Set((meta?.options || []).filter(({ value }) => value !== null)
    .map(({ value }) => getMqValueInputType(value)));
  return types.size === 1 ? [...types][0] : undefined;
}

export function getMqEnvelopeFieldType(key) {
  if (key === 'allOrderItems' || key === 'orderItems') return 'array';
  return Object.hasOwn(ENVELOPE_FIELD_META, key) ? fieldMetaType(ENVELOPE_FIELD_META[key]) : undefined;
}

export function getMqBillColumnType(tableName, key) {
  return BILL_COLUMN_TYPES.get(String(tableName).toLowerCase())?.get(String(key).toLowerCase());
}

const MQ_TABLE_BY_NAME = new Map(MQ_TABLE_PRESETS.flatMap(preset =>
  [[preset.crmTable.toLowerCase(), preset], [preset.billTable, preset]]));
const MQ_PRESET_TYPES = new Map();

export function getMqRowFieldType(tableName, key, format = 'crm-raw') {
  const table = String(tableName).toLowerCase();
  const column = String(key).toLowerCase();
  const preset = MQ_TABLE_BY_NAME.get(table);
  const forward = format === 'internal-forward';
  const dbType = getMqBillColumnType(preset?.billTable || table, column);
  if (forward && dbType) return dbType;
  if (preset && (forward || format === 'crm-raw')) {
    const id = `${format}:${preset.id}`;
    if (!MQ_PRESET_TYPES.has(id)) {
      const row = createPresetRow(forward ? preset.billTable : preset.crmTable, forward);
      MQ_PRESET_TYPES.set(id, new Map(Object.entries(row).flatMap(([field, value]) =>
        value == null ? [] : [[field.toLowerCase(), getMqValueInputType(value)]])));
    }
    const type = MQ_PRESET_TYPES.get(id).get(column);
    if (type) return type;
  }
  return (Object.hasOwn(ROW_FIELD_DEFINITIONS, column) ? fieldMetaType(ROW_FIELD_DEFINITIONS[column]) : undefined) || dbType;
}

export function valueToInputText(value) {
  if (value === null || value === undefined) return '';
  if (isRawInt(value)) return value[RAW_INT];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return stringifyLosslessMqJson(value, { compact: true });
}

export function parseTypedInput(rawText, type) {
  if (type === 'null') return null;
  if (type === 'string') return String(rawText ?? '');
  if (type === 'boolean') {
    const lower = String(rawText ?? '').trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0' || lower === '') return false;
    throw new Error('布尔值仅支持 true 或 false');
  }
  if (type === 'number' || type === 'integer') {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) throw new Error('数值不能为空');
    if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) return makeIntegerValue(trimmed);
    if (type === 'integer') throw new Error('请输入 JSON 整数（不带小数或前导零）');
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num)) throw new Error('数值超出表示范围');
      return num;
    }
    throw new Error('请输入合法 JSON 数值');
  }
  if (type === 'json' || type === 'array' || type === 'object') {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) throw new Error('JSON 值不能为空');
    const wrapped = parseLosslessMqJson(`{"v":${trimmed}}`);
    const value = wrapped.value.v;
    if (type !== 'json' && !matchesMqFieldType(value, type)) throw new Error(type === 'array' ? '请输入 JSON 数组' : '请输入 JSON 对象');
    return value;
  }
  throw new Error(`不支持的字段类型：${type}`);
}

export function cloneAsHistoryRow(row, isForward, now = new Date()) {
  const copy = cloneMqValue(row);
  const hisKey = Object.keys(copy).find((k) => k.toLowerCase() === 'his_id') || (isForward ? 'his_id' : 'HIS_ID');
  copy[hisKey] = generateHistoryId(now);
  if (Object.hasOwn(copy, 'act_id') || (isForward && !Object.hasOwn(copy, 'action'))) copy.act_id = 1;
  else copy.action = 'INSERT';
  const updateKey = Object.keys(copy).find((k) => k.toLowerCase() === 'update_date');
  const recKey = Object.keys(copy).find((k) => k.toLowerCase() === 'rec_update_date') || (isForward ? 'rec_update_date' : 'REC_UPDATE_DATE');
  const closeTime = (updateKey && typeof copy[updateKey] === 'string' && copy[updateKey]) ? copy[updateKey] : nowTimestamp14(now);
  copy[recKey] = closeTime;
  return copy;
}

const IDENTITY_SYNC_KEYS = new Set([
  'prod_inst_id', 'acc_prod_inst_id', 'prod_id', 'product_id',
  'owner_cust_id', 'use_cust_id', 'sharding_id', 'area_code', 'lan_id', 'area_id', 'region_id',
]);

export function syncIdentityToTable(rows, sourceIndex) {
  if (!Array.isArray(rows) || rows.length < 2 || !rows[sourceIndex]) return 0;
  const source = rows[sourceIndex];
  const entries = Object.entries(source).filter(([key, value]) => !isBlankMqField(value) && IDENTITY_SYNC_KEYS.has(key.toLowerCase()));
  let updated = 0;
  rows.forEach((row, index) => {
    if (index === sourceIndex || !row || typeof row !== 'object') return;
    for (const [key, value] of entries) {
      if (Object.hasOwn(row, key)) row[key] = cloneMqValue(value);
    }
    updated++;
  });
  return updated;
}

const MQ_ARCHIVE_RESULT_KEYS = Object.freeze({
  prod_inst: ['productInstances'],
  prod_inst_attr: ['productAttributes'],
  prod_inst_rel: ['productRelationships'],
  prod_inst_acct: ['accountRelations'],
  account: ['accounts'],
  payment_plan: ['paymentPlans'],
  offer_prod_inst_rel: ['offerRelations'],
  prod_offer_inst: ['offerInstances', 'relatedOfferInstances'],
  prod_offer_inst_attr: ['offerInstanceAttributes'],
  prod_offer_inst_rel: ['offerInstanceRelationships'],
  prod_offer_member_inst: ['offerObjectInstanceRelations', 'offerMemberInstances'],
  vpn_phs2cdma: ['vpnPhs2cdma'],
  ivpn_config: ['ivpnConfigs'],
});

// 2026-12-10 测试 PG bill_inmemory information_schema.columns：11 张表的 200 列。
// 只记录编辑所需的类别。这里是 Bill 落库表，不是 CRM 原包的线协议。
const BILL_COLUMN_TYPES = new Map(Object.entries({
  account: {
    integer: 'account_id cust_id dcs_status_cd area_id his_id message_store_time sharding_id batch_id',
    string: 'status_date rec_update_date executetime account_area_grade update_date',
  },
  offer_prod_inst_rel: {
    integer: 'offer_prod_inst_rel_id prod_offer_inst_id prod_inst_id role_cd dcs_status_cd area_id his_id message_store_time sharding_id rel_sharding_id',
    string: 'status_date eff_date exp_date rec_update_date executetime update_date batch_id',
  },
  payment_plan: {
    integer: 'payment_plan account_id dcs_payment_bank_id dcs_status_cd area_id his_id message_store_time sharding_id',
    string: 'payment_account status_date rec_update_date executetime update_date batch_id version',
  },
  prod_inst: {
    integer: 'prod_inst_id product_id dcs_status_cd area_id common_region_id owner_cust_id dcs_ibs_prod_type his_id sharding_id message_store_time',
    string: 'status_date area_code region_code payment_mode_cd pay_cycle stop_rent_time begin_rent_time account create_date rec_update_date product_type executetime update_date batch_id acc_nbr',
  },
  prod_inst_acct: {
    integer: 'prod_inst_acct_id account_id prod_inst_id dcs_status_cd area_id acct_item_type_group_id priority payment_limit his_id message_store_time sharding_id rel_sharding_id',
    string: 'status_date def_acct_flag rec_update_date executetime payment_limit_type yzf_account pay_prio charge_prio charge_type eff_date exp_date update_date batch_id',
  },
  prod_inst_attr: {
    integer: 'prod_inst_attr_id attr_id prod_inst_id dcs_status_cd area_id attr_value_id his_id message_store_time sharding_id',
    string: 'attr_value status_date eff_date exp_date rec_update_date executetime update_date batch_id',
  },
  prod_inst_rel: {
    integer: 'prod_inst_rel_id role_cd prod_inst_a_id prod_inst_z_id dcs_status_cd area_id his_id message_store_time sharding_id rel_sharding_id',
    string: 'relation_type_cd status_date eff_date exp_date rec_update_date executetime update_date batch_id',
  },
  prod_offer_inst: {
    integer: 'prod_offer_inst_id prod_offer_id dcs_status_cd area_id region_cd dcs_ibs_offer_type his_id message_store_time sharding_id',
    string: 'status_date eff_date exp_date trial_eff_date trial_exp_date rec_update_date offer_sub_type executetime update_date batch_id',
  },
  prod_offer_inst_attr: {
    integer: 'prod_offer_inst_attr_id prod_offer_inst_id attr_id dcs_status_cd area_id his_id message_store_time sharding_id',
    string: 'attr_value status_date eff_date exp_date rec_update_date executetime update_date batch_id',
  },
  prod_offer_inst_rel: {
    integer: 'prod_offer_inst_rel_id rela_prod_offer_inst_id related_prod_offer_inst_id dcs_status_cd area_id his_id message_store_time sharding_id rel_sharding_id',
    string: 'status_date eff_date exp_date rec_update_date executetime update_date batch_id',
  },
  prod_offer_member_inst: {
    integer: 'member_inst_id prod_offer_inst_id member_id role_cd dcs_status_cd area_id class_id bank_serial_nbr his_id message_store_time',
    string: 'status_date eff_date exp_date rec_update_date payment_account executetime update_date batch_id version',
  },
}).map(([table, groups]) => [table, new Map(Object.entries(groups).flatMap(([type, fields]) =>
  fields.split(' ').map(field => [field, type])))]));

const BILL_TO_CRM_FIELDS = Object.freeze({
  acc_num: 'acc_nbr',
  prod_id: 'product_id',
  status_cd: 'dcs_status_cd',
  prod_comp_type: 'product_type',
  bill_prod_type: 'dcs_ibs_prod_type',
  begin_rent_date: 'begin_rent_time',
  stop_rent_date: 'stop_rent_time',
  a_prod_inst_id: 'prod_inst_a_id',
  z_prod_inst_id: 'prod_inst_z_id',
  rel_type: 'relation_type_cd',
  role_id: 'role_cd',
  prod_inst_acct_rel_id: 'prod_inst_acct_id',
  acct_id: 'account_id',
  payment_method: 'payment_method_id',
  offer_inst_id: 'prod_offer_inst_id',
  offer_id: 'prod_offer_id',
  offer_inst_attr_id: 'prod_offer_inst_attr_id',
  offer_inst_rel_id: 'prod_offer_inst_rel_id',
  a_offer_inst_id: 'rela_prod_offer_inst_id',
  z_offer_inst_id: 'related_prod_offer_inst_id',
});

function isCurrentArchiveRow(row, schema) {
  const history = rowFieldCI(row, 'his_id');
  return rawIntText(history) === '0' || (history === undefined && schema === 'crmv3');
}

export function getMqArchiveTables(result, { includeHistory = false } = {}) {
  return MQ_TABLE_PRESETS.map((preset) => ({
    ...preset,
    rows: MQ_ARCHIVE_RESULT_KEYS[preset.id].flatMap((key) => result.data?.[key] || [])
      .filter((row) => includeHistory || isCurrentArchiveRow(row, result.schema)),
  })).filter(({ rows }) => rows.length);
}

function archiveTimestamp(value) {
  const text = rawIntText(value);
  const parts = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(text);
  if (!parts) return text;
  const [, year, month, day, hour = '00', minute = '00', second = '00', zone] = parts;
  const date = `${year}${month}${day}${hour}${minute}${second}`;
  if (!isValidTimestamp14(date)) return text;
  if (!zone || /^\+08(?::?00)?$/.test(zone)) return date;
  const offset = zone.length === 3 ? `${zone}:00` : zone;
  const instant = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`);
  return Number.isNaN(instant.getTime()) ? text : nowTimestamp14(instant);
}

function archiveFieldValue(value, key, type) {
  if (value == null) return value;
  if (key.endsWith('_DATE')) return archiveTimestamp(value);
  if (type === 'string') return rawIntText(value);
  if (type === 'integer') {
    if (typeof value === 'string' && !value.trim()) return undefined;
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error(`${key} 的整数精度不足，请核对查询结果`);
    const text = rawIntText(value).trim();
    if (/^-?\d+$/.test(text)) return makeIntegerValue(BigInt(text).toString());
    throw new Error(`${key} 的查询值不是整数，请核对来源列`);
  }
  if (type === 'number' && !matchesMqFieldType(value, type)) return parseTypedInput(rawIntText(value), type);
  return cloneMqValue(value);
}

export function createArchiveTemplateDocument(templateId, result, tableIds, { includeHistory = false, now = new Date(),
  lanDefaults = getMqLanDefaults([...(result.data?.productInstances || []), ...(result.data?.relatedProductInstances || [])]),
} = {}) {
  const tables = getMqArchiveTables(result, { includeHistory });
  const selected = tables.filter(({ id }) => tableIds.includes(id));
  if (!selected.length) throw new Error('请选择至少一张有记录的档案表');

  const doc = createTemplateDocument(templateId, now);
  const env = doc[0];
  const prodInstFields = env.storage_rs[0].PROD_INST[0];
  const isBill = result.schema === 'bill_inmemory';
  const roots = result.data.productInstances || [];
  const root = roots.find((row) => isCurrentArchiveRow(row, result.schema)) || roots[0];
  if (templateId === 'crm-incre') {
    const area = rawIntText(rowFieldCI(root, 'area_code'));
    env.latnId = /^\d+$/.test(area) ? area.replace(/^0+(?=\d)/, '') : undefined;
    env.orgLatnId = env.latnId;
    env.allOrderItems = [];
  }

  env.storage_rs = selected.map(({ id, crmTable, rows }) => {
    const fields = id === 'prod_inst' ? prodInstFields : createPresetRow(crmTable, false, now);
    const nonNullFields = new Set([...getMqNonNullRowFields(crmTable, 'crm-raw'), ...crmAuditFields(crmAuditRule(crmTable))]);
    const mappedRows = rows.map((row) => Object.fromEntries(Object.entries(fields).map(([key, sample]) => {
      if (['action', 'executeTime', 'multiArea'].includes(key)) return [key, sample];
      const column = key.toLowerCase();
      const exact = column === 'member_inst_id' && id === 'prod_offer_member_inst'
        ? rowFieldCI(row, column) ?? rowFieldCI(row, 'offer_obj_inst_rel_id') : rowFieldCI(row, column);
      let value = exact === undefined && isBill && BILL_TO_CRM_FIELDS[column]
        ? rowFieldCI(row, BILL_TO_CRM_FIELDS[column]) : exact;
      // 工作簿1.xlsx / Sheet1!E10:E11: a.region_id AS common_region_id, for PROD_INST only.
      if (isBill && id === 'prod_inst' && column === 'region_id' && isBlankMqField(exact)) {
        const commonRegion = rowFieldCI(row, 'common_region_id');
        if (!isBlankMqField(commonRegion)) value = commonRegion;
      }
      // Keep a missing field visible without emitting null, an empty string or whitespace.
      const mapped = isBlankMqField(value) && nonNullFields.has(column) ? undefined
        : archiveFieldValue(value, key, getMqRowFieldType(crmTable, key));
      return [key, mapped];
    })));
    for (const row of mappedRows) fillMissingMqLanId(row, lanDefaults);
    if (id === 'prod_inst' && templateId === 'crm-incre') {
      const ids = mappedRows.map((row) => row.LAST_ORDER_ITEM_ID).filter((id) => id != null && id !== '');
      env.allOrderItems = [...new Map(ids.map((id) => [rawIntText(id), id])).values()];
    }
    return { [crmTable]: mappedRows };
  });
  return doc;
}

function rowFieldCI(row, wantedLower) {
  if (!row || typeof row !== 'object') return undefined;
  const key = Object.keys(row).find((item) => item.toLowerCase() === wantedLower);
  return key === undefined ? undefined : row[key];
}

const PRIMARY_KEY_CANDIDATES = Object.freeze({
  prod_inst: [['prod_inst_id']],
  prod_inst_attr: [['prod_inst_attr_id']],
  prod_inst_rel: [['prod_inst_rel_id']],
  prod_inst_rel_z: [['prod_inst_rel_id']],
  prod_inst_acct: [['prod_inst_acct_id']],
  prod_inst_acct_rel: [['prod_inst_acct_rel_id']],
  prod_inst_acct_z: [['prod_inst_acct_id']],
  account: [['account_id', 'acct_id']],
  payment_plan: [['payment_plan']],
  offer_prod_inst_rel: [['offer_prod_inst_rel_id']],
  offer_prod_inst_rel_z: [['offer_prod_inst_rel_id']],
  prod_offer_inst: [['prod_offer_inst_id']],
  offer_inst: [['offer_inst_id']],
  prod_offer_inst_attr: [['prod_offer_inst_attr_id']],
  offer_inst_attr: [['offer_inst_attr_id']],
  prod_offer_inst_rel: [['prod_offer_inst_rel_id']],
  offer_inst_rel: [['offer_inst_rel_id']],
  prod_offer_inst_rel_z: [['prod_offer_inst_rel_id']],
  prod_offer_member_inst: [['member_inst_id']],
  offer_obj_inst_rel: [['member_inst_id', 'offer_obj_inst_rel_id']],
  vpn_phs2cdma: [['prod_offer_inst_id'], ['instance_id']],
  ivpn_config: [['acc_nbr'], ['relation_id']],
});

function requiredRowProtocolFields(table, format) {
  if (!Object.hasOwn(PRIMARY_KEY_CANDIDATES, table) || format === 'generic') return [];
  const fields = ['his_id', format === 'internal-forward' ? 'act_id' : 'action'];
  if (table === 'prod_inst') fields.push(format === 'crm-raw' ? 'lan_id' : 'area_id', 'area_code', 'sharding_id');
  return fields;
}

export function getMqNonNullRowFields(tableName, format) {
  const table = tableName.toLowerCase();
  const primaryKeys = Object.hasOwn(PRIMARY_KEY_CANDIDATES, table) ? PRIMARY_KEY_CANDIDATES[table].flat() : [];
  return [...primaryKeys, 'update_date', ...requiredRowProtocolFields(table, format)];
}

export function getMqNonNullEnvelopeFields(envelope) {
  const format = detectDocumentFormat(envelope);
  if (format === 'internal-forward') return ['message_type', 'storage_mode', 'object_count'];
  if (format !== 'crm-raw') return [];
  const fields = ['senddate', 'serialid'];
  if (envelope.type === '10' || envelope.type === '11') fields.push('latnid', 'orglatnid');
  return fields;
}

function isBlankMqField(value) {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

function appendCrmAuditIssues(issues, rule, row, label) {
  if (!rule) return;
  const history = isMqHistoryRow(row);
  const value = key => mqAuditCode(rowFieldCI(row, key));
  const warn = message => issues.push({ severity: 'warn', code: 'AUDIT-01', message: `${label} 未满足工作簿${history ? '历史' : '在用'}表稽核条件：${message}` });
  const statuses = (history && rule.historicStatus) || rule.status;
  const status = value('status_cd');
  if (!statuses.includes(status)) warn(`STATUS_CD 应为 ${statuses.join('、')} 之一`);
  const lan = value('lan_id');
  const lanNumber = /^-?\d+$/.test(lan) ? BigInt(lan) : null;
  if (rule.lan === 'range' && (lanNumber === null || lanNumber < 1n || lanNumber > 10n)) warn('LAN_ID 应为 1–10 的整数');
  if (rule.lan === 'payment' && lanNumber !== 3n) warn('LAN_ID 应为 3');
  if (rule.lan === 'account') {
    if (lanNumber === null) warn('LAN_ID 缺失或不是整数');
    else if (lanNumber === 6n && history) warn('账户历史行不纳入 LAN_ID = 6');
    else if (lanNumber === 6n && value('account_area_grade') !== '10') warn('在用账户 LAN_ID = 6 时 ACCOUNT_AREA_GRADE 应为 10');
  }
  const method = value('payment_method');
  if (rule.paymentMethods && !rule.paymentMethods.some(code => String(code) === method)) {
    warn(`PAYMENT_METHOD 应为 ${rule.paymentMethods.join('、')} 之一`);
  }
  if (rule.attrMax) {
    const attr = value('attr_id');
    if (!/^-?\d+$/.test(attr) || BigInt(attr) >= BigInt(rule.attrMax)) warn(`ATTR_ID 应为小于 ${rule.attrMax} 的整数`);
  }
  if (rule.relTypes && !rule.relTypes.includes(value('rel_type'))) warn(`REL_TYPE 应为 ${rule.relTypes.join('、')} 之一`);
  if (rule.status1299 && status === '1299') {
    if (value('ext_flag') !== '1') warn('STATUS_CD = 1299 时 EXT_FLAG 应为 1');
    if (!history && isBlankMqField(rowFieldCI(row, 'rec_update_date'))) warn('在用行 STATUS_CD = 1299 时 REC_UPDATE_DATE 须有值');
  }
}

export function validateMqDocument(doc, { duplicateKeys = [] } = {}) {
  const issues = [];
  if (duplicateKeys.length) {
    issues.push({ severity: 'warn', code: 'PK-02', message: `导入原文含重复键：${duplicateKeys.join('、')}（已按后值载入，请核对）` });
  }
  const messages = Array.isArray(doc) ? doc : [doc];
  if (!Array.isArray(doc)) {
    issues.push({ severity: 'info', code: 'PK-01', message: '顶层当前为单个 JSON 对象（知识库增量/批量原包与历史转发样本外层均为单元素数组 [...]）' });
  }
  const envelope = messages[0];
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    issues.push({ severity: 'error', code: 'PK-01', message: '消息元素不是有效的 JSON 对象' });
    return issues;
  }
  const format = detectDocumentFormat(envelope);
  const totalRows = countTotalRows(envelope);
  for (const [key, value] of Object.entries(envelope)) {
    // message_type has its own MQ-01 diagnostic below.
    if (key !== 'message_type') appendMqFieldTypeIssue(issues, `外层 ${key}`, value, getMqEnvelopeFieldType(key));
  }
  for (const key of getMqNonNullEnvelopeFields(envelope)) {
    if (isBlankMqField(rowFieldCI(envelope, key))) {
      const displayName = Object.keys(ENVELOPE_FIELD_META).find(name => name.toLowerCase() === key) || key;
      issues.push({ severity: 'warn', code: 'PK-03', message: `外层 ${displayName} 为空或缺失，请填写实际值` });
    }
  }

  if (format === 'internal-forward') {
    if (Object.hasOwn(envelope, 'message_type') && !Number.isInteger(envelope.message_type) && !isRawInt(envelope.message_type)) {
      issues.push({ severity: 'warn', code: 'MQ-01', message: '旧转发报文的 message_type 应为 JSON 整数；编辑器不按其数值分流。' });
    }
    if (envelope.storage_mode !== 'RS') {
      issues.push({ severity: 'warn', code: 'ERR-01', message: `storage_mode 为 ${JSON.stringify(envelope.storage_mode)}（非 "RS"，用于异常消息测试）` });
    }
    if (typeof envelope.object_count === 'number' && envelope.object_count !== totalRows) {
      issues.push({ severity: 'warn', code: 'PK-01', message: `object_count（${envelope.object_count}）与 storage_rs 实际总行数（${totalRows}）不一致` });
    }
  } else if (format === 'crm-raw') {
    if (envelope.type !== null && envelope.type !== '10' && envelope.type !== '11') {
      issues.push({ severity: 'warn', code: 'MQ-01', message: `外层 type 为 ${stringifyLosslessMqJson(envelope.type, { compact: true })}（常规增量 "11"/"10"、批量 null）` });
    }
    if (envelope.type === null && envelope.latnId !== null) {
      issues.push({ severity: 'info', code: 'PK-03', message: '外层 type 为 null（批量口径），但 latnId 非空；历史批量样本 latnId/orgLatnId 通常为 null' });
    }
    if (envelope.sendDate !== undefined && envelope.sendDate !== null && !isValidTimestamp14(envelope.sendDate)) {
      issues.push({ severity: 'warn', code: 'TM-05', message: '外层 sendDate 不是有效的 14 位数字时间字符串（YYYYMMDDHHMMSS）' });
    }
  }

  if (!Object.hasOwn(envelope, 'storage_rs')) {
    issues.push({ severity: 'warn', code: 'ERR-02', message: '外层缺少 storage_rs 字段（可用于 ERR-02 缺字段异常测试）' });
    return issues;
  }
  if (!Array.isArray(envelope.storage_rs)) {
    issues.push({ severity: 'warn', code: 'ERR-03', message: `storage_rs 当前不是数组（${valueTypeOf(envelope.storage_rs)}，可用于 ERR-03 非法结构异常测试）` });
    return issues;
  }
  if (!envelope.storage_rs.length) {
    issues.push({ severity: 'warn', code: 'MQ-04', message: 'storage_rs 为空数组 []' });
    return issues;
  }

  const seenFullKeys = new Set();
  const activeProdInstIds = new Map();
  const latn = typeof envelope.latnId === 'string' && envelope.latnId.trim() ? envelope.latnId.trim() : '';

  for (const entry of getStorageEntries(envelope)) {
    if (!entry.rows) {
      issues.push({ severity: 'warn', code: 'ERR-03', message: `表 ${entry.tableName} 的值不是行数组` });
      continue;
    }
    const lowerTable = entry.tableName.toLowerCase();
    const pkCols = Object.hasOwn(PRIMARY_KEY_CANDIDATES, lowerTable) ? PRIMARY_KEY_CANDIDATES[lowerTable] : [];
    const required = requiredRowProtocolFields(lowerTable, format);
    const auditRule = format === 'crm-raw' ? crmAuditRule(lowerTable) : null;
    entry.rows.forEach((row, rowIndex) => {
      const label = `${entry.tableName}[${rowIndex + 1}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        issues.push({ severity: 'warn', code: 'ERR-03', message: `${label} 不是 JSON 对象` });
        return;
      }
      const hisId = rowFieldCI(row, 'his_id');
      appendCrmAuditIssues(issues, auditRule, row, label);
      for (const [key, value] of Object.entries(row)) appendMqFieldTypeIssue(issues, `${label} 的 ${key}`, value, getMqRowFieldType(lowerTable, key, format));
      for (const key of required) {
        const value = rowFieldCI(row, key);
        const displayName = format === 'crm-raw' && key !== 'action' ? key.toUpperCase() : key;
        if (isBlankMqField(value)) {
          issues.push({ severity: 'warn', code: 'PK-03', message: `${label} 的 ${displayName} 为空或缺失，请填写实际值` });
        }
      }
      if (pkCols.length) {
        const resolved = pkCols.map((aliases) => {
          const found = aliases.find((col) => {
            return !isBlankMqField(rowFieldCI(row, col));
          });
          return found ? { col: found, value: rowFieldCI(row, found) } : { missing: aliases.join('/') };
        });
        const missingPk = resolved.filter((item) => item.missing).map((item) => item.missing);
        if (missingPk.length) {
          issues.push({ severity: 'warn', code: 'UP-04', message: `${label} 缺少主键定位字段：${missingPk.join(', ')}` });
        } else {
          const idPart = resolved.map((item) => rawIntText(item.value)).join(':');
          const fullKey = `${lowerTable}|${idPart}|${hisId === undefined ? '<missing>' : rawIntText(hisId)}`;
          if (seenFullKeys.has(fullKey)) {
            issues.push({ severity: 'warn', code: 'PK-02', message: `${label} 与前序行存在重复主键 + HIS_ID（${idPart} / ${hisId === undefined ? '缺失' : rawIntText(hisId)}）` });
          } else {
            seenFullKeys.add(fullKey);
          }
        }
      }
      if (lowerTable === 'prod_inst') {
        const pid = rowFieldCI(row, 'prod_inst_id');
        if (pid !== undefined && pid !== null && rawIntText(hisId) === '0') {
          const pidText = rawIntText(pid);
          activeProdInstIds.set(pidText, (activeProdInstIds.get(pidText) || 0) + 1);
        }
        const areaCode = rowFieldCI(row, 'area_code');
        if (latn && typeof areaCode === 'string' && areaCode.trim() && areaCode.replace(/^0+/, '') !== latn.replace(/^0+/, '')) {
          issues.push({ severity: 'warn', code: 'IS-03', message: `${label} 区号 AREA_CODE=${JSON.stringify(areaCode)} 与外层 latnId=${JSON.stringify(latn)} 不一致` });
        }
      }
      if (lowerTable === 'ivpn_config') {
        const nbr = rowFieldCI(row, 'acc_nbr');
        if (nbr === null || nbr === undefined || String(nbr).trim() === '') {
          issues.push({ severity: 'warn', code: 'OB-11', message: `${label} 业务号码 acc_nbr 为空（IVPN 增批量入口要求号码非空）` });
        }
      }
      const updateDate = rowFieldCI(row, 'update_date');
      if (updateDate === undefined || updateDate === null || updateDate === '') {
        issues.push({ severity: 'warn', code: 'TM-04', message: `${label} 的 UPDATE_DATE 为空或缺失` });
      } else if (!isValidTimestamp14(updateDate)) {
        issues.push({ severity: 'warn', code: 'TM-05', message: `${label} 的 UPDATE_DATE（${stringifyLosslessMqJson(updateDate, { compact: true })}）不是有效 14 位数字时间串` });
      }
    });
  }

  for (const [pid, count] of activeProdInstIds) {
    if (count > 1) {
      issues.push({ severity: 'warn', code: 'CH-02', message: `产品实例 ${pid} 在同包内有 ${count} 条 HIS_ID=0 的当前履历，请确认历史行已改为非零 HIS_ID` });
    }
  }
  return issues;
}

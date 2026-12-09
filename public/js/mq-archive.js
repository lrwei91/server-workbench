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
  {
    id: 'crm-incre-pair',
    name: '增量 · CRM 原包（在用+历史双行）',
    shortName: '增量原包',
    topic: 'crm_to_bill_incre_topic',
    format: 'crm-raw',
    summary: '对应增量样包 01：type="11"、外层带 latnId/orgLatnId，PROD_INST 含在用 UPDATE（HIS_ID=0）与历史 INSERT 两行（完整 51 列）。',
  },
  {
    id: 'crm-batch-active',
    name: '批量 · CRM 原包（在用 UPDATE）',
    shortName: '批量原包（在用）',
    topic: 'crm_to_bill_batch_topic',
    format: 'crm-raw',
    summary: '对应批量样包 03：type/latnId/orgLatnId 均为 null，isOneTransaction="N"，PROD_INST 含单条在用 UPDATE（HIS_ID=0）。',
  },
  {
    id: 'crm-batch-history',
    name: '批量 · CRM 原包（历史 INSERT）',
    shortName: '批量原包（历史）',
    topic: 'crm_to_bill_batch_topic',
    format: 'crm-raw',
    summary: '对应批量样包 02：type/latnId 均为 null，PROD_INST 含单条历史履历 INSERT（非零 HIS_ID，带 REC_UPDATE_DATE）。',
  },
  {
    id: 'fwd-incre',
    name: '增量 · 内部转发（10801）',
    shortName: '增量转发 10801',
    topic: '内部执行队列（message_type=10801）',
    format: 'internal-forward',
    summary: '参考历史内部转发结构：message_type=10801、storage_mode="RS"，行内采用 act_id（1/2/3）与小写 Bill 列名。',
  },
  {
    id: 'fwd-batch',
    name: '批量 · 内部转发（10802）',
    shortName: '批量转发 10802',
    topic: '内部执行队列（message_type=10802）',
    format: 'internal-forward',
    summary: '参考历史内部转发结构：message_type=10802、storage_mode="RS"，单条在用更新行（act_id=2、his_id=0）。',
  },
]);

export function createTemplateDocument(templateId, now = new Date()) {
  const ts = nowTimestamp14(now);
  const earlier = shiftTimestamp14(ts, -300) || '20261209100000';
  const serialId = `${ts}001000001`;
  const historyId = 90000000001;

  switch (templateId) {
    case 'crm-batch-active':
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
    case 'crm-batch-history':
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
            action: 'INSERT', hisId: historyId, statusCd: '120000', paymentModeCd: '1201',
            recUpdateDate: ts, statusDate: earlier, updateDate: ts, executeTime: ts,
          })],
        }],
        transactionId: null,
        type: null,
      }];
    case 'fwd-incre':
      return [{
        CrmMQID: `TEST-CRM-${ts}-0001`,
        message_id: `TEST-MSG-${ts}-0001`,
        message_type: 10801,
        storage_mode: 'RS',
        storage_file: '',
        CrmMsgStoreTime: ts,
        message_time: ts,
        object_count: 2,
        storage_rs: [{
          prod_inst: [
            buildForwardProdInstRow({ actId: 2, hisId: 0, accNbr: '18900000002', statusDate: ts, updateDate: ts, executetime: ts, recUpdateDate: '20300101000000' }),
            buildForwardProdInstRow({ actId: 1, hisId: historyId, accNbr: '18900000001', statusDate: earlier, updateDate: ts, executetime: ts, recUpdateDate: ts }),
          ],
        }],
      }];
    case 'fwd-batch':
      return [{
        CrmMQID: `TEST-CRM-${ts}-0002`,
        message_id: `TEST-MSG-${ts}-0002`,
        message_type: 10802,
        storage_mode: 'RS',
        storage_file: '',
        CrmMsgStoreTime: ts,
        message_time: ts,
        object_count: 1,
        storage_rs: [{
          prod_inst: [
            buildForwardProdInstRow({ actId: 2, hisId: 0, accNbr: '18900000001', statusDate: ts, updateDate: ts, executetime: ts, recUpdateDate: '20300101000000' }),
          ],
        }],
      }];
    case 'crm-incre-pair':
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
            buildCrmProdInstRow({ action: 'INSERT', hisId: historyId, accNum: '18900000001', recUpdateDate: ts, statusDate: earlier, updateDate: ts, executeTime: ts }),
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
  message_type: { order: 1, label: '内部类型', primary: true, kind: 'select', options: [{ label: '10801（增量，整数）', type: 'number', value: 10801 }, { label: '10802（批量，整数）', type: 'number', value: 10802 }], hint: 'MQ-01：按整数判别增/批量' },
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
  relation_type_cd: { group: 'business', label: '关系类型', kind: 'text', hint: 'OB-04：功能产品 100600，勿混 109920' },
  rel_type: { group: 'business', label: '关系类型', kind: 'text', hint: 'OB-04：功能产品 100600' },
  prod_inst_acct_id: { group: 'identity', label: '产品账户关系 ID', kind: 'int', hint: '账务关系主键' },
  prod_inst_acct_rel_id: { group: 'identity', label: '产品账户关系 ID', kind: 'int', hint: 'CRM 账务关系主键' },
  account_id: { group: 'identity', label: '账务账户 ID', kind: 'int', hint: '数值账户标识，非文本 ACCOUNT' },
  acct_id: { group: 'identity', label: '账务账户 ID', kind: 'int', hint: '数值账户标识，非文本 ACCOUNT' },
  cust_id: { group: 'identity', label: '客户 ID', kind: 'int', hint: '账户归属客户' },
  def_acct_flag: { group: 'business', label: '默认账户标志', kind: 'text', hint: 'OB-05：默认账户切换核对列' },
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
  billing_user_type: { group: 'business', label: '计费用户类型', kind: 'text', hint: 'OB-10' },
  role_cd: { group: 'business', label: '成员角色', kind: 'int', hint: 'OB-01/02' },
  role_id: { group: 'business', label: '成员角色', kind: 'int', hint: 'OB-01/02' },
  status_cd: { group: 'business', label: '业务状态', kind: 'text', hint: 'UP-01：字符串状态码' },
  dcs_status_cd: { group: 'business', label: '业务状态', kind: 'int', hint: 'UP-01：Bill 整数状态码' },
  prod_comp_type: { group: 'business', label: '产品构成类型', kind: 'select', options: [{ label: '"10"（原子接入）', type: 'string', value: '10' }, { label: '"13"（群主）', type: 'string', value: '13' }], hint: 'OB-03：映射 Bill product_type' },
  product_type: { group: 'business', label: '产品构成类型', kind: 'select', options: [{ label: '"10"（原子接入）', type: 'string', value: '10' }, { label: '"13"（群主）', type: 'string', value: '13' }], hint: 'OB-03：影响 rate:cpp 筛选' },
  bill_prod_type: { group: 'business', label: '计费产品类型', kind: 'select', options: [{ label: '"100"（原子接入）', type: 'string', value: '100' }, { label: '"200"（功能产品）', type: 'string', value: '200' }], hint: 'OB-04：映射 dcs_ibs_prod_type' },
  dcs_ibs_prod_type: { group: 'business', label: '计费产品类型', kind: 'select', options: [{ label: '100（原子接入）', type: 'number', value: 100 }, { label: '200（功能产品）', type: 'number', value: 200 }], hint: 'OB-04：影响功能分支反查' },
  dcs_ibs_offer_type: { group: 'business', label: '计费销售品类型', kind: 'int', hint: '如 10030 / 30010 / 30020 / 30030' },
  payment_mode_cd: { group: 'business', label: '付费模式', kind: 'text', hint: '如 "2100" / "1200" / "1201"' },
  pay_cycle: { group: 'business', label: '账期周期', kind: 'text', hint: '如 "003"' },
  stop_status: { group: 'business', label: '停机状态', kind: 'text', hint: '如 "0" 或 null' },
  area_code: { group: 'routing', label: '区号', kind: 'text', hint: 'IS-01/03：保留前导零（如 "0597"）' },
  lan_id: { group: 'routing', label: '本地网', kind: 'int', hint: 'IS-01/04：如龙岩 8、厦门 3' },
  area_id: { group: 'routing', label: '地市 ID', kind: 'int', hint: 'IS-01/04' },
  region_id: { group: 'routing', label: '区域 ID', kind: 'int', hint: 'IS-01' },
  region_code: { group: 'routing', label: '区域编码', kind: 'text', hint: 'IS-01' },
  common_region_id: { group: 'routing', label: '公共区域 ID', kind: 'int', hint: 'IS-01' },
  sharding_id: { group: 'routing', label: '分片标识', kind: 'int', hint: 'PK-03：按基线实值填，勿由区号推断' },
  rel_sharding_id: { group: 'routing', label: 'Z 端分片', kind: 'int', hint: '关系表对端分片' },
};

export function getRowFieldMeta(key) {
  return ROW_FIELD_DEFINITIONS[String(key || '').toLowerCase()] || null;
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
  if (type === 'number') {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) throw new Error('数值不能为空；若需表示空请切换到 null 类型');
    if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) return makeIntegerValue(trimmed);
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num)) throw new Error('数值超出表示范围');
      return num;
    }
    throw new Error('请输入合法 JSON 数值');
  }
  if (type === 'json') {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed) throw new Error('JSON 值不能为空');
    const wrapped = parseLosslessMqJson(`{"v":${trimmed}}`);
    return wrapped.value.v;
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
  const entries = Object.entries(source).filter(([key]) => IDENTITY_SYNC_KEYS.has(key.toLowerCase()));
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

  if (format === 'internal-forward') {
    if (![10801, 10802].includes(envelope.message_type)) {
      issues.push({ severity: 'warn', code: 'MQ-01', message: `message_type 当前为 ${stringifyLosslessMqJson(envelope.message_type, { compact: true })}（常规为整数 10801 增量 / 10802 批量）` });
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
    const pkCols = PRIMARY_KEY_CANDIDATES[lowerTable] || [];
    entry.rows.forEach((row, rowIndex) => {
      const label = `${entry.tableName}[${rowIndex + 1}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        issues.push({ severity: 'warn', code: 'ERR-03', message: `${label} 不是 JSON 对象` });
        return;
      }
      const hisId = rowFieldCI(row, 'his_id');
      if (pkCols.length) {
        const resolved = pkCols.map((aliases) => {
          const found = aliases.find((col) => {
            const v = rowFieldCI(row, col);
            return v !== undefined && v !== null && v !== '';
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

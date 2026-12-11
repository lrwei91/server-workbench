# MQ 档案编辑：CRM 档案稽核条件

规则来自《工作簿1.xlsx》`Sheet1` 的 `select_sql` 列。在「MQ 档案编辑」中，CRM 增量、批量原包按表名和 `HIS_ID`（0 为在用，非零为历史）提示行内稽核条件，状态和有明确取值范围的字段提供下拉选项。超范围值仍可自定义输入、复制和下载，用于异常报文测试；提示表示该行不满足这份工作簿的取数条件，不代表 MQ 会拒收。

| 工作簿行 | CRM 表 | 地市或其他行内条件 |
| --- | --- | --- |
| E2–E7 | `OFFER_OBJ_INST_REL`、`OFFER_INST_REL`、`OFFER_INST` | `LAN_ID` 1–10；`OFFER_INST` 在用和历史的状态集合不同 |
| E8–E9 | `ACCOUNT` | 在用 `LAN_ID = 6` 时，`ACCOUNT_AREA_GRADE = 10`；历史排除 `LAN_ID = 6` |
| E10–E13 | `PROD_INST`、`PROD_INST_ATTR` | `LAN_ID` 1–10；属性 `ATTR_ID < 2000000000`；两表状态均区分在用与历史 |
| E14–E15 | `PAYMENT_PLAN` | `LAN_ID = 3`；`PAYMENT_METHOD` 为 2、9、51、90 |
| E16–E17 | `OFFER_PROD_INST_REL` | `LAN_ID` 1–10；状态 1299 要 `EXT_FLAG = 1`，在用行还要有 `REC_UPDATE_DATE` |
| E18–E21 | `OFFER_INST_ATTR`、`PROD_INST_ACCT_REL` | `LAN_ID` 1–10；销售品属性 `ATTR_ID < 2000000000`，且状态区分在用与历史 |
| E22–E23 | `PROD_INST_REL` | 只核对状态和 `REL_TYPE`，不套用 `LAN_ID` 1–10 |

上述各表的状态码都按所在行的规则取用；下拉选项不是完整业务字典。回填档案时保留查到的非空值，即便超出稽核范围也不改值、不滤掉行。必填或稽核相关字段缺失时留待填写，下面的本地网默认值是例外。

普通实例档案查询、INSERT 导出和 Redis 同步不因这份工作簿改变。工作簿 `E1` 的稽核 `UPDATE_DATE` 时间窗口、历史表取最近三个月、VPN/IVPN 的到期窗口和依赖规格表的 JOIN 都属于数据库取数条件，离线报文预检不执行这些查询，也不把 SQL 输出的 `COALESCE`/`IFNULL` 当成 MQ 字段默认值。

## 字段类型

- MQ 编辑器按表、列和报文格式确定值的录入类型，类型只读。CRM 原包优先用对应报文模板的类型，例如 `STATUS_CD`、`BILL_PROD_TYPE`、`AREA_CODE`、`PAY_CYCLE` 都是字符串；内部转发的 `dcs_status_cd`、`dcs_ibs_prod_type` 是整数。时间在报文中仍用字符串，长整数保留原始数字精度。
- 2026-12-10 在测试 PostgreSQL `bill_cnos_jftest` 的 `bill_inmemory` 中只读核对了 13 张编辑器预设表，目录返回 11 张、200 列。未在该连接的可见目录中找到 `vpn_phs2cdma`、`ivpn_config`，这两张的已知字段仍用内置报文模板。工程库结构及 CRM 源库字段类型不在该次数据库核对范围内。
- 库表扩展字段按已核对的列类型录入，例如 `account.batch_id` 是整数，`prod_inst.batch_id` 是字符串。没有已知类型的导入字段保留原值类型；手动新增的未知字段按字符串录入。导入原文不会自动改型；已知类型不一致时有预检提示，修正值后按固定类型输出。允许空值的已知字段仍可置 `null`，重新设值时回到该字段的固定类型。

## 本地网和区域 ID

- **`LAN_ID`**：CRM 原包主控列出工作簿出现的 `1–10`，也可自定义；支付方案仍按 `LAN_ID = 3` 预检。查询回填或编辑区号时，仅为缺值补默认。内置已知对照为 `0592 → 3`（厦门）、`0597 → 8`（龙岩）。本次查到的产品档案如果有唯一的 `AREA_CODE` / `LAN_ID` 配对，优先用档案对照；同一区号出现冲突或无已知对照则留空。不拿 Bill 的 `AREA_ID` 或区号尾数直接当 `LAN_ID`。
- **`PROD_INST.REGION_ID`**：CRM 来源直接读 `region_id`；从 Bill 回填时，可读同一条 `bill_inmemory.prod_inst.common_region_id`（工作簿 `E10/E11` 中的 `a.region_id AS common_region_id`）。不从区号或 `region_code` 推算，也不套用销售品的 `region_cd`。下拉列当前载入档案或导入报文中同一张表出现过的区域值，无样本时可手输。

### 查某条产品档案的区域 ID

连接工程 Doris `cnosqf`，将 `123` 换成实际产品实例 ID。结果是 CRM 同步表的档案值。

```sql
SELECT prod_inst_id, area_code, region_id
FROM cnosqf.prod_inst_crm
WHERE prod_inst_id = 123;
```

如果要整理下拉候选，可在同一连接按目标区号查看档案中出现过的 `REGION_ID`。例如把 `'0597'` 换成实际区号：

```sql
SELECT DISTINCT region_id
FROM cnosqf.prod_inst_crm
WHERE area_code = '0597' AND region_id IS NOT NULL
ORDER BY region_id;
```

第二条 SQL 的结果是当前档案取值，不是完整区域字典。若要穷举未被任何档案使用的区域，需以目标环境的 CRM 区域配置字典为准。

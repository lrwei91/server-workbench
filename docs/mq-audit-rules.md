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

上述各表的状态码都按所在行的规则取用；下拉选项不是完整业务字典。回填档案时保留查到的非空值，即便超出稽核范围也不改值、不滤掉行。必填或稽核相关字段为空时留待填写，其他字段仍可保留原样。`LAN_ID` 与报文区号 `AREA_CODE` 及 Bill `AREA_ID` 分开处理，不从后两者推填。

普通实例档案查询、INSERT 导出和 Redis 同步不因这份工作簿改变。工作簿 `E1` 的稽核 `UPDATE_DATE` 时间窗口、历史表取最近三个月、VPN/IVPN 的到期窗口和依赖规格表的 JOIN 都属于数据库取数条件，离线报文预检不执行这些查询，也不把 SQL 输出的 `COALESCE`/`IFNULL` 当成 MQ 字段默认值。

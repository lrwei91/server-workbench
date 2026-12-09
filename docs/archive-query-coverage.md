# 实例档案查询覆盖

2026-10-22更新：档案查询页可选择测试环境 PostgreSQL `bill_inmemory` 或工程环境 Voyage（`bill_inmemory` / `crmv3` Schema）；MySQL/UDAL 只作为配置库，不再作为档案来源。下文样本数字与工程导出描述保留为历史排查证据，不表示实时数据。新增独立关系诊断见 [档案查询与关系链](./archive-relations.md)。

## 结论与样本

`6390648110` 的本地 PG 与 Redis 差异中，确实有查询覆盖遗漏的证据；但“本地缺失”也可能来自工程库已清理的历史版本、导入范围或 Redis 生成规则，最终原因以重新读取工程库为准。

此前预览的 **477 条缺失是分组内记录出现次数**。同一档案在 First/Second/Fourth Step 重复出现。合并分组后，按固定表的 **业务 ID + his_id** 统计，共 316 个版本，本地 PG 缺少 210 个版本：

| 固定表 | Redis 唯一版本数 | 本地 PG 缺失版本数 |
| --- | ---: | ---: |
| prod_inst | 56 | 38 |
| prod_inst_attr | 32 | 9 |
| prod_inst_rel | 34 | 0 |
| prod_inst_acct | 2 | 0 |
| prod_offer_inst | 36 | 31 |
| prod_offer_inst_attr | 118 | 97 |
| prod_offer_inst_rel | 17 | 17 |
| offer_prod_inst_rel | 20 | 17 |
| account | 1 | 1 |

这些数字来自此次已有样本，非工程库实时查询结果。

## 查询覆盖

当前入口：**实例查档案 → 测试 PostgreSQL bill_inmemory 或工程 Voyage**。测试环境档案查 PG、配置查 MySQL/UDAL；工程环境档案与配置均经 Voyage，两类来源不混用。

1. 根 `prod_inst` 保留同一 ID 的全部现存 `his_id` 版本。
2. `prod_inst_rel` 仅查询根实例 A/Z 两端的直接关系；关联产品读取实例、属性和账户，不展开它的关系或其他订购销售品。
3. 从根实例 `offer_prod_inst_rel` 取得直接销售品，读取这些销售品的双向一跳关系；关联销售品只读取实例、属性和定义，不展开关系。
4. 不按关联销售品反查全部订购产品，避免经共享产品/销售品扩展到兄弟实例。关联集合循环去重。
5. 从 `prod_inst_acct.account_id` 查询 PG `account.account_id` 与 `payment_plan.account_id`；从 `prod_offer_inst`、关联客户/账户及支付账号查询 `prod_offer_member_inst` 与 `vpn_phs2cdma`；从产品实例非空 `acc_nbr` 查询 `ivpn_config`。
6. 对四张关系表同步按与正表一致的一跳入口对读 `_Z` 镜像（`prod_inst_rel_z`、`prod_inst_acct_z`、`offer_prod_inst_rel_z`、`prod_offer_inst_rel_z`），不按镜像反向扩散兄弟实例。
7. 规格与配置表按规格 ID 批量单表查询：`prod_offer_inst.prod_offer_id` 查 `offer`、`pricing_plan`、`offer_prod_rel`、`offer_rel`、`offer_obj_rel`（PG 模式下走 MySQL `CONFIGDB_CNOS_JF_TEST`）；`prod_inst.product_id` 查 `product` 与 `prod_rel`（PG 模式下走 MySQL `CRM3DB`）；工程 Voyage 均沿用当前 Schema。物理实例 ID 与规格 ID 区分使用。
8. 十七张 Bill 档案/镜像/扩展表批量按 ID 查询，以声明主键（含 `vpn_phs2cdma`、`ivpn_config` 复合主键）和 `his_id` 游标翻页，每页 500 行；不按状态或有效期过滤历史记录。目标环境尚未部署的扩展表或镜像表会在对应步骤报错并标记部分完成，不影响已成功表返回。
9. 查询结果与 INSERT 导出合并同表重复行，但保留不同 `his_id`。补全销售品关系主键、A/Z 端和账户的导出映射。

## 范围与状态

- 默认范围是根产品的一跳直接关系及根销售品的一跳关系，不含关系闭包，也不宣称与Redis快照范围一致。档案记录来自PG，不以Redis补造；配置定义来自MySQL。
- 每类实例最多 100 个 ID，最多展开 8 轮，累计读取最多 5000 行。页面显示实际范围及截断原因。
- MySQL销售品定义为附加查询，每批最多500行；触达此边界时保守标记覆盖待核对。配置库连接缺失时保留已成功的PG档案并标记部分完成。
- 根记录存在且所有引用返回、无失败和截断时，表示**本次固定查询范围完成**，不代表 Redis 各 Step 的精确快照一致性结论。
- 关系中引用的产品、销售品实例、账户或销售品定义未返回时，列出 ID 并标记“部分完成”。单个查询失败时保留其余成功结果。
- 部分结果的 INSERT 头部带警告。脚本仅预览/复制，不执行 PG 或 Redis 写入。
- 工程 Voyage `bill_inmemory` 的实例档案导出到测试 PG `bill_cnos_jftest.bill_inmemory` 时，仅从已实测确认缺 `version` 列的九张基础档案表 INSERT 中排除 `version`；新增的 `_Z` 镜像、扩展表和规格表保留原列导出，未适配的表结构差异仍需在执行前核对。若存在非 NULL 值，预览和脚本头部会列出受影响的表及行数；先确认这些原值是否需要保留。
- `payment_plan` 与定价计划语义不同，不作为 `pricing_plan`；`outer_num` 与产品实例无默认关联，不列入当前实例查询。

## 历史工程库复验记录

以下为工程环境 Voyage 入口的复验步骤，复验前先在连接管理完成 Voyage 连接；若走测试环境，则连接 PG 与 MySQL，在实例档案页核对 PG 现存履历、分步来源、关系引用和配置记录。PG 写入与 Redis 同步不由此查询触发。

1. 重启本机工作台，连接工程 Voyage，在 `bill_inmemory` 执行实例 `6390648110`。
2. 检查“查询范围与覆盖”“关联引用未返回”和失败步骤；截断或失败时先排查对应分支。
3. 导出 INSERT，核对九张表的唯一 `ID + his_id`；尤其关注根实例历史版本、账户、关联产品属性和销售品关系。
4. 将新的工程结果与 Redis 样本按表、ID、历史版本比较。工程查询也未返回的版本，单列为“工程现存档案未返回”，再核对历史清理和缓存生成规则。
5. PG 导入、Redis 同步另行执行，本次查询补充不触发这两项写操作。

此前闭包夹具覆盖全部 316 个版本，但真实工程导出出现 3010 条产品关系：关联节点 `102460917` 又带出了约 2862 条关系。现默认改为直接关系边界，并增加不读取共享节点兄弟关系的回归验证。历史夹具的全覆盖结论不再适用于当前收紧范围；工程实际行数仍需重新查询核验。

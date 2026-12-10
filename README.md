# Server Workbench · 服务工作台

给测试人员用的 Windows 桌面工具。在一个窗口里查服务器文件和业务档案，编辑 MQ 报文，调整并导出 CDR 话单。

[Windows 安装与配置](#windows-安装与配置) ｜ [从源码启动](#从源码启动)

![操作示意：修改 MQ 消息标识后，右侧 JSON 中的 message_id 显示相同的新值。](./assets/readme/mq-field-preview.svg)

## 先试一次：改一条 MQ 报文

打开工作台即可练习，无需连接服务器。

1. 进入「MQ 档案编辑」，选择「增量 · CRM 原包」模板。
2. 进入「档案内容 → 地市与分片路由」，从 `LAN_ID` 下拉框选一个本地网 ID；右侧预览会保留整数类型。
3. 点击「复制完整 JSON」，将报文粘贴到测试用例中。以上操作都在本机完成，不会投递到 MQ。

[查看实际编辑界面（内置测试模板）](./assets/readme/mq-editor.png)

## 按任务找入口

- **资源浏览 · 找文件或抽查样本。** 浏览 SFTP、HDFS 文件，或按 RowKey 查看 HBase 记录。如果结果中有来源路径，可以直接下载对应的 HDFS 文件。[HDFS / HBase 接入](./docs/bigdata-client-integration.md)
- **数据库查询 · 从号码查档案。** 先用「号码查产品」找到目标实例，再用「实例查档案」核对历史版本和直接订购关系。部分表读取失败时，仍可查看已读结果。[档案查询覆盖](./docs/archive-query-coverage.md) · [关系链查询](./docs/archive-relations.md)
- **Redis 档案 · 核对并同步差异。** 输入产品实例 ID，查看档案并预览与测试 PG 的差异。确认同步后，工作台先备份目标键，再写入并回读验证。[同步与恢复](./docs/pg-redis-sync.md) · [补建号码索引](./docs/redis-indexes.md)
- **MQ 档案编辑 · 准备测试报文。** 从内置模板或已有 JSON 开始，也可按产品实例 ID 查询档案，勾选要带入增量或批量模板的表。默认只查 `prod_inst`，可选关联档案和历史行。修改字段后复制完整报文。[离线编辑示例](#先试一次改一条-mq-报文) · [工作簿稽核条件](./docs/mq-audit-rules.md)
- **话单工具 · 批量修改并导出。** 加载 NDJSON，预览并应用批量修改，将结果导出为新文件。源文件保持只读。[话单操作与入库准备](./cdr/README.md)

## Windows 安装与配置

在 Windows 10/11 x64 上运行 `Server-Workbench-<版本>-x64-Setup.exe`。安装包已包含 Node 和 Python。安装完成后即可试用 MQ 编辑器。

需要查询真实数据时，打开「工作台 → 编辑连接配置（重启生效）」，填写所需数据源并重启，再通过「连接管理」连接对应环境。测试环境用 PostgreSQL 查档案、MySQL/UDAL 查配置；工程环境通过 Voyage 查询。

安装版从 GitHub Releases 自动检查更新，也可使用「更新 → 检查更新」。使用 1.0.29 或 1.0.30 的用户，请手动覆盖安装 1.0.31 或更高版本一次。[下载最新版](https://github.com/lrwei91/server-workbench/releases/latest) · [Windows 桌面版与更新说明](./docs/windows-desktop.md)

## 从源码启动

推荐 Windows x64、Node.js 22.12+ 和 Python 3.12。在仓库根目录运行：

```powershell
npm ci
python -m pip install -r .\cdr\requirements.txt
npm run desktop:start
```

开发版首次启动会从[配置样例](./.env.example)创建独立的用户配置，也从「工作台」菜单编辑。运行完整检查前，先用同一个 Python 安装测试依赖：

```powershell
python -m pip install -r .\cdr\requirements-dev.txt
npm test
```

源码目录：[桌面启动与打包](./desktop/) · [工作台界面](./public/) · [连接与查询服务](./server/) · [话单引擎](./cdr/)

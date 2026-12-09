# Server Workbench · 服务工作台

给测试人员用的 Windows 桌面工具。在一个窗口里查服务器文件和业务档案，编辑 MQ 报文，调整并导出 CDR 话单。

[Windows 安装与配置](#windows-安装与配置) ｜ [从源码启动](#从源码启动)

[![MQ 档案编辑页：左侧选中 MQ 档案编辑，中间修改内部消息标识，右侧 JSON 显示新值，预览上方可复制完整 JSON](./assets/readme/mq-editor.png)](./assets/readme/mq-editor.png)

*改动模板字段后，可在本机预览并复制完整报文。图中使用内置测试模板，点击可查看原图。*

## 先试一次：改一条 MQ 报文

打开工作台即可练习，无需连接服务器。

1. 进入「MQ 档案编辑」，选择「增量 · 内部转发（10801）」模板。
2. 展开「外层消息头」，把「内部消息标识」改成 `TEST-MSG-DEMO-0001`。右侧预览的 `message_id` 会随之变化。
3. 点击「复制完整 JSON」，即可把报文粘贴到测试用例中。编辑和复制都在本机完成，不会投递到 MQ。

## 按任务找入口

| 我要做什么 | 在哪里操作 |
| --- | --- |
| 找到文件或抽查一行数据 | **资源浏览**可预览 SFTP、HDFS 文件，也可按 RowKey 查看 HBase 记录。结果含来源路径时可下载对应的 HDFS 文件。[HDFS / HBase 接入](./docs/bigdata-client-integration.md) |
| 从号码查到产品档案 | 在**数据库查询**用「号码查产品」找到目标实例，再用「实例查档案」核对历史版本和直接订购关系。遇到缺表时仍可查看已读结果。[查询覆盖](./docs/archive-query-coverage.md) · [关系链](./docs/archive-relations.md) |
| 核对 Redis 与测试库的差异 | 在 **Redis 档案**查看目标实例，预览与测试 PG 的差异，再确认同步。写入前会备份目标键，写入后回读验证。[同步与恢复](./docs/pg-redis-sync.md) · [号码索引补建](./docs/redis-indexes.md) |
| 准备测试报文 | 在 **MQ 档案编辑**选择模板或导入已有 JSON，编辑后复制完整报文。[离线示例](#先试一次改一条-mq-报文) |
| 批量修改并导出话单 | 在**话单工具**加载 NDJSON，预览并应用批量修改，再导出新文件。源文件保持只读。[话单操作与入库准备](./cdr/README.md) |

## Windows 安装与配置

在 Windows 10/11 x64 上运行 `Server-Workbench-<版本>-x64-Setup.exe`。安装包已包含 Node 和 Python。安装完成后即可试用 MQ 编辑器。

需要查询真实数据时，打开「工作台 → 编辑连接配置（重启生效）」，填写所需数据源并重启，再通过「连接管理」连接对应环境。测试环境用 PostgreSQL 查档案、MySQL/UDAL 查配置；工程环境通过 Voyage 查询。

安装版通过「更新 → 检查更新」从火山云获取完整安装包。仍使用旧 GitHub 更新源的用户需手动覆盖安装过渡版一次。[Windows 桌面版与更新说明](./docs/windows-desktop.md)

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

桌面入口在 [desktop/](./desktop/)，工作台界面在 [public/](./public/)，连接与查询服务在 [server/](./server/)，话单引擎在 [cdr/](./cdr/)。

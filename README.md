# Server Workbench

面向测试人员的 Windows 本地工作台。可以通过 SSH/SFTP、HDFS 和 HBase 查看测试数据，按号码或产品实例查询数据库与 Redis 档案，也可以在本机编辑 MQ 报文、调整并导出 CDR 话单。

## 快速开始

### 使用 Windows 安装包

1. 在 Windows 10/11 x64 上运行 `Server-Workbench-<版本>-x64-Setup.exe`。安装包内置 Node 和 Python 服务。
2. 首次启动后，打开「工作台 → 编辑连接配置（重启生效）」，按需填写所用数据源并重启。桌面版从用户数据目录读取 `.env`；可以通过「打开配置与日志目录」找到它。
3. 打开「连接管理」，连接所需环境，再进入对应页面。要先熟悉界面，可直接进入「MQ 档案编辑」，选择模板并预览生成的 JSON。

「更新 → 检查更新」使用火山云更新源。火山云仅保留最新版安装包，客户端按更新清单校验完整安装包的 SHA-512。仍使用旧 GitHub 更新源的用户需手动覆盖安装过渡版一次。[更新清单地址](https://qa.lrwei91.cn/updates/server-workbench/latest.yml) · [Windows 构建与更新说明](./docs/windows-desktop.md)

### 从源码启动

推荐使用 Windows x64、Node.js 22.12+ 和 Python 3.12。在仓库根目录运行：

```powershell
npm ci
python -m pip install -r .\cdr\requirements.txt
npm run desktop:start
```

开发版也通过「工作台」菜单编辑连接配置，使用独立的用户数据目录。首次启动时会从[配置样例](./.env.example)创建配置文件。

## 功能与安全边界

- 一级导航包含「资源浏览」「数据库查询」「Redis 档案」「MQ 档案编辑」和「话单工具」。切页保留输入与结果，页面地址只记录模块和子页。数据库查询结果中的产品实例可带入档案查询或 Redis 页面，由用户发起查询。
- 「MQ 档案编辑」可从预设模板、粘贴的 JSON 或本地文件开始，编辑记录并查看离线预检提示。完成后可复制完整 JSON；编辑器不会向 MQ 投递消息。
- 文件浏览使用结构化 SFTP 接口：目录列表、预览、新建文件/目录、删除文件或空目录、下载。删除需要二次确认，根路径受保护。
- 服务器文件、HDFS 和 HBase 列表支持基于已加载结果的名称/路径/中文备注搜索与排序；常用目录和 HBase 表可收藏到当前浏览器。
- HDFS 支持目录浏览、文件预览/下载、服务器文件上传、在当前目录新建目录/新建空文件，以及文件或空目录二次确认删除。新建目录/文件走 SSH 命令链路（常驻客户端服务暂无这两个接口），要求 SSH 已连接；HDFS 页的「上传」先把本机文件传到服务器当前目录，再弹出确认框指定 HDFS 目标目录；客户端服务模式复用常驻 `FileSystem`，SSH 命令链路保留为显式回退。HBase 表查看支持 20/50/100/200 行样本、RowKey 精确查询、当前样本内查找、结构化行数据、原始结果复制与下载；表列表「更多」菜单可直接下载该表最多 200 行的原始结果，结构化结果含 SOURCE_PATH（来源文件）时可逐行下载该 HDFS 源文件。
- 固定查询支持选择环境：测试环境从 PostgreSQL `bill_inmemory` 查档案、MySQL/UDAL `CONFIGDB_CNOS_JF_TEST` 查配置；工程环境通过已连接的 Voyage 查询，支持 `bill_inmemory` / `crmv3` Schema。连接成功后切到对应查询环境，切换环境或 Schema 会取消旧请求并清空结果，避免混用。关系链查询固定使用测试 PG/MySQL，Redis 同步也仍固定从测试 PG 读取。
- 「号码查产品」用手机号、固话或宽带业务号码 `acc_nbr` 定位产品实例。业务号码是产品实例的属性，不等于 `prod_inst_id`，同一号码可能返回多个实例或历史版本。「实例查档案」使用产品实例ID，保留所选环境中现存的 `his_id` 版本及根产品/销售品的一跳直接关系；关联节点不展开兄弟实例。销售品定义和定价计划在测试环境查 MySQL，在工程环境经 Voyage 查询。查询覆盖关系镜像与扩展表，遇到缺表或读取失败时会保留已读结果，并标记“部分完成”。完整表清单见 [实例档案查询覆盖](./docs/archive-query-coverage.md)。
- 在测试环境中，「查询套餐」按规格 `offer_id` 查MySQL套餐定义与定价，再沿PG `prod_offer_inst → offer_prod_inst_rel → prod_inst` 反查订购用户。「查询事件类型」从MySQL读取事件格式、入库路由和定价关联，从PG读取关联销售品/产品实例；默认事件类型为 `206080000`（CDMA集团）。
- 「关系链查询」新增产品→销售品、接入→功能产品、成员→群主、销售品A/Z双向、销售品→产品成员、客户/账户/银行群正向查询、非产品群→成员反查和对端成员诊断。档案查PG，销售品/定价配置查MySQL；结果为原始关系候选，不自动裁定有效履历、默认账户或群内优惠。范围和规则见 [档案查询与关系链](./docs/archive-relations.md)。
- 「阈值查询」以 A 端产品实例 ID 为入口，先读取 A/Z 产品关系，再筛选产品规格 `900178630` 的 Z 端实例，最后返回 20%、40%、80%、100%、150%、200% 六档提醒属性；同样采用固定参数化单表查询。
- 右上角「连接管理」在右侧抽屉按环境展示只读连接列表，并按当前任务定位相关数据源；测试环境包含 SSH/SFTP、HDFS/HBase客户端服务、MySQL/UDAL、Doris与PostgreSQL，工程环境保留Voyage连接管理。PostgreSQL用于固定档案查询及Redis同步读取；配置查询使用MySQL，连接相互独立，不执行导出脚本。可按测试环境或工程环境一键连接；保留已有连接，列出失败和待配置项，不自动切换查询环境。连接设置从本机 `.env` 读取；Voyage 也可临时输入 Token，页面不回显已保存的凭据。部署与内网资料清单见 [HDFS/HBase 常驻客户端接入](./docs/bigdata-client-integration.md)。
- 「Redis 档案」包含档案查看、PG 同步、号码索引、同步记录和快照键管理；档案查看与同步共享目标实例。接受产品实例 ID 或完整 `rate:cpp:` 主键，由 Node 直接读取本地 `.env` 配置的 Redis DB，按“大端长度头 + LZ4 block + JSON”解码并以可展开结构展示。分组与字段同时显示原名和按命名推导的中文释义，原始值与代码值保持不变；业务代码的精确枚举含义仍以数据字典为准。密码不下发浏览器，主键限制为 `rate:cpp:{数字ID}`，单条解压结果默认限制为 16 MiB。
- 「Redis 档案」支持从测试 PG `bill_inmemory` 预览并同步已有字段及根产品直接订购新增记录，按 `ID + his_id` 匹配；新增订购关系与销售品实例列明目标分组和字段值，其他新增类型仅核对。确认后仅写入指定 key，写前备份、保留 TTL 并回读验证，支持冲突保护和整条恢复。PG 缺失记录、未映射字段保持原值，不自动删除；字段无差异不等于完整档案一致。使用与边界见 [PG → Redis 同步](./docs/pg-redis-sync.md)。
- 「Redis 档案」可输入实例 ID 或手机号，定位已有 CPP 并预览缺失的 `rate:account` / `rate:accNbr` SET 索引。分别使用根产品实际 `account` / `accNbr`，确认后按二进制格式新增并回读，已有 key 保留；手机号索引缺失时从测试 PG 定位，多实例由用户选择。仅覆盖所选实例，不创建完整 CPP，详见 [缺失号码索引补建](./docs/redis-indexes.md)。
- 「快照键管理」点击一次查询，即自动分批扫描并汇总 `rate:SERV_SNAPSHOT:*`，在当前配置的 Redis DB 中创建 STRING / SET（永久、同名不覆盖），编辑 STRING 或插入、替换、删除 SET 成员。更新保留原 TTL；删掉最后一个成员会移除该键。其他类型仅显示类型。
- MySQL/UDAL 与 Doris 连接固定使用 `utf8mb4`；已被上游错误转码且可无损识别的业务名称会恢复显示并保留“原始值”列。页面及服务生成的时间统一按 UTC+8 展示和记录。
- 话单页面以记录表格为中心，批量修改、造数及导出记录按需打开抽屉；撤销、导出和未导出状态常驻。源 NDJSON 只读，修改留在内存；修改批量条件会作废预览，替换未导出会话前需确认。默认最多加载 10 万条记录，可通过 `CDR_MAX_RECORDS` 调整。
- 「批量入库准备」从源目录或导出目录选择话单，生成供人工核验和投递的文件；当前会话的修改需先导出。[批量入库准备操作说明](./cdr/README.md)

## 目录

```text
server-workbench/
├─ .env.example              # SSH 与数据库连接配置样例
├─ desktop/                  # Electron 启动、配置、更新和 Windows 构建
├─ electron-builder.cjs      # Windows 安装包与自动更新源配置
├─ package.json / lock        # 可复现 Node 依赖和检查脚本
├─ shared/                   # 共享令牌、图标精灵、请求/DOM/对话框工具
├─ public/                   # PC 主工作台（原生 ES Modules）
├─ server/                   # Node HTTP、SSH、SFTP、HDFS、数据库/档案查询、CDR 代理
├─ bigdata-client-service/   # 内网常驻 Java HDFS/HBase 原生客户端服务
├─ cdr/                      # FastAPI + 内存 CDR 引擎与前端
└─ tests/                    # Node builtin test、Python unittest、fixture
```

## 界面与外观

工作台固定使用石墨色背景、暖白文字和橙色强调色。宽窗口在左侧切换工作区，宽度不超过 760 像素时改用顶部五栏导航。数据表保持独立滚动；连接管理从快捷操作开始，从具体数据源进入时仍定位到相应设置。嵌入及独立话单页共用同一套色板。

在具备 Playwright/Chromium 的环境中，可执行 `node tests/browser/editorial-dark.smoke.cjs` 验证暗色、窄屏、短横屏、键盘焦点和页面切换。测试拦截全部请求，仅使用合成数据，不访问实际连接。

### HDFS / HBase 读取
- 重开资源页无需等待数据库或 Voyage 的状态；同一连接内 10 秒内重返刚查看的小目录可复用列表，点击「刷新」则重新请求，切换连接或读取来源时不复用。文件预览和 HBase 样本不缓存。
- SSH 命令模式按需启动 Hadoop/HBase，HDFS 不再额外预热或在同一次点击后自动重跑命令。该模式仍有单次 JVM 冷启动开销；已配置并连接常驻客户端的环境可使用连接管理里的「HDFS/HBase 客户端服务」。
- 关闭文件预览／HBase 样本或切换到另一目录会取消对应读取；不改变连接模式、目录权限和写入确认规则。

## 质量检查

按改动范围选择验证项，常用命令如下：

首次运行 Python 测试前，执行 `python -m pip install -r cdr/requirements-dev.txt` 安装测试依赖；测试与语法检查统一使用 PATH 中的 `python`。

```powershell
npm test
git diff --check
```

更多说明见 [overview.md](./overview.md) 和 [cdr/README.md](./cdr/README.md)。

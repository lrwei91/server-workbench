# Windows 桌面版与火山云自动更新

## 交付范围

- Windows 10/11 x64；Electron 窗口 + 独立 Node 服务 + PyInstaller onedir CDR 服务。
- 目标机器无需安装 Node/Python。
- 安装包使用 NSIS，默认按当前用户安装。安装版从火山云读取更新清单并下载完整安装包。
- 首版不包含新版启动失败自动回退；问题版本采用更高版本号修复发布。

## 开发与构建

推荐构建环境：Windows x64、Node 22.12+、Python 3.12。

```powershell
npm ci
python -m venv .venv-desktop
.\.venv-desktop\Scripts\python.exe -m pip install -r desktop/requirements-build.txt -r cdr/requirements-dev.txt
$env:WORKBENCH_PYTHON = "$PWD\.venv-desktop\Scripts\python.exe"
npm run desktop:start

$env:WORKBENCH_BUILD_PYTHON = "$PWD\.venv-desktop\Scripts\python.exe"
npm test
npm run desktop:dist
```

`desktop:pack` 生成免安装测试目录；`desktop:dist` 生成 `dist/Server-Workbench-<version>-x64-Setup.exe`、blockmap 和 `latest.yml`。这些命令使用 `--publish never`，不上传远端。

Python 依赖按现有 CDR requirements 安装；构建工具版本固定，CDR 业务依赖仍沿用项目当前的非锁定策略。正式发布请保留 CI 构建日志。

桌面包排除 ssh2 的可选 CPU 探测/原生加密加速模块，使用其内置 JS/WASM 实现，不依赖目标机编译工具链。后续新增必需 native 依赖时需重新评估 Electron ABI 重建策略。

## 用户配置与数据

安装版通过 Electron `app.getPath('userData')` 获取目录，通常为 `%APPDATA%/server-workbench`；菜单「打开配置与日志目录」显示实际位置。开发版使用 `%APPDATA%/Server Workbench Dev`，与正式版分离。

首次启动仅复制 `.env.example`，不自动导入源码目录的 `.env`，避免把个人凭据带入安装包。

- `.env`：菜单编辑连接配置，重启生效；沿用已有字段。
- `desktop.json`：自动检查偏好、用户选择的源目录和首次分配的 Node 端口。
- `source/`：默认话单源目录；菜单可选择外部目录，源文件仍只读。
- `outputs/`：默认导出目录；`.env` 的 `CDR_OUTPUT_DIR` 可指定其他目录。
- `logs/`：Node、CDR 和桌面日志。
- Chromium 持久会话：收藏/localStorage 保留。Node 端口首次随机分配后持久化，避免换 origin 丢失收藏。端口被占用时启动报错，不连接其他进程；检查 `desktop.json` 和占用进程，变更端口会改变收藏存储 origin。

升级不覆盖用户配置、源文件和日志；卸载也保留用户数据。旧浏览器版收藏不会自动迁移到桌面版。

## 运行与退出

主进程先启动 CDR，带随机会话令牌确认就绪，再启动 Node 服务及窗口。服务仅监听环回地址，Node/CDR 分别校验随机令牌，renderer 不取得令牌；桌面窗口关闭 Node 集成，开启 sandbox/contextIsolation，限制导航、权限与 CSP。

普通退出与更新安装前都检查 `/cdr/api/session` 的 `dirty`：取消可返回导出，确认继续会丢弃内存会话。状态读取失败也提示确认。普通退出不会偷偷安装已下载更新。

关闭时通知 Node 清理连接并终止 CDR；退出超时后强制结束进程。进程崩溃时展示日志路径。仍需在目标设备验证强制结束、断电等异常场景。

## 更新与发布

安装版默认在启动约 30 秒后检查更新，持续运行时每 24 小时检查一次。「更新」菜单可关闭自动检查，也可手动检查。发现新版时会显示版本号和可用的发布说明。确认下载后，可在进度窗口或任务栏查看进度。下载期间再次选择「检查更新」可重新打开进度窗口。

客户端从火山云读取 [latest.yml 更新清单](https://qa.lrwei91.cn/updates/server-workbench/latest.yml)，全量下载安装包并校验 SHA-512。下载完成后会再次询问是否重启安装。选择稍后安装，可在本次运行中通过「更新 → 检查更新」再次调出安装提示。

仍使用旧 GitHub 更新源的用户，需手动覆盖安装使用火山云更新源的版本一次。升级后可在「更新 → 关于」中核对更新来源。

安装与校验由 `electron-updater` 6.x 完成。构建配置保留 Windows 更新签名验证；正式分发建议设置一致的 Authenticode 签名证书。未签名测试包可能出现 SmartScreen 提示，不应把本地构建成功视为签名验收。

[Windows 发布工作流](../.github/workflows/windows-release.yml) 按运行所选的 Git 引用决定是否发布：

1. 在分支上手动运行时，Actions 执行测试、构建并上传构建产物，流程到此结束。
2. 对与 `package.json` 版本匹配的稳定标签（`vX.Y.Z`），构建通过后将安装包、对应的 `.blockmap` 和 `latest.yml` 保存到该标签的 GitHub Release。本机 Cindy 每 15 分钟检查一次最新稳定 Release，有新版本时下载并校验三个文件，再由本机直接用 SSH 上传到火山云。电脑休眠或离线时，恢复在线后下一轮补发最新版本。
3. 火山云校验文件名、安装包大小及 SHA-512，通过后原子切换到新版本并移除上一版。相同版本只接受完全相同的文件。发布脚本从公网回读更新清单。

需要立即同步时，在本机仓库运行 `python3 scripts/upload-windows-feed.py`。已有本次 Release 的下载文件时可加 `--assets-dir <目录>`。脚本需要已登录的 GitHub CLI，以及能连接火山云的 SSH 配置（默认用 `~/.ssh/atlas_volcengine_config` 的 `atlas-volc`，可用 `WORKBENCH_SSH_CONFIG`、`WORKBENCH_SSH_HOST` 修改）。安装包由本机发送，服务端仍以受限发布用户执行校验和切换。

签名配置沿用 WINDOWS_CSC_LINK 和 WINDOWS_CSC_KEY_PASSWORD。

## 发布前验收

- 干净 Windows，无 Node/Python：安装、启动、CDR 文件浏览/加载/导出。
- 1366×768 检查主工作台与话单页；缩放和目录选择可操作。
- 修改话单后关闭窗口/安装更新：取消保留会话，确认前可先导出。
- 退出后无残留 Node/CDR 进程；重开配置与收藏仍在。
- 在已使用火山云更新源的 Windows 旧版上检查更新，验证下载校验、安装重启和配置保留。旧 GitHub 源另验一次手动覆盖安装。
- 断网、火山云更新清单不可达或安装包下载失败时，手动检查应显示失败提示，原版本可继续使用。另验端口占用时的启动错误提示。
- 审查安装包内容，无真实 `.env`、日志、源话单、导出和发布 Token。

本地 smoke：设置 `WORKBENCH_DESKTOP_SMOKE=1` 后启动，会捕获页面到用户数据目录 `smoke/workbench.png`、记录 `SMOKE_READY` 并自动退出；仅用于验证启动链，非完整升级验收；完整验收按「发布前验收」逐条执行。

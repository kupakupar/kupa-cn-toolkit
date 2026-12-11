# Kupa CN Toolkit（Antigravity 中文增强与效率工具箱）

**Kupa CN Toolkit v2.6.0** 是一款开源、零私有云依赖、**不改动客户端原文件**的 Antigravity 中文增强与效率工具箱，内置 GitHub Releases 更新检测与一键升级，一次启用后软件自动更新不再丢失汉化与入口。

## 快速上手

1. 运行下方一键安装命令；
2. 打开 Antigravity，在左侧边栏「插件」区直接点击 **Kupa CN Toolkit** 打开 **官方全屏工作台**（亦可在对话中输入 `/cn` 打开官方侧边面板，或在「维护」页按需开启右上角标题栏快捷悬浮窗）；
3. 若首次使用，点击面板中的 **「重启并开启增强」**，系统会自动配置防覆盖快捷方式并重启一次，之后每次打开均自动生效。

### Windows 一键安装（PowerShell）

```powershell
irm https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main/install.ps1 | iex
```

或前往 [GitHub Releases](https://github.com/kupakupar/kupa-cn-toolkit/releases/latest) 下载 `install.cmd` 双击安装。

### macOS / Linux 一键安装（Terminal）

```bash
curl -fsSL https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main/install.sh | bash
```

## 核心功能

- **官方左侧栏全屏工作台（零依赖 MCP App）与多入口永不丢失**：
  - **官方左侧栏全屏工作台**：通过官方 `com.google.antigravity/ui` `global` 入口直接驻留 Antigravity 左侧栏「插件」区，提供 1180px 宽屏四卡片实时 KPI 概览（桌面增强 / 翻译小模型 / 今日用量与缓存 / 云同步）、对称双列功能卡片与独立展开抽屉、方形 12 周用量热力图；零 runtime `node_modules` 依赖，客户端自动更新也始终可用；
  - **侧边面板与可选悬浮窗**：支持 `/cn` 打开侧边面板；右上角标题栏 Logo 快捷悬浮窗默认关闭（保持原生标题栏清爽），可在「维护」页随时按需一键开启。
- **内置 GitHub Releases 自动检测与一键升级**：后台低频静默检查开源 GitHub Releases 最新版本（无私有云、无后台弹窗打扰），有更新时仅在标题栏 Logo 角标亮起轻柔蓝点并在面板顶部展示「发现新版本」横幅；支持在「模块与维护」中随时手动「检查更新」，一键升级全程经过 HTTPS 白名单逐跳校验、SHA-256 与体积校验、纯 Node 安全解压及失败自动回滚，保留全部用户偏好与数据。
- **「功能 | 工具 | 维护」三分页面板 & 底栏原生单色四图标三独立浮层**：顶栏恒定单次状态指示与三段式切换，「功能」页按「汉化与翻译 / 界面与效率」两组平铺全部核心开关，「工具」页一屏直览 12 周热力图、一键导出 Markdown 与脑区安全瘦身，「维护」页收口更新检查、同步、重启与版本诊断；输入栏权限按钮左侧以纯单色细线四图标（**闪电** `t/s` 生成速率 + **时钟** 5 小时配额 + **日历** 每周配额 + **360° 细圆环** 上下文占比）无缝融入 Antigravity 原生工具栏，悬停分别展开互不重复的专属毛玻璃浮层（生成速率看均速/首字延迟/流式耗时/多轮走势与思考输出，配额看全分组余量与重置时刻，上下文看构成/占用/模型与缓存命中）。
- **工具输出默认收起与执行过程自动收纳**：默认自动收起流式/挂载时展开的 MCP 与命令工具输出（待审批、报错或用户手动展开时豁免）；多步任务完成后自动将最终回复之前的思考、独立工具步骤与进度块收纳成一行 Antigravity 原生风格折叠条，点击随时展开并用细腻分隔线凸显最终结论（纯 CSS 隐藏，零 React DOM 冲突，支持零刷新热开关）。
- **Antigravity 原生设计重构的上下文监控 & 界面与右键菜单全量汉化（已适配 2.39.0 含设置中文搜索联想）& 文件定位**：上下文圆环、生成速率胶囊、上下文窗口浮层与分类构成全面适配 Antigravity 原生设计语言（360° 细圆环、毛玻璃卡片与柔和语义色），并在开启时自动隐藏 2.38+ 重复的官方原生小圆环（关闭后即刻无损恢复）；不改动 `app.asar` 实时汉化主界面、设置页中文搜索联想与全应用右键菜单（对话、项目、分组、编辑框剪切/复制/粘贴、消息与分屏子菜单，自动切至官方带图标网页 DOM 菜单并在关闭汉化时无损还原），同时在文件链接/胶囊上支持右键打开存放位置与复制完整路径。
- **本机 12 周用量热力图与缓存掉命告警**：纯本机增量回填历史与实时 Token 账本，展示今日/近 7 天/累计用量、Prompt Cache 命中率与节省量、近 12 周活跃热力图；仅在连续掉命且今日整体命中率确有劣化时温和提醒。
- **对话一键导出 Markdown & 脑区临时缓存安全瘦身**：支持在工具页下拉选择最近活跃对话（或默认当前对话）一键导出干净可读的 `.md` 文档并定位到下载目录；安全扫描并锁定清单令牌回收历史会话的录屏、截图、临时脚本与旧工具日志，严格保护近 24 小时活跃会话、完整对话日志、Markdown 产物及上传附件。
- **输入框旁快捷提示词预设（固定顺序、支持拖动自定义排序与纯本地长段保存）**：在对话输入框模型选择器右侧挂载原生风格「预设」按钮，支持自定义命名、保存最多 32,000 字长段多行提示词与从当前输入框一键导入草稿；弹出方向自适应向上锚定不掉出任务栏，顺序完全固定（使用或编辑绝不自动上浮跳序），每条左侧提供 6 点拖动手柄支持拖动重排与置顶，点击一键填入当前输入框微调（不自动发送），原子落盘持久化且随重启/升级/云同步保留。
- **输入框下一句预知（可选，默认关闭）**：走官方 `agy` CLI `stream-json` 常驻流（不调用未公开内部 RPC，工作目录隔离于临时目录），AI 回复结束后在空输入框显示灰字建议，按 `Tab` 或 `→` 一键填入、按 `Esc` 收起，支持动态切换 `agy models` 轻量模型，关闭即停止后台进程。
- **多引擎思考译中 & 对话标题转中文 & 强制简体中文回复**：思考区与侧边栏对话标题均支持在面板自由切换「免费在线 / 内置离线 WASM 小模型（Mozilla Bergamot v2.2，免 Key 零限流） / 官方 `agy` CLI / 自定义 OpenAI 兼容或本机 Ollama API」，历史英文标题支持后台分批异步翻译并实时显示进度，实时校验 `agy models` 与 `/models`（含 Ollama `/api/tags`）真实模型列表，绝不盲猜不存在模型或跨服务商泄漏 API Key；同时内置可随时开关的全局简体中文回复规则。
- **跨机云同步（默认关闭 Opt-In，零私有云、零模型 Token 消耗）**：支持「本地云盘目录（Google Drive 桌面版 / OneDrive / iCloud）」与「Google Drive 隐藏 `appDataFolder`（PKCE 回环授权、支持 >4 MiB 8 MiB 分片续传与分页清理）」双后端，同步全局规则、Skills、MCP 配置、Kupa 偏好/提示词预设、自研脚本插件与**自包含原生二进制插件内容寻址 Blob（按 SHA-256 0 字节去重、按平台标签隔离、保留近 3 代供回滚、自动提示外部运行时依赖）**、官方市场插件清单与 `config.json` 白名单设置；内置 `scrypt + AES-256-GCM` 端到端加密 `secrets.enc`（凭据经 DPAPI / Keychain / `0600` 本机加密）、新机首次绑定 Pull-First 防误覆盖、后台异步长任务轮询防 MCP 超时、冲突 `*.conflict.<device>` 备份、20 代历史快照一键回滚、新机冷启动一键恢复 CLI（`lib/sync-cli.mjs bootstrap`），以及「重启并应用」进程外冷态合并和退出自动收尾推送。

## 技术原理（免改原包架构）

- 利用 Antigravity 官方支持的本地回环调试参数 `--remote-debugging-port=0` 与 Sidecar 内置 Node 24 原生 `WebSocket` 自动发现并注入运行态，全程不修改 `app.asar`；
- Windows / Linux 自动配置防更新覆盖的专用快捷方式 `Antigravity (Kupa CN)` 并会在运行中静默自愈；macOS 可使用 `open -a Antigravity --args --remote-debugging-port=0` 启动；
- 命令行维护工具（位于插件根目录 `~/.gemini/config/plugins/prompt-injector/`）：
  - `node lib/cdp-launcher.cjs status`
  - `node lib/cdp-launcher.cjs configure-shortcuts`
  - `node lib/cdp-launcher.cjs restart --configure-shortcuts`
  - `node lib/cdp-launcher.cjs restore-shortcuts`
  - `node lib/sync-cli.mjs status` / `snapshots` / `bootstrap --backend <local|gdrive> ...`

## 开源协议

本项目基于 [MIT License](LICENSE) 开源发布。

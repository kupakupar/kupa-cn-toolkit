# Kupa CN Toolkit（Antigravity 中文增强与效率工具箱）

**Kupa CN Toolkit v2.3.7** 是一款开源、零私有云依赖、**不改动客户端原文件**的 Antigravity 中文增强与效率工具箱，内置 GitHub Releases 更新检测与一键升级，一次启用后软件自动更新不再丢失汉化与入口。

## 快速上手

1. 运行下方一键安装命令；
2. 打开 Antigravity，点击标题栏右上角 **Kupa CN Toolkit** 纯 Logo 图标打开 **快捷悬浮窗**，或在对话中输入 `/cn` 打开 **官方侧边面板**；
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

- **双入口永不丢失**：
  - **官方侧边面板**：通过官方插件侧栏与 `/cn` 胶囊一键打开，客户端自动更新也始终可用；
  - **标题栏快捷悬浮窗**：对话标题栏右上角纯 Logo 图标，点击呼出支持自由拖拽、边缘磁吸与五向缩放的原生风格悬浮窗。
- **内置 GitHub Releases 自动检测与一键升级**：后台低频静默检查开源 GitHub Releases 最新版本（无私有云、无后台弹窗打扰），有更新时仅在标题栏 Logo 角标亮起轻柔蓝点并在面板顶部展示「发现新版本」横幅；支持在「模块与维护」中随时手动「检查更新」，一键升级全程经过 HTTPS 白名单逐跳校验、SHA-256 与体积校验、纯 Node 安全解压及失败自动回滚，保留全部用户偏好与数据。
- **零滑动「设置 | 工具」双分页面板 & 底栏原生单色四图标三独立浮层**：控制面板首屏专注高频开关（`404×542` 浮窗零滑动一眼看全），「工具」分页专放官方没有的一键导出 Markdown、脑区安全瘦身与 12 周热力图；输入栏权限按钮左侧以纯单色细线四图标（**闪电** `t/s` 生成速率 + **时钟** 5 小时配额 + **日历** 每周配额 + **360° 细圆环** 上下文占比）无缝融入 Antigravity 原生工具栏，悬停分别展开互不重复的专属毛玻璃浮层（生成速率看均速/首字延迟/流式耗时/多轮走势与思考输出，配额看全分组余量与重置时刻，上下文看构成/占用/模型与缓存命中）。
- **执行过程自动收纳（清晰分隔过程与最终回复）**：多步任务执行中照常流式展示进度；完成后自动将最终回复之前的思考、进度汇报与多次工作块收纳成一行 Antigravity 原生风格折叠条（展示总耗时、工作段数与步骤进度），点击随时展开并在左侧以极细时间轴线柔和区分，底部用细腻分隔线凸显最终结论（纯 CSS 隐藏，零 React DOM 冲突，支持零刷新热开关）。
- **Antigravity 原生设计重构的上下文监控 & 界面与右键菜单全量汉化 & 文件定位**：上下文圆环、生成速率胶囊、上下文窗口浮层与分类构成全面适配 Antigravity 2.36 原生设计语言（360° 细圆环、毛玻璃卡片与柔和语义色）；不改动 `app.asar` 实时汉化主界面与全应用右键菜单（对话、项目、分组、编辑框剪切/复制/粘贴、消息与分屏子菜单，自动切至官方带图标网页 DOM 菜单并在关闭汉化时无损还原），同时在文件链接/胶囊上支持右键打开存放位置与复制完整路径。
- **本机 12 周用量热力图与缓存掉命告警**：纯本机增量回填历史与实时 Token 账本，展示今日/近 7 天/累计用量、Prompt Cache 命中率与节省量、近 12 周活跃热力图；仅在连续掉命且今日整体命中率确有劣化时温和提醒。
- **防阶段误报的长任务完成与等待确认提醒**：同步感知主智能体、后台任务与运行中子智能体并内置静默稳定防抖，避免阶段交接或子任务等待时提前误弹；真正全部完成或弹出等待确认/审批项时，通过 Web Audio 轻声提示并发送桌面系统通知（切回焦点静默不打扰）。
- **对话一键导出 Markdown & 脑区临时缓存安全瘦身**：一键将当前对话导出为干净可读的 `.md` 文档并定位到下载目录；安全扫描并锁定清单令牌回收历史会话的录屏、截图、临时脚本与旧工具日志，严格保护近 24 小时活跃会话、完整对话日志、Markdown 产物及上传附件。
- **本地零依赖复合加速 MCP（`kupa-fast-tools`）**：开箱内置 `batch_search`、`batch_read`、`apply_edits`（内存预校验原子写入+失败回滚）、`project_snapshot` 四个复合工具，并附带可随时开关的路由规则，大幅减少多轮串行工具交互与上下文 Token 消耗。
- **下一句提示词预知（Ghost Text）**：AI 完成回复后在空输入框浮出灰字预测，按 `Tab` / `→` 填入编辑，直接打字或 `Esc` 自动让位；复用内置极速模型、零额外 API Key、自动隐私脱敏。
- **思考过程展开自动译中 & 侧边栏中文标题 & 适度精简顺叙排版规范 & 终端安全守卫**：思考区按需极速译中，新旧对话英文标题自动/一键译中；内置可随时开关的「简洁排版防刷屏」规范（适度精简在半屏到一屏内、自然顺叙并将结论收束在文末、禁堆内部参数与多层嵌套、链接与文件归集文末且绝不猜测拼造网址），同时保持全局简体中文回复并拦截 Windows PowerShell 7 易卡死引号写法。

## 技术原理（免改原包架构）

- 利用 Antigravity 官方支持的本地回环调试参数 `--remote-debugging-port=0` 与 Sidecar 内置 Node 24 原生 `WebSocket` 自动发现并注入运行态，全程不修改 `app.asar`；
- 通过官方插件规范 `mcp_config.json` 与纯 Node.js stdio 协议运行 `mcp/fast-tools-server.mjs`，零 `npm` 外部依赖；
- Windows / Linux 自动配置防更新覆盖的专用快捷方式 `Antigravity (Kupa CN)` 并会在运行中静默自愈；macOS 可使用 `open -a Antigravity --args --remote-debugging-port=0` 启动；
- 命令行维护工具（位于插件根目录 `~/.gemini/config/plugins/prompt-injector/`）：
  - `node lib/cdp-launcher.cjs status`
  - `node lib/cdp-launcher.cjs configure-shortcuts`
  - `node lib/cdp-launcher.cjs restart --configure-shortcuts`
  - `node lib/cdp-launcher.cjs restore-shortcuts`

## 开源协议

本项目基于 [MIT License](LICENSE) 开源发布。

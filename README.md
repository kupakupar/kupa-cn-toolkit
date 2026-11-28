# Kupa CN Toolkit（Antigravity 中文增强与效率工具箱）

**Kupa CN Toolkit v2.2.0** 是一款开源、零私有云依赖、**不改动客户端原文件**的 Antigravity 中文增强与效率工具箱，一次启用后软件自动更新不再丢失汉化与入口。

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
- **模型配额池与重置倒计时**：直连本地 Language Server 实时读取各模型剩余配额，自动归并共享配额池（如 Gemini 系列、Claude / GPT）并实时刷新重置倒计时，避免数十个模型档位刷屏。
- **本机 12 周用量热力图与缓存掉命告警**：纯本机增量回填历史与实时 Token 账本，展示今日/近 7 天/累计用量、Prompt Cache 命中率与节省量、近 12 周活跃热力图；自动识别会话中途异常缓存掉命（忽略冷启动、切模型、上下文压缩与长时间过期）。
- **长任务完成与等待确认提醒**：后台窗口运行超过 15 秒的任务结束或弹出等待确认/审批项时，通过 Web Audio 合成轻柔苹果风提示音并发送桌面系统通知（切回焦点静默不打扰，支持面板内一键试听）。
- **对话一键导出 Markdown & 脑区临时缓存安全瘦身**：一键将当前对话导出为干净可读的 `.md` 文档并定位到下载目录；安全扫描并回收历史会话的录屏、截图、临时脚本与旧工具日志，严格保护近 24 小时活跃会话、完整对话日志、Markdown 产物及上传附件。
- **本地零依赖复合加速 MCP（`kupa-fast-tools`）**：开箱内置 `batch_search`、`batch_read`、`apply_edits`（内存预校验原子写入+失败回滚）、`project_snapshot` 四个复合工具，并附带可随时开关的路由规则，大幅减少多轮串行工具交互与上下文 Token 消耗。
- **界面中文汉化 & 上下文监控 & 右键定位**：不改动 `app.asar` 实时汉化界面，展示上下文占比圆环与输出速率，在文件链接/胶囊上右键即可「打开存放位置 / 复制完整路径」。
- **下一句提示词预知（Ghost Text）**：AI 完成回复后在空输入框浮出灰字预测，按 `Tab` / `→` 填入编辑，直接打字或 `Esc` 自动让位；复用内置极速模型、零额外 API Key、自动隐私脱敏。
- **思考过程展开自动译中 & 侧边栏中文标题 & 终端安全守卫**：思考区按需极速译中，新旧对话英文标题自动/一键译中，同时保持全局简体中文回复并拦截 Windows PowerShell 7 易卡死引号写法。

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

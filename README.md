# Kupa CN Toolkit（Antigravity 中文增强与效率工具箱）

**Kupa CN Toolkit** 是一款纯开源、零私有云依赖的 Antigravity 客户端增强插件，专注于界面全量汉化（全面覆盖 Antigravity `v2.35.2`）、上下文监控圆环、右键「打开存放位置 / 复制路径」、思考内容展开极速译中、侧边栏新旧对话自动与一键中文标题、全局简体中文回复与工具摘要规范，以及 Windows PowerShell 7 命令行避坑防卡死守卫。

## 核心功能

- **Antigravity 客户端全量汉化与上下文监控**：内置覆盖 `v2.35.2` 的前后端汉化词库与引擎（`vendor/antigravity-desktop-cn/`），同时提供会话上下文用量监控圆环；客户端升级覆盖后可一键恢复，也随时支持一键还原官方原版英文。
- **右键「打开存放位置 / 复制路径」**：集成 `vendor/antigravity-file-reveal-plugin/`，在文件列表、标签页及变更视图中快速定位本机文件目录或复制路径。
- **顶部工具栏纯 Logo 图标按钮与磁吸悬浮控制窗**：在会话右上角工具栏（`⋮` 紧左侧，主页/设置页自动展示右上角兜底入口）直接挂载 **Kupa CN Toolkit** 纯官方 Logo 图标按钮，点击呼出原生风格 Shadow DOM 悬浮控制窗——默认右侧贴边，支持自由拖拽、左右边缘磁吸、五向缩放、固定/点击外部自动收起与 `Esc` 键关闭。
- **思考内容展开自动译中**：未展开的思考块不翻译、零消耗；处于展开状态（含自动展开与手动点开）即刻译中，流式思考期间采用防饥饿节流窗口即时渲染已定型段落。默认使用 Antigravity 内置极速无思考模型 `Gemini 2.5 Flash`（4 路小包并发、有序回填、保留代码与占位符格式），支持随时切换任意账号可用模型或「免费网页（0 消耗）」，并在每个思考块右上角提供 `译文 / 双语 / 原文` 一键切换胶囊。
- **侧边栏标题自动译中 & 一键全量历史翻译**：通过 Sidecar 后台轮询与 `hooks/auto-title.mjs`（`Stop` Hook）实时监测新版 Antigravity 写入的英文标题并自动译为中文（绝不覆盖用户手动改回英文的标题）；控制窗内置 **一键翻历史标题** 按钮，通过原生 `ConversationService` 免逐对话点击即可一次性扫描并持久化译完所有历史英文标题（自动过滤蜂群/子智能体会话）。
- **全局简体中文回复与工具摘要规范**：维护静态规则 `rules/cn-language-rule.md`，可在悬浮窗随时开关；约束最终回复及工具调用摘要为简体中文，不限制模型原生思考语言。
- **Windows PowerShell 7 命令行避坑与超时防卡死**：`rules/pwsh-command-rule.md` 与 `PreToolUse` 哨兵（`hooks/command-guard.mjs`）协同保护，拦截 `\"` 嵌套转义及未闭合引号（只拒不改），并为漏填超时提醒的非守护命令自动补齐 `NotificationTimeoutSeconds`（180s），杜绝命令行语法崩溃与长任务静默卡死。

## 快速安装（一键脚本 / 手动安装）

仓库地址：https://github.com/kupakupar/kupa-cn-toolkit

### Windows 一键安装（PowerShell）

```powershell
irm https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main/install.ps1 | iex
```

或前往 [GitHub Releases](https://github.com/kupakupar/kupa-cn-toolkit/releases/latest) 下载 `install.cmd` 双击运行。

### macOS / Linux 一键安装（Terminal）

```bash
curl -fsSL https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main/install.sh | bash
```

> 安装脚本会自动拉取 `manifest.json`、从官方 GitHub Release 下载 `kupa-cn-toolkit-v<version>.zip`、校验 SHA-256 与安全路径解压、替换本地插件目录并在检测到 Node.js 时执行全套挂载；支持以下可选环境变量：
> - `KUPA_CN_SKIP_PATCH=1`：仅安装或更新插件目录，暂不修改 Antigravity `app.asar`
> - `KUPA_CN_TARGET_DIR`：自定义插件安装目录（默认 `~/.gemini/config/plugins/prompt-injector`，与客户端内置加载器路径保持一致）

### 手动安装

1. 从 [Releases](https://github.com/kupakupar/kupa-cn-toolkit/releases) 下载 `kupa-cn-toolkit-v1.0.1.zip`；
2. 解压至 `~/.gemini/config/plugins/prompt-injector/`（确保目录内直接包含 `plugin.json`）；
3. 启动 Antigravity 后运行 `node lib/cn-runner.cjs --action install-all --auto-restart`，或打开控制窗点击 **一键全套安装 / 升级恢复**。

## 客户端部署与 CLI 维护

可点击顶部工具栏 **Kupa CN Toolkit** Logo 图标按钮打开悬浮控制窗一键操作，或输入 `/cn` 呼出引导，也可直接在插件根目录通过命令行管理：

- 查询当前安装与补丁状态：`node lib/cn-runner.cjs --action status`
- 干跑预检（不修改 `app.asar`）：`node lib/cn-runner.cjs --action install-all --dry-run`
- 一键全套安装 / 升级后恢复（自动重启客户端）：`node lib/cn-runner.cjs --action install-all --auto-restart`
- 还原官方原版英文客户端：`node lib/cn-runner.cjs --action restore-official --auto-restart`
- 单项操作：`install-cn` / `install-reveal` / `uninstall-reveal` / `install-kupadesk` / `uninstall-kupadesk`

## 目录与数据存储

- 插件目录：`~/.gemini/config/plugins/prompt-injector/`
  - `desktop/`：Electron 主进程热加载桥接、悬浮控制窗与思考翻译渲染组件、桌面引导安装器
  - `sidecars/prompt_panel/`：本地 Sidecar 控制面板后端与单页 UI（含自动标题后台轮询）
  - `hooks/`：`PreToolUse` 命令守卫（`command-guard.mjs`）与 `Stop` 标题自动译中（`auto-title.mjs`）
  - `lib/`：客户端补丁核心（`cn-core.cjs`、`cn-runner.cjs`）、标题翻译引擎（`title-translator.mjs`、`title-utils.cjs`）、本地 LS RPC 封装（`ls-rpc.mjs`）与命令守卫解析器（`command-guard.cjs`）
  - `vendor/`：内置汉化引擎、词库、上下文监控与右键打开位置插件
  - `rules/`：可开关的静态中文规范与 PowerShell 7 避坑规范
- 持久化数据目录：`~/.gemini/config/plugin-data/prompt-injector/`（含 `cn-toolkit/state.json`、`cn-toolkit/translated-titles.json` 与本机回环桥接信息 `runtime-bridge.json`）

## 开源协议

本项目基于 [MIT License](LICENSE) 开源发布。

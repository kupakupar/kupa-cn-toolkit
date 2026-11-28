# Kupa CN Toolkit（Antigravity 中文增强与效率工具箱）

**Kupa CN Toolkit v2.1.0** 是一款开源、零私有云依赖、**不改动客户端原文件**的 Antigravity 中文增强工具箱，一次启用后软件自动更新不再丢失汉化与入口。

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
- **界面中文汉化**：实时汉化菜单、设置、提示与对话区文本，不改动客户端原包。
- **上下文占用与生成速率**：输入框工具栏实时显示 Token 占比圆环、分类构成条、缓存命中率与输出速率。
- **文件右键定位与复制**：在对话文件链接与文件胶囊上右键即可「打开存放位置 / 复制完整路径」。
- **下一句提示词预知（Ghost Text）**：AI 完成回复后自动结合本轮上下文在空输入框浮出灰字预测，按 `Tab` / `→` 填入编辑，直接打字或 `Esc` 自动让位；复用内置极速模型、零额外 API Key、支持隐私脱敏与热开关。
- **思考过程展开自动译中**：收起零消耗，展开即刻译中；支持「AI 模型」与「免费在线翻译」双向切换及 `译文 / 双语 / 原文` 一键切换。
- **对话标题自动转中文**：自动将新对话英文标题译为中文（不覆盖手动改过的标题），检测到历史英文标题时一键全部译为中文。
- **强制简体中文回复 & Windows 终端安全防卡死**：让回答与工具摘要保持简体中文，同时拦截高危 PowerShell 引号写法并自动补齐超时提醒。

## 技术原理（免改原包架构）

- 利用 Antigravity 官方支持的本地回环调试参数 `--remote-debugging-port=0` 与 Sidecar 内置 Node 24 原生 `WebSocket` 自动发现并注入运行态，全程不修改 `app.asar`；
- Windows / Linux 自动配置防更新覆盖的专用快捷方式 `Antigravity (Kupa CN)` 并会在运行中静默自愈；macOS 可使用 `open -a Antigravity --args --remote-debugging-port=0` 启动；
- 命令行维护工具（位于插件根目录 `~/.gemini/config/plugins/prompt-injector/`）：
  - `node lib/cdp-launcher.cjs status`
  - `node lib/cdp-launcher.cjs configure-shortcuts`
  - `node lib/cdp-launcher.cjs restart --configure-shortcuts`
  - `node lib/cdp-launcher.cjs restore-shortcuts`

## 开源协议

本项目基于 [MIT License](LICENSE) 开源发布。

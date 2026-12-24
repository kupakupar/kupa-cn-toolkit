# Kupa CN Toolkit — 项目长期记忆与硬边界（AGENTS.md）

> 唯一项目记忆入口（不复述目录树与代码实现；细节以源码、测试与 `tools/check-architecture.mjs` 为准）。

## 1. 核心工程底线（不可破坏）

- **零外部 npm 依赖、零构建打包器**：全仓纯 Node 24 原生 ESM/CJS + 浏览器原生 JS 拼接；禁止引入 `node_modules` 运行时依赖。
- **零原文件修改（No `app.asar` Patch / No Official `.lnk` Mutation）**：仅通过官方 `--remote-debugging-port=0` 与独立快捷方式 `Antigravity (Kupa CN)` 注入；禁止修改 `app.asar`、禁止改写官方 `Antigravity.lnk`、禁止劫持未公开内部 RPC（如 `GetModelResponse` 或渲染器 `fetch`/`WebSocket` 劫持）。
- **白名单打包契约**：`tools/release.mjs` 仅打包 `RUNTIME_ROOT_FILES` / `RUNTIME_ROOT_DIRS`；工程目录（`tests/`、`tools/`、`docs/`、`体检报告/`、根 `package.json`、`AGENTS.md`）绝不打入 Release ZIP；`install.sh` 严格禁止 CRLF。
- **版本单一真源**：`plugin.json`、`manifest.json`、`README.md`、`sidecars/prompt_panel/package.json`、`sidecars/prompt_panel/app.js`（`PANEL_CTRL_VERSION`）同步一致，由 `tools/check-architecture.mjs` 机械校验。
- **跨机云同步不变量**：默认关闭（Opt-In）；凭据与 E2EE 主密码仅经 DPAPI / Keychain / `0600` 存本机；`KUPA_STATE_SYNC_KEYS` 永不含密钥；新机 `bootstrap` 落盘路径必须与 Antigravity 宿主 `PLUGIN_DATA`（`~/.gemini/antigravity/plugin_data/prompt-injector/cn-toolkit`）对齐；长耗时操作（`push`/`pull`/`rollback`/`installMarketplace`/`cn.translateHistoryTitles`）走后台异步任务 + 轮询以规避 MCP Host 60s `-32001` 超时。
- **单一真源与瘦身不变量**：ZIP/CRC-32 编解码统一收口在 `lib/zip-codec.mjs`；脑区清理仅保留异步单源（`lib/brain-cleaner.mjs`）；`lib/context-monitor.js` 直接复用 `lib/stream-json-projector.cjs`；官方 `agy` CLI 发现/模型解析统一收口在 `lib/agy-cli.cjs`。
- **零外链静态面板**：`sidecars/prompt_panel/index.html` 与 `styles.css` 禁止引用外网字体或 CDN（如 `fonts.googleapis.com`），确保离线/无代理环境零挂起。
- **桌面交互与浮层不变量**：桥接调用按操作分层超时（快操作 10s / 模型与网络 20s / 长任务 65s），对外错误经 `formatUserError` 统一口语化；所有桌面浮层遵循 `kupa-composer-popover-open`（`trigger: 'click' | 'hover'`）协议，被动悬停绝不打断已点击打开的浮层或编辑器；主面板与工作台不可逆动作统一走 350ms 延迟解锁内联二次确认，删除预设提供 6 秒全局 Toast 撤销恢复原顺序；应用更新（`release.apply`）支持异步任务轮询。
- **视觉 Token 与无障碍不变量**：主面板与 MCP 工作台样式集中在 `sidecars/prompt_panel/styles.css`，全部桌面注入组件共享 `lib/cdp-runtime-core.js`（`window.__kupaRuntime.ui`）的 `--kupa-*` 单一真源；优先桥接宿主主题变量并回退 Apple HIG 灰阶与单一主色（`#0066cc` / `#2997ff`），毛玻璃仅用于悬浮控制层、正文与密集列表保持实底与同心圆角，动态数值启用 `tabular-nums`，全站兜底 `prefers-reduced-transparency` / `prefers-contrast` / `forced-colors` 与 `:focus-visible`，滚动容器不启用会触发 Windows 箭头的 `scrollbar-width: thin`。
- **动效与交互手感不变量**：全站共用语义时长阶梯（按压 `90ms` / 微交互与退场 `130ms` / 进场 `190ms` / 面板与 FLIP `230ms` / 数据 `280ms`）与高阻尼 CSS `linear()` 弹簧；浮层进退场方向/锚点守恒、跨浮层切换瞬时让位无双毛玻璃叠影；数据条/进度条走 `scaleX`/`scaleY` + DOM 节点复用，MCP App 通过 `autoResize: false` + 260ms 防抖尺寸上报消除折叠期间的逐帧 iframe 抖动；开启 `prefers-reduced-motion: reduce` 时浮层与菜单同步收尾不滞留、加载态降级为柔和脉冲而非静止缺口弧。
- **离线翻译不变量**：`lib/local-mt.cjs` 直连 `lib/local-hymt.cjs`（腾讯混元 `Hy-MT3-1.8B` Q4_K_M + 优先托管自研 C++20 `kupa-mt-engine.exe` CUDA VMM 极速底座，自动回退 `llama-server` 原生 `--sleep-idle-seconds` 或本机 Ollama）；服务端仅绑定 `127.0.0.1` 随机端口、进程设 `BELOW_NORMAL` 低优先级且带父进程看门狗（零僵尸进程），权重与运行时二进制均强校验固定字节长度与 SHA-256；调用任意 `Hy-MT` 系列模型均严格遵守官方零 `system` 提示词模板。
- **CDP 热升级不变量**：每个 `createCdpInjector` 实例写入唯一 `window.__kupaCdpOwnerId`，`stop()` 卸载前严格校验归属权以防旧 Sidecar 延迟退出误杀新 Sidecar 刚注入的模块；`probeSessionHub` 核验真实挂活标记 `window.__kupadeskDesktopMounted === true`，首次附加后自动巡检自愈；显式 `cdp.reinject` 强制 `forceFullEval: true`。

## 2. 已拍板 Non-Goals（不要回头重做）

- 不恢复旧 `app.asar` 改包链路、`desktop/renderer-ls-rpc.js`、`hooks/command-guard.mjs`、`lib/cdp-task-notify.js`、`mcp/fast-tools-server.mjs`、`lib/workspace-tools.mjs` 薄转发门面、`lib/cdp-prompt-predict.js` / `lib/prompt-predictor.mjs`（输入框下一句预知）、顶部标题栏悬浮窗壳子（`enableTopbarWidget` / `panel.assets`）、已退役的 `brandTitle` 隐藏品牌名开关、`vendor/antigravity-desktop-cn/localization_engine.js` 与静态 DOM 界面汉化词库（`enableCn`，Antigravity 2.43+ 已原生支持简体中文）、`lib/cdp-process-fold.js`（`enableProcessFold`，官方会话步骤已原生折叠）及旧轻量 `vendor/bergamot/` / `lib/local-mt-worker.cjs`（已全面升级为混元 `Hy-MT3-1.8B`）。
- 不依赖 `lastUsedAt` / `updatedAt` 自动重排快捷提示词预设（顺序恒定固定，仅允许手动置顶或拖动改变）。
- 左侧栏原生 MCP App 工作台为主入口，`desktop/renderer-widget.js` 仅保留轻量全局 Toast 与思考译中共享观测器总线（不再挂载顶部标题栏入口或悬浮窗）。
- 本机自查报告仅放在 `体检报告/`（已被 `.gitignore` 与 `.ignore` 忽略），绝不提交进版本库。

## 3. 常驻验证与发布闭环入口

- **一键全量验收（架构守卫 + 全套单测与无头 Chromium E2E）**：`npm test`
- **架构守卫快检**：`npm run test:guard`
- **发布预检 + 生成完整 6 资产发布包（含自更新解压自检）**：
  - 预检：`npm run release:dry`
  - 同步 `manifest.json` 并打包 6 资产（`zip` + `SHA256SUMS.txt` + `manifest.json` + `install.{ps1,sh,cmd}`）：`node tools/release.mjs --sync-manifest --out-dir <dir>`
- **发布 GitHub Release 必须上传全部 6 个资产**（缺 `manifest.json` 会导致在线「检查更新」返回 `HTTP 404`）。

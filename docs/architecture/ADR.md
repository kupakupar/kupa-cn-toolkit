# 架构决策记录（ADR）

> 每一批治理重构在动代码前明确备选方案、Deletion Test 评估、选型依据与兼容性边界。

---

## ADR-000：隔离 Git Worktree + 仓内可移植测试 + 白名单打包

- **背景**：原有 17 套回归测试散落在会话临时 `scratch/` 目录且硬编码本机安装路径；现有 `publish` 脚本直接从本机安装目录覆盖 Git 仓库，且已分发的 `install.ps1` / `install.sh` 明确拒绝 ZIP 内含 `scripts/`。
- **决策**：
  1. 在 `E:\Gemini\kupa-cn-toolkit-arch-wt`（分支 `arch/governance`）执行全部治理，每批独立 commit。
  2. 将有效测试迁入 `tests/` 并通过 `tests/_helpers.mjs` 解析当前仓库根路径；建立 `tools/check-architecture.mjs` 机器可执行架构守卫和根 `package.json`（使用 `tools/` 而非 `scripts/` 以避免触碰历史安装器与旧单测对 `scripts/` 目录名的限制）。
  3. 建立 `tools/release.mjs` 采用**显式运行时文件白名单**构建 Release ZIP，将 `tests/`、`tools/`、`docs/`、根 `package.json` 严格排除在分发包之外，且禁词扫描仅作用于白名单运行时文件集。
- **Deletion Test**：该层不增加任何运行时复杂度，反而让全量验证与架构防回归一键自动化。
- **兼容性**：100% 兼容历史已部署的 `install.ps1`、`install.sh` 与 `lib/self-updater.mjs`。

---

## ADR-001：共享配置/路径/常量与跨平台原子写底座（Batch 1）

- **备选方案**：
  - A：在 `lib/cn-core.cjs` 里继续追加导出。缺点：`cn-core.cjs` 已 998 行且混杂旧 `app.asar` 逻辑，导致 `cdp-launcher`、`quota-usage`、`mcp` 等纯现代模块被迫间接耦合旧补丁代码。
  - B（选用）：拆出两个极简、高内聚、零依赖 `.cjs` 底座模块：`lib/atomic-fs.cjs`（原子写 + 损坏备份）与 `lib/runtime-config.cjs`（版本号 SSOT、数据目录、LS 环境变量、`detectInstallationDir`、`CDP_FEATURE_SPECS`、模型/正则常量），另用 `lib/rule-templates.cjs` 单源管理 4 份规则正文与历史迁移特征。
- **Deletion Test**：删除这两层底座会让 5 份原子写、10 处散落 env、7 处硬编码版本、4 层手工枚举开关与对 `vendor/file-reveal/install.js` 的反向依赖立刻回流扩散；保留它们净删除大量重复代码且显著降低变更半径。
- **兼容性**：所有已有数据文件路径（`state.json`、`usage-stats.json`、`translated-titles.json`、`cdp-shortcuts-ledger.json`）与旧环境变量（`PROMPT_INJECTOR_DATA_DIR`、`PLUGIN_DATA`、`KUPA_DATA_DIR`）全部保持向后兼容。

---

## ADR-002：统一 ConnectRPC 流式客户端、JSON 投影器与翻译/LLM 引擎（Batch 2）

- **决策**：
  1. 抽取 `lib/stream-json-projector.cjs` 合并 `quota-usage.mjs` 与 `context_monitor.js` 的两套 210 行状态机；在 `lib/ls-rpc.mjs` 增加 `callLocalLsRpcStream()` 共享协议缓存与仅 loopback TLS 策略。
  2. 抽取 `lib/llm-translation.cjs` 统一 Google Translate、LLM 降级重试链及 `readLogoDataUrl`/`readPanelAssets`，彻底斩断 `main.mjs` 与 `cdp-injector.mjs` 对 `desktop/main-host.cjs` 的反向依赖；`desktop/main-host.cjs` 退化为薄委托兼容层。
  3. 抽取 `lib/conversation-catalog.mjs` 与 `lib/hook-io.mjs`，解除 `main.mjs` 全局摘要对翻译模块的依赖并把 `hooks/auto-title.mjs` 总超时收束在 4.5s 以内匹配 `hooks.json` 5s 限制。
- **兼容性**：`context_monitor.js` 作为可独立注入旧 `app.asar` 的 vendor 模块，优先使用 `require('../../lib/stream-json-projector.cjs')`（若运行于未带 `lib/` 的隔离环境则回退内置实现）；`desktop/main-host.cjs` 保持原导出签名不变。

---

## ADR-003：安全删除死代码 + 统一安全 PowerShell/进程底座 + 安全边界加固（Batch 3）

- **决策**：
  1. 删除全仓 0 引用的 `vendor/antigravity-file-reveal-plugin/reinstall_all.js`；移除 `app.js` 无调用方的 `/api/desktop/*` 映射及 `main.mjs` 每次刷新重复读 `app.asar` 的冗余 `desktop` 字段扫描。
  2. 抽取 `lib/win-process.cjs` 统一独立 `node.exe` 探测、脱离进程树启动与 `readAsarPackageVersion`，全部 PowerShell 传参改为环境变量或 `-EncodedCommand`（Base64 UTF-16LE），根除 `\n'@` Here-String 注入面。
  3. 加固 `self-updater.mjs`（ZIP 禁止条目黑名单 + 诚实上报回滚失败）、`workspace-tools.mjs`（API 调用禁止空 `scanToken` 绕过）、`main.mjs`（`/bridge` `timingSafeEqual` + 413 竞态修复 + 统一 `GetUserStatus` 共享缓存）。

---

## ADR-004：零构建浏览器共享基座 `lib/cdp-runtime-core.js` 与载荷/观测性能优化（Batch 4）

- **备选方案**：
  - A：引入 esbuild/Rollup 打包浏览器模块。缺点：违背本插件“零外部依赖、零构建步骤、用户直接可读源码”的核心工程原则。
  - B（选用）：采用纯原生 IIFE 基座 `lib/cdp-runtime-core.js`，由 `cdp-injector.mjs`（与 `desktop/main-host.cjs`）紧跟 `bridge` 后顺序拼接，暴露轻量 `window.__kupaRuntime`（主题订阅、基础工具、`data-kupa-own="1"` 统一宿主判定、`Z_INDEX` 层级表、模块销毁注册表）。
- **协同优化**：`localization_engine.js` 改紧凑 JSON 并客户端派生 `longEntries`（单次注入减重 ~500 KB），`attachShadow` 跳过已标 `data-ag-localization-skip` 的宿主；修复 `cdp-injector.stop()` 销毁遗漏与 `prompt-predict`/`task-notify` 流式噪音。

---

## ADR-005：按职责拆解 `desktop/renderer-widget.js`（4085 行 → 3 模块）与 UI 状态/设计系统收敛（Batch 5）

- **决策**：
  1. 将 4085 行 `desktop/renderer-widget.js` 按天然内聚边界拆为 3 个零构建模块：`desktop/renderer-ls-rpc.js`（同源流量观测与 RPC）、`desktop/renderer-thought-translate.js`（独立思考译中模块 + 对称 `Destroy`）、`desktop/renderer-widget.js`（Toast/Topbar/悬浮窗壳 + 对称 `Destroy`，移除 29 KB 重复 base64 PNG 与 TDZ）。
  2. 修复 `app.js` 嵌入式 `isVisible` 忽略 `document.hidden` 导致的后台持续轮询 Bug、`loadState` 无请求序号锁导致的开关回弹竞态，并将 5 个确认布尔位收拢为单一 `activeConfirm`；移除 `.kd-narrow` 与 `@container` 双断点漂移，对齐 `--kd-*` 与 `--pi-*` 语义色。

---

## ADR-006：拆解后端超长模块并消除核心盲区测试（Batch 6）

- **决策**：
  1. `sidecars/prompt_panel/main.mjs`（1307 行 → 309 行）拆出 `controller.mjs`（纯控制器，零 `sidecar_sdk` 依赖，直接单测全量 28 动作）、`title-coordinator.mjs`（轨迹摘要缓存与标题译中队列）、`bridge-server.mjs`（`timingSafeEqual` + 413 + 启停竞态守卫 + 超时控制）、`ls-watchdog.mjs`（一次性孤儿退出看门狗）。
  2. `lib/quota-usage.mjs`（1342 行 → 497 行）拆出 `lib/quota-parser.mjs`（纯配额池/摘要解析）与 `lib/usage-aggregator.mjs`（用量聚合、掉命检测与 12 周热力图），原文件保留编排层与 100% 导出门面，并修复合并落盘后 120 天裁剪被旧盘复活 Bug。
  3. `lib/workspace-tools.mjs`（863 行 → 15 行）拆出 `lib/brain-cleaner.mjs`（TOCTOU 会话级复检与 `minAgeHours` 安全解析）与 `lib/conversation-exporter.mjs`，原文件作为薄兼容门面。
  4. `mcp/fast-tools-server.mjs`（1081 行 → 14 行纯启动入口，兼容 `mcp_config.json` `node -e "import(...)"`）拆出 `mcp/server.mjs`（优雅 EOF 等待在途请求）、`mcp/stdio-transport.mjs`（逐消息帧格式透传、分片多头、LF/CRLF 混合、超限体丢弃与 `-32700`）、`mcp/workspace-sandbox.mjs`（最近存在祖先 realpath 溯源）、`mcp/tools.mjs`（分级 ReDoS 静态防护、UTF-8 BOM 保留、空文件读取与复用 `atomic-fs.cjs`）。
  5. 升级 `tools/check-architecture.mjs` 纳管 `.mjs` 语法检查与 `export ... from` 依赖图环检测，并补齐 `tests/test-sidecar-and-mcp.mjs`。

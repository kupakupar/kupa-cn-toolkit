# Kupa CN Toolkit 架构地图与熵治理基线

> 基线版本：`v2.3.7`（commit `f45327e`），治理分支：`arch/governance`（隔离 worktree：`E:\Gemini\kupa-cn-toolkit-arch-wt`）。

## 1. 产品定位与生产硬约束

**Kupa CN Toolkit** 是面向 Antigravity 桌面客户端的开源、零私有云依赖、零外部 npm 依赖、**免修改 `app.asar`** 中文增强与效率插件，由 5 个运行时层次构成：

1. **宿主插件元数据与规则/技能/Hook 层**：`plugin.json`、`hooks.json`、`mcp_config.json`、`rules/*.md`、`skills/cn/SKILL.md`、`hooks/*.mjs`。
2. **Sidecar 后端控制面**：`sidecars/prompt_panel/main.mjs`（HTTP Web UI + Loopback `/bridge` + CDP WebSocket 双向桥，通过 `sidecar_sdk` 运行于本地 Node 24）。
3. **Node 业务服务与系统底座**：`lib/*.cjs`、`lib/*.mjs`、`mcp/fast-tools-server.mjs`（独立 stdio MCP 服务）。
4. **CDP 零构建浏览器注入层**：`lib/cdp-injector.mjs` 按固定顺序动态拼接并经由 `Runtime.evaluate` / `Page.addScriptToEvaluateOnNewDocument` 注入 Antigravity Hub 主上下文（含 `localization_engine.js`、`context_monitor.js`、5 个 `lib/cdp-*.js`、`sidecars/prompt_panel/app.js`、`desktop/renderer-widget.js`）。
5. **历史 `app.asar` 补丁清理与兼容层**：`lib/cn-runner.cjs`、`desktop/install-desktop.cjs`、`desktop/main-host.cjs`、`vendor/antigravity-file-reveal-plugin/*`（仅保留老用户「清理旧版补丁残留 (`restore-official`)」与旧补丁未卸载前的容错兼容）。

### 不可破坏的外部契约
- **零外部 npm 依赖**，零构建打包器（保持 Node 24 原生 ESM/CJS + 浏览器原生 JS 拼接）。
- **已分发安装脚本兼容**：老版本 `install.ps1` / `install.sh` 明确拒绝 ZIP 包内含 `scripts/`、`.git/`、`node_modules/`、`rules/AGENTS.md`、`agents/kupadesk.md`、`*.pem`、`*.key`。因此仓库工程目录（`tests/`、`scripts/`、`docs/`、根 `package.json`）绝不可打入 Release ZIP，必须使用显式白名单打包。
- **插件协议文件与命令路径不变**：`plugin.json`、`hooks.json`（`hooks/command-guard.mjs`、`hooks/auto-title.mjs`）、`mcp_config.json`（`mcp/fast-tools-server.mjs`）、`sidecars/prompt_panel/sidecar.json`、`node lib/cdp-launcher.cjs <cmd>`。
- **对外 HTTP/Bridge 契约与磁盘数据路径兼容**：22 条 REST `/api/*` + 28 个 `handlePanelAction` 动作名、现有 `state.json` / `usage-stats.json` / `translated-titles.json` / `cdp-shortcuts-ledger.json` 路径及 Schema 向后兼容。

---

## 2. 模块所有权与目标单向依赖图

```mermaid
flowchart TD
    subgraph UI["控制面板与浏览器渲染层 (Zero-Build Browser JS)"]
        APP["sidecars/prompt_panel/app.js + index.html + styles.css"]
        RT["lib/cdp-runtime-core.js (共享基座: Theme/Own/ZIndex/Lifecycle)"]
        CDP_MODS["lib/cdp-{file-reveal,process-fold,prompt-predict,quota-badge,task-notify}.js"]
        RW["desktop/renderer-widget.js (Toast/Topbar/浮窗壳)"]
        RLS["desktop/renderer-ls-rpc.js (同源LS观测+RPC)"]
        RTT["desktop/renderer-thought-translate.js (思考自动译中)"]
        V_UI["vendor/antigravity-desktop-cn/{localization_engine,context_monitor}.js"]
    end

    subgraph SIDECAR["Sidecar 控制面"]
        MAIN["sidecars/prompt_panel/main.mjs (薄 HTTP/生命周期入口)"]
        CTRL["sidecars/prompt_panel/controller.mjs (纯控制器，无 sidecar_sdk 依赖)"]
        TC["sidecars/prompt_panel/title-coordinator.mjs (摘要缓存与标题译中协调)"]
        BRIDGE["sidecars/prompt_panel/bridge-server.mjs + ls-watchdog.mjs"]
    end

    subgraph SERVICES["领域业务服务层"]
        INJ["lib/cdp-injector.mjs"]
        LAUNCH["lib/cdp-launcher.cjs"]
        CORE["lib/cn-core.cjs (配置/规则同步)"]
        QUOTA["lib/quota-usage.mjs -> quota-parser / usage-aggregator"]
        WORK["lib/workspace-tools.mjs -> brain-cleaner / conversation-exporter"]
        MCP["mcp/fast-tools-server.mjs -> server / tools / workspace-sandbox / stdio-transport"]
        TITLE["lib/title-translator.mjs + lib/conversation-catalog.mjs + lib/title-utils.cjs"]
        PRED["lib/prompt-predictor.mjs"]
        UPD["lib/self-updater.mjs"]
        GUARD["lib/command-guard.cjs"]
        TRANS["lib/llm-translation.cjs (翻译/LLM降级/面板资源)"]
    end

    subgraph INFRA["共享基础设施底座 (Single Source of Truth)"]
        CFG["lib/runtime-config.cjs (版本/路径/Env/FeatureSpecs/模型常量)"]
        AFS["lib/atomic-fs.cjs (跨平台原子写与损坏备份)"]
        RPC["lib/ls-rpc.mjs + lib/stream-json-projector.cjs (ConnectRPC+流式投影)"]
        WPROC["lib/win-process.cjs (安全PS/Node探测/ASAR版本)"]
        HIO["lib/hook-io.mjs"]
    end

    subgraph LEGACY["历史 app.asar 仅卸载兼容层 (禁止新模块反向依赖)"]
        RUNNER["lib/cn-runner.cjs"]
        DHOST["desktop/main-host.cjs (薄委托兼容层)"]
        DINST["desktop/install-desktop.cjs"]
    end

    MAIN --> CTRL & TC & BRIDGE & INJ
    CTRL --> LAUNCH & CORE & QUOTA & WORK & TC & PRED & UPD & TRANS
    TC --> TITLE & RPC
    INJ --> CFG & TRANS & RT & CDP_MODS & RW & RLS & RTT & V_UI
    LAUNCH & CORE & QUOTA & WORK & MCP & TITLE & PRED & UPD & TRANS --> INFRA
    DHOST --> TRANS & CFG
    RUNNER --> CORE & DINST
```

---

## 3. 状态与磁盘持久化所有权地图

| 持久化文件 | 权威所有模块 | 消费方 | 基线问题（待治理） |
|---|---|---|---|
| `<dataDir>/cn-toolkit/state.json` | `lib/cn-core.cjs` | `main.mjs`、`hooks/*.mjs`、`cn-runner.cjs`、`cdp-injector.mjs` | 固定 `.tmp` 名存在 Windows 并发写竞态；迁移路径非原子写 |
| `<dataDir>/runtime-bridge.json` | `sidecars/prompt_panel/bridge-server.mjs` | `desktop/main-host.cjs` | 失败后降级非原子直写；413 超限竞态 |
| `<dataDir>/usage-stats.json` | `lib/quota-usage.mjs` | `quota-usage.mjs`、`usage-aggregator.mjs` | ✅ 已统一至 `atomic-fs.cjs` 原子写 + 损坏备份 + 合并后 120 天窗口裁剪 |
| `<dataDir>/cn-toolkit/translated-titles.json` | `lib/title-translator.mjs` | `main.mjs`、`hooks/auto-title.mjs` | 失败降级 `copyFileSync` 非原子 |
| `<KUPA_DATA_DIR \| ~/.gemini/antigravity/kupa-cn-toolkit>/cdp-shortcuts-ledger.json` | `lib/cdp-launcher.cjs` | `cdp-launcher.cjs`、`install.ps1` | 非原子直写；`install.ps1` 修改快捷方式不记账本导致无法还原 |
| `<PLUGIN_ROOT>/rules/*.md` | `lib/cn-core.cjs` + `lib/rule-templates.cjs` | 宿主规则引擎、`self-updater.mjs` | 与 `cn-core.cjs` 112 行硬编码正文双源维护；CRLF/LF 比较失步；`fastMcpRule` 漏迁移 |

---

## 4. 基线架构熵与重复实现清单（治理靶点）

| 编号 | 类别 | 基线现状 | 权威收敛方案 | 目标批次 |
|---|---|---|---|---|
| E-01 | 版本号多源漂移 | 12+ 处硬编码，含 3 处滞后 `'2.3.0'`、`package.json` `'1.0.1'`、`fast-tools-server` `'2.2.0'`、`cdp-file-reveal` `'2.3.2'` | `plugin.json` 单一权威源 + `lib/runtime-config.cjs` + 守卫校验 | Batch 1 |
| E-02 | 原子写 5 套分裂 | 5 种互不一致的写入策略，含 `state.json.tmp` 竞态与损坏文件覆写 Bug | `lib/atomic-fs.cjs` 统一原子写 + 损坏备份 `.corrupt.<ts>` | Batch 1 |
| E-03 | 路径/Env/开关 4 层重复 | `getDataDir` 5 份、`ANTIGRAVITY_LS_ADDRESS` 10 处散读（3 处含脏 `'localhost:5387'`）、8 开关 4 层手写展开 | `lib/runtime-config.cjs` 导出 `CDP_FEATURE_SPECS` + 统一路径/Env 读取 | Batch 1 |
| E-04 | 规则模板双源维护 | `rules/*.md` 与 `cn-core.cjs` 112 行常量重复，LF/CRLF 不一致 | `lib/rule-templates.cjs` 统一模板与迁移 + 架构守卫校验 LF 一致性 | Batch 1 |
| E-05 | 现代链路反向依赖遗留层 | `cdp-launcher.cjs -> vendor/file-reveal/install.js`；`main.mjs` & `cdp-injector.mjs -> desktop/main-host.cjs` | 抽 `lib/runtime-config.cjs` (`detectInstallationDir`) 与 `lib/llm-translation.cjs`，彻底断链 | Batch 1 & 2 |
| E-06 | ConnectRPC & 流式 JSON 投影器重复 | 5 套 LS RPC 客户端 + 2 份 210 行流式 JSON 状态机 + `quota-usage.mjs` 无协议缓存 | `lib/stream-json-projector.cjs` + `lib/ls-rpc.mjs` `callLocalLsRpcStream` + 修复 `context_monitor` TLS 校验与 `quota-usage` `force` 死分支 | Batch 2 |
| E-07 | 翻译 & LLM 降级 4 套重复 | Google 翻译 2 份、`GetModelResponse` 降级链 4 份、`main-host.cjs` `'custom'` 缓存不失效 Bug | `lib/llm-translation.cjs` 单一权威实现，合并 `title-translator`/`prompt-predictor`/`main-host` | Batch 2 |
| E-08 | 标题与通用目录反向耦合 | `main.mjs` 全局摘要与 `brain.clean` 依赖 `title-translator.mjs` | 抽 `lib/conversation-catalog.mjs` | Batch 2 |
| E-09 | Hook 重复与超时倒挂 | `readStdinSafe` 2 份；`auto-title.mjs` 累计超时 16–19s 远超 `hooks.json` 5s 上限 | `lib/hook-io.mjs` + 4.5s 剩余预算截止时间 | Batch 2 |
| E-10 | 死代码与重复 `app.asar` I/O | `reinstall_all.js` 全仓 0 引用；`main.mjs` 每轮刷 `desktop` 重复读 `app.asar`；`file_reveal_plugin.js` 阻挡卸载 | 删除 `reinstall_all.js`、去除冗余 `desktop` 轮询扫描与无意义语法预检 | Batch 3 |
| E-11 | PowerShell Here-String 注入 & 安全缺口 | 多处 `@'\n${var}\n'@` 注入风险；`self-updater` 缺 ZIP 黑名单且吞回滚异常；`brain.clean` 空令牌绕过；`/bridge` 413 竞态与非 `timingSafeEqual` | `lib/win-process.cjs`（Base64/env 安全传参）+ 全量安全边界加固 | Batch 3 |
| E-12 | 载荷冗余 & ShadowDOM 误观测 & 热卸载遗漏 | 词典 4 空格缩进 + 二次序列化冗余 ~500 KB；`attachShadow` 观测 Kupa 自身节点；`cdp-injector.stop()` 漏毁 3 个模块 | 紧凑序列化 + 客户端派生 `longEntries` + `attachShadow` 跳过 `data-ag-localization-skip` + 对称 Destroy | Batch 4 |
| E-13 | 浏览器渲染 6 份主题探测 / 7-Observer 噪音 / `z-index` 倒挂 | 6 套漂移主题算法、7 份残缺自节点忽略表、`#ag-ctx-card-portal` `INT32_MAX` 压过 Toast/右键菜单、`prompt-predict`/`task-notify` 流式抖动 | `lib/cdp-runtime-core.js` 共享运行时基座 + 规范 `Z_INDEX` + 精准过滤流式噪音 | Batch 4 |
| E-14 | 4085 行 `renderer-widget.js` 单体 & `app.js` 竞态/双轮询 | 7 个子系统混杂且无 `Destroy`、29 KB 重复 PNG、TDZ 隐患；`isVisible` 漏 `!document.hidden`；`loadState` 无序号锁；`.kd-narrow` 断点分裂 | 拆分为 `renderer-ls-rpc.js` + `renderer-thought-translate.js` + `renderer-widget.js`（补齐 `Destroy`）；修 `app.js` 竞态与统一 Token/容器断点 | Batch 5 |
| E-15 | 后端 4 个超长模块 & `main.mjs`/`mcp` 无法直接单测 | `main.mjs`(1391L)、`quota-usage.mjs`(1656L)、`workspace-tools.mjs`(848L)、`fast-tools-server.mjs`(1077L) 紧耦合入口与业务 | 拆为高内聚子模块 + 可导入工厂函数 + 补齐单测与 MCP ReDoS/`-32700` 加固 | Batch 6 |

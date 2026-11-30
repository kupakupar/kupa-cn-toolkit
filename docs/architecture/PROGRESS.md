# 架构治理进度与任务池

- **工作树**：`E:\Gemini\kupa-cn-toolkit-arch-wt`（分支：`arch/governance`）
- **基线提交**：`f45327e`（`v2.3.7`）
- **最后更新**：2026-12-01

## 批次执行进度

| 批次 | 主题 | 状态 | Commit | 验证结果 | 独立复审 |
|---|---|---|---|---|---|
| Batch 0 | 架构文档、仓内 17 套回归基线、架构守卫与白名单发布脚本 | ✅ 已完成 | 见 git log | Guard 7/7 + Release Dry 53 文件 + 17/17 全量通过 | 基线建仓 |
| Batch 1 | SSOT 底座（`atomic-fs`、`runtime-config`、`rule-templates`、版本归一、解除 `vendor` 反向依赖） | ✅ 已完成 | 见 git log | Guard 8/8 + 12/12 单测通过 + Release Dry 56 文件 | 独立审查发现 1 高优/3 中优，已全部修复复验 |
| Batch 2 | 统一 LS RPC 流式客户端、JSON 投影器、`llm-translation` 斩断 `main-host` 反向依赖、Hook 预算加固 | ✅ 已完成 | 见 git log | Guard 8/8 + 13/13 单测通过 + Release Dry 60 文件 | 独立审查发现 2 高优/3 中优/2 低优，已全部修复并补充回归单测复验 |
| Batch 3 | 清理死代码、`win-process` 消除 PS Here-String 注入、安全/可靠边界全量加固与 `GetUserStatus` 缓存汇聚 | ✅ 已完成 | 见 git log | Guard 8/8 + 14/14 单测通过 + install.ps1 AST + Release Dry 60 文件 | 独立审查发现 1 高优/5 中优/5 低优（含 PS 5.1 stderr 误杀、NTFS 绕过、/bridge 413 竞态），已全部修复复验 |
| Batch 4 | `localization_engine` 减重 294KB + `attachShadow` 防误观测、`cdp-runtime-core.js` 共享基座与热卸载对称 | ✅ 已完成 | 见 git log | Guard 8/8 + 21/21 全量单测与无头 E2E 通过 + Release Dry 61 文件 | 独立审查发现 3 高优/5 中优/4 低优（含重注入误删右键翻译、`#18181b` 探针短路浅色页、Radix 过滤反转），已全部修复复验 |
| Batch 5 | 拆解 4085 行 `renderer-widget.js`（3 模块 + `Destroy`）、修复 `app.js` 竞态/双轮询与设计系统收敛 | ✅ 已完成 | `bd74db8` | Guard 8/8 + 22/22 全量单测与无头 E2E 通过 + Release Dry 63 文件 | 独立审查发现 3 高优/3 中优/5 低优（含异步 IPC 复活幽灵 DOM、翻译卸载未中断 `AbortController`、`app.js` 状态竞态、窄容器 `@container` 优先级），已全部修复并补充生命周期回归单测复验 |
| Batch 6 | 拆解 `main.mjs`/`quota-usage`/`workspace-tools`/`fast-tools-server` 并补全核心单测盲区与终审 | ✅ 已完成 | 见 git log | Guard 8/8（含 `.mjs` 语法与 `export from` 环检测）+ 23/23 全量单测与无头 E2E 通过 + Release Dry 75 文件 | 独立终审发现 4 高优/7 中优/4 低优（含 Stdio 分片多头与混合帧失步、ReDoS 绕过与 UUID/IPv4 误杀、EOF 截断在途请求、120 天账本裁剪复活、BOM 剥离、`Number(null)` 安全降级），已全部 15 项修复并补充回归单测复验 |

## 待产品决策 / 破坏性迁移事项（已记录，暂不实施以保 100% 兼容）

1. **物理插件目录名历史统一（`plugins/prompt-injector` vs `kupa-cn-toolkit`）**：修改默认安装目录会影响已安装用户的旧快捷方式、本地数据目录与自动升级路径；建议保留现有兼容探测，待大版本（`v3.0`）提供一次性迁移工具。
2. **老 `app.asar` 补丁清理链路彻底退场**：`lib/cn-runner.cjs`、`desktop/install-desktop.cjs`、`desktop/main-host.cjs`、`sidecars/prompt_panel/main.mjs` 的 HTTP `/bridge` 仅剩存量旧补丁用户一键还原（`restore-official`）使用。当前架构先斩断全部现代链路对它们的依赖，待确认零存量旧补丁用户后可在 `v3.0` 一键删除。
3. **`sidecars/prompt_panel/index.html` 外网 Google Fonts 引用**：移除可彻底杜绝离线环境字体挂起，但会影响独立侧边栏与宿主未预装字体环境下的字形观感，留待产品确认。
4. **`cdp-shortcuts-ledger.json` 数据目录并入统一 `plugin-data` 目录**：当前位于 `~/.gemini/antigravity/kupa-cn-toolkit/`，直接变更会丢失已建快捷方式用户的还原账本；如需合并需先做双读迁移窗口期。
5. **非同步回写至线上运行插件**：全部重构严格隔离在 `E:\Gemini\kupa-cn-toolkit-arch-wt` 分支 `arch/governance` 完成，不改动正在运行的 `C:\Users\kupakupa\.gemini\config\plugins\prompt-injector`；验收通过后由用户决定合并到 `main` 并发布新版本。

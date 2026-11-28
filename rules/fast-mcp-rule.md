---
trigger: always_on
alwaysApply: true
description: 本地复合加速 MCP（kupa-fast-tools）提速省额度路由规范
---

# 本地复合工具提速省额度规范

- 当已连接 `kupa-fast-tools` MCP 且需要多点检索、批量读文件、跨文件替换或获取仓库概览时，优先用单次复合调用替代多轮串行工具调用：
  - 多关键词/正则/通配符/Git 状态查询 -> 优先调用 `batch_search`（单次最多 20 条并行查询）。
  - 同时读取多个文件或指定行段 -> 优先调用 `batch_read`（单次最多 15 个文件，自动控流防上下文膨胀）。
  - 跨文件或多处精确替换 -> 优先调用 `apply_edits`（内存预校验、原子写入，失败自动回滚）。
  - 快速了解仓库分支、脏状态与顶层结构 -> 优先调用 `project_snapshot`。
- 单一简单读写或 `kupa-fast-tools` 未加载时，正常使用内置工具，不重复调用。

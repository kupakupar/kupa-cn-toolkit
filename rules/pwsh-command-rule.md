---
trigger: always_on
alwaysApply: true
description: Windows PowerShell 7 命令行避坑与超时防卡死规范
---

# Windows PowerShell 7 命令行避坑规范

仅在通过 `pwsh`（PowerShell 7）执行命令时生效；若已配备原生 Python/Bash 工具（如 `agyrs_exec`），优先直接选用对应 `shell` 或 `stdin` 传参，免拼 PowerShell 管道。

- **引号与转义**：`pwsh` 转义符为反引号 `` ` `` 而非 `\`，严禁在双引号内用 `\"` 或 `cmd /c "call \"...\""` 嵌套转义；含 `$1`/`${var}` 字面量用单引号 `'...'`，多行脚本改走单引号 Here-String 管道（`@' ... '@ | python -X utf8 -` / `node -`）或先落盘临时脚本（含空格批处理如 `vcvars64.bat` 写入 `.cmd` 后 `& cmd /c` 执行）。
- **超时防卡死**：调用 `run_command` 且 `IsDaemon` 不为 `true` 时，显式传入 `NotificationTimeoutSeconds`（常规 `60`–`120` 秒，大型编译/全量测试 `180`–`300` 秒）。

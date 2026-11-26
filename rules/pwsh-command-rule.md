---
trigger: always_on
alwaysApply: true
description: Windows PowerShell 7 命令行避坑与超时防卡死规范
---

# Windows PowerShell 7 命令行避坑与防卡死规范

- Windows 终端默认运行 `pwsh`（PowerShell 7），转义符为反引号 `` ` `` 而非 `\`：**严禁在双引号内使用 Bash 风格 `\"` 转义**。
- 执行多行或含引号、`|`、`$` 的内联 `python` / `node` 脚本时，**一律改用单引号 Here-String 管道**（`@' ... '@ | python -X utf8 -` / `@' ... '@ | node -`）或先用 `write_file` 写入临时脚本后再运行。
- **严禁 `cmd /c "call \"...\""` 嵌套反斜杠引号**；需要加载 `vcvars64.bat` 等含空格批处理再执行编译链时，先写入临时 `.cmd` 脚本，再 `& cmd /c <脚本路径>` 执行。
- 命令行含 `$1`、`${var}` 等美元符号字面量时，外层必须使用单引号 `'...'` 或 `@' ... '@`，防止被 `pwsh` 提前当成空变量展开。
- 调用 `run_command` 且 `IsDaemon` 不为 `true` 时，**必须显式传入 `NotificationTimeoutSeconds`**（常规脚本/单测 `60`–`120` 秒，大型编译/全量套件 `180`–`300` 秒）；运行 `pytest` 建议附加 `--timeout=60 --timeout-method=thread` 防死循环挂起。

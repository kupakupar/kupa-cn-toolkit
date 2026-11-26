'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_COMMAND_TIMEOUT_SECONDS = 180;
const CMD_C_SEG_RE = /(?:^|[\s;|&(])cmd(?:\.exe)?\s+\/c(?=\s|["']|$)/i;
const INLINE_INTERP_SEG_RE = /(?:^|[\s;|&(])(?:cmd(?:\.exe)?\s+\/c|(?:python(?:\d+(?:\.\d+)?)?(?:\.exe)?|py(?:\.exe)?)\s+(?:[^\n|;&"']+\s+)?-c|node(?:\.exe)?\s+(?:[^\n|;&"']+\s+)?-e)(?=\s|["']|$)/i;

function detectPwshCommandHazard(commandLine, { platform = process.platform } = {}) {
  if (platform !== 'win32') return null;
  const cmd = typeof commandLine === 'string' ? commandLine : '';
  if (!cmd || !cmd.trim()) return null;

  const n = cmd.length;
  let state = 'NORMAL';
  let doubleQuoteStartIdx = -1;
  let lastSegBoundary = 0;

  let i = 0;
  while (i < n) {
    const ch = cmd[i];

    if (state === 'NORMAL') {
      if (ch === '#' && (i === 0 || /[\s;|&({]/.test(cmd[i - 1]))) {
        while (i < n && cmd[i] !== '\n') i++;
        continue;
      }
      if (ch === '`') {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if (ch === '@' && (cmd[i + 1] === "'" || cmd[i + 1] === '"')) {
        const quoteKind = cmd[i + 1];
        const m = cmd.slice(i + 2).match(/^[ \t]*\r?\n/);
        if (m) {
          state = quoteKind === "'" ? 'HERE_SINGLE' : 'HERE_DOUBLE';
          i += 2 + m[0].length;
          continue;
        }
      }
      if (ch === "'") {
        state = 'SINGLE';
        i++;
        continue;
      }
      if (ch === '"') {
        state = 'DOUBLE';
        doubleQuoteStartIdx = i;
        i++;
        continue;
      }
      if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
        lastSegBoundary = i + 1;
      }
      i++;
      continue;
    }

    if (state === 'SINGLE') {
      if (ch === "'") {
        if (cmd[i + 1] === "'") {
          i += 2;
          continue;
        }
        state = 'NORMAL';
      }
      i++;
      continue;
    }

    if (state === 'HERE_SINGLE') {
      if ((i === 0 || cmd[i - 1] === '\n') && ch === "'" && cmd[i + 1] === '@') {
        const nextAfter = i + 2 < n ? cmd[i + 2] : '';
        if (nextAfter === '' || /[\r\n\s;|&)>]/.test(nextAfter)) {
          state = 'NORMAL';
          i += 2;
          continue;
        }
      }
      i++;
      continue;
    }

    if (state === 'HERE_DOUBLE') {
      if (ch === '`') {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if ((i === 0 || cmd[i - 1] === '\n') && ch === '"' && cmd[i + 1] === '@') {
        const nextAfter = i + 2 < n ? cmd[i + 2] : '';
        if (nextAfter === '' || /[\r\n\s;|&)>]/.test(nextAfter)) {
          state = 'NORMAL';
          i += 2;
          continue;
        }
      }
      i++;
      continue;
    }

    if (state === 'DOUBLE') {
      if (ch === '`') {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if (ch === '"') {
        let bsCount = 0;
        let k = i - 1;
        while (k > doubleQuoteStartIdx && cmd[k] === '\\') {
          bsCount++;
          k--;
        }
        if (bsCount % 2 === 1) {
          const nextChar = i + 1 < n ? cmd[i + 1] : '';
          const isTrailingBoundary = nextChar === '' || /[\s;|&)>]/.test(nextChar);
          const segBefore = cmd.slice(lastSegBoundary, doubleQuoteStartIdx);
          if (!isTrailingBoundary || INLINE_INTERP_SEG_RE.test(segBefore)) {
            if (CMD_C_SEG_RE.test(segBefore) || CMD_C_SEG_RE.test(cmd)) {
              return {
                code: 'pwsh_cmd_escaped_quote',
                reason:
                  'Windows pwsh 下禁止在 cmd /c 双引号内使用反斜杠 \\" 嵌套引号（会被拆碎报 is not recognized）。请改将命令写入临时 .cmd 文件后用 `& cmd /c <脚本路径>` 执行。',
              };
            }
            return {
              code: 'pwsh_backslash_quote',
              reason:
                'Windows 终端为 PowerShell 7（转义符是反引号 ` 而非 \\），双引号内使用 Bash 风格 \\" 会提前截断字符串触发 ParserError。请改用单引号 Here-String 管道（@\' ... \'@ | python -X utf8 - 或 @\' ... \'@ | node -）、外层单引号，或先用 write_file 写入临时脚本后再执行。',
            };
          }
        }
        if (cmd[i + 1] === '"') {
          i += 2;
          continue;
        }
        state = 'NORMAL';
        doubleQuoteStartIdx = -1;
      }
      i++;
    }
  }

  if (state !== 'NORMAL') {
    return {
      code: 'pwsh_unterminated_quote',
      reason:
        '检测到命令行存在未闭合的引号或 Here-String（Windows PowerShell 7 会直接报语法错误或挂起等待输入）。请检查单引号、双引号或行首 \'@ 闭合配对后重试。',
    };
  }

  return null;
}

function getDefaultConfigPath() {
  return path.join(os.homedir(), '.gemini', 'config', 'config.json');
}

function isAutoExecTrusted(configPath = getDefaultConfigPath()) {
  try {
    if (!configPath || !fs.existsSync(configPath)) return false;
    const raw = fs.readFileSync(configPath, 'utf8');
    if (!raw || !raw.trim()) return false;
    const parsed = JSON.parse(raw);
    const settings = parsed && typeof parsed === 'object' ? parsed.userSettings : null;
    if (!settings || typeof settings !== 'object') return false;
    return (
      settings.permissionPreset === 'AGENT_PERMISSION_PRESET_TURBO' ||
      settings.autoExecutionPolicy === 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER'
    );
  } catch {
    return false;
  }
}

function evaluatePreToolUseRunCommand(
  payload = {},
  { state = {}, platform = process.platform, configPath } = {}
) {
  const passDecision = isAutoExecTrusted(configPath) ? 'allow' : 'ask';

  if (state && state.pwshCommandGuard === false) {
    return { decision: passDecision };
  }

  const toolName = String(payload?.toolCall?.name || '').trim();
  if (toolName && toolName !== 'run_command') {
    return { decision: passDecision };
  }

  const args =
    payload?.toolCall?.args && typeof payload.toolCall.args === 'object'
      ? payload.toolCall.args
      : {};
  const cmd = typeof args.CommandLine === 'string' ? args.CommandLine : '';

  const hazard = detectPwshCommandHazard(cmd, { platform });
  if (hazard) {
    return {
      decision: 'deny',
      reason: hazard.reason,
    };
  }

  const isDaemon =
    args.IsDaemon === true || String(args.IsDaemon || '').toLowerCase() === 'true';
  const timeoutNum = Number(args.NotificationTimeoutSeconds);
  if (!isDaemon && (!Number.isFinite(timeoutNum) || timeoutNum <= 0)) {
    return {
      decision: passDecision,
      overwrite: {
        NotificationTimeoutSeconds: DEFAULT_COMMAND_TIMEOUT_SECONDS,
      },
    };
  }

  return { decision: passDecision };
}

module.exports = {
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  detectPwshCommandHazard,
  isAutoExecTrusted,
  evaluatePreToolUseRunCommand,
};

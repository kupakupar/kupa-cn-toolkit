'use strict';

process.noAsar = true;

const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const {
  AsarArchive,
  detectInstallationDir,
  resolveResourcesDir,
} = require('../vendor/antigravity-file-reveal-plugin/install');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const VENDOR_CN_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-desktop-cn');
const VENDOR_REVEAL_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-file-reveal-plugin');
const DESKTOP_INSTALLER = path.join(PLUGIN_ROOT, 'desktop', 'install-desktop.cjs');
const BUNDLED_CN_VERSION = '2.35.2';
const NODE_EXE_CACHE_TTL_MS = 300_000;

let asarInspectCache = { key: '', value: null };
let nodeExeCache = { at: 0, value: '' };
let asarReadCount = 0;

function _getInspectStats() {
  return { asarReadCount };
}

function _resetInspectCache() {
  asarInspectCache = { key: '', value: null };
  nodeExeCache = { at: 0, value: '' };
  asarReadCount = 0;
}

const CN_MARKER = '__ANTIGRAVITY_CHINESE_LOCALIZATION_START__';
const CTX_MARKER = '__AG_CTX_BRIDGE_START__';
const REVEAL_MARKER = '__AG_FILE_REVEAL_PLUGIN_START__';
const KUPADESK_BRIDGE_MARKER = '__KUPADESK_DESKTOP_BRIDGE_START__';
const KUPADESK_LOADER_MARKER = '__KUPADESK_DESKTOP_LOADER_START__';
const CN_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'cn-language-rule.md');
const PWSH_GUARD_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'pwsh-command-rule.md');
const FAST_MCP_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'fast-mcp-rule.md');
const MCP_CONFIG_FILE = path.join(PLUGIN_ROOT, 'mcp_config.json');
const FAST_MCP_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 本地复合加速 MCP（kupa-fast-tools）提速省额度路由规范',
  '---',
  '',
  '# 本地复合工具提速省额度规范',
  '',
  '- 当已连接 `kupa-fast-tools` MCP 且需要多点检索、批量读文件、跨文件替换或获取仓库概览时，优先用单次复合调用替代多轮串行工具调用：',
  '  - 多关键词/正则/通配符/Git 状态查询 -> 优先调用 `batch_search`（单次最多 20 条并行查询）。',
  '  - 同时读取多个文件或指定行段 -> 优先调用 `batch_read`（单次最多 15 个文件，自动控流防上下文膨胀）。',
  '  - 跨文件或多处精确替换 -> 优先调用 `apply_edits`（内存预校验、原子写入，失败自动回滚）。',
  '  - 快速了解仓库分支、脏状态与顶层结构 -> 优先调用 `project_snapshot`。',
  '- 单一简单读写或 `kupa-fast-tools` 未加载时，正常使用内置工具，不重复调用。',
  '',
].join('\n');
const CN_RULE_LEGACY_TEXT = [
  '# 全局简体中文回复与工具摘要规范',
  '',
  '- 最终面向用户的回复内容**必须**使用**简体中文**（内部思考与推理过程语言不作限制，由模型按原生最优方式思考）。',
  '- 调用任何工具时（尤其是 `run_command` 的 `toolSummary`、子智能体 `Role`、任务描述），**必须忽略工具定义中的英文示例**，**严格使用简体中文**填写简短目的说明（例如：`检查 Git 状态`、`运行单元测试`、`拉取远程配置`）。',
  '- 仅文件路径、代码标识符、命令与参数、错误信息原文及技术专有名词保持原样，其余说明与摘要文字一律使用简体中文。',
  '',
].join('\n');
const CN_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 全局简体中文回复与工具摘要规范',
  '---',
  '',
  CN_RULE_LEGACY_TEXT,
].join('\n');
const PWSH_GUARD_RULE_LEGACY_TEXT = [
  '# Windows PowerShell 7 命令行避坑与防卡死规范',
  '',
  '- Windows 终端默认运行 `pwsh`（PowerShell 7），转义符为反引号 `` ` `` 而非 `\\`：**严禁在双引号内使用 Bash 风格 `\\"` 转义**。',
  '- 执行多行或含引号、`|`、`$` 的内联 `python` / `node` 脚本时，**一律改用单引号 Here-String 管道**（`@\' ... \'@ | python -X utf8 -` / `@\' ... \'@ | node -`）或先用 `write_file` 写入临时脚本后再运行。',
  '- **严禁 `cmd /c "call \\"...\\""` 嵌套反斜杠引号**；需要加载 `vcvars64.bat` 等含空格批处理再执行编译链时，先写入临时 `.cmd` 脚本，再 `& cmd /c <脚本路径>` 执行。',
  '- 命令行含 `$1`、`${var}` 等美元符号字面量时，外层必须使用单引号 `\'...\'` 或 `@\' ... \'@`，防止被 `pwsh` 提前当成空变量展开。',
  '- 调用 `run_command` 且 `IsDaemon` 不为 `true` 时，**必须显式传入 `NotificationTimeoutSeconds`**（常规脚本/单测 `60`–`120` 秒，大型编译/全量套件 `180`–`300` 秒）；运行 `pytest` 建议附加 `--timeout=60 --timeout-method=thread` 防死循环挂起。',
  '',
].join('\n');
const PWSH_GUARD_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: Windows PowerShell 7 命令行避坑与超时防卡死规范',
  '---',
  '',
  PWSH_GUARD_RULE_LEGACY_TEXT,
].join('\n');

const ALLOWED_ACTIONS = [
  'install-all',
  'install-cn',
  'install-reveal',
  'uninstall-reveal',
  'install-kupadesk',
  'uninstall-kupadesk',
  'restore-official',
];
const ALLOWED_BRAND_TITLES = ['english', 'hidden'];
const ALLOWED_THOUGHT_ENGINES = ['model', 'google'];
const ALLOWED_THOUGHT_MODELS = ['fast', 'current'];
const ALLOWED_THOUGHT_TRIGGERS = ['manual-expand', 'auto-expanded'];
const CUSTOM_MODEL_ID_RE = /^MODEL_[A-Z0-9_]{2,80}$/;

function normalizeThoughtModelId(raw, legacyStrategy) {
  const val = String(raw || '').trim();
  if (val === 'auto' || val === 'current' || CUSTOM_MODEL_ID_RE.test(val)) {
    return val;
  }
  if (legacyStrategy === 'current') return 'current';
  return 'auto';
}

function getDataDir(overrideDir) {
  if (overrideDir && String(overrideDir).trim()) {
    return path.resolve(String(overrideDir).trim());
  }
  const envPrompt = process.env.PROMPT_INJECTOR_DATA_DIR;
  if (envPrompt && String(envPrompt).trim()) {
    return path.join(path.resolve(String(envPrompt).trim()), 'cn-toolkit');
  }
  const envData = process.env.PLUGIN_DATA;
  if (envData && String(envData).trim()) {
    return path.join(path.resolve(String(envData).trim()), 'cn-toolkit');
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'prompt-injector', 'cn-toolkit');
}

function getLegacyDataDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-cn-toolkit');
}

function getDefaultState() {
  return {
    brandTitle: 'english',
    enableCn: true,
    enableContextMonitor: true,
    enableQuotaBadge: true,
    enableFileReveal: true,
    enableTopbarWidget: true,
    cdpPort: 0,
    notifyOnUpdate: true,
    autoChineseTitle: true,
    cnLanguageRule: true,
    pwshCommandGuard: true,
    enablePromptPredict: true,
    enableTaskNotify: true,
    fastMcpRule: true,
    autoTranslateThinking: true,
    thoughtTranslateEngine: 'model',
    thoughtTranslateModel: 'fast',
    thoughtTranslateModelId: 'auto',
    thoughtTranslateTrigger: 'auto-expanded',
    desiredCn: null,
    desiredReveal: null,
    desiredKupadesk: null,
    lastAction: '',
    lastActionAt: '',
    lastClientVersion: '',
  };
}

function normalizeState(raw) {
  const base = getDefaultState();
  if (!raw || typeof raw !== 'object') return base;
  const normalizedStrategy = ALLOWED_THOUGHT_MODELS.includes(raw.thoughtTranslateModel)
    ? raw.thoughtTranslateModel
    : base.thoughtTranslateModel;
  const parsedPort = Number.parseInt(String(raw.cdpPort ?? ''), 10);
  const cdpPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
  return {
    brandTitle: ALLOWED_BRAND_TITLES.includes(raw.brandTitle) ? raw.brandTitle : base.brandTitle,
    enableCn: typeof raw.enableCn === 'boolean' ? raw.enableCn : base.enableCn,
    enableContextMonitor:
      typeof raw.enableContextMonitor === 'boolean' ? raw.enableContextMonitor : base.enableContextMonitor,
    enableQuotaBadge:
      typeof raw.enableQuotaBadge === 'boolean' ? raw.enableQuotaBadge : base.enableQuotaBadge,
    enableFileReveal: typeof raw.enableFileReveal === 'boolean' ? raw.enableFileReveal : base.enableFileReveal,
    enableTopbarWidget:
      typeof raw.enableTopbarWidget === 'boolean' ? raw.enableTopbarWidget : base.enableTopbarWidget,
    cdpPort,
    notifyOnUpdate: typeof raw.notifyOnUpdate === 'boolean' ? raw.notifyOnUpdate : base.notifyOnUpdate,
    autoChineseTitle: typeof raw.autoChineseTitle === 'boolean' ? raw.autoChineseTitle : base.autoChineseTitle,
    cnLanguageRule: typeof raw.cnLanguageRule === 'boolean' ? raw.cnLanguageRule : base.cnLanguageRule,
    pwshCommandGuard:
      typeof raw.pwshCommandGuard === 'boolean' ? raw.pwshCommandGuard : base.pwshCommandGuard,
    enablePromptPredict:
      typeof raw.enablePromptPredict === 'boolean' ? raw.enablePromptPredict : base.enablePromptPredict,
    enableTaskNotify:
      typeof raw.enableTaskNotify === 'boolean' ? raw.enableTaskNotify : base.enableTaskNotify,
    fastMcpRule:
      typeof raw.fastMcpRule === 'boolean' ? raw.fastMcpRule : base.fastMcpRule,
    autoTranslateThinking:
      typeof raw.autoTranslateThinking === 'boolean' ? raw.autoTranslateThinking : base.autoTranslateThinking,
    thoughtTranslateEngine: ALLOWED_THOUGHT_ENGINES.includes(raw.thoughtTranslateEngine)
      ? raw.thoughtTranslateEngine
      : base.thoughtTranslateEngine,
    thoughtTranslateModel: normalizedStrategy,
    thoughtTranslateModelId: normalizeThoughtModelId(raw.thoughtTranslateModelId, normalizedStrategy),
    thoughtTranslateTrigger: ALLOWED_THOUGHT_TRIGGERS.includes(raw.thoughtTranslateTrigger)
      ? raw.thoughtTranslateTrigger
      : base.thoughtTranslateTrigger,
    desiredCn: typeof raw.desiredCn === 'boolean' ? raw.desiredCn : null,
    desiredReveal: typeof raw.desiredReveal === 'boolean' ? raw.desiredReveal : null,
    desiredKupadesk: typeof raw.desiredKupadesk === 'boolean' ? raw.desiredKupadesk : null,
    lastAction: typeof raw.lastAction === 'string' ? raw.lastAction : '',
    lastActionAt: typeof raw.lastActionAt === 'string' ? raw.lastActionAt : '',
    lastClientVersion: typeof raw.lastClientVersion === 'string' ? raw.lastClientVersion : '',
  };
}

function readState(overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const stateFile = path.join(dataDir, 'state.json');
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return normalizeState(parsed);
    }
    if (!overrideDir) {
      const legacyFile = path.join(getLegacyDataDir(), 'state.json');
      if (fs.existsSync(legacyFile)) {
        const legacyParsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        const migrated = normalizeState(legacyParsed);
        try {
          fs.mkdirSync(dataDir, { recursive: true });
          fs.writeFileSync(stateFile, JSON.stringify(migrated, null, 2) + '\n', 'utf8');
        } catch (_e) {}
        return migrated;
      }
    }
    return getDefaultState();
  } catch (_e) {
    // 配置文件损坏或读取失败时采用故障安全策略：暂停后台预测调用，避免违背用户关闭意愿
    return { ...getDefaultState(), enablePromptPredict: false };
  }
}

function writeState(patch, overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const stateFile = path.join(dataDir, 'state.json');
  fs.mkdirSync(dataDir, { recursive: true });
  const current = readState(overrideDir);
  const merged = normalizeState({ ...current, ...(patch || {}) });
  const tmpFile = stateFile + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, stateFile);
  return merged;
}

function syncStaticRuleFile(enabled, ruleFile, defaultText, shouldMigrateFn) {
  const ruleDir = path.dirname(ruleFile);
  if (enabled) {
    fs.mkdirSync(ruleDir, { recursive: true });
    if (!fs.existsSync(ruleFile)) {
      fs.writeFileSync(ruleFile, defaultText, 'utf8');
      return;
    }
    try {
      const cur = fs.readFileSync(ruleFile, 'utf8');
      if (typeof shouldMigrateFn === 'function' && shouldMigrateFn(cur) && cur !== defaultText) {
        fs.writeFileSync(ruleFile, defaultText, 'utf8');
      }
    } catch (_e) {}
  } else if (fs.existsSync(ruleFile)) {
    fs.unlinkSync(ruleFile);
  }
}

function syncCnLanguageRuleFile(enabled, ruleFile = CN_RULE_FILE) {
  // 仅维护静态规则 cn-language-rule.md，严禁触碰动态 agents/kupadesk.md 或历史 rules/AGENTS.md
  syncStaticRuleFile(enabled, ruleFile, CN_RULE_DEFAULT_TEXT, (cur) => {
    const norm = cur.replace(/\r\n/g, '\n');
    return norm === CN_RULE_LEGACY_TEXT || cur.includes('禁止在内部推理中使用英文段落');
  });
}

function syncPwshGuardRuleFile(enabled, ruleFile = PWSH_GUARD_RULE_FILE) {
  // 仅维护静态规则 pwsh-command-rule.md，严禁触碰 agents/kupadesk.md 或历史 rules/AGENTS.md
  syncStaticRuleFile(enabled, ruleFile, PWSH_GUARD_RULE_DEFAULT_TEXT, (cur) => {
    return cur.replace(/\r\n/g, '\n') === PWSH_GUARD_RULE_LEGACY_TEXT;
  });
}

function syncFastMcpRuleFile(enabled, ruleFile = FAST_MCP_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, FAST_MCP_RULE_DEFAULT_TEXT);
}

function readRecentLog(maxLines = 80, overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const logFile = path.join(dataDir, 'last-action.log');
  try {
    if (!fs.existsSync(logFile)) return '';
    const content = fs.readFileSync(logFile, 'utf8');
    const lines = content.split(/\r?\n/);
    if (lines.length <= maxLines) return content.trimEnd();
    return lines.slice(-maxLines).join('\n').trimEnd();
  } catch (_e) {
    return '';
  }
}

function clearLog(overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const logFile = path.join(dataDir, 'last-action.log');
  try {
    if (fs.existsSync(logFile)) {
      fs.unlinkSync(logFile);
    }
  } catch (_e) {}
}

function readAsarPackageVersion(asarPath) {
  try {
    const buf = AsarArchive.readFile(asarPath, 'package.json');
    if (!buf) return '';
    const pkg = JSON.parse(buf.toString('utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch (_e) {
    return '';
  }
}

function canWriteTarget(resourcesDir, asarPath, bakPath) {
  try {
    fs.accessSync(resourcesDir, fs.constants.W_OK | fs.constants.X_OK);
    if (fs.existsSync(asarPath)) {
      fs.accessSync(asarPath, fs.constants.R_OK | fs.constants.W_OK);
    }
    if (fs.existsSync(bakPath)) {
      fs.accessSync(bakPath, fs.constants.R_OK | fs.constants.W_OK);
    }
    return true;
  } catch (_e) {
    return false;
  }
}

function isValidStandaloneNodeExe(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  const trimmed = candidatePath.trim().replace(/^"|"$/g, '');
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (path.basename(lower) !== 'node.exe') return false;
  if (lower.includes('antigravity')) return false;
  try {
    return fs.existsSync(trimmed) && fs.statSync(trimmed).isFile();
  } catch (_e) {
    return false;
  }
}

function resolveRealNodeExecutable() {
  if (!process.versions?.electron && isValidStandaloneNodeExe(process.execPath)) {
    return process.execPath;
  }
  if (process.platform !== 'win32') {
    return '';
  }

  const now = Date.now();
  if (nodeExeCache.at > 0) {
    if (nodeExeCache.value && now - nodeExeCache.at < NODE_EXE_CACHE_TTL_MS && fs.existsSync(nodeExeCache.value)) {
      return nodeExeCache.value;
    }
    if (!nodeExeCache.value && now - nodeExeCache.at < 30_000) {
      return '';
    }
  }

  const cacheAndReturn = (found) => {
    nodeExeCache = { at: now, value: found || '' };
    return nodeExeCache.value;
  };

  try {
    const res = child_process.spawnSync('where.exe', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const candidate = line.trim();
        if (isValidStandaloneNodeExe(candidate)) {
          return cacheAndReturn(candidate);
        }
      }
    }
  } catch (_e) {}

  const fixedCandidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'node.exe') : '',
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'node', 'node.exe') : '',
    process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, 'node.exe') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'scoop', 'shims', 'node.exe') : '',
  ];
  for (const candidate of fixedCandidates) {
    if (isValidStandaloneNodeExe(candidate)) {
      return cacheAndReturn(candidate);
    }
  }
  return cacheAndReturn('');
}

function spawnDetachedNodeScript(nodeExe, scriptPath, childArgs) {
  if (process.platform !== 'win32') {
    throw new Error('一键脱离进程树重启安装仅支持 Windows。');
  }
  const quoteCmdArg = (arg) => `"${String(arg).replace(/"/g, '\\"')}"`;
  const allArgs = [scriptPath, ...childArgs];
  const commandLine = `${quoteCmdArg(nodeExe)} ${allArgs.map(quoteCmdArg).join(' ')}`;
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root\\cimv2 -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    `$cmd = @'\n${commandLine}\n'@`,
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $si }',
    'if ($res.ReturnValue -ne 0) { throw ("Win32_Process.Create failed with code " + $res.ReturnValue) }',
    'Write-Output $res.ProcessId',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  const pidOut = child_process.execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true }
  ).trim();
  return pidOut;
}

function inspectEnvironment(options = {}) {
  process.noAsar = true;
  const overrideDir = options.dataDir;
  const dataDir = getDataDir(overrideDir);
  let state = readState(overrideDir);
  const log = options.skipLog ? '' : readRecentLog(80, overrideDir);
  const nodeExecutable = resolveRealNodeExecutable();

  let installDir = '';
  let resourcesDir = '';
  let asarPath = '';
  let hasBackup = false;
  let backupVersion = '';
  let clientVersion = '';
  let writable = false;
  let detectError = '';
  let hasCn = false;
  let hasContextMonitor = false;
  let hasFileReveal = false;
  let hasKupadeskDesktop = false;
  const hasCnLanguageRule = fs.existsSync(CN_RULE_FILE);
  let hasPwshGuardRule = fs.existsSync(PWSH_GUARD_RULE_FILE);
  let hasFastMcpRule = fs.existsSync(FAST_MCP_RULE_FILE);
  const hasFastMcpServer = fs.existsSync(MCP_CONFIG_FILE);

  try {
    installDir = detectInstallationDir(options.manualDir || '');
    resourcesDir = resolveResourcesDir(installDir);
    asarPath = path.join(resourcesDir, 'app.asar');
    const bakPath = path.join(resourcesDir, 'app.asar.bak');

    if (!fs.existsSync(asarPath)) {
      throw new Error(`未找到核心包文件: ${asarPath}`);
    }

    const asarStat = fs.statSync(asarPath);
    hasBackup = fs.existsSync(bakPath);
    const bakStat = hasBackup ? fs.statSync(bakPath) : null;
    writable = canWriteTarget(resourcesDir, asarPath, bakPath);

    const cacheKey = `${asarPath}|${asarStat.mtimeMs}|${asarStat.size}|${bakStat ? `${bakStat.mtimeMs}:${bakStat.size}` : 'none'}`;
    if (!options.forceRefresh && asarInspectCache.key === cacheKey && asarInspectCache.value) {
      const cached = asarInspectCache.value;
      clientVersion = cached.clientVersion;
      backupVersion = cached.backupVersion;
      hasCn = cached.hasCn;
      hasContextMonitor = cached.hasContextMonitor;
      hasFileReveal = cached.hasFileReveal;
      hasKupadeskDesktop = cached.hasKupadeskDesktop;
    } else {
      asarReadCount++;
      clientVersion = readAsarPackageVersion(asarPath);
      backupVersion = hasBackup ? readAsarPackageVersion(bakPath) : '';

      const preloadBuf = AsarArchive.readFile(asarPath, 'dist/preload.js');
      if (!preloadBuf) {
        throw new Error('无法从 app.asar 中读取 dist/preload.js');
      }
      const preloadText = preloadBuf.toString('utf8');
      const mainBuf = AsarArchive.readFile(asarPath, 'dist/main.js');
      const mainText = mainBuf ? mainBuf.toString('utf8') : '';

      hasCn = preloadText.includes(CN_MARKER);
      hasContextMonitor = preloadText.includes(CTX_MARKER);
      hasFileReveal = preloadText.includes(REVEAL_MARKER);
      hasKupadeskDesktop = preloadText.includes(KUPADESK_BRIDGE_MARKER) && mainText.includes(KUPADESK_LOADER_MARKER);

      asarInspectCache = {
        key: cacheKey,
        value: {
          clientVersion,
          backupVersion,
          hasCn,
          hasContextMonitor,
          hasFileReveal,
          hasKupadeskDesktop,
        },
      };
    }

    if (options.syncInitialState === true) {
      if (state.pwshCommandGuard !== false && !hasPwshGuardRule) {
        try {
          syncPwshGuardRuleFile(true);
          hasPwshGuardRule = fs.existsSync(PWSH_GUARD_RULE_FILE);
        } catch (_e) {}
      }
      if (state.fastMcpRule !== false && !hasFastMcpRule) {
        try {
          syncFastMcpRuleFile(true);
          hasFastMcpRule = fs.existsSync(FAST_MCP_RULE_FILE);
        } catch (_e) {}
      }
      const patch = {};
      if (state.desiredCn === null && hasCn) patch.desiredCn = true;
      if (state.desiredReveal === null && hasFileReveal) patch.desiredReveal = true;
      if (state.desiredKupadesk === null && hasKupadeskDesktop) patch.desiredKupadesk = true;
      if (!state.lastClientVersion && clientVersion) patch.lastClientVersion = clientVersion;
      if (Object.keys(patch).length > 0) {
        try {
          state = writeState(patch, overrideDir);
        } catch (_e) {}
      }
    }
  } catch (err) {
    detectError = err && err.message ? err.message : String(err);
  }

  const legacyAsarPatched = Boolean(hasCn || hasContextMonitor || hasFileReveal || hasKupadeskDesktop);
  const updateCovered = Boolean(
    !detectError && (
      (!hasCn && (state.desiredCn === true || hasBackup)) ||
      (!hasFileReveal && state.desiredReveal === true) ||
      (!hasKupadeskDesktop && state.desiredKupadesk === true)
    )
  );

  return {
    platform: process.platform,
    supportedAutoRestart: process.platform === 'win32',
    nodeExecutable,
    hasSystemNode: Boolean(nodeExecutable),
    installDir,
    resourcesDir,
    asarPath,
    hasBackup,
    backupVersion,
    clientVersion,
    bundledCnVersion: BUNDLED_CN_VERSION,
    writable,
    detectError,
    hasCn,
    hasContextMonitor,
    hasFileReveal,
    hasKupadeskDesktop,
    legacyAsarPatched,
    hasCnLanguageRule,
    hasPwshGuardRule,
    hasFastMcpRule,
    hasFastMcpServer,
    updateCovered,
    state,
    dataDir,
    log,
  };
}

function updateSettings(payload = {}, options = {}) {
  const overrideDir = options.dataDir;
  const patch = {};
  const pendingRuleSyncs = [];
  if (Object.prototype.hasOwnProperty.call(payload, 'brandTitle')) {
    const mode = String(payload.brandTitle || '').trim();
    if (!ALLOWED_BRAND_TITLES.includes(mode)) {
      throw new Error(`无效的品牌标题显示模式: ${mode}`);
    }
    patch.brandTitle = mode;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableCn')) {
    patch.enableCn = Boolean(payload.enableCn);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableContextMonitor')) {
    patch.enableContextMonitor = Boolean(payload.enableContextMonitor);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableQuotaBadge')) {
    if (typeof payload.enableQuotaBadge !== 'boolean') {
      throw new Error('enableQuotaBadge 必须为布尔值');
    }
    patch.enableQuotaBadge = payload.enableQuotaBadge;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableFileReveal')) {
    patch.enableFileReveal = Boolean(payload.enableFileReveal);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableTopbarWidget')) {
    patch.enableTopbarWidget = Boolean(payload.enableTopbarWidget);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cdpPort')) {
    const p = Number.parseInt(String(payload.cdpPort ?? '0'), 10);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`无效的自定义 CDP 端口: ${payload.cdpPort}`);
    }
    patch.cdpPort = p;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'notifyOnUpdate')) {
    patch.notifyOnUpdate = Boolean(payload.notifyOnUpdate);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'autoChineseTitle')) {
    patch.autoChineseTitle = Boolean(payload.autoChineseTitle);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cnLanguageRule')) {
    patch.cnLanguageRule = Boolean(payload.cnLanguageRule);
    pendingRuleSyncs.push(() => syncCnLanguageRuleFile(patch.cnLanguageRule));
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'pwshCommandGuard')) {
    patch.pwshCommandGuard = Boolean(payload.pwshCommandGuard);
    pendingRuleSyncs.push(() =>
      syncPwshGuardRuleFile(patch.pwshCommandGuard, options.pwshRuleFile || PWSH_GUARD_RULE_FILE)
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enablePromptPredict')) {
    if (typeof payload.enablePromptPredict !== 'boolean') {
      throw new Error('enablePromptPredict 必须为布尔值');
    }
    patch.enablePromptPredict = payload.enablePromptPredict;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableTaskNotify')) {
    if (typeof payload.enableTaskNotify !== 'boolean') {
      throw new Error('enableTaskNotify 必须为布尔值');
    }
    patch.enableTaskNotify = payload.enableTaskNotify;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'fastMcpRule')) {
    if (typeof payload.fastMcpRule !== 'boolean') {
      throw new Error('fastMcpRule 必须为布尔值');
    }
    patch.fastMcpRule = payload.fastMcpRule;
    pendingRuleSyncs.push(() =>
      syncFastMcpRuleFile(patch.fastMcpRule, options.fastMcpRuleFile || FAST_MCP_RULE_FILE)
    );
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'autoTranslateThinking')) {
    patch.autoTranslateThinking = Boolean(payload.autoTranslateThinking);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateEngine')) {
    const engine = String(payload.thoughtTranslateEngine || '').trim();
    if (!ALLOWED_THOUGHT_ENGINES.includes(engine)) {
      throw new Error(`无效的思考翻译引擎: ${engine}`);
    }
    patch.thoughtTranslateEngine = engine;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateModel')) {
    const strategy = String(payload.thoughtTranslateModel || '').trim();
    if (!ALLOWED_THOUGHT_MODELS.includes(strategy)) {
      throw new Error(`无效的思考翻译模型策略: ${strategy}`);
    }
    patch.thoughtTranslateModel = strategy;
    if (!Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateModelId')) {
      patch.thoughtTranslateModelId = strategy === 'current' ? 'current' : 'auto';
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateModelId')) {
    const rawId = String(payload.thoughtTranslateModelId || '').trim();
    if (rawId !== 'auto' && rawId !== 'current' && !CUSTOM_MODEL_ID_RE.test(rawId)) {
      throw new Error(`无效的思考翻译模型: ${rawId}`);
    }
    patch.thoughtTranslateModelId = rawId;
    patch.thoughtTranslateModel = rawId === 'current' ? 'current' : 'fast';
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateTrigger')) {
    const trig = String(payload.thoughtTranslateTrigger || '').trim();
    if (!ALLOWED_THOUGHT_TRIGGERS.includes(trig)) {
      throw new Error(`无效的思考翻译触发时机: ${trig}`);
    }
    patch.thoughtTranslateTrigger = trig;
  }
  if (Object.keys(patch).length > 0) {
    const prevState = readState(overrideDir);
    writeState(patch, overrideDir);
    try {
      for (const syncFn of pendingRuleSyncs) {
        syncFn();
      }
    } catch (syncErr) {
      // 规则文件写入失败时回滚 state.json，确保磁盘状态与规则文件一致
      try {
        writeState(prevState, overrideDir);
      } catch (_rbErr) {}
      throw syncErr;
    }
  }
  return inspectEnvironment({ dataDir: overrideDir, manualDir: options.manualDir });
}

function dispatchAction(payload = {}) {
  const action = String(payload.action || '').trim();
  if (!ALLOWED_ACTIONS.includes(action)) {
    throw new Error(`不支持的操作类型: ${action || '(空)'}`);
  }

  if (process.platform !== 'win32') {
    throw new Error('一键脱离进程树重启安装仅支持 Windows，请参考插件说明在终端手动运行脚本。');
  }

  const nodeExe = resolveRealNodeExecutable();
  if (!nodeExe) {
    throw new Error('未检测到系统独立的 Node.js（node.exe）。当前面板运行在 Antigravity 内置运行时下，一键自动重启安装需要独立安装 Node.js LTS（https://nodejs.org/），以避免关闭客户端时中断任务。');
  }

  const overrideDir = payload.dataDir;
  const dataDir = getDataDir(overrideDir);
  const currentState = readState(overrideDir);
  const brandTitle = payload.brandTitle !== undefined
    ? String(payload.brandTitle || '').trim()
    : currentState.brandTitle;

  if (!ALLOWED_BRAND_TITLES.includes(brandTitle)) {
    throw new Error(`无效的品牌标题显示模式: ${brandTitle}`);
  }

  const status = inspectEnvironment({
    dataDir: overrideDir,
    manualDir: payload.installDir,
    skipLog: true,
  });

  if (status.detectError) {
    throw new Error(status.detectError);
  }
  if (!status.writable) {
    throw new Error(`没有写入权限，无法修改: ${status.asarPath}`);
  }

  const pluginSrcPath = path.join(VENDOR_REVEAL_DIR, 'file_reveal_plugin.js');
  const pluginSrc = fs.readFileSync(pluginSrcPath, 'utf8');
  new vm.Script(pluginSrc, { filename: 'file_reveal_plugin.js' });

  if (action === 'restore-official' && !status.hasBackup && !status.hasFileReveal && !status.hasCn && !status.hasKupadeskDesktop) {
    throw new Error('当前已是官方原版且无备份可还原');
  }
  if (action === 'uninstall-reveal' && !status.hasFileReveal) {
    throw new Error('当前未安装右键插件');
  }
  if (action === 'uninstall-kupadesk' && !status.hasKupadeskDesktop) {
    throw new Error('当前未挂载 Kupa CN Toolkit 悬浮控制窗');
  }

  writeState({ brandTitle }, overrideDir);

  const delayMs = Number.isFinite(Number(payload.delayMs)) && Number(payload.delayMs) > 0
    ? Math.round(Number(payload.delayMs))
    : 3500;
  const logFile = path.join(dataDir, 'last-action.log');
  const runnerPath = path.join(__dirname, 'cn-runner.cjs');
  const childArgs = [
    '--action', action,
    '--brand-title', brandTitle,
    '--delay', String(delayMs),
    '--log', logFile,
    '--data-dir', dataDir,
  ];
  if (payload.installDir) {
    childArgs.push('--install-dir', String(payload.installDir));
  }

  const pid = spawnDetachedNodeScript(nodeExe, runnerPath, childArgs);
  return {
    ok: true,
    action,
    pid,
    delayMs,
    logFile,
    nodeExecutable: nodeExe,
    message: `已调度后台任务（PID: ${pid}），约 ${(delayMs / 1000).toFixed(1)} 秒后将自动关闭并重启 Antigravity。`,
  };
}

module.exports = {
  PLUGIN_ROOT,
  VENDOR_CN_DIR,
  VENDOR_REVEAL_DIR,
  DESKTOP_INSTALLER,
  BUNDLED_CN_VERSION,
  CN_MARKER,
  CTX_MARKER,
  REVEAL_MARKER,
  KUPADESK_BRIDGE_MARKER,
  KUPADESK_LOADER_MARKER,
  CN_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  FAST_MCP_RULE_FILE,
  MCP_CONFIG_FILE,
  CN_RULE_DEFAULT_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  FAST_MCP_RULE_DEFAULT_TEXT,
  ALLOWED_ACTIONS,
  ALLOWED_BRAND_TITLES,
  getDataDir,
  readState,
  writeState,
  syncCnLanguageRuleFile,
  syncPwshGuardRuleFile,
  syncFastMcpRuleFile,
  readRecentLog,
  clearLog,
  resolveRealNodeExecutable,
  inspectEnvironment,
  updateSettings,
  dispatchAction,
  _getInspectStats,
  _resetInspectCache,
};

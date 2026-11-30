'use strict';

process.noAsar = true;

const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { AsarArchive } = require('../vendor/antigravity-file-reveal-plugin/install');
const { atomicWriteJsonSync } = require('./atomic-fs.cjs');
const {
  PLUGIN_ROOT,
  BUNDLED_CN_VERSION,
  CUSTOM_MODEL_ID_RE,
  getCnDataDir: getDataDir,
  getLegacyCnDataDir: getLegacyDataDir,
  detectInstallationDir,
  resolveResourcesDir,
} = require('./runtime-config.cjs');
const {
  CN_RULE_FILE,
  CLEAN_REPLY_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  FAST_MCP_RULE_FILE,
  CN_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_DEFAULT_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  FAST_MCP_RULE_DEFAULT_TEXT,
  STATIC_RULE_SPECS,
  syncCnLanguageRuleFile,
  syncPwshGuardRuleFile,
  syncFastMcpRuleFile,
  syncCleanReplyRuleFile,
  syncAllStaticRules,
} = require('./rule-templates.cjs');

const VENDOR_CN_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-desktop-cn');
const VENDOR_REVEAL_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-file-reveal-plugin');
const DESKTOP_INSTALLER = path.join(PLUGIN_ROOT, 'desktop', 'install-desktop.cjs');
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
const MCP_CONFIG_FILE = path.join(PLUGIN_ROOT, 'mcp_config.json');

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

function normalizeThoughtModelId(raw, legacyStrategy) {
  const val = String(raw || '').trim();
  if (val === 'auto' || val === 'current' || CUSTOM_MODEL_ID_RE.test(val)) {
    return val;
  }
  if (legacyStrategy === 'current') return 'current';
  return 'auto';
}

const BOOLEAN_STATE_KEYS = [
  'enableCn',
  'enableContextMonitor',
  'enableQuotaBadge',
  'enableProcessFold',
  'enableFileReveal',
  'enableTopbarWidget',
  'notifyOnUpdate',
  'autoChineseTitle',
  'cnLanguageRule',
  'cleanReplyRule',
  'pwshCommandGuard',
  'enablePromptPredict',
  'enableTaskNotify',
  'fastMcpRule',
  'autoTranslateThinking',
];

function getDefaultState() {
  const base = {
    brandTitle: 'english',
    cdpPort: 0,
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
  for (const key of BOOLEAN_STATE_KEYS) base[key] = true;
  return base;
}

function normalizeState(raw) {
  const base = getDefaultState();
  if (!raw || typeof raw !== 'object') return base;
  const normalizedStrategy = ALLOWED_THOUGHT_MODELS.includes(raw.thoughtTranslateModel)
    ? raw.thoughtTranslateModel
    : base.thoughtTranslateModel;
  const parsedPort = Number.parseInt(String(raw.cdpPort ?? ''), 10);
  const cdpPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
  const out = {
    brandTitle: ALLOWED_BRAND_TITLES.includes(raw.brandTitle) ? raw.brandTitle : base.brandTitle,
    cdpPort,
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
  for (const key of BOOLEAN_STATE_KEYS) {
    out[key] = typeof raw[key] === 'boolean' ? raw[key] : base[key];
  }
  return out;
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
          atomicWriteJsonSync(stateFile, migrated);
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
  const current = readState(overrideDir);
  const merged = normalizeState({ ...current, ...(patch || {}) });
  atomicWriteJsonSync(stateFile, merged);
  return merged;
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

function isReadableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch (_e) {
    return false;
  }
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
  const cnRuleFile = options.cnRuleFile || CN_RULE_FILE;
  const cleanReplyRuleFile = options.cleanReplyRuleFile || CLEAN_REPLY_RULE_FILE;
  const pwshRuleFile = options.pwshRuleFile || PWSH_GUARD_RULE_FILE;
  const fastMcpRuleFile = options.fastMcpRuleFile || FAST_MCP_RULE_FILE;
  let hasCnLanguageRule = isReadableFile(cnRuleFile);
  let hasCleanReplyRule = isReadableFile(cleanReplyRuleFile);
  let hasPwshGuardRule = isReadableFile(pwshRuleFile);
  let hasFastMcpRule = isReadableFile(fastMcpRuleFile);
  const hasFastMcpServer = isReadableFile(MCP_CONFIG_FILE);

  // 静态规则初始化同步独立于 app.asar 探测：兼容非默认安装路径，并在升级覆盖后遵循用户关闭状态
  if (options.syncInitialState === true) {
    try {
      syncAllStaticRules(state, options, { onlyIfMismatched: true });
    } catch (_e) {}
    hasCnLanguageRule = isReadableFile(cnRuleFile);
    hasCleanReplyRule = isReadableFile(cleanReplyRuleFile);
    hasPwshGuardRule = isReadableFile(pwshRuleFile);
    hasFastMcpRule = isReadableFile(fastMcpRuleFile);
  }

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
    hasCleanReplyRule,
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
  for (const key of BOOLEAN_STATE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
    if (typeof payload[key] !== 'boolean') {
      throw new Error(`${key} 必须为布尔值`);
    }
    patch[key] = payload[key];
  }
  for (const spec of STATIC_RULE_SPECS) {
    if (!Object.prototype.hasOwnProperty.call(patch, spec.stateKey)) continue;
    const targetFile = options[spec.optKey] || spec.defaultFile;
    pendingRuleSyncs.push({
      file: targetFile,
      sync: () => spec.sync(patch[spec.stateKey], targetFile),
    });
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cdpPort')) {
    const p = Number.parseInt(String(payload.cdpPort ?? '0'), 10);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`无效的自定义 CDP 端口: ${payload.cdpPort}`);
    }
    patch.cdpPort = p;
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
    const ruleSnapshots = [];
    if (pendingRuleSyncs.length > 0) {
      const seenFiles = new Set();
      for (const item of pendingRuleSyncs) {
        if (seenFiles.has(item.file)) continue;
        seenFiles.add(item.file);
        const existed = fs.existsSync(item.file);
        let content = null;
        if (existed) {
          try {
            if (fs.statSync(item.file).isFile()) {
              content = fs.readFileSync(item.file);
            }
          } catch (_e) {
            content = null;
          }
        }
        ruleSnapshots.push({ file: item.file, existed, content });
      }
    }
    writeState(patch, overrideDir);
    const touchedFiles = new Set();
    try {
      for (const item of pendingRuleSyncs) {
        touchedFiles.add(item.file);
        item.sync();
      }
    } catch (syncErr) {
      // 规则文件写入/删除失败时同时回滚 state.json 与本次已触达的规则文件，确保磁盘状态与规则文件完全一致
      for (let i = ruleSnapshots.length - 1; i >= 0; i--) {
        const snap = ruleSnapshots[i];
        if (!touchedFiles.has(snap.file)) continue;
        try {
          if (snap.existed) {
            if (snap.content !== null) {
              fs.mkdirSync(path.dirname(snap.file), { recursive: true });
              fs.writeFileSync(snap.file, snap.content);
            }
          } else if (fs.existsSync(snap.file)) {
            fs.unlinkSync(snap.file);
          }
        } catch (_rbFileErr) {}
      }
      try {
        writeState(prevState, overrideDir);
      } catch (_rbErr) {}
      throw syncErr;
    }
  }
  return inspectEnvironment({
    dataDir: overrideDir,
    manualDir: options.manualDir,
    cnRuleFile: options.cnRuleFile,
    cleanReplyRuleFile: options.cleanReplyRuleFile,
    pwshRuleFile: options.pwshRuleFile,
    fastMcpRuleFile: options.fastMcpRuleFile,
  });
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
  CLEAN_REPLY_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  FAST_MCP_RULE_FILE,
  MCP_CONFIG_FILE,
  CN_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_DEFAULT_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  FAST_MCP_RULE_DEFAULT_TEXT,
  ALLOWED_ACTIONS,
  ALLOWED_BRAND_TITLES,
  getDataDir,
  readState,
  writeState,
  syncCnLanguageRuleFile,
  syncCleanReplyRuleFile,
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

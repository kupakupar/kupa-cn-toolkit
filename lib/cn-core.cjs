'use strict';

process.noAsar = true;

const fs = require('fs');
const path = require('path');
const { atomicWriteJsonSync } = require('./atomic-fs.cjs');
const {
  resolveRealNodeExecutable,
  readAsarPackageVersion,
  _resetNodeExeCache,
} = require('./win-process.cjs');
const {
  PLUGIN_ROOT,
  BUNDLED_CN_VERSION,
  getCnDataDir: getDataDir,
  getLegacyCnDataDir: getLegacyDataDir,
  detectInstallationDir,
  resolveResourcesDir,
} = require('./runtime-config.cjs');
const {
  CN_RULE_FILE,
  CLEAN_REPLY_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  CN_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_DEFAULT_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  STATIC_RULE_SPECS,
  syncCnLanguageRuleFile,
  syncPwshGuardRuleFile,
  syncCleanReplyRuleFile,
  syncAllStaticRules,
} = require('./rule-templates.cjs');

const VENDOR_CN_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-desktop-cn');

let asarInspectCache = { key: '', value: null };
let asarReadCount = 0;
const stateFileCache = new Map(); // resolved stateFile -> { sig, value }
let stateReadCount = 0;

function _getInspectStats() {
  return { asarReadCount, stateReadCount };
}

function _resetInspectCache() {
  asarInspectCache = { key: '', value: null };
  stateFileCache.clear();
  _resetNodeExeCache();
  asarReadCount = 0;
  stateReadCount = 0;
}

function cacheStateEntry(stateFile, st, normalized) {
  if (stateFileCache.size >= 32 && !stateFileCache.has(stateFile)) {
    const oldestKey = stateFileCache.keys().next().value;
    if (oldestKey !== undefined) stateFileCache.delete(oldestKey);
  }
  stateFileCache.set(stateFile, {
    sig: `${st.mtimeMs}:${st.ctimeMs}:${st.size}`,
    value: { ...normalized },
  });
}

const ALLOWED_BRAND_TITLES = ['english', 'hidden'];
const ALLOWED_TRANSLATE_ENGINES = ['google', 'agy', 'custom'];
const ALLOWED_TITLE_TRANSLATE_ENGINES = ['inherit', 'google', 'agy', 'custom'];
const PROMPT_PREDICT_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;
const CUSTOM_TRANSLATE_MODEL_RE = /^[a-zA-Z0-9._:/@-]{1,120}$/;
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;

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
  'enablePromptPresets',
  'enablePromptPredict',
  'autoTranslateThinking',
];

const DEFAULT_FALSE_BOOLEAN_KEYS = new Set(['enablePromptPredict']);

function isValidPromptPredictModel(val) {
  if (val === 'auto') return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  return PROMPT_PREDICT_MODEL_RE.test(trimmed);
}

function isValidCustomTranslateModel(val) {
  if (val === '') return true;
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('-')) return false;
  return CUSTOM_TRANSLATE_MODEL_RE.test(trimmed);
}

function parseCustomTranslateBaseUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { ok: true, value: '', error: '' };
  if (trimmed.length > 300 || /[\r\n\s]/.test(trimmed)) {
    return { ok: false, value: '', error: '自定义接口地址格式无效' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, value: '', error: '自定义接口地址必须为合法 URL（如 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1）' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, value: '', error: '自定义接口地址不允许内嵌账号密码，请填写到 API Key 输入框' };
  }
  const proto = String(parsed.protocol || '').toLowerCase();
  const host = String(parsed.hostname || '').toLowerCase();
  if (proto === 'https:') {
    return { ok: true, value: trimmed.replace(/\/+$/, ''), error: '' };
  }
  if (proto === 'http:' && LOOPBACK_HOST_RE.test(host)) {
    return { ok: true, value: trimmed.replace(/\/+$/, ''), error: '' };
  }
  return {
    ok: false,
    value: '',
    error: '出于安全考虑，远程自定义接口必须使用 https://，仅本机（localhost / 127.0.0.1）允许 http://',
  };
}

function normalizeCustomTranslateBaseUrl(raw) {
  const res = parseCustomTranslateBaseUrl(raw);
  return res.ok ? res.value : '';
}

function maskSecretValue(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (s.length <= 8) return '••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function redactStateForClient(state) {
  if (!state || typeof state !== 'object') return state;
  const rawKey = typeof state.customTranslateApiKey === 'string' ? state.customTranslateApiKey.trim() : '';
  return {
    ...state,
    customTranslateApiKey: '',
    customTranslateHasApiKey: Boolean(rawKey),
    customTranslateApiKeyMask: maskSecretValue(rawKey),
  };
}

function getDefaultState() {
  const base = {
    brandTitle: 'english',
    cdpPort: 0,
    lastClientVersion: '',
    promptPredictModel: 'auto',
    translateEngine: 'google',
    translateModel: 'auto',
    titleTranslateEngine: 'inherit',
    titleTranslateModel: 'auto',
    customTranslateBaseUrl: '',
    customTranslateApiKey: '',
    customTranslateModel: '',
  };
  for (const key of BOOLEAN_STATE_KEYS) {
    base[key] = !DEFAULT_FALSE_BOOLEAN_KEYS.has(key);
  }
  return base;
}

function normalizeState(raw) {
  const base = getDefaultState();
  if (!raw || typeof raw !== 'object') return base;
  const parsedPort = Number.parseInt(String(raw.cdpPort ?? ''), 10);
  const cdpPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
  const rawModel = typeof raw.promptPredictModel === 'string' ? raw.promptPredictModel.trim() : '';
  const rawTranslateEngine = typeof raw.translateEngine === 'string' ? raw.translateEngine.trim() : '';
  const rawTranslateModel = typeof raw.translateModel === 'string' ? raw.translateModel.trim() : '';
  const rawTitleEngine = typeof raw.titleTranslateEngine === 'string' ? raw.titleTranslateEngine.trim() : '';
  const rawTitleModel = typeof raw.titleTranslateModel === 'string' ? raw.titleTranslateModel.trim() : '';
  const rawCustomModel = typeof raw.customTranslateModel === 'string' ? raw.customTranslateModel.trim() : '';
  const rawCustomKey =
    typeof raw.customTranslateApiKey === 'string' && !/[\r\n]/.test(raw.customTranslateApiKey)
      ? raw.customTranslateApiKey.trim().slice(0, 512)
      : '';
  const out = {
    brandTitle: ALLOWED_BRAND_TITLES.includes(raw.brandTitle) ? raw.brandTitle : base.brandTitle,
    cdpPort,
    lastClientVersion: typeof raw.lastClientVersion === 'string' ? raw.lastClientVersion : '',
    promptPredictModel: isValidPromptPredictModel(rawModel) ? rawModel : base.promptPredictModel,
    translateEngine: ALLOWED_TRANSLATE_ENGINES.includes(rawTranslateEngine) ? rawTranslateEngine : base.translateEngine,
    translateModel: isValidPromptPredictModel(rawTranslateModel) ? rawTranslateModel : base.translateModel,
    titleTranslateEngine: ALLOWED_TITLE_TRANSLATE_ENGINES.includes(rawTitleEngine)
      ? rawTitleEngine
      : base.titleTranslateEngine,
    titleTranslateModel: isValidPromptPredictModel(rawTitleModel) ? rawTitleModel : base.titleTranslateModel,
    customTranslateBaseUrl: normalizeCustomTranslateBaseUrl(raw.customTranslateBaseUrl),
    customTranslateApiKey: rawCustomKey,
    customTranslateModel: isValidCustomTranslateModel(rawCustomModel) ? rawCustomModel : base.customTranslateModel,
  };
  for (const key of BOOLEAN_STATE_KEYS) {
    out[key] = typeof raw[key] === 'boolean' ? raw[key] : base[key];
  }
  return out;
}

function readState(overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const stateFile = path.resolve(dataDir, 'state.json');
  try {
    let st = null;
    try {
      st = fs.statSync(stateFile);
    } catch (statErr) {
      stateFileCache.delete(stateFile);
      if (statErr && statErr.code !== 'ENOENT') {
        throw statErr;
      }
    }
    if (st) {
      const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
      const cached = stateFileCache.get(stateFile);
      if (cached && cached.sig === sig && cached.value) {
        return { ...cached.value };
      }
      stateReadCount++;
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const normalized = normalizeState(parsed);
      cacheStateEntry(stateFile, st, normalized);
      return { ...normalized };
    }
    if (!overrideDir) {
      const legacyFile = path.join(getLegacyDataDir(), 'state.json');
      if (fs.existsSync(legacyFile)) {
        stateReadCount++;
        const legacyParsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        const migrated = normalizeState(legacyParsed);
        try {
          atomicWriteJsonSync(stateFile, migrated);
          const migratedSt = fs.statSync(stateFile);
          cacheStateEntry(stateFile, migratedSt, migrated);
        } catch (_e) {
          stateFileCache.delete(stateFile);
        }
        return { ...migrated };
      }
    }
    return getDefaultState();
  } catch (_e) {
    stateFileCache.delete(stateFile);
    return getDefaultState();
  }
}

function writeState(patch, overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const stateFile = path.resolve(dataDir, 'state.json');
  const current = readState(overrideDir);
  const merged = normalizeState({ ...current, ...(patch || {}) });
  atomicWriteJsonSync(stateFile, merged);
  try {
    const st = fs.statSync(stateFile);
    cacheStateEntry(stateFile, st, merged);
  } catch (_e) {
    stateFileCache.delete(stateFile);
  }
  return { ...merged };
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
  const nodeExecutable = resolveRealNodeExecutable();

  let installDir = '';
  let resourcesDir = '';
  let asarPath = '';
  let clientVersion = '';
  let detectError = '';
  const cnRuleFile = options.cnRuleFile || CN_RULE_FILE;
  const cleanReplyRuleFile = options.cleanReplyRuleFile || CLEAN_REPLY_RULE_FILE;
  const pwshRuleFile = options.pwshRuleFile || PWSH_GUARD_RULE_FILE;
  let hasCnLanguageRule = isReadableFile(cnRuleFile);
  let hasCleanReplyRule = isReadableFile(cleanReplyRuleFile);
  let hasPwshGuardRule = isReadableFile(pwshRuleFile);

  if (options.syncInitialState === true) {
    try {
      syncAllStaticRules(state, options, { onlyIfMismatched: true });
    } catch (_e) {}
    hasCnLanguageRule = isReadableFile(cnRuleFile);
    hasCleanReplyRule = isReadableFile(cleanReplyRuleFile);
    hasPwshGuardRule = isReadableFile(pwshRuleFile);
  }

  try {
    installDir = detectInstallationDir(options.manualDir || '');
    resourcesDir = resolveResourcesDir(installDir);
    asarPath = path.join(resourcesDir, 'app.asar');

    if (!fs.existsSync(asarPath)) {
      throw new Error(`未找到核心包文件: ${asarPath}`);
    }

    const asarStat = fs.statSync(asarPath);
    const cacheKey = `${asarPath}|${asarStat.mtimeMs}|${asarStat.size}`;
    if (!options.forceRefresh && asarInspectCache.key === cacheKey && asarInspectCache.value) {
      clientVersion = asarInspectCache.value.clientVersion;
    } else {
      asarReadCount++;
      clientVersion = readAsarPackageVersion(asarPath);
      asarInspectCache = {
        key: cacheKey,
        value: { clientVersion },
      };
    }

    if (options.syncInitialState === true && !state.lastClientVersion && clientVersion) {
      try {
        state = writeState({ lastClientVersion: clientVersion }, overrideDir);
      } catch (_e) {}
    }
  } catch (err) {
    detectError = err && err.message ? err.message : String(err);
  }

  return {
    platform: process.platform,
    supportedAutoRestart: process.platform === 'win32',
    nodeExecutable,
    hasSystemNode: Boolean(nodeExecutable),
    installDir,
    resourcesDir,
    asarPath,
    clientVersion,
    bundledCnVersion: BUNDLED_CN_VERSION,
    detectError,
    hasCnLanguageRule,
    hasCleanReplyRule,
    hasPwshGuardRule,
    state,
    dataDir,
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
  if (Object.prototype.hasOwnProperty.call(payload, 'promptPredictModel')) {
    const m = String(payload.promptPredictModel || '').trim();
    if (!isValidPromptPredictModel(m)) {
      throw new Error(`无效的下一句预知模型标识: ${m}`);
    }
    patch.promptPredictModel = m;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'translateEngine')) {
    const eng = String(payload.translateEngine || '').trim();
    if (!ALLOWED_TRANSLATE_ENGINES.includes(eng)) {
      throw new Error(`无效的翻译引擎模式: ${eng}`);
    }
    patch.translateEngine = eng;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'translateModel')) {
    const m = String(payload.translateModel || '').trim() || 'auto';
    if (!isValidPromptPredictModel(m)) {
      throw new Error(`无效的翻译模型标识: ${m}`);
    }
    patch.translateModel = m;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'titleTranslateEngine')) {
    const eng = String(payload.titleTranslateEngine || '').trim();
    if (!ALLOWED_TITLE_TRANSLATE_ENGINES.includes(eng)) {
      throw new Error(`无效的标题翻译引擎模式: ${eng}`);
    }
    patch.titleTranslateEngine = eng;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'titleTranslateModel')) {
    const m = String(payload.titleTranslateModel || '').trim() || 'auto';
    if (!isValidPromptPredictModel(m)) {
      throw new Error(`无效的标题翻译模型标识: ${m}`);
    }
    patch.titleTranslateModel = m;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'customTranslateBaseUrl')) {
    const parsedUrl = parseCustomTranslateBaseUrl(payload.customTranslateBaseUrl);
    if (!parsedUrl.ok) {
      throw new Error(parsedUrl.error);
    }
    patch.customTranslateBaseUrl = parsedUrl.value;
  }
  if (payload.clearCustomTranslateApiKey === true) {
    patch.customTranslateApiKey = '';
  } else if (Object.prototype.hasOwnProperty.call(payload, 'customTranslateApiKey')) {
    if (typeof payload.customTranslateApiKey !== 'string') {
      throw new Error('customTranslateApiKey 必须为字符串');
    }
    if (/[\r\n]/.test(payload.customTranslateApiKey) || payload.customTranslateApiKey.trim().length > 512) {
      throw new Error('自定义 API Key 格式无效或长度超限');
    }
    patch.customTranslateApiKey = payload.customTranslateApiKey.trim();
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'customTranslateModel')) {
    const m = String(payload.customTranslateModel || '').trim();
    if (!isValidCustomTranslateModel(m)) {
      throw new Error(`无效的自定义翻译模型名称: ${m}`);
    }
    patch.customTranslateModel = m;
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
  });
}

module.exports = {
  PLUGIN_ROOT,
  VENDOR_CN_DIR,
  BUNDLED_CN_VERSION,
  CN_RULE_FILE,
  CLEAN_REPLY_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  CN_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_DEFAULT_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  ALLOWED_BRAND_TITLES,
  ALLOWED_TRANSLATE_ENGINES,
  ALLOWED_TITLE_TRANSLATE_ENGINES,
  parseCustomTranslateBaseUrl,
  normalizeCustomTranslateBaseUrl,
  maskSecretValue,
  redactStateForClient,
  getDataDir,
  readState,
  writeState,
  syncCnLanguageRuleFile,
  syncCleanReplyRuleFile,
  syncPwshGuardRuleFile,
  resolveRealNodeExecutable,
  inspectEnvironment,
  updateSettings,
  _getInspectStats,
  _resetInspectCache,
};

'use strict';

/**
 * Kupa CN Toolkit — Runtime Configuration & Single Source of Truth Registry.
 *
 * Centralizes:
 *  - Plugin root & version (read dynamically from `plugin.json`).
 *  - Canonical data directory resolution (preserving legacy env compatibility).
 *  - Canonical Language Server env config (no hardcoded stale localhost ports).
 *  - Canonical CDP feature specification table (driving `cn-core.cjs`, `cdp-injector.mjs`,
 *    and `sidecars/prompt_panel/main.mjs` from one definition).
 *  - Canonical Antigravity installation locator (`detectInstallationDir` / `resolveResourcesDir`).
 *  - Shared local origin security constant (`LOCAL_ORIGIN_RE`).
 */

const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const BUNDLED_CN_VERSION = '2.39.0';

const LOCAL_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/**
 * Canonical CDP runtime feature specs.
 * Adding a new CDP toggle only requires adding one entry here + wiring its module.
 */
const CDP_FEATURE_SPECS = Object.freeze([
  Object.freeze({
    stateKey: 'enableCn',
    featureKey: 'cn',
    destroyGlobal: '__agCnLocalizationDestroy',
    resetInstalledGlobal: '__kupaCdpCnInstalled',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enableContextMonitor',
    featureKey: 'contextMonitor',
    destroyGlobal: '__agCtxMonitorDestroy',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enableQuotaBadge',
    featureKey: 'quotaBadge',
    destroyGlobal: '__agQuotaBadgeDestroy',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enableProcessFold',
    featureKey: 'processFold',
    destroyGlobal: '__agProcessFoldDestroy',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enableFileReveal',
    featureKey: 'fileReveal',
    destroyGlobal: '__agFileRevealDestroy',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enableTopbarWidget',
    featureKey: 'topbarWidget',
    destroyGlobal: '',
    defaultValue: false,
  }),
  Object.freeze({
    stateKey: 'enablePromptPresets',
    featureKey: 'promptPresets',
    destroyGlobal: '__agPromptPresetsDestroy',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enablePromptPredict',
    featureKey: 'promptPredict',
    destroyGlobal: '__agPromptPredictDestroy',
    defaultValue: false,
  }),
]);

const CDP_BUNDLE_SETTING_KEYS = Object.freeze([
  ...CDP_FEATURE_SPECS.map((s) => s.stateKey),
  'brandTitle',
]);

const pluginVersionCache = new Map(); // resolvedRoot -> { sig, version }

function _resetPluginVersionCache() {
  pluginVersionCache.clear();
}

function getPluginVersion(pluginRoot = PLUGIN_ROOT, { fallback = '0.0.0' } = {}) {
  const resolvedRoot = path.resolve(String(pluginRoot || PLUGIN_ROOT));
  const pkgFile = path.join(resolvedRoot, 'plugin.json');
  try {
    const st = fs.statSync(pkgFile);
    const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    const cached = pluginVersionCache.get(resolvedRoot);
    if (cached && cached.sig === sig && cached.version) {
      return cached.version;
    }
    const parsed = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    const ver = typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '';
    if (!ver) return fallback;
    if (pluginVersionCache.size >= 32 && !pluginVersionCache.has(resolvedRoot)) {
      const oldestKey = pluginVersionCache.keys().next().value;
      if (oldestKey !== undefined) pluginVersionCache.delete(oldestKey);
    }
    pluginVersionCache.set(resolvedRoot, { sig, version: ver });
    return ver;
  } catch (_e) {
    if (resolvedRoot === PLUGIN_ROOT && fallback === '0.0.0') {
      const cached = pluginVersionCache.get(resolvedRoot);
      if (cached && cached.version) return cached.version;
    }
    return fallback;
  }
}

function getPluginDataDir(overrideDir) {
  if (overrideDir && String(overrideDir).trim()) {
    return path.resolve(String(overrideDir).trim());
  }
  const envPrompt = process.env.PROMPT_INJECTOR_DATA_DIR;
  if (envPrompt && String(envPrompt).trim()) {
    return path.resolve(String(envPrompt).trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'prompt-injector');
}

function getCnDataDir(overrideDir) {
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

function getLegacyCnDataDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-cn-toolkit');
}

function getLsConfigFromEnv() {
  return {
    addr: String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim(),
    csrf: String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
  };
}

function extractCdpFeatures(state = {}) {
  const src = state && typeof state === 'object' ? state : {};
  const out = {};
  for (const spec of CDP_FEATURE_SPECS) {
    out[spec.featureKey] =
      typeof src[spec.stateKey] === 'boolean' ? src[spec.stateKey] : spec.defaultValue !== false;
  }
  return out;
}

function buildFeatureDisableDestroySnippets() {
  const lines = [];
  for (const spec of CDP_FEATURE_SPECS) {
    if (!spec.destroyGlobal) continue;
    const resetLine = spec.resetInstalledGlobal ? `\n      window.${spec.resetInstalledGlobal} = '';` : '';
    lines.push(
      `    if (merged.${spec.featureKey} === false && typeof window.${spec.destroyGlobal} === 'function') {\n` +
      `      try { window.${spec.destroyGlobal}(); } catch (_e) {}${resetLine}\n` +
      `    }`
    );
  }
  return lines.join('\n');
}

function buildCdpTeardownExpression(extraDestroyGlobals = []) {
  const names = [];
  for (const spec of CDP_FEATURE_SPECS) {
    if (spec.destroyGlobal) names.push(spec.destroyGlobal);
  }
  for (const builtin of ['__agThoughtTranslateDestroy', '__kupadeskDesktopDestroy', '__agTaskNotifyDestroy']) {
    if (!names.includes(builtin)) names.push(builtin);
  }
  for (const g of extraDestroyGlobals) {
    if (g && !names.includes(g)) names.push(g);
  }
  return (
    names
      .map((name) => `try { window.${name} && window.${name}(); } catch (_e) {}`)
      .join(' ') +
    ' try { window.__kupaRuntime && window.__kupaRuntime.destroyAll && window.__kupaRuntime.destroyAll(); } catch (_e) {}' +
    " try { window.__kupaCdpCnInstalled = ''; } catch (_e) {}"
  );
}

const WIN_UNINSTALL_REG_ROOTS = Object.freeze([
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]);

let cachedInstallDir = { envKey: '', dir: '' };

function _resetInstallDirCache() {
  cachedInstallDir = { envKey: '', dir: '' };
}

function getInstallDirEnvKey() {
  return [
    process.env.ANTIGRAVITY_INSTALL_DIR || '',
    process.env.ANTIGRAVITY_HOME || '',
    process.env.LOCALAPPDATA || '',
    process.env.HOME || '',
  ].join('\0');
}

function hasInstallationAsar(dir) {
  return (
    fs.existsSync(path.join(dir, 'resources', 'app.asar')) ||
    fs.existsSync(path.join(dir, 'Contents', 'Resources', 'app.asar')) ||
    fs.existsSync(path.join(dir, 'app.asar'))
  );
}

function collectStaticInstallCandidates() {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (p) => {
    if (!p) return;
    const resolved = path.resolve(String(p));
    const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(norm)) return;
    seen.add(norm);
    candidates.push(resolved);
  };

  addCandidate(process.env.ANTIGRAVITY_INSTALL_DIR);
  addCandidate(process.env.ANTIGRAVITY_HOME);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      addCandidate(path.join(localAppData, 'Programs', 'antigravity'));
      addCandidate(path.join(localAppData, 'antigravity'));
    }
    addCandidate('C:\\Program Files\\Antigravity');
    addCandidate('C:\\Program Files (x86)\\Antigravity');
  } else if (process.platform === 'darwin') {
    addCandidate('/Applications/Antigravity.app');
    if (process.env.HOME) addCandidate(path.join(process.env.HOME, 'Applications', 'Antigravity.app'));
  } else {
    if (process.env.HOME) addCandidate(path.join(process.env.HOME, '.local', 'share', 'antigravity'));
    addCandidate('/opt/Antigravity');
    addCandidate('/usr/lib/antigravity');
  }

  return candidates;
}

function parseInstallCandidatesFromRegOutput(out) {
  const found = [];
  if (!out) return found;
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^\s*(InstallLocation|DisplayIcon)\s+REG_\w+\s+(.+)$/i);
    if (!m) continue;
    let val = m[2].trim().replace(/^"|"$/g, '');
    if (/Antigravity\.exe/i.test(val)) val = path.dirname(val);
    if (val) found.push(path.resolve(val));
  }
  return found;
}

function resolveManualInstallDir(manualDir) {
  const resolved = path.resolve(manualDir);
  if (fs.existsSync(resolved)) {
    if (fs.statSync(resolved).isFile() && resolved.endsWith('app.asar')) {
      return path.dirname(resolved);
    }
    return resolved;
  }
  throw new Error(`手动指定的目录不存在: ${manualDir}`);
}

function tryFastDetectInstallDir() {
  const envKey = getInstallDirEnvKey();
  if (cachedInstallDir.dir && cachedInstallDir.envKey === envKey) {
    if (fs.existsSync(cachedInstallDir.dir) && hasInstallationAsar(cachedInstallDir.dir)) {
      return { envKey, dir: cachedInstallDir.dir };
    }
    cachedInstallDir = { envKey: '', dir: '' };
  }

  for (const c of collectStaticInstallCandidates()) {
    if (fs.existsSync(c) && hasInstallationAsar(c)) {
      cachedInstallDir = { envKey, dir: c };
      return { envKey, dir: c };
    }
  }
  return { envKey, dir: '' };
}

function detectInstallationDir(manualDir) {
  if (manualDir) {
    return resolveManualInstallDir(manualDir);
  }

  const fast = tryFastDetectInstallDir();
  if (fast.dir) return fast.dir;

  if (process.platform === 'win32') {
    for (const root of WIN_UNINSTALL_REG_ROOTS) {
      try {
        const out = child_process.execFileSync(
          'reg.exe',
          ['query', root, '/s', '/f', 'Antigravity', '/d'],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
            timeout: 3000,
          }
        );
        for (const cand of parseInstallCandidatesFromRegOutput(out)) {
          if (fs.existsSync(cand) && hasInstallationAsar(cand)) {
            cachedInstallDir = { envKey: fast.envKey, dir: cand };
            return cand;
          }
        }
      } catch (_e) {}
    }
  }

  throw new Error('未能自动检测到 Antigravity 安装目录，请使用 --install-dir 指定路径');
}

function queryRegRootAsync(root) {
  return new Promise((resolveOut) => {
    child_process.execFile(
      'reg.exe',
      ['query', root, '/s', '/f', 'Antigravity', '/d'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolveOut('');
          return;
        }
        resolveOut(String(stdout));
      }
    );
  });
}

async function detectInstallationDirAsync(manualDir) {
  if (manualDir) {
    return resolveManualInstallDir(manualDir);
  }

  const fast = tryFastDetectInstallDir();
  if (fast.dir) return fast.dir;

  if (process.platform === 'win32') {
    for (const root of WIN_UNINSTALL_REG_ROOTS) {
      const out = await queryRegRootAsync(root);
      for (const cand of parseInstallCandidatesFromRegOutput(out)) {
        if (fs.existsSync(cand) && hasInstallationAsar(cand)) {
          cachedInstallDir = { envKey: fast.envKey, dir: cand };
          return cand;
        }
      }
    }
  }

  throw new Error('未能自动检测到 Antigravity 安装目录，请使用 --install-dir 指定路径');
}

function resolveResourcesDir(installDir) {
  const tries = [
    path.join(installDir, 'resources'),
    path.join(installDir, 'Contents', 'Resources'),
    installDir,
  ];
  for (const dir of tries) {
    if (fs.existsSync(path.join(dir, 'app.asar'))) return dir;
  }
  throw new Error(`未能在 ${installDir} 下找到 resources/app.asar`);
}

module.exports = {
  PLUGIN_ROOT,
  BUNDLED_CN_VERSION,
  LOCAL_ORIGIN_RE,
  CDP_FEATURE_SPECS,
  CDP_BUNDLE_SETTING_KEYS,
  getPluginVersion,
  getPluginDataDir,
  getCnDataDir,
  getLegacyCnDataDir,
  getLsConfigFromEnv,
  extractCdpFeatures,
  buildFeatureDisableDestroySnippets,
  buildCdpTeardownExpression,
  detectInstallationDir,
  detectInstallationDirAsync,
  resolveResourcesDir,
  _resetInstallDirCache,
  _resetPluginVersionCache,
};

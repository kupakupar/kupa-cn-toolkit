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
 *  - Canonical Antigravity installation locator (`detectInstallationDir` / `resolveResourcesDir`)
 *    so modern CDP modules have zero dependency on legacy `vendor/antigravity-file-reveal-plugin/`.
 *  - Shared security/model constants (`LOCAL_ORIGIN_RE`, `CUSTOM_MODEL_ID_RE`, `BUILTIN_FAST_MODELS`).
 */

const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const BUNDLED_CN_VERSION = '2.37.0';

const LOCAL_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const CUSTOM_MODEL_ID_RE = /^MODEL_[A-Z0-9_]{2,80}$/;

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
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enablePromptPredict',
    featureKey: 'promptPredict',
    destroyGlobal: '__agPromptPredictDestroy',
    defaultValue: true,
  }),
  Object.freeze({
    stateKey: 'enablePromptPresets',
    featureKey: 'promptPresets',
    destroyGlobal: '__agPromptPresetsDestroy',
    defaultValue: true,
  }),
]);

const CDP_BUNDLE_SETTING_KEYS = Object.freeze([
  ...CDP_FEATURE_SPECS.map((s) => s.stateKey),
  'brandTitle',
]);

let cachedPluginVersion = { mtimeMs: -1, version: '' };

function getPluginVersion(pluginRoot = PLUGIN_ROOT) {
  const pkgFile = path.join(pluginRoot, 'plugin.json');
  try {
    const st = fs.statSync(pkgFile);
    if (pluginRoot === PLUGIN_ROOT && cachedPluginVersion.mtimeMs === st.mtimeMs && cachedPluginVersion.version) {
      return cachedPluginVersion.version;
    }
    const parsed = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    const ver = typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0';
    if (pluginRoot === PLUGIN_ROOT) {
      cachedPluginVersion = { mtimeMs: st.mtimeMs, version: ver };
    }
    return ver;
  } catch (_e) {
    return (pluginRoot === PLUGIN_ROOT && cachedPluginVersion.version) || '0.0.0';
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
    out[spec.featureKey] = src[spec.stateKey] !== false;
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
    ' try { window.__kupaRendererLsRpc && window.__kupaRendererLsRpc.destroy && window.__kupaRendererLsRpc.destroy(); } catch (_e) {}' +
    ' try { window.__kupaRuntime && window.__kupaRuntime.destroyAll && window.__kupaRuntime.destroyAll(); } catch (_e) {}' +
    " try { window.__kupaCdpCnInstalled = ''; } catch (_e) {}"
  );
}

function detectInstallationDir(manualDir) {
  const hasAsar = (dir) =>
    fs.existsSync(path.join(dir, 'resources', 'app.asar')) ||
    fs.existsSync(path.join(dir, 'Contents', 'Resources', 'app.asar')) ||
    fs.existsSync(path.join(dir, 'app.asar'));

  if (manualDir) {
    const resolved = path.resolve(manualDir);
    if (fs.existsSync(resolved)) {
      if (fs.statSync(resolved).isFile() && resolved.endsWith('app.asar')) {
        return path.dirname(resolved);
      }
      return resolved;
    }
    throw new Error(`手动指定的目录不存在: ${manualDir}`);
  }

  const candidates = [];
  const addCandidate = (p) => {
    if (p) candidates.push(path.resolve(p));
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
    const roots = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ];
    for (const root of roots) {
      try {
        const out = child_process.execSync(`reg query "${root}" /s /f Antigravity /d`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        for (const line of out.split(/\r?\n/)) {
          const m = line.match(/^\s*(InstallLocation|DisplayIcon)\s+REG_\w+\s+(.+)$/i);
          if (!m) continue;
          let val = m[2].trim().replace(/^"|"$/g, '');
          if (/Antigravity\.exe/i.test(val)) val = path.dirname(val);
          addCandidate(val);
        }
      } catch (_e) {}
    }
  } else if (process.platform === 'darwin') {
    addCandidate('/Applications/Antigravity.app');
    if (process.env.HOME) addCandidate(path.join(process.env.HOME, 'Applications', 'Antigravity.app'));
  } else {
    if (process.env.HOME) addCandidate(path.join(process.env.HOME, '.local', 'share', 'antigravity'));
    addCandidate('/opt/Antigravity');
    addCandidate('/usr/lib/antigravity');
  }

  for (const c of candidates) {
    if (fs.existsSync(c) && hasAsar(c)) return c;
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
  CUSTOM_MODEL_ID_RE,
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
  resolveResourcesDir,
};

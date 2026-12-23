/**
 * Kupa CN Toolkit — Cloud Sync Asset Layering, Path Normalization & Snapshot Codec
 * (`lib/sync-manifest.mjs`).
 *
 * Strictly enforces:
 * - Hot text assets: `~/.gemini/GEMINI.md`, `config/rules/**`, `config/skills/**`, `skills/**`,
 *   sanitized `config/mcp_config.json`, Kupa preferences & `prompt-presets.json`, and custom
 *   (non-marketplace, non-prompt-injector) plugin source trees filtered by `.syncignore`.
 * - Declarative marketplace inventory: `config.json` plugins with `installedFrom` (never copies
 *   platform binaries).
 * - Cold assets: whitelisted `config.json` `userSettings` + plugin `enabled` toggles.
 * - Strictly excluded: OAuth/DPAPI credentials, `projects/*.json`, `~/.gemini/antigravity/**`,
 *   `sidecars/**`, `sidecar_data/**`, `local-mt/**`, `plugins/prompt-injector/**`, `node_modules/**`,
 *   compiled binaries (`.exe`/`.dll`/`.so`/`.dylib`/`.pdb`/`.node`).
 * - Zero external npm dependencies (uses `node:zlib` gzip + `lib/sync-crypto.mjs`).
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  computeDeterministicSecretsFingerprint,
  decryptSecretsVault,
  encryptSecretsVault,
  extractSecretsFromMcpConfig,
  hydrateSecretsIntoMcpConfig,
  sha256Hex,
} from './sync-crypto.mjs';

const require = createRequire(import.meta.url);
const { readJsonSafeSync } = require('./atomic-fs.cjs');
const { getCnDataDir } = require('./runtime-config.cjs');

const SNAPSHOT_SCHEMA_VERSION = 1;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per text/source file
const MAX_TOTAL_HOT_BYTES = 16 * 1024 * 1024;  // 16 MiB total snapshot text budget

export const USER_SETTINGS_WHITELIST = Object.freeze([
  'autoExecutionPolicy',
  'contextUsageIndicatorEnabled',
  'customKeybindings',
  'enableSoundsForSpecialEvents',
  'enableTerminalSandbox',
  'nonWorkspaceFileAccessPolicy',
  'orchestratorExecutorModel',
  'orchestratorModel',
  'permissionPreset',
  'queuedMessageDeliveryStrategy',
  'verboseConversationSteps',
  'theme',
  'fontSize',
  'language',
]);

export const KUPA_STATE_SYNC_KEYS = Object.freeze([
  'enableCn',
  'enableContextMonitor',
  'enableQuotaBadge',
  'enableProcessFold',
  'enableFileReveal',
  'autoChineseTitle',
  'cnLanguageRule',
  'enablePromptPresets',
  'autoTranslateThinking',
  'translateEngine',
  'translateModel',
  'localMtProfile',
  'titleTranslateEngine',
  'titleTranslateModel',
  'customTranslateBaseUrl',
  'customTranslateModel',
]);

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'dist-cache',
  'coverage',
  '.next',
  '.turbo',
]);

const DEFAULT_IGNORE_EXTS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pdb',
  '.node',
  '.wasm',
  '.bin',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.mp4',
  '.webm',
  '.log',
  '.tmp',
  '.part',
  '.pem',
  '.key',
]);

const DEFAULT_IGNORE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

const ALLOWED_HOT_PREFIXES = [
  'gemini/GEMINI.md',
  'config/rules/',
  'config/skills/',
  'skills/',
  'config/mcp_config.json',
  'kupa/state.json',
  'kupa/prompt-presets.json',
  'plugins/',
];

export function isSafeSyncRelPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const s = relPath.trim();
  if (!s || s.length > 320) return false;
  if (s.includes('\0') || s.includes('\\') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return false;
  const parts = s.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return false;
  if (parts[0] === 'plugins' && (parts.length < 3 || parts[1] === 'prompt-injector')) return false;
  return ALLOWED_HOT_PREFIXES.some((prefix) => (prefix.endsWith('/') ? s.startsWith(prefix) : s === prefix));
}

function normalizeHomePathsInText(text, homeDir = os.homedir()) {
  const src = String(text ?? '');
  const home = path.resolve(homeDir || os.homedir()).replace(/[\\/]+$/, '');
  if (!home || !src) return src;
  const posixHome = home.replace(/\\/g, '/');
  const winEscapedHome = home.replace(/\\/g, '\\\\');
  let out = src;
  const replaceCi = (needle, replacement) => {
    if (!needle) return;
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    out = out.replace(new RegExp(escaped, flags), replacement);
  };
  replaceCi(winEscapedHome, '${HOME}');
  replaceCi(home, '${HOME}');
  if (posixHome !== home) replaceCi(posixHome, '${HOME}');
  return out;
}

function expandHomePathsInText(text, homeDir = os.homedir(), { jsonStringEscaped = false } = {}) {
  const src = String(text ?? '');
  const home = path.resolve(homeDir || os.homedir()).replace(/[\\/]+$/, '');
  if (!home || !src.includes('${HOME}')) return src;
  const replacement = jsonStringEscaped ? home.replace(/\\/g, '\\\\') : home;
  return src.replace(/\$\{HOME\}/g, replacement);
}

export function normalizeHomePathsInObject(obj, homeDir = os.homedir()) {
  if (typeof obj === 'string') return normalizeHomePathsInText(obj, homeDir);
  if (Array.isArray(obj)) return obj.map((v) => normalizeHomePathsInObject(v, homeDir));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = normalizeHomePathsInObject(v, homeDir);
    return out;
  }
  return obj;
}

export function expandHomePathsInObject(obj, homeDir = os.homedir()) {
  if (typeof obj === 'string') return expandHomePathsInText(obj, homeDir);
  if (Array.isArray(obj)) return obj.map((v) => expandHomePathsInObject(v, homeDir));
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = expandHomePathsInObject(v, homeDir);
    return out;
  }
  return obj;
}

function loadUserSyncIgnore(geminiDir) {
  const ignoreFile = path.join(geminiDir, '.syncignore');
  if (!fs.existsSync(ignoreFile)) return [];
  try {
    return fs
      .readFileSync(ignoreFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  } catch {
    return [];
  }
}

function matchesExtraIgnore(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const lower = relPath.toLowerCase();
  for (const raw of patterns) {
    const p = raw.replace(/\\/g, '/').toLowerCase();
    if (!p) continue;
    if (p.endsWith('/')) {
      const dirSeg = p.slice(0, -1);
      if (lower.startsWith(p) || lower.includes(`/${dirSeg}/`)) return true;
    } else if (p.startsWith('*.')) {
      if (lower.endsWith(p.slice(1))) return true;
    } else if (lower === p || lower.endsWith(`/${p}`)) {
      return true;
    }
  }
  return false;
}

function isProbablyBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function shouldIgnoreEntry(name, relPath, isDir, extraPatterns) {
  const lower = name.toLowerCase();
  if (isDir) {
    if (DEFAULT_IGNORE_DIRS.has(lower)) return true;
    return matchesExtraIgnore(`${relPath}/`, extraPatterns);
  }
  if (DEFAULT_IGNORE_NAMES.has(lower)) return true;
  if (/\.corrupt\.\d+/i.test(lower) || /\.sync-bak\.\d+/i.test(lower) || /\.conflict\./i.test(lower)) return true;
  const ext = path.extname(lower);
  if (DEFAULT_IGNORE_EXTS.has(ext)) return true;
  return matchesExtraIgnore(relPath, extraPatterns);
}

const NATIVE_BINARY_EXTS = new Set(['.exe', '.dll', '.so', '.dylib', '.node', '.wasm']);
const THEME_MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function isAbsoluteFsPath(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\')) return true;
  if (/^\/[^/\s]+\//.test(s)) return true;
  return false;
}

function isPathInsideDir(targetAbs, dirAbs) {
  const normTarget = path.resolve(targetAbs);
  const normDir = path.resolve(dirAbs);
  const rel =
    process.platform === 'win32'
      ? path.relative(normDir.toLowerCase(), normTarget.toLowerCase())
      : path.relative(normDir, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function expandPluginPathToken(raw, pluginDir, homeDir) {
  return String(raw || '')
    .trim()
    .replace(/\$\{PLUGIN_ROOT\}/g, pluginDir)
    .replace(/\$\{HOME\}/g, homeDir);
}

export function directoryHasNativeBinary(absDir) {
  if (!absDir || !fs.existsSync(absDir)) return false;
  const stack = [absDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const lower = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (!DEFAULT_IGNORE_DIRS.has(lower)) stack.push(path.join(cur, ent.name));
      } else if (ent.isFile()) {
        if (NATIVE_BINARY_EXTS.has(path.extname(lower))) return true;
      }
    }
  }
  return false;
}

export function directoryHasThemeMediaAsset(absDir) {
  if (!absDir || !fs.existsSync(absDir)) return false;
  const themesDir = path.join(absDir, 'themes');
  if (!fs.existsSync(themesDir)) return false;
  let hasThemeJson = false;
  try {
    hasThemeJson = fs
      .readdirSync(themesDir, { withFileTypes: true })
      .some((e) => e.isFile() && !e.isSymbolicLink() && e.name.toLowerCase().endsWith('.json'));
  } catch {
    return false;
  }
  if (!hasThemeJson) return false;
  const stack = [absDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const lower = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (!DEFAULT_IGNORE_DIRS.has(lower)) stack.push(path.join(cur, ent.name));
      } else if (ent.isFile()) {
        if (THEME_MEDIA_EXTS.has(path.extname(lower))) return true;
      }
    }
  }
  return false;
}

function inspectCustomPluginPortability(pluginDir, pluginName, homeDir = os.homedir()) {
  const resolvedPluginDir = path.resolve(pluginDir);
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const mcpFile = path.join(resolvedPluginDir, 'mcp_config.json');
  if (!fs.existsSync(mcpFile)) {
    if (directoryHasNativeBinary(resolvedPluginDir)) {
      return { portable: false, binarySyncable: true, reason: '插件目录包含原生二进制文件' };
    }
    if (directoryHasThemeMediaAsset(resolvedPluginDir)) {
      return { portable: false, binarySyncable: true, platformTag: 'any', reason: '主题插件包含位图壁纸资源' };
    }
    return { portable: true, binarySyncable: false, reason: '' };
  }
  const parsed = readJsonSafeSync(mcpFile, { fallback: null }).data;
  if (!parsed || typeof parsed !== 'object') {
    return { portable: false, binarySyncable: false, reason: 'mcp_config.json 解析失败' };
  }
  const servers = parsed.mcpServers && typeof parsed.mcpServers === 'object' ? Object.values(parsed.mcpServers) : [];
  let needsBinaryBlob = false;
  let binaryReason = '';

  for (const srv of servers) {
    if (!srv || typeof srv !== 'object') continue;
    const tokens = [
      ...(typeof srv.command === 'string' && srv.command.trim() ? [{ role: '命令', raw: srv.command }] : []),
      ...(Array.isArray(srv.args) ? srv.args.filter((a) => typeof a === 'string' && a.trim()).map((raw) => ({ role: '参数', raw })) : []),
    ];
    for (const { role, raw } of tokens) {
      const expanded = expandPluginPathToken(raw, resolvedPluginDir, resolvedHome);
      if (!isAbsoluteFsPath(expanded)) continue;
      const base = path.basename(expanded) || expanded;
      if (!isPathInsideDir(expanded, resolvedPluginDir)) {
        return { portable: false, binarySyncable: false, reason: `MCP ${role}指向本机外部路径 (${base})` };
      }
      const ext = path.extname(expanded).toLowerCase();
      if (DEFAULT_IGNORE_EXTS.has(ext) || /(?:^|[\\/])node_modules(?:[\\/]|$)/i.test(expanded)) {
        needsBinaryBlob = true;
        if (!binaryReason) binaryReason = `MCP ${role}依赖原生二进制/模块 (${base})`;
      }
    }
  }

  const pkgFile = path.join(resolvedPluginDir, 'package.json');
  if (!needsBinaryBlob && fs.existsSync(path.join(resolvedPluginDir, 'node_modules')) && fs.existsSync(pkgFile)) {
    const pkg = readJsonSafeSync(pkgFile, { fallback: null }).data;
    if (pkg && pkg.dependencies && typeof pkg.dependencies === 'object' && Object.keys(pkg.dependencies).length > 0) {
      needsBinaryBlob = true;
      binaryReason = 'MCP 服务依赖本机 node_modules';
    }
  }

  if (!needsBinaryBlob && directoryHasNativeBinary(resolvedPluginDir)) {
    needsBinaryBlob = true;
    binaryReason = '插件目录包含原生二进制文件';
  }

  if (needsBinaryBlob) {
    return { portable: false, binarySyncable: true, reason: binaryReason };
  }
  if (directoryHasThemeMediaAsset(resolvedPluginDir)) {
    return { portable: false, binarySyncable: true, platformTag: 'any', reason: '主题插件包含位图壁纸资源' };
  }
  return { portable: true, binarySyncable: false, reason: '' };
}

function collectDirectoryFiles(absDir, relPrefix, filesMap, stateAcc, extraPatterns) {
  if (!fs.existsSync(absDir)) return;
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const rel = `${relPrefix}/${ent.name}`;
    const full = path.join(absDir, ent.name);
    if (ent.isDirectory()) {
      if (shouldIgnoreEntry(ent.name, rel, true, extraPatterns)) continue;
      collectDirectoryFiles(full, rel, filesMap, stateAcc, extraPatterns);
    } else if (ent.isFile()) {
      if (shouldIgnoreEntry(ent.name, rel, false, extraPatterns)) continue;
      if (!isSafeSyncRelPath(rel)) continue;
      try {
        const st = fs.statSync(full);
        if (st.size > MAX_SINGLE_FILE_BYTES) {
          stateAcc.skippedLarge.push(rel);
          continue;
        }
        if (stateAcc.totalBytes + st.size > MAX_TOTAL_HOT_BYTES) {
          stateAcc.skippedLarge.push(rel);
          continue;
        }
        const buf = fs.readFileSync(full);
        if (isProbablyBinaryBuffer(buf)) continue;
        const text = buf.toString('utf8');
        stateAcc.totalBytes += buf.length;
        filesMap[rel] = {
          sha256: sha256Hex(text),
          size: Buffer.byteLength(text, 'utf8'),
          content: text,
        };
      } catch {
        // Ignore unreadable single file
      }
    }
  }
}

export function resolveSyncRoots({ homeDir = os.homedir(), dataDir = '' } = {}) {
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const geminiDir = path.join(resolvedHome, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  let resolvedDataDir = '';
  if (dataDir) {
    resolvedDataDir = path.resolve(dataDir);
  } else if (resolvedHome === path.resolve(os.homedir())) {
    const envDir = getCnDataDir();
    const agyDataDir = path.join(geminiDir, 'antigravity', 'plugin_data', 'prompt-injector', 'cn-toolkit');
    // 全新电脑尚未启动过 Antigravity 时两边都不存在，默认优先落到宿主标准路径 antigravity/plugin_data
    const hasExplicitEnv = Boolean(process.env.PLUGIN_DATA || process.env.PROMPT_INJECTOR_DATA_DIR);
    resolvedDataDir =
      !hasExplicitEnv && (fs.existsSync(agyDataDir) || !fs.existsSync(envDir))
        ? agyDataDir
        : envDir;
  } else {
    resolvedDataDir = path.join(configDir, 'plugin-data', 'prompt-injector', 'cn-toolkit');
  }
  return {
    homeDir: resolvedHome,
    geminiDir,
    configDir,
    dataDir: resolvedDataDir,
  };
}

export function resolveHotRelPathToAbs(relPath, roots) {
  if (!isSafeSyncRelPath(relPath)) {
    throw new Error(`非法同步路径: ${relPath}`);
  }
  const { geminiDir, configDir, dataDir } = roots;
  if (relPath === 'gemini/GEMINI.md') return path.join(geminiDir, 'GEMINI.md');
  if (relPath === 'config/mcp_config.json') return path.join(configDir, 'mcp_config.json');
  if (relPath.startsWith('config/rules/')) return path.join(configDir, 'rules', relPath.slice('config/rules/'.length));
  if (relPath.startsWith('config/skills/')) return path.join(configDir, 'skills', relPath.slice('config/skills/'.length));
  if (relPath.startsWith('skills/')) return path.join(geminiDir, 'skills', relPath.slice('skills/'.length));
  if (relPath === 'kupa/state.json') return path.join(dataDir, 'state.json');
  if (relPath === 'kupa/prompt-presets.json') return path.join(dataDir, 'prompt-presets.json');
  if (relPath.startsWith('plugins/')) return path.join(configDir, 'plugins', relPath.slice('plugins/'.length));
  throw new Error(`未映射的同步路径: ${relPath}`);
}

function parseMarketplaceInstallSpec(id, rawInstalledFrom) {
  if (rawInstalledFrom && typeof rawInstalledFrom === 'object') {
    const catalogId = typeof rawInstalledFrom.id === 'string' ? rawInstalledFrom.id.trim() : '';
    const marketplace = typeof rawInstalledFrom.marketplace === 'string' ? rawInstalledFrom.marketplace.trim() : '';
    const version = typeof rawInstalledFrom.version === 'string' ? rawInstalledFrom.version.trim() : '';
    if (!catalogId && !marketplace) return null;
    const installTarget = marketplace ? `${id}@${marketplace}` : catalogId;
    return { catalogId: catalogId || installTarget, marketplace, version, installTarget };
  }
  if (typeof rawInstalledFrom === 'string' && rawInstalledFrom.trim()) {
    const raw = rawInstalledFrom.trim();
    const m = raw.match(/^([^/\s]+)\/plugin\/([^/\s]+)$/);
    if (m) {
      return { catalogId: raw, marketplace: m[1], version: '', installTarget: `${m[2]}@${m[1]}` };
    }
    return { catalogId: raw, marketplace: '', version: '', installTarget: raw };
  }
  return null;
}

function extractColdConfigFromRaw(rawConfig) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const userSettings = {};
  const srcSettings = cfg.userSettings && typeof cfg.userSettings === 'object' ? cfg.userSettings : {};
  for (const key of USER_SETTINGS_WHITELIST) {
    if (Object.prototype.hasOwnProperty.call(srcSettings, key)) {
      userSettings[key] = srcSettings[key];
    }
  }
  const pluginEnabled = {};
  const marketplacePlugins = [];
  const srcPlugins = cfg.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
  for (const [id, entry] of Object.entries(srcPlugins).sort(([a], [b]) => a.localeCompare(b))) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.enabled === 'boolean') {
      pluginEnabled[id] = entry.enabled;
    }
    const spec = parseMarketplaceInstallSpec(id, entry.installedFrom);
    if (spec) {
      marketplacePlugins.push({
        id,
        installedFrom: spec.installTarget,
        catalogId: spec.catalogId,
        marketplace: spec.marketplace,
        version: spec.version,
        enabled: entry.enabled !== false,
      });
    }
  }
  return {
    coldConfig: { userSettings, pluginEnabled },
    marketplacePlugins,
  };
}

export function collectLocalSyncBundle({
  homeDir = os.homedir(),
  dataDir = '',
  passphrase = '',
} = {}) {
  const roots = resolveSyncRoots({ homeDir, dataDir });
  const extraPatterns = loadUserSyncIgnore(roots.geminiDir);
  const files = {};
  const stateAcc = { totalBytes: 0, skippedLarge: [] };
  const extractedSecrets = {};

  // 1. Global GEMINI.md
  const geminiMd = path.join(roots.geminiDir, 'GEMINI.md');
  if (fs.existsSync(geminiMd)) {
    try {
      const text = fs.readFileSync(geminiMd, 'utf8');
      if (Buffer.byteLength(text, 'utf8') <= MAX_SINGLE_FILE_BYTES) {
        files['gemini/GEMINI.md'] = { sha256: sha256Hex(text), size: Buffer.byteLength(text, 'utf8'), content: text };
        stateAcc.totalBytes += files['gemini/GEMINI.md'].size;
      }
    } catch {}
  }

  // 2. Global rules & skills
  collectDirectoryFiles(path.join(roots.configDir, 'rules'), 'config/rules', files, stateAcc, extraPatterns);
  collectDirectoryFiles(path.join(roots.configDir, 'skills'), 'config/skills', files, stateAcc, extraPatterns);
  collectDirectoryFiles(path.join(roots.geminiDir, 'skills'), 'skills', files, stateAcc, extraPatterns);

  // 3. Antigravity config.json (read-only whitelist extraction + marketplace plugin catalog)
  const cfgPath = path.join(roots.configDir, 'config.json');
  const rawCfg = readJsonSafeSync(cfgPath, { fallback: null }).data || {};
  const { coldConfig, marketplacePlugins } = extractColdConfigFromRaw(rawCfg);
  const marketplaceIdSet = new Set(marketplacePlugins.map((p) => p.id));

  // 4. Custom self-authored plugins:
  //    - Pure portable text/script plugins -> hot text `files`
  //    - Self-contained native binary / node_modules plugins -> `binaryPluginCandidates` (content-addressed Blobs)
  //    - External machine-local path plugins -> `skippedPlugins`
  const skippedPlugins = [];
  const binaryPluginCandidates = [];
  const pluginsDir = path.join(roots.configDir, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    try {
      const dirs = fs.readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of dirs) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (ent.name === 'prompt-injector' || marketplaceIdSet.has(ent.name)) continue;
        if (ent.name.startsWith('.') || DEFAULT_IGNORE_DIRS.has(ent.name.toLowerCase())) continue;
        const absPluginDir = path.join(pluginsDir, ent.name);
        const port = inspectCustomPluginPortability(absPluginDir, ent.name, roots.homeDir);
        if (!port.portable) {
          if (port.binarySyncable) {
            binaryPluginCandidates.push({
              id: ent.name,
              pluginDir: absPluginDir,
              reason: port.reason,
              ...(port.platformTag ? { platformTag: port.platformTag } : {}),
            });
          } else {
            skippedPlugins.push({ id: ent.name, reason: port.reason });
          }
          continue;
        }
        collectDirectoryFiles(absPluginDir, `plugins/${ent.name}`, files, stateAcc, extraPatterns);
        const pluginMcpRel = `plugins/${ent.name}/mcp_config.json`;
        if (files[pluginMcpRel]) {
          try {
            const rawPluginMcp = JSON.parse(files[pluginMcpRel].content);
            const normPluginMcp = normalizeHomePathsInObject(rawPluginMcp, roots.homeDir);
            const { sanitized, secrets } = extractSecretsFromMcpConfig(normPluginMcp);
            for (const [sk, sv] of Object.entries(secrets)) {
              extractedSecrets[`plugin.${ent.name}.${sk}`] = sv;
            }
            const cleanText = JSON.stringify(sanitized, null, 2) + '\n';
            files[pluginMcpRel] = {
              sha256: sha256Hex(cleanText),
              size: Buffer.byteLength(cleanText, 'utf8'),
              content: cleanText,
            };
          } catch {}
        }
      }
    } catch {}
  }

  // 5. mcp_config.json (normalize ${HOME} + strip secrets into E2EE vault)
  const mcpPath = path.join(roots.configDir, 'mcp_config.json');
  const rawMcp = readJsonSafeSync(mcpPath, { fallback: null }).data;
  if (rawMcp && typeof rawMcp === 'object') {
    const normalizedMcp = normalizeHomePathsInObject(rawMcp, roots.homeDir);
    const { sanitized, secrets } = extractSecretsFromMcpConfig(normalizedMcp);
    Object.assign(extractedSecrets, secrets);
    const text = JSON.stringify(sanitized, null, 2) + '\n';
    files['config/mcp_config.json'] = { sha256: sha256Hex(text), size: Buffer.byteLength(text, 'utf8'), content: text };
  }

  // 6. Kupa CN Toolkit preferences (strip machine-specific fields + isolate API key into vault)
  const kupaStatePath = path.join(roots.dataDir, 'state.json');
  const rawKupaState = readJsonSafeSync(kupaStatePath, { fallback: null }).data;
  if (rawKupaState && typeof rawKupaState === 'object') {
    const cleanState = {};
    for (const k of KUPA_STATE_SYNC_KEYS) {
      if (Object.prototype.hasOwnProperty.call(rawKupaState, k)) {
        cleanState[k] = rawKupaState[k];
      }
    }
    if (typeof rawKupaState.customTranslateApiKey === 'string' && rawKupaState.customTranslateApiKey.trim()) {
      extractedSecrets['kupa.customTranslateApiKey'] = rawKupaState.customTranslateApiKey.trim();
    }
    const text = JSON.stringify(cleanState, null, 2) + '\n';
    files['kupa/state.json'] = { sha256: sha256Hex(text), size: Buffer.byteLength(text, 'utf8'), content: text };
  }

  // 7. Kupa prompt presets (full long-form presets)
  const presetsPath = path.join(roots.dataDir, 'prompt-presets.json');
  const rawPresets = readJsonSafeSync(presetsPath, { fallback: null }).data;
  if (rawPresets && typeof rawPresets === 'object') {
    const text = JSON.stringify(rawPresets, null, 2) + '\n';
    files['kupa/prompt-presets.json'] = { sha256: sha256Hex(text), size: Buffer.byteLength(text, 'utf8'), content: text };
  }

  // 8. Optional E2EE secrets.enc vault
  const secretCount = Object.keys(extractedSecrets).length;
  let secretsVault = null;
  if (passphrase && secretCount > 0) {
    secretsVault = encryptSecretsVault(extractedSecrets, passphrase);
  }

  const fileIndex = {};
  for (const rel of Object.keys(files).sort()) {
    fileIndex[rel] = { sha256: files[rel].sha256, size: files[rel].size };
  }

  const coldConfigHash = sha256Hex(JSON.stringify(coldConfig));
  const marketplaceHash = sha256Hex(JSON.stringify(marketplacePlugins));
  // Deterministic keyed fingerprint avoids random salt/IV causing spurious pushes when secrets are unchanged
  const secretsHash = secretsVault ? computeDeterministicSecretsFingerprint(extractedSecrets, passphrase) : '';
  const contentHash = sha256Hex(
    JSON.stringify({ fileIndex, coldConfigHash, marketplaceHash, secretsHash })
  );

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    contentHash,
    coldConfigHash,
    marketplaceHash,
    hasSecrets: Boolean(secretsVault),
    secretCount,
    skippedLarge: stateAcc.skippedLarge,
    skippedPlugins,
    binaryPluginCandidates,
    extractedSecrets,
    fileIndex,
    files,
    coldConfig,
    marketplacePlugins,
    secretsVault,
  };
}

export function encodeSnapshotArchive(bundle, meta = {}) {
  const payload = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: meta.snapshotId || '',
    revision: Number(meta.revision || 0),
    createdAt: meta.createdAt || new Date().toISOString(),
    deviceId: meta.deviceId || '',
    deviceName: meta.deviceName || '',
    contentHash: bundle.contentHash,
    fileIndex: bundle.fileIndex,
    files: bundle.files,
    coldConfig: bundle.coldConfig,
    marketplacePlugins: bundle.marketplacePlugins,
    binaryPlugins: Array.isArray(meta.binaryPlugins)
      ? meta.binaryPlugins
      : Array.isArray(bundle.binaryPlugins)
        ? bundle.binaryPlugins
        : [],
    skippedPlugins: Array.isArray(bundle.skippedPlugins) ? bundle.skippedPlugins : [],
    secretsVault: bundle.secretsVault || null,
  };
  return zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
}

export function decodeSnapshotArchive(gzBuf) {
  if (!Buffer.isBuffer(gzBuf) || gzBuf.length === 0) {
    throw new Error('快照数据为空');
  }
  const raw = zlib.gunzipSync(gzBuf, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(`不支持的快照协议版本: ${parsed?.schemaVersion}`);
  }
  const files = parsed.files && typeof parsed.files === 'object' ? parsed.files : {};
  for (const [rel, entry] of Object.entries(files)) {
    if (!isSafeSyncRelPath(rel)) {
      throw new Error(`快照包含非法路径（已拒绝加载）: ${rel}`);
    }
    if (!entry || typeof entry.content !== 'string') {
      throw new Error(`快照文件条目损坏: ${rel}`);
    }
    if (entry.sha256 && sha256Hex(entry.content) !== entry.sha256) {
      throw new Error(`快照文件校验失败 (SHA-256 不匹配): ${rel}`);
    }
  }
  return parsed;
}

export function prepareHotFileContentForTarget(relPath, content, { homeDir = os.homedir(), dataDir = '', decryptedSecrets = null } = {}) {
  if (relPath === 'config/mcp_config.json') {
    const parsed = JSON.parse(content);
    const expanded = expandHomePathsInObject(parsed, homeDir);
    const hydrated = decryptedSecrets ? hydrateSecretsIntoMcpConfig(expanded, decryptedSecrets) : expanded;
    return JSON.stringify(hydrated, null, 2) + '\n';
  }
  const pluginMcpMatch = /^plugins\/([^/]+)\/mcp_config\.json$/.exec(relPath);
  if (pluginMcpMatch) {
    const parsed = JSON.parse(content);
    const expanded = expandHomePathsInObject(parsed, homeDir);
    let hydrated = expanded;
    if (decryptedSecrets && typeof decryptedSecrets === 'object') {
      const prefix = `plugin.${pluginMcpMatch[1]}.`;
      const scoped = {};
      for (const [k, v] of Object.entries(decryptedSecrets)) {
        if (k.startsWith(prefix)) scoped[k.slice(prefix.length)] = v;
      }
      if (Object.keys(scoped).length > 0) {
        hydrated = hydrateSecretsIntoMcpConfig(expanded, scoped);
      }
    }
    return JSON.stringify(hydrated, null, 2) + '\n';
  }
  if (relPath === 'kupa/state.json') {
    const incoming = JSON.parse(content);
    const roots = resolveSyncRoots({ homeDir, dataDir });
    const existing = readJsonSafeSync(path.join(roots.dataDir, 'state.json'), { fallback: {} }).data || {};
    const merged = { ...existing };
    for (const k of KUPA_STATE_SYNC_KEYS) {
      if (Object.prototype.hasOwnProperty.call(incoming, k)) {
        merged[k] = incoming[k];
      }
    }
    if (decryptedSecrets && typeof decryptedSecrets['kupa.customTranslateApiKey'] === 'string' && decryptedSecrets['kupa.customTranslateApiKey']) {
      merged.customTranslateApiKey = decryptedSecrets['kupa.customTranslateApiKey'];
    }
    return JSON.stringify(merged, null, 2) + '\n';
  }
  return content;
}

export function decryptSnapshotSecretsIfNeeded(snapshot, passphrase) {
  if (!snapshot || !snapshot.secretsVault) return { unlocked: true, secrets: null, hasVault: false };
  if (!passphrase) return { unlocked: false, secrets: null, hasVault: true };
  const secrets = decryptSecretsVault(snapshot.secretsVault, passphrase);
  return { unlocked: true, secrets, hasVault: true };
}

export function computeHotFileDiff(localFileIndex, remoteFileIndex, baseFileIndex = null) {
  const local = localFileIndex && typeof localFileIndex === 'object' ? localFileIndex : {};
  const remote = remoteFileIndex && typeof remoteFileIndex === 'object' ? remoteFileIndex : {};
  const base = baseFileIndex && typeof baseFileIndex === 'object' ? baseFileIndex : null;
  const allKeys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  const toApply = [];
  const toDelete = [];
  const conflicts = [];

  for (const rel of Array.from(allKeys).sort()) {
    const lHash = local[rel]?.sha256 || '';
    const rHash = remote[rel]?.sha256 || '';
    const bHash = base ? base[rel]?.sha256 || '' : '';
    if (lHash === rHash) continue;
    if (!base) {
      if (rHash) toApply.push(rel);
      continue;
    }
    if (rHash && lHash === bHash) {
      toApply.push(rel);
    } else if (!rHash && lHash === bHash) {
      toDelete.push(rel);
    } else if (rHash && lHash && lHash !== bHash && rHash !== bHash) {
      conflicts.push(rel);
    } else if (rHash && !lHash && rHash !== bHash) {
      toApply.push(rel);
    }
  }
  return { toApply, toDelete, conflicts };
}

#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Cold-Apply Transactional Staging & Execution (`lib/sync-cold-apply.mjs`).
 *
 * Safely stages and applies cold assets (`~/.gemini/config/config.json` whitelist fields,
 * Windows-locked plugin files, and missing official marketplace plugin catalog) with:
 * - SHA-256 integrity seal on `<dataDir>/sync-staging/pending-apply.json`.
 * - Pre-write `.sync-bak.<ts>` backup of `config.json` and automatic rollback on failure.
 * - Strict whitelist merging (never touches machine-local hostnames/flags/OAuth).
 * - Standalone CLI support: `node lib/sync-cold-apply.mjs apply [--data-dir <dir>] [--home <dir>]`
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from './sync-crypto.mjs';
import {
  USER_SETTINGS_WHITELIST,
  isSafeSyncRelPath,
  resolveHotRelPathToAbs,
  resolveSyncRoots,
} from './sync-manifest.mjs';
import {
  applyPluginBlobArchive,
  clearAllStagedPluginBlobZips,
  getStagedPluginBlobPath,
  isValidBlobId,
  isValidPluginDirName,
  removeStagedPluginBlobZip,
} from './sync-plugin-blobs.mjs';

const require = createRequire(import.meta.url);
const { resolveAgyCliBinary } = require('./agy-cli.cjs');
const { atomicWriteFileSync, atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');

const WHITELIST_SET = new Set(USER_SETTINGS_WHITELIST);
const BUILTIN_PLUGIN_IDS = new Set(['swarm']);
const MAX_CONFIG_BACKUPS = 5;

export function listInstalledPluginDirSet(configDir) {
  const out = new Set();
  if (!configDir) return out;
  const pluginsDir = path.join(configDir, 'plugins');
  try {
    if (!fs.existsSync(pluginsDir)) return out;
    for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (ent.isDirectory() && !ent.name.startsWith('.')) out.add(ent.name);
    }
  } catch {}
  return out;
}

export function getPendingApplyPath(dataDir) {
  return path.join(path.resolve(dataDir), 'sync-staging', 'pending-apply.json');
}

function getLastColdApplyPath(dataDir) {
  return path.join(path.resolve(dataDir), 'sync-staging', 'last-cold-apply.json');
}

const COLD_STAT_COALESCE_MS = 30;
const lastColdRecordCache = new Map(); // fp -> { sig, data, checkedAt }
const pendingColdSummaryCache = new Map(); // fp -> { sig, summary, checkedAt }

function statSigSync(fp) {
  try {
    const st = fs.statSync(fp, { throwIfNoEntry: false });
    if (!st) return '';
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

export function getLastColdApplyRecord(dataDir, { allowCoalesce = false } = {}) {
  if (!dataDir) return null;
  const fp = getLastColdApplyPath(dataDir);
  const now = Date.now();
  const hit = lastColdRecordCache.get(fp);
  if (allowCoalesce && hit && now - hit.checkedAt < COLD_STAT_COALESCE_MS) {
    return hit.data ? { ...hit.data } : null;
  }
  const sig = statSigSync(fp);
  if (!sig) {
    lastColdRecordCache.set(fp, { sig: '', data: null, checkedAt: now });
    return null;
  }
  if (hit && hit.sig === sig) {
    hit.checkedAt = now;
    return hit.data ? { ...hit.data } : null;
  }
  const res = readJsonSafeSync(fp, { fallback: null });
  const data = res.ok && res.data && typeof res.data === 'object' ? res.data : null;
  lastColdRecordCache.set(fp, { sig, data, checkedAt: now });
  return data ? { ...data } : null;
}

function writeLastColdApplyRecord(dataDir, record) {
  if (!dataDir || !record || typeof record !== 'object') return;
  const fp = getLastColdApplyPath(dataDir);
  lastColdRecordCache.delete(fp);
  try {
    atomicWriteJsonSync(fp, record);
    const sig = statSigSync(fp);
    if (sig) lastColdRecordCache.set(fp, { sig, data: { ...record }, checkedAt: Date.now() });
  } catch {}
}

function pruneOldConfigBackups(cfgPath, maxKeep = MAX_CONFIG_BACKUPS) {
  try {
    const dir = path.dirname(cfgPath);
    const prefix = `${path.basename(cfgPath)}.sync-bak.`;
    const entries = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .reverse();
    for (let i = maxKeep; i < entries.length; i++) {
      try {
        fs.unlinkSync(path.join(dir, entries[i]));
      } catch {}
    }
  } catch {}
}

export function installMissingMarketplacePlugins(
  missingList = [],
  { spawnSyncFn = spawnSync, resolveBin = resolveAgyCliBinary } = {}
) {
  const items = Array.isArray(missingList) ? missingList : [];
  if (items.length === 0) return { attempted: 0, installed: [], failed: [], skipped: false };
  const agyBin = resolveBin();
  if (!agyBin) {
    return {
      attempted: 0,
      installed: [],
      failed: items.map((m) => ({
        id: m.id,
        installedFrom: m.installedFrom,
        error: '未检测到官方 agy CLI，请在启动后通过插件市场安装',
      })),
      skipped: true,
    };
  }
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyBin);
  const installed = [];
  const failed = [];
  for (const item of items) {
    if (item?.enabled === false) continue;
    const spec = String(item?.installedFrom || '').trim();
    if (!spec || spec.startsWith('-') || /[\r\n\0]/.test(spec)) continue;
    try {
      const res = spawnSyncFn(agyBin, ['plugin', 'install', spec], {
        encoding: 'utf8',
        timeout: 60_000,
        shell: useShell,
        windowsHide: true,
      });
      if (res && res.status === 0) {
        installed.push({ id: item.id, installedFrom: spec });
      } else {
        failed.push({
          id: item.id,
          installedFrom: spec,
          error: String(res?.stderr || res?.stdout || `exit ${res?.status}`).trim().slice(0, 200),
        });
      }
    } catch (err) {
      failed.push({ id: item.id, installedFrom: spec, error: err?.message || String(err) });
    }
  }
  return { attempted: items.length, installed, failed, skipped: false };
}

function computeStagingSeal(body) {
  const payload = {
    sourceRevision: body.sourceRevision || 0,
    sourceSnapshotId: body.sourceSnapshotId || '',
    coldConfig: body.coldConfig || null,
    lockedFiles: body.lockedFiles || {},
    marketplacePlugins: body.marketplacePlugins || [],
  };
  if (Array.isArray(body.pendingPluginBlobs) && body.pendingPluginBlobs.length > 0) {
    payload.pendingPluginBlobs = body.pendingPluginBlobs;
  }
  return sha256Hex(JSON.stringify(payload));
}

export function computeColdConfigDiff(localRawConfig, incomingColdConfig, { installedPluginDirs = null } = {}) {
  const local = localRawConfig && typeof localRawConfig === 'object' ? localRawConfig : {};
  const incoming = incomingColdConfig && typeof incomingColdConfig === 'object' ? incomingColdConfig : {};
  const localSettings = local.userSettings && typeof local.userSettings === 'object' ? local.userSettings : {};
  const nextSettings = incoming.userSettings && typeof incoming.userSettings === 'object' ? incoming.userSettings : {};
  const localPlugins = local.plugins && typeof local.plugins === 'object' ? local.plugins : {};
  const nextPluginEnabled = incoming.pluginEnabled && typeof incoming.pluginEnabled === 'object' ? incoming.pluginEnabled : {};

  const changedSettings = [];
  for (const key of USER_SETTINGS_WHITELIST) {
    if (!Object.prototype.hasOwnProperty.call(nextSettings, key)) continue;
    if (JSON.stringify(localSettings[key]) !== JSON.stringify(nextSettings[key])) {
      changedSettings.push(key);
    }
  }
  const changedPluginFlags = [];
  for (const [id, enabled] of Object.entries(nextPluginEnabled)) {
    if (typeof enabled !== 'boolean') continue;
    const existsInCfg = Object.prototype.hasOwnProperty.call(localPlugins, id);
    const existsOnDisk = Boolean(installedPluginDirs && installedPluginDirs.has(id));
    if (!existsInCfg && !existsOnDisk && !BUILTIN_PLUGIN_IDS.has(id)) {
      continue;
    }
    const cur = localPlugins[id] && typeof localPlugins[id] === 'object' ? localPlugins[id].enabled : undefined;
    if (cur !== enabled) {
      changedPluginFlags.push(id);
    }
  }
  return {
    hasDiff: changedSettings.length > 0 || changedPluginFlags.length > 0,
    changedSettings,
    changedPluginFlags,
  };
}

export function findMissingMarketplacePlugins(localRawConfig, incomingMarketplace = []) {
  const localPlugins = localRawConfig?.plugins && typeof localRawConfig.plugins === 'object' ? localRawConfig.plugins : {};
  const missing = [];
  for (const item of Array.isArray(incomingMarketplace) ? incomingMarketplace : []) {
    if (!item || typeof item.id !== 'string') continue;
    if (item.enabled === false) continue;
    const target = typeof item.installedFrom === 'string' && item.installedFrom.trim()
      ? item.installedFrom.trim()
      : item.marketplace
        ? `${item.id}@${item.marketplace}`
        : '';
    if (!target) continue;
    if (!Object.prototype.hasOwnProperty.call(localPlugins, item.id)) {
      missing.push({
        id: item.id,
        installedFrom: target,
        catalogId: item.catalogId || target,
        marketplace: item.marketplace || '',
        enabled: true,
      });
    }
  }
  return missing;
}

export function stageColdChanges({
  dataDir,
  sourceRevision = 0,
  sourceSnapshotId = '',
  coldConfig = null,
  lockedFiles = {},
  marketplacePlugins = [],
  pendingPluginBlobs = [],
} = {}) {
  const fp = getPendingApplyPath(dataDir);
  const safeLocked = {};
  for (const [rel, content] of Object.entries(lockedFiles || {})) {
    if (!isSafeSyncRelPath(rel) || typeof content !== 'string') continue;
    safeLocked[rel] = { content, sha256: sha256Hex(content) };
  }

  const safeBlobs = [];
  for (const b of Array.isArray(pendingPluginBlobs) ? pendingPluginBlobs : []) {
    if (!b || !isValidPluginDirName(b.id) || !isValidBlobId(b.blobId) || typeof b.zipSha256 !== 'string' || !b.zipSha256) {
      continue;
    }
    safeBlobs.push({
      id: b.id,
      blobId: b.blobId,
      zipSha256: b.zipSha256,
      platform: String(b.platform || ''),
    });
  }

  const hasWork =
    Boolean(coldConfig) ||
    Object.keys(safeLocked).length > 0 ||
    (Array.isArray(marketplacePlugins) && marketplacePlugins.length > 0) ||
    safeBlobs.length > 0;

  if (!hasWork) {
    clearPendingColdApply(dataDir);
    return null;
  }

  const body = {
    v: 1,
    stagedAt: new Date().toISOString(),
    sourceRevision: Number(sourceRevision || 0),
    sourceSnapshotId: String(sourceSnapshotId || ''),
    coldConfig: coldConfig || null,
    lockedFiles: safeLocked,
    marketplacePlugins: Array.isArray(marketplacePlugins) ? marketplacePlugins : [],
    ...(safeBlobs.length > 0 ? { pendingPluginBlobs: safeBlobs } : {}),
  };
  body.sealSha256 = computeStagingSeal(body);
  pendingColdSummaryCache.delete(fp);
  atomicWriteJsonSync(fp, body, { privateMode: true });
  clearAllStagedPluginBlobZips(dataDir, safeBlobs.map((b) => b.blobId));
  return body;
}

export function clearPendingColdApply(dataDir) {
  const fp = getPendingApplyPath(dataDir);
  pendingColdSummaryCache.delete(fp);
  try {
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch {}
  clearAllStagedPluginBlobZips(dataDir, []);
}

export function getPendingColdApplySummary(dataDir, { allowCoalesce = false } = {}) {
  const fp = getPendingApplyPath(dataDir);
  const lastResult = getLastColdApplyRecord(dataDir, { allowCoalesce });
  const now = Date.now();
  const hit = pendingColdSummaryCache.get(fp);
  const cloneSummary = (summary) => ({
    ...summary,
    pendingPluginBlobs: summary.pendingPluginBlobs.slice(),
    missingMarketplace: summary.missingMarketplace.slice(),
    lastResult,
  });
  if (allowCoalesce && hit && now - hit.checkedAt < COLD_STAT_COALESCE_MS) {
    return cloneSummary(hit.summary);
  }
  const sig = statSigSync(fp);
  if (!sig) {
    const emptySummary = {
      hasPending: false,
      sourceRevision: 0,
      lockedFileCount: 0,
      pendingPluginBlobsCount: 0,
      pendingPluginBlobs: [],
      hasColdConfig: false,
      missingMarketplace: [],
    };
    pendingColdSummaryCache.set(fp, { sig: '', summary: emptySummary, checkedAt: now });
    return cloneSummary(emptySummary);
  }
  if (hit && hit.sig === sig) {
    hit.checkedAt = now;
    return cloneSummary(hit.summary);
  }
  const res = readJsonSafeSync(fp, { fallback: null });
  const data = res.data;
  if (!res.ok || !data || typeof data !== 'object') {
    const corruptSummary = {
      hasPending: false,
      corrupt: true,
      sourceRevision: 0,
      lockedFileCount: 0,
      pendingPluginBlobsCount: 0,
      pendingPluginBlobs: [],
      hasColdConfig: false,
      missingMarketplace: [],
    };
    pendingColdSummaryCache.set(fp, { sig, summary: corruptSummary, checkedAt: now });
    return cloneSummary(corruptSummary);
  }
  const sealOk = data.sealSha256 === computeStagingSeal(data);
  if (!sealOk) {
    const corruptSummary = {
      hasPending: false,
      corrupt: true,
      sourceRevision: 0,
      lockedFileCount: 0,
      pendingPluginBlobsCount: 0,
      pendingPluginBlobs: [],
      hasColdConfig: false,
      missingMarketplace: [],
    };
    pendingColdSummaryCache.set(fp, { sig, summary: corruptSummary, checkedAt: now });
    return cloneSummary(corruptSummary);
  }
  const pendingPluginBlobs = Array.isArray(data.pendingPluginBlobs) ? data.pendingPluginBlobs : [];
  const missingMarketplace = Array.isArray(data.marketplacePlugins) ? data.marketplacePlugins : [];
  const summary = {
    hasPending: true,
    stagedAt: data.stagedAt || '',
    sourceRevision: Number(data.sourceRevision || 0),
    sourceSnapshotId: data.sourceSnapshotId || '',
    hasColdConfig: Boolean(data.coldConfig),
    lockedFileCount: Object.keys(data.lockedFiles || {}).length,
    pendingPluginBlobsCount: pendingPluginBlobs.length,
    pendingPluginBlobs,
    missingMarketplace,
  };
  pendingColdSummaryCache.set(fp, { sig, summary, checkedAt: now });
  return cloneSummary(summary);
}

export function applyColdConfigDirect({ homeDir = os.homedir(), dataDir = '', coldConfig = null } = {}) {
  if (!coldConfig || typeof coldConfig !== 'object') {
    return { applied: false, backupPath: '', changedSettings: [], changedPluginFlags: [] };
  }
  const roots = resolveSyncRoots({ homeDir, dataDir });
  const cfgPath = path.join(roots.configDir, 'config.json');
  const existingRes = readJsonSafeSync(cfgPath, { fallback: {} });
  if (!existingRes.ok) {
    throw new Error(`无法读取目标 config.json，已中止合并: ${existingRes.error?.message || cfgPath}`);
  }
  const existing = existingRes.data && typeof existingRes.data === 'object' ? existingRes.data : {};
  const installedPluginDirs = listInstalledPluginDirSet(roots.configDir);
  const diff = computeColdConfigDiff(existing, coldConfig, { installedPluginDirs });
  if (!diff.hasDiff) {
    return { applied: false, backupPath: '', changedSettings: [], changedPluginFlags: [] };
  }

  let backupPath = '';
  if (fs.existsSync(cfgPath)) {
    backupPath = `${cfgPath}.sync-bak.${Date.now()}`;
    fs.copyFileSync(cfgPath, backupPath);
    pruneOldConfigBackups(cfgPath);
  }

  const next = JSON.parse(JSON.stringify(existing));
  if (!next.userSettings || typeof next.userSettings !== 'object') next.userSettings = {};
  if (!next.plugins || typeof next.plugins !== 'object') next.plugins = {};

  for (const key of diff.changedSettings) {
    if (!WHITELIST_SET.has(key)) continue;
    next.userSettings[key] = coldConfig.userSettings[key];
  }
  for (const id of diff.changedPluginFlags) {
    if (!next.plugins[id] || typeof next.plugins[id] !== 'object') {
      next.plugins[id] = {};
    }
    next.plugins[id].enabled = Boolean(coldConfig.pluginEnabled[id]);
  }

  try {
    atomicWriteJsonSync(cfgPath, next);
  } catch (err) {
    if (backupPath && fs.existsSync(backupPath)) {
      try {
        fs.copyFileSync(backupPath, cfgPath);
      } catch {}
    }
    throw err;
  }

  return {
    applied: true,
    backupPath,
    changedSettings: diff.changedSettings,
    changedPluginFlags: diff.changedPluginFlags,
  };
}

export function applyPendingColdChanges({
  homeDir = os.homedir(),
  dataDir = '',
  dryRun = false,
  installMarketplace = false,
  spawnSyncFn = spawnSync,
  resolveBin = resolveAgyCliBinary,
} = {}) {
  const roots = resolveSyncRoots({ homeDir, dataDir });
  const fp = getPendingApplyPath(roots.dataDir);
  if (!fs.existsSync(fp)) {
    return { ok: true, applied: false, reason: 'no_pending' };
  }
  const res = readJsonSafeSync(fp, { fallback: null });
  if (!res.ok || !res.data) {
    throw new Error('暂存文件 pending-apply.json 读取失败或已损坏');
  }
  const staged = res.data;
  if (staged.sealSha256 !== computeStagingSeal(staged)) {
    throw new Error('暂存文件 pending-apply.json SHA-256 校验失败，已拒绝应用');
  }

  for (const [rel, entry] of Object.entries(staged.lockedFiles || {})) {
    if (!isSafeSyncRelPath(rel)) throw new Error(`暂存包含非法路径: ${rel}`);
    if (!entry || typeof entry.content !== 'string' || sha256Hex(entry.content) !== entry.sha256) {
      throw new Error(`暂存文件校验失败: ${rel}`);
    }
  }
  const stagedBlobs = Array.isArray(staged.pendingPluginBlobs) ? staged.pendingPluginBlobs : [];
  for (const item of stagedBlobs) {
    if (!item || !isValidPluginDirName(item.id) || !isValidBlobId(item.blobId)) {
      throw new Error(`暂存二进制插件元数据非法: ${item?.id || ''}`);
    }
    const blobZipPath = getStagedPluginBlobPath(roots.dataDir, item.blobId);
    if (!fs.existsSync(blobZipPath)) {
      throw new Error(`暂存二进制插件压缩包缺失: ${item.id}`);
    }
    const zipBuf = fs.readFileSync(blobZipPath);
    if (sha256Hex(zipBuf) !== item.zipSha256) {
      throw new Error(`暂存二进制插件 SHA-256 校验失败: ${item.id}`);
    }
  }

  const appliedFiles = [];
  const appliedBinaryPlugins = [];
  const stillLockedBlobs = [];
  let configResult = { applied: false, backupPath: '', changedSettings: [], changedPluginFlags: [] };
  let pluginInstall = null;
  let remainingMarketplace = Array.isArray(staged.marketplacePlugins) ? staged.marketplacePlugins : [];

  if (!dryRun) {
    // 先落盘二进制插件目录，再写入 lockedFiles（含锁定二进制插件经 E2EE 解密回填后的 mcp_config.json）
    for (const item of stagedBlobs) {
      const blobZipPath = getStagedPluginBlobPath(roots.dataDir, item.blobId);
      const zipBuf = fs.readFileSync(blobZipPath);
      const bRes = applyPluginBlobArchive({
        pluginId: item.id,
        zipBuf,
        expectedZipSha256: item.zipSha256,
        configDir: roots.configDir,
        homeDir: roots.homeDir,
      });
      if (bRes.applied) {
        appliedBinaryPlugins.push(item.id);
        removeStagedPluginBlobZip(roots.dataDir, item.blobId);
      } else if (bRes.locked) {
        stillLockedBlobs.push(item);
      }
    }

    const stillLockedBlobIdSet = new Set(stillLockedBlobs.map((b) => b.id));
    const remainingLockedFiles = {};
    for (const [rel, entry] of Object.entries(staged.lockedFiles || {})) {
      if (rel.startsWith('plugins/')) {
        const plugId = rel.split('/')[1];
        if (plugId && stillLockedBlobIdSet.has(plugId)) {
          remainingLockedFiles[rel] = entry.content;
          continue;
        }
      }
      const absTarget = resolveHotRelPathToAbs(rel, roots);
      atomicWriteFileSync(absTarget, entry.content, { encoding: 'utf8', retries: 6 });
      appliedFiles.push(rel);
    }

    if (staged.coldConfig) {
      configResult = applyColdConfigDirect({ homeDir: roots.homeDir, dataDir: roots.dataDir, coldConfig: staged.coldConfig });
    }

    if (installMarketplace && remainingMarketplace.length > 0) {
      pluginInstall = installMissingMarketplacePlugins(remainingMarketplace, { spawnSyncFn, resolveBin });
    }

    // Keep marketplacePlugins / stillLockedBlobs / deferred lockedFiles only if still pending
    const installedIds = new Set((pluginInstall?.installed || []).map((x) => x.id));
    const cfgAfter = readJsonSafeSync(path.join(roots.configDir, 'config.json'), { fallback: {} }).data || {};
    const stillMissing = findMissingMarketplacePlugins(cfgAfter, remainingMarketplace).filter(
      (item) => !installedIds.has(item.id)
    );
    remainingMarketplace = stillMissing;

    if (stillMissing.length > 0 || stillLockedBlobs.length > 0 || Object.keys(remainingLockedFiles).length > 0) {
      stageColdChanges({
        dataDir: roots.dataDir,
        sourceRevision: staged.sourceRevision,
        sourceSnapshotId: staged.sourceSnapshotId,
        coldConfig: null,
        lockedFiles: remainingLockedFiles,
        marketplacePlugins: stillMissing,
        pendingPluginBlobs: stillLockedBlobs,
      });
    } else {
      clearPendingColdApply(roots.dataDir);
    }

    writeLastColdApplyRecord(roots.dataDir, {
      ok: true,
      appliedAt: new Date().toISOString(),
      sourceRevision: Number(staged.sourceRevision || 0),
      sourceSnapshotId: String(staged.sourceSnapshotId || ''),
      appliedFiles,
      appliedBinaryPlugins,
      changedSettings: configResult.changedSettings || [],
      changedPluginFlags: configResult.changedPluginFlags || [],
      backupPath: configResult.backupPath || '',
      installedPlugins: (pluginInstall?.installed || []).map((x) => x.id),
      failedPlugins: (pluginInstall?.failed || []).map((x) => ({ id: x.id, error: x.error })),
      remainingMarketplaceCount: stillMissing.length,
      error: '',
    });
  }

  return {
    ok: true,
    applied: !dryRun,
    sourceRevision: staged.sourceRevision,
    appliedFiles,
    appliedBinaryPlugins,
    configResult,
    pluginInstall,
    missingMarketplace: remainingMarketplace,
    pendingPluginBlobs: stillLockedBlobs,
  };
}

// Standalone CLI execution support
const isEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(import.meta.url));
    const b = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isEntry) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : '';
  };
  const homeDir = getArg('--home') || os.homedir();
  const dataDir = getArg('--data-dir') || '';
  const roots = resolveSyncRoots({ homeDir, dataDir });
  try {
    if (cmd === 'apply') {
      const out = applyPendingColdChanges({
        homeDir: roots.homeDir,
        dataDir: roots.dataDir,
        dryRun: args.includes('--dry-run'),
        installMarketplace: args.includes('--install-plugins'),
      });
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(JSON.stringify(getPendingColdApplySummary(roots.dataDir), null, 2));
    }
  } catch (err) {
    if (cmd === 'apply' && !args.includes('--dry-run')) {
      writeLastColdApplyRecord(roots.dataDir, {
        ok: false,
        appliedAt: new Date().toISOString(),
        sourceRevision: 0,
        sourceSnapshotId: '',
        appliedFiles: [],
        changedSettings: [],
        changedPluginFlags: [],
        backupPath: '',
        installedPlugins: [],
        failedPlugins: [],
        remainingMarketplaceCount: 0,
        error: err?.message || String(err),
      });
    }
    console.error(err?.message || String(err));
    process.exit(1);
  }
}

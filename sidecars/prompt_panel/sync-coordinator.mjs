/**
 * Kupa CN Toolkit — Sidecar Cloud Sync Coordinator (`sidecars/prompt_panel/sync-coordinator.mjs`).
 *
 * Keeps `main.mjs` thin (< 350 lines) by encapsulating sync engine wiring,
 * ETag quick signature generation, and single-action dispatch (`sync.action`).
 */
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openExternalAuthUrl } from '../../lib/sync-cli.mjs';
import { createSyncEngine } from '../../lib/sync-engine.mjs';

const COLD_APPLY_SCRIPT_PATH = fileURLToPath(new URL('../../lib/sync-cold-apply.mjs', import.meta.url));

export function createSyncCoordinator({
  homeDir = os.homedir(),
  getDataDirFn = () => '',
  onKupaStateUpdated = null,
  fetchFn = globalThis.fetch,
  credOpts = {},
} = {}) {
  const dataDir = typeof getDataDirFn === 'function' ? getDataDirFn() : '';
  const engine = createSyncEngine({
    homeDir,
    dataDir,
    fetchFn,
    credOpts,
    onKupaStateUpdated,
  });

  function getSummary() {
    return engine.getStatus();
  }

  function buildQuickSig(precomputed = null) {
    const s = precomputed || engine.getStatus();
    const p = s.pendingCold || {};
    const lr = p.lastResult || null;
    return [
      s.enabled ? '1' : '0',
      s.backend,
      s.role,
      s.localDir,
      s.gdriveClientId,
      s.gdriveAuthorized ? '1' : '0',
      s.oauthPending ? '1' : '0',
      s.hasPassphrase ? '1' : '0',
      s.pullFirstCompleted ? '1' : '0',
      s.syncing ? '1' : '0',
      s.pendingDirty ? '1' : '0',
      s.lastRevision || 0,
      s.lastSyncAt || 0,
      s.lastError || '',
      `sp:${(s.skippedPlugins || []).length}`,
      `bp:${(s.binaryPlugins || []).length}`,
      p.hasPending
        ? `p:${p.sourceRevision}:${p.lockedFileCount}:${p.pendingPluginBlobsCount || 0}:${p.hasColdConfig ? 1 : 0}:${(p.missingMarketplace || []).length}`
        : '0',
      lr ? `lr:${lr.ok ? 1 : 0}:${lr.appliedAt || ''}:${lr.sourceRevision || 0}:${(lr.failedPlugins || []).length}:${(lr.appliedBinaryPlugins || []).length}` : '0',
    ].join('|');
  }

  function buildColdApplyHook({ installMarketplace = false } = {}) {
    const roots = engine.getRoots();
    return {
      nodeExe: process.execPath,
      scriptPath: COLD_APPLY_SCRIPT_PATH,
      dataDir: roots.dataDir,
      homeDir: roots.homeDir,
      installMarketplace: Boolean(installMarketplace),
    };
  }

  function getAutoColdApplyHook({ installMarketplace = true } = {}) {
    const s = engine.getStatus();
    const p = s.pendingCold || {};
    if (!p.hasPending || (!p.hasColdConfig && !(p.lockedFileCount > 0) && !(p.pendingPluginBlobsCount > 0))) return null;
    try {
      engine.applyPendingCold({ dryRun: true });
    } catch {
      return null;
    }
    const wantPlugins = Boolean(installMarketplace && (p.missingMarketplace || []).length > 0);
    return buildColdApplyHook({ installMarketplace: wantPlugins });
  }

  function prepareColdApplyRestartHook({ installMarketplace = true } = {}) {
    const s = engine.getStatus();
    const p = s.pendingCold || {};
    if (!p.hasPending) {
      throw new Error('当前没有待冷态应用的同步暂存变更');
    }
    // 严格先校对 SHA-256 封条与所有锁定文件校验和，异常则立即阻断重启
    engine.applyPendingCold({ dryRun: true });
    const wantPlugins = Boolean(installMarketplace && (p.missingMarketplace || []).length > 0);
    return buildColdApplyHook({ installMarketplace: wantPlugins });
  }

  async function handleAction(data = {}) {
    const op = String(data?.op || 'status').trim();
    switch (op) {
      case 'status':
        return { ok: true, sync: engine.getStatus() };
      case 'configure': {
        const sync = engine.configure(data?.config || data);
        return { ok: true, sync };
      }
      case 'test': {
        const testResult = await engine.testConnection();
        return { ok: true, testResult, sync: engine.getStatus() };
      }
      case 'gdriveLogin': {
        const res = await engine.startGdriveLogin({
          clientId: data?.clientId,
          clientSecret: data?.clientSecret,
        });
        const browserOpened = data?.openBrowser === false ? false : openExternalAuthUrl(res.authUrl);
        return { ok: true, authUrl: res.authUrl, browserOpened, sync: res.status };
      }
      case 'openAuthUrl': {
        const cur = engine.getStatus();
        const url = cur.oauthAuthUrl || '';
        const browserOpened = url ? openExternalAuthUrl(url) : false;
        return { ok: Boolean(browserOpened), browserOpened, authUrl: url, sync: cur };
      }
      case 'gdriveLogout': {
        const sync = engine.logoutGdrive();
        return { ok: true, sync };
      }
      case 'push': {
        const result = await engine.push({
          forceAsSecondary: Boolean(data?.forceAsSecondary),
          note: typeof data?.note === 'string' ? data.note : '',
        });
        return { ok: true, result, sync: result.status };
      }
      case 'pull': {
        const result = await engine.pull({
          force: data?.force !== false,
          applyColdImmediately: false,
        });
        return { ok: true, result, sync: result.status };
      }
      case 'snapshots': {
        const list = await engine.listSnapshots();
        return { ok: true, ...list, sync: engine.getStatus() };
      }
      case 'rollback': {
        const snapshotId = String(data?.snapshotId || '').trim();
        if (!snapshotId) throw new Error('缺少目标快照 ID');
        const result = await engine.rollbackToSnapshot(snapshotId, { applyColdImmediately: false });
        return { ok: true, result, sync: result.status };
      }
      case 'applyCold': {
        const result = engine.applyPendingCold({
          dryRun: Boolean(data?.dryRun),
          installMarketplace: Boolean(data?.installMarketplace),
        });
        return { ok: true, result, sync: result.status };
      }
      case 'dismissPending': {
        const result = engine.dismissPendingCold();
        return { ok: true, result, sync: result.status };
      }
      case 'installMarketplace': {
        const cur = engine.getStatus();
        const p = cur.pendingCold || {};
        if (!p.hasPending || (p.missingMarketplace || []).length === 0) {
          return { ok: true, result: { ok: true, applied: false, reason: 'no_missing_marketplace' }, sync: cur };
        }
        if (p.hasColdConfig || p.lockedFileCount > 0 || (p.pendingPluginBlobsCount || 0) > 0) {
          throw new Error('当前仍有待冷态合并的 config.json、锁定文件或二进制插件，请点击「重启并应用」一并安全完成');
        }
        const result = engine.applyPendingCold({
          dryRun: false,
          installMarketplace: true,
        });
        return { ok: true, result, sync: result.status };
      }
      default:
        throw new Error(`未知云同步操作: ${op}`);
    }
  }

  return {
    getSummary,
    buildQuickSig,
    handleAction,
    getAutoColdApplyHook,
    prepareColdApplyRestartHook,
    flushBeforeShutdown: (opts) => engine.flushBeforeShutdown(opts),
    startIfEnabled: () => engine.startIfEnabled(),
    stop: () => engine.stop(),
  };
}

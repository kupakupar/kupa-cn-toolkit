#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Cold Bootstrap & Cloud Sync CLI (`lib/sync-cli.mjs`).
 *
 * Designed for new-machine cold recovery (before first launching Antigravity)
 * and scripted maintenance:
 *   node lib/sync-cli.mjs bootstrap --backend local --dir <syncDir> [--passphrase <pwd>] [--no-install-plugins]
 *   node lib/sync-cli.mjs bootstrap --backend gdrive --client-id <id> [--client-secret <sec>] [--passphrase <pwd>]
 *   node lib/sync-cli.mjs status [--json]
 *   node lib/sync-cli.mjs pull [--force] [--cold] [--json]
 *   node lib/sync-cli.mjs push [--force-secondary] [--json]
 *   node lib/sync-cli.mjs snapshots [--json]
 *   node lib/sync-cli.mjs rollback <snapshotId> [--cold] [--json]
 *   node lib/sync-cli.mjs apply-cold [--dry-run] [--json]
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearPendingColdApply,
  installMissingMarketplacePlugins,
  stageColdChanges,
} from './sync-cold-apply.mjs';
import { createSyncEngine } from './sync-engine.mjs';
import { resolveSyncRoots } from './sync-manifest.mjs';
import {
  loadGdriveCredentials,
  saveGdriveCredentials,
  startGdrivePkceLogin,
} from './sync-transport-gdrive.mjs';

const require = createRequire(import.meta.url);
const { resolveAgyCliBinary } = require('./agy-cli.cjs');

export function openExternalAuthUrl(url) {
  const s = String(url || '').trim();
  if (!/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/i.test(s) || /[\r\n\0]/.test(s)) {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', s], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return true;
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [s], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runSyncCliCommand(argv = [], deps = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const cmd = args[0] || 'status';
  const hasFlag = (flag) => args.includes(flag);
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : '';
  };

  const homeDir = getOpt('--home') || deps.homeDir || os.homedir();
  const dataDir = getOpt('--data-dir') || deps.dataDir || '';
  const roots = resolveSyncRoots({ homeDir, dataDir });
  const engine = createSyncEngine({
    homeDir: roots.homeDir,
    dataDir: roots.dataDir,
    fetchFn: deps.fetchFn || globalThis.fetch,
    credOpts: deps.credOpts || {},
  });

  try {
    if (cmd === 'status') {
      return { ok: true, command: 'status', status: engine.getStatus() };
    }
    if (cmd === 'bootstrap') {
      const backend = getOpt('--backend') || 'local';
      const localDir = getOpt('--dir');
      const clientId = getOpt('--client-id');
      const clientSecret = getOpt('--client-secret');
      const passphrase = getOpt('--passphrase') || process.env.KUPA_SYNC_PASSPHRASE || '';
      const role = getOpt('--role') === 'primary' ? 'primary' : 'secondary';

      engine.configure({
        enabled: true,
        backend,
        role,
        ...(localDir ? { localDir } : {}),
        ...(clientId ? { gdriveClientId: clientId } : {}),
        ...(clientSecret ? { gdriveClientSecret: clientSecret } : {}),
        ...(passphrase ? { passphrase } : {}),
      });

      if (backend === 'gdrive' && !engine.getStatus().gdriveAuthorized) {
        const effectiveClientId = clientId || engine.getStatus().gdriveClientId || '';
        const storedCreds = loadGdriveCredentials(roots.dataDir, deps.credOpts || {});
        const effectiveClientSecret = clientSecret || storedCreds.clientSecret || '';
        const session = await startGdrivePkceLogin({
          clientId: effectiveClientId,
          clientSecret: effectiveClientSecret,
          fetchFn: deps.fetchFn || globalThis.fetch,
        });
        if (!hasFlag('--no-browser')) {
          openExternalAuthUrl(session.authUrl);
        }
        if (typeof deps.onAuthUrl === 'function') {
          deps.onAuthUrl(session.authUrl);
        } else if (!hasFlag('--json')) {
          console.log(`请在浏览器完成 Google Drive 授权：\n${session.authUrl}`);
        }
        const tokens = await session.waitForTokens();
        if (tokens.refreshToken) {
          saveGdriveCredentials(
            roots.dataDir,
            {
              refreshToken: tokens.refreshToken,
              ...(clientSecret ? { clientSecret } : {}),
            },
            deps.credOpts || {}
          );
        }
      }

      const pullRes = await engine.pull({ force: true, applyColdImmediately: true });
      let pluginInstallRes = null;
      if (!hasFlag('--no-install-plugins') && Array.isArray(pullRes.missingMarketplace) && pullRes.missingMarketplace.length > 0) {
        pluginInstallRes = installMissingMarketplacePlugins(pullRes.missingMarketplace, {
          spawnSyncFn: deps.spawnSyncFn || spawnSync,
          resolveBin: deps.resolveBin || resolveAgyCliBinary,
        });
        const installedIds = new Set((pluginInstallRes?.installed || []).map((x) => x.id));
        const remainingMp = pullRes.missingMarketplace.filter((m) => !installedIds.has(m.id));
        if (pullRes.deferredLockedCount === 0 && (pullRes.deferredPluginBlobsCount || 0) === 0) {
          if (remainingMp.length > 0) {
            stageColdChanges({
              dataDir: roots.dataDir,
              sourceRevision: pullRes.revision,
              sourceSnapshotId: pullRes.snapshotId,
              coldConfig: null,
              lockedFiles: {},
              marketplacePlugins: remainingMp,
            });
          } else {
            clearPendingColdApply(roots.dataDir);
          }
        }
      }
      return {
        ok: true,
        command: 'bootstrap',
        pull: pullRes,
        pluginInstall: pluginInstallRes,
        status: engine.getStatus(),
      };
    }
    if (cmd === 'pull') {
      const res = await engine.pull({ force: hasFlag('--force'), applyColdImmediately: hasFlag('--cold') });
      return { ok: true, command: 'pull', result: res };
    }
    if (cmd === 'push') {
      const res = await engine.push({ forceAsSecondary: hasFlag('--force-secondary') });
      return { ok: true, command: 'push', result: res };
    }
    if (cmd === 'snapshots') {
      const res = await engine.listSnapshots();
      return { ok: true, command: 'snapshots', ...res };
    }
    if (cmd === 'rollback') {
      const snapId = args[1] && !args[1].startsWith('--') ? args[1] : getOpt('--snapshot');
      if (!snapId) throw new Error('请指定要回滚的快照 ID：node lib/sync-cli.mjs rollback <snapshotId>');
      const res = await engine.rollbackToSnapshot(snapId, { applyColdImmediately: hasFlag('--cold') });
      return { ok: true, command: 'rollback', result: res };
    }
    if (cmd === 'apply-cold') {
      const res = engine.applyPendingCold({
        dryRun: hasFlag('--dry-run'),
        installMarketplace: hasFlag('--install-plugins'),
      });
      return { ok: true, command: 'apply-cold', result: res };
    }
    throw new Error(`未知命令: ${cmd}（支持 bootstrap / status / pull / push / snapshots / rollback / apply-cold）`);
  } finally {
    engine.stop();
  }
}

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
  runSyncCliCommand(process.argv.slice(2))
    .then((out) => {
      console.log(JSON.stringify(out, null, 2));
    })
    .catch((err) => {
      console.error(err?.message || String(err));
      process.exit(1);
    });
}

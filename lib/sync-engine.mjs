/**
 * Kupa CN Toolkit — Hot/Cold Cloud Sync Engine (`lib/sync-engine.mjs`).
 *
 * Architecture:
 * - Default Opt-In (`enabled: false`): zero watchers, zero timers, zero network IO when disabled.
 * - Pull-First Anti-Wipe Guard: new devices binding to a non-empty remote MUST pull before pushing.
 * - Master/Slave default (`primary` pushes on 15s debounced asset changes; `secondary` polls remote
 *   manifest every 4 min and auto-pulls when `remote.revision > local.lastRevision`; manual push/role
 *   switch supported).
 * - Hot/Cold separation: hot text assets write atomically via `lib/atomic-fs.cjs` (Windows `EBUSY`
 *   gracefully defers into `sync-staging/pending-apply.json`); cold `config.json` whitelist diffs
 *   and missing official marketplace plugins stage cleanly for cold apply.
 * - 20-generation remote snapshot history with one-click rollback.
 * - Optional E2EE `secrets.enc` passphrase (kept in memory + optional DPAPI/Keychain local cache).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  applyColdConfigDirect,
  applyPendingColdChanges,
  clearPendingColdApply,
  computeColdConfigDiff,
  findMissingMarketplacePlugins,
  getPendingColdApplySummary,
  listInstalledPluginDirSet,
  stageColdChanges,
} from './sync-cold-apply.mjs';
import {
  computeDeterministicSecretsFingerprint,
  encryptSecretsVault,
  hasLocalCredential,
  hasLocalCredentialsBatch,
  hydrateSecretsIntoMcpConfig,
  loadLocalCredential,
  saveLocalCredential,
  sha256Hex,
} from './sync-crypto.mjs';
import {
  collectLocalSyncBundle,
  computeHotFileDiff,
  decodeSnapshotArchive,
  decryptSnapshotSecretsIfNeeded,
  directoryHasNativeBinary,
  encodeSnapshotArchive,
  prepareHotFileContentForTarget,
  resolveHotRelPathToAbs,
  resolveSyncRoots,
} from './sync-manifest.mjs';
import {
  CURRENT_PLATFORM_TAG,
  MAX_TOTAL_BLOBS_BYTES,
  applyPluginBlobArchive,
  computePluginBlobDescriptor,
  extractHydratedPluginMcpFromZip,
  packPluginBlob,
  pluginMcpHasSecretPlaceholder,
  stagePluginBlobZip,
} from './sync-plugin-blobs.mjs';
import {
  CRED_REFRESH_KEY,
  clearGdriveCredentials,
  createGdriveAppDataTransport,
  hasGdriveRefreshToken,
  loadGdriveCredentials,
  saveGdriveCredentials,
  startGdrivePkceLogin,
} from './sync-transport-gdrive.mjs';
import { MAX_REMOTE_SNAPSHOTS, createLocalFolderTransport } from './sync-transport-local.mjs';

const require = createRequire(import.meta.url);
const { atomicWriteFileSync, atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');

const ALLOWED_BACKENDS = new Set(['local', 'gdrive']);
const ALLOWED_ROLES = new Set(['primary', 'secondary']);
const DEFAULT_DEBOUNCE_MS = 15_000;
const DEFAULT_POLL_MS = 240_000; // 4 minutes
const MAX_BLOBS_PER_PLUGIN = 3; // 保留近 3 代二进制插件 Blob 以支持快照回滚
const CRED_PASSPHRASE_KEY = 'sync_e2ee_passphrase';

function generateDeviceId() {
  return `dev-${crypto.randomBytes(6).toString('hex')}`;
}

function makeSnapshotId(revision, contentHash) {
  const revPad = String(Number(revision || 0)).padStart(4, '0');
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const shortHash = String(contentHash || '').slice(0, 8) || '00000000';
  return `r${revPad}-${ts}-${shortHash}`;
}

export function detectCloudSyncDirHints({
  homedir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const candidates = [];
  const pushIfDir = (id, label, baseDir) => {
    if (!baseDir || typeof baseDir !== 'string') return;
    try {
      const resolved = path.resolve(baseDir);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        const target = path.join(resolved, 'AntigravitySync');
        if (!candidates.some((c) => c.path.toLowerCase() === target.toLowerCase())) {
          candidates.push({ id, label, path: target });
        }
      }
    } catch {}
  };

  if (platform === 'win32') {
    pushIfDir('onedrive', 'OneDrive', env.OneDrive || env.OneDriveConsumer || path.join(homedir, 'OneDrive'));
    pushIfDir('onedrive-biz', 'OneDrive 企业版', env.OneDriveCommercial);
    for (const gd of ['G:\\我的云端硬盘', 'G:\\My Drive', path.join(homedir, 'Google Drive')]) {
      pushIfDir('gdrive-desktop', 'Google 云端硬盘', gd);
    }
    pushIfDir('icloud', 'iCloud Drive', path.join(homedir, 'iCloudDrive'));
    pushIfDir('dropbox', 'Dropbox', path.join(homedir, 'Dropbox'));
  } else if (platform === 'darwin') {
    pushIfDir('icloud', 'iCloud Drive', path.join(homedir, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'));
    try {
      const csDir = path.join(homedir, 'Library', 'CloudStorage');
      if (fs.existsSync(csDir)) {
        for (const name of fs.readdirSync(csDir)) {
          if (/^GoogleDrive/i.test(name)) pushIfDir('gdrive-desktop', 'Google 云端硬盘', path.join(csDir, name, 'My Drive'));
          else if (/^OneDrive/i.test(name)) pushIfDir('onedrive', 'OneDrive', path.join(csDir, name));
        }
      }
    } catch {}
    pushIfDir('dropbox', 'Dropbox', path.join(homedir, 'Dropbox'));
  } else {
    pushIfDir('dropbox', 'Dropbox', path.join(homedir, 'Dropbox'));
    pushIfDir('nextcloud', 'Nextcloud', path.join(homedir, 'Nextcloud'));
  }
  return candidates.slice(0, 4);
}

function getDefaultSyncConfig() {
  return {
    v: 1,
    enabled: false,
    backend: 'local', // 'local' | 'gdrive'
    role: 'primary',  // 'primary' | 'secondary'
    localDir: '',
    gdriveClientId: '',
    deviceId: generateDeviceId(),
    deviceName: os.hostname() || 'desktop',
    autoWatch: true,
    autoFlushOnExit: true,
    pollIntervalMs: DEFAULT_POLL_MS,
    pullFirstCompleted: false,
    lastRevision: 0,
    lastSnapshotId: '',
    lastContentHash: '',
    lastFileIndex: {},
    lastSyncAt: 0,
    lastPushAt: 0,
    lastPullAt: 0,
    lastError: '',
    lastSkippedPlugins: [],
    lastBinaryPlugins: [],
  };
}

function pruneEmptyParents(filePath, stopDir) {
  const stop = path.resolve(stopDir);
  let cur = path.dirname(path.resolve(filePath));
  while (cur && cur !== stop && cur.length > stop.length) {
    try {
      const rel =
        process.platform === 'win32'
          ? path.relative(stop.toLowerCase(), cur.toLowerCase())
          : path.relative(stop, cur);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

export function createSyncEngine({
  homeDir = os.homedir(),
  dataDir = '',
  fetchFn = globalThis.fetch,
  transportFactory = null,
  credOpts = {},
  debounceMs = DEFAULT_DEBOUNCE_MS,
  onStatusChange = null,
  onKupaStateUpdated = null,
} = {}) {
  const roots = resolveSyncRoots({ homeDir, dataDir });
  const syncStatePath = path.join(roots.dataDir, 'sync-state.json');

  let state = loadSyncState();
  let runtimePassphrase = null; // Lazy-loaded on first push/pull/rollback so startup never spawns PowerShell DPAPI
  let syncing = false;
  let pendingDirty = false;
  let inFlightPushPromise = null;
  let activeOAuth = null;
  let pollTimer = null;
  let debounceTimer = null;
  const watchers = [];

  function getRuntimePassphrase() {
    if (runtimePassphrase === null) {
      runtimePassphrase = loadLocalCredential(roots.dataDir, CRED_PASSPHRASE_KEY, credOpts) || '';
    }
    return runtimePassphrase;
  }

  function hasRuntimePassphrase() {
    if (runtimePassphrase !== null) return Boolean(runtimePassphrase);
    return hasLocalCredential(roots.dataDir, CRED_PASSPHRASE_KEY);
  }

  function loadSyncState() {
    const def = getDefaultSyncConfig();
    const res = readJsonSafeSync(syncStatePath, { fallback: null });
    if (!res.ok || !res.data || typeof res.data !== 'object') return def;
    const raw = res.data;
    return {
      ...def,
      enabled: raw.enabled === true,
      backend: ALLOWED_BACKENDS.has(raw.backend) ? raw.backend : def.backend,
      role: ALLOWED_ROLES.has(raw.role) ? raw.role : def.role,
      localDir: typeof raw.localDir === 'string' ? raw.localDir.trim() : '',
      gdriveClientId: typeof raw.gdriveClientId === 'string' ? raw.gdriveClientId.trim() : '',
      deviceId: typeof raw.deviceId === 'string' && raw.deviceId.trim() ? raw.deviceId.trim() : def.deviceId,
      deviceName: typeof raw.deviceName === 'string' && raw.deviceName.trim() ? raw.deviceName.trim() : def.deviceName,
      autoWatch: raw.autoWatch !== false,
      autoFlushOnExit: raw.autoFlushOnExit !== false,
      pollIntervalMs: Math.max(30_000, Math.min(3_600_000, Number(raw.pollIntervalMs) || DEFAULT_POLL_MS)),
      pullFirstCompleted: raw.pullFirstCompleted === true,
      lastRevision: Math.max(0, Number(raw.lastRevision || 0)),
      lastSnapshotId: typeof raw.lastSnapshotId === 'string' ? raw.lastSnapshotId : '',
      lastContentHash: typeof raw.lastContentHash === 'string' ? raw.lastContentHash : '',
      lastFileIndex: raw.lastFileIndex && typeof raw.lastFileIndex === 'object' ? raw.lastFileIndex : {},
      lastSyncAt: Number(raw.lastSyncAt || 0),
      lastPushAt: Number(raw.lastPushAt || 0),
      lastPullAt: Number(raw.lastPullAt || 0),
      lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
      lastSkippedPlugins: Array.isArray(raw.lastSkippedPlugins) ? raw.lastSkippedPlugins : [],
      lastBinaryPlugins: Array.isArray(raw.lastBinaryPlugins) ? raw.lastBinaryPlugins : [],
    };
  }

  function persistState() {
    atomicWriteJsonSync(syncStatePath, state);
    if (typeof onStatusChange === 'function') {
      try {
        onStatusChange(getStatus());
      } catch {}
    }
  }

  let cachedTransport = null;
  let cachedTransportKey = '';
  let suppressWatchUntil = 0;

  function invalidateTransportCache() {
    cachedTransport = null;
    cachedTransportKey = '';
  }

  function buildTransport() {
    if (typeof transportFactory === 'function') {
      return transportFactory(state);
    }
    const key =
      state.backend === 'gdrive'
        ? `gdrive|${state.gdriveClientId}|${roots.dataDir}`
        : `local|${state.localDir}`;
    if (cachedTransport && cachedTransportKey === key) {
      return cachedTransport;
    }
    cachedTransport =
      state.backend === 'gdrive'
        ? createGdriveAppDataTransport({
            clientId: state.gdriveClientId,
            dataDir: roots.dataDir,
            fetchFn,
            credOpts,
          })
        : createLocalFolderTransport({ syncDir: state.localDir });
    cachedTransportKey = key;
    return cachedTransport;
  }

  function isTransportConfigured(gdriveAuthorizedOverride = null) {
    if (state.backend === 'local') return Boolean(state.localDir);
    if (state.backend === 'gdrive') {
      const authorized = gdriveAuthorizedOverride === null
        ? hasGdriveRefreshToken(roots.dataDir)
        : Boolean(gdriveAuthorizedOverride);
      return Boolean(state.gdriveClientId && authorized);
    }
    return false;
  }

  function getStatus() {
    let gdriveAuthorized = false;
    let hasPassphrase = false;
    if (runtimePassphrase !== null) {
      gdriveAuthorized = hasGdriveRefreshToken(roots.dataDir);
      hasPassphrase = Boolean(runtimePassphrase);
    } else {
      const creds = hasLocalCredentialsBatch(roots.dataDir, [CRED_REFRESH_KEY, CRED_PASSPHRASE_KEY]);
      gdriveAuthorized = Boolean(creds[CRED_REFRESH_KEY]);
      hasPassphrase = Boolean(creds[CRED_PASSPHRASE_KEY]);
    }
    const pendingCold = getPendingColdApplySummary(roots.dataDir, { allowCoalesce: true });
    return {
      enabled: state.enabled,
      backend: state.backend,
      role: state.role,
      localDir: state.localDir,
      gdriveClientId: state.gdriveClientId,
      gdriveAuthorized,
      oauthPending: Boolean(activeOAuth),
      oauthAuthUrl: activeOAuth?.authUrl || '',
      hasPassphrase,
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      configured: isTransportConfigured(gdriveAuthorized),
      pullFirstCompleted: state.pullFirstCompleted,
      syncing,
      pendingDirty,
      autoFlushOnExit: state.autoFlushOnExit,
      lastRevision: state.lastRevision,
      lastSnapshotId: state.lastSnapshotId,
      lastSyncAt: state.lastSyncAt,
      lastPushAt: state.lastPushAt,
      lastPullAt: state.lastPullAt,
      lastError: state.lastError,
      skippedPlugins: state.lastSkippedPlugins || [],
      binaryPlugins: state.lastBinaryPlugins || [],
      pendingCold,
    };
  }

  function configure(patch = {}) {
    if (!patch || typeof patch !== 'object') return getStatus();
    const prevBackend = state.backend;
    const prevDir = state.localDir;
    const prevCid = state.gdriveClientId;

    if (typeof patch.enabled === 'boolean') state.enabled = patch.enabled;
    if (typeof patch.backend === 'string' && ALLOWED_BACKENDS.has(patch.backend)) state.backend = patch.backend;
    if (typeof patch.role === 'string' && ALLOWED_ROLES.has(patch.role)) state.role = patch.role;
    if (typeof patch.localDir === 'string') state.localDir = patch.localDir.trim();
    if (typeof patch.gdriveClientId === 'string') state.gdriveClientId = patch.gdriveClientId.trim();
    if (typeof patch.gdriveClientSecret === 'string' && patch.gdriveClientSecret.trim()) {
      saveGdriveCredentials(roots.dataDir, { clientSecret: patch.gdriveClientSecret.trim() }, credOpts);
      invalidateTransportCache();
    }
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) {
      state.deviceName = patch.deviceName.trim().slice(0, 64);
    }
    if (typeof patch.autoWatch === 'boolean') state.autoWatch = patch.autoWatch;
    if (typeof patch.autoFlushOnExit === 'boolean') state.autoFlushOnExit = patch.autoFlushOnExit;
    if (patch.clearPassphrase === true) {
      runtimePassphrase = '';
      saveLocalCredential(roots.dataDir, CRED_PASSPHRASE_KEY, '', credOpts);
    } else if (typeof patch.passphrase === 'string' && patch.passphrase.length > 0) {
      if (patch.passphrase.length < 6) {
        throw new Error('同步加密主密码至少需要 6 个字符');
      }
      runtimePassphrase = patch.passphrase;
      saveLocalCredential(roots.dataDir, CRED_PASSPHRASE_KEY, runtimePassphrase, credOpts);
    }

    // Switching sync target resets Pull-First baseline so new remote is never accidentally overwritten
    if (state.backend !== prevBackend || state.localDir !== prevDir || state.gdriveClientId !== prevCid) {
      invalidateTransportCache();
      state.pullFirstCompleted = false;
      state.lastRevision = 0;
      state.lastSnapshotId = '';
      state.lastContentHash = '';
      state.lastFileIndex = {};
    }

    state.lastError = '';
    persistState();
    syncBackgroundLifecycle();
    return getStatus();
  }

  async function startGdriveLogin({ clientId, clientSecret } = {}) {
    const cid = String(clientId || state.gdriveClientId || '').trim();
    if (!cid) throw new Error('请先填写 Google OAuth Desktop Client ID');
    if (cid !== state.gdriveClientId) {
      state.gdriveClientId = cid;
      persistState();
    }
    if (clientSecret && String(clientSecret).trim()) {
      saveGdriveCredentials(roots.dataDir, { clientSecret: String(clientSecret).trim() }, credOpts);
    }
    if (activeOAuth) {
      try {
        activeOAuth.cancel();
      } catch {}
      activeOAuth = null;
    }

    const stored = loadGdriveCredentials(roots.dataDir, credOpts);
    const session = await startGdrivePkceLogin({
      clientId: cid,
      clientSecret: String(clientSecret || stored.clientSecret || '').trim(),
      fetchFn,
    });
    activeOAuth = session;

    // Background settle so HTTP call immediately returns authUrl to UI
    session
      .waitForTokens()
      .then((tokens) => {
        if (activeOAuth === session) activeOAuth = null;
        if (tokens.refreshToken) {
          saveGdriveCredentials(roots.dataDir, { refreshToken: tokens.refreshToken }, credOpts);
          invalidateTransportCache();
        }
        state.lastError = '';
        persistState();
        syncBackgroundLifecycle();
      })
      .catch((err) => {
        if (activeOAuth === session) activeOAuth = null;
        state.lastError = err?.message || 'Google Drive 授权未完成';
        persistState();
      });

    return { ok: true, authUrl: session.authUrl, redirectUri: session.redirectUri, status: getStatus() };
  }

  function logoutGdrive() {
    if (activeOAuth) {
      try {
        activeOAuth.cancel();
      } catch {}
      activeOAuth = null;
    }
    clearGdriveCredentials(roots.dataDir, credOpts);
    invalidateTransportCache();
    state.lastError = '';
    persistState();
    syncBackgroundLifecycle();
    return getStatus();
  }

  function cancelGdriveLogin() {
    const hadPending = Boolean(activeOAuth);
    if (activeOAuth) {
      try {
        activeOAuth.cancel();
      } catch {}
      activeOAuth = null;
    }
    state.lastError = '';
    persistState();
    return { canceled: hadPending, status: getStatus() };
  }

  async function probeLocalDir(localDir) {
    const dir = String(localDir || '').trim();
    if (!dir) throw new Error('请先填写云盘同步目录路径');
    const tempTransport = createLocalFolderTransport({ syncDir: dir });
    return await tempTransport.testConnection();
  }

  async function testConnection() {
    const transport = buildTransport();
    return await transport.testConnection();
  }

  async function listSnapshots() {
    const transport = buildTransport();
    const manifest = await transport.readManifest();
    if (!manifest) return { revision: 0, snapshots: [] };
    return {
      revision: Number(manifest.revision || 0),
      latestSnapshotId: manifest.latestSnapshotId || '',
      snapshots: Array.isArray(manifest.snapshots) ? manifest.snapshots : [],
    };
  }

  function isCompatibleBlobPlatform(platform) {
    return !platform || platform === 'any' || platform === CURRENT_PLATFORM_TAG;
  }

  function inspectLocalBinaryBundle(bundle, passphrase) {
    const candidates = Array.isArray(bundle.binaryPluginCandidates) ? bundle.binaryPluginCandidates : [];
    const descriptors = [];
    const extraSkipped = [];
    const extraSecrets = {};
    for (const cand of candidates) {
      try {
        const desc = computePluginBlobDescriptor(cand.pluginDir, cand.id, {
          homeDir: roots.homeDir,
          platformTag: cand.platformTag || CURRENT_PLATFORM_TAG,
        });
        descriptors.push({ ...desc, pluginDir: cand.pluginDir });
        Object.assign(extraSecrets, desc.extractedSecrets || {});
      } catch (err) {
        extraSkipped.push({ id: cand.id, reason: err?.message || cand.reason || '二进制插件指纹计算失败' });
      }
    }

    let nextBundle = bundle;
    let effectiveContentHash = bundle.contentHash;
    let secretsHash = '';
    if (descriptors.length > 0 || extraSkipped.length > 0) {
      const mergedSecrets = { ...(bundle.extractedSecrets || {}), ...extraSecrets };
      const secretCount = Object.keys(mergedSecrets).length;
      const secretsVault = passphrase && secretCount > 0 ? encryptSecretsVault(mergedSecrets, passphrase) : bundle.secretsVault;
      secretsHash = secretsVault ? computeDeterministicSecretsFingerprint(mergedSecrets, passphrase) : '';
      const binaryDigest = descriptors.map((d) => ({
        id: d.id,
        platform: d.platform,
        blobId: d.blobId,
        contentSha256: d.contentSha256,
      }));
      effectiveContentHash =
        descriptors.length > 0
          ? sha256Hex(JSON.stringify({ base: bundle.contentHash, binaryDigest, secretsHash }))
          : bundle.contentHash;
      nextBundle = {
        ...bundle,
        contentHash: effectiveContentHash,
        hasSecrets: Boolean(secretsVault),
        secretCount,
        secretsVault,
        skippedPlugins: [...(bundle.skippedPlugins || []), ...extraSkipped],
      };
    }
    return {
      bundle: nextBundle,
      descriptors,
      effectiveContentHash,
      baseContentHash: bundle.contentHash,
      secretsHash,
    };
  }

  function computePublishedContentHash(baseContentHash, publishedBinaryPlugins, secretsHash) {
    if (!Array.isArray(publishedBinaryPlugins) || publishedBinaryPlugins.length === 0) {
      return baseContentHash;
    }
    const binaryDigest = publishedBinaryPlugins.map((d) => ({
      id: d.id,
      platform: d.platform,
      blobId: d.blobId,
      contentSha256: d.contentSha256,
    }));
    return sha256Hex(JSON.stringify({ base: baseContentHash, binaryDigest, secretsHash }));
  }

  function buildRetainedBinaryBlobMap(remoteBlobMap, nextBinaryBlobMap) {
    // 保留每个插件（按 id + platform）最近 MAX_BLOBS_PER_PLUGIN 代 Blob，让 20 代快照回滚也能恢复旧版二进制插件
    const merged = {};
    const byPlugin = new Map();
    const pushItem = (blobId, meta, isCurrent) => {
      if (!blobId || !meta || typeof meta !== 'object') return;
      const key = `${meta.id || ''}|${meta.platform || ''}`;
      if (!byPlugin.has(key)) byPlugin.set(key, []);
      const arr = byPlugin.get(key);
      if (arr.some((x) => x.blobId === blobId)) return;
      arr.push({
        blobId,
        meta: { ...meta, lastSeenAt: isCurrent ? Date.now() : Number(meta.lastSeenAt || 0) },
      });
    };
    for (const [blobId, meta] of Object.entries(nextBinaryBlobMap || {})) {
      pushItem(blobId, meta, true);
    }
    const prevSorted = Object.entries(remoteBlobMap || {}).sort(
      ([, a], [, b]) => Number(b?.lastSeenAt || 0) - Number(a?.lastSeenAt || 0)
    );
    for (const [blobId, meta] of prevSorted) {
      // 仅保留当前仍存在于插件清单中的插件的历史 Blob，已被卸载的插件自动清理
      const key = `${meta?.id || ''}|${meta?.platform || ''}`;
      if (!byPlugin.has(key)) continue;
      pushItem(blobId, meta, false);
    }
    for (const arr of byPlugin.values()) {
      for (const item of arr.slice(0, MAX_BLOBS_PER_PLUGIN)) {
        merged[item.blobId] = item.meta;
      }
    }
    return merged;
  }

  async function push({ forceAsSecondary = false, note = '', skipNewBinaryUploads = false } = {}) {
    if (syncing) throw new Error('正在执行云同步，请稍候');
    if (state.role === 'secondary' && !forceAsSecondary) {
      throw new Error('当前设备为副机（自动拉取模式），如需手动推送请勾选确认或切换为主机');
    }
    syncing = true;
    const run = (async () => {
      try {
        const transport = buildTransport();
        const remoteManifest = await transport.readManifest();

        // Pull-First Anti-Wipe Guard: never overwrite an existing remote before local baseline is pulled
        if (remoteManifest && Number(remoteManifest.revision || 0) > 0 && !state.pullFirstCompleted) {
          throw new Error('检测到云端已有同步快照，为防止新机空目录覆盖主机数据，请先执行一次「立即拉取」(Pull-First)');
        }
        if (remoteManifest && Number(remoteManifest.revision || 0) > state.lastRevision) {
          throw new Error(`云端已有更新版本 (v${remoteManifest.revision} > 本机 v${state.lastRevision})，请先拉取后再推送`);
        }

        const passphrase = getRuntimePassphrase();
        const rawBundle = collectLocalSyncBundle({
          homeDir: roots.homeDir,
          dataDir: roots.dataDir,
          passphrase,
        });
        const supportsBlobs = typeof transport.writeBlob === 'function' && typeof transport.hasBlob === 'function';
        const inspected = supportsBlobs
          ? inspectLocalBinaryBundle(rawBundle, passphrase)
          : {
              bundle: {
                ...rawBundle,
                skippedPlugins: [
                  ...(rawBundle.skippedPlugins || []),
                  ...(rawBundle.binaryPluginCandidates || []).map((c) => ({ id: c.id, reason: c.reason })),
                ],
              },
              descriptors: [],
              baseContentHash: rawBundle.contentHash,
              secretsHash: '',
            };
        const { bundle, descriptors, baseContentHash, secretsHash } = inspected;

        if (remoteManifest && remoteManifest.contentHash === bundle.contentHash) {
          pendingDirty = false;
          state.pullFirstCompleted = true;
          state.lastRevision = Number(remoteManifest.revision || state.lastRevision);
          state.lastSnapshotId = remoteManifest.latestSnapshotId || state.lastSnapshotId;
          state.lastContentHash = bundle.contentHash;
          state.lastFileIndex = bundle.fileIndex;
          state.lastSyncAt = Date.now();
          state.lastError = '';
          state.lastSkippedPlugins = Array.isArray(bundle.skippedPlugins) ? bundle.skippedPlugins : [];
          state.lastBinaryPlugins = descriptors.map((d) => ({
            id: d.id,
            platform: d.platform,
            blobId: d.blobId,
            zipBytes: Number(remoteManifest?.binaryBlobs?.[d.blobId]?.zipBytes || 0),
            ...(d.runtimeHint ? { runtimeHint: d.runtimeHint } : {}),
          }));
          persistState();
          return {
            ok: true,
            skipped: true,
            reason: 'up_to_date',
            revision: state.lastRevision,
            snapshotId: state.lastSnapshotId,
            status: getStatus(),
          };
        }

        // Upload new/changed binary plugin blobs (content-addressed dedup: 0 bytes when unchanged)
        const remoteBlobMap =
          remoteManifest?.binaryBlobs && typeof remoteManifest.binaryBlobs === 'object' ? remoteManifest.binaryBlobs : {};
        const finalBinaryPlugins = [];
        const nextBinaryBlobMap = {};
        const uploadedBinaryPlugins = [];
        let totalBlobBytes = 0;

        const findPreviousRemoteBlob = (pluginId, platform) => {
          const matches = Object.entries(remoteBlobMap)
            .filter(([, m]) => m && m.id === pluginId && m.platform === platform && typeof m.zipSha256 === 'string' && m.zipSha256)
            .sort(([, a], [, b]) => Number(b?.lastSeenAt || 0) - Number(a?.lastSeenAt || 0));
          return matches[0] ? { blobId: matches[0][0], meta: matches[0][1] } : null;
        };

        for (const desc of descriptors) {
          const cachedMeta = remoteBlobMap[desc.blobId];
          let alreadyRemote = false;
          if (cachedMeta && typeof cachedMeta.zipSha256 === 'string' && cachedMeta.zipSha256) {
            alreadyRemote = await transport.hasBlob(desc.blobId).catch(() => false);
          }
          if (alreadyRemote) {
            const entry = {
              id: desc.id,
              platform: desc.platform,
              blobId: desc.blobId,
              contentSha256: desc.contentSha256,
              zipSha256: cachedMeta.zipSha256,
              zipBytes: Number(cachedMeta.zipBytes || 0),
              fileCount: desc.fileCount,
              ...(desc.runtimeHint ? { runtimeHint: desc.runtimeHint } : {}),
            };
            totalBlobBytes += entry.zipBytes;
            finalBinaryPlugins.push(entry);
            nextBinaryBlobMap[desc.blobId] = {
              id: desc.id,
              platform: desc.platform,
              contentSha256: desc.contentSha256,
              zipSha256: entry.zipSha256,
              zipBytes: entry.zipBytes,
              fileCount: desc.fileCount,
              ...(desc.runtimeHint ? { runtimeHint: desc.runtimeHint } : {}),
            };
            continue;
          }
          if (skipNewBinaryUploads) {
            // 退出快速收尾跳过上传大包时，保留云端已有旧版本 Blob，绝不误删也绝不把未上传的新版本算进 contentHash
            const prev = findPreviousRemoteBlob(desc.id, desc.platform);
            if (prev) {
              const prevEntry = {
                id: desc.id,
                platform: desc.platform,
                blobId: prev.blobId,
                contentSha256: String(prev.meta.contentSha256 || prev.blobId),
                zipSha256: prev.meta.zipSha256,
                zipBytes: Number(prev.meta.zipBytes || 0),
                fileCount: Number(prev.meta.fileCount || 0),
                ...(prev.meta.runtimeHint ? { runtimeHint: prev.meta.runtimeHint } : {}),
              };
              finalBinaryPlugins.push(prevEntry);
              nextBinaryBlobMap[prev.blobId] = prev.meta;
            }
            continue;
          }
          try {
            const packed = packPluginBlob(desc.pluginDir, desc.id, {
              homeDir: roots.homeDir,
              platformTag: desc.platform,
            });
            if (totalBlobBytes + packed.zipBytes > MAX_TOTAL_BLOBS_BYTES) {
              throw new Error(`二进制插件总压缩体积超过 ${Math.round(MAX_TOTAL_BLOBS_BYTES / 1048576)} MiB 上限`);
            }
            await transport.writeBlob(packed.blobId, packed.zipBuf);
            totalBlobBytes += packed.zipBytes;
            uploadedBinaryPlugins.push(desc.id);
            const entry = {
              id: packed.id,
              platform: packed.platform,
              blobId: packed.blobId,
              contentSha256: packed.contentSha256,
              zipSha256: packed.zipSha256,
              zipBytes: packed.zipBytes,
              fileCount: packed.fileCount,
              ...(packed.runtimeHint ? { runtimeHint: packed.runtimeHint } : {}),
            };
            finalBinaryPlugins.push(entry);
            nextBinaryBlobMap[packed.blobId] = {
              id: packed.id,
              platform: packed.platform,
              contentSha256: packed.contentSha256,
              zipSha256: packed.zipSha256,
              zipBytes: packed.zipBytes,
              fileCount: packed.fileCount,
              ...(packed.runtimeHint ? { runtimeHint: packed.runtimeHint } : {}),
            };
          } catch (err) {
            const prev = findPreviousRemoteBlob(desc.id, desc.platform);
            if (prev) {
              nextBinaryBlobMap[prev.blobId] = prev.meta;
            }
            bundle.skippedPlugins = [
              ...(bundle.skippedPlugins || []),
              { id: desc.id, reason: err?.message || '二进制插件打包上传失败' },
            ];
          }
        }

        // 仅基于真正存在于云端的 finalBinaryPlugins 计算已发布 contentHash，避免未上传的新版插件污染去重哈希
        const publishedContentHash = computePublishedContentHash(baseContentHash, finalBinaryPlugins, secretsHash);
        const retainedBinaryBlobMap = buildRetainedBinaryBlobMap(remoteBlobMap, nextBinaryBlobMap);

        if (skipNewBinaryUploads && remoteManifest && remoteManifest.contentHash === publishedContentHash) {
          return {
            ok: true,
            skipped: true,
            reason: 'deferred_binary_only',
            revision: state.lastRevision,
            snapshotId: state.lastSnapshotId,
            status: getStatus(),
          };
        }

        const nextRevision = Number(remoteManifest?.revision || 0) + 1;
        const snapshotId = makeSnapshotId(nextRevision, publishedContentHash);
        const createdAt = new Date().toISOString();
        const gzBuf = encodeSnapshotArchive(
          { ...bundle, contentHash: publishedContentHash },
          {
            snapshotId,
            revision: nextRevision,
            createdAt,
            deviceId: state.deviceId,
            deviceName: state.deviceName,
            binaryPlugins: finalBinaryPlugins,
          }
        );

        await transport.writeSnapshot(snapshotId, gzBuf);

        const prevSnapshots = Array.isArray(remoteManifest?.snapshots) ? remoteManifest.snapshots : [];
        const nextSnapshots = [
          {
            snapshotId,
            revision: nextRevision,
            createdAt,
            deviceId: state.deviceId,
            deviceName: state.deviceName,
            contentHash: publishedContentHash,
            fileCount: Object.keys(bundle.files).length,
            binaryPluginCount: finalBinaryPlugins.length,
            bytes: gzBuf.length,
            hasSecrets: bundle.hasSecrets,
            ...(note ? { note: String(note).slice(0, 80) } : {}),
          },
          ...prevSnapshots,
        ].slice(0, MAX_REMOTE_SNAPSHOTS);

        const nextManifest = {
          schemaVersion: 1,
          revision: nextRevision,
          updatedAt: createdAt,
          deviceId: state.deviceId,
          deviceName: state.deviceName,
          latestSnapshotId: snapshotId,
          contentHash: publishedContentHash,
          hasSecrets: bundle.hasSecrets,
          ...(Object.keys(retainedBinaryBlobMap).length > 0 ? { binaryBlobs: retainedBinaryBlobMap } : {}),
          snapshots: nextSnapshots,
        };
        await transport.writeManifest(nextManifest);

        // Best-effort prune snapshots beyond latest 20 & prune blobs older than retained history window
        await transport.pruneSnapshots(nextSnapshots.map((s) => s.snapshotId)).catch(() => {});
        if (typeof transport.pruneBlobs === 'function') {
          await transport.pruneBlobs(Object.keys(retainedBinaryBlobMap)).catch(() => {});
        }

        const now = Date.now();
        pendingDirty = false;
        state.pullFirstCompleted = true;
        state.lastRevision = nextRevision;
        state.lastSnapshotId = snapshotId;
        state.lastContentHash = publishedContentHash;
        state.lastFileIndex = bundle.fileIndex;
        state.lastSyncAt = now;
        state.lastPushAt = now;
        state.lastError = '';
        state.lastSkippedPlugins = Array.isArray(bundle.skippedPlugins) ? bundle.skippedPlugins : [];
        state.lastBinaryPlugins = finalBinaryPlugins.map((b) => ({
          id: b.id,
          platform: b.platform,
          blobId: b.blobId,
          zipBytes: b.zipBytes,
          ...(b.runtimeHint ? { runtimeHint: b.runtimeHint } : {}),
        }));
        persistState();

        return {
          ok: true,
          skipped: false,
          revision: nextRevision,
          snapshotId,
          fileCount: Object.keys(bundle.files).length,
          binaryPluginCount: finalBinaryPlugins.length,
          uploadedBinaryPlugins,
          bytes: gzBuf.length,
          hasSecrets: bundle.hasSecrets,
          status: getStatus(),
        };
      } catch (err) {
        state.lastError = err?.message || '推送云同步快照失败';
        persistState();
        throw err;
      } finally {
        syncing = false;
        if (inFlightPushPromise === run) inFlightPushPromise = null;
      }
    })();
    inFlightPushPromise = run;
    return await run;
  }

  async function applyDecodedSnapshot(
    snapshot,
    { transport = null, applyColdImmediately = false, isRollback = false, preserveRevision = null } = {}
  ) {
    const secretState = decryptSnapshotSecretsIfNeeded(snapshot, getRuntimePassphrase());
    const localBefore = collectLocalSyncBundle({
      homeDir: roots.homeDir,
      dataDir: roots.dataDir,
      passphrase: '',
    });

    const baseIndex = isRollback || !state.pullFirstCompleted ? null : state.lastFileIndex;
    const diff = computeHotFileDiff(localBefore.fileIndex, snapshot.fileIndex || {}, baseIndex);

    // 若本次成功解锁 E2EE 密钥，检查本地磁盘是否仍停留在 ${KUPA_SECRET:...} 占位符或空 API Key，强制回填
    if (secretState.unlocked && secretState.secrets && Object.keys(secretState.secrets).length > 0) {
      const queued = new Set([...diff.toApply, ...diff.conflicts]);
      for (const [rel, entry] of Object.entries(snapshot.files || {})) {
        if (queued.has(rel) || !entry || typeof entry.content !== 'string') continue;
        const absTarget = resolveHotRelPathToAbs(rel, roots);
        if (entry.content.includes('${KUPA_SECRET:')) {
          try {
            if (!fs.existsSync(absTarget) || /\$\{KUPA_SECRET:[^}]+\}/.test(fs.readFileSync(absTarget, 'utf8'))) {
              diff.toApply.push(rel);
              queued.add(rel);
            }
          } catch {}
        } else if (rel === 'kupa/state.json' && secretState.secrets['kupa.customTranslateApiKey']) {
          const diskState = readJsonSafeSync(absTarget, { fallback: null }).data;
          if (!diskState || !diskState.customTranslateApiKey) {
            diff.toApply.push(rel);
            queued.add(rel);
          }
        }
      }
    }

    const appliedHot = [];
    const deferredLocked = {};
    const conflicts = [];
    let kupaStateChanged = false;

    const writeHotRel = (rel) => {
      const entry = snapshot.files[rel];
      if (!entry) return;
      const finalText = prepareHotFileContentForTarget(rel, entry.content, {
        homeDir: roots.homeDir,
        dataDir: roots.dataDir,
        decryptedSecrets: secretState.secrets,
      });
      const absTarget = resolveHotRelPathToAbs(rel, roots);
      try {
        atomicWriteFileSync(absTarget, finalText, { encoding: 'utf8', retries: 4 });
        appliedHot.push(rel);
        if (rel === 'kupa/state.json') kupaStateChanged = true;
      } catch (err) {
        const code = String(err?.code || '');
        if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
          deferredLocked[rel] = finalText;
        } else {
          throw err;
        }
      }
    };

    for (const rel of diff.toApply) {
      writeHotRel(rel);
    }

    // Preserve local conflicting edits into `*.conflict.<device>` while applying remote snapshot
    for (const rel of diff.conflicts) {
      const absTarget = resolveHotRelPathToAbs(rel, roots);
      if (fs.existsSync(absTarget)) {
        const conflictCopy = `${absTarget}.conflict.${state.deviceName.replace(/[^A-Za-z0-9_-]/g, '_')}`;
        try {
          fs.copyFileSync(absTarget, conflictCopy);
          conflicts.push({ rel, backupPath: conflictCopy });
        } catch {}
      }
      writeHotRel(rel);
    }

    const deleteStopDirFor = (rel) => {
      if (rel.startsWith('plugins/')) return path.join(roots.configDir, 'plugins');
      if (rel.startsWith('config/rules/')) return path.join(roots.configDir, 'rules');
      if (rel.startsWith('config/skills/')) return path.join(roots.configDir, 'skills');
      if (rel.startsWith('skills/')) return path.join(roots.geminiDir, 'skills');
      return roots.configDir;
    };

    for (const rel of diff.toDelete) {
      if (rel === 'kupa/state.json' || rel === 'config/mcp_config.json') continue;
      if (rel.startsWith('plugins/')) {
        const pluginName = rel.split('/')[1];
        if (pluginName && directoryHasNativeBinary(path.join(roots.configDir, 'plugins', pluginName))) {
          continue;
        }
      }
      try {
        const absTarget = resolveHotRelPathToAbs(rel, roots);
        if (fs.existsSync(absTarget)) {
          fs.unlinkSync(absTarget);
          pruneEmptyParents(absTarget, deleteStopDirFor(rel));
        }
      } catch {}
    }

    const incomingBinaryPlugins = Array.isArray(snapshot.binaryPlugins) ? snapshot.binaryPlugins : [];
    const incomingBinaryIdSet = new Set(incomingBinaryPlugins.map((b) => b?.id).filter(Boolean));
    const appliedBinaryPlugins = [];
    const deferredPluginBlobs = [];
    const binaryPluginErrors = [];

    // 自愈清理旧版云同步遗留在副机的不可移植插件空壳（跳过本次将由二进制 Blob 接管的插件）
    if (baseIndex && typeof baseIndex === 'object') {
      const remoteIndex = snapshot.fileIndex || {};
      const pluginsRoot = path.join(roots.configDir, 'plugins');
      const staleByPlugin = new Map();
      for (const [rel, meta] of Object.entries(baseIndex)) {
        if (!rel.startsWith('plugins/') || remoteIndex[rel]) continue;
        const pluginName = rel.split('/')[1];
        if (!pluginName || pluginName === 'prompt-injector' || incomingBinaryIdSet.has(pluginName)) continue;
        if (!staleByPlugin.has(pluginName)) staleByPlugin.set(pluginName, []);
        staleByPlugin.get(pluginName).push({ rel, expectedSha: meta?.sha256 || '' });
      }
      for (const [pluginName, entries] of staleByPlugin.entries()) {
        const absPluginDir = path.join(pluginsRoot, pluginName);
        if (!fs.existsSync(absPluginDir) || directoryHasNativeBinary(absPluginDir)) continue;
        for (const { rel, expectedSha } of entries) {
          try {
            const absTarget = resolveHotRelPathToAbs(rel, roots);
            if (!fs.existsSync(absTarget)) continue;
            const diskText = fs.readFileSync(absTarget, 'utf8');
            if (!expectedSha || sha256Hex(diskText) === expectedSha) {
              fs.unlinkSync(absTarget);
              pruneEmptyParents(absTarget, pluginsRoot);
            }
          } catch {}
        }
      }
    }

    // Pull & apply/stage platform-matched binary plugin blobs (content-addressed dedup: 0 bytes when unchanged)
    const succeededBinaryIdSet = new Set();
    if (incomingBinaryPlugins.length > 0 && transport && typeof transport.readBlob === 'function') {
      const pluginsRoot = path.join(roots.configDir, 'plugins');
      for (const bp of incomingBinaryPlugins) {
        if (!bp || !bp.id || !bp.blobId) continue;
        if (!isCompatibleBlobPlatform(bp.platform)) continue;
        const targetDir = path.join(pluginsRoot, bp.id);
        let upToDate = false;
        if (fs.existsSync(targetDir)) {
          try {
            const localFp = computePluginBlobDescriptor(targetDir, bp.id, {
              homeDir: roots.homeDir,
              platformTag: bp.platform === 'any' ? 'any' : CURRENT_PLATFORM_TAG,
            });
            if (localFp.contentSha256 === bp.contentSha256) {
              upToDate = true;
            }
          } catch {}
        }
        if (upToDate) {
          // 即使二进制内容一致，若之前无主密码拉取导致磁盘 mcp_config.json 残留占位符，解锁后原地零下载回填
          if (secretState.unlocked && pluginMcpHasSecretPlaceholder(targetDir)) {
            const prefix = `plugin.${bp.id}.`;
            const scoped = {};
            for (const [sk, sv] of Object.entries(secretState.secrets || {})) {
              if (sk.startsWith(prefix)) scoped[sk.slice(prefix.length)] = sv;
            }
            if (Object.keys(scoped).length > 0) {
              const mcpPath = path.join(targetDir, 'mcp_config.json');
              const rawMcp = readJsonSafeSync(mcpPath, { fallback: null }).data;
              if (rawMcp && typeof rawMcp === 'object') {
                const hydratedText = JSON.stringify(hydrateSecretsIntoMcpConfig(rawMcp, scoped), null, 2) + '\n';
                try {
                  atomicWriteFileSync(mcpPath, hydratedText, { encoding: 'utf8', retries: 4 });
                  appliedHot.push(`plugins/${bp.id}/mcp_config.json`);
                } catch (err) {
                  const code = String(err?.code || '');
                  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
                    deferredLocked[`plugins/${bp.id}/mcp_config.json`] = hydratedText;
                  }
                }
              }
            }
          }
          succeededBinaryIdSet.add(bp.id);
          continue;
        }
        try {
          const zipBuf = await transport.readBlob(bp.blobId);
          const applyRes = applyPluginBlobArchive({
            pluginId: bp.id,
            zipBuf,
            expectedZipSha256: bp.zipSha256 || '',
            configDir: roots.configDir,
            homeDir: roots.homeDir,
            decryptedSecrets: secretState.secrets,
          });
          if (applyRes.applied) {
            appliedBinaryPlugins.push(bp.id);
            succeededBinaryIdSet.add(bp.id);
          } else if (applyRes.locked) {
            stagePluginBlobZip(roots.dataDir, bp.blobId, zipBuf);
            deferredPluginBlobs.push({
              id: bp.id,
              blobId: bp.blobId,
              zipSha256: bp.zipSha256 || sha256Hex(zipBuf),
              platform: bp.platform || CURRENT_PLATFORM_TAG,
            });
            // 锁定二进制插件冷态应用时一并暂存 E2EE 回填后的 mcp_config.json（0600 保护），防止重启后密钥丢失
            if (secretState.unlocked && secretState.secrets && Object.keys(secretState.secrets).length > 0) {
              const hydratedMcp = extractHydratedPluginMcpFromZip(bp.id, zipBuf, roots.homeDir, secretState.secrets);
              if (hydratedMcp) {
                deferredLocked[`plugins/${bp.id}/mcp_config.json`] = hydratedMcp;
              }
            }
            succeededBinaryIdSet.add(bp.id);
          }
        } catch (err) {
          binaryPluginErrors.push({ id: bp.id, error: err?.message || '二进制插件拉取失败' });
        }
      }
    }

    // Cold config.json whitelist diff + missing official marketplace plugins
    const localCfg = readJsonSafeSync(path.join(roots.configDir, 'config.json'), { fallback: {} }).data || {};
    const installedPluginDirs = listInstalledPluginDirSet(roots.configDir);
    const coldDiff = computeColdConfigDiff(localCfg, snapshot.coldConfig || {}, { installedPluginDirs });
    const missingMarketplace = findMissingMarketplacePlugins(localCfg, snapshot.marketplacePlugins || []);

    let coldApplied = null;
    if (applyColdImmediately && coldDiff.hasDiff) {
      coldApplied = applyColdConfigDirect({
        homeDir: roots.homeDir,
        dataDir: roots.dataDir,
        coldConfig: snapshot.coldConfig,
      });
    }

    const needStageColdConfig = !applyColdImmediately && coldDiff.hasDiff ? snapshot.coldConfig : null;
    const staged = stageColdChanges({
      dataDir: roots.dataDir,
      sourceRevision: snapshot.revision,
      sourceSnapshotId: snapshot.snapshotId,
      coldConfig: needStageColdConfig,
      lockedFiles: deferredLocked,
      marketplacePlugins: missingMarketplace,
      pendingPluginBlobs: deferredPluginBlobs,
    });

    if (kupaStateChanged && typeof onKupaStateUpdated === 'function') {
      try {
        onKupaStateUpdated();
      } catch {}
    }

    const now = Date.now();
    // 抑制本轮热写入触发的异步 fs.watch 回调（避免主机拉取/回滚后 15 秒自动把未合并旧 config.json 推回云端）
    suppressWatchUntil = now + 2500;
    pendingDirty = false;
    state.pullFirstCompleted = true;
    const hasBinaryErrors = binaryPluginErrors.length > 0;
    if (!hasBinaryErrors) {
      if (preserveRevision === null) {
        state.lastRevision = Number(snapshot.revision || state.lastRevision);
      } else {
        state.lastRevision = preserveRevision;
      }
    }
    state.lastSnapshotId = snapshot.snapshotId || state.lastSnapshotId;
    state.lastContentHash = hasBinaryErrors ? state.lastContentHash : snapshot.contentHash || '';

    // 仍在 deferredLocked 中的热文件尚未落盘，保留其真实磁盘基线哈希，防止重启前再次拉取误判跳过并清空暂存
    const nextFileIndex = { ...(snapshot.fileIndex || {}) };
    for (const lockedRel of Object.keys(deferredLocked)) {
      if (localBefore.fileIndex[lockedRel]) {
        nextFileIndex[lockedRel] = localBefore.fileIndex[lockedRel];
      } else {
        delete nextFileIndex[lockedRel];
      }
    }
    state.lastFileIndex = nextFileIndex;
    state.lastSyncAt = now;
    state.lastPullAt = now;
    state.lastError = hasBinaryErrors
      ? `部分二进制插件同步失败: ${binaryPluginErrors.map((e) => `${e.id}(${e.error})`).join('；')}`
      : '';
    state.lastSkippedPlugins = Array.isArray(snapshot.skippedPlugins) ? snapshot.skippedPlugins : [];
    state.lastBinaryPlugins = incomingBinaryPlugins
      .filter((b) => isCompatibleBlobPlatform(b.platform) && succeededBinaryIdSet.has(b.id))
      .map((b) => ({
        id: b.id,
        platform: b.platform,
        blobId: b.blobId,
        zipBytes: Number(b.zipBytes || 0),
        ...(b.runtimeHint ? { runtimeHint: b.runtimeHint } : {}),
      }));
    persistState();

    return {
      ok: true,
      revision: Number(snapshot.revision || 0),
      snapshotId: snapshot.snapshotId || '',
      appliedHot,
      appliedBinaryPlugins,
      deferredPluginBlobsCount: deferredPluginBlobs.length,
      binaryPluginErrors,
      deferredLockedCount: Object.keys(deferredLocked).length,
      conflicts,
      coldApplied,
      stagedPending: Boolean(staged),
      missingMarketplace,
      secretsVaultLocked: Boolean(secretState.hasVault && !secretState.unlocked),
      status: getStatus(),
    };
  }

  async function pull({ force = false, applyColdImmediately = false } = {}) {
    if (syncing) throw new Error('正在执行云同步，请稍候');
    syncing = true;
    try {
      const transport = buildTransport();
      const manifest = await transport.readManifest();
      if (!manifest || !manifest.latestSnapshotId) {
        state.pullFirstCompleted = true;
        state.lastSyncAt = Date.now();
        state.lastError = '';
        persistState();
        return { ok: true, empty: true, revision: 0, status: getStatus() };
      }

      if (!force && state.pullFirstCompleted && Number(manifest.revision || 0) <= state.lastRevision) {
        state.lastSyncAt = Date.now();
        state.lastError = '';
        persistState();
        return { ok: true, skipped: true, reason: 'up_to_date', revision: state.lastRevision, status: getStatus() };
      }

      const gzBuf = await transport.readSnapshot(manifest.latestSnapshotId);
      const snapshot = decodeSnapshotArchive(gzBuf);
      return await applyDecodedSnapshot(snapshot, { transport, applyColdImmediately });
    } catch (err) {
      state.lastError = err?.message || '拉取云同步快照失败';
      persistState();
      throw err;
    } finally {
      syncing = false;
    }
  }

  async function rollbackToSnapshot(snapshotId, { applyColdImmediately = false } = {}) {
    if (syncing) throw new Error('正在执行云同步，请稍候');
    syncing = true;
    try {
      const transport = buildTransport();
      const gzBuf = await transport.readSnapshot(snapshotId);
      const snapshot = decodeSnapshotArchive(gzBuf);
      const manifest = await transport.readManifest();
      const currentHeadRev = Number(manifest?.revision || state.lastRevision || 0);
      return await applyDecodedSnapshot(snapshot, {
        transport,
        applyColdImmediately,
        isRollback: true,
        preserveRevision: currentHeadRev,
      });
    } catch (err) {
      state.lastError = err?.message || '回滚历史快照失败';
      persistState();
      throw err;
    } finally {
      syncing = false;
    }
  }

  function applyPendingCold({ dryRun = false, installMarketplace = false, spawnSyncFn, resolveBin } = {}) {
    const res = applyPendingColdChanges({
      homeDir: roots.homeDir,
      dataDir: roots.dataDir,
      dryRun,
      installMarketplace,
      ...(spawnSyncFn ? { spawnSyncFn } : {}),
      ...(resolveBin ? { resolveBin } : {}),
    });
    if (!dryRun) persistState();
    return { ...res, status: getStatus() };
  }

  function dismissPendingCold() {
    clearPendingColdApply(roots.dataDir);
    persistState();
    return { ok: true, dismissed: true, status: getStatus() };
  }

  async function flushBeforeShutdown({ timeoutMs = 3500, reason = 'shutdown' } = {}) {
    stopBackgroundLifecycle();
    if (!state.enabled || !state.autoFlushOnExit || state.role !== 'primary' || !state.pullFirstCompleted || !isTransportConfigured()) {
      return { ok: true, skipped: true, reason: 'not_eligible' };
    }
    const pendingCold = getPendingColdApplySummary(roots.dataDir);
    if (pendingCold.hasPending && (pendingCold.hasColdConfig || pendingCold.lockedFileCount > 0 || pendingCold.pendingPluginBlobsCount > 0)) {
      return { ok: true, skipped: true, reason: 'pending_cold_apply' };
    }

    const capMs = Math.max(200, Math.min(15_000, Number(timeoutMs) || 3500));
    const runFlush = async () => {
      if (inFlightPushPromise) {
        await inFlightPushPromise.catch(() => null);
      }
      const passphrase = getRuntimePassphrase();
      const rawBundle = collectLocalSyncBundle({
        homeDir: roots.homeDir,
        dataDir: roots.dataDir,
        passphrase,
      });
      const { effectiveContentHash } = inspectLocalBinaryBundle(rawBundle, passphrase);
      if (state.lastContentHash && effectiveContentHash === state.lastContentHash) {
        pendingDirty = false;
        return { ok: true, skipped: true, reason: 'no_local_changes' };
      }
      return await push({ note: `exit-flush:${String(reason || 'shutdown').slice(0, 24)}`, skipNewBinaryUploads: true });
    };

    let timer = null;
    try {
      return await Promise.race([
        runFlush(),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, timedOut: true, reason: 'timeout' }), capMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function stopBackgroundLifecycle() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    while (watchers.length > 0) {
      const w = watchers.pop();
      try {
        w.close();
      } catch {}
    }
  }

  function hasBlockingPendingCold() {
    const p = getPendingColdApplySummary(roots.dataDir);
    return Boolean(p.hasPending && (p.hasColdConfig || p.lockedFileCount > 0 || p.pendingPluginBlobsCount > 0));
  }

  function scheduleDebouncedPush() {
    if (!state.enabled || state.role !== 'primary' || !state.pullFirstCompleted) return;
    if (Date.now() < suppressWatchUntil) return;
    if (hasBlockingPendingCold()) return;
    pendingDirty = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!state.enabled || state.role !== 'primary' || hasBlockingPendingCold()) return;
      if (syncing) {
        scheduleDebouncedPush();
        return;
      }
      void push().catch(() => {});
    }, debounceMs);
    debounceTimer.unref?.();
  }

  function syncBackgroundLifecycle() {
    stopBackgroundLifecycle();
    if (!state.enabled || !isTransportConfigured()) return;

    // Poll remote manifest periodically (auto-pull on secondary)
    pollTimer = setInterval(() => {
      if (!state.enabled || syncing) return;
      if (state.role === 'secondary') {
        void pull({ force: false }).catch(() => {});
      }
    }, state.pollIntervalMs);
    pollTimer.unref?.();

    // Watch hot asset directories on primary with 15s debounce
    if (state.role === 'primary' && state.autoWatch) {
      const watchSpecs = [
        { dir: roots.geminiDir, onlyNames: new Set(['gemini.md']), recursive: false },
        { dir: roots.configDir, onlyNames: new Set(['mcp_config.json', 'config.json']), recursive: false },
        { dir: path.join(roots.configDir, 'rules'), onlyNames: null, recursive: true },
        { dir: path.join(roots.configDir, 'skills'), onlyNames: null, recursive: true },
        { dir: path.join(roots.geminiDir, 'skills'), onlyNames: null, recursive: true },
        { dir: path.join(roots.configDir, 'plugins'), onlyNames: null, recursive: true },
        { dir: roots.dataDir, onlyNames: new Set(['state.json', 'prompt-presets.json']), recursive: false },
      ];
      for (const spec of watchSpecs) {
        if (!fs.existsSync(spec.dir)) continue;
        const onEvent = (_ev, filename) => {
          if (syncing || Date.now() < suppressWatchUntil) return;
          const name = String(filename || '').replace(/\\/g, '/').toLowerCase();
          if (!name || name.endsWith('.tmp') || name.includes('.corrupt.') || name.includes('.sync-bak.') || name.includes('.kupa-blob-')) {
            return;
          }
          if (spec.onlyNames && !spec.onlyNames.has(name)) {
            return;
          }
          scheduleDebouncedPush();
        };
        try {
          const w = fs.watch(spec.dir, { persistent: false, ...(spec.recursive ? { recursive: true } : {}) }, onEvent);
          watchers.push(w);
        } catch {
          if (spec.recursive) {
            try {
              watchers.push(fs.watch(spec.dir, { persistent: false }, onEvent));
            } catch {}
          }
        }
      }
    }
  }

  return {
    getStatus,
    getRoots: () => ({ ...roots }),
    configure,
    startGdriveLogin,
    cancelGdriveLogin,
    logoutGdrive,
    probeLocalDir,
    testConnection,
    listSnapshots,
    push,
    pull,
    rollbackToSnapshot,
    applyPendingCold,
    dismissPendingCold,
    flushBeforeShutdown,
    startIfEnabled: syncBackgroundLifecycle,
    stop: () => {
      stopBackgroundLifecycle();
      if (activeOAuth) {
        try {
          activeOAuth.cancel();
        } catch {}
        activeOAuth = null;
      }
    },
  };
}

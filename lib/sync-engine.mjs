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
  packPluginBlob,
  stagePluginBlobZip,
} from './sync-plugin-blobs.mjs';
import {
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

export function getDefaultSyncConfig() {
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

  function buildTransport() {
    if (typeof transportFactory === 'function') {
      return transportFactory(state);
    }
    if (state.backend === 'gdrive') {
      return createGdriveAppDataTransport({
        clientId: state.gdriveClientId,
        dataDir: roots.dataDir,
        fetchFn,
        credOpts,
      });
    }
    return createLocalFolderTransport({ syncDir: state.localDir });
  }

  function isTransportConfigured() {
    if (state.backend === 'local') return Boolean(state.localDir);
    if (state.backend === 'gdrive') {
      return Boolean(state.gdriveClientId && hasGdriveRefreshToken(roots.dataDir));
    }
    return false;
  }

  function getStatus() {
    const gdriveAuthorized = hasGdriveRefreshToken(roots.dataDir);
    const pendingCold = getPendingColdApplySummary(roots.dataDir);
    return {
      enabled: state.enabled,
      backend: state.backend,
      role: state.role,
      localDir: state.localDir,
      gdriveClientId: state.gdriveClientId,
      gdriveAuthorized,
      oauthPending: Boolean(activeOAuth),
      oauthAuthUrl: activeOAuth?.authUrl || '',
      hasPassphrase: hasRuntimePassphrase(),
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      configured: isTransportConfigured(),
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
    state.lastError = '';
    persistState();
    syncBackgroundLifecycle();
    return getStatus();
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

  function inspectLocalBinaryBundle(bundle, passphrase) {
    const candidates = Array.isArray(bundle.binaryPluginCandidates) ? bundle.binaryPluginCandidates : [];
    const descriptors = [];
    const extraSkipped = [];
    const extraSecrets = {};
    for (const cand of candidates) {
      try {
        const desc = computePluginBlobDescriptor(cand.pluginDir, cand.id, {
          homeDir: roots.homeDir,
          platformTag: CURRENT_PLATFORM_TAG,
        });
        descriptors.push({ ...desc, pluginDir: cand.pluginDir });
        Object.assign(extraSecrets, desc.extractedSecrets || {});
      } catch (err) {
        extraSkipped.push({ id: cand.id, reason: err?.message || cand.reason || '二进制插件指纹计算失败' });
      }
    }

    let nextBundle = bundle;
    let effectiveContentHash = bundle.contentHash;
    if (descriptors.length > 0 || extraSkipped.length > 0) {
      const mergedSecrets = { ...(bundle.extractedSecrets || {}), ...extraSecrets };
      const secretCount = Object.keys(mergedSecrets).length;
      const secretsVault = passphrase && secretCount > 0 ? encryptSecretsVault(mergedSecrets, passphrase) : bundle.secretsVault;
      const secretsHash = secretsVault ? computeDeterministicSecretsFingerprint(mergedSecrets, passphrase) : '';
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
    return { bundle: nextBundle, descriptors, effectiveContentHash };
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
        const { bundle, descriptors } = supportsBlobs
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
            };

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
            };
            totalBlobBytes += entry.zipBytes;
            finalBinaryPlugins.push(entry);
            nextBinaryBlobMap[desc.blobId] = {
              id: desc.id,
              platform: desc.platform,
              zipSha256: entry.zipSha256,
              zipBytes: entry.zipBytes,
            };
            continue;
          }
          if (skipNewBinaryUploads) {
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
            };
            finalBinaryPlugins.push(entry);
            nextBinaryBlobMap[packed.blobId] = {
              id: packed.id,
              platform: packed.platform,
              zipSha256: packed.zipSha256,
              zipBytes: packed.zipBytes,
            };
          } catch (err) {
            bundle.skippedPlugins = [
              ...(bundle.skippedPlugins || []),
              { id: desc.id, reason: err?.message || '二进制插件打包上传失败' },
            ];
          }
        }

        const nextRevision = Number(remoteManifest?.revision || 0) + 1;
        const snapshotId = makeSnapshotId(nextRevision, bundle.contentHash);
        const createdAt = new Date().toISOString();
        const gzBuf = encodeSnapshotArchive(bundle, {
          snapshotId,
          revision: nextRevision,
          createdAt,
          deviceId: state.deviceId,
          deviceName: state.deviceName,
          binaryPlugins: finalBinaryPlugins,
        });

        await transport.writeSnapshot(snapshotId, gzBuf);

        const prevSnapshots = Array.isArray(remoteManifest?.snapshots) ? remoteManifest.snapshots : [];
        const nextSnapshots = [
          {
            snapshotId,
            revision: nextRevision,
            createdAt,
            deviceId: state.deviceId,
            deviceName: state.deviceName,
            contentHash: bundle.contentHash,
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
          contentHash: bundle.contentHash,
          hasSecrets: bundle.hasSecrets,
          ...(Object.keys(nextBinaryBlobMap).length > 0 ? { binaryBlobs: nextBinaryBlobMap } : {}),
          snapshots: nextSnapshots,
        };
        await transport.writeManifest(nextManifest);

        // Best-effort prune snapshots beyond latest 20 & prune obsolete plugin blobs
        await transport.pruneSnapshots(nextSnapshots.map((s) => s.snapshotId)).catch(() => {});
        if (typeof transport.pruneBlobs === 'function') {
          await transport.pruneBlobs(Object.keys(nextBinaryBlobMap)).catch(() => {});
        }

        const now = Date.now();
        pendingDirty = false;
        state.pullFirstCompleted = true;
        state.lastRevision = nextRevision;
        state.lastSnapshotId = snapshotId;
        state.lastContentHash = bundle.contentHash;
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
    if (incomingBinaryPlugins.length > 0 && transport && typeof transport.readBlob === 'function') {
      const pluginsRoot = path.join(roots.configDir, 'plugins');
      for (const bp of incomingBinaryPlugins) {
        if (!bp || !bp.id || !bp.blobId) continue;
        if (bp.platform && bp.platform !== CURRENT_PLATFORM_TAG) continue;
        const targetDir = path.join(pluginsRoot, bp.id);
        let upToDate = false;
        if (fs.existsSync(targetDir)) {
          try {
            const localFp = computePluginBlobDescriptor(targetDir, bp.id, {
              homeDir: roots.homeDir,
              platformTag: CURRENT_PLATFORM_TAG,
            });
            if (localFp.contentSha256 === bp.contentSha256) {
              upToDate = true;
            }
          } catch {}
        }
        if (upToDate) continue;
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
          } else if (applyRes.locked) {
            stagePluginBlobZip(roots.dataDir, bp.blobId, zipBuf);
            deferredPluginBlobs.push({
              id: bp.id,
              blobId: bp.blobId,
              zipSha256: bp.zipSha256 || sha256Hex(zipBuf),
              platform: bp.platform || CURRENT_PLATFORM_TAG,
            });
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
    pendingDirty = false;
    state.pullFirstCompleted = true;
    if (preserveRevision === null) {
      state.lastRevision = Number(snapshot.revision || state.lastRevision);
    } else {
      state.lastRevision = preserveRevision;
    }
    state.lastSnapshotId = snapshot.snapshotId || state.lastSnapshotId;
    state.lastContentHash = snapshot.contentHash || '';
    state.lastFileIndex = snapshot.fileIndex || {};
    state.lastSyncAt = now;
    state.lastPullAt = now;
    state.lastError = binaryPluginErrors.length > 0 ? `部分二进制插件同步失败: ${binaryPluginErrors.map((e) => `${e.id}(${e.error})`).join('；')}` : '';
    state.lastSkippedPlugins = Array.isArray(snapshot.skippedPlugins) ? snapshot.skippedPlugins : [];
    state.lastBinaryPlugins = incomingBinaryPlugins
      .filter((b) => !b.platform || b.platform === CURRENT_PLATFORM_TAG)
      .map((b) => ({ id: b.id, platform: b.platform, blobId: b.blobId, zipBytes: Number(b.zipBytes || 0) }));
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

  function scheduleDebouncedPush() {
    if (!state.enabled || state.role !== 'primary' || !state.pullFirstCompleted) return;
    pendingDirty = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!state.enabled || state.role !== 'primary' || syncing) return;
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
        { dir: roots.geminiDir, onlyNames: new Set(['gemini.md']) },
        { dir: roots.configDir, onlyNames: new Set(['mcp_config.json']) },
        { dir: path.join(roots.configDir, 'rules'), onlyNames: null },
        { dir: path.join(roots.configDir, 'skills'), onlyNames: null },
        { dir: path.join(roots.geminiDir, 'skills'), onlyNames: null },
        { dir: roots.dataDir, onlyNames: new Set(['state.json', 'prompt-presets.json']) },
      ];
      for (const spec of watchSpecs) {
        if (!fs.existsSync(spec.dir)) continue;
        try {
          const w = fs.watch(spec.dir, { persistent: false }, (_ev, filename) => {
            const name = String(filename || '').toLowerCase();
            if (!name || name.endsWith('.tmp') || name.includes('.corrupt.') || name.includes('.sync-bak.')) {
              return;
            }
            if (spec.onlyNames && !spec.onlyNames.has(name)) {
              return;
            }
            scheduleDebouncedPush();
          });
          watchers.push(w);
        } catch {
          // Ignore unsupported platform watch directory
        }
      }
    }
  }

  return {
    getStatus,
    getRoots: () => ({ ...roots }),
    configure,
    startGdriveLogin,
    logoutGdrive,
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
    _computeDigest: sha256Hex,
  };
}

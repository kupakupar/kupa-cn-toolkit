/**
 * Kupa CN Toolkit — Local Sync Folder Transport (`lib/sync-transport-local.mjs`).
 *
 * Zero-OAuth, day-one-ready backend targeting any local cloud-synced folder
 * (Google Drive for Desktop, OneDrive, iCloud Drive, Syncthing, Dropbox, NAS).
 * Stores `manifest.json` + up to 20 gzipped snapshots under `<syncDir>/kupa-cn-sync/`.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { atomicWriteFileSync, atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');

export const MAX_REMOTE_SNAPSHOTS = 20;
const SNAPSHOT_ID_RE = /^[A-Za-z0-9._-]{4,80}$/;

function assertValidSnapshotId(snapshotId) {
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error(`无效的快照标识: ${snapshotId}`);
  }
}

export function createLocalFolderTransport({ syncDir = '' } = {}) {
  const baseDir = String(syncDir || '').trim();
  if (!baseDir) {
    throw new Error('请先配置本地云盘同步目录路径');
  }
  const rootDir = path.join(path.resolve(baseDir), 'kupa-cn-sync');
  const snapshotsDir = path.join(rootDir, 'snapshots');
  const manifestFile = path.join(rootDir, 'manifest.json');

  function ensureLayout() {
    fs.mkdirSync(snapshotsDir, { recursive: true });
  }

  function snapshotPath(snapshotId) {
    assertValidSnapshotId(snapshotId);
    return path.join(snapshotsDir, `${snapshotId}.json.gz`);
  }

  return {
    kind: 'local',
    rootDir,

    async testConnection() {
      ensureLayout();
      const probeFile = path.join(rootDir, `.kupa-probe-${process.pid}-${Date.now()}.tmp`);
      try {
        fs.writeFileSync(probeFile, 'ok', 'utf8');
        fs.unlinkSync(probeFile);
      } catch (err) {
        try {
          if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
        } catch {}
        throw new Error(`本地同步目录不可写: ${err?.message || rootDir}`);
      }
      const manifest = await this.readManifest();
      return {
        ok: true,
        kind: 'local',
        location: rootDir,
        revision: manifest?.revision || 0,
        snapshotCount: Array.isArray(manifest?.snapshots) ? manifest.snapshots.length : 0,
      };
    },

    async readManifest() {
      if (!fs.existsSync(manifestFile)) return null;
      const res = readJsonSafeSync(manifestFile, { fallback: null });
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        throw new Error('远端同步清单 manifest.json 损坏或无法读取');
      }
      return res.data;
    },

    async writeManifest(manifest) {
      ensureLayout();
      atomicWriteJsonSync(manifestFile, manifest);
      return manifest;
    },

    async readSnapshot(snapshotId) {
      const fp = snapshotPath(snapshotId);
      if (!fs.existsSync(fp)) {
        throw new Error(`未找到历史快照文件: ${snapshotId}`);
      }
      return fs.readFileSync(fp);
    },

    async writeSnapshot(snapshotId, gzBuf) {
      ensureLayout();
      const fp = snapshotPath(snapshotId);
      atomicWriteFileSync(fp, gzBuf);
      return { snapshotId, bytes: gzBuf.length };
    },

    async deleteSnapshot(snapshotId) {
      const fp = snapshotPath(snapshotId);
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {}
    },

    async pruneSnapshots(keepIds = []) {
      if (!fs.existsSync(snapshotsDir)) return 0;
      const keep = new Set(keepIds);
      let removed = 0;
      for (const name of fs.readdirSync(snapshotsDir)) {
        if (!name.endsWith('.json.gz')) continue;
        const id = name.slice(0, -'.json.gz'.length);
        if (keep.has(id)) continue;
        try {
          fs.unlinkSync(path.join(snapshotsDir, name));
          removed += 1;
        } catch {}
      }
      return removed;
    },
  };
}

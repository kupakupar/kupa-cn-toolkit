/**
 * Kupa CN Toolkit — Content-Addressed Binary Plugin Blob Sync (`lib/sync-plugin-blobs.mjs`).
 *
 * Syncs self-contained native binary / `node_modules` custom plugins (e.g. `agyrs`, `phantom-win`)
 * as independent content-addressed ZIP blobs (`<id>-<platform>-<sha16>.zip`) outside the 20-gen
 * text snapshot archive:
 * - Zero external npm dependencies (pure Node `node:zlib` STORE/DEFLATE ZIP codec + CRC32 + SHA-256).
 * - Deduplicated by content SHA-256: unchanged binary plugins upload/download 0 bytes on daily sync.
 * - Platform-tagged (`win32-x64`, `darwin-arm64`, etc.) so binaries never cross-contaminate OS/arch.
 * - Normalizes `${HOME}` & strips secrets in plugin `mcp_config.json` on pack; expands & hydrates on unpack.
 * - Excludes debug symbols & transient files (`.pdb`, `.bak`, `.log`, `.tmp`, `.git`, `target/`).
 * - Atomic hot install for new plugins; graceful fallback to cold-apply staging when Windows locks `.exe`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  extractSecretsFromMcpConfig,
  hydrateSecretsIntoMcpConfig,
  sha256Hex,
} from './sync-crypto.mjs';
import {
  expandHomePathsInObject,
  normalizeHomePathsInObject,
} from './sync-manifest.mjs';

const require = createRequire(import.meta.url);
const { atomicWriteFileSync, readJsonSafeSync, sleepSyncMs } = require('./atomic-fs.cjs');

export const CURRENT_PLATFORM_TAG = `${process.platform}-${process.arch}`;
export const MAX_SINGLE_BLOB_BYTES = 120 * 1024 * 1024; // 120 MiB compressed ZIP cap per plugin
export const MAX_TOTAL_BLOBS_BYTES = 350 * 1024 * 1024; // 350 MiB total binary blob budget
export const MAX_BLOB_UNCOMPRESSED_BYTES = 300 * 1024 * 1024; // Zip-bomb safety cap per plugin
export const MAX_BLOB_ENTRIES = 8000;

const BLOB_ID_RE = /^[A-Za-z0-9._-]{6,120}$/;
const BLOB_SKIP_DIRS = new Set([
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
const BLOB_SKIP_EXTS = new Set(['.pdb', '.bak', '.log', '.tmp', '.part']);
const BLOB_SKIP_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

export function isValidBlobId(blobId) {
  return typeof blobId === 'string' && BLOB_ID_RE.test(blobId) && !blobId.includes('..');
}

export function isValidPluginDirName(name) {
  return (
    typeof name === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) &&
    name !== 'prompt-injector' &&
    !name.includes('..')
  );
}

function shouldSkipBlobEntry(name, isDir) {
  const lower = String(name || '').toLowerCase();
  if (!lower) return true;
  if (isDir) return BLOB_SKIP_DIRS.has(lower);
  if (BLOB_SKIP_NAMES.has(lower)) return true;
  if (/\.corrupt\.\d+/i.test(lower) || /\.sync-bak\.\d+/i.test(lower) || /\.conflict\./i.test(lower)) {
    return true;
  }
  return BLOB_SKIP_EXTS.has(path.extname(lower));
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dep Pure-Node ZIP Codec (CRC32 + STORE/DEFLATE + Zip-Slip Guard)
// ---------------------------------------------------------------------------
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, mode } of entries) {
    const cleanName = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName || cleanName.includes('..') || cleanName.includes('\0')) {
      throw new Error(`非法 ZIP 内部路径: ${name}`);
    }
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const compressed = deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const sum = crc32(raw);
    const unixPerm = typeof mode === 'number' && mode > 0 ? (mode & 0o777) : 0o644;
    const externalAttrs = ((0o100000 | unixPerm) << 16) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(externalAttrs, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function isSafeZipRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 320) return false;
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  return !parts.some((p) => !p || p === '.' || p === '..');
}

export function extractZipBuffer(zipBuf, { maxBytes = MAX_BLOB_UNCOMPRESSED_BYTES, maxEntries = MAX_BLOB_ENTRIES } = {}) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('插件压缩包损坏或过短');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('插件压缩包缺少 EOCD 尾部签名');

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > maxEntries) {
    throw new Error(`插件压缩包条目过多 (${totalEntries} > ${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('插件压缩包中央目录越界');
  }

  const out = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('插件压缩包中央目录签名损坏');
    }
    const versionMadeBy = zipBuf.readUInt16LE(cursor + 4);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const externalAttrs = zipBuf.readUInt32LE(cursor + 38);
    const localOff = zipBuf.readUInt32LE(cursor + 42);
    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const unixType = (versionMadeBy >> 8) === 3 ? (externalAttrs >>> 16) & 0o170000 : 0;
    if (unixType === 0o120000) {
      throw new Error(`插件压缩包拒绝符号链接条目: ${rawName}`);
    }
    const unixMode = (versionMadeBy >> 8) === 3 ? (externalAttrs >>> 16) & 0o777 : 0;

    if (rawName.endsWith('/')) continue;
    if (!isSafeZipRelPath(rawName)) {
      throw new Error(`插件压缩包包含非法路径 (Zip-Slip 拦截): ${rawName}`);
    }
    if (localOff + 30 > zipBuf.length || zipBuf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`插件压缩包本地头损坏: ${rawName}`);
    }
    const lNameLen = zipBuf.readUInt16LE(localOff + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      throw new Error(`插件压缩包数据越界: ${rawName}`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > maxBytes) {
      throw new Error(`插件解压后体积超限 (> ${Math.round(maxBytes / 1048576)} MiB)`);
    }

    const slice = zipBuf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(slice);
    } else if (method === 8) {
      data = inflateRawSync(slice, { maxOutputLength: Math.max(uncompSize + 64, 1024) });
    } else {
      throw new Error(`插件压缩包使用了不支持的压缩方式 (${method}): ${rawName}`);
    }
    if (data.length !== uncompSize || crc32(data) !== expectedCrc) {
      throw new Error(`插件压缩包 CRC32 校验失败: ${rawName}`);
    }
    out.push({ name: rawName, data, ...(unixMode ? { mode: unixMode } : {}) });
  }
  return out;
}

export function detectPluginRuntimeHint(entries = []) {
  let hasSelfContainedClr = false;
  let dotnetFramework = '';
  for (const e of entries) {
    const base = path.basename(String(e?.name || '')).toLowerCase();
    if (base === 'coreclr.dll' || base === 'libcoreclr.so' || base === 'libcoreclr.dylib') {
      hasSelfContainedClr = true;
    } else if (!dotnetFramework && base.endsWith('.runtimeconfig.json')) {
      try {
        const cfg = JSON.parse(Buffer.from(e.data).toString('utf8'));
        const fw = cfg?.runtimeOptions?.framework || cfg?.runtimeOptions?.frameworks?.[0];
        if (fw && typeof fw.name === 'string' && /Microsoft\.(?:NETCore|WindowsDesktop)\.App/i.test(fw.name)) {
          const ver = String(fw.version || '').split('.').slice(0, 2).join('.');
          dotnetFramework = ver ? `.NET ${ver}` : '.NET';
        }
      } catch {}
    }
  }
  if (dotnetFramework && !hasSelfContainedClr) {
    return `依赖 ${dotnetFramework} 运行时`;
  }
  return '';
}

export function pluginMcpHasSecretPlaceholder(pluginDir) {
  if (!pluginDir) return false;
  const mcpPath = path.join(path.resolve(pluginDir), 'mcp_config.json');
  if (!fs.existsSync(mcpPath)) return false;
  try {
    return /\$\{KUPA_SECRET:[^}]+\}/.test(fs.readFileSync(mcpPath, 'utf8'));
  } catch {
    return false;
  }
}

export function extractHydratedPluginMcpFromZip(pluginName, zipBuf, homeDir = os.homedir(), decryptedSecrets = null) {
  const entries = extractZipBuffer(zipBuf);
  const mcpEntry = entries.find((e) => e.name === 'mcp_config.json');
  if (!mcpEntry) return '';
  const rawText = mcpEntry.data.toString('utf8');
  if (!/\$\{KUPA_SECRET:[^}]+\}/.test(rawText)) return '';
  const hydratedBuf = hydratePluginMcpEntry(pluginName, mcpEntry.data, homeDir, decryptedSecrets);
  const hydratedText = hydratedBuf.toString('utf8');
  return hydratedText !== rawText ? hydratedText : '';
}

// ---------------------------------------------------------------------------
// Plugin Directory Fingerprinting, Packing & Extraction with ${HOME} Rewrite
// ---------------------------------------------------------------------------
function collectPluginBlobEntries(pluginDir, pluginName, homeDir = os.homedir()) {
  const entries = [];
  const extractedSecrets = {};
  let rawBytes = 0;

  const walk = (absDir, relBase) => {
    let items;
    try {
      items = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of items) {
      if (ent.isSymbolicLink()) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        if (shouldSkipBlobEntry(ent.name, true)) continue;
        walk(full, rel);
      } else if (ent.isFile()) {
        if (shouldSkipBlobEntry(ent.name, false)) continue;
        if (!isSafeZipRelPath(rel)) continue;
        let data;
        if (rel === 'mcp_config.json') {
          const parsed = readJsonSafeSync(full, { fallback: null }).data;
          if (parsed && typeof parsed === 'object') {
            const normalized = normalizeHomePathsInObject(parsed, homeDir);
            const { sanitized, secrets } = extractSecretsFromMcpConfig(normalized);
            for (const [k, v] of Object.entries(secrets)) {
              extractedSecrets[`plugin.${pluginName}.${k}`] = v;
            }
            data = Buffer.from(JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
          } else {
            data = fs.readFileSync(full);
          }
        } else {
          data = fs.readFileSync(full);
        }
        rawBytes += data.length;
        if (rawBytes > MAX_BLOB_UNCOMPRESSED_BYTES) {
          throw new Error(`插件 ${pluginName} 体积超过 ${Math.round(MAX_BLOB_UNCOMPRESSED_BYTES / 1048576)} MiB 上限`);
        }
        let fileMode = 0o644;
        try {
          const st = fs.statSync(full);
          if ((st.mode & 0o111) !== 0) fileMode = 0o755;
        } catch {}
        entries.push({ name: rel, data, mode: fileMode });
        if (entries.length > MAX_BLOB_ENTRIES) {
          throw new Error(`插件 ${pluginName} 文件数超过 ${MAX_BLOB_ENTRIES} 上限`);
        }
      }
    }
  };

  walk(path.resolve(pluginDir), '');
  return { entries, rawBytes, extractedSecrets };
}

export function computePluginBlobDescriptor(
  pluginDir,
  pluginName,
  { homeDir = os.homedir(), platformTag = CURRENT_PLATFORM_TAG } = {}
) {
  if (!isValidPluginDirName(pluginName)) {
    throw new Error(`非法插件目录名: ${pluginName}`);
  }
  const { entries, rawBytes, extractedSecrets } = collectPluginBlobEntries(pluginDir, pluginName, homeDir);
  const h = crypto.createHash('sha256');
  for (const e of entries) {
    h.update(`${e.name}\0${e.data.length}\0`, 'utf8');
    h.update(e.data);
  }
  const contentSha256 = h.digest('hex');
  const blobId = `${pluginName}-${platformTag}-${contentSha256.slice(0, 16)}`;
  const runtimeHint = detectPluginRuntimeHint(entries);
  return {
    id: pluginName,
    platform: platformTag,
    blobId,
    contentSha256,
    fileCount: entries.length,
    rawBytes,
    extractedSecrets,
    ...(runtimeHint ? { runtimeHint } : {}),
  };
}

export function packPluginBlob(
  pluginDir,
  pluginName,
  { homeDir = os.homedir(), platformTag = CURRENT_PLATFORM_TAG } = {}
) {
  if (!isValidPluginDirName(pluginName)) {
    throw new Error(`非法插件目录名: ${pluginName}`);
  }
  const { entries, rawBytes, extractedSecrets } = collectPluginBlobEntries(pluginDir, pluginName, homeDir);
  const h = crypto.createHash('sha256');
  for (const e of entries) {
    h.update(`${e.name}\0${e.data.length}\0`, 'utf8');
    h.update(e.data);
  }
  const contentSha256 = h.digest('hex');
  const blobId = `${pluginName}-${platformTag}-${contentSha256.slice(0, 16)}`;
  const runtimeHint = detectPluginRuntimeHint(entries);
  const zipBuf = buildZipBuffer(entries);
  if (zipBuf.length > MAX_SINGLE_BLOB_BYTES) {
    throw new Error(
      `插件 ${pluginName} 压缩后 ${(zipBuf.length / 1048576).toFixed(1)} MiB 超过单包 ${Math.round(MAX_SINGLE_BLOB_BYTES / 1048576)} MiB 上限`
    );
  }
  const zipSha256 = sha256Hex(zipBuf);
  return {
    id: pluginName,
    platform: platformTag,
    blobId,
    contentSha256,
    zipSha256,
    zipBytes: zipBuf.length,
    fileCount: entries.length,
    rawBytes,
    zipBuf,
    extractedSecrets,
    ...(runtimeHint ? { runtimeHint } : {}),
  };
}

function hydratePluginMcpEntry(pluginName, rawBuf, homeDir, decryptedSecrets) {
  try {
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    const expanded = expandHomePathsInObject(parsed, homeDir);
    let hydrated = expanded;
    if (decryptedSecrets && typeof decryptedSecrets === 'object') {
      const prefix = `plugin.${pluginName}.`;
      const scoped = {};
      for (const [k, v] of Object.entries(decryptedSecrets)) {
        if (k.startsWith(prefix)) scoped[k.slice(prefix.length)] = v;
      }
      if (Object.keys(scoped).length > 0) {
        hydrated = hydrateSecretsIntoMcpConfig(expanded, scoped);
      }
    }
    return Buffer.from(JSON.stringify(hydrated, null, 2) + '\n', 'utf8');
  } catch {
    return rawBuf;
  }
}

export function getStagedPluginBlobPath(dataDir, blobId) {
  if (!isValidBlobId(blobId)) throw new Error(`非法 Blob ID: ${blobId}`);
  return path.join(path.resolve(dataDir), 'sync-staging', 'plugin-blobs', `${blobId}.zip`);
}

export function stagePluginBlobZip(dataDir, blobId, zipBuf) {
  const fp = getStagedPluginBlobPath(dataDir, blobId);
  atomicWriteFileSync(fp, zipBuf, { encoding: null, privateMode: true, retries: 4 });
  return fp;
}

export function removeStagedPluginBlobZip(dataDir, blobId) {
  try {
    const fp = getStagedPluginBlobPath(dataDir, blobId);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch {}
}

export function clearAllStagedPluginBlobZips(dataDir, keepBlobIds = []) {
  if (!dataDir) return 0;
  const dir = path.join(path.resolve(dataDir), 'sync-staging', 'plugin-blobs');
  if (!fs.existsSync(dir)) return 0;
  const keepNames = new Set((Array.isArray(keepBlobIds) ? keepBlobIds : []).map((id) => `${id}.zip`));
  let removed = 0;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.zip')) continue;
      if (keepNames.has(ent.name)) continue;
      try {
        fs.unlinkSync(path.join(dir, ent.name));
        removed += 1;
      } catch {}
    }
  } catch {}
  return removed;
}

function isWindowsLockError(err) {
  const code = String(err?.code || '');
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

function renameDirWithRetry(src, dst, { delaysMs = [150, 250, 400, 600, 800, 1000, 1200, 1500], renameFn = fs.renameSync, sleepFn = sleepSyncMs } = {}) {
  let lastErr = null;
  for (let i = 0; i <= delaysMs.length; i++) {
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!isWindowsLockError(err) || i === delaysMs.length) {
        throw err;
      }
      sleepFn(delaysMs[i]);
    }
  }
  throw lastErr;
}

/**
 * Verifies ZIP SHA-256, extracts to an isolated staging directory under `<configDir>/plugins/`,
 * expands `${HOME}` & hydrates secrets in `mcp_config.json`, and atomically swaps into
 * `<configDir>/plugins/<pluginId>`.
 *
 * Returns `{ ok: true, applied: true, locked: false, fileCount }` on live success,
 * or `{ ok: false, applied: false, locked: true, error }` if Windows/AV holds file locks (caller stages for cold apply).
 */
export function applyPluginBlobArchive({
  pluginId,
  zipBuf,
  expectedZipSha256 = '',
  configDir,
  homeDir = os.homedir(),
  decryptedSecrets = null,
  renameFn = fs.renameSync,
  sleepFn = sleepSyncMs,
} = {}) {
  if (!isValidPluginDirName(pluginId)) {
    throw new Error(`非法插件名称: ${pluginId}`);
  }
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length === 0) {
    throw new Error(`插件压缩包为空: ${pluginId}`);
  }
  if (expectedZipSha256 && sha256Hex(zipBuf) !== expectedZipSha256) {
    throw new Error(`插件压缩包 SHA-256 校验失败: ${pluginId}`);
  }

  const entries = extractZipBuffer(zipBuf);
  const pluginsRoot = path.join(path.resolve(configDir), 'plugins');
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stageDir = path.join(pluginsRoot, `.kupa-blob-stage-${pluginId}-${suffix}`);
  const backupDir = path.join(pluginsRoot, `.kupa-blob-prev-${pluginId}-${suffix}`);
  const targetDir = path.join(pluginsRoot, pluginId);

  try {
    fs.mkdirSync(stageDir, { recursive: true });
    for (const entry of entries) {
      const absOut = path.join(stageDir, ...entry.name.split('/'));
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      const data =
        entry.name === 'mcp_config.json'
          ? hydratePluginMcpEntry(pluginId, entry.data, homeDir, decryptedSecrets)
          : entry.data;
      fs.writeFileSync(absOut, data);
      if (process.platform !== 'win32' && typeof entry.mode === 'number' && (entry.mode & 0o111) !== 0) {
        try {
          fs.chmodSync(absOut, entry.mode & 0o777);
        } catch {}
      }
    }

    const hadExisting = fs.existsSync(targetDir);
    if (hadExisting) {
      try {
        // 运行中的 .exe 占用时快速回退到冷态重启暂存，不必长时间空等
        renameDirWithRetry(targetDir, backupDir, { delaysMs: [80, 150, 250], renameFn, sleepFn });
      } catch (err) {
        if (isWindowsLockError(err)) {
          try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
          return { ok: false, applied: false, locked: true, error: err?.message || String(err?.code || 'EPERM') };
        }
        throw err;
      }
    }

    try {
      // 新解压的 .exe 常被 Windows Defender 实时扫描短时加锁（EPERM），指数退避重试覆盖扫描窗口
      renameDirWithRetry(stageDir, targetDir, {
        delaysMs: [150, 250, 400, 600, 800, 1000, 1200, 1500],
        renameFn,
        sleepFn,
      });
    } catch (err) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
        try {
          renameDirWithRetry(backupDir, targetDir, { delaysMs: [100, 200, 400], renameFn, sleepFn });
        } catch {}
      }
      if (isWindowsLockError(err)) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
        return { ok: false, applied: false, locked: true, error: err?.message || String(err?.code || 'EPERM') };
      }
      throw err;
    }

    if (hadExisting && fs.existsSync(backupDir)) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {}
    }

    return { ok: true, applied: true, locked: false, fileCount: entries.length };
  } catch (err) {
    try {
      if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

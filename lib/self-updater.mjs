/**
 * Kupa CN Toolkit — Open-Source GitHub Releases Self-Updater (Zero Dependencies).
 *
 * Security invariants:
 *   1. Strict HTTPS-only + GitHub allowlist verified on EVERY redirect hop (max 5 hops).
 *   2. Exact SHA-256 + byte-size verification BEFORE extracting or touching plugin files.
 *   3. Pure-Node ZIP extraction (`node:zlib`) with CRC-32 check, ZipSlip / symlink /
 *      entry-count / uncompressed-size bomb guards (zero shell execution).
 *   4. Verified staging (`plugin.json` version matches manifest) + atomic backup &
 *      full rollback on any copy failure; user data in `plugin-data` is never touched.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const { getPluginVersion } = require('./runtime-config.cjs');

const DEFAULT_REPO_SLUG = 'kupakupar/kupa-cn-toolkit';
const DEFAULT_MANIFEST_URL = `https://github.com/${DEFAULT_REPO_SLUG}/releases/latest/download/manifest.json`;
const DEFAULT_RELEASE_PAGE_BASE = `https://github.com/${DEFAULT_REPO_SLUG}/releases/tag/`;
const DEFAULT_CHECK_TTL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_MANIFEST_TIMEOUT_MS = 10_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 45_000;
const MAX_REDIRECTS = 5;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 80 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 600;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const DEFAULT_ALLOWED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'raw.githubusercontent.com',
]);

// ---------------------------------------------------------------------------
// Semver helpers
// ---------------------------------------------------------------------------
export function parseSemver(raw) {
  const m = String(raw || '').trim().match(SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
    normalized: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}`,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// URL & Manifest validation
// ---------------------------------------------------------------------------
export function validateTrustedUrl(
  rawUrl,
  {
    repoSlug = DEFAULT_REPO_SLUG,
    allowedHosts = DEFAULT_ALLOWED_HOSTS,
    allowHttpLoopback = false,
  } = {}
) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('下载地址格式无效');
  }
  if (parsed.username || parsed.password) {
    throw new Error('拒绝携带认证凭据的下载地址');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (parsed.protocol === 'http:') {
    if (!allowHttpLoopback || !isLoopback) {
      throw new Error(`拒绝非 HTTPS 下载来源：${parsed.origin}`);
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error(`拒绝不支持的协议：${parsed.protocol}`);
  }
  if (!allowedHosts.has(host) && !(allowHttpLoopback && isLoopback)) {
    throw new Error(`拒绝非官方白名单域名：${host}`);
  }
  if (host === 'github.com') {
    const expectedPrefix = `/${String(repoSlug || DEFAULT_REPO_SLUG).toLowerCase()}/releases/`;
    if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
      throw new Error(`拒绝非本仓库 Release 路径：${parsed.pathname}`);
    }
  }
  if (host === 'raw.githubusercontent.com') {
    const expectedPrefix = `/${String(repoSlug || DEFAULT_REPO_SLUG).toLowerCase()}/`;
    if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
      throw new Error(`拒绝非本仓库 Raw 路径：${parsed.pathname}`);
    }
  }
  return parsed.toString();
}

export function validateReleaseManifest(raw, opts = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('更新清单格式无效');
  }
  const ver = parseSemver(raw.version);
  if (!ver) {
    throw new Error('更新清单缺少有效版本号');
  }
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error('更新清单缺少有效 SHA-256 校验值');
  }
  const downloadUrl = validateTrustedUrl(raw.downloadUrl, opts);
  let size = 0;
  if (raw.size !== undefined && raw.size !== null) {
    const n = Number(raw.size);
    if (!Number.isInteger(n) || n <= 0 || n > MAX_ZIP_BYTES) {
      throw new Error('更新包声明体积超出安全上限');
    }
    size = n;
  }
  const tag = typeof raw.tag === 'string' && /^v?[0-9A-Za-z._-]{1,40}$/.test(raw.tag.trim())
    ? raw.tag.trim()
    : `v${ver.normalized}`;
  const changelog = typeof raw.changelog === 'string'
    ? raw.changelog.replace(/\r/g, '').trim().slice(0, 800)
    : '';
  const publishedAt = typeof raw.publishedAt === 'string' ? raw.publishedAt.trim().slice(0, 64) : '';
  const repoSlug = opts.repoSlug || DEFAULT_REPO_SLUG;
  return {
    version: ver.normalized,
    tag,
    downloadUrl,
    sha256,
    size,
    changelog,
    publishedAt,
    releaseUrl: `https://github.com/${repoSlug}/releases/tag/${tag}`,
  };
}

// ---------------------------------------------------------------------------
// Pure-Node ZIP Extractor (CRC-32 + ZipSlip + Symlink + Bomb Protection)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function extractZipSafe(zipBuffer, destDir, { maxEntries = MAX_ZIP_ENTRIES, maxBytes = MAX_EXTRACTED_BYTES } = {}) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error('更新包文件损坏（长度不足）');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('更新包格式无效（未找到 ZIP 中央目录）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0 || totalEntries > maxEntries) {
    throw new Error(`更新包条目数异常（${totalEntries}）`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('更新包中央目录偏移越界');
  }

  const destRoot = resolve(destDir);
  mkdirSync(destRoot, { recursive: true });
  const destPrefix = destRoot.endsWith(sep) ? destRoot : destRoot + sep;
  const isWin = process.platform === 'win32';
  const normCmp = (p) => (isWin ? p.toLowerCase() : p);
  const destRootCmp = normCmp(destRoot);
  const destPrefixCmp = normCmp(destPrefix);
  const isForbiddenZipEntry = (segs) => {
    if (!Array.isArray(segs) || segs.length === 0) return false;
    const normSegs = segs.map((s) => s.toLowerCase());
    const top = normSegs[0];
    const joined = normSegs.join('/');
    if (top === 'scripts' || top === '.git' || top === 'node_modules') return true;
    if (normSegs.includes('.git') || normSegs.includes('node_modules')) return true;
    return (
      joined === 'rules/agents.md' ||
      joined === 'agents/kupadesk.md' ||
      joined.endsWith('.pem') ||
      joined.endsWith('.key')
    );
  };

  let ptr = cdOffset;
  let totalWritten = 0;
  const extractedFiles = [];

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('更新包中央目录记录损坏');
    }
    const versionMadeBy = buf.readUInt16LE(ptr + 4);
    const method = buf.readUInt16LE(ptr + 10);
    const expectedCrc = buf.readUInt32LE(ptr + 16);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const extAttrs = buf.readUInt32LE(ptr + 38);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const nameEnd = ptr + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > buf.length) {
      throw new Error('更新包文件名字段越界');
    }
    const rawName = buf.subarray(ptr + 46, nameEnd).toString('utf8');
    ptr = nameEnd + extraLen + commentLen;

    // Reject symlinks (Unix mode S_IFLNK = 0o120000)
    if ((versionMadeBy >> 8) === 3) {
      const unixMode = (extAttrs >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new Error(`更新包包含不安全的符号链接条目：${rawName}`);
      }
    }

    // Strict ZipSlip guard
    if (!rawName || rawName.includes('\0')) {
      throw new Error('更新包包含非法空路径或 NUL 字符');
    }
    const normalizedRel = rawName.replace(/\\/g, '/');
    if (normalizedRel.startsWith('/') || /^[A-Za-z]:/.test(normalizedRel)) {
      throw new Error(`更新包包含非法绝对路径：${rawName}`);
    }
    const segments = normalizedRel.split('/').filter(Boolean);
    if (segments.some((seg) => seg === '..' || seg === '.')) {
      throw new Error(`更新包包含不安全的路径穿越条目：${rawName}`);
    }
    if (segments.some((seg) => seg.includes(':') || /[. ]$/.test(seg))) {
      throw new Error(`更新包包含不安全的路径条目：${rawName}`);
    }
    if (isForbiddenZipEntry(segments)) {
      throw new Error(`更新包包含禁止条目：${rawName}`);
    }
    if (normalizedRel.endsWith('/')) {
      if (segments.length > 0) {
        const dirTarget = resolve(destRoot, ...segments);
        const dirCmp = normCmp(dirTarget);
        if (dirCmp !== destRootCmp && !dirCmp.startsWith(destPrefixCmp)) {
          throw new Error(`更新目录越界：${rawName}`);
        }
        mkdirSync(dirTarget, { recursive: true });
      }
      continue;
    }

    const targetPath = resolve(destRoot, ...segments);
    if (!normCmp(targetPath).startsWith(destPrefixCmp)) {
      throw new Error(`更新文件路径越界：${rawName}`);
    }

    // Read local file header to find exact payload offset
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`更新包本地文件头损坏：${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`更新包文件数据越界：${rawName}`);
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(compSlice);
    } else if (method === 8) {
      if (uncompSize > maxBytes) {
        throw new Error(`更新包单文件体积超过上限：${rawName}`);
      }
      content = inflateRawSync(compSlice, { maxOutputLength: Math.max(1, maxBytes - totalWritten) });
    } else {
      throw new Error(`更新包使用了不支持的压缩方式 (${method})：${rawName}`);
    }

    if (content.length !== uncompSize) {
      throw new Error(`更新包解压长度校验失败：${rawName}`);
    }
    if (crc32(content) !== expectedCrc) {
      throw new Error(`更新包 CRC-32 校验失败：${rawName}`);
    }

    totalWritten += content.length;
    if (totalWritten > maxBytes) {
      throw new Error('更新包总解压体积超出安全上限');
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content);
    extractedFiles.push(segments.join('/'));
  }

  return { fileCount: extractedFiles.length, totalBytes: totalWritten, files: extractedFiles };
}

// ---------------------------------------------------------------------------
// Secure Fetch with Per-Hop Allowlist Check + Byte Cap
// ---------------------------------------------------------------------------
async function fetchWithAllowlist(url, { fetchFn, timeoutMs, maxBytes, urlOpts, accept = '*/*' }) {
  let currentUrl = validateTrustedUrl(url, urlOpts);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: accept,
          'User-Agent': 'Kupa-CN-Toolkit-Updater',
          'Cache-Control': 'no-cache',
        },
        ...(controller ? { signal: controller.signal } : {}),
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location') || '';
        if (!loc) throw new Error(`HTTP ${res.status} 缺少跳转地址`);
        const nextUrl = new URL(loc, currentUrl).toString();
        currentUrl = validateTrustedUrl(nextUrl, urlOpts);
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const contentLen = Number(res.headers?.get?.('content-length') || 0);
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        throw new Error(`响应体积超出安全上限 (${contentLen} 字节)`);
      }

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          received += value.byteLength;
          if (received > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw new Error('下载体积超出安全上限');
          }
          chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks, received);
      }

      const arr = Buffer.from(await res.arrayBuffer());
      if (arr.length > maxBytes) {
        throw new Error('下载体积超出安全上限');
      }
      return arr;
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error('连接 GitHub 超时，请检查网络或稍后重试');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw new Error('下载重定向次数过多');
}

// ---------------------------------------------------------------------------
// Tree snapshot & rollback-safe overlay
// ---------------------------------------------------------------------------
const PRESERVED_ROOT_ENTRIES = new Set(['.git', 'node_modules']);

function walkFiles(rootDir, baseDir = rootDir, out = []) {
  if (!existsSync(rootDir)) return out;
  for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
    if (rootDir === baseDir && PRESERVED_ROOT_ENTRIES.has(ent.name)) continue;
    const full = join(rootDir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, baseDir, out);
    } else if (ent.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

function pruneEmptyDirs(dir, rootDir) {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (dir === rootDir && PRESERVED_ROOT_ENTRIES.has(ent.name)) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      pruneEmptyDirs(full, rootDir);
      try {
        if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  }
}

function applyStagedTreeAtomic(stageDir, pluginRoot, backupDir) {
  const oldFiles = walkFiles(pluginRoot);
  const newFiles = walkFiles(stageDir);
  const newFileSet = new Set(newFiles);

  // 1. Snapshot all existing plugin files into backupDir before any mutation
  mkdirSync(backupDir, { recursive: true });
  for (const rel of oldFiles) {
    const src = join(pluginRoot, rel);
    const dst = join(backupDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }

  try {
    // 2. Copy all staged files into pluginRoot
    for (const rel of newFiles) {
      const src = join(stageDir, rel);
      const dst = join(pluginRoot, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
    // 3. Remove obsolete files that no longer exist in the new release
    for (const rel of oldFiles) {
      if (newFileSet.has(rel)) continue;
      try {
        rmSync(join(pluginRoot, rel), { force: true });
      } catch {}
    }
    pruneEmptyDirs(pluginRoot, pluginRoot);
    return { updatedCount: newFiles.length, removedCount: oldFiles.filter((f) => !newFileSet.has(f)).length };
  } catch (err) {
    // Full best-effort rollback from backupDir (never abort midway on a single file error)
    const rollbackErrors = [];
    try {
      const currentFiles = walkFiles(pluginRoot);
      const oldSet = new Set(oldFiles);
      for (const rel of currentFiles) {
        if (!oldSet.has(rel)) {
          try {
            rmSync(join(pluginRoot, rel), { force: true });
          } catch (rmErr) {
            rollbackErrors.push(`删除 ${rel}: ${rmErr?.message || String(rmErr)}`);
          }
        }
      }
      for (const rel of oldFiles) {
        const src = join(backupDir, rel);
        const dst = join(pluginRoot, rel);
        if (existsSync(src)) {
          try {
            mkdirSync(dirname(dst), { recursive: true });
            copyFileSync(src, dst);
          } catch (cpErr) {
            rollbackErrors.push(`恢复 ${rel}: ${cpErr?.message || String(cpErr)}`);
          }
        }
      }
      try {
        pruneEmptyDirs(pluginRoot, pluginRoot);
      } catch (prErr) {
        rollbackErrors.push(`清理空目录: ${prErr?.message || String(prErr)}`);
      }
    } catch (rbErr) {
      rollbackErrors.push(rbErr?.message || String(rbErr));
    }
    if (rollbackErrors.length > 0) {
      throw new Error(
        `写入更新文件失败，且自动回滚出现异常（${rollbackErrors.slice(0, 3).join('; ')}），建议手动重新安装插件：${err?.message || String(err)}`
      );
    }
    throw new Error(`写入更新文件失败，已自动回滚原版本：${err?.message || String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Main Service Factory
// ---------------------------------------------------------------------------
export function createSelfUpdater({
  pluginRoot,
  runningVersion = '',
  repoSlug = DEFAULT_REPO_SLUG,
  manifestUrl = DEFAULT_MANIFEST_URL,
  checkTtlMs = DEFAULT_CHECK_TTL_MS,
  manifestTimeoutMs = DEFAULT_MANIFEST_TIMEOUT_MS,
  downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  fetchFn = globalThis.fetch,
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  allowHttpLoopback = false,
  syncRulesFn = null,
} = {}) {
  if (!pluginRoot) throw new Error('pluginRoot is required');
  const rootDir = resolve(pluginRoot);
  const urlOpts = { repoSlug, allowedHosts, allowHttpLoopback };

  function readDiskVersion() {
    try {
      const rawVer = getPluginVersion(rootDir, { fallback: '' });
      if (!rawVer) return '';
      const p = parseSemver(rawVer);
      return p ? p.normalized : rawVer;
    } catch {
      return '';
    }
  }

  const bootedVersion = parseSemver(runningVersion)?.normalized || readDiskVersion() || '0.0.0';

  const state = {
    checkedAt: 0,
    checking: false,
    applying: false,
    manifest: null,
    lastError: '',
    appliedVersion: '',
    appliedAt: '',
    inFlightCheck: null,
    inFlightApply: null,
  };

  function getSnapshot() {
    const installedVersion = state.appliedVersion || readDiskVersion() || bootedVersion;
    const latestVersion = state.manifest?.version || '';
    const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, installedVersion) > 0);
    const pendingRestart = Boolean(installedVersion && compareSemver(installedVersion, bootedVersion) > 0);
    return {
      runningVersion: bootedVersion,
      installedVersion,
      latestVersion,
      tag: state.manifest?.tag || (latestVersion ? `v${latestVersion}` : ''),
      changelog: state.manifest?.changelog || '',
      publishedAt: state.manifest?.publishedAt || '',
      releaseUrl: state.manifest?.releaseUrl || (latestVersion ? `${DEFAULT_RELEASE_PAGE_BASE}v${latestVersion}` : `https://github.com/${repoSlug}/releases/latest`),
      size: state.manifest?.size || 0,
      hasUpdate,
      pendingRestart,
      checking: state.checking,
      applying: state.applying,
      checkedAt: state.checkedAt,
      lastError: state.lastError,
      appliedVersion: state.appliedVersion,
      appliedAt: state.appliedAt,
    };
  }

  async function checkForUpdate({ force = false } = {}) {
    if (state.inFlightCheck) return state.inFlightCheck;
    const now = Date.now();
    if (!force && state.checkedAt > 0 && now - state.checkedAt < checkTtlMs && !state.lastError) {
      return getSnapshot();
    }
    if (typeof fetchFn !== 'function') {
      state.lastError = '当前运行环境不支持网络请求';
      state.checkedAt = Date.now();
      return getSnapshot();
    }

    state.checking = true;
    state.inFlightCheck = (async () => {
      try {
        const rawBuf = await fetchWithAllowlist(manifestUrl, {
          fetchFn,
          timeoutMs: manifestTimeoutMs,
          maxBytes: MAX_MANIFEST_BYTES,
          urlOpts,
          accept: 'application/json',
        });
        let parsed;
        try {
          parsed = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          throw new Error('更新清单 JSON 解析失败');
        }
        state.manifest = validateReleaseManifest(parsed, urlOpts);
        state.lastError = '';
        state.checkedAt = Date.now();
      } catch (err) {
        state.lastError = err?.message || '检查更新失败';
        state.checkedAt = Date.now();
      } finally {
        state.checking = false;
        state.inFlightCheck = null;
      }
      return getSnapshot();
    })();
    return state.inFlightCheck;
  }

  async function applyUpdate() {
    if (state.inFlightApply) return state.inFlightApply;
    state.applying = true;
    state.inFlightApply = (async () => {
      let tempRoot = '';
      try {
        // Always refresh manifest before applying so sha256 + downloadUrl are current
        const snap = await checkForUpdate({ force: true });
        if (snap.lastError || !state.manifest) {
          throw new Error(snap.lastError || '未能获取最新版本清单');
        }
        const m = state.manifest;
        const installedVersion = state.appliedVersion || readDiskVersion() || bootedVersion;
        if (compareSemver(m.version, installedVersion) <= 0) {
          return {
            ok: true,
            alreadyLatest: true,
            version: installedVersion,
            release: getSnapshot(),
          };
        }

        const zipBuf = await fetchWithAllowlist(m.downloadUrl, {
          fetchFn,
          timeoutMs: downloadTimeoutMs,
          maxBytes: MAX_ZIP_BYTES,
          urlOpts,
          accept: 'application/octet-stream, application/zip, */*',
        });

        if (m.size > 0 && zipBuf.length !== m.size) {
          throw new Error(`更新包体积校验失败（期望 ${m.size} 字节，实际 ${zipBuf.length} 字节）`);
        }
        const actualSha = createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
        if (actualSha !== m.sha256) {
          throw new Error('更新包 SHA-256 校验失败，已中止安装');
        }

        tempRoot = mkdtempSync(join(tmpdir(), `kupa-cn-upd-${randomBytes(3).toString('hex')}-`));
        const stageDir = join(tempRoot, 'staged');
        const backupDir = join(tempRoot, 'backup');

        extractZipSafe(zipBuf, stageDir);

        const stagedPkgPath = join(stageDir, 'plugin.json');
        if (!existsSync(stagedPkgPath)) {
          throw new Error('更新包内容不完整（缺少 plugin.json）');
        }
        let stagedPkg;
        try {
          stagedPkg = JSON.parse(readFileSync(stagedPkgPath, 'utf8'));
        } catch {
          throw new Error('更新包 plugin.json 解析失败');
        }
        const stagedVer = parseSemver(stagedPkg?.version)?.normalized || '';
        if (stagedVer !== m.version) {
          throw new Error(`更新包版本不匹配（清单 ${m.version}，包内 ${stagedVer || '未知'}）`);
        }

        const stats = applyStagedTreeAtomic(stageDir, rootDir, backupDir);

        // Preserve user's disabled/enabled rule preferences after file overlay
        if (typeof syncRulesFn === 'function') {
          try {
            syncRulesFn();
          } catch {
            // Best-effort rule sync; core files are already updated cleanly
          }
        }

        state.appliedVersion = m.version;
        state.appliedAt = new Date().toISOString();
        state.lastError = '';
        return {
          ok: true,
          alreadyLatest: false,
          version: m.version,
          tag: m.tag,
          updatedCount: stats.updatedCount,
          removedCount: stats.removedCount,
          pendingRestart: compareSemver(m.version, bootedVersion) > 0,
          release: getSnapshot(),
        };
      } catch (err) {
        state.lastError = err?.message || '自动更新失败';
        throw err;
      } finally {
        state.applying = false;
        state.inFlightApply = null;
        if (tempRoot) {
          try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
        }
      }
    })();
    return state.inFlightApply;
  }

  return {
    getSnapshot,
    checkForUpdate,
    applyUpdate,
  };
}

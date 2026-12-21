/**
 * Kupa CN Toolkit — Shared Zero-Dep Pure-Node ZIP Codec (`lib/zip-codec.mjs`).
 *
 * Single source of truth for CRC-32, STORE/DEFLATE ZIP packing (with Unix mode attrs),
 * and security-hardened extraction (Zip-Slip, Unix symlink rejection, NTFS trailing-dot/colon
 * guard, entry/size bomb caps, and exact CRC-32 + uncompressed-length verification).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const CRC32_TABLE = (() => {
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

export function isSafeZipRelPath(rel, maxLen = 320) {
  if (typeof rel !== 'string' || !rel || (maxLen > 0 && rel.length > maxLen)) return false;
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  return !parts.some((p) => !p || p === '.' || p === '..');
}

export function crc32(buf) {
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
    const unixPerm = typeof mode === 'number' && mode > 0 ? mode & 0o777 : 0o644;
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

export function extractZipEntries(
  zipBuffer,
  {
    maxEntries = 1000,
    maxBytes = 100 * 1024 * 1024,
    rejectEmpty = false,
    maxNameLength = 0,
    allowBackslash = true,
    includeDirs = false,
    validateSegments = null,
    entryFilter = null,
    label = '压缩包',
  } = {}
) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error(`${label}文件损坏（长度不足）`);
  }

  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`${label}格式无效（未找到 ZIP 中央目录）`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if ((rejectEmpty && totalEntries === 0) || totalEntries > maxEntries) {
    throw new Error(`${label}条目数异常（${totalEntries}）`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error(`${label}中央目录偏移越界`);
  }

  const entries = [];
  let ptr = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > cdOffset + cdSize || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`${label}中央目录记录损坏`);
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
      throw new Error(`${label}文件名字段越界`);
    }
    const rawName = buf.subarray(ptr + 46, nameEnd).toString('utf8');
    ptr = nameEnd + extraLen + commentLen;

    const isUnix = (versionMadeBy >> 8) === 3;
    const unixType = isUnix ? (extAttrs >>> 16) & 0o170000 : 0;
    if (unixType === 0o120000) {
      throw new Error(`${label}包含不安全的符号链接条目：${rawName}`);
    }
    const unixMode = isUnix ? (extAttrs >>> 16) & 0o777 : 0;

    if (!rawName || rawName.includes('\0')) {
      throw new Error(`${label}包含非法空路径或 NUL 字符`);
    }
    if (maxNameLength > 0 && rawName.length > maxNameLength) {
      throw new Error(`${label}包含过长非法路径：${rawName}`);
    }
    if (!allowBackslash && rawName.includes('\\')) {
      throw new Error(`${label}包含非法路径 (Zip-Slip 拦截)：${rawName}`);
    }
    const normalizedRel = rawName.replace(/\\/g, '/');
    if (normalizedRel.startsWith('/') || /^[A-Za-z]:/.test(normalizedRel)) {
      throw new Error(`${label}包含非法绝对路径 (Zip-Slip 拦截)：${rawName}`);
    }
    const isDir = normalizedRel.endsWith('/');
    const rawParts = (isDir ? normalizedRel.slice(0, -1) : normalizedRel).split('/');
    if (!isDir && rawParts.some((seg) => !seg)) {
      throw new Error(`${label}包含非法路径 (Zip-Slip 拦截)：${rawName}`);
    }
    const segments = rawParts.filter(Boolean);
    if (segments.some((seg) => seg === '..' || seg === '.')) {
      throw new Error(`${label}包含不安全的路径穿越条目 (Zip-Slip 拦截)：${rawName}`);
    }
    if (segments.some((seg) => seg.includes(':') || /[. ]$/.test(seg))) {
      throw new Error(`${label}包含不安全的路径条目：${rawName}`);
    }
    if (typeof validateSegments === 'function') {
      validateSegments(segments, rawName);
    }

    if (isDir) {
      if (includeDirs && segments.length > 0) {
        entries.push({ name: `${segments.join('/')}/`, segments, isDir: true, data: null, mode: unixMode });
      }
      continue;
    }

    if (typeof entryFilter === 'function' && !entryFilter(segments.join('/'), segments)) {
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`${label}本地文件头损坏：${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`${label}文件数据越界：${rawName}`);
    }
    if (uncompSize > maxBytes || totalUncompressed + uncompSize > maxBytes) {
      throw new Error(`${label}总解压体积超出安全上限：${rawName}`);
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(compSlice);
    } else if (method === 8) {
      content = inflateRawSync(compSlice, { maxOutputLength: Math.max(1, maxBytes - totalUncompressed) });
    } else {
      throw new Error(`${label}使用了不支持的压缩方式 (${method})：${rawName}`);
    }

    if (content.length !== uncompSize) {
      throw new Error(`${label}解压长度校验失败：${rawName}`);
    }
    if (crc32(content) !== expectedCrc) {
      throw new Error(`${label} CRC-32 校验失败：${rawName}`);
    }

    totalUncompressed += content.length;
    if (totalUncompressed > maxBytes) {
      throw new Error(`${label}总解压体积超出安全上限`);
    }

    entries.push({
      name: segments.join('/'),
      segments,
      isDir: false,
      data: content,
      ...(unixMode ? { mode: unixMode } : {}),
    });
  }

  return entries;
}

export function extractZipToDir(zipBuffer, destDir, options = {}) {
  const label = options.label || '压缩包';
  const entries = extractZipEntries(zipBuffer, { ...options, includeDirs: true });
  const destRoot = resolve(destDir);
  mkdirSync(destRoot, { recursive: true });
  const destPrefix = destRoot.endsWith(sep) ? destRoot : destRoot + sep;
  const isWin = process.platform === 'win32';
  const normCmp = (p) => (isWin ? p.toLowerCase() : p);
  const destRootCmp = normCmp(destRoot);
  const destPrefixCmp = normCmp(destPrefix);

  let totalBytes = 0;
  const files = [];
  for (const entry of entries) {
    const targetPath = resolve(destRoot, ...entry.segments);
    const targetCmp = normCmp(targetPath);
    if (entry.isDir) {
      if (targetCmp !== destRootCmp && !targetCmp.startsWith(destPrefixCmp)) {
        throw new Error(`${label}目录越界：${entry.name}`);
      }
      mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (!targetCmp.startsWith(destPrefixCmp)) {
      throw new Error(`${label}文件路径越界：${entry.name}`);
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, entry.data);
    totalBytes += entry.data.length;
    files.push(entry.name);
  }

  return { fileCount: files.length, totalBytes, files };
}

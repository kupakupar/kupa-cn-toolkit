/**
 * Kupa CN Toolkit — Safe Brain Cache Scanner & TOCTOU-Hardened Cleaner (`lib/brain-cleaner.mjs`).
 *
 * Hard Safety Invariants:
 *   1. ONLY inspect UUID conversation directories directly under `brainDir`.
 *   2. Reject symbolic links / junctions at EVERY path segment (`brainDir -> convDir -> sub -> target`)
 *      and verify every target's realpath stays strictly inside THAT conversation's own realpath.
 *   3. NEVER touch active/running conversations OR any conversation modified within `minAgeHours` (default 24h, min 1h).
 *   4. NEVER touch `.user_uploaded`, top-level `*.md` artifacts, `.system_generated/logs/` transcripts,
 *      `.system_generated/messages/`, or `.system_generated/subagents/`.
 *   5. Pin previewed candidates behind a short-lived `scanToken` manifest so confirmation deletes
 *      ONLY the exact previewed items (re-verifying lstat, realpath, active status, and unchanged mtime).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, promises as fsp, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MEDIA_DIRS = ['browser_sandbox', 'browser_evidence', 'screenshots'];
const SAFE_SCRATCH_DIRS = ['scratch'];
const SAFE_SYS_DIRS = ['tasks', 'steps'];
const SAFE_MEDIA_FILE_RE = /\.(?:mp4|webm|mkv|avi|mov)$/i;
const SCAN_TOKEN_TTL_MS = 10 * 60 * 1000;
const SCAN_CACHE_TTL_MS = 15 * 1000;
const ASYNC_SCAN_CONCURRENCY = 6;
const MAX_SCAN_CACHE_ENTRIES = 16;

const scanManifestStore = new Map(); // token -> { createdAt, brainDir, rootReal, minAgeHours, targets }
const scanCacheStore = new Map(); // cacheKey -> { at, brainDirKey, response }
const scanInFlightStore = new Map(); // cacheKey -> Promise<response>

export function getDefaultBrainDir() {
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

function normalizePathForCmp(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInsideRealDir(candidateReal, baseReal) {
  const baseWithSep = baseReal.endsWith(sep) ? baseReal : baseReal + sep;
  const a = normalizePathForCmp(candidateReal);
  const b = normalizePathForCmp(baseWithSep);
  return a.startsWith(b) && a !== normalizePathForCmp(baseReal);
}

/**
 * 逐级校验 `baseDir` 到 `relSegments` 之间不存在任何符号链接或目录联接，
 * 并且最终真实路径严格位于 `baseReal` 内部。
 */
function resolveNoSymlinkPath(baseDir, baseReal, relSegments) {
  let cur = baseDir;
  let lastSt = null;
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return null;
    }
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    lastSt = st;
  }
  try {
    const real = realpathSync(cur);
    if (!isInsideRealDir(real, baseReal)) return null;
    return { path: cur, real, stat: lastSt };
  } catch {
    return null;
  }
}

async function resolveNoSymlinkPathAsync(baseDir, baseReal, relSegments) {
  let cur = baseDir;
  let lastSt = null;
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return null;
    }
    cur = join(cur, seg);
    let st;
    try {
      st = await fsp.lstat(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    lastSt = st;
  }
  try {
    const real = await fsp.realpath(cur);
    if (!isInsideRealDir(real, baseReal)) return null;
    return { path: cur, real, stat: lastSt };
  } catch {
    return null;
  }
}

/**
 * 单次遍历统计目录/文件字节数、文件数及整棵子树最新修改时间（跳过所有符号链接）。
 */
function measureSafeSubtree(targetPath, rootStat = null) {
  let bytes = 0;
  let files = 0;
  let maxMtimeMs = 0;
  let hasSymlinkChild = false;
  const stack = [{ p: targetPath, st: rootStat }];

  while (stack.length > 0) {
    const item = stack.pop();
    let st = item.st;
    if (!st) {
      try {
        st = lstatSync(item.p);
      } catch {
        continue;
      }
    }
    if (st.isSymbolicLink()) {
      hasSymlinkChild = true;
      continue;
    }
    if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
    if (st.isFile()) {
      bytes += st.size;
      files += 1;
    } else if (st.isDirectory()) {
      let children;
      try {
        children = readdirSync(item.p);
      } catch {
        continue;
      }
      for (const child of children) {
        stack.push({ p: join(item.p, child), st: null });
      }
    }
  }
  return { bytes, files, maxMtimeMs, hasSymlinkChild };
}

async function measureSafeSubtreeAsync(targetPath, rootStat = null) {
  let bytes = 0;
  let files = 0;
  let maxMtimeMs = 0;
  let hasSymlinkChild = false;
  const stack = [{ p: targetPath, st: rootStat }];

  while (stack.length > 0) {
    const item = stack.pop();
    let st = item.st;
    if (!st) {
      try {
        st = await fsp.lstat(item.p);
      } catch {
        continue;
      }
    }
    if (st.isSymbolicLink()) {
      hasSymlinkChild = true;
      continue;
    }
    if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
    if (st.isFile()) {
      bytes += st.size;
      files += 1;
    } else if (st.isDirectory()) {
      let children;
      try {
        children = await fsp.readdir(item.p);
      } catch {
        continue;
      }
      for (const child of children) {
        stack.push({ p: join(item.p, child), st: null });
      }
    }
  }
  return { bytes, files, maxMtimeMs, hasSymlinkChild };
}

async function runBoundedPool(items, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

function buildScanCacheKey(resolvedBrain, minAgeHours, activeConvIds) {
  const activeKey = Array.from(activeConvIds || [])
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
  return `${normalizePathForCmp(resolvedBrain)}|${minAgeHours}|${activeKey}`;
}

function invalidateScanCacheForBrain(brainDir) {
  const targetKey = normalizePathForCmp(resolve(brainDir || getDefaultBrainDir()));
  for (const [k, item] of scanCacheStore.entries()) {
    if (item.brainDirKey === targetKey) {
      scanCacheStore.delete(k);
    }
  }
}

function pruneExpiredScanTokens(nowMs = Date.now()) {
  for (const [tok, item] of scanManifestStore.entries()) {
    if (nowMs - item.createdAt > SCAN_TOKEN_TTL_MS) {
      scanManifestStore.delete(tok);
    }
  }
  while (scanManifestStore.size > 16) {
    const oldest = scanManifestStore.keys().next().value;
    if (oldest) scanManifestStore.delete(oldest);
    else break;
  }
  for (const [key, item] of scanCacheStore.entries()) {
    if (nowMs - item.at > SCAN_CACHE_TTL_MS || !scanManifestStore.has(item.response.scanToken)) {
      scanCacheStore.delete(key);
    }
  }
  while (scanCacheStore.size > MAX_SCAN_CACHE_ENTRIES) {
    const oldest = scanCacheStore.keys().next().value;
    if (oldest) scanCacheStore.delete(oldest);
    else break;
  }
}

function parseMinAgeHours(raw, fallback = 24) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(1, raw) : fallback;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(1, n);
  }
  return fallback;
}

function collectCleanableTargets({
  brainDir = getDefaultBrainDir(),
  activeConvIds = new Set(),
  minAgeHours = 24,
  nowMs = Date.now(),
} = {}) {
  const safeMinAgeHours = parseMinAgeHours(minAgeHours, 24);
  const resolvedBrain = resolve(brainDir);
  if (!existsSync(resolvedBrain)) {
    return {
      brainDir: resolvedBrain,
      rootReal: '',
      totalBytes: 0,
      reclaimableBytes: 0,
      protectedBytes: 0,
      conversationCount: 0,
      cleanableConversationCount: 0,
      protectedConversationCount: 0,
      minAgeHours: safeMinAgeHours,
      categories: {
        media: { id: 'media', label: '浏览器录屏与临时截图', bytes: 0, files: 0, targets: [] },
        scratch: { id: 'scratch', label: '临时脚本与暂存目录', bytes: 0, files: 0, targets: [] },
        stepLogs: { id: 'stepLogs', label: '历史工具输出与任务日志', bytes: 0, files: 0, targets: [] },
      },
    };
  }

  const rootReal = realpathSync(resolvedBrain);
  const activeSet = new Set(
    Array.from(activeConvIds || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
  );
  const minAgeMs = safeMinAgeHours * 3600 * 1000;

  const categories = {
    media: { id: 'media', label: '浏览器录屏与临时截图', bytes: 0, files: 0, targets: [] },
    scratch: { id: 'scratch', label: '临时脚本与暂存目录', bytes: 0, files: 0, targets: [] },
    stepLogs: { id: 'stepLogs', label: '历史工具输出与任务日志', bytes: 0, files: 0, targets: [] },
  };

  let totalBytes = 0;
  let reclaimableBytes = 0;
  let conversationCount = 0;
  let cleanableConversationCount = 0;
  let protectedConversationCount = 0;

  let topEntries;
  try {
    topEntries = readdirSync(resolvedBrain);
  } catch {
    topEntries = [];
  }

  for (const name of topEntries) {
    if (!UUID_RE.test(name)) continue;

    const convResolved = resolveNoSymlinkPath(resolvedBrain, rootReal, [name]);
    if (!convResolved) continue;
    const convSt = convResolved.stat;
    if (!convSt || convSt.isSymbolicLink() || !convSt.isDirectory()) continue;
    conversationCount += 1;

    const convPath = convResolved.path;
    const convReal = convResolved.real;
    const lowerName = name.toLowerCase();
    let latestActivityMs = convSt.mtimeMs;

    const convCandidates = [];
    const handledRelKeySet = new Set();
    let protectedPartBytes = 0;

    const inspectCandidate = (catKey, relSegments, expectFile = false) => {
      const checked = resolveNoSymlinkPath(convPath, convReal, relSegments);
      if (!checked) return;
      const tst = checked.stat;
      if (!tst || tst.isSymbolicLink()) return;
      if (expectFile && !tst.isFile()) return;
      if (!expectFile && !tst.isDirectory()) return;

      const info = measureSafeSubtree(checked.path, tst);
      if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
      const relKey = normalizePathForCmp(relSegments.join('/'));
      handledRelKeySet.add(relKey);
      if (info.hasSymlinkChild) {
        protectedPartBytes += info.bytes;
        return;
      }
      if (info.bytes <= 0 && info.files <= 0) return;

      convCandidates.push({
        catKey,
        path: checked.path,
        real: checked.real,
        convId: name,
        convPath,
        convReal,
        relSegments,
        bytes: info.bytes,
        files: info.files,
        maxMtimeMs: info.maxMtimeMs,
      });
    };

    for (const d of SAFE_MEDIA_DIRS) inspectCandidate('media', [d], false);
    for (const d of SAFE_SCRATCH_DIRS) inspectCandidate('scratch', [d], false);
    for (const d of SAFE_SYS_DIRS) inspectCandidate('stepLogs', ['.system_generated', d], false);

    let convChildren;
    try {
      convChildren = readdirSync(convPath);
    } catch {
      convChildren = [];
    }
    for (const f of convChildren) {
      if (SAFE_MEDIA_FILE_RE.test(f)) {
        inspectCandidate('media', [f], true);
      }
    }

    for (const child of convChildren) {
      if (handledRelKeySet.has(normalizePathForCmp(child))) continue;
      const cPath = join(convPath, child);
      let cst;
      try {
        cst = lstatSync(cPath);
      } catch {
        continue;
      }
      if (cst.isSymbolicLink()) continue;
      if (cst.mtimeMs > latestActivityMs) latestActivityMs = cst.mtimeMs;

      if (child === '.system_generated' && cst.isDirectory()) {
        let sgChildren;
        try {
          sgChildren = readdirSync(cPath);
        } catch {
          sgChildren = [];
        }
        for (const sg of sgChildren) {
          if (handledRelKeySet.has(normalizePathForCmp(`.system_generated/${sg}`))) continue;
          const sgPath = join(cPath, sg);
          let sgst;
          try {
            sgst = lstatSync(sgPath);
          } catch {
            continue;
          }
          if (sgst.isSymbolicLink()) continue;
          const info = measureSafeSubtree(sgPath, sgst);
          protectedPartBytes += info.bytes;
          if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
        }
      } else {
        const info = measureSafeSubtree(cPath, cst);
        protectedPartBytes += info.bytes;
        if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
      }
    }

    const candBytes = convCandidates.reduce((s, c) => s + c.bytes, 0);
    totalBytes += protectedPartBytes + candBytes;

    const isActive = activeSet.has(lowerName) || nowMs - latestActivityMs < minAgeMs;
    if (isActive) {
      protectedConversationCount += 1;
      continue;
    }

    if (convCandidates.length > 0) {
      cleanableConversationCount += 1;
      for (const c of convCandidates) {
        categories[c.catKey].bytes += c.bytes;
        categories[c.catKey].files += c.files;
        categories[c.catKey].targets.push(c);
        reclaimableBytes += c.bytes;
      }
    }
  }

  return {
    brainDir: resolvedBrain,
    rootReal,
    totalBytes,
    reclaimableBytes,
    protectedBytes: Math.max(0, totalBytes - reclaimableBytes),
    conversationCount,
    cleanableConversationCount,
    protectedConversationCount,
    minAgeHours: safeMinAgeHours,
    categories,
  };
}

function formatScanResponse(res, scanToken, nowMs) {
  return {
    ok: true,
    scanToken,
    brainDir: res.brainDir,
    totalBytes: res.totalBytes,
    reclaimableBytes: res.reclaimableBytes,
    protectedBytes: res.protectedBytes,
    conversationCount: res.conversationCount,
    cleanableConversationCount: res.cleanableConversationCount,
    protectedConversationCount: res.protectedConversationCount,
    minAgeHours: res.minAgeHours,
    categories: Object.values(res.categories).map((c) => ({
      id: c.id,
      label: c.label,
      bytes: c.bytes,
      files: c.files,
      targetCount: c.targets.length,
    })),
    scannedAt: new Date(nowMs).toISOString(),
  };
}

export function scanBrainCache(options = {}) {
  const nowMs = options.nowMs || Date.now();
  pruneExpiredScanTokens(nowMs);
  const res = collectCleanableTargets({ ...options, nowMs });
  const scanToken = randomBytes(12).toString('hex');
  const flatTargets = [
    ...res.categories.media.targets,
    ...res.categories.scratch.targets,
    ...res.categories.stepLogs.targets,
  ];
  scanManifestStore.set(scanToken, {
    createdAt: nowMs,
    brainDir: res.brainDir,
    rootReal: res.rootReal,
    minAgeHours: res.minAgeHours,
    targets: flatTargets,
  });
  return formatScanResponse(res, scanToken, nowMs);
}

export function cleanBrainCache(options = {}) {
  const nowMs = options.nowMs || Date.now();
  pruneExpiredScanTokens(nowMs);

  const allowedCats =
    Array.isArray(options.categories) && options.categories.length > 0
      ? new Set(options.categories.map((c) => String(c)))
      : new Set(['media', 'scratch', 'stepLogs']);
  const dryRun = Boolean(options.dryRun);
  const activeSet = new Set(
    Array.from(options.activeConvIds || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
  );

  let targets = null;
  let rootReal = '';
  let effectiveBrainDir = options.brainDir || getDefaultBrainDir();
  let minAgeHours = parseMinAgeHours(options.minAgeHours, 24);
  const requestedToken = typeof options.scanToken === 'string' ? options.scanToken.trim() : '';
  const requireScanToken = Boolean(options.requireScanToken);

  if (requireScanToken && !dryRun && !requestedToken) {
    throw new Error('清理请求缺少有效预览令牌，请重新扫描后再确认清理');
  }

  if (requestedToken) {
    const manifest = scanManifestStore.get(requestedToken);
    if (!manifest) {
      throw new Error('清理预览已过期，请重新扫描后再确认清理');
    }
    if (!dryRun) scanManifestStore.delete(requestedToken);
    targets = manifest.targets;
    rootReal = manifest.rootReal;
    effectiveBrainDir = manifest.brainDir || effectiveBrainDir;
    minAgeHours = manifest.minAgeHours;
  } else {
    const scan = collectCleanableTargets({ ...options, nowMs });
    rootReal = scan.rootReal;
    effectiveBrainDir = scan.brainDir;
    minAgeHours = scan.minAgeHours;
    targets = [
      ...scan.categories.media.targets,
      ...scan.categories.scratch.targets,
      ...scan.categories.stepLogs.targets,
    ];
  }

  if (!rootReal || !targets) {
    return {
      ok: true,
      dryRun,
      freedBytes: 0,
      removedCount: 0,
      failedCount: 0,
      failedPaths: [],
      skippedChanged: 0,
      remainingReclaimableBytes: 0,
      message: '未找到脑区缓存目录，无需清理',
    };
  }

  const minAgeMs = minAgeHours * 3600 * 1000;
  let freedBytes = 0;
  let removedCount = 0;
  let failedCount = 0;
  let skippedChanged = 0;
  const failedPaths = [];
  const convRecentCache = new Map();

  const isConversationRecentlyActive = (convPath) => {
    const key = normalizePathForCmp(convPath);
    if (convRecentCache.has(key)) return convRecentCache.get(key);
    let recent = false;
    try {
      const convSt = lstatSync(convPath);
      if (convSt.isSymbolicLink() || nowMs - convSt.mtimeMs < minAgeMs) {
        recent = true;
      } else {
        const logsDir = join(convPath, '.system_generated', 'logs');
        if (existsSync(logsDir)) {
          const logsInfo = measureSafeSubtree(logsDir);
          if (nowMs - logsInfo.maxMtimeMs < minAgeMs) recent = true;
        }
      }
    } catch {
      recent = true;
    }
    convRecentCache.set(key, recent);
    return recent;
  };

  for (const item of targets) {
    if (!allowedCats.has(item.catKey)) continue;
    if (activeSet.has(item.convId.toLowerCase())) {
      skippedChanged += 1;
      continue;
    }

    const convCheck = resolveNoSymlinkPath(dirname(item.convPath), rootReal, [item.convId]);
    if (!convCheck || normalizePathForCmp(convCheck.real) !== normalizePathForCmp(item.convReal)) {
      skippedChanged += 1;
      continue;
    }
    if (isConversationRecentlyActive(convCheck.path)) {
      skippedChanged += 1;
      continue;
    }
    const targetCheck = resolveNoSymlinkPath(convCheck.path, convCheck.real, item.relSegments);
    if (!targetCheck || normalizePathForCmp(targetCheck.real) !== normalizePathForCmp(item.real)) {
      skippedChanged += 1;
      continue;
    }

    const liveInfo = measureSafeSubtree(targetCheck.path, targetCheck.stat);
    if (liveInfo.hasSymlinkChild) {
      skippedChanged += 1;
      continue;
    }
    if (nowMs - liveInfo.maxMtimeMs < minAgeMs || (requestedToken && liveInfo.maxMtimeMs > item.maxMtimeMs + 1000)) {
      skippedChanged += 1;
      continue;
    }

    if (dryRun) {
      freedBytes += liveInfo.bytes;
      removedCount += 1;
      continue;
    }
    try {
      rmSync(targetCheck.path, { recursive: true, force: true });
      freedBytes += liveInfo.bytes;
      removedCount += 1;
    } catch (rmErr) {
      failedCount += 1;
      if (failedPaths.length < 20) {
        failedPaths.push({
          path: targetCheck.path,
          code: String(rmErr?.code || 'ERR_REMOVE'),
          message: String(rmErr?.message || '删除失败'),
        });
      }
    }
  }

  if (!dryRun) invalidateScanCacheForBrain(effectiveBrainDir);
  const nextScan = dryRun
    ? null
    : scanBrainCache({ ...options, brainDir: effectiveBrainDir, minAgeHours, nowMs: Date.now() });
  return {
    ok: true,
    dryRun,
    freedBytes,
    removedCount,
    failedCount,
    failedPaths,
    skippedChanged,
    remainingReclaimableBytes: nextScan ? nextScan.reclaimableBytes : 0,
    totalBytes: nextScan ? nextScan.totalBytes : 0,
    protectedConversationCount: nextScan ? nextScan.protectedConversationCount : 0,
    scanAfter: nextScan,
  };
}

function emptyBrainScanTargets(resolvedBrain, safeMinAgeHours) {
  return {
    brainDir: resolvedBrain,
    rootReal: '',
    totalBytes: 0,
    reclaimableBytes: 0,
    protectedBytes: 0,
    conversationCount: 0,
    cleanableConversationCount: 0,
    protectedConversationCount: 0,
    minAgeHours: safeMinAgeHours,
    categories: {
      media: { id: 'media', label: '浏览器录屏与临时截图', bytes: 0, files: 0, targets: [] },
      scratch: { id: 'scratch', label: '临时脚本与暂存目录', bytes: 0, files: 0, targets: [] },
      stepLogs: { id: 'stepLogs', label: '历史工具输出与任务日志', bytes: 0, files: 0, targets: [] },
    },
  };
}

async function collectCleanableTargetsAsync({
  brainDir = getDefaultBrainDir(),
  activeConvIds = new Set(),
  minAgeHours = 24,
  nowMs = Date.now(),
} = {}) {
  const safeMinAgeHours = parseMinAgeHours(minAgeHours, 24);
  const resolvedBrain = resolve(brainDir);
  let rootReal = '';
  try {
    rootReal = await fsp.realpath(resolvedBrain);
  } catch {
    return emptyBrainScanTargets(resolvedBrain, safeMinAgeHours);
  }

  const activeSet = new Set(
    Array.from(activeConvIds || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
  );
  const minAgeMs = safeMinAgeHours * 3600 * 1000;
  const result = emptyBrainScanTargets(resolvedBrain, safeMinAgeHours);
  result.rootReal = rootReal;

  let topEntries;
  try {
    topEntries = await fsp.readdir(resolvedBrain);
  } catch {
    topEntries = [];
  }
  const uuidNames = topEntries.filter((name) => UUID_RE.test(name));

  await runBoundedPool(uuidNames, ASYNC_SCAN_CONCURRENCY, async (name) => {
    const convResolved = await resolveNoSymlinkPathAsync(resolvedBrain, rootReal, [name]);
    if (!convResolved) return;
    const convSt = convResolved.stat;
    if (!convSt || convSt.isSymbolicLink() || !convSt.isDirectory()) return;

    const convPath = convResolved.path;
    const convReal = convResolved.real;
    const lowerName = name.toLowerCase();
    let latestActivityMs = convSt.mtimeMs;

    const convCandidates = [];
    const handledRelKeySet = new Set();
    let protectedPartBytes = 0;

    const inspectCandidateAsync = async (catKey, relSegments, expectFile = false) => {
      const checked = await resolveNoSymlinkPathAsync(convPath, convReal, relSegments);
      if (!checked) return;
      const tst = checked.stat;
      if (!tst || tst.isSymbolicLink()) return;
      if (expectFile && !tst.isFile()) return;
      if (!expectFile && !tst.isDirectory()) return;

      const info = await measureSafeSubtreeAsync(checked.path, tst);
      if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
      const relKey = normalizePathForCmp(relSegments.join('/'));
      handledRelKeySet.add(relKey);
      if (info.hasSymlinkChild) {
        protectedPartBytes += info.bytes;
        return;
      }
      if (info.bytes <= 0 && info.files <= 0) return;

      convCandidates.push({
        catKey,
        path: checked.path,
        real: checked.real,
        convId: name,
        convPath,
        convReal,
        relSegments,
        bytes: info.bytes,
        files: info.files,
        maxMtimeMs: info.maxMtimeMs,
      });
    };

    for (const d of SAFE_MEDIA_DIRS) await inspectCandidateAsync('media', [d], false);
    for (const d of SAFE_SCRATCH_DIRS) await inspectCandidateAsync('scratch', [d], false);
    for (const d of SAFE_SYS_DIRS) await inspectCandidateAsync('stepLogs', ['.system_generated', d], false);

    let convChildren;
    try {
      convChildren = await fsp.readdir(convPath);
    } catch {
      convChildren = [];
    }
    for (const f of convChildren) {
      if (SAFE_MEDIA_FILE_RE.test(f)) {
        await inspectCandidateAsync('media', [f], true);
      }
    }

    for (const child of convChildren) {
      if (handledRelKeySet.has(normalizePathForCmp(child))) continue;
      const cPath = join(convPath, child);
      let cst;
      try {
        cst = await fsp.lstat(cPath);
      } catch {
        continue;
      }
      if (cst.isSymbolicLink()) continue;
      if (cst.mtimeMs > latestActivityMs) latestActivityMs = cst.mtimeMs;

      if (child === '.system_generated' && cst.isDirectory()) {
        let sgChildren;
        try {
          sgChildren = await fsp.readdir(cPath);
        } catch {
          sgChildren = [];
        }
        for (const sg of sgChildren) {
          if (handledRelKeySet.has(normalizePathForCmp(`.system_generated/${sg}`))) continue;
          const sgPath = join(cPath, sg);
          let sgst;
          try {
            sgst = await fsp.lstat(sgPath);
          } catch {
            continue;
          }
          if (sgst.isSymbolicLink()) continue;
          const info = await measureSafeSubtreeAsync(sgPath, sgst);
          protectedPartBytes += info.bytes;
          if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
        }
      } else {
        const info = await measureSafeSubtreeAsync(cPath, cst);
        protectedPartBytes += info.bytes;
        if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
      }
    }

    result.conversationCount += 1;
    const candBytes = convCandidates.reduce((s, c) => s + c.bytes, 0);
    result.totalBytes += protectedPartBytes + candBytes;

    const isActive = activeSet.has(lowerName) || nowMs - latestActivityMs < minAgeMs;
    if (isActive) {
      result.protectedConversationCount += 1;
      return;
    }

    if (convCandidates.length > 0) {
      result.cleanableConversationCount += 1;
      for (const c of convCandidates) {
        result.categories[c.catKey].bytes += c.bytes;
        result.categories[c.catKey].files += c.files;
        result.categories[c.catKey].targets.push(c);
        result.reclaimableBytes += c.bytes;
      }
    }
  });

  result.protectedBytes = Math.max(0, result.totalBytes - result.reclaimableBytes);
  return result;
}

export async function scanBrainCacheAsync(options = {}) {
  const nowMs = options.nowMs || Date.now();
  const safeMinAgeHours = parseMinAgeHours(options.minAgeHours, 24);
  const resolvedBrain = resolve(options.brainDir || getDefaultBrainDir());
  const cacheKey = buildScanCacheKey(resolvedBrain, safeMinAgeHours, options.activeConvIds);
  const force = Boolean(options.force);
  pruneExpiredScanTokens(nowMs);

  if (!force) {
    const cached = scanCacheStore.get(cacheKey);
    if (
      cached &&
      nowMs >= cached.at &&
      nowMs - cached.at < SCAN_CACHE_TTL_MS &&
      scanManifestStore.has(cached.response.scanToken)
    ) {
      return cached.response;
    }
    const inFlight = scanInFlightStore.get(cacheKey);
    if (inFlight) return inFlight;
  }

  const run = (async () => {
    const res = await collectCleanableTargetsAsync({ ...options, nowMs });
    const scanToken = randomBytes(12).toString('hex');
    const flatTargets = [
      ...res.categories.media.targets,
      ...res.categories.scratch.targets,
      ...res.categories.stepLogs.targets,
    ];
    scanManifestStore.set(scanToken, {
      createdAt: nowMs,
      brainDir: res.brainDir,
      rootReal: res.rootReal,
      minAgeHours: res.minAgeHours,
      targets: flatTargets,
    });
    const response = formatScanResponse(res, scanToken, nowMs);
    scanCacheStore.set(cacheKey, {
      at: nowMs,
      brainDirKey: normalizePathForCmp(res.brainDir),
      response,
    });
    pruneExpiredScanTokens(nowMs);
    return response;
  })();

  if (!force) {
    scanInFlightStore.set(cacheKey, run);
  }
  try {
    return await run;
  } finally {
    if (scanInFlightStore.get(cacheKey) === run) {
      scanInFlightStore.delete(cacheKey);
    }
  }
}

export async function cleanBrainCacheAsync(options = {}) {
  const nowMs = options.nowMs || Date.now();
  pruneExpiredScanTokens(nowMs);

  const allowedCats =
    Array.isArray(options.categories) && options.categories.length > 0
      ? new Set(options.categories.map((c) => String(c)))
      : new Set(['media', 'scratch', 'stepLogs']);
  const dryRun = Boolean(options.dryRun);
  const activeSet = new Set(
    Array.from(options.activeConvIds || []).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
  );

  let targets = null;
  let rootReal = '';
  let effectiveBrainDir = options.brainDir || getDefaultBrainDir();
  let minAgeHours = parseMinAgeHours(options.minAgeHours, 24);
  const requestedToken = typeof options.scanToken === 'string' ? options.scanToken.trim() : '';
  const requireScanToken = Boolean(options.requireScanToken);

  if (requireScanToken && !dryRun && !requestedToken) {
    throw new Error('清理请求缺少有效预览令牌，请重新扫描后再确认清理');
  }

  if (requestedToken) {
    const manifest = scanManifestStore.get(requestedToken);
    if (!manifest) {
      throw new Error('清理预览已过期，请重新扫描后再确认清理');
    }
    if (!dryRun) scanManifestStore.delete(requestedToken);
    targets = manifest.targets;
    rootReal = manifest.rootReal;
    effectiveBrainDir = manifest.brainDir || effectiveBrainDir;
    minAgeHours = manifest.minAgeHours;
  } else {
    const scan = await collectCleanableTargetsAsync({ ...options, nowMs });
    rootReal = scan.rootReal;
    effectiveBrainDir = scan.brainDir;
    minAgeHours = scan.minAgeHours;
    targets = [
      ...scan.categories.media.targets,
      ...scan.categories.scratch.targets,
      ...scan.categories.stepLogs.targets,
    ];
  }

  if (!rootReal || !targets) {
    return {
      ok: true,
      dryRun,
      freedBytes: 0,
      removedCount: 0,
      failedCount: 0,
      failedPaths: [],
      skippedChanged: 0,
      remainingReclaimableBytes: 0,
      message: '未找到脑区缓存目录，无需清理',
    };
  }

  const minAgeMs = minAgeHours * 3600 * 1000;
  let freedBytes = 0;
  let removedCount = 0;
  let failedCount = 0;
  let skippedChanged = 0;
  const failedPaths = [];
  const convRecentCache = new Map();

  const isConversationRecentlyActiveAsync = async (convPath) => {
    const key = normalizePathForCmp(convPath);
    if (convRecentCache.has(key)) return convRecentCache.get(key);
    let recent = false;
    try {
      const convSt = await fsp.lstat(convPath);
      if (convSt.isSymbolicLink() || nowMs - convSt.mtimeMs < minAgeMs) {
        recent = true;
      } else {
        const logsDir = join(convPath, '.system_generated', 'logs');
        try {
          const logsSt = await fsp.lstat(logsDir);
          const logsInfo = await measureSafeSubtreeAsync(logsDir, logsSt);
          if (nowMs - logsInfo.maxMtimeMs < minAgeMs) recent = true;
        } catch {
          // logs 目录不存在时忽略
        }
      }
    } catch {
      recent = true;
    }
    convRecentCache.set(key, recent);
    return recent;
  };

  for (const item of targets) {
    if (!allowedCats.has(item.catKey)) continue;
    if (activeSet.has(item.convId.toLowerCase())) {
      skippedChanged += 1;
      continue;
    }

    const convCheck = await resolveNoSymlinkPathAsync(dirname(item.convPath), rootReal, [item.convId]);
    if (!convCheck || normalizePathForCmp(convCheck.real) !== normalizePathForCmp(item.convReal)) {
      skippedChanged += 1;
      continue;
    }
    if (await isConversationRecentlyActiveAsync(convCheck.path)) {
      skippedChanged += 1;
      continue;
    }
    const targetCheck = await resolveNoSymlinkPathAsync(convCheck.path, convCheck.real, item.relSegments);
    if (!targetCheck || normalizePathForCmp(targetCheck.real) !== normalizePathForCmp(item.real)) {
      skippedChanged += 1;
      continue;
    }

    const liveInfo = await measureSafeSubtreeAsync(targetCheck.path, targetCheck.stat);
    if (liveInfo.hasSymlinkChild) {
      skippedChanged += 1;
      continue;
    }
    if (nowMs - liveInfo.maxMtimeMs < minAgeMs || (requestedToken && liveInfo.maxMtimeMs > item.maxMtimeMs + 1000)) {
      skippedChanged += 1;
      continue;
    }

    if (dryRun) {
      freedBytes += liveInfo.bytes;
      removedCount += 1;
      continue;
    }
    try {
      await fsp.rm(targetCheck.path, { recursive: true, force: true });
      freedBytes += liveInfo.bytes;
      removedCount += 1;
    } catch (rmErr) {
      failedCount += 1;
      if (failedPaths.length < 20) {
        failedPaths.push({
          path: targetCheck.path,
          code: String(rmErr?.code || 'ERR_REMOVE'),
          message: String(rmErr?.message || '删除失败'),
        });
      }
    }
  }

  if (!dryRun) invalidateScanCacheForBrain(effectiveBrainDir);
  const nextScan = dryRun
    ? null
    : await scanBrainCacheAsync({ ...options, brainDir: effectiveBrainDir, minAgeHours, nowMs: Date.now(), force: true });
  return {
    ok: true,
    dryRun,
    freedBytes,
    removedCount,
    failedCount,
    failedPaths,
    skippedChanged,
    remainingReclaimableBytes: nextScan ? nextScan.reclaimableBytes : 0,
    totalBytes: nextScan ? nextScan.totalBytes : 0,
    protectedConversationCount: nextScan ? nextScan.protectedConversationCount : 0,
    scanAfter: nextScan,
  };
}

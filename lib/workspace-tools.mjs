/**
 * Kupa CN Toolkit — Safe Brain Cache Cleaner & One-Click Conversation Markdown Exporter.
 *
 * Hard Safety Invariants for Brain Cache Cleanup:
 *   1. ONLY inspect UUID conversation directories directly under `brainDir`.
 *   2. Reject symbolic links / junctions at EVERY path segment (`brainDir -> convDir -> sub -> target`)
 *      and verify every target's realpath stays strictly inside THAT conversation's own realpath!
 *   3. NEVER touch active/running conversations OR any conversation where the folder, transcript,
 *      OR ANY file inside the cleanable subtree was modified within `minAgeHours` (default 24h, min 1h).
 *   4. NEVER touch `.user_uploaded`, top-level `*.md` artifacts, `.system_generated/logs/` transcripts,
 *      `.system_generated/messages/`, or `.system_generated/subagents/`.
 *   5. Pin previewed candidates behind a short-lived `scanToken` manifest so confirmation deletes
 *      ONLY the exact previewed items (re-verifying lstat, realpath, active status, and unchanged mtime!).
 */
import { randomBytes } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MEDIA_DIRS = ['browser_sandbox', 'browser_evidence', 'screenshots'];
const SAFE_SCRATCH_DIRS = ['scratch'];
const SAFE_SYS_DIRS = ['tasks', 'steps'];
const SAFE_MEDIA_FILE_RE = /\.(?:mp4|webm|mkv|avi|mov)$/i;
const SCAN_TOKEN_TTL_MS = 10 * 60 * 1000;

const scanManifestStore = new Map(); // token -> { createdAt, brainDir, rootReal, minAgeHours, targets }

export function getDefaultBrainDir() {
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

export function getDefaultExportDir() {
  const downloads = join(homedir(), 'Downloads');
  if (existsSync(downloads)) return downloads;
  return homedir();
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
  }
  try {
    const real = realpathSync(cur);
    if (!isInsideRealDir(real, baseReal)) return null;
    return { path: cur, real };
  } catch {
    return null;
  }
}

/**
 * 单次遍历统计目录/文件字节数、文件数及整棵子树最新修改时间（跳过所有符号链接）。
 */
function measureSafeSubtree(targetPath) {
  let bytes = 0;
  let files = 0;
  let maxMtimeMs = 0;
  let hasSymlinkChild = false;
  const stack = [targetPath];

  while (stack.length > 0) {
    const cur = stack.pop();
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      continue;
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
        children = readdirSync(cur);
      } catch {
        continue;
      }
      for (const child of children) {
        stack.push(join(cur, child));
      }
    }
  }
  return { bytes, files, maxMtimeMs, hasSymlinkChild };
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
}

function collectCleanableTargets({
  brainDir = getDefaultBrainDir(),
  activeConvIds = new Set(),
  minAgeHours = 24,
  nowMs = Date.now(),
} = {}) {
  const safeMinAgeHours = Math.max(1, Number.isFinite(Number(minAgeHours)) ? Number(minAgeHours) : 24);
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
    // 严格只接纳 UUID 会话目录，绝不碰 brain 下用户自建或其他目录
    if (!UUID_RE.test(name)) continue;

    const convResolved = resolveNoSymlinkPath(resolvedBrain, rootReal, [name]);
    if (!convResolved) continue;
    let convSt;
    try {
      convSt = lstatSync(convResolved.path);
    } catch {
      continue;
    }
    if (convSt.isSymbolicLink() || !convSt.isDirectory()) continue;
    conversationCount += 1;

    const convPath = convResolved.path;
    const convReal = convResolved.real;
    const lowerName = name.toLowerCase();
    let latestActivityMs = convSt.mtimeMs;

    // 收集该会话的候选清理项（仅在单次遍历内同时统计每个子项的 bytes 与最新 mtime）
    const convCandidates = [];
    const candidatePathSet = new Set();

    const inspectCandidate = (catKey, relSegments, expectFile = false) => {
      const checked = resolveNoSymlinkPath(convPath, convReal, relSegments);
      if (!checked) return;
      let tst;
      try {
        tst = lstatSync(checked.path);
      } catch {
        return;
      }
      if (tst.isSymbolicLink()) return;
      if (expectFile && !tst.isFile()) return;
      if (!expectFile && !tst.isDirectory()) return;

      const info = measureSafeSubtree(checked.path);
      if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
      if (info.bytes <= 0 && info.files <= 0) return;

      candidatePathSet.add(normalizePathForCmp(checked.real));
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

    // 统计受保护部分的体积并同步检查最新写入时间（避免重复遍历候选目录）
    let protectedPartBytes = 0;
    for (const child of convChildren) {
      const cPath = join(convPath, child);
      let cst;
      try {
        cst = lstatSync(cPath);
      } catch {
        continue;
      }
      if (cst.isSymbolicLink()) continue;
      if (cst.mtimeMs > latestActivityMs) latestActivityMs = cst.mtimeMs;
      const cReal = (() => {
        try {
          return realpathSync(cPath);
        } catch {
          return '';
        }
      })();
      if (cReal && candidatePathSet.has(normalizePathForCmp(cReal))) continue;

      if (child === '.system_generated' && cst.isDirectory()) {
        let sgChildren;
        try {
          sgChildren = readdirSync(cPath);
        } catch {
          sgChildren = [];
        }
        for (const sg of sgChildren) {
          const sgPath = join(cPath, sg);
          let sgst;
          try {
            sgst = lstatSync(sgPath);
          } catch {
            continue;
          }
          if (sgst.isSymbolicLink()) continue;
          const sgReal = (() => {
            try {
              return realpathSync(sgPath);
            } catch {
              return '';
            }
          })();
          if (sgReal && candidatePathSet.has(normalizePathForCmp(sgReal))) continue;
          const info = measureSafeSubtree(sgPath);
          protectedPartBytes += info.bytes;
          if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
        }
      } else {
        const info = measureSafeSubtree(cPath);
        protectedPartBytes += info.bytes;
        if (info.maxMtimeMs > latestActivityMs) latestActivityMs = info.maxMtimeMs;
      }
    }

    const candBytes = convCandidates.reduce((s, c) => s + c.bytes, 0);
    totalBytes += protectedPartBytes + candBytes;

    // 活跃或整棵会话树（含 scratch/logs/任意子目录）在 minAgeHours 内有写入 -> 全会话严格保护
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

  // 若前端传入了确认页锁定的 scanToken，严格仅操作该次预览锁定的清单（不误删预览后新增项）
  let targets = null;
  let rootReal = '';
  let minAgeHours = Math.max(1, Number.isFinite(Number(options.minAgeHours)) ? Number(options.minAgeHours) : 24);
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
    minAgeHours = manifest.minAgeHours;
  } else {
    const scan = collectCleanableTargets({ ...options, nowMs });
    rootReal = scan.rootReal;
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

  for (const item of targets) {
    if (!allowedCats.has(item.catKey)) continue;
    if (activeSet.has(item.convId.toLowerCase())) {
      skippedChanged += 1;
      continue;
    }

    // 删除前逐级复核符号链接、本会话边界以及最新写入时间（防 TOCTOU / 预览后新写入）
    const convCheck = resolveNoSymlinkPath(dirname(item.convPath), rootReal, [item.convId]);
    if (!convCheck || normalizePathForCmp(convCheck.real) !== normalizePathForCmp(item.convReal)) {
      skippedChanged += 1;
      continue;
    }
    const targetCheck = resolveNoSymlinkPath(convCheck.path, convCheck.real, item.relSegments);
    if (!targetCheck || normalizePathForCmp(targetCheck.real) !== normalizePathForCmp(item.real)) {
      skippedChanged += 1;
      continue;
    }

    const liveInfo = measureSafeSubtree(targetCheck.path);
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

  // 直接返回最新扫描快照供前端复用，省去前端二次扫描
  const nextScan = dryRun ? null : scanBrainCache({ ...options, nowMs: Date.now() });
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

// ---------------------------------------------------------------------------
// One-Click Conversation Markdown Export
// ---------------------------------------------------------------------------

function extractUserRequestText(rawContent = '') {
  const text = String(rawContent || '').trim();
  if (!text) return '';
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match && match[1]) {
    return match[1].trim();
  }
  return text
    .replace(
      /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>/gi,
      ''
    )
    .trim();
}

function sanitizeFileName(raw, fallback = 'conversation') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return cleaned || fallback;
}

function formatTimestampShort(isoStr) {
  const ms = isoStr ? Date.parse(isoStr) : NaN;
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatStampForFilename(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/**
 * 按 step_index + type（或仅在缺少 step_index 时按行号+type）安全流式读取 transcript_full.jsonl，
 * 仅合并截断字段，并在结束或提前退出时显式销毁底层流。
 */
async function readFullRecordsByMatch(filePath, targets) {
  const result = new Map(); // targetKey -> matched full obj
  if (!targets || targets.size === 0 || !existsSync(filePath)) {
    return result;
  }

  const byStep = new Map(); // `${step_index}|${type}` -> targetKey
  const byLine = new Map(); // `${lineNo}|${type}` -> targetKey
  for (const [key, info] of targets.entries()) {
    if (Number.isFinite(info.stepIndex)) {
      byStep.set(`${info.stepIndex}|${info.type}`, key);
    } else {
      byLine.set(`${info.lineNo}|${info.type}`, key);
    }
  }

  const input = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let lineNo = 0;
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      const curLineNo = lineNo++;
      if (!line) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const stepKey = Number.isFinite(Number(obj?.step_index)) ? `${Number(obj.step_index)}|${obj.type}` : '';
      const lineKey = `${curLineNo}|${obj?.type || ''}`;
      const matchKey = (stepKey && byStep.get(stepKey)) || byLine.get(lineKey);
      if (matchKey) {
        result.set(matchKey, obj);
        if (result.size >= targets.size) {
          break;
        }
      }
    }
  } catch {
    // 忽略异常，保留紧凑日志并标示未恢复
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      input.destroy();
    } catch {}
  }
  return result;
}

export function resolveLatestConversationId({
  conversationId = '',
  brainDir = getDefaultBrainDir(),
  trajectorySummaries = null,
} = {}) {
  const explicit = String(conversationId || '').trim();
  if (explicit) {
    if (!UUID_RE.test(explicit)) {
      throw new Error('无效的对话 ID');
    }
    // 当调用方显式指定当前对话 ID 时，严格按该 ID 导出，绝不静默切换为其他对话
    return explicit;
  }

  if (trajectorySummaries && typeof trajectorySummaries === 'object') {
    const sorted = Object.entries(trajectorySummaries)
      .filter(([id]) => UUID_RE.test(id))
      .map(([id, s]) => ({
        id,
        ms: Date.parse(s?.lastModifiedTime || s?.createdTime || '') || 0,
      }))
      .sort((a, b) => b.ms - a.ms);
    for (const item of sorted) {
      const tPath = join(brainDir, item.id, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(tPath)) return item.id;
    }
  }

  if (!existsSync(brainDir)) return '';
  let bestId = '';
  let bestMtime = 0;
  try {
    for (const name of readdirSync(brainDir)) {
      if (!UUID_RE.test(name)) continue;
      const tPath = join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = statSync(tPath);
        if (st.isFile() && st.size > 0 && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestId = name;
        }
      } catch {}
    }
  } catch {}
  return bestId;
}

export async function renderConversationMarkdown({
  conversationId = '',
  title = '',
  brainDir = getDefaultBrainDir(),
  trajectorySummaries = null,
  includeThinking = false,
  nowMs = Date.now(),
} = {}) {
  const convId = resolveLatestConversationId({ conversationId, brainDir, trajectorySummaries });
  if (!convId) {
    throw new Error('未找到可导出的本地对话记录');
  }

  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  if (!existsSync(compactPath)) {
    throw new Error(`未找到该对话的本地记录（${convId.slice(0, 8)}）`);
  }

  const parsedRows = [];
  const needFullTargets = new Map();
  const compactStream = createReadStream(compactPath, { encoding: 'utf8' });
  const rl = createInterface({ input: compactStream, crlfDelay: Infinity });
  let lineNo = 0;

  try {
    for await (const rawLine of rl) {
      const curLineNo = lineNo++;
      const line = rawLine.trim();
      if (!line) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== 'USER_INPUT' && obj?.type !== 'PLANNER_RESPONSE') continue;
      const trunc = Array.isArray(obj.truncated_fields) ? obj.truncated_fields : [];
      const rowKey = `row:${curLineNo}`;
      const stepIndex = Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : NaN;
      if (trunc.includes('content') || (includeThinking && trunc.includes('thinking'))) {
        needFullTargets.set(rowKey, { lineNo: curLineNo, stepIndex, type: obj.type, trunc });
      }
      parsedRows.push({ rowKey, obj, trunc });
    }
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      compactStream.destroy();
    } catch {}
  }

  const fullMap = await readFullRecordsByMatch(fullPath, needFullTargets);
  const turns = [];
  let firstModel = '';

  for (const row of parsedRows) {
    const fullObj = fullMap.get(row.rowKey);
    const merged = { ...row.obj };
    let unrecoveredTrunc = false;

    if (row.trunc.length > 0) {
      if (fullObj && fullObj.type === row.obj.type) {
        for (const f of row.trunc) {
          if ((f === 'content' || (includeThinking && f === 'thinking')) && typeof fullObj[f] === 'string') {
            merged[f] = fullObj[f];
          }
        }
      } else if (row.trunc.includes('content') || (includeThinking && row.trunc.includes('thinking'))) {
        unrecoveredTrunc = true;
      }
    }

    if (merged.type === 'USER_INPUT') {
      const text = extractUserRequestText(merged.content || '');
      if (!text) continue;
      turns.push({
        role: 'user',
        createdAt: String(merged.created_at || ''),
        text: unrecoveredTrunc ? `${text}\n\n> *[注：完整日志缺失，此条消息可能不完整]*` : text,
      });
    } else if (merged.type === 'PLANNER_RESPONSE') {
      if (!firstModel && merged.model) firstModel = String(merged.model);
      const reply = String(merged.content || '').trim();
      const thinking = includeThinking ? String(merged.thinking || '').trim() : '';
      if (!reply && !thinking) continue;
      turns.push({
        role: 'assistant',
        createdAt: String(merged.created_at || ''),
        model: String(merged.model || ''),
        text: unrecoveredTrunc && reply ? `${reply}\n\n> *[注：完整日志缺失，此条回复可能不完整]*` : reply,
        thinking,
      });
    }
  }

  if (turns.length === 0) {
    throw new Error('当前对话尚无正文的问答内容可导出');
  }

  const summaryObj = trajectorySummaries?.[convId] || null;
  const resolvedTitle =
    String(title || summaryObj?.annotations?.title || summaryObj?.summary || '').trim() ||
    turns.find((t) => t.role === 'user')?.text?.split(/\r?\n/)[0]?.slice(0, 36) ||
    `Antigravity 对话 ${convId.slice(0, 8)}`;

  // 仅格式化模板段分隔，严禁对正文运行全局正则压缩（避免破坏代码块与多行字符串）
  const blocks = [
    `# ${resolvedTitle}`,
    `> 导出时间：${formatTimestampShort(new Date(nowMs).toISOString())} · 会话 ID：\`${convId}\`${firstModel ? ` · 模型：\`${firstModel}\`` : ''} · 共 ${turns.length} 条消息`,
    '---',
  ];

  for (const turn of turns) {
    const ts = formatTimestampShort(turn.createdAt);
    if (turn.role === 'user') {
      blocks.push(`## 用户${ts ? `（${ts}）` : ''}`);
      blocks.push(turn.text);
      blocks.push('---');
    } else {
      const modelTag = turn.model ? ` · \`${turn.model}\`` : '';
      blocks.push(`## 助手${ts ? `（${ts}${modelTag}）` : ''}`);
      if (turn.thinking) {
        blocks.push(`<details>\n<summary>思考过程</summary>\n\n${turn.thinking}\n\n</details>`);
      }
      if (turn.text) {
        blocks.push(turn.text);
      }
      blocks.push('---');
    }
  }

  const markdown = blocks.join('\n\n') + '\n';
  return {
    conversationId: convId,
    title: resolvedTitle,
    turnCount: turns.length,
    markdown,
    bytes: Buffer.byteLength(markdown, 'utf8'),
  };
}

export async function exportConversationToFile(options = {}) {
  const rendered = await renderConversationMarkdown(options);
  const outDir = resolve(options.outputDir || getDefaultExportDir());
  mkdirSync(outDir, { recursive: true });

  const safeTitle = sanitizeFileName(rendered.title, `conversation-${rendered.conversationId.slice(0, 8)}`);
  const stamp = formatStampForFilename(options.nowMs || Date.now());

  // 排他创建写入 (flag: 'wx')，彻底杜绝并发或连续多次导出互相覆盖
  let filePath = '';
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const suffix = attempt === 1 ? '' : attempt < 1000 ? `-${attempt}` : `-${randomBytes(4).toString('hex')}`;
    const candidate = join(outDir, `Antigravity-${safeTitle}-${stamp}${suffix}.md`);
    try {
      writeFileSync(candidate, rendered.markdown, { encoding: 'utf8', flag: 'wx' });
      filePath = candidate;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  if (!filePath) {
    const fallback = join(outDir, `Antigravity-${safeTitle}-${stamp}-${randomBytes(4).toString('hex')}.md`);
    writeFileSync(fallback, rendered.markdown, { encoding: 'utf8', flag: 'wx' });
    filePath = fallback;
  }

  return {
    ok: true,
    conversationId: rendered.conversationId,
    title: rendered.title,
    turnCount: rendered.turnCount,
    bytes: rendered.bytes,
    fileName: basename(filePath),
    filePath,
  };
}

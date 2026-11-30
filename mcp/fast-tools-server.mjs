#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Zero-Dependency Local Composite Accelerator MCP Server (`kupa-fast-tools`).
 *
 * Security & Reliability Guarantees:
 *   - Server-enforced trusted workspace root(s) from host startup (`KUPA_MCP_ALLOWED_ROOTS` or startup cwd);
 *     requests may only narrow within a trusted root, never escape it.
 *   - Bounded dual-mode stdio framing (NDJSON + Content-Length) with strict header/frame/buffer limits.
 *   - `batch_search`: single file read shared across all text/regex queries, reports `walkTruncated`,
 *     enforces regex length and per-query time budget.
 *   - `batch_read`: true streaming line-range reader (handles large files cleanly) and explicit out-of-range error.
 *   - `apply_edits`: strict UTF-8 & regular-file verification, mtime/size optimistic lock before commit,
 *     POSIX mode preservation, atomic temp-file rename (no destructive fallback), and honest per-file
 *     rollback reporting with `.kupa-backup` preservation if any restore fails.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const { getPluginVersion } = require('../lib/runtime-config.cjs');

const execFileAsync = promisify(execFile);

const SERVER_INFO = {
  name: 'kupa-fast-tools',
  version: getPluginVersion(),
};
const PROTOCOL_VERSION = '2024-11-05';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  'coverage',
  '.cache',
]);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.mp4', '.webm', '.mov', '.avi', '.mp3', '.wav', '.ogg', '.flac',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.asar', '.exe', '.dll', '.so', '.dylib',
  '.pdf', '.woff', '.woff2', '.ttf', '.eot', '.otf', '.pyc', '.class', '.o', '.obj',
]);

const MAX_SEARCH_QUERIES = 20;
const MAX_READ_FILES = 15;
const MAX_EDITS = 20;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_EDIT_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_BATCH_READ_BUDGET = 120 * 1024;
const MAX_FILES_WALKED = 4000;
const MAX_REGEX_LEN = 256;
const SEARCH_BUDGET_MS = 3000;
const MAX_STDIO_HEADER_BYTES = 8 * 1024;
const MAX_STDIO_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 20 * 1024 * 1024;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

// ---------------------------------------------------------------------------
// Trusted Server-Enforced Workspace Roots
// ---------------------------------------------------------------------------

function initTrustedRoots() {
  const rawList = String(process.env.KUPA_MCP_ALLOWED_ROOTS || '').trim();
  const cands = rawList
    ? rawList.split(process.platform === 'win32' ? ';' : ':').map((s) => s.trim()).filter(Boolean)
    : [process.cwd()];
  const out = [];
  for (const c of cands) {
    try {
      const abs = resolve(c);
      if (existsSync(abs)) {
        const real = realpathSync(abs);
        if (!out.includes(real)) out.push(real);
      }
    } catch {}
  }
  if (out.length === 0) {
    out.push(realpathSync(resolve(process.cwd())));
  }
  return out;
}

const TRUSTED_ROOTS = initTrustedRoots();

function isInsideDir(targetPath, rootReal) {
  const isWin = process.platform === 'win32';
  const normRoot = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const a = isWin ? targetPath.toLowerCase() : targetPath;
  const b = isWin ? rootReal.toLowerCase() : rootReal;
  const bSlash = isWin ? normRoot.toLowerCase() : normRoot;
  return a === b || a.startsWith(bSlash);
}

function isInsideAnyTrustedRoot(realPath) {
  return TRUSTED_ROOTS.some((r) => isInsideDir(realPath, r));
}

function resolveScopedRoot(rawRoot) {
  const defaultRoot = TRUSTED_ROOTS[0];
  const candidate = String(rawRoot || '').trim();
  if (!candidate) return defaultRoot;
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(defaultRoot, candidate);
  if (!existsSync(abs)) {
    throw new Error(`工作区根目录不存在: ${candidate}`);
  }
  const real = realpathSync(abs);
  if (!isInsideAnyTrustedRoot(real)) {
    throw new Error(`工作区根目录超出服务端允许边界: ${candidate}`);
  }
  return real;
}

function resolveTargetPath(rawPath, rootReal, { mustExist = true, rejectSymlinkLeaf = false } = {}) {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned) throw new Error('文件路径不能为空');
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(rootReal, cleaned);

  if (mustExist) {
    if (!existsSync(abs)) throw new Error(`路径不存在: ${rawPath}`);
    if (rejectSymlinkLeaf) {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        throw new Error(`拒绝直接修改符号链接目标: ${rawPath}`);
      }
    }
    const real = realpathSync(abs);
    if (!isInsideDir(real, rootReal) || !isInsideAnyTrustedRoot(real)) {
      throw new Error(`路径超出工作区边界: ${rawPath}`);
    }
    return real;
  }

  const parent = dirname(abs);
  if (existsSync(parent)) {
    const parentReal = realpathSync(parent);
    if (!isInsideDir(parentReal, rootReal) || !isInsideAnyTrustedRoot(parentReal)) {
      throw new Error(`路径超出工作区边界: ${rawPath}`);
    }
    return join(parentReal, basename(abs));
  }
  if (!isInsideDir(abs, rootReal) || !isInsideAnyTrustedRoot(abs)) {
    throw new Error(`路径超出工作区边界: ${rawPath}`);
  }
  return abs;
}

function globToRegExp(pattern) {
  const norm = String(pattern || '*').replace(/\\/g, '/').trim();
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      re += '\\' + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function walkWorkspaceFiles(rootDir, { maxFiles = MAX_FILES_WALKED } = {}) {
  const files = [];
  let truncated = false;
  const stack = [rootDir];

  while (stack.length > 0) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const full = join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        stack.push(full);
      } else if (ent.isFile()) {
        const rel = relative(rootDir, full).replace(/\\/g, '/');
        files.push({ full, rel, name: ent.name });
      }
    }
  }
  return { files, truncated };
}

async function runGit(args, cwd, timeoutMs = 4000) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout || '').trimEnd() };
  } catch (err) {
    return { ok: false, error: err?.message || 'git 命令执行失败' };
  }
}

// ---------------------------------------------------------------------------
// Tool Implementations
// ---------------------------------------------------------------------------

async function handleBatchSearch(args = {}) {
  const rootReal = resolveScopedRoot(args.workspaceRoot);
  const queries = Array.isArray(args.queries) ? args.queries.slice(0, MAX_SEARCH_QUERIES) : [];
  if (queries.length === 0) {
    throw new Error('queries 不能为空，请传入至少 1 条查询');
  }
  const defaultMaxPerQuery = Math.max(1, Math.min(80, Number(args.maxResultsPerQuery) || 25));

  const needsWalk = queries.some((q) => ['text', 'regex', 'glob'].includes(String(q?.type || 'text').toLowerCase()));
  const walked = needsWalk ? walkWorkspaceFiles(rootReal) : { files: [], truncated: false };
  const allFiles = walked.files;

  // 准备结果数组：对 text/regex 合并单次文件扫描，避免 N 条查询重复读取 N 次磁盘
  const results = new Array(queries.length);
  const contentJobs = [];
  const asyncTasks = [];

  for (let idx = 0; idx < queries.length; idx++) {
    const q = queries[idx] || {};
    const id = String(q.id || `q${idx + 1}`);
    const type = String(q.type || 'text').toLowerCase();
    const pattern = String(q.pattern || '').trim();
    const limit = Math.max(1, Math.min(80, Number(q.maxResults) || defaultMaxPerQuery));
    const scopeRe = q.include ? globToRegExp(String(q.include)) : null;

    if (type === 'git_status') {
      asyncTasks.push(
        runGit(['status', '--short', '--branch'], rootReal).then((g) => {
          results[idx] = { id, type, ok: g.ok, output: g.ok ? g.stdout : g.error };
        })
      );
      continue;
    }
    if (type === 'git_diff_stat') {
      asyncTasks.push(
        runGit(['diff', '--stat'], rootReal).then((g) => {
          results[idx] = { id, type, ok: g.ok, output: g.ok ? g.stdout : g.error };
        })
      );
      continue;
    }
    if (type === 'glob') {
      if (!pattern) {
        results[idx] = { id, type, ok: false, error: 'glob 查询缺少 pattern' };
        continue;
      }
      const re = globToRegExp(pattern);
      const matched = [];
      for (const f of allFiles) {
        if (re.test(f.rel) || re.test(f.name)) {
          matched.push(f.rel);
          if (matched.length >= limit) break;
        }
      }
      results[idx] = { id, type, ok: true, count: matched.length, walkTruncated: walked.truncated, files: matched };
      continue;
    }
    if (type === 'text' || type === 'regex') {
      if (!pattern) {
        results[idx] = { id, type, ok: false, error: `${type} 查询缺少 pattern` };
        continue;
      }
      let matcher = null;
      if (type === 'regex') {
        if (pattern.length > MAX_REGEX_LEN) {
          results[idx] = { id, type, ok: false, error: `正则表达式过长（超过 ${MAX_REGEX_LEN} 字符）` };
          continue;
        }
        try {
          matcher = new RegExp(pattern, q.caseSensitive ? '' : 'i');
        } catch (err) {
          results[idx] = { id, type, ok: false, error: `无效正则表达式: ${err.message}` };
          continue;
        }
      }
      contentJobs.push({
        idx,
        id,
        type,
        matcher,
        caseSensitive: Boolean(q.caseSensitive),
        needle: q.caseSensitive ? pattern : pattern.toLowerCase(),
        scopeRe,
        limit,
        matches: [],
        truncated: false,
        timedOut: false,
      });
      continue;
    }
    results[idx] = { id, type, ok: false, error: `不支持的查询类型: ${type}` };
  }

  // 单次文件遍历同时执行所有 text / regex 查询，带总时间预算保护
  if (contentJobs.length > 0) {
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    for (const f of allFiles) {
      if (Date.now() > deadline) {
        for (const job of contentJobs) {
          if (job.matches.length < job.limit) {
            job.timedOut = true;
            job.truncated = true;
          }
        }
        break;
      }
      const activeJobs = contentJobs.filter(
        (j) => !j.truncated && (!j.scopeRe || j.scopeRe.test(f.rel) || j.scopeRe.test(f.name))
      );
      if (activeJobs.length === 0) continue;
      if (BINARY_EXTS.has(extname(f.rel).toLowerCase())) continue;

      let st;
      try {
        st = statSync(f.full);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) continue;

      let text;
      try {
        text = readFileSync(f.full, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\u0000')) continue;

      const lines = text.split(/\r?\n/);
      for (const job of activeJobs) {
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
          const line = lines[lineIdx];
          const hit = job.matcher
            ? job.matcher.test(line)
            : (job.caseSensitive ? line : line.toLowerCase()).includes(job.needle);
          if (hit) {
            job.matches.push({
              file: f.rel,
              line: lineIdx + 1,
              text: line.trim().slice(0, 220),
            });
            if (job.matches.length >= job.limit) {
              job.truncated = true;
              break;
            }
          }
        }
      }
      if (contentJobs.every((j) => j.truncated)) break;
    }

    for (const job of contentJobs) {
      results[job.idx] = {
        id: job.id,
        type: job.type,
        ok: true,
        count: job.matches.length,
        truncated: job.truncated,
        timedOut: job.timedOut,
        walkTruncated: walked.truncated,
        matches: job.matches,
      };
    }
  }

  if (asyncTasks.length > 0) await Promise.all(asyncTasks);

  return {
    workspaceRoot: rootReal,
    walkTruncated: walked.truncated,
    totalQueries: results.length,
    results,
  };
}

async function readSingleFileStream(target, { startLine, endLine, remainingBudget }) {
  const input = createReadStream(target, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  const numbered = [];
  let lineNo = 0;
  let usedBytes = 0;
  let truncated = false;
  let stoppedEarly = false;

  try {
    for await (const line of rl) {
      lineNo++;
      if (lineNo < startLine) continue;
      if (endLine !== null && lineNo > endLine) {
        stoppedEarly = true;
        break;
      }
      const lineStr = `${lineNo}: ${line}`;
      const bytes = Buffer.byteLength(lineStr, 'utf8') + 1;
      if (usedBytes + bytes > remainingBudget) {
        truncated = true;
        stoppedEarly = true;
        break;
      }
      usedBytes += bytes;
      numbered.push(lineStr);
    }
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      input.destroy();
    } catch {}
  }

  return {
    numbered,
    usedBytes,
    truncated,
    seenLines: lineNo,
    totalLinesKnown: !stoppedEarly,
  };
}

async function handleBatchRead(args = {}) {
  const rootReal = resolveScopedRoot(args.workspaceRoot);
  const items = Array.isArray(args.files) ? args.files.slice(0, MAX_READ_FILES) : [];
  if (items.length === 0) {
    throw new Error('files 不能为空，请传入至少 1 个文件路径');
  }
  const budgetBytes = Math.max(8192, Math.min(400 * 1024, Number(args.maxTotalBytes) || DEFAULT_BATCH_READ_BUDGET));
  let usedBytes = 0;
  const files = [];

  for (const entry of items) {
    const spec = typeof entry === 'string' ? { path: entry } : entry || {};
    const rawPath = String(spec.path || '').trim();
    try {
      const target = resolveTargetPath(rawPath, rootReal, { mustExist: true });
      const st = statSync(target);
      if (!st.isFile()) {
        files.push({ path: rawPath, ok: false, error: '目标不是普通文件' });
        continue;
      }
      if (BINARY_EXTS.has(extname(target).toLowerCase())) {
        files.push({ path: rawPath, ok: false, error: '不支持读取二进制文件' });
        continue;
      }

      const startLine = Math.max(1, Number.parseInt(String(spec.startLine ?? 1), 10) || 1);
      const hasEnd = spec.endLine !== undefined && spec.endLine !== null && String(spec.endLine).trim() !== '';
      const endLine = hasEnd ? Math.max(startLine, Number.parseInt(String(spec.endLine), 10) || startLine) : null;
      const remaining = Math.max(0, budgetBytes - usedBytes);
      if (remaining === 0) {
        files.push({
          path: relative(rootReal, target).replace(/\\/g, '/'),
          ok: true,
          startLine,
          endLine: startLine - 1,
          truncated: true,
          content: '',
        });
        continue;
      }

      const r = await readSingleFileStream(target, { startLine, endLine, remainingBudget: remaining });
      usedBytes += r.usedBytes;

      if (r.numbered.length === 0 && !r.truncated && r.totalLinesKnown && startLine > r.seenLines) {
        files.push({
          path: relative(rootReal, target).replace(/\\/g, '/'),
          ok: false,
          totalLines: r.seenLines,
          error: `起始行 (${startLine}) 超出文件总行数 (${r.seenLines})`,
        });
        continue;
      }

      files.push({
        path: relative(rootReal, target).replace(/\\/g, '/'),
        ok: true,
        ...(r.totalLinesKnown ? { totalLines: r.seenLines } : {}),
        startLine,
        endLine: r.numbered.length > 0 ? startLine + r.numbered.length - 1 : startLine - 1,
        truncated: r.truncated,
        content: r.numbered.join('\n'),
      });
    } catch (err) {
      files.push({ path: rawPath, ok: false, error: err?.message || '读取失败' });
    }
  }

  return {
    workspaceRoot: rootReal,
    usedBytes,
    budgetBytes,
    files,
  };
}

function atomicWriteWithMode(targetPath, buf, mode) {
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.kupa.tmp`;
  try {
    writeFileSync(tmpPath, buf, { mode });
    if (process.platform !== 'win32' && Number.isInteger(mode)) {
      try {
        chmodSync(tmpPath, mode);
      } catch {}
    }
    renameSync(tmpPath, targetPath);
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
}

function handleApplyEdits(args = {}) {
  const rootReal = resolveScopedRoot(args.workspaceRoot);
  const edits = Array.isArray(args.edits) ? args.edits.slice(0, MAX_EDITS) : [];
  const dryRun = Boolean(args.dryRun);
  if (edits.length === 0) {
    throw new Error('edits 不能为空');
  }

  // 阶段 1：严格预校验普通文件、UTF-8 编码、体积、权限快照及所有 target 匹配
  const fileBuffers = new Map();
  const planSummary = [];

  for (let i = 0; i < edits.length; i++) {
    const ed = edits[i] || {};
    const rawPath = String(ed.path || '').trim();
    const targetText = typeof ed.target === 'string' ? ed.target : '';
    const replacement = typeof ed.replacement === 'string' ? ed.replacement : '';
    const replaceAll = Boolean(ed.replaceAll);

    if (!rawPath) throw new Error(`第 ${i + 1} 项缺少 path`);
    if (!targetText) throw new Error(`第 ${i + 1} 项 (${rawPath}) 缺少 target`);

    const resolvedPath = resolveTargetPath(rawPath, rootReal, { mustExist: true, rejectSymlinkLeaf: true });
    let entry = fileBuffers.get(resolvedPath);
    if (!entry) {
      const st = statSync(resolvedPath);
      if (!st.isFile()) {
        throw new Error(`第 ${i + 1} 项 (${rawPath}) 不是普通文件`);
      }
      if (st.size > MAX_EDIT_FILE_BYTES) {
        throw new Error(`第 ${i + 1} 项 (${rawPath}) 超过安全编辑体积上限 (${MAX_EDIT_FILE_BYTES} bytes)`);
      }
      const origBuf = readFileSync(resolvedPath);
      if (origBuf.includes(0)) {
        throw new Error(`第 ${i + 1} 项 (${rawPath}) 含空字节，疑似二进制文件，已拒绝修改`);
      }
      let origText;
      try {
        origText = UTF8_FATAL_DECODER.decode(origBuf);
      } catch {
        throw new Error(`第 ${i + 1} 项 (${rawPath}) 不是有效的 UTF-8 文本文件，已拒绝修改以防编码损坏`);
      }
      entry = {
        originalBuf: origBuf,
        original: origText,
        current: origText,
        mode: st.mode & 0o777,
        mtimeMs: st.mtimeMs,
        size: st.size,
        replacements: 0,
        relPath: relative(rootReal, resolvedPath).replace(/\\/g, '/'),
      };
      fileBuffers.set(resolvedPath, entry);
    }

    const firstIdx = entry.current.indexOf(targetText);
    if (firstIdx < 0) {
      throw new Error(`第 ${i + 1} 项 (${rawPath}) 未找到精确匹配的 target，已中止且未修改任何文件`);
    }

    let nextContent;
    let occurrences = 0;
    if (replaceAll) {
      const parts = entry.current.split(targetText);
      occurrences = parts.length - 1;
      nextContent = parts.join(replacement);
    } else {
      const secondIdx = entry.current.indexOf(targetText, firstIdx + targetText.length);
      if (secondIdx >= 0) {
        throw new Error(`第 ${i + 1} 项 (${rawPath}) 匹配到多处 target，请提供更具体上下文或设置 replaceAll: true`);
      }
      occurrences = 1;
      nextContent = entry.current.slice(0, firstIdx) + replacement + entry.current.slice(firstIdx + targetText.length);
    }

    if (Buffer.byteLength(nextContent, 'utf8') > MAX_EDIT_FILE_BYTES * 2) {
      throw new Error(`第 ${i + 1} 项 (${rawPath}) 编辑后体积超出上限`);
    }
    entry.current = nextContent;
    entry.replacements += occurrences;
    planSummary.push({
      path: entry.relPath,
      occurrences,
      changed: targetText !== replacement,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      filesTouched: fileBuffers.size,
      edits: planSummary,
    };
  }

  // 阶段 2：提交前乐观版本校验 + 严格原子替换（取消危险的直接覆盖降级）
  const committed = [];
  try {
    for (const [resolvedPath, entry] of fileBuffers.entries()) {
      if (entry.current === entry.original) continue;
      const curSt = statSync(resolvedPath);
      if (curSt.size !== entry.size || Math.abs(curSt.mtimeMs - entry.mtimeMs) > 2) {
        throw new Error(`文件在预检后被外部修改，已中止提交: ${entry.relPath}`);
      }
      const nextBuf = Buffer.from(entry.current, 'utf8');
      atomicWriteWithMode(resolvedPath, nextBuf, entry.mode);
      committed.push(resolvedPath);
    }
  } catch (err) {
    // 严格按文件逐个回滚并诚实报告结果；回滚失败的文件保留原始字节备份
    const rolledBack = [];
    const rollbackFailed = [];
    for (const prevPath of committed) {
      const entry = fileBuffers.get(prevPath);
      if (!entry) continue;
      try {
        atomicWriteWithMode(prevPath, entry.originalBuf, entry.mode);
        rolledBack.push(entry.relPath);
      } catch (rbErr) {
        let backupPath = '';
        try {
          backupPath = `${prevPath}.kupa-backup-${Date.now()}`;
          writeFileSync(backupPath, entry.originalBuf, { mode: entry.mode });
        } catch {
          backupPath = '';
        }
        rollbackFailed.push({
          path: entry.relPath,
          error: rbErr?.message || String(rbErr),
          ...(backupPath ? { backupPath } : {}),
        });
      }
    }
    const detail =
      rollbackFailed.length === 0
        ? `已完整回滚 ${rolledBack.length} 个已提交文件`
        : `已回滚 ${rolledBack.length} 个文件，另有 ${rollbackFailed.length} 个文件回滚失败: ${JSON.stringify(rollbackFailed)}`;
    throw new Error(`写入失败（${err?.message || String(err)}）；${detail}`);
  }

  return {
    ok: true,
    dryRun: false,
    filesTouched: committed.length,
    edits: planSummary,
  };
}

async function handleProjectSnapshot(args = {}) {
  const rootReal = resolveScopedRoot(args.workspaceRoot);
  const [branchRes, statusRes, logRes] = await Promise.all([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], rootReal),
    runGit(['status', '--porcelain'], rootReal),
    runGit(['log', '-n', '5', '--oneline'], rootReal),
  ]);

  let topLevel = [];
  try {
    topLevel = readdirSync(rootReal, { withFileTypes: true })
      .filter((e) => !SKIP_DIRS.has(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 40)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {}

  const manifests = {};
  try {
    const safePkgPath = resolveTargetPath('package.json', rootReal, { mustExist: true, rejectSymlinkLeaf: true });
    const pkg = JSON.parse(readFileSync(safePkgPath, 'utf8'));
    manifests.packageJson = {
      name: pkg.name || '',
      version: pkg.version || '',
      scripts: pkg.scripts ? Object.keys(pkg.scripts).slice(0, 12) : [],
    };
  } catch {}
  for (const mf of ['pyproject.toml', 'Cargo.toml', 'go.mod', 'plugin.json']) {
    try {
      resolveTargetPath(mf, rootReal, { mustExist: true, rejectSymlinkLeaf: true });
      manifests[mf] = true;
    } catch {}
  }

  const dirtyLines = statusRes.ok && statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  return {
    workspaceRoot: rootReal,
    git: {
      isRepo: branchRes.ok,
      branch: branchRes.ok ? branchRes.stdout.trim() : '',
      dirtyCount: dirtyLines.length,
      dirtySample: dirtyLines.slice(0, 12),
      recentCommits: logRes.ok && logRes.stdout ? logRes.stdout.split(/\r?\n/).filter(Boolean) : [],
    },
    topLevel,
    manifests,
  };
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions & JSON-RPC 2.0 Stdio Dispatcher
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'batch_search',
    description:
      'Execute up to 20 independent codebase queries (text, regex, glob, git_status, git_diff_stat) in a single composite call to cut agent turns and token overhead.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Optional path inside the trusted workspace root.' },
        maxResultsPerQuery: { type: 'integer', description: 'Default max matches per query (1-80, default 25).' },
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SEARCH_QUERIES,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['text', 'regex', 'glob', 'git_status', 'git_diff_stat'] },
              pattern: { type: 'string' },
              include: { type: 'string', description: 'Optional glob filter such as **/*.ts or src/**' },
              caseSensitive: { type: 'boolean' },
              maxResults: { type: 'integer' },
            },
            required: ['type'],
          },
        },
      },
      required: ['queries'],
    },
  },
  {
    name: 'batch_read',
    description:
      'Read up to 15 files or specific line ranges (streamed safely for large files) in a single composite call with line numbers and a shared output byte budget.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Optional path inside the trusted workspace root.' },
        maxTotalBytes: { type: 'integer', description: 'Total output byte cap (default 122880).' },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_READ_FILES,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              startLine: { type: 'integer' },
              endLine: { type: 'integer' },
            },
            required: ['path'],
          },
        },
      },
      required: ['files'],
    },
  },
  {
    name: 'apply_edits',
    description:
      'Atomically validate and apply up to 20 exact UTF-8 search-and-replace edits across one or more files in one call, preserving file permissions with dryRun and verified rollback on failure.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Optional path inside the trusted workspace root.' },
        dryRun: { type: 'boolean', description: 'Validate all edits without writing to disk.' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_EDITS,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              target: { type: 'string' },
              replacement: { type: 'string' },
              replaceAll: { type: 'boolean' },
            },
            required: ['path', 'target', 'replacement'],
          },
        },
      },
      required: ['edits'],
    },
  },
  {
    name: 'project_snapshot',
    description:
      'Return a compact (<2KB) workspace overview: git branch, dirty file count, recent commits, top-level directory listing, and detected project manifests.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Optional path inside the trusted workspace root.' },
      },
    },
  },
];

let replyFraming = 'ndjson';

function writeRpcMessage(obj) {
  const json = JSON.stringify(obj);
  if (replyFraming === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpcRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id;
  const method = String(msg.method || '');
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientProto =
        typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : PROTOCOL_VERSION;
      writeRpcMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeRpcMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = String(params.name || '').trim();
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      let data;
      try {
        if (toolName === 'batch_search') data = await handleBatchSearch(toolArgs);
        else if (toolName === 'batch_read') data = await handleBatchRead(toolArgs);
        else if (toolName === 'apply_edits') data = handleApplyEdits(toolArgs);
        else if (toolName === 'project_snapshot') data = await handleProjectSnapshot(toolArgs);
        else {
          writeRpcMessage({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `未知工具: ${toolName}` },
          });
          return;
        }
        writeRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        });
      } catch (toolErr) {
        writeRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: toolErr?.message || String(toolErr) }],
          },
        });
      }
      return;
    }

    writeRpcMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `不支持的 MCP 方法: ${method}` },
    });
  } catch (err) {
    writeRpcMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || '内部错误' },
    });
  }
}

// ---------------------------------------------------------------------------
// Bounded Dual-Mode Stdio Frame Parser (NDJSON + Content-Length)
// ---------------------------------------------------------------------------

const recvChunks = [];
let recvBytes = 0;

function compactChunks() {
  if (recvChunks.length === 0) return Buffer.alloc(0);
  if (recvChunks.length === 1) return recvChunks[0];
  const merged = Buffer.concat(recvChunks, recvBytes);
  recvChunks.length = 0;
  recvChunks.push(merged);
  return merged;
}

function setRemainingBuffer(buf) {
  recvChunks.length = 0;
  recvBytes = buf.length;
  if (buf.length > 0) recvChunks.push(buf);
}

function drainBuffer() {
  if (recvBytes > MAX_STDIO_BUFFER_BYTES) {
    setRemainingBuffer(Buffer.alloc(0));
    process.stderr.write('kupa-fast-tools: stdio buffer exceeded limit, resetting\n');
    return;
  }

  let buf = compactChunks();
  while (buf.length > 0) {
    let offset = 0;
    while (
      offset < buf.length &&
      (buf[offset] === 0x20 || buf[offset] === 0x09 || buf[offset] === 0x0d || buf[offset] === 0x0a)
    ) {
      offset++;
    }
    if (offset > 0) buf = buf.subarray(offset);
    if (buf.length === 0) break;

    if (buf[0] === 0x7b) {
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx < 0) {
        if (buf.length > MAX_STDIO_FRAME_BYTES) {
          buf = Buffer.alloc(0);
          process.stderr.write('kupa-fast-tools: NDJSON line exceeded limit\n');
        }
        break;
      }
      const line = buf.subarray(0, nlIdx).toString('utf8').trim();
      buf = buf.subarray(nlIdx + 1);
      if (!line) continue;
      replyFraming = 'ndjson';
      try {
        void handleRpcRequest(JSON.parse(line));
      } catch {}
      continue;
    }

    const headerEnd = buf.indexOf('\r\n\r\n');
    const altEnd = headerEnd < 0 ? buf.indexOf('\n\n') : -1;
    const sepIdx = headerEnd >= 0 ? headerEnd : altEnd;
    const sepLen = headerEnd >= 0 ? 4 : 2;
    if (sepIdx < 0) {
      if (buf.length > MAX_STDIO_HEADER_BYTES) {
        buf = Buffer.alloc(0);
        process.stderr.write('kupa-fast-tools: header exceeded limit\n');
      }
      break;
    }
    if (sepIdx > MAX_STDIO_HEADER_BYTES) {
      buf = buf.subarray(sepIdx + sepLen);
      continue;
    }

    const headerText = buf.subarray(0, sepIdx).toString('utf8');
    const lenMatch = headerText.match(/content-length\s*:\s*(\d+)/i);
    if (!lenMatch) {
      buf = buf.subarray(sepIdx + sepLen);
      continue;
    }
    const contentLen = Number.parseInt(lenMatch[1], 10);
    if (!Number.isInteger(contentLen) || contentLen < 0 || contentLen > MAX_STDIO_FRAME_BYTES) {
      buf = buf.subarray(sepIdx + sepLen);
      continue;
    }
    if (buf.length < sepIdx + sepLen + contentLen) break;

    const bodyText = buf.subarray(sepIdx + sepLen, sepIdx + sepLen + contentLen).toString('utf8');
    buf = buf.subarray(sepIdx + sepLen + contentLen);
    replyFraming = 'content-length';
    try {
      void handleRpcRequest(JSON.parse(bodyText));
    } catch {}
  }

  setRemainingBuffer(buf);
}

process.stdin.on('data', (chunk) => {
  const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  recvChunks.push(b);
  recvBytes += b.length;
  drainBuffer();
});
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();

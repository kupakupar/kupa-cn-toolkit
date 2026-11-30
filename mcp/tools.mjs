/**
 * Kupa CN Toolkit — Composite MCP Tool Definitions & Handlers (`mcp/tools.mjs`).
 *
 * - Implements `batch_search` (with static nested-quantifier ReDoS guard), `batch_read` (streamed),
 *   `apply_edits` (optimistic-lock atomic rename + verified rollback), and `project_snapshot`.
 */
import { createReadStream, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { BINARY_EXTS, SKIP_DIRS, globToRegExp } from './workspace-sandbox.mjs';

const require = createRequire(import.meta.url);
const { atomicWriteFileSync } = require('../lib/atomic-fs.cjs');

export const MAX_SEARCH_QUERIES = 20;
export const MAX_READ_FILES = 15;
export const MAX_EDITS = 20;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_REGEX_LINE_CHARS = 16 * 1024;
const MAX_EDIT_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_BATCH_READ_BUDGET = 120 * 1024;
const MAX_REGEX_LEN = 256;
const SEARCH_BUDGET_MS = 3000;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isSafeDelimitedLinearGroup(inner) {
  // 无分支的常见定界线性重复，例如 \d+\. / \w+\. / /[\w.-]+ / \w+,\s*
  if (!inner || inner.includes('|') || inner.includes('(') || inner.includes(')')) return false;
  if (/^(?:\\d|\\w|\[[^\]]+\])[+*]\\?\.$/.test(inner)) return true;
  if (/^\\?\/(?:\\w|\\d|\[[^\]/]+\])[+*]$/.test(inner)) return true;
  if (/^(?:\\w|\\d|\[[^\].,;:]+\])[+*][,:;](?:\\s[*+?])?$/.test(inner)) return true;
  return false;
}

function hasOverlappingAlternation(inner) {
  // 仅当分组内存在顶层 `|` 时检验：纯字面量且首字符两两互斥的分支（如 foo|bar）安全，
  // 含通配/字符类/元字符/量词或共享首字符前缀的分支（如 a|a、a|aa、\w|\d）存在指数回溯风险
  const branches = [];
  let cur = '';
  let depth = 0;
  let inCls = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\') {
      cur += ch + (inner[i + 1] || '');
      i++;
      continue;
    }
    if (inCls) {
      cur += ch;
      if (ch === ']') inCls = false;
      continue;
    }
    if (ch === '[') {
      inCls = true;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === '|' && depth === 0) {
      branches.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  branches.push(cur);
  if (branches.length < 2) return false;

  const firstChars = new Set();
  for (const br of branches) {
    if (!br) return true;
    // 含字符类、任意通配、元类、量词或嵌套分组的分支在量化循环中易重叠
    if (/[.*+?[\]{}()\\]/.test(br)) return true;
    const ch0 = br[0].toLowerCase();
    if (firstChars.has(ch0)) return true;
    firstChars.add(ch0);
  }
  return false;
}

/**
 * 静态检查正则表达式是否存在灾难性回溯风险（嵌套可变长量词、重叠分支量化、相邻无限量词、
 * 过多宽通配链与反向引用），同时放行 UUID/MAC/IPv4/域名/路径/字面分支等常见线性代码检索正则。
 */
export function validateSafeRegex(pattern) {
  const src = String(pattern || '');
  if (src.length > MAX_REGEX_LEN) {
    return `正则表达式过长（超过 ${MAX_REGEX_LEN} 字符）`;
  }

  const stack = [{ startIdx: 0, hasVariableQuantifier: false, hasAlternation: false }];
  let inClass = false;
  let classStart = -1;
  let lastAtomKind = 'none'; // 'none' | 'literal' | 'wildcard' | 'w' | 'd' | 's' | 'class' | 'group'
  let lastClosedGroup = null;
  let prevUnboundedKind = 'none';
  let broadWildcardCount = 0;

  const unboundedAtomsOverlap = (a, b) => {
    if (a === 'none' || b === 'none') return false;
    if (a === 'wildcard' || b === 'wildcard' || a === 'class' || b === 'class') return true;
    if (a === b) return true;
    if ((a === 'w' && b === 'd') || (a === 'd' && b === 'w')) return true;
    return false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1] || '';
      if (!inClass && (/[1-9]/.test(next) || next === 'k')) {
        return '正则包含反向引用，存在回溯超时风险，请简化表达式';
      }
      if (!inClass) {
        if (next === 'w') lastAtomKind = 'w';
        else if (next === 'd') lastAtomKind = 'd';
        else if (next === 's') lastAtomKind = 's';
        else if (next === 'W' || next === 'D' || next === 'S') lastAtomKind = 'class';
        else {
          lastAtomKind = 'literal';
          prevUnboundedKind = 'none';
        }
        lastClosedGroup = null;
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
        const clsBody = src.slice(classStart + 1, i);
        const isBroad = /\\s\\S|\\S\\s|\\d\\D|\\D\\d|\\w\\W|\\W\\w/.test(clsBody);
        lastAtomKind = isBroad ? 'wildcard' : 'class';
        lastClosedGroup = null;
      }
      continue;
    }
    if (ch === '[') {
      inClass = true;
      classStart = i;
      lastClosedGroup = null;
      continue;
    }
    if (ch === '(') {
      let bodyStart = i + 1;
      if (src[bodyStart] === '?') {
        if (src[bodyStart + 1] === ':' || src[bodyStart + 1] === '=' || src[bodyStart + 1] === '!') {
          bodyStart += 2;
        } else if (src[bodyStart + 1] === '<' && (src[bodyStart + 2] === '=' || src[bodyStart + 2] === '!')) {
          bodyStart += 3;
        } else if (src[bodyStart + 1] === '<') {
          const closeAngle = src.indexOf('>', bodyStart + 2);
          if (closeAngle > bodyStart) bodyStart = closeAngle + 1;
        }
      }
      stack.push({ startIdx: bodyStart, hasVariableQuantifier: false, hasAlternation: false });
      i = bodyStart - 1;
      lastAtomKind = 'none';
      lastClosedGroup = null;
      prevUnboundedKind = 'none';
      continue;
    }
    if (ch === '|') {
      stack[stack.length - 1].hasAlternation = true;
      lastAtomKind = 'none';
      lastClosedGroup = null;
      prevUnboundedKind = 'none';
      continue;
    }
    if (ch === ')') {
      if (stack.length > 1) {
        const finished = stack.pop();
        const inner = src.slice(finished.startIdx, i);
        lastClosedGroup = { ...finished, inner };
        if (finished.hasVariableQuantifier) {
          stack[stack.length - 1].hasVariableQuantifier = true;
        }
      } else {
        lastClosedGroup = null;
      }
      lastAtomKind = 'group';
      prevUnboundedKind = 'none';
      continue;
    }

    // 解析量词：区分可变长（+ / * / ? / {m,n} max>min）与定长重复（{n}）
    let isQuantifier = false;
    let isVariable = false;
    let isRepeating = false; // max > 1
    let isUnbounded = false;
    let quantEnd = i;

    if (ch === '+' || ch === '*') {
      isQuantifier = true;
      isVariable = true;
      isRepeating = true;
      isUnbounded = true;
    } else if (ch === '?') {
      isQuantifier = true;
      isVariable = true;
      isRepeating = false;
      isUnbounded = false;
    } else if (ch === '{') {
      const m = src.slice(i).match(/^\{(\d+)(?:,(\d*))?\}/);
      if (m) {
        isQuantifier = true;
        quantEnd = i + m[0].length - 1;
        const min = Number(m[1]);
        const hasComma = m[2] !== undefined;
        const max = hasComma ? (m[2] === '' ? Infinity : Number(m[2])) : min;
        isVariable = max > min;
        isRepeating = max > 1;
        isUnbounded = max === Infinity;
      }
    }

    if (isQuantifier) {
      if (isRepeating && lastAtomKind === 'group' && lastClosedGroup) {
        if (lastClosedGroup.hasVariableQuantifier && !isSafeDelimitedLinearGroup(lastClosedGroup.inner)) {
          return '正则包含嵌套量词，存在回溯超时风险，请简化表达式';
        }
        if (lastClosedGroup.hasAlternation && hasOverlappingAlternation(lastClosedGroup.inner)) {
          return '正则包含可重叠分支量化，存在回溯超时风险，请简化表达式';
        }
      }
      if (isVariable) {
        stack[stack.length - 1].hasVariableQuantifier = true;
      }
      if (isUnbounded) {
        if (unboundedAtomsOverlap(prevUnboundedKind, lastAtomKind)) {
          return '正则包含连续重叠无限量词，存在回溯超时风险，请简化表达式';
        }
        if (lastAtomKind === 'wildcard') {
          broadWildcardCount++;
          if (broadWildcardCount > 2) {
            return '正则包含过多宽通配无限量词，存在回溯超时风险，请简化表达式';
          }
        }
        prevUnboundedKind = lastAtomKind;
      } else {
        prevUnboundedKind = 'none';
      }
      i = quantEnd;
      if (src[i + 1] === '?') i++;
      lastAtomKind = 'none';
      lastClosedGroup = null;
      continue;
    }

    lastAtomKind = ch === '.' ? 'wildcard' : 'literal';
    lastClosedGroup = null;
    if (ch !== '.') prevUnboundedKind = 'none';
  }

  return null;
}

export const TOOLS = [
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

export function createFastToolsHandlers(sandbox) {
  const { resolveScopedRoot, resolveTargetPath, walkWorkspaceFiles, runGit } = sandbox;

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
          const safetyErr = validateSafeRegex(pattern);
          if (safetyErr) {
            results[idx] = { id, type, ok: false, error: safetyErr };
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
            if ((lineIdx & 255) === 255 && Date.now() > deadline) {
              job.timedOut = true;
              job.truncated = true;
              break;
            }
            const line = lines[lineIdx];
            if (job.matcher && line.length > MAX_REGEX_LINE_CHARS) continue;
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

        const isOutOfRange = r.seenLines === 0 ? startLine > 1 : startLine > r.seenLines;
        if (r.numbered.length === 0 && !r.truncated && r.totalLinesKnown && isOutOfRange) {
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

  function handleApplyEdits(args = {}) {
    const rootReal = resolveScopedRoot(args.workspaceRoot);
    const edits = Array.isArray(args.edits) ? args.edits.slice(0, MAX_EDITS) : [];
    const dryRun = Boolean(args.dryRun);
    if (edits.length === 0) {
      throw new Error('edits 不能为空');
    }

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

    const committed = [];
    try {
      for (const [resolvedPath, entry] of fileBuffers.entries()) {
        if (entry.current === entry.original) continue;
        const curSt = statSync(resolvedPath);
        if (curSt.size !== entry.size || Math.abs(curSt.mtimeMs - entry.mtimeMs) > 2) {
          throw new Error(`文件在预检后被外部修改，已中止提交: ${entry.relPath}`);
        }
        const nextBuf = Buffer.from(entry.current, 'utf8');
        atomicWriteFileSync(resolvedPath, nextBuf, { mode: entry.mode, retries: 4 });
        committed.push(resolvedPath);
      }
    } catch (err) {
      const rolledBack = [];
      const rollbackFailed = [];
      for (const prevPath of committed) {
        const entry = fileBuffers.get(prevPath);
        if (!entry) continue;
        try {
          atomicWriteFileSync(prevPath, entry.originalBuf, { mode: entry.mode, retries: 4 });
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

  return {
    handleBatchSearch,
    handleBatchRead,
    handleApplyEdits,
    handleProjectSnapshot,
  };
}

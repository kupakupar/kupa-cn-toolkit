/**
 * Kupa CN Toolkit — MCP Workspace Root Sandbox, Glob Matcher & Safe Git Runner (`mcp/workspace-sandbox.mjs`).
 *
 * - Enforces server-side trusted workspace root boundaries (`KUPA_MCP_ALLOWED_ROOTS` or startup cwd).
 * - Rejects symlink escapes and provides bounded file walking & safe git command execution.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_FILES_WALKED = 4000;

export const SKIP_DIRS = new Set([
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

export const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.mp4', '.webm', '.mov', '.avi', '.mp3', '.wav', '.ogg', '.flac',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.asar', '.exe', '.dll', '.so', '.dylib',
  '.pdf', '.woff', '.woff2', '.ttf', '.eot', '.otf', '.pyc', '.class', '.o', '.obj',
]);

export function globToRegExp(pattern) {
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

function isInsideDir(targetPath, rootReal) {
  const isWin = process.platform === 'win32';
  const normRoot = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const a = isWin ? targetPath.toLowerCase() : targetPath;
  const b = isWin ? rootReal.toLowerCase() : rootReal;
  const bSlash = isWin ? normRoot.toLowerCase() : normRoot;
  return a === b || a.startsWith(bSlash);
}

function resolveTrustedRoots({ allowedRoots = null, cwd = process.cwd() } = {}) {
  let cands = [];
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    cands = allowedRoots.map((s) => String(s || '').trim()).filter(Boolean);
  } else {
    const rawList = String(process.env.KUPA_MCP_ALLOWED_ROOTS || '').trim();
    cands = rawList
      ? rawList.split(process.platform === 'win32' ? ';' : ':').map((s) => s.trim()).filter(Boolean)
      : [cwd];
  }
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
    out.push(realpathSync(resolve(cwd)));
  }
  return out;
}

export function createWorkspaceSandbox({ allowedRoots = null, cwd = process.cwd() } = {}) {
  const trustedRoots = resolveTrustedRoots({ allowedRoots, cwd });

  const isInsideAnyTrustedRoot = (realPath) => trustedRoots.some((r) => isInsideDir(realPath, r));

  function resolveScopedRoot(rawRoot) {
    const defaultRoot = trustedRoots[0];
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

    // 向上溯源至最近存在的祖先目录做 realpathSync 边界校验，防止 symlinkDir/newSub/file 逃逸
    const trailing = [];
    let probe = abs;
    while (!existsSync(probe)) {
      const nextParent = dirname(probe);
      if (nextParent === probe) break;
      trailing.unshift(basename(probe));
      probe = nextParent;
    }
    if (existsSync(probe)) {
      const ancestorReal = realpathSync(probe);
      if (!isInsideDir(ancestorReal, rootReal) || !isInsideAnyTrustedRoot(ancestorReal)) {
        throw new Error(`路径超出工作区边界: ${rawPath}`);
      }
      return trailing.length > 0 ? join(ancestorReal, ...trailing) : ancestorReal;
    }
    if (!isInsideDir(abs, rootReal) || !isInsideAnyTrustedRoot(abs)) {
      throw new Error(`路径超出工作区边界: ${rawPath}`);
    }
    return abs;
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

  async function runGit(args, gitCwd, timeoutMs = 4000) {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: gitCwd,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      });
      return { ok: true, stdout: String(stdout || '').trimEnd() };
    } catch (err) {
      return { ok: false, error: err?.message || 'git 命令执行失败' };
    }
  }

  return {
    trustedRoots,
    isInsideDir,
    isInsideAnyTrustedRoot,
    resolveScopedRoot,
    resolveTargetPath,
    walkWorkspaceFiles,
    runGit,
  };
}

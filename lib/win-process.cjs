'use strict';

/**
 * Canonical Windows Process / PowerShell / Standalone Node Resolver (`lib/win-process.cjs`).
 *
 * Security & Reliability guarantees:
 * - Never interpolates untrusted paths/JSON/arguments into PowerShell Here-Strings (`@'...'@`).
 * - Synchronous PowerShell scripts pass dynamic values exclusively via child environment variables (`$env:KUPA_PS_*`).
 * - Detached PowerShell scripts pass structured config via UTF-8 Base64 literals (`[A-Za-z0-9+/=]`),
 *   which are mathematically immune to quoting/newline breakout.
 * - Proper Windows `CommandLineToArgvW` quoting rejects NUL/CR/LF characters.
 */

const child_process = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE_EXE_CACHE_TTL_MS = 300_000;
let nodeExeCache = { at: 0, value: '' };

function _resetNodeExeCache() {
  nodeExeCache = { at: 0, value: '' };
}

function encodePsUtf8Base64(text) {
  return Buffer.from(String(text ?? ''), 'utf8').toString('base64');
}

function quoteWindowsArg(arg) {
  const s = String(arg ?? '');
  if (/[\0\r\n]/.test(s)) {
    throw new Error('命令行参数包含非法控制字符 (NUL/CR/LF)');
  }
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(s)) return s;
  // Standard Windows CommandLineToArgvW escaping: double backslashes before '"' and at end of quoted string
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

function buildWindowsCommandLine(exePath, args = []) {
  const all = [exePath, ...(Array.isArray(args) ? args : [])];
  return all.map(quoteWindowsArg).join(' ');
}

function buildPsEnv(envVars) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^KUPA_PS_/i.test(k)) {
      env[k] = v;
    }
  }
  if (envVars && typeof envVars === 'object') {
    for (const [k, v] of Object.entries(envVars)) {
      env[k] = v == null ? '' : String(v);
    }
  }
  return env;
}

function runWindowsPowerShell(psScript, { envVars = null, timeout = 12000 } = {}) {
  const encoded = Buffer.from(String(psScript || ''), 'utf16le').toString('base64');
  const env = buildPsEnv(envVars);
  const res = child_process.spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      env,
    }
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const errMsg = (res.stderr || res.stdout || `exit ${res.status}`).trim();
    throw new Error(errMsg || `PowerShell 执行失败 (${res.status})`);
  }
  return String(res.stdout || '').trim();
}

function runWindowsPowerShellAsync(psScript, { envVars = null, timeout = 12000 } = {}) {
  const encoded = Buffer.from(String(psScript || ''), 'utf16le').toString('base64');
  const env = buildPsEnv(envVars);
  return new Promise((resolve, reject) => {
    child_process.execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const errMsg = String(stderr || stdout || err.message || 'PowerShell 执行失败').trim();
          reject(new Error(errMsg));
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function buildDetachedNodeScriptPayload(nodeExe, scriptPath, childArgs = []) {
  if (process.platform !== 'win32') {
    throw new Error('一键脱离进程树重启安装仅支持 Windows。');
  }
  const commandLine = buildWindowsCommandLine(nodeExe, [scriptPath, ...(Array.isArray(childArgs) ? childArgs : [])]);
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root\\cimv2 -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    '$cmd = $env:KUPA_PS_CMDLINE',
    'if (-not $cmd) { throw "Missing KUPA_PS_CMDLINE" }',
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $si }',
    'if ($res.ReturnValue -ne 0) { throw ("Win32_Process.Create failed with code " + $res.ReturnValue) }',
    'Write-Output $res.ProcessId',
  ].join('\n');
  return { psScript, envVars: { KUPA_PS_CMDLINE: commandLine } };
}

function spawnDetachedNodeScript(nodeExe, scriptPath, childArgs = []) {
  const { psScript, envVars } = buildDetachedNodeScriptPayload(nodeExe, scriptPath, childArgs);
  return runWindowsPowerShell(psScript, {
    envVars,
    timeout: 15000,
  });
}

async function spawnDetachedNodeScriptAsync(nodeExe, scriptPath, childArgs = []) {
  const { psScript, envVars } = buildDetachedNodeScriptPayload(nodeExe, scriptPath, childArgs);
  return await runWindowsPowerShellAsync(psScript, {
    envVars,
    timeout: 15000,
  });
}

function isValidStandaloneNodeExe(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  const trimmed = candidatePath.trim().replace(/^"|"$/g, '');
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (path.basename(lower) !== 'node.exe') return false;
  if (lower.includes('antigravity')) return false;
  try {
    return fs.existsSync(trimmed) && fs.statSync(trimmed).isFile();
  } catch (_e) {
    return false;
  }
}

function resolveRealNodeExecutable() {
  if (!process.versions?.electron && isValidStandaloneNodeExe(process.execPath)) {
    return process.execPath;
  }
  if (process.platform !== 'win32') {
    return '';
  }

  const now = Date.now();
  if (nodeExeCache.at > 0) {
    if (nodeExeCache.value && now - nodeExeCache.at < NODE_EXE_CACHE_TTL_MS && fs.existsSync(nodeExeCache.value)) {
      return nodeExeCache.value;
    }
    if (!nodeExeCache.value && now - nodeExeCache.at < NODE_EXE_CACHE_TTL_MS) {
      return '';
    }
  }

  const cacheAndReturn = (found) => {
    nodeExeCache = { at: now, value: found || '' };
    return nodeExeCache.value;
  };

  // 先做纯 O(1) 常见固定路径检查，命中则完全避免拉起 where.exe 子进程
  const fixedCandidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'node.exe') : '',
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'node', 'node.exe') : '',
    process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, 'node.exe') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'scoop', 'shims', 'node.exe') : '',
  ];
  for (const candidate of fixedCandidates) {
    if (isValidStandaloneNodeExe(candidate)) {
      return cacheAndReturn(candidate);
    }
  }

  try {
    const res = child_process.spawnSync('where.exe', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const candidate = line.trim();
        if (isValidStandaloneNodeExe(candidate)) {
          return cacheAndReturn(candidate);
        }
      }
    }
  } catch (_e) {}

  return cacheAndReturn('');
}

function readAsarPackageVersion(asarPathOrLegacy, maybeAsarPath) {
  const asarPath = typeof asarPathOrLegacy === 'string' ? asarPathOrLegacy : maybeAsarPath;
  if (!asarPath || typeof asarPath !== 'string') return '';
  let fd = null;
  try {
    fd = fs.openSync(asarPath, 'r');
    const sizeBuf = Buffer.alloc(8);
    if (fs.readSync(fd, sizeBuf, 0, 8, 0) < 8) return '';
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > 64 * 1024 * 1024) return '';
    const headerBuf = Buffer.alloc(headerSize);
    if (fs.readSync(fd, headerBuf, 0, headerSize, 8) < headerSize) return '';
    const jsonLen = headerBuf.readUInt32LE(4);
    if (jsonLen < 2 || 8 + jsonLen > headerSize) return '';
    const header = JSON.parse(headerBuf.subarray(8, 8 + jsonLen).toString('utf8'));
    const entry = header?.files?.['package.json'];
    if (!entry || typeof entry !== 'object') return '';
    let rawJson = '';
    if (entry.unpacked) {
      const unpackedPath = path.join(`${asarPath}.unpacked`, 'package.json');
      if (!fs.existsSync(unpackedPath)) return '';
      rawJson = fs.readFileSync(unpackedPath, 'utf8');
    } else {
      const size = Number(entry.size);
      const offset = Number(entry.offset);
      if (!Number.isFinite(size) || size <= 0 || size > 512 * 1024 || !Number.isFinite(offset) || offset < 0) {
        return '';
      }
      const pkgBuf = Buffer.alloc(size);
      if (fs.readSync(fd, pkgBuf, 0, size, 8 + headerSize + offset) < size) return '';
      rawJson = pkgBuf.toString('utf8');
    }
    const pkg = JSON.parse(rawJson);
    return typeof pkg?.version === 'string' ? pkg.version : '';
  } catch (_e) {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_e) {}
    }
  }
}

module.exports = {
  NODE_EXE_CACHE_TTL_MS,
  encodePsUtf8Base64,
  quoteWindowsArg,
  buildWindowsCommandLine,
  runWindowsPowerShell,
  runWindowsPowerShellAsync,
  spawnDetachedNodeScript,
  spawnDetachedNodeScriptAsync,
  isValidStandaloneNodeExe,
  resolveRealNodeExecutable,
  readAsarPackageVersion,
  _resetNodeExeCache,
};

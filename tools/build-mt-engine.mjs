#!/usr/bin/env node
/**
 * Build helper for Kupa MT Engine (`native/kupa-mt-engine/kupa_mt_engine.cpp`).
 *
 * Compiles a standalone zero-dependency Win64 native engine (~310 KB) with VS 2022 MSVC
 * against llama.cpp b8672 C API headers, and optionally deploys it + minimal CUDA 13.1
 * core DLLs into the local plugin data directory (`<cnDataDir>/local-mt/hymt3/kupa-engine`).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SRC_FILE = path.join(REPO_ROOT, 'native', 'kupa-mt-engine', 'kupa_mt_engine.cpp');

const HEADER_URLS = [
  ['llama.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/include/llama.h'],
  ['ggml.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/include/ggml.h'],
  ['gguf.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/include/gguf.h'],
  ['ggml-cpu.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/include/ggml-cpu.h'],
  ['ggml-alloc.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/include/ggml-alloc.h'],
  ['ggml-backend.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/include/ggml-backend.h'],
  ['ggml-opt.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/include/ggml-opt.h'],
  ['ggml-backend-impl.h', 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b8672/ggml/src/ggml-backend-impl.h'],
];

function findVcVars64() {
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  if (fs.existsSync(vswhere)) {
    const installPath = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], {
      encoding: 'utf8',
    }).trim();
    const candidate = path.join(installPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
    if (fs.existsSync(candidate)) return candidate;
  }
  const fallback = 'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat';
  if (fs.existsSync(fallback)) return fallback;
  throw new Error('未检测到 Visual Studio 2022 C++ 编译工具链 (vcvars64.bat)');
}

function ensureHeaders(incDir) {
  fs.mkdirSync(incDir, { recursive: true });
  for (const [name, url] of HEADER_URLS) {
    const dst = path.join(incDir, name);
    if (fs.existsSync(dst) && fs.statSync(dst).size > 200) continue;
    execFileSync('curl.exe', ['-sSL', '--retry', '6', '--retry-all-errors', '--retry-delay', '1', '-o', dst, url], {
      stdio: 'inherit',
    });
  }
}

function parseArgs(argv) {
  const opts = {
    outExe: '',
    includeDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) opts.outExe = path.resolve(argv[++i]);
    else if (argv[i] === '--include-dir' && argv[i + 1]) opts.includeDir = path.resolve(argv[++i]);
  }
  if (!opts.outExe) {
    opts.outExe = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'prompt-injector', 'cn-toolkit', 'local-mt', 'hymt3', 'kupa-engine', 'kupa-mt-engine.exe');
  }
  if (!opts.includeDir) {
    opts.includeDir = path.join(os.tmpdir(), 'kupa-mt-headers-b8672');
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const vcvars = findVcVars64();
ensureHeaders(opts.includeDir);
fs.mkdirSync(path.dirname(opts.outExe), { recursive: true });

const objPath = path.join(os.tmpdir(), 'kupa_mt_engine.obj');
const batPath = path.join(os.tmpdir(), `kupa_mt_build_${process.pid}.cmd`);
const batBody = [
  '@echo off',
  `call "${vcvars}" >nul`,
  'if errorlevel 1 exit /b %errorlevel%',
  `cl /nologo /utf-8 /std:c++20 /O2 /EHsc /I"${opts.includeDir}" /Fo"${objPath}" "${SRC_FILE}" /Fe:"${opts.outExe}" ws2_32.lib`,
  'exit /b %errorlevel%',
].join('\r\n');
fs.writeFileSync(batPath, batBody, 'utf8');
const res = spawnSync('cmd.exe', ['/d', '/c', batPath], { stdio: 'inherit' });
try { if (fs.existsSync(batPath)) fs.unlinkSync(batPath); } catch {}
try { if (fs.existsSync(objPath)) fs.unlinkSync(objPath); } catch {}
if (res.status !== 0) {
  process.exit(res.status || 1);
}
const st = fs.statSync(opts.outExe);
console.log(JSON.stringify({ built: opts.outExe, bytes: st.size, kb: Number((st.size / 1024).toFixed(1)) }));

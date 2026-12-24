'use strict';

/**
 * Kupa CN Toolkit — High-Quality Built-In Offline Translation Engine (`lib/local-hymt.cjs`).
 *
 * - Powered by Tencent Hunyuan Hy-MT3-1.8B (Apache-2.0, GGUF Q4_K_M, ~1.26 GB) via:
 *   1) Auto-reused local Ollama (if running and already has a `hy-mt3`/`hy-mt2` model pulled), or
 *   2) Built-in managed `llama-server` (official ggml-org/llama.cpp b13559 Vulkan/CPU binary, ~29 MB)
 *      bound strictly to 127.0.0.1 on an ephemeral port with 5-minute idle auto-unload.
 * - Strict streaming SHA-256 + exact byte-length verification on both model and runtime downloads,
 *   with automatic HuggingFace -> hf-mirror.com fallback for mainland China networks.
 * - Uses official Hy-MT3 zero-system-prompt user instruction templates and placeholder-locking rules.
 */

const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { getCnDataDir } = require('./runtime-config.cjs');

const HYMT3_PROFILE_ID = 'hymt3';
const HYMT3_MODEL_ID = 'tencent-hy-mt3-1.8b-q4_k_m';
const HYMT3_MODEL_LABEL = '混元 Hy-MT3 1.8B';
const HYMT3_IDLE_TIMEOUT_MS = 30 * 60_000;
const HYMT3_KUPA_SLEEP_IDLE_SEC = 60;
const HYMT3_KUPA_EXIT_IDLE_SEC = 3600;
const HYMT3_LLAMA_SLEEP_IDLE_SEC = 180;
const HYMT3_CALL_TIMEOUT_MS = 45_000;
const HYMT3_STARTUP_TIMEOUT_MS = 40_000;
const HYMT3_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const HYMT3_BATCH_CONCURRENCY = 2;
const HYMT3_NATIVE_BATCH_CHUNK = 8;
const OLLAMA_PROBE_TTL_MS = 30_000;
const OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

const HYMT3_MODEL_SPEC = Object.freeze({
  key: 'model',
  name: 'Hy-MT3-1.8B-Q4_K_M.gguf',
  size: 1348432160,
  sha256: 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942',
  urls: Object.freeze([
    'https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf',
    'https://hf-mirror.com/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf',
  ]),
});

const LLAMA_RELEASE_TAG = 'b13559';
const LLAMA_RUNTIME_SPECS = Object.freeze({
  'win32-x64-vulkan': Object.freeze({
    key: 'runtime',
    id: 'win32-x64-vulkan',
    accel: 'Vulkan GPU',
    archiveType: 'zip',
    serverExe: 'llama-server.exe',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-win-vulkan-x64.zip`,
    size: 31118973,
    sha256: '4d21c498e36e6ae685ad5a42deffb3b1824957e4fce7b522069fa341ee137031',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-win-vulkan-x64.zip`,
    ]),
  }),
  'win32-x64-cpu': Object.freeze({
    key: 'runtime',
    id: 'win32-x64-cpu',
    accel: 'CPU',
    archiveType: 'zip',
    serverExe: 'llama-server.exe',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-win-cpu-x64.zip`,
    size: 27737702,
    sha256: '12006875947be52fd210d0b764162e86838ad7624d6e837f9978f5da8a8c8344',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-win-cpu-x64.zip`,
    ]),
  }),
  'win32-arm64-vulkan': Object.freeze({
    key: 'runtime',
    id: 'win32-arm64-vulkan',
    accel: 'Vulkan GPU',
    archiveType: 'zip',
    serverExe: 'llama-server.exe',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-win-vulkan-arm64.zip`,
    size: 19293171,
    sha256: '413994b3eb450b4db89fc56f01a6074bb28d733e9cdbe5e39a9d05991b804a2e',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-win-vulkan-arm64.zip`,
    ]),
  }),
  'win32-arm64-cpu': Object.freeze({
    key: 'runtime',
    id: 'win32-arm64-cpu',
    accel: 'CPU',
    archiveType: 'zip',
    serverExe: 'llama-server.exe',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-win-cpu-arm64.zip`,
    size: 15559559,
    sha256: 'f70430b18f0005572e36eca161ea98446b8ec534d576eba19bdd8195831c28cd',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-win-cpu-arm64.zip`,
    ]),
  }),
  'darwin-arm64': Object.freeze({
    key: 'runtime',
    id: 'darwin-arm64',
    accel: 'Metal GPU',
    archiveType: 'tar.gz',
    serverExe: 'llama-server',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-macos-arm64.tar.gz`,
    size: 17874912,
    sha256: '59fdff6b7407771bbeb3cfe7122fcb908193905ff8b2046467a87391c9f19d44',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-macos-arm64.tar.gz`,
    ]),
  }),
  'linux-x64-vulkan': Object.freeze({
    key: 'runtime',
    id: 'linux-x64-vulkan',
    accel: 'Vulkan GPU',
    archiveType: 'tar.gz',
    serverExe: 'llama-server',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-vulkan-x64.tar.gz`,
    size: 29481739,
    sha256: '54c47b58beee834979eab8ea12c7aa6a79c899b93dce2e9dc19c5991dd9c5a6f',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-vulkan-x64.tar.gz`,
    ]),
  }),
  'linux-x64-cpu': Object.freeze({
    key: 'runtime',
    id: 'linux-x64-cpu',
    accel: 'CPU',
    archiveType: 'tar.gz',
    serverExe: 'llama-server',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-x64.tar.gz`,
    size: 24812690,
    sha256: 'd631ae492143ce7c059d2625c33a729a91aa22a75b2c14392dee2ccea6b79ecb',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-x64.tar.gz`,
    ]),
  }),
  'linux-arm64': Object.freeze({
    key: 'runtime',
    id: 'linux-arm64',
    accel: 'CPU',
    archiveType: 'tar.gz',
    serverExe: 'llama-server',
    name: `llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-arm64.tar.gz`,
    size: 20214011,
    sha256: '26f4b72cd67496696aa20777aa7920829bc33f42b44e5841a2d013d00f2e9500',
    urls: Object.freeze([
      `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE_TAG}/llama-${LLAMA_RELEASE_TAG}-bin-ubuntu-arm64.tar.gz`,
    ]),
  }),
});

let downloadState = {
  inFlight: null,
  downloading: false,
  downloadedBytes: 0,
  totalBytes: HYMT3_MODEL_SPEC.size,
  currentFile: '',
  phase: '', // 'runtime' | 'model'
  error: '',
  abortController: null,
  cancelRequested: false,
};

let activeServer = null; // { child, port, baseUrl, dir, accel, readyPromise, activeCount, lastUsedAt }
let serverIdleTimer = null;
let exitHookRegistered = false;
let ollamaProbeCache = { at: 0, running: false, model: '' };

function hasWindowsVulkanLoader() {
  if (process.platform !== 'win32') return false;
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return fs.existsSync(path.join(sysRoot, 'System32', 'vulkan-1.dll'));
}

function hasLinuxVulkanLoader() {
  if (process.platform !== 'linux') return false;
  return (
    fs.existsSync('/usr/lib/x86_64-linux-gnu/libvulkan.so.1') ||
    fs.existsSync('/usr/lib64/libvulkan.so.1') ||
    fs.existsSync('/usr/lib/libvulkan.so.1')
  );
}

function resolveRuntimeSpec({ platform = process.platform, arch = process.arch, preferCpu = false } = {}) {
  if (platform === 'win32') {
    if (arch === 'arm64') {
      return !preferCpu && hasWindowsVulkanLoader()
        ? LLAMA_RUNTIME_SPECS['win32-arm64-vulkan']
        : LLAMA_RUNTIME_SPECS['win32-arm64-cpu'];
    }
    return !preferCpu && hasWindowsVulkanLoader()
      ? LLAMA_RUNTIME_SPECS['win32-x64-vulkan']
      : LLAMA_RUNTIME_SPECS['win32-x64-cpu'];
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return LLAMA_RUNTIME_SPECS['darwin-arm64'];
  }
  if (platform === 'linux') {
    if (arch === 'arm64') return LLAMA_RUNTIME_SPECS['linux-arm64'];
    return !preferCpu && hasLinuxVulkanLoader()
      ? LLAMA_RUNTIME_SPECS['linux-x64-vulkan']
      : LLAMA_RUNTIME_SPECS['linux-x64-cpu'];
  }
  return null;
}

function getHyMtDir(overrideDataDir) {
  return path.join(getCnDataDir(overrideDataDir), 'local-mt', 'hymt3');
}

function getHyMtBinDir(overrideDataDir) {
  return path.join(getHyMtDir(overrideDataDir), 'bin');
}

function getRuntimeMarkerPath(binDir) {
  return path.join(binDir, 'runtime-meta.json');
}

function getModelFilePath(overrideDataDir) {
  return path.join(getHyMtDir(overrideDataDir), HYMT3_MODEL_SPEC.name);
}

function isHyMtModelName(modelName) {
  return /(?:^|[\s:/_-])hy-?mt(?:1\.5|2|3)?(?:$|[\s:/_.-])/i.test(String(modelName || '').trim());
}

/**
 * Official Hy-MT3 zero-system-prompt user instruction builder.
 * Shared with `lib/llm-translation.cjs` when Custom API / Ollama runs any Hy-MT model.
 */
function buildHyMtUserPrompt(text, { mode = 'thought' } = {}) {
  const src = String(text || '').trim();
  if (!src) return '';
  if (mode === 'title') {
    return (
      '将以下对话标题翻译为简洁自然的简体中文短标题（保留常见技术专有名词），注意只需要输出翻译后的结果，不要加引号或额外解释：\n\n' +
      src
    );
  }
  if (/__KDC\d+__/.test(src)) {
    return (
      '将以下文本翻译为简体中文，必须原样保留所有 __KDC0__、__KDC1__ 等代码占位符，注意只需要输出翻译后的结果，不要额外解释：\n\n' +
      src
    );
  }
  return `将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n${src}`;
}

function cleanHyMtOutput(rawText, { mode = 'thought' } = {}) {
  let out = String(rawText || '');
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  out = out.replace(/^```(?:text|markdown|zh|chinese)?\s*\r?\n/i, '').replace(/\r?\n```$/, '').trim();
  if (mode === 'title') {
    out = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)[0] || '';
    out = out.replace(/^[「『"“'‘]+|[」』"”'’。]+$/g, '').trim();
  }
  return out;
}

function resolveCuda13DllDir(cudaBinDir) {
  if (process.platform !== 'win32') return '';
  const candidates = [
    cudaBinDir,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', 'lib', 'ollama', 'cuda_v13') : '',
    process.env.CUDA_PATH ? path.join(process.env.CUDA_PATH, 'bin') : '',
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'cublas64_13.dll')) && fs.existsSync(path.join(dir, 'cublasLt64_13.dll'))) {
        return dir;
      }
    } catch {}
  }
  return '';
}

function inspectKupaMtEngine(overrideDataDir) {
  const empty = { available: false, exePath: '', binDir: '', cudaDllDir: '', accel: '' };
  if (process.platform !== 'win32' || process.arch !== 'x64') return empty;
  const engDir = path.join(getHyMtDir(overrideDataDir), 'kupa-engine');
  const exePath = path.join(engDir, 'kupa-mt-engine.exe');
  const binDir = path.join(engDir, 'cuda-bin');
  try {
    if (
      !fs.existsSync(exePath) ||
      !fs.existsSync(path.join(binDir, 'llama.dll')) ||
      !fs.existsSync(path.join(binDir, 'ggml.dll')) ||
      !fs.existsSync(path.join(binDir, 'ggml-base.dll')) ||
      !fs.existsSync(path.join(binDir, 'ggml-cuda.dll'))
    ) {
      return empty;
    }
    const cudaDllDir = resolveCuda13DllDir(binDir);
    if (!cudaDllDir) return empty;
    return {
      available: true,
      exePath,
      binDir,
      cudaDllDir: cudaDllDir === binDir ? '' : cudaDllDir,
      accel: 'CUDA VMM 极速底座',
    };
  } catch {
    return empty;
  }
}

function inspectInstalledHyMt(overrideDataDir) {
  const dir = getHyMtDir(overrideDataDir);
  const binDir = getHyMtBinDir(overrideDataDir);
  const runtimeSpec = resolveRuntimeSpec();
  const modelPath = path.join(dir, HYMT3_MODEL_SPEC.name);
  const kupaEngine = inspectKupaMtEngine(overrideDataDir);

  let modelReady = false;
  let modelBytes = 0;
  try {
    const st = fs.statSync(modelPath);
    if (st.isFile() && st.size === HYMT3_MODEL_SPEC.size) {
      modelReady = true;
      modelBytes = st.size;
    }
  } catch {}

  let runtimeReady = false;
  let runtimeBytes = 0;
  let runtimeAccel = runtimeSpec ? runtimeSpec.accel : '';
  let serverExePath = '';
  try {
    const meta = JSON.parse(fs.readFileSync(getRuntimeMarkerPath(binDir), 'utf8'));
    const exeName = meta?.serverExe || runtimeSpec?.serverExe || (process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    const cand = path.join(binDir, exeName);
    if (meta?.releaseTag === LLAMA_RELEASE_TAG && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      runtimeReady = true;
      runtimeBytes = Number(meta.archiveSize || runtimeSpec?.size || 0);
      runtimeAccel = String(meta.accel || runtimeAccel || 'CPU');
      serverExePath = cand;
    }
  } catch {}

  if (kupaEngine.available) {
    runtimeReady = true;
    runtimeAccel = kupaEngine.accel;
  }

  const totalBytes = HYMT3_MODEL_SPEC.size + (runtimeSpec ? runtimeSpec.size : 0);
  const installedBytes = modelBytes + (runtimeReady ? (runtimeSpec ? runtimeSpec.size : runtimeBytes) : 0);
  return {
    ready: modelReady && runtimeReady,
    modelReady,
    runtimeReady,
    runtimeSupported: Boolean(runtimeSpec) || kupaEngine.available,
    runtimeSpec,
    runtimeAccel,
    serverExePath,
    kupaEngine,
    modelPath,
    installedBytes,
    totalBytes,
  };
}

function pickBestOllamaHyMtModel(modelNames) {
  const list = (Array.isArray(modelNames) ? modelNames : [])
    .map((m) => String(m || '').trim())
    .filter((m) => /hy-?mt[23]/i.test(m));
  if (list.length === 0) return '';
  list.sort((a, b) => {
    const score = (n) => {
      let s = 0;
      if (/hy-?mt3/i.test(n)) s += 100;
      if (/1\.8b/i.test(n)) s += 20;
      else if (/7b/i.test(n)) s += 10;
      return s;
    };
    return score(b) - score(a);
  });
  return list[0];
}

async function probeOllamaHyMt({ fetchFn = null, force = false } = {}) {
  const now = Date.now();
  if (!force && ollamaProbeCache.at > 0 && now - ollamaProbeCache.at < OLLAMA_PROBE_TTL_MS) {
    return { running: ollamaProbeCache.running, model: ollamaProbeCache.model };
  }
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    ollamaProbeCache = { at: now, running: false, model: '' };
    return { running: false, model: '' };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 500) : null;
  try {
    const res = await doFetch(`${OLLAMA_BASE_URL}/api/tags`, {
      method: 'GET',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res || !res.ok) {
      ollamaProbeCache = { at: now, running: false, model: '' };
      return { running: false, model: '' };
    }
    const json = await res.json().catch(() => null);
    const names = Array.isArray(json?.models) ? json.models.map((m) => m?.name || m?.model || '') : [];
    const matched = pickBestOllamaHyMtModel(names);
    ollamaProbeCache = { at: now, running: true, model: matched };
    return { running: true, model: matched };
  } catch {
    ollamaProbeCache = { at: now, running: false, model: '' };
    return { running: false, model: '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getHyMtStatus({ dataDir } = {}) {
  const disk = inspectInstalledHyMt(dataDir);
  const ollamaModel = ollamaProbeCache.running ? ollamaProbeCache.model : '';
  const usingOllama = !disk.ready && Boolean(ollamaModel);
  const ready = disk.ready || usingOllama;
  const totalBytes = downloadState.downloading ? downloadState.totalBytes : disk.totalBytes;
  const downloadedBytes = downloadState.downloading
    ? downloadState.downloadedBytes
    : ready
      ? totalBytes
      : disk.installedBytes;
  const progressPct = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;

  return {
    profile: HYMT3_PROFILE_ID,
    ready,
    modelReady: disk.modelReady,
    runtimeReady: disk.runtimeReady,
    runtimeSupported: disk.runtimeSupported,
    downloading: downloadState.downloading,
    downloadedBytes,
    totalBytes,
    progressPct: ready ? 100 : progressPct,
    currentFile: downloadState.downloading ? downloadState.currentFile : '',
    phase: downloadState.downloading ? downloadState.phase : '',
    workerRunning: Boolean(activeServer && activeServer.child && activeServer.child.exitCode === null),
    backend: usingOllama ? 'ollama' : activeServer?.accel || disk.runtimeAccel || 'llama-server',
    ollamaModel,
    modelId: usingOllama ? `ollama:${ollamaModel}` : HYMT3_MODEL_ID,
    modelLabel: usingOllama ? `本机 Ollama (${ollamaModel})` : HYMT3_MODEL_LABEL,
    modelDir: getHyMtDir(dataDir),
    error: downloadState.error,
  };
}

function validateHttpsDownloadUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    throw new Error(`非法下载地址: ${rawUrl}`);
  }
  if (u.protocol !== 'https:') {
    throw new Error(`仅允许 HTTPS 安全下载: ${rawUrl}`);
  }
  return u.toString();
}

async function fetchFollowHttps(url, { fetchFn, signal, maxRedirects = 6 } = {}) {
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前运行时不支持网络下载');
  }
  let current = validateHttpsDownloadUrl(url);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await doFetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'Kupa-CN-Toolkit/2.9' },
      ...(signal ? { signal } : {}),
    });
    if (res && res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location') || '';
      if (!loc) throw new Error(`下载重定向缺少目标地址 (HTTP ${res.status})`);
      current = validateHttpsDownloadUrl(new URL(loc, current).toString());
      continue;
    }
    return res;
  }
  throw new Error('下载重定向次数过多');
}

async function downloadVerifiedFile(
  spec,
  destPath,
  { fetchFn, timeoutMs, onChunkBytes, onController, isCanceled } = {}
) {
  const urls = Array.isArray(spec.urls) && spec.urls.length > 0 ? spec.urls : [];
  if (urls.length === 0) throw new Error(`缺少 ${spec.name} 下载地址`);

  let lastErr = null;
  for (let uIdx = 0; uIdx < urls.length; uIdx++) {
    const url = urls[uIdx];
    if (typeof isCanceled === 'function' && isCanceled()) {
      throw Object.assign(new Error('已取消 Hy-MT3 离线模型下载'), { canceled: true });
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (typeof onController === 'function') onController(controller);
    const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const partPath = `${destPath}.${process.pid}.${Date.now()}.part`;
    let outStream = null;
    let attemptWritten = 0;

    try {
      const res = await fetchFollowHttps(url, {
        fetchFn,
        signal: controller ? controller.signal : undefined,
      });
      if (!res || !res.ok) {
        throw new Error(`下载 ${spec.name} 失败 (HTTP ${res ? res.status : 'error'})`);
      }

      const hash = crypto.createHash('sha256');
      if (res.body && typeof res.body.getReader === 'function') {
        outStream = fs.createWriteStream(partPath);
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(buf);
          attemptWritten += buf.byteLength;
          if (typeof onChunkBytes === 'function') onChunkBytes(buf.byteLength);
          if (!outStream.write(buf)) {
            await new Promise((r) => outStream.once('drain', r));
          }
        }
        await new Promise((resolve, reject) => {
          outStream.once('error', reject);
          outStream.end(resolve);
        });
        outStream = null;
      } else {
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        hash.update(buf);
        attemptWritten = buf.byteLength;
        if (typeof onChunkBytes === 'function') onChunkBytes(attemptWritten);
        fs.writeFileSync(partPath, buf);
      }

      const digest = hash.digest('hex');
      if (spec.sha256 && digest !== spec.sha256) {
        throw new Error(`校验 ${spec.name} SHA-256 失败，已中止安装`);
      }
      if (spec.size > 0 && attemptWritten !== spec.size) {
        throw new Error(`校验 ${spec.name} 文件体积不符，已中止安装`);
      }
      fs.renameSync(partPath, destPath);
      return;
    } catch (err) {
      if (outStream) {
        try { outStream.destroy(); } catch {}
      }
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {}
      // Rewind progress contributed by failed mirror before trying fallback mirror
      if (attemptWritten > 0 && typeof onChunkBytes === 'function') {
        onChunkBytes(-attemptWritten);
      }
      if (err && (err.canceled || (err.name === 'AbortError' && typeof isCanceled === 'function' && isCanceled()))) {
        throw Object.assign(new Error('已取消 Hy-MT3 离线模型下载'), { canceled: true });
      }
      if (err && err.name === 'AbortError') {
        lastErr = new Error(`下载 ${spec.name} 超时，请检查网络或代理后重试`);
      } else {
        lastErr = err;
      }
      // Checksum mismatch indicates corruption rather than mirror unreachability — stop immediately
      if (/SHA-256|体积不符/.test(String(lastErr?.message || ''))) {
        throw lastErr;
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof onController === 'function') onController(null);
    }
  }
  throw lastErr || new Error(`下载 ${spec.name} 失败`);
}

function isRuntimeNeededFile(baseName, serverExe) {
  const lower = String(baseName || '').toLowerCase();
  if (!lower) return false;
  if (lower === serverExe.toLowerCase()) return true;
  if (lower.endsWith('.dll') || lower.endsWith('.dylib') || /\.so(?:\.\d+)*$/.test(lower)) return true;
  if (lower === 'license' || lower === 'license.txt') return true;
  return false;
}

async function installLlamaRuntimeArchive(archivePath, binDir, runtimeSpec) {
  const stageDir = `${binDir}.stage.${process.pid}.${Date.now()}`;
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    if (runtimeSpec.archiveType === 'zip') {
      const { extractZipEntries } = await import('./zip-codec.mjs');
      const zipBuf = fs.readFileSync(archivePath);
      const entries = extractZipEntries(zipBuf, {
        maxEntries: 500,
        maxBytes: 256 * 1024 * 1024,
        rejectEmpty: true,
        label: 'llama.cpp 运行时包',
        entryFilter: (_rel, segments) => isRuntimeNeededFile(segments[segments.length - 1], runtimeSpec.serverExe),
      });
      let foundServer = false;
      for (const ent of entries) {
        if (ent.isDir || !ent.data) continue;
        const baseName = ent.segments[ent.segments.length - 1];
        if (!isRuntimeNeededFile(baseName, runtimeSpec.serverExe)) continue;
        const dest = path.join(stageDir, baseName);
        fs.writeFileSync(dest, ent.data);
        if (baseName.toLowerCase() === runtimeSpec.serverExe.toLowerCase()) {
          foundServer = true;
          if (process.platform !== 'win32') {
            try { fs.chmodSync(dest, 0o755); } catch {}
          }
        }
      }
      if (!foundServer) {
        throw new Error(`运行时压缩包中未找到 ${runtimeSpec.serverExe}`);
      }
    } else {
      const unpackDir = `${stageDir}.tar`;
      fs.mkdirSync(unpackDir, { recursive: true });
      try {
        execFileSync('tar', ['-xzf', archivePath, '-C', unpackDir], { stdio: 'ignore', timeout: 60_000 });
        let foundServer = false;
        const walkCopy = (curDir) => {
          for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
            const full = path.join(curDir, ent.name);
            if (ent.isDirectory()) {
              walkCopy(full);
            } else if (isRuntimeNeededFile(ent.name, runtimeSpec.serverExe)) {
              const dest = path.join(stageDir, ent.name);
              if (ent.isSymbolicLink()) {
                const target = fs.readlinkSync(full);
                if (!path.isAbsolute(target) && !target.includes('..')) {
                  try { fs.unlinkSync(dest); } catch {}
                  fs.symlinkSync(target, dest);
                }
              } else {
                fs.copyFileSync(full, dest);
                if (ent.name.toLowerCase() === runtimeSpec.serverExe.toLowerCase()) {
                  foundServer = true;
                  try { fs.chmodSync(dest, 0o755); } catch {}
                }
              }
            }
          }
        };
        walkCopy(unpackDir);
        if (!foundServer) {
          throw new Error(`运行时压缩包中未找到 ${runtimeSpec.serverExe}`);
        }
      } finally {
        try { fs.rmSync(unpackDir, { recursive: true, force: true }); } catch {}
      }
    }

    fs.writeFileSync(
      getRuntimeMarkerPath(stageDir),
      JSON.stringify(
        {
          releaseTag: LLAMA_RELEASE_TAG,
          specId: runtimeSpec.id,
          accel: runtimeSpec.accel,
          serverExe: runtimeSpec.serverExe,
          archiveSize: runtimeSpec.size,
          installedAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n',
      'utf8'
    );

    stopHyMtServer();
    if (fs.existsSync(binDir)) {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, binDir);
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

async function downloadHyMtModel({
  dataDir,
  fetchFn,
  timeoutMs = HYMT3_DOWNLOAD_TIMEOUT_MS,
  onProgress,
  skipRuntime = false,
} = {}) {
  if (downloadState.inFlight) {
    return downloadState.inFlight;
  }

  const disk = inspectInstalledHyMt(dataDir);
  const runtimeSpec = disk.runtimeSpec;
  if (!skipRuntime && !runtimeSpec) {
    throw new Error(`当前平台 (${process.platform}/${process.arch}) 暂不支持内置 llama-server，可使用本机 Ollama 运行 Hy-MT3`);
  }

  const totalBytes = HYMT3_MODEL_SPEC.size + (!skipRuntime && runtimeSpec ? runtimeSpec.size : 0);
  let completedBytes = (disk.modelReady ? HYMT3_MODEL_SPEC.size : 0) + (!skipRuntime && disk.runtimeReady && runtimeSpec ? runtimeSpec.size : 0);

  downloadState = {
    inFlight: null,
    downloading: true,
    downloadedBytes: completedBytes,
    totalBytes,
    currentFile: '',
    phase: '',
    error: '',
    abortController: null,
    cancelRequested: false,
  };

  const emitProgress = (delta) => {
    completedBytes = Math.max(0, Math.min(totalBytes, completedBytes + delta));
    downloadState.downloadedBytes = completedBytes;
    if (typeof onProgress === 'function') {
      try { onProgress(getHyMtStatus({ dataDir })); } catch {}
    }
  };

  const run = (async () => {
    const dir = getHyMtDir(dataDir);
    const binDir = getHyMtBinDir(dataDir);
    let tmpArchive = '';
    try {
      fs.mkdirSync(dir, { recursive: true });

      // Step 1: Download & extract llama-server runtime (~18-30 MB)
      if (!skipRuntime && runtimeSpec && !disk.runtimeReady) {
        downloadState.phase = 'runtime';
        downloadState.currentFile = runtimeSpec.name;
        tmpArchive = path.join(dir, `${runtimeSpec.name}.download`);
        await downloadVerifiedFile(runtimeSpec, tmpArchive, {
          fetchFn,
          timeoutMs: Math.min(timeoutMs, 5 * 60_000),
          onController: (ctrl) => { downloadState.abortController = ctrl; },
          isCanceled: () => downloadState.cancelRequested,
          onChunkBytes: emitProgress,
        });
        await installLlamaRuntimeArchive(tmpArchive, binDir, runtimeSpec);
        try { fs.unlinkSync(tmpArchive); } catch {}
        tmpArchive = '';
      }

      // Step 2: Download verified Hy-MT3-1.8B-Q4_K_M.gguf (~1.26 GB)
      if (!disk.modelReady) {
        downloadState.phase = 'model';
        downloadState.currentFile = HYMT3_MODEL_SPEC.name;
        const modelPath = path.join(dir, HYMT3_MODEL_SPEC.name);
        await downloadVerifiedFile(HYMT3_MODEL_SPEC, modelPath, {
          fetchFn,
          timeoutMs,
          onController: (ctrl) => { downloadState.abortController = ctrl; },
          isCanceled: () => downloadState.cancelRequested,
          onChunkBytes: emitProgress,
        });
      }

      downloadState.downloading = false;
      downloadState.currentFile = '';
      downloadState.phase = '';
      downloadState.error = '';
      downloadState.abortController = null;
      return getHyMtStatus({ dataDir });
    } catch (err) {
      if (tmpArchive) {
        try { if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive); } catch {}
      }
      downloadState.downloading = false;
      downloadState.currentFile = '';
      downloadState.phase = '';
      downloadState.abortController = null;
      if (err?.canceled || downloadState.cancelRequested) {
        downloadState.error = '';
        return { ...getHyMtStatus({ dataDir }), canceled: true };
      }
      downloadState.error = err?.message || 'Hy-MT3 离线模型下载失败';
      throw err;
    } finally {
      downloadState.inFlight = null;
    }
  })();

  downloadState.inFlight = run;
  return run;
}

function cancelHyMtDownload({ dataDir } = {}) {
  const wasDownloading = Boolean(downloadState.downloading || downloadState.inFlight);
  downloadState.cancelRequested = true;
  if (downloadState.abortController) {
    try { downloadState.abortController.abort(); } catch {}
    downloadState.abortController = null;
  }
  downloadState.downloading = false;
  downloadState.currentFile = '';
  downloadState.phase = '';
  downloadState.error = '';
  return { ...getHyMtStatus({ dataDir }), canceled: wasDownloading };
}

function clearServerIdleTimer() {
  if (serverIdleTimer) {
    clearTimeout(serverIdleTimer);
    serverIdleTimer = null;
  }
}

function stopHyMtServer() {
  clearServerIdleTimer();
  const srv = activeServer;
  activeServer = null;
  if (srv && srv.child) {
    try {
      srv.child.kill();
    } catch {}
  }
}

function scheduleServerIdleUnload(idleTimeoutMs = HYMT3_IDLE_TIMEOUT_MS) {
  clearServerIdleTimer();
  if (!activeServer || !(idleTimeoutMs > 0)) return;
  serverIdleTimer = setTimeout(() => {
    serverIdleTimer = null;
    if (activeServer && activeServer.activeCount === 0) {
      stopHyMtServer();
    }
  }, idleTimeoutMs);
  serverIdleTimer.unref?.();
}

function removeHyMtModel({ dataDir } = {}) {
  if (downloadState.downloading) {
    throw new Error('Hy-MT3 离线模型正在下载中，请先取消或等待完成');
  }
  stopHyMtServer();
  const dir = getHyMtDir(dataDir);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  downloadState.error = '';
  downloadState.downloadedBytes = 0;
  return getHyMtStatus({ dataDir });
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('无法分配本地推理端口'));
      });
    });
  });
}

async function waitForLlamaHealth(baseUrl, child, { fetchFn, timeoutMs = HYMT3_STARTUP_TIMEOUT_MS, getStderr } = {}) {
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const tail = typeof getStderr === 'function' ? getStderr().trim() : '';
      throw new Error(`Hy-MT3 推理服务提前退出 (code ${child.exitCode})${tail ? `: ${tail.slice(-180)}` : ''}`);
    }
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const t = controller ? setTimeout(() => controller.abort(), 800) : null;
      try {
        const res = await doFetch(`${baseUrl}/health`, {
          method: 'GET',
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (res && res.ok) {
          const j = await res.json().catch(() => ({}));
          if (!j || j.status === 'ok' || res.status === 200) return;
        }
      } finally {
        if (t) clearTimeout(t);
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 180));
  }
  throw new Error('Hy-MT3 本地推理服务启动超时');
}

async function launchManagedServer(
  disk,
  { gpuLayers = 'auto', startSleeping = false, spawnImpl = spawn, fetchFn, timeoutMs = HYMT3_STARTUP_TIMEOUT_MS } = {}
) {
  const port = await allocateLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const useKupaVmm = Boolean(disk.kupaEngine?.available && gpuLayers !== '0');

  let exePath;
  let spawnCwd;
  let args;
  if (useKupaVmm) {
    exePath = disk.kupaEngine.exePath;
    spawnCwd = path.dirname(exePath);
    args = [
      '--model',
      disk.modelPath,
      '--bin-dir',
      disk.kupaEngine.binDir,
      ...(disk.kupaEngine.cudaDllDir ? ['--cuda-dll-dir', disk.kupaEngine.cudaDllDir] : []),
      '--port',
      String(port),
      '--ctx-size',
      '4096',
      '--parallel',
      '4',
      '--n-gpu-layers',
      '99',
      '--sleep-idle-seconds',
      String(HYMT3_KUPA_SLEEP_IDLE_SEC),
      '--exit-idle-seconds',
      String(HYMT3_KUPA_EXIT_IDLE_SEC),
      '--parent-pid',
      String(process.pid),
      ...(startSleeping ? ['--start-sleeping'] : []),
    ];
  } else {
    exePath = disk.serverExePath;
    if (!exePath) {
      throw new Error('未检测到可用的 Hy-MT3 推理引擎');
    }
    spawnCwd = path.dirname(exePath);
    const isCpu = String(gpuLayers) === '0';
    args = isCpu
      ? [
          '--model',
          disk.modelPath,
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--ctx-size',
          '2048',
          '--parallel',
          String(HYMT3_BATCH_CONCURRENCY),
          '--n-gpu-layers',
          '0',
          '--no-warmup',
          '--sleep-idle-seconds',
          String(HYMT3_LLAMA_SLEEP_IDLE_SEC),
          '--jinja',
          '--no-webui',
          '--log-disable',
        ]
      : [
          '--model',
          disk.modelPath,
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
          '--ctx-size',
          '4096',
          '--parallel',
          '4',
          '--fit',
          'off',
          '--n-gpu-layers',
          String(gpuLayers),
          '--flash-attn',
          'on',
          '--no-kv-unified',
          '--no-warmup',
          '--sleep-idle-seconds',
          String(HYMT3_LLAMA_SLEEP_IDLE_SEC),
          '--jinja',
          '--no-webui',
          '--log-disable',
        ];
  }

  const child = spawnImpl(exePath, args, {
    cwd: spawnCwd,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  if (child && Number.isInteger(child.pid) && child.pid > 0 && typeof os.setPriority === 'function') {
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {}
  }

  let stderrTail = '';
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + String(chunk || '')).slice(-2048);
  });

  const entry = {
    child,
    port,
    baseUrl,
    dir: path.dirname(disk.modelPath),
    engineKind: useKupaVmm ? 'kupa-mt-cuda-vmm' : 'llama-server',
    supportsBatch: useKupaVmm,
    accel: useKupaVmm ? disk.kupaEngine.accel : gpuLayers === '0' ? 'CPU' : disk.runtimeAccel || 'GPU',
    readyPromise: null,
    activeCount: 0,
    lastUsedAt: Date.now(),
  };

  child.once('exit', () => {
    if (activeServer === entry) {
      activeServer = null;
      clearServerIdleTimer();
    }
  });

  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      try { stopHyMtServer(); } catch {}
    });
  }

  try {
    await waitForLlamaHealth(baseUrl, child, { fetchFn, timeoutMs, getStderr: () => stderrTail });
    return entry;
  } catch (err) {
    try { child.kill(); } catch {}
    throw err;
  }
}

async function ensureServerReady(
  dataDir,
  { startSleeping = false, spawnImpl = spawn, fetchFn, timeoutMs = HYMT3_STARTUP_TIMEOUT_MS } = {}
) {
  const dir = getHyMtDir(dataDir);
  if (activeServer && activeServer.dir === dir && activeServer.child && activeServer.child.exitCode === null) {
    if (activeServer.readyPromise) return activeServer.readyPromise;
    return activeServer;
  }
  stopHyMtServer();

  const disk = inspectInstalledHyMt(dataDir);
  if (!disk.ready) {
    throw new Error('尚未下载 Hy-MT3 1.8B 离线模型，请在面板「调整引擎 → 离线模型」点击下载');
  }

  const startPromise = (async () => {
    const useGpuFirst = Boolean(disk.kupaEngine?.available || (disk.runtimeAccel && disk.runtimeAccel !== 'CPU'));
    try {
      const srv = await launchManagedServer(disk, {
        gpuLayers: useGpuFirst ? 'auto' : '0',
        startSleeping,
        spawnImpl,
        fetchFn,
        timeoutMs,
      });
      activeServer = srv;
      return srv;
    } catch (firstErr) {
      if (!useGpuFirst) throw firstErr;
      // If custom CUDA VMM engine failed and llama-server exists, retry llama-server GPU first, then CPU
      if (disk.kupaEngine?.available && disk.serverExePath) {
        try {
          const fallbackDisk = { ...disk, kupaEngine: { available: false } };
          const srvFallback = await launchManagedServer(fallbackDisk, {
            gpuLayers: 'auto',
            startSleeping: false,
            spawnImpl,
            fetchFn,
            timeoutMs,
          });
          activeServer = srvFallback;
          return srvFallback;
        } catch {}
      }
      if (!disk.serverExePath) throw firstErr;
      // Broken Vulkan/GPU driver fallback: retry once in pure CPU mode
      const srvCpu = await launchManagedServer(disk, {
        gpuLayers: '0',
        startSleeping: false,
        spawnImpl,
        fetchFn,
        timeoutMs,
      });
      activeServer = srvCpu;
      return srvCpu;
    }
  })();

  const placeholder = { dir, child: { exitCode: null }, readyPromise: startPromise, activeCount: 0 };
  activeServer = placeholder;
  try {
    const readySrv = await startPromise;
    readySrv.readyPromise = null;
    activeServer = readySrv;
    return readySrv;
  } catch (err) {
    if (activeServer === placeholder) activeServer = null;
    throw err;
  }
}

async function callHyMtChatEndpoint(baseUrl, { model = 'hy-mt3', prompt, mode = 'thought', fetchFn, timeoutMs = HYMT3_CALL_TIMEOUT_MS, isOllama = false } = {}) {
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前运行时不支持网络请求');
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const maxTokens = mode === 'title' ? 96 : Math.min(2048, Math.max(192, Math.ceil(String(prompt || '').length * 2.2)));
    const endpoint = isOllama ? `${baseUrl}/api/chat` : `${baseUrl}/v1/chat/completions`;
    const payload = isOllama
      ? {
          model,
          stream: false,
          keep_alive: '5m',
          messages: [{ role: 'user', content: prompt }],
          options: {
            temperature: 0.25,
            top_p: 0.6,
            top_k: 20,
            repeat_penalty: 1.05,
            num_predict: maxTokens,
          },
        }
      : {
          model,
          stream: false,
          temperature: 0.25,
          top_p: 0.6,
          top_k: 20,
          repeat_penalty: 1.05,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
        };

    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res || !res.ok) {
      const errText = await res?.text?.().catch(() => '') || '';
      throw new Error(`Hy-MT3 推理失败 (HTTP ${res ? res.status : 'error'})${errText ? `: ${errText.slice(0, 140)}` : ''}`);
    }
    const json = await res.json();
    const rawContent = isOllama
      ? json?.message?.content
      : json?.choices?.[0]?.message?.content;
    return cleanHyMtOutput(rawContent, { mode });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Hy-MT3 离线翻译超时');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function callHyMtBatchEndpoint(baseUrl, { prompts, mode = 'thought', fetchFn, timeoutMs = HYMT3_CALL_TIMEOUT_MS } = {}) {
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前运行时不支持网络请求');
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const maxLen = prompts.reduce((m, p) => Math.max(m, String(p || '').length), 0);
    const maxTokens = mode === 'title' ? 96 : Math.min(2048, Math.max(192, Math.ceil(maxLen * 2.2)));
    const res = await doFetch(`${baseUrl}/v1/translate-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        prompts,
        max_tokens: maxTokens,
        temperature: 0.25,
        top_p: 0.6,
        top_k: 20,
        repeat_penalty: 1.05,
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res || !res.ok) {
      const errText = await res?.text?.().catch(() => '') || '';
      const err = new Error(`Hy-MT3 批量推理失败 (HTTP ${res ? res.status : 'error'})${errText ? `: ${errText.slice(0, 140)}` : ''}`);
      err.httpStatus = res ? res.status : 0;
      throw err;
    }
    const json = await res.json();
    const list = Array.isArray(json?.translations) ? json.translations : [];
    return prompts.map((_p, i) => cleanHyMtOutput(list[i] || '', { mode }));
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Hy-MT3 离线翻译超时');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function warmupHyMtServer({ dataDir, startSleeping = false, fetchFn = null, spawnImpl = spawn } = {}) {
  const disk = inspectInstalledHyMt(dataDir);
  if (!disk.ready) {
    return { ok: false, reason: 'not_ready' };
  }
  const srv = await ensureServerReady(dataDir, {
    startSleeping,
    spawnImpl,
    fetchFn,
    timeoutMs: HYMT3_STARTUP_TIMEOUT_MS,
  });
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (!startSleeping && typeof doFetch === 'function' && srv?.baseUrl) {
    try {
      if (srv.engineKind === 'kupa-mt-cuda-vmm') {
        await doFetch(`${srv.baseUrl}/wake`, { method: 'POST' });
      } else {
        await doFetch(`${srv.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: HYMT3_MODEL_ID,
            stream: false,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
      }
    } catch {}
  }
  srv.lastUsedAt = Date.now();
  const effectiveIdle =
    srv.engineKind === 'kupa-mt-cuda-vmm'
      ? (HYMT3_KUPA_EXIT_IDLE_SEC + 120) * 1000
      : HYMT3_IDLE_TIMEOUT_MS;
  scheduleServerIdleUnload(effectiveIdle);
  return { ok: true, engineKind: srv.engineKind, accel: srv.accel };
}

async function translateBatchHyMt(
  texts,
  {
    dataDir,
    mode = 'thought',
    timeoutMs = HYMT3_CALL_TIMEOUT_MS,
    idleTimeoutMs = undefined,
    fetchFn = null,
    spawnImpl = spawn,
    allowOllama = true,
  } = {}
) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return {
      translations: [],
      engine: 'local',
      profile: HYMT3_PROFILE_ID,
      modelId: HYMT3_MODEL_ID,
      modelLabel: HYMT3_MODEL_LABEL,
    };
  }

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : HYMT3_CALL_TIMEOUT_MS;

  // Prefer local managed Hy-MT3 when downloaded; otherwise auto-reuse Ollama if it already has Hy-MT3/Hy-MT2
  const disk = inspectInstalledHyMt(dataDir);
  let targetBaseUrl = '';
  let isOllama = false;
  let modelId = HYMT3_MODEL_ID;
  let modelLabel = HYMT3_MODEL_LABEL;
  let srv = null;

  if (disk.ready) {
    clearServerIdleTimer();
    srv = await ensureServerReady(dataDir, {
      spawnImpl,
      fetchFn,
      timeoutMs: Math.min(HYMT3_STARTUP_TIMEOUT_MS, Math.max(8_000, effectiveTimeout)),
    });
    targetBaseUrl = srv.baseUrl;
    srv.activeCount += 1;
  } else if (allowOllama) {
    const ol = await probeOllamaHyMt({ fetchFn });
    if (ol.running && ol.model) {
      targetBaseUrl = OLLAMA_BASE_URL;
      isOllama = true;
      modelId = `ollama:${ol.model}`;
      modelLabel = `本机 Ollama (${ol.model})`;
    }
  }

  if (!targetBaseUrl) {
    throw new Error('尚未下载 Hy-MT3 1.8B 离线模型，请在面板「调整引擎 → 离线模型」点击下载（约 1.28 GB）');
  }

  const out = new Array(texts.length).fill('');
  try {
    let usedNativeBatch = false;
    if (srv && srv.supportsBatch && !isOllama) {
      const activeItems = [];
      for (let i = 0; i < texts.length; i++) {
        const src = String(texts[i] ?? '').trim();
        if (src) activeItems.push({ idx: i, src, prompt: buildHyMtUserPrompt(src, { mode }) });
      }
      try {
        for (let off = 0; off < activeItems.length; off += HYMT3_NATIVE_BATCH_CHUNK) {
          const slice = activeItems.slice(off, off + HYMT3_NATIVE_BATCH_CHUNK);
          const translatedSlice = await callHyMtBatchEndpoint(targetBaseUrl, {
            prompts: slice.map((it) => it.prompt),
            mode,
            fetchFn,
            timeoutMs: effectiveTimeout,
          });
          for (let j = 0; j < slice.length; j++) {
            out[slice[j].idx] = translatedSlice[j] || slice[j].src;
          }
        }
        usedNativeBatch = true;
      } catch (batchErr) {
        if (batchErr?.httpStatus !== 404) throw batchErr;
      }
    }

    if (!usedNativeBatch) {
      let cursor = 0;
      const workerCount = Math.min(HYMT3_BATCH_CONCURRENCY, texts.length);
      async function runWorker() {
        while (cursor < texts.length) {
          const idx = cursor++;
          const src = String(texts[idx] ?? '').trim();
          if (!src) {
            out[idx] = '';
            continue;
          }
          const prompt = buildHyMtUserPrompt(src, { mode });
          const translated = await callHyMtChatEndpoint(targetBaseUrl, {
            model: isOllama ? modelId.replace(/^ollama:/, '') : HYMT3_MODEL_ID,
            prompt,
            mode,
            fetchFn,
            timeoutMs: effectiveTimeout,
            isOllama,
          });
          out[idx] = translated || src;
        }
      }
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }
  } finally {
    if (srv) {
      srv.activeCount = Math.max(0, srv.activeCount - 1);
      srv.lastUsedAt = Date.now();
      const nextIdle = Number.isFinite(Number(idleTimeoutMs))
        ? Number(idleTimeoutMs)
        : srv.engineKind === 'kupa-mt-cuda-vmm'
          ? (HYMT3_KUPA_EXIT_IDLE_SEC + 120) * 1000
          : HYMT3_IDLE_TIMEOUT_MS;
      scheduleServerIdleUnload(nextIdle);
    }
  }

  return {
    translations: out,
    engine: 'local',
    profile: HYMT3_PROFILE_ID,
    modelId,
    modelLabel,
  };
}

function _resetHyMtTestState() {
  stopHyMtServer();
  ollamaProbeCache = { at: 0, running: false, model: '' };
  downloadState = {
    inFlight: null,
    downloading: false,
    downloadedBytes: 0,
    totalBytes: HYMT3_MODEL_SPEC.size,
    currentFile: '',
    phase: '',
    error: '',
    abortController: null,
    cancelRequested: false,
  };
}

module.exports = {
  HYMT3_PROFILE_ID,
  HYMT3_MODEL_ID,
  HYMT3_MODEL_LABEL,
  HYMT3_MODEL_SPEC,
  LLAMA_RELEASE_TAG,
  LLAMA_RUNTIME_SPECS,
  resolveRuntimeSpec,
  getHyMtDir,
  getModelFilePath,
  isHyMtModelName,
  buildHyMtUserPrompt,
  cleanHyMtOutput,
  inspectKupaMtEngine,
  inspectInstalledHyMt,
  probeOllamaHyMt,
  getHyMtStatus,
  downloadHyMtModel,
  cancelHyMtDownload,
  removeHyMtModel,
  warmupHyMtServer,
  translateBatchHyMt,
  stopHyMtServer,
  _resetHyMtTestState,
};

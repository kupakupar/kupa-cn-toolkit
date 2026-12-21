'use strict';

/**
 * Kupa CN Toolkit — Built-in Offline Small-Model Translation Engine (`lib/local-mt.cjs`).
 *
 * - Powered by Mozilla Firefox's production Bergamot WASM (v3.0) + en->zh-Hans (v2.2) int8 Marian NMT.
 * - Zero Ollama, zero Python, zero API key, zero rate limit, zero Antigravity ToS risk.
 * - Downloads ~56 MB of verified assets on demand directly from Mozilla's official CDN with strict
 *   SHA-256 checksum verification into `<cnDataDir>/local-mt/` (survives plugin upgrades).
 * - Runs inference in an isolated `node:worker_threads` worker and auto-unloads after 5 min idle.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { PLUGIN_ROOT, getCnDataDir } = require('./runtime-config.cjs');
const localHyMt = require('./local-hymt.cjs');

const LOCAL_MT_PROFILES = Object.freeze(['hymt3', 'bergamot']);
const DEFAULT_LOCAL_MT_PROFILE = 'hymt3';
const LOCAL_MT_MODEL_ID = 'mozilla-bergamot-en-zh-v2.2';
const LOCAL_MT_MODEL_LABEL = 'Bergamot v2.2';

function normalizeLocalMtProfile(raw, fallback = DEFAULT_LOCAL_MT_PROFILE) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'hymt3' || s === 'bergamot') return s;
  return fallback === 'bergamot' ? 'bergamot' : DEFAULT_LOCAL_MT_PROFILE;
}

function getLocalMtModelMeta(profile = DEFAULT_LOCAL_MT_PROFILE) {
  const p = normalizeLocalMtProfile(profile);
  if (p === 'hymt3') {
    return {
      profile: 'hymt3',
      modelId: localHyMt.HYMT3_MODEL_ID,
      modelLabel: localHyMt.HYMT3_MODEL_LABEL,
    };
  }
  return {
    profile: 'bergamot',
    modelId: LOCAL_MT_MODEL_ID,
    modelLabel: LOCAL_MT_MODEL_LABEL,
  };
}
const LOCAL_MT_CDN_BASE = 'https://firefox-settings-attachments.cdn.mozilla.net/';
const LOCAL_MT_IDLE_TIMEOUT_MS = 5 * 60_000;
const LOCAL_MT_CALL_TIMEOUT_MS = 30_000;
const LOCAL_MT_DOWNLOAD_TIMEOUT_MS = 180_000;

const LOCAL_MT_FILES = Object.freeze([
  Object.freeze({
    key: 'wasm',
    name: 'bergamot-translator-3.0.wasm',
    loc: 'main-workspace/translations-wasm/05082c31-aee8-4249-9e01-c1865afd7520.wasm',
    size: 4960506,
    sha256: 'a3a89d9ad0a4ed8f27bf3e403701b23f5709816f6376438503f2fa5b0182c2dc',
  }),
  Object.freeze({
    key: 'model',
    name: 'model.enzh.intgemm.alphas.bin',
    loc: 'main-workspace/translations-models/a7ff7d5e-e67e-406c-a34b-a7edea35b10e.bin',
    size: 43849787,
    sha256: '4e5accc141373565ddc8fa1565bceaa8d0c3482a82cab8131c719ebcc6c2157c',
  }),
  Object.freeze({
    key: 'srcvocab',
    name: 'srcvocab.enzh.spm',
    loc: 'main-workspace/translations-models/ea98c52c-58dc-45d5-af23-38f2b029d020.spm',
    size: 806952,
    sha256: 'bd9b65504acc6d9726dd281f7defc2adb7c2c22d0688fe2f84697de25197c8c5',
  }),
  Object.freeze({
    key: 'trgvocab',
    name: 'trgvocab.enzh.spm',
    loc: 'main-workspace/translations-models/bddbda68-d4d2-4317-a0a1-119caa47525e.spm',
    size: 772004,
    sha256: 'aded6993c36e440284d11cec3f6b8aef9c0e43188a772d80be342a713adf223d',
  }),
  Object.freeze({
    key: 'lex',
    name: 'lex.50.50.enzh.s2t.bin',
    loc: 'main-workspace/translations-models/da8fccc0-31df-4665-9703-96d36606e019.bin',
    size: 6506248,
    sha256: '4a5e5827788060f1d718a8132b69440929387514a045796e9b77f935db68c055',
  }),
]);

const LOCAL_MT_TOTAL_BYTES = LOCAL_MT_FILES.reduce((sum, f) => sum + f.size, 0);
const LOCAL_MT_GLUE_PATH = path.join(PLUGIN_ROOT, 'vendor', 'bergamot', 'bergamot-translator.js');
const LOCAL_MT_WORKER_PATH = path.join(__dirname, 'local-mt-worker.cjs');

let downloadState = {
  inFlight: null,
  downloading: false,
  downloadedBytes: 0,
  totalBytes: LOCAL_MT_TOTAL_BYTES,
  currentFile: '',
  error: '',
  abortController: null,
  cancelRequested: false,
};

let activeWorker = null;
let activeWorkerDir = '';
let workerReadyPromise = null;
let workerIdleTimer = null;
let workerReqSeq = 0;
const workerPending = new Map();

function getLocalMtDir(overrideDataDir) {
  return path.join(getCnDataDir(overrideDataDir), 'local-mt');
}

function inspectInstalledFiles(modelDir) {
  let installedBytes = 0;
  let readyCount = 0;
  for (const spec of LOCAL_MT_FILES) {
    const filePath = path.join(modelDir, spec.name);
    try {
      const st = fs.statSync(filePath);
      if (st.isFile() && st.size === spec.size) {
        readyCount += 1;
        installedBytes += st.size;
      }
    } catch {
      // missing file
    }
  }
  const glueReady = fs.existsSync(LOCAL_MT_GLUE_PATH);
  return {
    ready: glueReady && readyCount === LOCAL_MT_FILES.length,
    glueReady,
    readyCount,
    totalFiles: LOCAL_MT_FILES.length,
    installedBytes,
  };
}

function getBergamotStatus({ dataDir } = {}) {
  const modelDir = getLocalMtDir(dataDir);
  const disk = inspectInstalledFiles(modelDir);
  const downloadedBytes = downloadState.downloading ? downloadState.downloadedBytes : disk.installedBytes;
  const totalBytes = LOCAL_MT_TOTAL_BYTES;
  const progressPct = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
  return {
    profile: 'bergamot',
    ready: disk.ready,
    glueReady: disk.glueReady,
    downloading: downloadState.downloading,
    downloadedBytes,
    totalBytes,
    progressPct: disk.ready ? 100 : progressPct,
    currentFile: downloadState.downloading ? downloadState.currentFile : '',
    phase: downloadState.downloading ? 'model' : '',
    workerRunning: Boolean(activeWorker),
    backend: 'wasm-cpu',
    ollamaModel: '',
    modelId: LOCAL_MT_MODEL_ID,
    modelLabel: LOCAL_MT_MODEL_LABEL,
    modelDir,
    error: downloadState.error,
  };
}

function getLocalMtStatus({ dataDir, profile = DEFAULT_LOCAL_MT_PROFILE } = {}) {
  const activeProfile = normalizeLocalMtProfile(profile);
  const bergamot = getBergamotStatus({ dataDir });
  const hymt3 = localHyMt.getHyMtStatus({ dataDir });
  const active = activeProfile === 'bergamot' ? bergamot : hymt3;
  return {
    ...active,
    activeProfile,
    profiles: { hymt3, bergamot },
  };
}

async function refreshLocalMtOllamaStatus({ fetchFn = null, force = false } = {}) {
  return localHyMt.probeOllamaHyMt({ fetchFn, force });
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

async function downloadSingleAsset(spec, modelDir, { fetchFn, onChunkBytes, timeoutMs, onController, isCanceled } = {}) {
  const finalPath = path.join(modelDir, spec.name);
  try {
    const st = fs.statSync(finalPath);
    if (st.isFile() && st.size === spec.size && sha256File(finalPath) === spec.sha256) {
      onChunkBytes(spec.size);
      return;
    }
  } catch {
    // proceed to download
  }

  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前运行时不支持网络下载');
  }

  const url = `${LOCAL_MT_CDN_BASE}${spec.loc}`;
  if (typeof isCanceled === 'function' && isCanceled()) {
    throw Object.assign(new Error('已取消本地离线小模型下载'), { canceled: true });
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (typeof onController === 'function') onController(controller);
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const partPath = `${finalPath}.${process.pid}.${Date.now()}.part`;
  let outStream = null;
  try {
    const res = await doFetch(url, {
      method: 'GET',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res || !res.ok) {
      throw new Error(`下载 ${spec.name} 失败 (HTTP ${res ? res.status : 'error'})`);
    }
    const hash = crypto.createHash('sha256');
    let written = 0;

    if (res.body && typeof res.body.getReader === 'function') {
      outStream = fs.createWriteStream(partPath);
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        hash.update(buf);
        written += buf.byteLength;
        onChunkBytes(buf.byteLength);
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
      written = buf.byteLength;
      onChunkBytes(written);
      fs.writeFileSync(partPath, buf);
    }

    const digest = hash.digest('hex');
    if (digest !== spec.sha256) {
      throw new Error(`校验 ${spec.name} SHA-256 失败，已中止安装`);
    }
    if (spec.size > 0 && written !== spec.size) {
      throw new Error(`校验 ${spec.name} 文件体积不符，已中止安装`);
    }
    fs.renameSync(partPath, finalPath);
  } catch (err) {
    if (outStream) {
      try { outStream.destroy(); } catch {}
    }
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {}
    if (err && (err.canceled || (err.name === 'AbortError' && typeof isCanceled === 'function' && isCanceled()))) {
      throw Object.assign(new Error('已取消本地离线小模型下载'), { canceled: true });
    }
    if (err && err.name === 'AbortError') {
      throw new Error(`下载 ${spec.name} 超时，请稍后重试`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (typeof onController === 'function') onController(null);
  }
}

async function downloadLocalMtModel({ dataDir, profile = DEFAULT_LOCAL_MT_PROFILE, fetchFn, timeoutMs = LOCAL_MT_DOWNLOAD_TIMEOUT_MS, onProgress } = {}) {
  const targetProfile = normalizeLocalMtProfile(profile);
  if (targetProfile === 'hymt3') {
    const res = await localHyMt.downloadHyMtModel({
      dataDir,
      fetchFn,
      timeoutMs: timeoutMs !== LOCAL_MT_DOWNLOAD_TIMEOUT_MS ? timeoutMs : undefined,
      onProgress: typeof onProgress === 'function' ? () => onProgress(getLocalMtStatus({ dataDir, profile: 'hymt3' })) : undefined,
    });
    const status = getLocalMtStatus({ dataDir, profile: 'hymt3' });
    return res?.canceled ? { ...status, canceled: true } : status;
  }

  if (downloadState.inFlight) {
    return downloadState.inFlight;
  }
  const modelDir = getLocalMtDir(dataDir);
  if (!fs.existsSync(LOCAL_MT_GLUE_PATH)) {
    throw new Error('插件缺少 vendor/bergamot/bergamot-translator.js 运行时文件');
  }

  downloadState = {
    inFlight: null,
    downloading: true,
    downloadedBytes: 0,
    totalBytes: LOCAL_MT_TOTAL_BYTES,
    currentFile: '',
    error: '',
    abortController: null,
    cancelRequested: false,
  };

  const run = (async () => {
    try {
      fs.mkdirSync(modelDir, { recursive: true });
      let completedBytes = 0;
      for (const spec of LOCAL_MT_FILES) {
        if (downloadState.cancelRequested) {
          throw Object.assign(new Error('已取消本地离线小模型下载'), { canceled: true });
        }
        downloadState.currentFile = spec.name;
        await downloadSingleAsset(spec, modelDir, {
          fetchFn,
          timeoutMs,
          onController: (ctrl) => {
            downloadState.abortController = ctrl;
          },
          isCanceled: () => downloadState.cancelRequested,
          onChunkBytes: (delta) => {
            completedBytes += delta;
            downloadState.downloadedBytes = Math.min(LOCAL_MT_TOTAL_BYTES, completedBytes);
            if (typeof onProgress === 'function') {
              try {
                onProgress(getLocalMtStatus({ dataDir, profile: 'bergamot' }));
              } catch {}
            }
          },
        });
      }
      downloadState.downloading = false;
      downloadState.currentFile = '';
      downloadState.error = '';
      downloadState.abortController = null;
      return getLocalMtStatus({ dataDir, profile: 'bergamot' });
    } catch (err) {
      downloadState.downloading = false;
      downloadState.currentFile = '';
      downloadState.abortController = null;
      if (err?.canceled || downloadState.cancelRequested) {
        downloadState.error = '';
        return { ...getLocalMtStatus({ dataDir, profile: 'bergamot' }), canceled: true };
      }
      downloadState.error = err?.message || '离线小模型下载失败';
      throw err;
    } finally {
      downloadState.inFlight = null;
    }
  })();

  downloadState.inFlight = run;
  return run;
}

function cancelLocalMtDownload({ dataDir, profile = DEFAULT_LOCAL_MT_PROFILE } = {}) {
  const targetProfile = normalizeLocalMtProfile(profile);
  const hyRes = localHyMt.cancelHyMtDownload({ dataDir });
  const wasBergamot = Boolean(downloadState.downloading || downloadState.inFlight);
  downloadState.cancelRequested = true;
  if (downloadState.abortController) {
    try {
      downloadState.abortController.abort();
    } catch {}
    downloadState.abortController = null;
  }
  downloadState.downloading = false;
  downloadState.currentFile = '';
  downloadState.error = '';
  return { ...getLocalMtStatus({ dataDir, profile: targetProfile }), canceled: Boolean(wasBergamot || hyRes?.canceled) };
}

function clearWorkerIdleTimer() {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
}

function rejectAllWorkerPending(err) {
  for (const [, entry] of workerPending.entries()) {
    clearTimeout(entry.timer);
    entry.reject(err);
  }
  workerPending.clear();
}

function stopLocalMtWorker() {
  localHyMt.stopHyMtServer();
  clearWorkerIdleTimer();
  const w = activeWorker;
  activeWorker = null;
  activeWorkerDir = '';
  workerReadyPromise = null;
  rejectAllWorkerPending(new Error('本地离线翻译线程已停止'));
  if (w) {
    try {
      w.postMessage({ type: 'shutdown' });
    } catch {}
    const killTimer = setTimeout(() => {
      try {
        void w.terminate();
      } catch {}
    }, 600);
    killTimer.unref?.();
  }
}

function scheduleWorkerIdleUnload(idleTimeoutMs = LOCAL_MT_IDLE_TIMEOUT_MS) {
  clearWorkerIdleTimer();
  if (!activeWorker || !(idleTimeoutMs > 0)) return;
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = null;
    if (workerPending.size === 0 && activeWorker) {
      stopLocalMtWorker();
    }
  }, idleTimeoutMs);
  workerIdleTimer.unref?.();
}

function removeLocalMtModel({ dataDir, profile = DEFAULT_LOCAL_MT_PROFILE } = {}) {
  const targetProfile = normalizeLocalMtProfile(profile);
  if (targetProfile === 'hymt3') {
    localHyMt.removeHyMtModel({ dataDir });
    return getLocalMtStatus({ dataDir, profile: 'hymt3' });
  }
  if (downloadState.downloading) {
    throw new Error('模型正在下载中，请等待完成或稍后再清理');
  }
  // Only stop Bergamot worker without disturbing Hy-MT3 directory
  clearWorkerIdleTimer();
  const w = activeWorker;
  activeWorker = null;
  activeWorkerDir = '';
  workerReadyPromise = null;
  rejectAllWorkerPending(new Error('本地离线翻译线程已停止'));
  if (w) {
    try { w.postMessage({ type: 'shutdown' }); } catch {}
    const killTimer = setTimeout(() => { try { void w.terminate(); } catch {} }, 600);
    killTimer.unref?.();
  }
  const modelDir = getLocalMtDir(dataDir);
  if (fs.existsSync(modelDir)) {
    for (const spec of LOCAL_MT_FILES) {
      const p = path.join(modelDir, spec.name);
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    }
    try {
      for (const ent of fs.readdirSync(modelDir)) {
        if (ent.endsWith('.part')) {
          try { fs.unlinkSync(path.join(modelDir, ent)); } catch {}
        }
      }
      if (fs.readdirSync(modelDir).length === 0) {
        fs.rmdirSync(modelDir);
      }
    } catch {}
  }
  downloadState.error = '';
  downloadState.downloadedBytes = 0;
  return getLocalMtStatus({ dataDir, profile: 'bergamot' });
}

function ensureWorkerReady(modelDir, { workerFactory = null, timeoutMs = 20_000 } = {}) {
  if (activeWorker && activeWorkerDir === modelDir && workerReadyPromise) {
    return workerReadyPromise;
  }
  if (activeWorker) {
    stopLocalMtWorker();
  }

  const filesMap = {};
  for (const f of LOCAL_MT_FILES) filesMap[f.key] = f.name;
  const workerData = {
    gluePath: LOCAL_MT_GLUE_PATH,
    modelDir,
    files: filesMap,
  };

  const w = typeof workerFactory === 'function'
    ? workerFactory(LOCAL_MT_WORKER_PATH, { workerData })
    : new Worker(LOCAL_MT_WORKER_PATH, { workerData });

  activeWorker = w;
  activeWorkerDir = modelDir;

  workerReadyPromise = new Promise((resolve, reject) => {
    let settled = false;
    const initTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        stopLocalMtWorker();
        reject(new Error('本地离线小模型初始化超时'));
      }
    }, timeoutMs);
    initTimer.unref?.();

    const finishOk = () => {
      if (settled) return;
      settled = true;
      clearTimeout(initTimer);
      resolve(w);
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(initTimer);
      reject(err);
    };

    w.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        finishOk();
        return;
      }
      if (msg.type === 'init-error') {
        const err = new Error(msg.error || '本地离线小模型加载失败');
        stopLocalMtWorker();
        finishErr(err);
        return;
      }
      if (msg.type === 'result' || msg.type === 'error') {
        const entry = workerPending.get(msg.id);
        if (!entry) return;
        workerPending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.type === 'error') {
          entry.reject(new Error(msg.error || '本地离线翻译执行失败'));
        } else {
          entry.resolve(Array.isArray(msg.translations) ? msg.translations : []);
        }
      }
    });

    w.on('error', (err) => {
      if (activeWorker !== w) return;
      const e = err instanceof Error ? err : new Error(String(err || '本地离线翻译线程异常'));
      stopLocalMtWorker();
      finishErr(e);
    });

    w.on('exit', (code) => {
      if (activeWorker !== w) return;
      const e = new Error(`本地离线翻译线程已退出 (code ${code ?? 'unknown'})`);
      activeWorker = null;
      activeWorkerDir = '';
      workerReadyPromise = null;
      clearWorkerIdleTimer();
      rejectAllWorkerPending(e);
      finishErr(e);
    });
  });

  return workerReadyPromise;
}

async function translateBatchLocalMt(
  texts,
  {
    dataDir,
    profile = DEFAULT_LOCAL_MT_PROFILE,
    mode = 'thought',
    timeoutMs = LOCAL_MT_CALL_TIMEOUT_MS,
    idleTimeoutMs = LOCAL_MT_IDLE_TIMEOUT_MS,
    workerFactory = null,
    fetchFn = null,
    spawnImpl = undefined,
    allowOllama = true,
  } = {}
) {
  const effectiveProfile = typeof workerFactory === 'function' ? 'bergamot' : normalizeLocalMtProfile(profile);
  if (effectiveProfile === 'hymt3') {
    return localHyMt.translateBatchHyMt(texts, {
      dataDir,
      mode,
      timeoutMs,
      idleTimeoutMs,
      fetchFn,
      ...(spawnImpl ? { spawnImpl } : {}),
      allowOllama,
    });
  }

  if (!Array.isArray(texts) || texts.length === 0) {
    return {
      translations: [],
      engine: 'local',
      profile: 'bergamot',
      modelId: LOCAL_MT_MODEL_ID,
      modelLabel: LOCAL_MT_MODEL_LABEL,
    };
  }
  const modelDir = getLocalMtDir(dataDir);
  if (!workerFactory) {
    const status = inspectInstalledFiles(modelDir);
    if (!status.ready) {
      throw new Error('尚未下载 Bergamot 极轻离线模型，请在面板「调整引擎 → 离线模型」点击下载（约 56 MB）');
    }
  }

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : LOCAL_MT_CALL_TIMEOUT_MS;

  clearWorkerIdleTimer();
  const w = await ensureWorkerReady(modelDir, {
    workerFactory,
    timeoutMs: Math.min(20_000, Math.max(800, effectiveTimeout)),
  });

  const id = ++workerReqSeq;

  const translations = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (workerPending.has(id)) {
        workerPending.delete(id);
        stopLocalMtWorker();
        reject(new Error('本地离线小模型翻译超时'));
      }
    }, effectiveTimeout);
    timer.unref?.();

    workerPending.set(id, { resolve, reject, timer });
    try {
      w.postMessage({ type: 'translate', id, texts });
    } catch (err) {
      workerPending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });

  scheduleWorkerIdleUnload(idleTimeoutMs);
  return {
    translations,
    engine: 'local',
    profile: 'bergamot',
    modelId: LOCAL_MT_MODEL_ID,
    modelLabel: LOCAL_MT_MODEL_LABEL,
  };
}

module.exports = {
  LOCAL_MT_PROFILES,
  DEFAULT_LOCAL_MT_PROFILE,
  LOCAL_MT_MODEL_ID,
  LOCAL_MT_MODEL_LABEL,
  normalizeLocalMtProfile,
  getLocalMtModelMeta,
  getLocalMtStatus,
  refreshLocalMtOllamaStatus,
  downloadLocalMtModel,
  cancelLocalMtDownload,
  removeLocalMtModel,
  translateBatchLocalMt,
  stopLocalMtWorker,
};

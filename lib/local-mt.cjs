'use strict';

/**
 * Kupa CN Toolkit — Built-in Offline Translation Engine Facade (`lib/local-mt.cjs`).
 *
 * Powered exclusively by Tencent Hunyuan `Hy-MT3-1.8B` (Q4_K_M GGUF, Apache-2.0) via `lib/local-hymt.cjs`:
 * - Zero API key, zero rate limit, zero Antigravity ToS risk.
 * - Auto-reuses local Ollama when `hy-mt3`/`hy-mt2` is installed, otherwise manages a loopback-only
 *   `llama-server` (Vulkan/Metal GPU accelerated with automatic CPU fallback) and auto-unloads after 5 min idle.
 * - Legacy Mozilla Bergamot v2.2 runtime was retired in v3.0.0; `removeLocalMtModel` also cleans any
 *   leftover Bergamot asset files under `<cnDataDir>/local-mt/`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { getCnDataDir } = require('./runtime-config.cjs');
const localHyMt = require('./local-hymt.cjs');

const LOCAL_MT_MODEL_ID = localHyMt.HYMT3_MODEL_ID;
const LOCAL_MT_MODEL_LABEL = localHyMt.HYMT3_MODEL_LABEL;

const LEGACY_BERGAMOT_FILES = Object.freeze([
  'bergamot-translator-3.0.wasm',
  'model.enzh.intgemm.alphas.bin',
  'srcvocab.enzh.spm',
  'trgvocab.enzh.spm',
  'lex.50.50.enzh.s2t.bin',
]);

function getLocalMtModelMeta() {
  return {
    modelId: LOCAL_MT_MODEL_ID,
    modelLabel: LOCAL_MT_MODEL_LABEL,
  };
}

function getLocalMtStatus({ dataDir } = {}) {
  return localHyMt.getHyMtStatus({ dataDir });
}

async function refreshLocalMtOllamaStatus({ fetchFn = null, force = false } = {}) {
  return localHyMt.probeOllamaHyMt({ fetchFn, force });
}

async function downloadLocalMtModel({ dataDir, fetchFn, timeoutMs, onProgress } = {}) {
  const res = await localHyMt.downloadHyMtModel({
    dataDir,
    ...(typeof fetchFn === 'function' ? { fetchFn } : {}),
    ...(Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? { timeoutMs: Number(timeoutMs) } : {}),
    ...(typeof onProgress === 'function'
      ? { onProgress: () => onProgress(getLocalMtStatus({ dataDir })) }
      : {}),
  });
  const status = getLocalMtStatus({ dataDir });
  return res?.canceled ? { ...status, canceled: true } : status;
}

function cancelLocalMtDownload({ dataDir } = {}) {
  return localHyMt.cancelHyMtDownload({ dataDir });
}

function cleanupLegacyBergamotFiles(dataDir) {
  const baseDir = path.join(getCnDataDir(dataDir), 'local-mt');
  for (const name of LEGACY_BERGAMOT_FILES) {
    try {
      const p = path.join(baseDir, name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}

function removeLocalMtModel({ dataDir } = {}) {
  localHyMt.removeHyMtModel({ dataDir });
  cleanupLegacyBergamotFiles(dataDir);
  return getLocalMtStatus({ dataDir });
}

function stopLocalMtWorker() {
  localHyMt.stopHyMtServer();
}

async function warmupLocalMt({ dataDir, startSleeping = false, fetchFn = null, spawnImpl = undefined } = {}) {
  return localHyMt.warmupHyMtServer({
    dataDir,
    startSleeping: Boolean(startSleeping),
    fetchFn,
    ...(typeof spawnImpl === 'function' ? { spawnImpl } : {}),
  });
}

async function translateBatchLocalMt(
  texts,
  { dataDir, mode = 'thought', timeoutMs, idleTimeoutMs, fetchFn = null, spawnImpl = undefined, allowOllama = true } = {}
) {
  return localHyMt.translateBatchHyMt(texts, {
    dataDir,
    mode,
    ...(Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? { timeoutMs: Number(timeoutMs) } : {}),
    ...(Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0 ? { idleTimeoutMs: Number(idleTimeoutMs) } : {}),
    fetchFn,
    ...(spawnImpl ? { spawnImpl } : {}),
    allowOllama,
  });
}

module.exports = {
  LOCAL_MT_MODEL_ID,
  LOCAL_MT_MODEL_LABEL,
  getLocalMtModelMeta,
  getLocalMtStatus,
  refreshLocalMtOllamaStatus,
  downloadLocalMtModel,
  cancelLocalMtDownload,
  removeLocalMtModel,
  warmupLocalMt,
  translateBatchLocalMt,
  stopLocalMtWorker,
};

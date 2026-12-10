'use strict';

/**
 * Kupa CN Toolkit — Dedicated Worker Thread for Offline Bergamot WASM Translation.
 *
 * Runs Mozilla Firefox's Bergamot (Marian NMT int8) WebAssembly engine off the Sidecar
 * event loop so local neural translation never stalls HTTP polling or CDP WebSockets.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');

const PLACEHOLDER_RE = /__KDC(\d+)__/g;

function encodePlaceholders(text) {
  const present = new Set();
  const encoded = String(text || '').replace(PLACEHOLDER_RE, (_, n) => {
    present.add(n);
    return `KDC${n}`;
  });
  return { encoded, present };
}

function decodePlaceholders(text, present) {
  if (!present || present.size === 0) return String(text || '');
  return String(text || '').replace(/\bKDC(\d+)\b/g, (full, n) => (present.has(n) ? `__KDC${n}__` : full));
}

function buildMarianConfig() {
  const lines = [
    'beam-size: 1',
    'normalize: 1.0',
    'word-penalty: 0',
    'max-length-break: 128',
    'mini-batch-words: 1024',
    'workspace: 128',
    'max-length-factor: 2.0',
    'skip-cost: true',
    'cpu-threads: 0',
    'quiet: true',
    'quiet-translation: true',
    'gemm-precision: int8shiftAlphaAll',
    'alignment: soft',
  ];
  return `\n${lines.map((l) => `            ${l}`).join('\n')}\n            `;
}

let bergamot = null;
let model = null;
let service = null;
let allocatedMemories = [];
let vocabList = null;

function disposeEngine() {
  try { service?.delete?.(); } catch {}
  try { model?.delete?.(); } catch {}
  try { vocabList?.delete?.(); } catch {}
  for (const mem of allocatedMemories) {
    try { mem?.delete?.(); } catch {}
  }
  service = null;
  model = null;
  vocabList = null;
  allocatedMemories = [];
  bergamot = null;
}

async function initEngine({ gluePath, modelDir, files }) {
  const glueSrc = fs.readFileSync(gluePath, 'utf8');
  const sandbox = {
    console,
    performance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    WebAssembly,
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    ArrayBuffer,
    SharedArrayBuffer,
    DataView,
    Promise,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Object,
    Array,
    RegExp,
    Error,
    TypeError,
    RangeError,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    crypto,
    process,
    Buffer,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(glueSrc, sandbox, { filename: 'bergamot-translator.js' });
  if (typeof sandbox.loadBergamot !== 'function') {
    throw new Error('bergamot-translator.js 缺少 loadBergamot 入口');
  }

  const wasmBuf = fs.readFileSync(path.join(modelDir, files.wasm));
  const wasmArrayBuffer = wasmBuf.buffer.slice(wasmBuf.byteOffset, wasmBuf.byteOffset + wasmBuf.byteLength);

  bergamot = await new Promise((resolve, reject) => {
    const mod = sandbox.loadBergamot({
      INITIAL_MEMORY: 41_943_040,
      print: () => {},
      printErr: () => {},
      onAbort: (reason) => reject(new Error(`Bergamot WASM 中止: ${reason}`)),
      onRuntimeInitialized: async () => {
        await Promise.resolve();
        resolve(mod);
      },
      wasmBinary: wasmArrayBuffer,
    });
  });

  const allocFile = (fileName, alignment) => {
    const buf = fs.readFileSync(path.join(modelDir, fileName));
    const mem = new bergamot.AlignedMemory(buf.byteLength, alignment);
    mem.getByteArrayView().set(buf);
    allocatedMemories.push(mem);
    return mem;
  };

  const modelMem = allocFile(files.model, 256);
  const srcVocab = allocFile(files.srcvocab, 64);
  const trgVocab = allocFile(files.trgvocab, 64);
  const lexMem = allocFile(files.lex, 64);
  vocabList = new bergamot.AlignedMemoryList();
  vocabList.push_back(srcVocab);
  vocabList.push_back(trgVocab);

  model = new bergamot.TranslationModel('en', 'zh', buildMarianConfig(), modelMem, lexMem, vocabList, null);
  service = new bergamot.BlockingService({ cacheSize: 2000 });
}

function translateItems(texts) {
  if (!bergamot || !model || !service) {
    throw new Error('离线翻译引擎尚未初始化');
  }
  const items = Array.isArray(texts) ? texts : [];
  // 按换行拆行翻译再还原，既保真段落换行又避免单句过长截断
  const flatEncoded = [];
  const lineSpecs = [];
  for (let i = 0; i < items.length; i++) {
    const raw = String(items[i] ?? '');
    if (!raw.trim()) {
      lineSpecs.push({ empty: true, raw });
      continue;
    }
    const rawLines = raw.split('\n');
    const mapped = [];
    for (const ln of rawLines) {
      const m = ln.match(/^(\s*)(.*?)(\s*)$/);
      const lead = m ? m[1] : '';
      const core = m ? m[2] : ln;
      const trail = m ? m[3] : '';
      if (!core) {
        mapped.push({ passthrough: true, text: ln });
      } else {
        const { encoded, present } = encodePlaceholders(core);
        const flatIdx = flatEncoded.length;
        flatEncoded.push(encoded);
        mapped.push({ passthrough: false, lead, trail, flatIdx, present });
      }
    }
    lineSpecs.push({ empty: false, mapped });
  }

  let flatTranslated = [];
  if (flatEncoded.length > 0) {
    const messages = new bergamot.VectorString();
    const options = new bergamot.VectorResponseOptions();
    let responses = null;
    try {
      for (const s of flatEncoded) {
        messages.push_back(s);
        options.push_back({ qualityScores: false, alignment: false, html: false });
      }
      responses = service.translate(model, messages, options);
      flatTranslated = new Array(flatEncoded.length);
      for (let i = 0; i < flatEncoded.length; i++) {
        flatTranslated[i] = String(responses.get(i).getTranslatedText() || '');
      }
    } finally {
      try { responses?.delete?.(); } catch {}
      try { messages.delete(); } catch {}
      try { options.delete(); } catch {}
    }
  }

  return lineSpecs.map((spec) => {
    if (spec.empty) return spec.raw;
    return spec.mapped
      .map((entry) => {
        if (entry.passthrough) return entry.text;
        const translated = decodePlaceholders(flatTranslated[entry.flatIdx] ?? '', entry.present);
        return `${entry.lead}${translated}${entry.trail}`;
      })
      .join('\n');
  });
}

if (parentPort && workerData) {
  initEngine(workerData)
    .then(() => {
      parentPort.postMessage({ type: 'ready' });
    })
    .catch((err) => {
      disposeEngine();
      parentPort.postMessage({ type: 'init-error', error: err?.message || String(err) });
      process.exitCode = 1;
    });

  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown') {
      disposeEngine();
      process.exit(0);
      return;
    }
    if (msg.type === 'translate') {
      try {
        const translations = translateItems(msg.texts);
        parentPort.postMessage({ type: 'result', id: msg.id, translations });
      } catch (err) {
        parentPort.postMessage({ type: 'error', id: msg.id, error: err?.message || String(err) });
      }
    }
  });
}

module.exports = {
  encodePlaceholders,
  decodePlaceholders,
};

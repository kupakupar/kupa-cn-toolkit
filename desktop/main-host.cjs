'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const LOCAL_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const ALLOWED_BRIDGE_ACTIONS = new Set([
  'state',
  'cn.status',
  'cn.models',
  'cn.settings',
  'cn.action',
  'cn.translateHistoryTitles',
  'quota.status',
  'usage.stats',
  'brain.scan',
  'brain.clean',
  'export.markdown',
  'file.reveal',
  'release.check',
  'release.apply',
]);

const THOUGHT_CACHE_MAX = 600;
const THOUGHT_BATCH_CHAR_LIMIT = 3200;
const THOUGHT_TIMEOUT_MS = 8000;
const TRANSLATE_ENDPOINTS = [
  'https://translate.googleapis.com/translate_a/single',
  'https://translate.google.com/translate_a/single',
];
const thoughtTranslateCache = new Map();
const thoughtTranslateInFlight = new Map();

function getCachedTranslation(key) {
  if (!thoughtTranslateCache.has(key)) return null;
  const val = thoughtTranslateCache.get(key);
  thoughtTranslateCache.delete(key);
  thoughtTranslateCache.set(key, val);
  return val;
}

function setCachedTranslation(key, val) {
  if (!key || typeof val !== 'string') return;
  if (thoughtTranslateCache.has(key)) {
    thoughtTranslateCache.delete(key);
  } else if (thoughtTranslateCache.size >= THOUGHT_CACHE_MAX) {
    const oldest = thoughtTranslateCache.keys().next().value;
    if (oldest !== undefined) thoughtTranslateCache.delete(oldest);
  }
  thoughtTranslateCache.set(key, val);
}

function clearThoughtTranslateCache() {
  thoughtTranslateCache.clear();
  thoughtTranslateInFlight.clear();
}

async function requestTranslateEndpoint(queryText, { electron } = {}) {
  const fetchFn =
    electron && electron.net && typeof electron.net.fetch === 'function'
      ? electron.net.fetch.bind(electron.net)
      : typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
      ? globalThis.fetch.bind(globalThis)
      : null;
  if (!fetchFn) {
    throw new Error('当前运行时不支持网络请求');
  }

  const body = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: 'zh-CN',
    dt: 't',
    q: queryText,
  }).toString();

  let lastErr = null;
  for (const endpoint of TRANSLATE_ENDPOINTS) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), THOUGHT_TIMEOUT_MS) : null;
    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        },
        body,
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res || !res.ok) {
        throw new Error(`HTTP ${res ? res.status : 'error'}`);
      }
      const data = await res.json();
      const translated = Array.isArray(data?.[0])
        ? data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('')
        : '';
      if (!translated && queryText.trim()) {
        throw new Error('空翻译响应');
      }
      return translated;
    } catch (err) {
      lastErr = err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('翻译请求失败');
}

function splitBatchTranslation(joined, count) {
  const regex = /\s*\[\[\s*KDP_(\d+)\s*\]\]\s*/g;
  const parts = [];
  let lastEnd = 0;
  let expectedIdx = 1;
  let m;
  while ((m = regex.exec(joined)) !== null) {
    const idx = Number(m[1]);
    if (idx !== expectedIdx) return null;
    parts.push(joined.slice(lastEnd, m.index).trim());
    lastEnd = m.index + m[0].length;
    expectedIdx++;
  }
  parts.push(joined.slice(lastEnd).trim());
  if (parts.length !== count || expectedIdx !== count) return null;
  return parts;
}

async function translateBatchChunk(chunk, { electron } = {}) {
  if (chunk.length === 1) {
    const single = await requestTranslateEndpoint(chunk[0], { electron });
    return [single.trim()];
  }
  const combined = chunk.map((text, idx) => (idx === 0 ? text : `\n\n[[KDP_${idx}]]\n\n${text}`)).join('');
  const joined = await requestTranslateEndpoint(combined, { electron });
  const split = splitBatchTranslation(joined, chunk.length);
  if (split) return split;

  // 若偶发分隔符缺失，对该批内部以小并发逐条兜底确保 100% 不串段
  const out = new Array(chunk.length);
  const concurrency = 3;
  let cursor = 0;
  async function worker() {
    while (cursor < chunk.length) {
      const i = cursor++;
      const res = await requestTranslateEndpoint(chunk[i], { electron });
      out[i] = res.trim();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunk.length) }, () => worker()));
  return out;
}

async function translateBatchToZhCN(texts, { electron } = {}) {
  if (!Array.isArray(texts)) {
    throw new Error('无效的翻译入参');
  }
  const items = texts.slice(0, 200).map((t) => String(t ?? '').trim().slice(0, 4000));
  let totalChars = 0;
  for (const s of items) totalChars += s.length;
  if (totalChars > 80000) {
    throw new Error('翻译文本总长超出限制');
  }

  let cachedCount = 0;
  const needFetch = [];
  const waitPromises = [];
  const seenMissing = new Set();

  for (const text of items) {
    if (!text) continue;
    const hit = getCachedTranslation(text);
    if (hit !== null) {
      cachedCount++;
      continue;
    }
    if (seenMissing.has(text)) continue;
    seenMissing.add(text);
    const inFlight = thoughtTranslateInFlight.get(text);
    if (inFlight) {
      waitPromises.push(inFlight);
    } else {
      needFetch.push(text);
    }
  }

  let fetchedCount = 0;
  if (needFetch.length > 0) {
    // 按总字符预算 <= 3200 分批
    const batches = [];
    let cur = [];
    let curChars = 0;
    for (const s of needFetch) {
      const sepCost = cur.length > 0 ? 16 : 0;
      if (cur.length > 0 && curChars + sepCost + s.length > THOUGHT_BATCH_CHAR_LIMIT) {
        batches.push(cur);
        cur = [s];
        curChars = s.length;
      } else {
        cur.push(s);
        curChars += sepCost + s.length;
      }
    }
    if (cur.length > 0) batches.push(cur);

    const deferred = new Map();
    for (const s of needFetch) {
      let resolveFn;
      let rejectFn;
      const p = new Promise((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
      });
      // 防止未直接 await 单个条目 promise 时触发 unhandledRejection
      p.catch(() => {});
      thoughtTranslateInFlight.set(s, p);
      deferred.set(s, { resolveFn, rejectFn });
    }

    try {
      for (const batch of batches) {
        const translatedList = await translateBatchChunk(batch, { electron });
        for (let i = 0; i < batch.length; i++) {
          const src = batch[i];
          const dst = translatedList[i] ?? src;
          setCachedTranslation(src, dst);
          fetchedCount++;
          deferred.get(src)?.resolveFn(dst);
        }
      }
    } catch (err) {
      for (const s of needFetch) {
        deferred.get(s)?.rejectFn(err);
      }
      throw err;
    } finally {
      for (const s of needFetch) {
        thoughtTranslateInFlight.delete(s);
      }
    }
  }

  if (waitPromises.length > 0) {
    await Promise.all(waitPromises);
  }

  const translations = items.map((s) => (s ? getCachedTranslation(s) ?? s : ''));
  return { translations, cachedCount, fetchedCount };
}

// ---------- 内置 Antigravity 大模型无状态翻译（LanguageServerService/GetModelResponse） ----------
const MODEL_CACHE_MAX = 600;
const MODEL_BATCH_CHAR_LIMIT = 750;
const MODEL_BATCH_MAX_SEGS = 2;
const MODEL_CONCURRENCY = 4;
const MODEL_RPC_TIMEOUT_MS = 45000;
const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
const MODEL_RPC_SERVICE = '/exa.language_server_pb.LanguageServerService/';
const BUILTIN_FAST_TRANSLATE_MODELS = [
  { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', label: 'Gemini 2.5 Flash (极速)' },
  { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite (超极速)' },
];
const thoughtModelCache = new Map();
const thoughtModelInFlight = new Map();
const lsPortProtocolCache = new Map();
let lsModelCatalogCache = { key: '', configs: [], fetchedAt: 0, pending: null };

function getCachedModelTranslation(key) {
  if (!thoughtModelCache.has(key)) return null;
  const val = thoughtModelCache.get(key);
  thoughtModelCache.delete(key);
  thoughtModelCache.set(key, val);
  return val;
}

function setCachedModelTranslation(key, val) {
  if (!key || typeof val !== 'string') return;
  if (thoughtModelCache.has(key)) {
    thoughtModelCache.delete(key);
  } else if (thoughtModelCache.size >= MODEL_CACHE_MAX) {
    const oldest = thoughtModelCache.keys().next().value;
    if (oldest !== undefined) thoughtModelCache.delete(oldest);
  }
  thoughtModelCache.set(key, val);
}

function clearThoughtModelCache() {
  thoughtModelCache.clear();
  thoughtModelInFlight.clear();
  lsModelCatalogCache = { key: '', configs: [], fetchedAt: 0, pending: null };
}

function resolveLsEndpoint(languageServer) {
  if (!languageServer || typeof languageServer !== 'object') {
    throw Object.assign(new Error('语言服务句柄未就绪，请尝试直接操作页面或重启客户端'), { code: 'ls_unavailable' });
  }
  const port = typeof languageServer.getLsPort === 'function' ? Number(languageServer.getLsPort()) : 0;
  let csrf = typeof languageServer.getLsCsrfToken === 'function' ? String(languageServer.getLsCsrfToken() || '').trim() : '';
  if (!csrf && typeof languageServer.getLsProcess === 'function') {
    const proc = languageServer.getLsProcess();
    const args = Array.isArray(proc && proc.spawnargs) ? proc.spawnargs : [];
    for (let i = 0; i < args.length; i++) {
      const arg = String(args[i] || '');
      if (arg === '--csrf_token' && i + 1 < args.length) {
        csrf = String(args[i + 1] || '').trim();
        break;
      }
      if (arg.startsWith('--csrf_token=')) {
        csrf = arg.slice('--csrf_token='.length).trim();
        break;
      }
    }
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !csrf) {
    throw Object.assign(new Error('本地 Language Server 尚未就绪'), { code: 'ls_unavailable' });
  }
  return { port, csrf, key: `${port}:${csrf}` };
}

function sendLocalLsHttpOnce(protocol, endpoint, method, payloadText, { httpMod = http, httpsMod = https } = {}) {
  return new Promise((resolve, reject) => {
    const mod = protocol === 'https' ? httpsMod : httpMod;
    const req = mod.request(
      {
        hostname: '127.0.0.1',
        port: endpoint.port,
        path: `${MODEL_RPC_SERVICE}${method}`,
        method: 'POST',
        agent: false,
        ...(protocol === 'https' ? { rejectUnauthorized: false } : {}),
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': endpoint.csrf,
          'Content-Length': Buffer.byteLength(payloadText),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            let errMsg = `RPC ${method} HTTP ${res.statusCode}`;
            try {
              const parsedErr = JSON.parse(raw);
              if (parsedErr?.message) errMsg = String(parsedErr.message);
            } catch (_e) {}
            reject(Object.assign(new Error(errMsg), { status: res.statusCode, rawBody: raw.slice(0, 300) }));
            return;
          }
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch (_e) {
            reject(new Error(`RPC ${method} 返回无效 JSON`));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(MODEL_RPC_TIMEOUT_MS, () => req.destroy(new Error(`RPC ${method} 请求超时`)));
    req.end(payloadText);
  });
}

async function callLocalLsRpc(endpoint, method, body, opts = {}) {
  const payloadText = JSON.stringify(body || {});
  const preferred = lsPortProtocolCache.get(endpoint.port) || 'https';
  const order = preferred === 'https' ? ['https', 'http'] : ['http', 'https'];
  let lastErr = null;
  for (const protocol of order) {
    try {
      const result = await sendLocalLsHttpOnce(protocol, endpoint, method, payloadText, opts);
      lsPortProtocolCache.set(endpoint.port, protocol);
      if (lsPortProtocolCache.size > 16) lsPortProtocolCache.delete(lsPortProtocolCache.keys().next().value);
      return result;
    } catch (err) {
      lastErr = err;
      if (err && typeof err.status === 'number') throw err;
    }
  }
  throw lastErr || new Error(`Language Server RPC ${method} 调用失败`);
}

function normalizeModelCatalogConfigs(configs) {
  if (!Array.isArray(configs)) return [];
  const out = [];
  const seen = new Set();
  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const model = String(cfg.modelOrAlias?.model || '').trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const label = String(cfg.label || cfg.modelId || model).trim() || model;
    out.push({ model, label });
  }
  return out;
}

function rankAccountModels(configs) {
  const list = normalizeModelCatalogConfigs(configs).filter((item) => {
    const hay = `${item.model} ${item.label}`;
    return !/image|audio|tts|embed|video/i.test(item.model) && !/orchestrator/i.test(hay);
  });
  const score = (item) => {
    const hay = `${item.model} ${item.label}`;
    const isThinking = /thinking/i.test(hay);
    const isFlash = /flash/i.test(hay);
    const isLite = /haiku|mini|lite/i.test(hay);
    const isLow = /\blow\b|\bminimal\b/i.test(item.label) || !/\b(medium|high|xhigh)\b/i.test(item.label);
    const isMed = /\bmedium\b/i.test(item.label);
    if (!isThinking && isFlash) return isLow ? 8 : isMed ? 10 : 12;
    if (!isThinking && isLite) return isLow ? 14 : 16;
    if (/gpt-oss/i.test(hay)) return 18;
    if (!isThinking && /claude/i.test(hay)) return isLow ? 20 : 22;
    if (!isThinking) return isLow ? 26 : 30;
    if (isFlash) return 40;
    return 50;
  };
  return list
    .map((item, idx) => ({ item, sc: score(item), idx }))
    .sort((a, b) => a.sc - b.sc || a.idx - b.idx)
    .map((x) => x.item);
}

function pickPreferredTranslationModel(configs, { strategy = 'fast', modelId = 'auto', currentModel = '' } = {}) {
  const list = normalizeModelCatalogConfigs(configs);
  const cur = String(currentModel || '').trim();
  const wanted = String(modelId || '').trim();

  if (wanted && /^MODEL_[A-Z0-9_]{2,80}$/.test(wanted)) {
    const hitBuiltin = BUILTIN_FAST_TRANSLATE_MODELS.find((x) => x.model === wanted);
    const hitAcct = list.find((x) => x.model === wanted);
    return { model: wanted, label: hitBuiltin?.label || hitAcct?.label || wanted };
  }

  if (wanted === 'current' || (!wanted && strategy === 'current')) {
    if (cur) {
      const hit = list.find((item) => item.model === cur);
      return hit || { model: cur, label: cur };
    }
  }

  return { ...BUILTIN_FAST_TRANSLATE_MODELS[0] };
}

function buildModelTranslatePrompt(joinedText, count) {
  const sepRule = count > 1 ? '；原样独立成行保留[[KDP_n]]分段标记' : '';
  return `将以下AI思考过程逐段意译为自然流畅的简体中文。哪怕是极短的英文标题或短语也必须译为中文，禁止漏译或照抄英文句子；仅输出译文，禁止解释或代码块外壳；原样保留__KDC0__等占位符、代码标识符、路径与专有名词${sepRule}：\n${joinedText}`;
}

function parseModelTranslateResponse(raw, expectedCount) {
  let cleaned = String(raw ?? '').trim();
  const fenceMatch = cleaned.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  if (!cleaned) return null;
  if (expectedCount <= 1) return [cleaned];
  return splitBatchTranslation(cleaned, expectedCount);
}

function isModelUnsupportedError(err) {
  if (!err) return false;
  if (err.status === 400 || err.status === 404 || err.status === 500) return true;
  return /invalid|unknown|unsupported|not found|unrecognized|model/i.test(String(err.message || ''));
}

async function getLsModelConfigs(endpoint, invokeRpc) {
  if (lsModelCatalogCache.key !== endpoint.key) {
    lsModelCatalogCache = { key: endpoint.key, configs: [], fetchedAt: 0, pending: null };
  }
  const age = Date.now() - lsModelCatalogCache.fetchedAt;
  if (
    lsModelCatalogCache.fetchedAt > 0 &&
    age < MODEL_CATALOG_TTL_MS &&
    lsModelCatalogCache.configs.length > 0
  ) {
    return lsModelCatalogCache.configs;
  }
  if (lsModelCatalogCache.pending) return lsModelCatalogCache.pending;

  lsModelCatalogCache.pending = Promise.resolve()
    .then(() => invokeRpc('GetUserStatus', {}))
    .then((res) => {
      const configs =
        res?.userStatus?.cascadeModelConfigData?.clientModelConfigs ||
        res?.cascadeModelConfigData?.clientModelConfigs ||
        [];
      if (Array.isArray(configs) && configs.length > 0) {
        lsModelCatalogCache.configs = configs;
        lsModelCatalogCache.fetchedAt = Date.now();
      } else {
        lsModelCatalogCache.fetchedAt = 0;
      }
      return lsModelCatalogCache.configs;
    })
    .catch(() => {
      lsModelCatalogCache.fetchedAt = 0;
      return lsModelCatalogCache.configs;
    })
    .finally(() => {
      lsModelCatalogCache.pending = null;
    });
  return lsModelCatalogCache.pending;
}

function planProgressiveBatches(items) {
  const clean = items.filter(Boolean);
  if (clean.length === 0) return [];
  if (clean.length === 1) return [[clean[0]]];
  const batches = [[clean[0]], [clean[1]]];
  let cur = [];
  let curChars = 0;
  for (let i = 2; i < clean.length; i++) {
    const s = clean[i];
    const sepCost = cur.length > 0 ? 16 : 0;
    if (cur.length > 0 && (cur.length >= MODEL_BATCH_MAX_SEGS || curChars + sepCost + s.length > MODEL_BATCH_CHAR_LIMIT)) {
      batches.push(cur);
      cur = [s];
      curChars = s.length;
    } else {
      cur.push(s);
      curChars += sepCost + s.length;
    }
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

async function listAvailableTranslationModels({ languageServer, lsRpcFn } = {}) {
  let configs = [];
  try {
    const endpoint = lsRpcFn ? { port: 0, csrf: '', key: 'custom' } : resolveLsEndpoint(languageServer);
    const invokeRpc = lsRpcFn
      ? (method, body) => lsRpcFn(method, body)
      : (method, body) => callLocalLsRpc(endpoint, method, body);
    configs = await getLsModelConfigs(endpoint, invokeRpc);
  } catch (_e) {
    configs = [];
  }

  const out = [];
  const seen = new Set();
  for (const item of BUILTIN_FAST_TRANSLATE_MODELS) {
    seen.add(item.model);
    out.push({ id: item.model, label: item.label, group: 'fast' });
  }
  for (const item of rankAccountModels(configs)) {
    if (seen.has(item.model)) continue;
    seen.add(item.model);
    out.push({ id: item.model, label: item.label, group: 'account' });
  }
  return { models: out };
}

async function translateBatchViaModel(
  texts,
  { languageServer, lsRpcFn, modelStrategy = 'fast', modelId = 'auto', currentModel = '' } = {}
) {
  if (!Array.isArray(texts)) {
    throw new Error('无效的翻译入参');
  }
  const items = texts.slice(0, 200).map((t) => String(t ?? '').trim().slice(0, 4000));
  let totalChars = 0;
  for (const s of items) totalChars += s.length;
  if (totalChars > 80000) {
    throw new Error('翻译文本总长超出限制');
  }

  const endpoint = lsRpcFn ? { port: 0, csrf: '', key: 'custom' } : resolveLsEndpoint(languageServer);
  const invokeRpc = lsRpcFn
    ? (method, body) => lsRpcFn(method, body)
    : (method, body) => callLocalLsRpc(endpoint, method, body);

  const configs = await getLsModelConfigs(endpoint, invokeRpc);
  const normalizedConfigs = normalizeModelCatalogConfigs(configs);
  const rankedAccount = rankAccountModels(configs);
  const picked = pickPreferredTranslationModel(configs, { strategy: modelStrategy, modelId, currentModel });

  const candidateModels = [];
  const seenCand = new Set();
  const pushCand = (model, label) => {
    const key = String(model || '').trim();
    if (seenCand.has(key)) return;
    seenCand.add(key);
    candidateModels.push({ model: key, label: label || key });
  };
  if (picked.model) pushCand(picked.model, picked.label);
  for (const b of BUILTIN_FAST_TRANSLATE_MODELS) pushCand(b.model, b.label);
  for (const a of rankedAccount.slice(0, 3)) pushCand(a.model, a.label);
  const curTrim = String(currentModel || '').trim();
  if (curTrim) {
    const curHit = normalizedConfigs.find((x) => x.model === curTrim);
    pushCand(curTrim, curHit?.label || curTrim);
  }
  candidateModels.push({ model: '', label: '默认模型' });

  let activeCandIdx = 0;
  let activeModel = candidateModels[0].model;
  let activeLabel = candidateModels[0].label;
  const cachePrefix = activeModel || 'auto';

  let cachedCount = 0;
  const needFetch = [];
  const waitPromises = [];
  const seenMissing = new Set();

  for (const text of items) {
    if (!text) continue;
    const hit = getCachedModelTranslation(`${cachePrefix}::${text}`);
    if (hit !== null) {
      cachedCount++;
      continue;
    }
    if (seenMissing.has(text)) continue;
    seenMissing.add(text);
    const flightKey = `${cachePrefix}::${text}`;
    const inFlight = thoughtModelInFlight.get(flightKey);
    if (inFlight) {
      waitPromises.push(inFlight);
    } else {
      needFetch.push(text);
    }
  }

  let fetchedCount = 0;
  if (needFetch.length > 0) {
    const batches = planProgressiveBatches(needFetch);
    const deferred = new Map();
    for (const s of needFetch) {
      let resolveFn;
      let rejectFn;
      const p = new Promise((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
      });
      p.catch(() => {});
      thoughtModelInFlight.set(`${cachePrefix}::${s}`, p);
      deferred.set(s, { resolveFn, rejectFn });
    }

    const requestModelText = async (promptText) => {
      let lastErr = null;
      for (let i = activeCandIdx; i < candidateModels.length; i++) {
        const cand = candidateModels[i];
        const reqBody = cand.model ? { prompt: promptText, model: cand.model } : { prompt: promptText };
        try {
          const res = await invokeRpc('GetModelResponse', reqBody);
          const text = String(res?.response || '').trim();
          if (!text) throw new Error('模型返回空翻译结果');
          activeCandIdx = i;
          activeModel = cand.model;
          activeLabel = cand.label;
          return text;
        } catch (err) {
          lastErr = err;
          if (!isModelUnsupportedError(err) || i === candidateModels.length - 1) {
            throw err;
          }
        }
      }
      throw lastErr || new Error('模型翻译调用失败');
    };

    const translateModelChunk = async (chunk) => {
      if (chunk.length === 1) {
        const raw = await requestModelText(buildModelTranslatePrompt(chunk[0], 1));
        const parsed = parseModelTranslateResponse(raw, 1);
        if (!parsed) throw new Error('模型返回空翻译结果');
        return parsed;
      }
      const combined = chunk.map((t, idx) => (idx === 0 ? t : `\n\n[[KDP_${idx}]]\n\n${t}`)).join('');
      const raw = await requestModelText(buildModelTranslatePrompt(combined, chunk.length));
      const split = parseModelTranslateResponse(raw, chunk.length);
      if (split) return split;

      // 分隔符被破坏时降为并发 2 逐条翻译确保 100% 不串段
      const out = new Array(chunk.length);
      let cursor = 0;
      async function worker() {
        while (cursor < chunk.length) {
          const i = cursor++;
          const singleRaw = await requestModelText(buildModelTranslatePrompt(chunk[i], 1));
          const parsed = parseModelTranslateResponse(singleRaw, 1);
          out[i] = parsed ? parsed[0] : chunk[i];
        }
      }
      await Promise.all(Array.from({ length: Math.min(2, chunk.length) }, () => worker()));
      return out;
    };

    try {
      let bCursor = 0;
      async function batchWorker() {
        while (bCursor < batches.length) {
          const batch = batches[bCursor++];
          const translatedList = await translateModelChunk(batch);
          for (let i = 0; i < batch.length; i++) {
            const src = batch[i];
            const dst = translatedList[i] ?? src;
            setCachedModelTranslation(`${cachePrefix}::${src}`, dst);
            if (activeModel && activeModel !== cachePrefix) {
              setCachedModelTranslation(`${activeModel}::${src}`, dst);
            }
            fetchedCount++;
            deferred.get(src)?.resolveFn(dst);
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(MODEL_CONCURRENCY, batches.length) }, () => batchWorker()));
    } catch (err) {
      for (const s of needFetch) {
        deferred.get(s)?.rejectFn(err);
      }
      throw err;
    } finally {
      for (const s of needFetch) {
        thoughtModelInFlight.delete(`${cachePrefix}::${s}`);
      }
    }
  }

  if (waitPromises.length > 0) {
    await Promise.all(waitPromises);
  }

  const translations = items.map((s) =>
    s ? getCachedModelTranslation(`${cachePrefix}::${s}`) ?? getCachedModelTranslation(`${activeModel || 'auto'}::${s}`) ?? s : ''
  );
  return {
    translations,
    cachedCount,
    fetchedCount,
    engine: 'model',
    model: activeModel,
    modelLabel: activeLabel,
  };
}

function getDataDir() {
  const override = process.env.PROMPT_INJECTOR_DATA_DIR;
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'prompt-injector');
}

function isPluginDisabled() {
  try {
    const configPath = path.join(os.homedir(), '.gemini', 'config', 'config.json');
    if (!fs.existsSync(configPath)) return false;
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const plugins = cfg && typeof cfg === 'object' ? cfg.plugins : null;
    if (!plugins || typeof plugins !== 'object') return false;
    if (plugins['prompt-injector'] && plugins['prompt-injector'].enabled === false) return true;
    if (plugins['kupa-cn-toolkit'] && plugins['kupa-cn-toolkit'].enabled === false) return true;
    if (plugins.kupadesk && plugins.kupadesk.enabled === false) return true;
    return false;
  } catch (_e) {
    return false;
  }
}

function readBridgeInfo() {
  try {
    const bridgePath = path.join(getDataDir(), 'runtime-bridge.json');
    if (!fs.existsSync(bridgePath)) return null;
    const data = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
    if (!data || !Number.isInteger(data.port) || data.port <= 0 || typeof data.secret !== 'string' || !data.secret) {
      return null;
    }
    return data;
  } catch (_e) {
    return null;
  }
}

function callSidecarBridge(action, data) {
  const bridge = readBridgeInfo();
  if (!bridge) {
    return Promise.resolve({ ok: false, offline: true, error: 'Kupa CN Toolkit 服务正在启动，请稍候…' });
  }
  const bodyStr = JSON.stringify({ action, data: data || {} });

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/bridge',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
          'X-Hook-Secret': bridge.secret,
        },
        timeout: action === 'release.apply' ? 65000 : action === 'release.check' ? 20000 : 8000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(raw || '{}');
            if (res.statusCode >= 200 && res.statusCode < 300 && parsed && typeof parsed === 'object') {
              resolve(parsed);
            } else {
              resolve({
                ok: false,
                error: parsed?.error || `HTTP ${res.statusCode}`,
                code: parsed?.code || 'bridge_error',
              });
            }
          } catch (_e) {
            resolve({ ok: false, error: '无效的服务端响应', code: 'invalid_json' });
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });

    req.on('error', () => {
      resolve({ ok: false, offline: true, error: 'Kupa CN Toolkit 服务正在启动，请稍候…' });
    });

    req.write(bodyStr);
    req.end();
  });
}

function readLogoDataUrl() {
  try {
    const logoPath = path.resolve(__dirname, '..', 'assets', 'logo.svg');
    if (!fs.existsSync(logoPath)) return '';
    const svgText = fs.readFileSync(logoPath, 'utf8');
    const pngMatch = svgText.match(/href="(data:image\/png;base64,[^"]+)"/i);
    if (pngMatch && pngMatch[1]) {
      return pngMatch[1];
    }
    return `data:image/svg+xml;base64,${Buffer.from(svgText, 'utf8').toString('base64')}`;
  } catch (_e) {
    return '';
  }
}

function readPanelAssets() {
  const panelDir = path.resolve(__dirname, '..', 'sidecars', 'prompt_panel');
  const htmlPath = path.join(panelDir, 'index.html');
  const cssPath = path.join(panelDir, 'styles.css');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const rawBody = bodyMatch ? bodyMatch[1] : html;
  const bodyHtml = rawBody.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').trim();
  return { bodyHtml, css, logoDataUrl: readLogoDataUrl() };
}

function buildRendererInjectionBundle() {
  const rendererPath = path.join(__dirname, 'renderer-widget.js');
  if (!fs.existsSync(rendererPath)) return '';
  const rendererSource = fs.readFileSync(rendererPath, 'utf8');
  if (!rendererSource) return '';
  const logoDataUrl = readLogoDataUrl();
  const logoPrefix = logoDataUrl ? `window.__kupadeskLogoDataUrl = ${JSON.stringify(logoDataUrl)};\n` : '';
  const appPath = path.resolve(__dirname, '..', 'sidecars', 'prompt_panel', 'app.js');
  try {
    if (fs.existsSync(appPath)) {
      const appSource = fs.readFileSync(appPath, 'utf8');
      if (appSource) {
        return `${logoPrefix}window.__kupadeskPanelEmbedded = true;\n${appSource}\n;\n${rendererSource}`;
      }
    }
  } catch (_e) {}
  return `${logoPrefix}${rendererSource}`;
}

function initKupaDeskDesktop({ electron, hubUtils, languageServer } = {}) {
  if (typeof process === 'undefined' || process.type !== 'browser') return;
  if (!electron || !electron.app || !electron.ipcMain) return;
  if (global.__kupadeskDesktopHostInstalled) return;
  global.__kupadeskDesktopHostInstalled = true;

  const { app, ipcMain, BrowserWindow, webContents } = electron;
  const installerPath = path.join(__dirname, 'install-desktop.cjs');

  ipcMain.handle('kupadesk:desktop', async (event, action, payload) => {
    const senderUrl =
      (event && event.senderFrame && event.senderFrame.url) ||
      (event && event.sender && typeof event.sender.getURL === 'function' ? event.sender.getURL() : '');
    const isSubframe = Boolean(
      event && event.senderFrame && event.sender && event.sender.mainFrame && event.senderFrame !== event.sender.mainFrame
    );
    if (isSubframe || !LOCAL_ORIGIN_RE.test(senderUrl)) {
      return { ok: false, error: 'forbidden' };
    }
    if (isPluginDisabled()) {
      return { ok: false, disabled: true, error: 'Kupa CN Toolkit 插件已被禁用' };
    }

    const act = String(action || '').trim();
    if (act === 'panel.assets') {
      try {
        return { ok: true, data: readPanelAssets() };
      } catch (err) {
        return { ok: false, error: err?.message || '读取面板资源失败' };
      }
    }
    if (act === 'cn.models') {
      const bridgeRes = await callSidecarBridge('cn.models', payload || {});
      const hasAccountModels =
        bridgeRes?.ok &&
        Array.isArray(bridgeRes.data?.models) &&
        bridgeRes.data.models.some((m) => m && m.group === 'account');
      if (hasAccountModels) {
        return bridgeRes;
      }
      try {
        const data = await listAvailableTranslationModels({ languageServer });
        if (Array.isArray(data?.models) && data.models.length > 0) {
          return { ok: true, data };
        }
        if (bridgeRes?.ok) return bridgeRes;
        return { ok: true, data };
      } catch (err) {
        if (bridgeRes?.ok) return bridgeRes;
        return bridgeRes?.ok === false
          ? bridgeRes
          : { ok: false, error: err?.message || '获取模型列表失败', code: err?.code || '' };
      }
    }
    if (act === 'desktop.status') {
      try {
        const installer = require(installerPath);
        return { ok: true, data: installer.inspectDesktopStatus() };
      } catch (err) {
        return { ok: false, error: err?.message || '读取客户端状态失败' };
      }
    }
    if (act === 'desktop.install' || act === 'desktop.uninstall') {
      try {
        const installer = require(installerPath);
        const op = act.split('.')[1];
        return { ok: true, data: installer.dispatchDesktopAction(op, payload || {}) };
      } catch (err) {
        return { ok: false, error: err?.message || '调度客户端操作失败' };
      }
    }
    if (act === 'thought.translate') {
      try {
        const data = await translateBatchToZhCN(payload?.texts, { electron });
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err?.message || '思考内容翻译失败' };
      }
    }
    if (act === 'thought.translateModel') {
      try {
        const data = await translateBatchViaModel(payload?.texts, {
          languageServer,
          modelStrategy: payload?.modelStrategy || 'fast',
          modelId: payload?.modelId || 'auto',
          currentModel: payload?.currentModel || '',
        });
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err?.message || '模型翻译失败', code: err?.code || '' };
      }
    }
    if (act === 'thought.listModels') {
      try {
        const data = await listAvailableTranslationModels({ languageServer });
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err?.message || '获取模型列表失败', code: err?.code || '' };
      }
    }
    if (!ALLOWED_BRIDGE_ACTIONS.has(act)) {
      return { ok: false, error: `未知操作: ${act}`, code: 'unknown_action' };
    }

    return callSidecarBridge(act, payload || {});
  });

  function isTargetHubWebContents(wc) {
    if (!wc || wc.isDestroyed()) return false;
    const wcType = typeof wc.getType === 'function' ? wc.getType() : '';
    if (
      wcType === 'webview' ||
      wcType === 'devtools' ||
      wcType === 'remote' ||
      wcType === 'offscreen' ||
      wcType === 'backgroundPage'
    ) {
      return false;
    }
    if (hubUtils && typeof hubUtils.getLocalHubWindows === 'function' && typeof hubUtils.getHubWebContents === 'function') {
      try {
        const hubWins = hubUtils.getLocalHubWindows();
        if (Array.isArray(hubWins) && hubWins.length > 0) {
          return hubWins.some((w) => hubUtils.getHubWebContents(w) === wc);
        }
      } catch (_e) {}
    }
    return true;
  }

  function injectIntoWebContents(wc) {
    if (!isTargetHubWebContents(wc)) return;
    if (isPluginDisabled()) return;
    const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
    if (!LOCAL_ORIGIN_RE.test(url)) return;
    let source = '';
    try {
      source = buildRendererInjectionBundle();
    } catch (_e) {
      return;
    }
    if (!source) return;
    Promise.resolve(wc.executeJavaScript(source, false)).catch(() => {});
  }

  app.on('web-contents-created', (_event, wc) => {
    wc.on('dom-ready', () => injectIntoWebContents(wc));
    wc.on('did-finish-load', () => injectIntoWebContents(wc));
  });

  try {
    const list =
      typeof webContents?.getAllWebContents === 'function'
        ? webContents.getAllWebContents()
        : BrowserWindow.getAllWindows()
            .map((w) => !w.isDestroyed() && w.webContents)
            .filter(Boolean);
    for (const wc of list) {
      injectIntoWebContents(wc);
    }
  } catch (_e) {}
}

module.exports = {
  initKupaDeskDesktop,
  ALLOWED_BRIDGE_ACTIONS,
  readLogoDataUrl,
  readPanelAssets,
  buildRendererInjectionBundle,
  translateBatchToZhCN,
  clearThoughtTranslateCache,
  translateBatchViaModel,
  pickPreferredTranslationModel,
  buildModelTranslatePrompt,
  parseModelTranslateResponse,
  clearThoughtModelCache,
  listAvailableTranslationModels,
  isModelUnsupportedError,
  BUILTIN_FAST_TRANSLATE_MODELS,
};

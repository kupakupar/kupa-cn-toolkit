'use strict';

/**
 * Kupa CN Toolkit — Configurable Translation Engine & Panel Asset Loader.
 *
 * Strictly ToS-compliant — zero internal Language Server inference RPCs.
 * Supports 3 user-configurable backends for both thought translation and title translation:
 *  1. `google` — Free online translation (`translate.googleapis.com` / `translate.google.com`)
 *  2. `agy`    — Official `agy` CLI (`stream-json` worker in `os.tmpdir()`), strictly validated
 *                against live `agy models` output so non-existent models are never invoked.
 *  3. `custom` — User-provided OpenAI-compatible API or local Ollama (`https://...` or loopback `http://`).
 */

const fs = require('fs');
const path = require('path');
const { PLUGIN_ROOT } = require('./runtime-config.cjs');
const agyCli = require('./agy-cli.cjs');
const localMt = require('./local-mt.cjs');

const THOUGHT_CACHE_MAX = 600;
const THOUGHT_BATCH_CHAR_LIMIT = 3200;
const THOUGHT_LLM_BATCH_CHAR_LIMIT = 4000;
const THOUGHT_TIMEOUT_MS = 8000;
const CUSTOM_CHAT_TIMEOUT_MS = 22_000;
const CUSTOM_MODELS_TIMEOUT_MS = 10_000;
const AGY_TRANSLATE_TIMEOUT_MS = 30_000;
const GOOGLE_ENDPOINT_COOLDOWN_MS = 90 * 1000;
const GOOGLE_BATCH_CONCURRENCY = 3;
const CUSTOM_BATCH_CONCURRENCY = 2;
const GOOGLE_GLOBAL_MAX_INFLIGHT = 4;
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;
const NON_TEXT_CUSTOM_MODEL_RE =
  /(?:embedding|embed|whisper|tts|dall-e|imagen|moderation|rerank|audio|speech|realtime|transcribe|sora|veo|flux|sdxl|midjourney)/i;

const TRANSLATE_ENDPOINTS = Object.freeze([
  'https://translate.googleapis.com/translate_a/single',
  'https://translate.google.com/translate_a/single',
]);

const THOUGHT_TRANSLATE_SYSTEM_PROMPT = [
  '你是专业软件工程技术翻译器，完全无状态且严禁调用任何工具。',
  '把用户输入翻译为自然、准确、简洁的简体中文。',
  '严格要求：',
  '1. 原样保留所有形如 __KDC0__、__KDC1__ 的代码占位符以及 [[KDP_1]]、[[KDP_2]] 分段标记，绝不能增删、翻译或改动编号。',
  '2. 代码标识符、文件路径、CLI 命令与常见技术专有名词保持原样。',
  '3. 只输出翻译后的正文，不要添加任何解释、前缀、引号或 Markdown 代码围栏。',
].join('\n');

const AGY_SHARED_TRANSLATOR_SYSTEM_PROMPT = [
  '你是 Antigravity 插件内置的无状态简体中文技术翻译器，严禁调用任何工具，也不要联系上下文历史。',
  '严格遵循每轮输入中给出的格式标记：',
  '- 若包含 __KDC0__ 类占位符或 [[KDP_n]] / [[KDT_n]] 分隔标记，必须原样保留且编号一一对应。',
  '- 代码标识符、命令、文件路径与技术专有名词保持原样。',
  '- 只输出最终翻译结果，绝不输出寒暄、解释或多余 Markdown 代码块。',
].join('\n');

const thoughtTranslateCache = new Map();
const thoughtTranslateInFlight = new Map();
const googleEndpointFailedUntil = new Map();
let lastHealthyGoogleEndpoint = '';
let googleInFlightActive = 0;
const googleInFlightQueue = [];
let sharedAgyTranslator = null;

function getSharedAgyTranslator() {
  if (!sharedAgyTranslator) {
    sharedAgyTranslator = agyCli.createAgyStreamRunner({
      systemPrompt: AGY_SHARED_TRANSLATOR_SYSTEM_PROMPT,
      idleTimeoutMs: 5 * 60_000,
      maxTurns: 60,
      turnTimeoutMs: AGY_TRANSLATE_TIMEOUT_MS,
    });
  }
  return sharedAgyTranslator;
}

function stopAgyTranslator() {
  if (sharedAgyTranslator) {
    try {
      sharedAgyTranslator.stop();
    } catch {
      // ignore stop errors
    }
  }
}

function getAgyTranslatorStatus() {
  if (!sharedAgyTranslator) {
    return { running: false, warmed: false, activeModel: '', activeModelLabel: '', turns: 0, lastError: '' };
  }
  return sharedAgyTranslator.getStatus();
}

function resolveFetchImpl({ electron, fetchFn } = {}) {
  if (typeof fetchFn === 'function') return fetchFn;
  if (electron && electron.net && typeof electron.net.fetch === 'function') {
    return electron.net.fetch.bind(electron.net);
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis);
  }
  return null;
}

function validateCustomBaseUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    throw new Error('请先配置自定义翻译 API 地址（如 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1）');
  }
  if (trimmed.length > 300 || /[\r\n\s]/.test(trimmed)) {
    throw new Error('自定义 API 地址格式无效');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('自定义 API 地址不是合法 URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('自定义 API 地址不允许包含内嵌凭据');
  }
  const proto = String(parsed.protocol || '').toLowerCase();
  const host = String(parsed.hostname || '').toLowerCase();
  if (proto !== 'https:' && !(proto === 'http:' && LOOPBACK_HOST_RE.test(host))) {
    throw new Error('远程自定义 API 仅允许 https://，本机服务（localhost / 127.0.0.1）可使用 http://');
  }
  return {
    baseUrl: trimmed.replace(/\/+$/, ''),
    origin: parsed.origin,
    isLoopback: LOOPBACK_HOST_RE.test(host),
  };
}

function stripReasoningBlocks(raw) {
  let out = String(raw ?? '').trim();
  if (!out) return '';
  out = out.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
  const fence = out.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (fence) out = fence[1].trim();
  return out;
}

function extractChatMessageText(payload) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const content = choice?.message?.content ?? choice?.text ?? payload?.message?.content ?? '';
  if (typeof content === 'string') return stripReasoningBlocks(content);
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
    return stripReasoningBlocks(joined);
  }
  return '';
}

function buildCustomChatUrl(baseUrl) {
  if (/\/chat\/completions$/i.test(baseUrl)) return baseUrl;
  return `${baseUrl}/chat/completions`;
}

function buildCustomModelsUrl(baseUrl) {
  const stripped = baseUrl.replace(/\/chat\/completions$/i, '');
  if (/\/models$/i.test(stripped)) return stripped;
  return `${stripped}/models`;
}

function parseCustomModelsResponse(data) {
  const rawList = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data)
        ? data
        : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const rawId =
      typeof item === 'string'
        ? item
        : typeof item?.id === 'string'
          ? item.id
          : typeof item?.name === 'string'
            ? item.name
            : typeof item?.model === 'string'
              ? item.model
              : '';
    const id = String(rawId || '').trim().replace(/^models\//i, '');
    if (!id || id.startsWith('-') || /\s/.test(id) || id.length > 120) continue;
    if (NON_TEXT_CUSTOM_MODEL_RE.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = typeof item?.display_name === 'string' && item.display_name.trim()
      ? item.display_name.trim()
      : id;
    out.push({ id, label });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

async function fetchJsonWithTimeout(doFetch, url, fetchOpts, timeoutMs) {
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : CUSTOM_MODELS_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), effectiveTimeout) : null;
  try {
    const res = await doFetch(url, {
      ...fetchOpts,
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = typeof res?.text === 'function' ? await res.text() : '';
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { res, text, json };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function listCustomTranslateModels({
  baseUrl = '',
  apiKey = '',
  fetchFn,
  electron,
  timeoutMs = CUSTOM_MODELS_TIMEOUT_MS,
} = {}) {
  const doFetch = resolveFetchImpl({ electron, fetchFn });
  if (!doFetch) {
    throw new Error('当前运行时不支持网络请求');
  }
  const validated = validateCustomBaseUrl(baseUrl);
  const headers = { Accept: 'application/json' };
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }

  const modelsUrl = buildCustomModelsUrl(validated.baseUrl);
  let primaryErr = '';
  try {
    const { res, text, json } = await fetchJsonWithTimeout(doFetch, modelsUrl, { method: 'GET', headers }, timeoutMs);
    if (res && res.ok) {
      const models = parseCustomModelsResponse(json);
      if (models.length > 0) {
        return { ok: true, available: true, models, source: 'openai', endpoint: modelsUrl, error: '' };
      }
      primaryErr = '接口 /models 未返回可用文本模型';
    } else {
      const apiMsg = json?.error?.message || text.slice(0, 140);
      primaryErr = `HTTP ${res ? res.status : 'error'}${apiMsg ? `: ${apiMsg}` : ''}`;
    }
  } catch (err) {
    primaryErr = err?.name === 'AbortError' ? '拉取模型列表超时' : err?.message || '拉取模型列表失败';
  }

  // 本机 Ollama 回退：查询 /api/tags 获取已安装模型
  if (validated.isLoopback || /:11434\b/.test(validated.baseUrl)) {
    const ollamaUrl = `${validated.origin}/api/tags`;
    try {
      const { res, json } = await fetchJsonWithTimeout(doFetch, ollamaUrl, { method: 'GET', headers }, timeoutMs);
      if (res && res.ok) {
        const models = parseCustomModelsResponse(json);
        if (models.length > 0) {
          return { ok: true, available: true, models, source: 'ollama', endpoint: ollamaUrl, error: '' };
        }
      }
    } catch {
      // 保留主错误提示
    }
  }

  return {
    ok: false,
    available: false,
    models: [],
    source: 'openai',
    endpoint: modelsUrl,
    error: primaryErr || '无法获取自定义 API 模型列表',
  };
}

async function requestCustomTranslateChat({
  baseUrl = '',
  apiKey = '',
  model = '',
  systemPrompt = THOUGHT_TRANSLATE_SYSTEM_PROMPT,
  userPrompt = '',
  fetchFn,
  electron,
  timeoutMs = CUSTOM_CHAT_TIMEOUT_MS,
} = {}) {
  const doFetch = resolveFetchImpl({ electron, fetchFn });
  if (!doFetch) {
    throw new Error('当前运行时不支持网络请求');
  }
  const validated = validateCustomBaseUrl(baseUrl);
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (!cleanModel) {
    throw new Error('请先拉取并选择自定义 API 的可用模型');
  }
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }
  const chatUrl = buildCustomChatUrl(validated.baseUrl);
  const body = JSON.stringify({
    model: cleanModel,
    temperature: 0.1,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: String(userPrompt || '') },
    ],
  });

  const { res, text, json } = await fetchJsonWithTimeout(
    doFetch,
    chatUrl,
    { method: 'POST', headers, body },
    timeoutMs
  );

  if (!res || !res.ok) {
    const status = res ? res.status : 0;
    const rawMsg = String(json?.error?.message || json?.error || text || '').trim().slice(0, 200);
    if (status === 404 || agyCli.isModelNotFoundMessage(rawMsg)) {
      throw new Error(`自定义模型「${cleanModel}」不存在或不可用，请点击「拉取模型」重新选择真实模型`);
    }
    if (status === 401 || status === 403) {
      throw new Error(`自定义 API 鉴权失败 (HTTP ${status})，请检查 API Key`);
    }
    if (status === 429) {
      throw new Error('自定义 API 触发限流 (HTTP 429)，请稍后重试或切换模型');
    }
    throw new Error(`自定义 API 请求失败 (HTTP ${status || 'error'})${rawMsg ? `: ${rawMsg}` : ''}`);
  }

  const translated = extractChatMessageText(json);
  if (!translated && String(userPrompt || '').trim()) {
    throw new Error('自定义 API 返回空翻译结果');
  }
  return translated;
}

function resolveEffectiveTranslateConfig(opts = {}, { target = 'thought' } = {}) {
  const st = opts.state && typeof opts.state === 'object' ? opts.state : {};
  let engine = '';
  let model = 'auto';

  if (target === 'title') {
    const titleRaw = typeof opts.engine === 'string' && opts.engine.trim()
      ? opts.engine.trim()
      : typeof st.titleTranslateEngine === 'string' && st.titleTranslateEngine.trim()
        ? st.titleTranslateEngine.trim()
        : 'inherit';
    if (titleRaw === 'inherit') {
      engine = typeof st.translateEngine === 'string' && st.translateEngine.trim() ? st.translateEngine.trim() : 'google';
      model = typeof opts.model === 'string' && opts.model.trim()
        ? opts.model.trim()
        : typeof st.translateModel === 'string' && st.translateModel.trim()
          ? st.translateModel.trim()
          : 'auto';
    } else {
      engine = titleRaw;
      model = typeof opts.model === 'string' && opts.model.trim()
        ? opts.model.trim()
        : typeof st.titleTranslateModel === 'string' && st.titleTranslateModel.trim()
          ? st.titleTranslateModel.trim()
          : 'auto';
    }
  } else {
    engine = typeof opts.engine === 'string' && opts.engine.trim()
      ? opts.engine.trim()
      : typeof st.translateEngine === 'string' && st.translateEngine.trim()
        ? st.translateEngine.trim()
        : 'google';
    model = typeof opts.model === 'string' && opts.model.trim()
      ? opts.model.trim()
      : typeof st.translateModel === 'string' && st.translateModel.trim()
        ? st.translateModel.trim()
        : 'auto';
  }

  if (engine !== 'google' && engine !== 'local' && engine !== 'agy' && engine !== 'custom') {
    engine = 'google';
  }

  const customBaseUrl = typeof opts.customBaseUrl === 'string'
    ? opts.customBaseUrl.trim()
    : typeof st.customTranslateBaseUrl === 'string'
      ? st.customTranslateBaseUrl.trim()
      : '';
  const customApiKey = typeof opts.customApiKey === 'string'
    ? opts.customApiKey.trim()
    : typeof st.customTranslateApiKey === 'string'
      ? st.customTranslateApiKey.trim()
      : '';
  const customModel = typeof opts.customModel === 'string'
    ? opts.customModel.trim()
    : typeof st.customTranslateModel === 'string'
      ? st.customTranslateModel.trim()
      : '';

  return {
    engine,
    model: model || 'auto',
    customBaseUrl,
    customApiKey,
    customModel,
  };
}

async function requestModelTranslation({
  engine = 'agy',
  model = 'auto',
  customBaseUrl = '',
  customApiKey = '',
  customModel = '',
  systemPrompt = THOUGHT_TRANSLATE_SYSTEM_PROMPT,
  userPrompt = '',
  fetchFn,
  electron,
  timeoutMs = 0,
  agyRunner = null,
} = {}) {
  if (engine === 'custom') {
    const text = await requestCustomTranslateChat({
      baseUrl: customBaseUrl,
      apiKey: customApiKey,
      model: customModel,
      systemPrompt,
      userPrompt,
      fetchFn,
      electron,
      timeoutMs: timeoutMs > 0 ? timeoutMs : CUSTOM_CHAT_TIMEOUT_MS,
    });
    return {
      text,
      engine: 'custom',
      modelId: customModel.trim(),
      modelLabel: customModel.trim(),
      fallbackFrom: '',
    };
  }
  if (engine === 'agy') {
    const runner = agyRunner || getSharedAgyTranslator();
    const res = await runner.runTurn({
      prompt: `${systemPrompt}\n\n${userPrompt}`,
      requestedModel: model || 'auto',
      timeoutMs: timeoutMs > 0 ? timeoutMs : AGY_TRANSLATE_TIMEOUT_MS,
    });
    const cleaned = stripReasoningBlocks(res?.text || '');
    if (!cleaned && String(userPrompt || '').trim()) {
      throw new Error('官方 agy CLI 返回空翻译结果');
    }
    return {
      text: cleaned,
      engine: 'agy',
      modelId: res.modelId || '',
      modelLabel: res.modelLabel || res.modelId || '官方 agy',
      fallbackFrom: res.fallbackFrom || '',
    };
  }
  throw new Error(`不支持的模型翻译引擎: ${engine}`);
}

async function withGoogleConcurrencySlot(fn) {
  if (googleInFlightActive >= GOOGLE_GLOBAL_MAX_INFLIGHT) {
    await new Promise((resolve) => googleInFlightQueue.push(resolve));
  }
  googleInFlightActive += 1;
  try {
    return await fn();
  } finally {
    googleInFlightActive = Math.max(0, googleInFlightActive - 1);
    const next = googleInFlightQueue.shift();
    if (next) next();
  }
}

function getOrderedGoogleEndpoints(now = Date.now()) {
  const healthy = [];
  const cooled = [];
  for (const ep of TRANSLATE_ENDPOINTS) {
    const until = googleEndpointFailedUntil.get(ep) || 0;
    if (until > now) {
      cooled.push({ ep, until });
    } else {
      if (until) googleEndpointFailedUntil.delete(ep);
      healthy.push(ep);
    }
  }
  if (lastHealthyGoogleEndpoint) {
    const idx = healthy.indexOf(lastHealthyGoogleEndpoint);
    if (idx > 0) {
      healthy.splice(idx, 1);
      healthy.unshift(lastHealthyGoogleEndpoint);
    }
  }
  cooled.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooled.map((x) => x.ep)];
}

function markGoogleEndpointFailed(ep, now = Date.now()) {
  if (!ep) return;
  googleEndpointFailedUntil.set(ep, now + GOOGLE_ENDPOINT_COOLDOWN_MS);
  if (lastHealthyGoogleEndpoint === ep) lastHealthyGoogleEndpoint = '';
}

function markGoogleEndpointHealthy(ep) {
  if (!ep) return;
  googleEndpointFailedUntil.delete(ep);
  lastHealthyGoogleEndpoint = ep;
}

function lruGet(cache, key) {
  if (!cache.has(key)) return null;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, val, maxSize) {
  if (!key || typeof val !== 'string') return;
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, val);
}

function clearThoughtTranslateCache() {
  thoughtTranslateCache.clear();
  thoughtTranslateInFlight.clear();
  googleEndpointFailedUntil.clear();
  lastHealthyGoogleEndpoint = '';
}

async function requestGoogleTranslate(queryText, { electron, fetchFn, timeoutMs = THOUGHT_TIMEOUT_MS } = {}) {
  const doFetch = resolveFetchImpl({ electron, fetchFn });
  if (!doFetch) {
    throw new Error('当前运行时不支持网络请求');
  }

  const body = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: 'zh-CN',
    dt: 't',
    q: queryText,
  }).toString();

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : THOUGHT_TIMEOUT_MS;

  return withGoogleConcurrencySlot(async () => {
    const endpoints = getOrderedGoogleEndpoints();
    const deadline = Date.now() + effectiveTimeout;
    let lastErr = null;
    for (let idx = 0; idx < endpoints.length; idx++) {
      const endpoint = endpoints[idx];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastErr = lastErr || new Error('翻译请求超时');
        break;
      }
      const hasNext = idx < endpoints.length - 1;
      const attemptTimeout = hasNext
        ? Math.max(1, Math.min(remaining, Math.ceil(remaining * 0.65)))
        : remaining;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), attemptTimeout) : null;
      try {
        const res = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          },
          body,
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!res || !res.ok) {
          const stCode = res ? res.status : 'error';
          if (stCode === 429) {
            throw new Error('免费在线翻译触发限流 (HTTP 429)，建议切至本地离线小模型');
          }
          throw new Error(`HTTP ${stCode}`);
        }
        const data = await res.json();
        const translated = Array.isArray(data?.[0])
          ? data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('')
          : '';
        if (!translated && String(queryText || '').trim()) {
          throw new Error('空翻译响应');
        }
        markGoogleEndpointHealthy(endpoint);
        return translated;
      } catch (err) {
        lastErr = err;
        markGoogleEndpointFailed(endpoint);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastErr || new Error('翻译请求失败');
  });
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

async function translateBatchChunkGoogle(chunk, opts = {}) {
  if (chunk.length === 1) {
    const single = await requestGoogleTranslate(chunk[0], opts);
    return [single.trim()];
  }
  const combined = chunk.map((text, idx) => (idx === 0 ? text : `\n\n[[KDP_${idx}]]\n\n${text}`)).join('');
  const joined = await requestGoogleTranslate(combined, opts);
  const split = splitBatchTranslation(joined, chunk.length);
  if (split) return split;

  // 若偶发分隔符缺失，对该批内部以小并发逐条兜底确保 100% 不串段
  const out = new Array(chunk.length);
  const concurrency = 3;
  let cursor = 0;
  async function worker() {
    while (cursor < chunk.length) {
      const i = cursor++;
      const res = await requestGoogleTranslate(chunk[i], opts);
      out[i] = res.trim();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunk.length) }, () => worker()));
  return out;
}

function buildThoughtModelPrompt(chunk) {
  if (chunk.length === 1) {
    return `请将以下内容翻译为简体中文（保留 __KDC0__ 等占位符，仅输出译文）：\n\n${chunk[0]}`;
  }
  const combined = chunk.map((text, idx) => (idx === 0 ? text : `\n\n[[KDP_${idx}]]\n\n${text}`)).join('');
  return `请将以下多段内容分别翻译为简体中文，必须原样保留每个 [[KDP_n]] 分隔标记与 __KDCn__ 占位符，仅输出译文：\n\n${combined}`;
}

async function translateBatchChunkModel(chunk, cfg, opts = {}, metaOut = null) {
  const callSingle = async (text) => {
    const res = await requestModelTranslation({
      ...cfg,
      systemPrompt: THOUGHT_TRANSLATE_SYSTEM_PROMPT,
      userPrompt: buildThoughtModelPrompt([text]),
      fetchFn: opts.fetchFn,
      electron: opts.electron,
      timeoutMs: opts.timeoutMs,
      agyRunner: opts.agyRunner,
    });
    if (metaOut) {
      if (res.modelId) metaOut.modelId = res.modelId;
      if (res.modelLabel) metaOut.modelLabel = res.modelLabel;
      if (res.fallbackFrom) metaOut.fallbackFrom = res.fallbackFrom;
    }
    return res.text.trim();
  };

  if (chunk.length === 1) {
    return [await callSingle(chunk[0])];
  }
  const res = await requestModelTranslation({
    ...cfg,
    systemPrompt: THOUGHT_TRANSLATE_SYSTEM_PROMPT,
    userPrompt: buildThoughtModelPrompt(chunk),
    fetchFn: opts.fetchFn,
    electron: opts.electron,
    timeoutMs: opts.timeoutMs,
    agyRunner: opts.agyRunner,
  });
  if (metaOut) {
    if (res.modelId) metaOut.modelId = res.modelId;
    if (res.modelLabel) metaOut.modelLabel = res.modelLabel;
    if (res.fallbackFrom) metaOut.fallbackFrom = res.fallbackFrom;
  }
  const split = splitBatchTranslation(res.text, chunk.length);
  if (split) return split;

  // 若模型偶发丢失分隔符，降级逐条翻译确保绝不串段
  const out = new Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    out[i] = await callSingle(chunk[i]);
  }
  return out;
}

async function translateBatchToZhCN(texts, opts = {}) {
  if (!Array.isArray(texts)) {
    throw new Error('无效的翻译入参');
  }
  const items = texts.slice(0, 200).map((t) => String(t ?? '').trim().slice(0, 4000));
  let totalChars = 0;
  for (const s of items) totalChars += s.length;
  if (totalChars > 80000) {
    throw new Error('翻译文本总长超出限制');
  }

  const cfg = resolveEffectiveTranslateConfig(opts, { target: 'thought' });
  const meta = {
    engine: cfg.engine,
    modelId:
      cfg.engine === 'google'
        ? 'google'
        : cfg.engine === 'local'
          ? localMt.LOCAL_MT_MODEL_ID
          : cfg.engine === 'custom'
            ? cfg.customModel
            : cfg.model,
    modelLabel:
      cfg.engine === 'google'
        ? '免费在线翻译'
        : cfg.engine === 'local'
          ? localMt.LOCAL_MT_MODEL_LABEL
          : cfg.engine === 'custom'
            ? cfg.customModel || '自定义 API'
            : '官方 agy',
    fallbackFrom: '',
  };

  if (cfg.engine === 'custom') {
    validateCustomBaseUrl(cfg.customBaseUrl);
    if (!cfg.customModel) {
      throw new Error('请先在设置中拉取并选择自定义 API 模型');
    }
  } else if (cfg.engine === 'local' && !opts.localMtWorkerFactory) {
    const st = localMt.getLocalMtStatus({ dataDir: opts.dataDir });
    if (!st.ready) {
      throw new Error('尚未下载本地离线小模型，请在面板「调整引擎 → 小模型」点击下载（约 56 MB）');
    }
  } else if (cfg.engine === 'agy' && !opts.agyRunner) {
    const listFn = typeof opts.listAgyModelsFn === 'function' ? opts.listAgyModelsFn : agyCli.listLiveAgyModels;
    const listed = await listFn({ force: false });
    if (!listed.available) {
      throw new Error(listed.error || '未检测到官方 agy CLI');
    }
    const validated = agyCli.resolveValidatedAgyModel(cfg.model, listed.models);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    cfg.model = validated.modelId;
    meta.modelId = validated.modelId;
    meta.modelLabel = validated.label;
    meta.fallbackFrom = validated.fallbackFrom;
  }

  const cacheScope =
    cfg.engine === 'google'
      ? 'google'
      : cfg.engine === 'local'
        ? `local:${localMt.LOCAL_MT_MODEL_ID}`
        : cfg.engine === 'custom'
          ? `custom:${cfg.customBaseUrl}|${cfg.customModel}`
          : `agy:${meta.modelId || cfg.model}`;
  const makeCacheKey = (s) => `${cacheScope}\u0000${s}`;

  let cachedCount = 0;
  const needFetch = [];
  const waitPromises = [];
  const seenMissing = new Set();

  for (const text of items) {
    if (!text) continue;
    const key = makeCacheKey(text);
    const hit = lruGet(thoughtTranslateCache, key);
    if (hit !== null) {
      cachedCount++;
      continue;
    }
    if (seenMissing.has(text)) continue;
    seenMissing.add(text);
    const inFlight = thoughtTranslateInFlight.get(key);
    if (inFlight) {
      waitPromises.push(inFlight);
    } else {
      needFetch.push(text);
    }
  }

  let fetchedCount = 0;
  if (needFetch.length > 0) {
    const batchCharLimit = cfg.engine === 'google' ? THOUGHT_BATCH_CHAR_LIMIT : THOUGHT_LLM_BATCH_CHAR_LIMIT;
    const batches = [];
    let cur = [];
    let curChars = 0;
    for (const s of needFetch) {
      const sepCost = cur.length > 0 ? 16 : 0;
      if (cur.length > 0 && curChars + sepCost + s.length > batchCharLimit) {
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
      const key = makeCacheKey(s);
      let resolveFn;
      let rejectFn;
      const p = new Promise((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
      });
      p.catch(() => {});
      thoughtTranslateInFlight.set(key, p);
      deferred.set(s, { key, resolveFn, rejectFn });
    }

    try {
      let bCursor = 0;
      let batchFailed = false;
      const maxConc =
        cfg.engine === 'google' ? GOOGLE_BATCH_CONCURRENCY : cfg.engine === 'custom' ? CUSTOM_BATCH_CONCURRENCY : 1;
      const workerCount = Math.min(maxConc, batches.length);
      async function batchWorker() {
        while (!batchFailed && bCursor < batches.length) {
          const batch = batches[bCursor++];
          try {
            let translatedList;
            if (cfg.engine === 'google') {
              translatedList = await translateBatchChunkGoogle(batch, opts);
            } else if (cfg.engine === 'local') {
              const localRes = await localMt.translateBatchLocalMt(batch, {
                dataDir: opts.dataDir,
                timeoutMs: opts.timeoutMs,
                workerFactory: opts.localMtWorkerFactory,
              });
              translatedList = localRes.translations;
            } else {
              translatedList = await translateBatchChunkModel(batch, cfg, opts, meta);
            }
            for (let i = 0; i < batch.length; i++) {
              const src = batch[i];
              const dst = translatedList[i] ?? src;
              const rec = deferred.get(src);
              lruSet(thoughtTranslateCache, rec.key, dst, THOUGHT_CACHE_MAX);
              fetchedCount++;
              rec?.resolveFn(dst);
            }
          } catch (err) {
            batchFailed = true;
            throw err;
          }
        }
      }
      await Promise.all(Array.from({ length: workerCount }, () => batchWorker()));
    } catch (err) {
      for (const s of needFetch) {
        deferred.get(s)?.rejectFn(err);
      }
      throw err;
    } finally {
      for (const s of needFetch) {
        thoughtTranslateInFlight.delete(makeCacheKey(s));
      }
    }
  }

  if (waitPromises.length > 0) {
    await Promise.all(waitPromises);
  }

  const translations = items.map((s) => (s ? lruGet(thoughtTranslateCache, makeCacheKey(s)) ?? s : ''));
  return {
    translations,
    cachedCount,
    fetchedCount,
    engine: meta.engine,
    modelId: meta.modelId,
    modelLabel: meta.modelLabel,
    fallbackFrom: meta.fallbackFrom,
  };
}

async function testTranslateConfig(opts = {}) {
  const startedAt = Date.now();
  const cfg = resolveEffectiveTranslateConfig(opts, { target: opts.target || 'thought' });
  const sample = 'Fix login timeout bug';

  if (cfg.engine === 'google') {
    const translated = await requestGoogleTranslate(sample, {
      fetchFn: opts.fetchFn,
      electron: opts.electron,
      timeoutMs: opts.timeoutMs || THOUGHT_TIMEOUT_MS,
    });
    return {
      ok: true,
      engine: 'google',
      modelId: 'google',
      modelLabel: '免费在线翻译',
      translated: String(translated || '').trim(),
      latencyMs: Date.now() - startedAt,
      fallbackFrom: '',
    };
  }

  if (cfg.engine === 'local') {
    const localRes = await localMt.translateBatchLocalMt([sample], {
      dataDir: opts.dataDir,
      timeoutMs: opts.timeoutMs,
      workerFactory: opts.localMtWorkerFactory,
    });
    return {
      ok: true,
      engine: 'local',
      modelId: localRes.modelId,
      modelLabel: localRes.modelLabel,
      translated: String(localRes.translations[0] || '').trim(),
      latencyMs: Date.now() - startedAt,
      fallbackFrom: '',
    };
  }

  if (cfg.engine === 'custom') {
    validateCustomBaseUrl(cfg.customBaseUrl);
    if (!cfg.customModel) {
      throw new Error('请先点击「拉取模型」并选择一个真实可用模型');
    }
    const res = await requestModelTranslation({
      ...cfg,
      systemPrompt: THOUGHT_TRANSLATE_SYSTEM_PROMPT,
      userPrompt: buildThoughtModelPrompt([sample]),
      fetchFn: opts.fetchFn,
      electron: opts.electron,
      timeoutMs: opts.timeoutMs || CUSTOM_CHAT_TIMEOUT_MS,
    });
    return {
      ok: true,
      engine: 'custom',
      modelId: res.modelId,
      modelLabel: res.modelLabel,
      translated: res.text,
      latencyMs: Date.now() - startedAt,
      fallbackFrom: '',
    };
  }

  // agy
  const listFn = typeof opts.listAgyModelsFn === 'function' ? opts.listAgyModelsFn : agyCli.listLiveAgyModels;
  const listed = await listFn({ force: opts.forceRefresh === true });
  if (!listed.available) {
    throw new Error(listed.error || '未检测到官方 agy CLI');
  }
  const validated = agyCli.resolveValidatedAgyModel(cfg.model, listed.models);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const res = await requestModelTranslation({
    engine: 'agy',
    model: validated.modelId,
    systemPrompt: THOUGHT_TRANSLATE_SYSTEM_PROMPT,
    userPrompt: buildThoughtModelPrompt([sample]),
    timeoutMs: opts.timeoutMs || AGY_TRANSLATE_TIMEOUT_MS,
    agyRunner: opts.agyRunner,
  });
  return {
    ok: true,
    engine: 'agy',
    modelId: res.modelId || validated.modelId,
    modelLabel: res.modelLabel || validated.label,
    translated: res.text,
    latencyMs: Date.now() - startedAt,
    fallbackFrom: validated.fallbackFrom || res.fallbackFrom || '',
  };
}

const logoDataUrlCache = new Map();
const panelAssetsCache = new Map();

function getFileStatSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch (_e) {
    return '';
  }
}

function readLogoDataUrl(pluginRoot = PLUGIN_ROOT) {
  try {
    const logoPath = path.join(pluginRoot, 'assets', 'logo.svg');
    const sig = getFileStatSig(logoPath);
    if (!sig) {
      logoDataUrlCache.delete(logoPath);
      return '';
    }
    const cached = logoDataUrlCache.get(logoPath);
    if (cached && cached.sig === sig) {
      return cached.value;
    }
    const svgText = fs.readFileSync(logoPath, 'utf8');
    const pngMatch = svgText.match(/href="(data:image\/png;base64,[^"]+)"/i);
    const value =
      pngMatch && pngMatch[1]
        ? pngMatch[1]
        : `data:image/svg+xml;base64,${Buffer.from(svgText, 'utf8').toString('base64')}`;
    if (logoDataUrlCache.size >= 16) {
      const oldest = logoDataUrlCache.keys().next().value;
      if (oldest !== undefined) logoDataUrlCache.delete(oldest);
    }
    logoDataUrlCache.set(logoPath, { sig, value });
    return value;
  } catch (_e) {
    return '';
  }
}

function readPanelAssets(pluginRoot = PLUGIN_ROOT) {
  const panelDir = path.join(pluginRoot, 'sidecars', 'prompt_panel');
  const htmlPath = path.join(panelDir, 'index.html');
  const cssPath = path.join(panelDir, 'styles.css');
  const logoPath = path.join(pluginRoot, 'assets', 'logo.svg');
  const htmlSig = getFileStatSig(htmlPath);
  const cssSig = getFileStatSig(cssPath);
  const logoSig = getFileStatSig(logoPath);
  const cacheKey = `${panelDir}|${logoPath}`;
  const cached = panelAssetsCache.get(cacheKey);
  if (cached && htmlSig && cssSig && cached.htmlSig === htmlSig && cached.cssSig === cssSig && cached.logoSig === logoSig) {
    return { ...cached.value };
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const rawBody = bodyMatch ? bodyMatch[1] : html;
  const bodyHtml = rawBody.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').trim();
  const value = { bodyHtml, css, logoDataUrl: readLogoDataUrl(pluginRoot) };
  if (htmlSig && cssSig) {
    if (panelAssetsCache.size >= 16) {
      const oldest = panelAssetsCache.keys().next().value;
      if (oldest !== undefined) panelAssetsCache.delete(oldest);
    }
    panelAssetsCache.set(cacheKey, { htmlSig, cssSig, logoSig, value });
  }
  return { ...value };
}

module.exports = {
  TRANSLATE_ENDPOINTS,
  requestGoogleTranslate,
  translateBatchToZhCN,
  clearThoughtTranslateCache,
  resolveEffectiveTranslateConfig,
  listCustomTranslateModels,
  requestCustomTranslateChat,
  requestModelTranslation,
  testTranslateConfig,
  listAgyTranslateModels: agyCli.listLiveAgyModels,
  stopAgyTranslator,
  getAgyTranslatorStatus,
  getLocalMtStatus: localMt.getLocalMtStatus,
  downloadLocalMtModel: localMt.downloadLocalMtModel,
  removeLocalMtModel: localMt.removeLocalMtModel,
  translateBatchLocalMt: localMt.translateBatchLocalMt,
  stopLocalMtWorker: localMt.stopLocalMtWorker,
  readLogoDataUrl,
  readPanelAssets,
};

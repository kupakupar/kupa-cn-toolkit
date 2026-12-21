import { createRequire } from 'node:module';
import path from 'node:path';
import {
  CONVERSATION_SERVICE_PREFIX,
  getSummaryTimestampMs,
  isTopLevelConversation,
  listAllConversations,
  mergeConversationSummaries,
} from './conversation-catalog.mjs';

const require = createRequire(import.meta.url);
const { getCnDataDir: getDataDir } = require('./runtime-config.cjs');
const { atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');
const {
  TRANSLATE_ENDPOINTS,
  requestGoogleTranslate,
  resolveEffectiveTranslateConfig,
  requestModelTranslation,
  translateBatchLocalMt,
  getLocalMtModelMeta,
} = require('./llm-translation.cjs');
const {
  getEffectiveTrajectoryTitle,
  needsTitleTranslation,
  sanitizeGeneratedChineseTitle,
} = require('./title-utils.cjs');

export {
  CONVERSATION_SERVICE_PREFIX,
  TRANSLATE_ENDPOINTS,
  getSummaryTimestampMs,
  isTopLevelConversation,
  listAllConversations,
  mergeConversationSummaries,
};

export const TRANSLATED_TITLES_FILE = 'translated-titles.json';
const MAX_RECORDED_TITLES = 500;
const TITLE_MAX_LEN = 28;

const GOOGLE_BATCH_MAX_ITEMS = 12;
const GOOGLE_BATCH_MAX_CHARS = 1500;
const GOOGLE_TIMEOUT_MS = 8000;
const LLM_TITLE_BATCH_MAX_ITEMS = 10;
const LLM_TITLE_BATCH_MAX_CHARS = 1600;
const LLM_TITLE_TIMEOUT_MS = 22_000;
const MAX_CONSECUTIVE_TRANSPORT_FAILURES = 2;

const TITLE_TRANSLATE_SYSTEM_PROMPT = [
  '你是 Antigravity 对话标题中文翻译器，完全无状态且严禁调用任何工具。',
  '请将每条英文对话标题（或对话首句摘要）翻译或提炼为简洁、自然、准确的简体中文短标题（4~16字，不超过长度上限）。',
  '严格要求：',
  '1. 常见技术专有名词（如 Git、CDP、API、Ollama、Docker、MCP、React 等）可保留原样。',
  '2. 批量输入时必须严格按 [[KDT_0]]、[[KDT_1]] ... 格式逐条输出，编号必须一一对应，不得合并、遗漏或错位。',
  '3. 单条输入时只输出中文标题本身，严禁加引号、句号、序号、前缀或解释。',
].join('\n');

export function resolveEffectiveTitleEngine(state = null, overrides = {}) {
  return resolveEffectiveTranslateConfig({ ...overrides, state }, { target: 'title' });
}

function getTranslatedTitlesFilePath(dataDir) {
  return path.join(getDataDir(dataDir), TRANSLATED_TITLES_FILE);
}

export function readTranslatedTitlesMap(dataDir, { backupCorrupt = false } = {}) {
  const filePath = getTranslatedTitlesFilePath(dataDir);
  const res = readJsonSafeSync(filePath, {
    fallback: null,
    backupCorrupt,
    validate: (p) => Boolean(p && typeof p === 'object'),
  });
  const items = res.ok && res.data && res.data.items && typeof res.data.items === 'object' ? res.data.items : null;
  if (!items) return {};
  const out = {};
  for (const [k, v] of Object.entries(items)) {
    const key = String(k || '').trim().toLowerCase();
    if (!key || !v || typeof v !== 'object') continue;
    out[key] = {
      title: typeof v.title === 'string' ? v.title : '',
      originalTitle: typeof v.originalTitle === 'string' ? v.originalTitle : '',
      source: typeof v.source === 'string' ? v.source : '',
      at: Number.isFinite(Number(v.at)) ? Number(v.at) : 0,
    };
  }
  return out;
}

export function recordTranslatedTitles(records, { dataDir } = {}) {
  const list = Array.isArray(records) ? records : records ? [records] : [];
  const valid = [];
  const now = Date.now();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const convId = String(item.convId || item.conversationId || '').trim().toLowerCase();
    const title = String(item.title || '').trim();
    if (!convId || !title) continue;
    valid.push({
      convId,
      title,
      originalTitle: String(item.originalTitle || '').trim(),
      source: String(item.source || '').trim(),
      at: Number.isFinite(Number(item.at)) && Number(item.at) > 0 ? Number(item.at) : now,
    });
  }
  if (!valid.length) return readTranslatedTitlesMap(dataDir);

  const existing = readTranslatedTitlesMap(dataDir, { backupCorrupt: true });
  for (const entry of valid) {
    existing[entry.convId] = {
      title: entry.title,
      originalTitle: entry.originalTitle,
      source: entry.source,
      at: entry.at,
    };
  }

  const entries = Object.entries(existing);
  if (entries.length > MAX_RECORDED_TITLES) {
    entries.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    entries.length = MAX_RECORDED_TITLES;
  }

  const normalized = {};
  for (const [k, v] of entries) {
    normalized[k] = v;
  }

  const targetPath = getTranslatedTitlesFilePath(dataDir);
  atomicWriteJsonSync(targetPath, {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    items: normalized,
  });
  return normalized;
}

export function collectPendingEnglishTitles(
  summaries,
  {
    mode = 'auto',
    processedMap = null,
    activeIds = null,
    recentWindowMs = 60 * 60 * 1000,
    nowMs = Date.now(),
    limit = 100,
  } = {}
) {
  if (!summaries || typeof summaries !== 'object') return [];
  const results = [];
  const seenKeys = new Set();

  for (const [rawId, summaryObj] of Object.entries(summaries)) {
    const convId = String(rawId || '').trim();
    const key = convId.toLowerCase();
    if (!convId || seenKeys.has(key)) continue;
    if (!summaryObj || typeof summaryObj !== 'object') continue;

    const effectiveTitle = getEffectiveTrajectoryTitle(summaryObj);
    if (!needsTitleTranslation(effectiveTitle)) continue;

    const tsMs = getSummaryTimestampMs(summaryObj);
    if (mode === 'auto') {
      if (processedMap && Object.prototype.hasOwnProperty.call(processedMap, key)) {
        continue;
      }
      const isLive = Boolean(activeIds && typeof activeIds.has === 'function' && activeIds.has(key));
      if (!isLive && recentWindowMs > 0) {
        if (tsMs <= 0 || nowMs - tsMs > recentWindowMs) continue;
      }
    }

    seenKeys.add(key);
    results.push({
      convId,
      effectiveTitle,
      hasAnnotationTitle: Boolean(
        summaryObj.annotations && typeof summaryObj.annotations.title === 'string' && summaryObj.annotations.title.trim()
      ),
      tsMs,
    });
  }

  results.sort((a, b) => b.tsMs - a.tsMs);
  if (limit > 0 && results.length > limit) {
    return results.slice(0, limit);
  }
  return results;
}

function stripCodeFence(raw) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  return m ? m[1].trim() : s;
}

function parseKeyedBatchTitles(raw, count) {
  const cleaned = stripCodeFence(raw);
  if (!cleaned) return null;
  if (count <= 1) {
    const withoutTag = cleaned.replace(/^\[\[\s*KDT_\d+\s*\]\]\s*/i, '').trim();
    return withoutTag ? [withoutTag] : null;
  }

  // Case A: [[KDT_0]] title0 ... [[KDT_1]] title1 ...
  const keyedRegex = /\[\[\s*KDT_(\d+)\s*\]\]/gi;
  const matches = [];
  let m;
  while ((m = keyedRegex.exec(cleaned)) !== null) {
    matches.push({ idx: Number(m[1]), start: m.index, end: m.index + m[0].length });
  }

  if (matches.length >= count && matches[0]?.idx === 0) {
    const out = new Array(count).fill('');
    const seen = new Set();
    for (let i = 0; i < matches.length; i++) {
      const cur = matches[i];
      if (cur.idx < 0 || cur.idx >= count || seen.has(cur.idx)) return null;
      seen.add(cur.idx);
      const nextStart = i + 1 < matches.length ? matches[i + 1].start : cleaned.length;
      out[cur.idx] = cleaned.slice(cur.end, nextStart).trim();
    }
    if (seen.size === count) return out;
  }

  // Case B: item0 \n\n [[KDT_1]] \n\n item1 ... (Google Translate / separator style)
  const sepRegex = /\s*\[\[\s*KDT_(\d+)\s*\]\]\s*/gi;
  const parts = [];
  let lastEnd = 0;
  let expectedIdx = 1;
  while ((m = sepRegex.exec(cleaned)) !== null) {
    const idx = Number(m[1]);
    if (idx !== expectedIdx) return null;
    parts.push(cleaned.slice(lastEnd, m.index).trim());
    lastEnd = m.index + m[0].length;
    expectedIdx++;
  }
  parts.push(cleaned.slice(lastEnd).trim());
  if (parts.length === count && expectedIdx === count) {
    return parts;
  }

  return null;
}

function packTitleBatches(items, maxItems, maxChars) {
  const batches = [];
  let cur = [];
  let curChars = 0;
  for (const item of items) {
    const len = String(item.title || '').length + 14;
    if (cur.length > 0 && (cur.length >= maxItems || curChars + len > maxChars)) {
      batches.push(cur);
      cur = [item];
      curChars = len;
    } else {
      cur.push(item);
      curChars += len;
    }
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

async function runConcurrentWorkers(items, concurrency, fn) {
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

function formatSingleTitlePrompt(item, maxLen) {
  const title = item.title ? item.title.slice(0, 200) : '';
  const ctx = item.context ? item.context.slice(0, 240) : '';
  if (title && ctx) {
    return `请将以下对话标题翻译为不超过 ${maxLen} 字的简体中文短标题（仅输出标题本身）：\n英文标题：${title}\n首句参考：${ctx}`;
  }
  if (title) {
    return `请将以下英文对话标题翻译为不超过 ${maxLen} 字的简体中文短标题（仅输出标题本身）：\n${title}`;
  }
  return `请根据以下对话首句提炼一个不超过 ${maxLen} 字的简体中文短标题（仅输出标题本身）：\n${ctx}`;
}

function formatBatchTitlePrompt(batch, maxLen) {
  const lines = batch.map((it, idx) => {
    const raw = it.title || it.context.slice(0, 140);
    return `[[KDT_${idx}]] ${raw}`;
  });
  return `请将以下 ${batch.length} 条对话标题分别翻译为不超过 ${maxLen} 字的简体中文短标题，必须严格保留每条前缀 [[KDT_n]] 且逐条对应输出：\n\n${lines.join('\n')}`;
}

export async function translateTitlesBatch(
  rawItems,
  {
    state = null,
    engine = '',
    model = '',
    customBaseUrl,
    customApiKey,
    customModel,
    fetchFn = null,
    agyRunner = null,
    localMtWorkerFactory = null,
    dataDir = undefined,
    maxLen = TITLE_MAX_LEN,
    timeoutMs = 0,
    metaOut = null,
  } = {}
) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const normalized = rawItems.map((entry, idx) => {
    if (typeof entry === 'string') {
      return { idx, title: entry.trim(), context: '' };
    }
    return {
      idx,
      title: String(entry?.title ?? entry?.effectiveTitle ?? '').trim(),
      context: String(entry?.context ?? '').trim(),
    };
  });

  const out = new Array(normalized.length).fill('');
  const actionable = normalized.filter((it) => Boolean(it.title || it.context));
  if (!actionable.length) return out;

  const cfg = resolveEffectiveTranslateConfig(
    { state, engine, model, customBaseUrl, customApiKey, customModel },
    { target: 'title' }
  );
  if (metaOut && typeof metaOut === 'object') {
    const localMeta = getLocalMtModelMeta(localMtWorkerFactory ? 'bergamot' : cfg.localMtProfile);
    metaOut.engine = cfg.engine;
    metaOut.modelId =
      cfg.engine === 'google'
        ? 'google'
        : cfg.engine === 'local'
          ? localMeta.modelId
          : cfg.engine === 'custom'
            ? cfg.customModel
            : cfg.model;
    metaOut.modelLabel =
      cfg.engine === 'google'
        ? '免费在线翻译'
        : cfg.engine === 'local'
          ? localMeta.modelLabel
          : cfg.engine === 'custom'
            ? cfg.customModel || '自定义 API'
            : '官方 agy';
    metaOut.lastError = '';
  }

  if (cfg.engine === 'local') {
    const batches = packTitleBatches(actionable, 16, 2400);
    for (const batch of batches) {
      try {
        const inputs = batch.map((it) => it.title || it.context.slice(0, 120));
        const res = await translateBatchLocalMt(inputs, {
          dataDir,
          profile: cfg.localMtProfile,
          mode: 'title',
          timeoutMs: timeoutMs > 0 ? timeoutMs : LLM_TITLE_TIMEOUT_MS,
          workerFactory: localMtWorkerFactory,
          fetchFn,
        });
        if (metaOut && typeof metaOut === 'object') {
          if (res.modelId) metaOut.modelId = res.modelId;
          if (res.modelLabel) metaOut.modelLabel = res.modelLabel;
        }
        for (let i = 0; i < batch.length; i++) {
          out[batch[i].idx] = sanitizeGeneratedChineseTitle(res.translations[i] || '', maxLen);
        }
      } catch (err) {
        if (metaOut && typeof metaOut === 'object') {
          metaOut.lastError = err?.message || String(err);
        }
        break;
      }
    }
    return out;
  }

  if (cfg.engine === 'agy' || cfg.engine === 'custom') {
    const llmTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : LLM_TITLE_TIMEOUT_MS;
    const batches = packTitleBatches(actionable, LLM_TITLE_BATCH_MAX_ITEMS, LLM_TITLE_BATCH_MAX_CHARS);
    let consecutiveTransportFailures = 0;

    for (const batch of batches) {
      if (batch.length === 1) {
        try {
          const res = await requestModelTranslation({
            ...cfg,
            systemPrompt: TITLE_TRANSLATE_SYSTEM_PROMPT,
            userPrompt: formatSingleTitlePrompt(batch[0], maxLen),
            fetchFn,
            timeoutMs: llmTimeout,
            agyRunner,
          });
          consecutiveTransportFailures = 0;
          if (metaOut && typeof metaOut === 'object') {
            if (res.modelId) metaOut.modelId = res.modelId;
            if (res.modelLabel) metaOut.modelLabel = res.modelLabel;
          }
          out[batch[0].idx] = sanitizeGeneratedChineseTitle(res.text, maxLen);
        } catch (err) {
          if (metaOut && typeof metaOut === 'object') {
            metaOut.lastError = err?.message || String(err);
          }
          consecutiveTransportFailures++;
          if (consecutiveTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) break;
        }
        continue;
      }

      let batchRaw = '';
      let transportFailed = false;
      try {
        const res = await requestModelTranslation({
          ...cfg,
          systemPrompt: TITLE_TRANSLATE_SYSTEM_PROMPT,
          userPrompt: formatBatchTitlePrompt(batch, maxLen),
          fetchFn,
          timeoutMs: llmTimeout,
          agyRunner,
        });
        batchRaw = res.text;
        consecutiveTransportFailures = 0;
        if (metaOut && typeof metaOut === 'object') {
          if (res.modelId) metaOut.modelId = res.modelId;
          if (res.modelLabel) metaOut.modelLabel = res.modelLabel;
        }
      } catch (err) {
        transportFailed = true;
        if (metaOut && typeof metaOut === 'object') {
          metaOut.lastError = err?.message || String(err);
        }
        consecutiveTransportFailures++;
      }

      if (transportFailed) {
        if (consecutiveTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) break;
        continue;
      }

      const parts = parseKeyedBatchTitles(batchRaw, batch.length);
      if (parts) {
        for (let i = 0; i < batch.length; i++) {
          out[batch[i].idx] = sanitizeGeneratedChineseTitle(parts[i], maxLen);
        }
        continue;
      }

      let workerTransportFailures = 0;
      const concurrency = cfg.engine === 'custom' ? 2 : 1;
      await runConcurrentWorkers(batch, concurrency, async (item) => {
        if (workerTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) return;
        try {
          const res = await requestModelTranslation({
            ...cfg,
            systemPrompt: TITLE_TRANSLATE_SYSTEM_PROMPT,
            userPrompt: formatSingleTitlePrompt(item, maxLen),
            fetchFn,
            timeoutMs: llmTimeout,
            agyRunner,
          });
          workerTransportFailures = 0;
          out[item.idx] = sanitizeGeneratedChineseTitle(res.text, maxLen);
        } catch (err) {
          if (metaOut && typeof metaOut === 'object') {
            metaOut.lastError = err?.message || String(err);
          }
          workerTransportFailures++;
        }
      });
      if (workerTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) break;
    }
    return out;
  }

  const googleTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : GOOGLE_TIMEOUT_MS;
  const batches = packTitleBatches(actionable, GOOGLE_BATCH_MAX_ITEMS, GOOGLE_BATCH_MAX_CHARS);
  let consecutiveTransportFailures = 0;
  for (const batch of batches) {
    if (batch.length === 1) {
      try {
        const singleInput = batch[0].title || batch[0].context.slice(0, 120);
        const raw = await requestGoogleTranslate(singleInput, { fetchFn, timeoutMs: googleTimeout });
        consecutiveTransportFailures = 0;
        out[batch[0].idx] = sanitizeGeneratedChineseTitle(raw, maxLen);
      } catch (err) {
        if (metaOut && typeof metaOut === 'object') {
          metaOut.lastError = err?.message || String(err);
        }
        // 单条传输失败计数并在连续故障时熔断后续批次，避免逐条放大重试
        consecutiveTransportFailures++;
        if (consecutiveTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) break;
      }
      continue;
    }

    let batchRaw = '';
    let transportFailed = false;
    try {
      const joinedInput = batch
        .map((it, idx) => (idx === 0 ? it.title || it.context.slice(0, 120) : `\n\n[[KDT_${idx}]]\n\n${it.title || it.context.slice(0, 120)}`))
        .join('');
      batchRaw = await requestGoogleTranslate(joinedInput, { fetchFn, timeoutMs: googleTimeout });
      consecutiveTransportFailures = 0;
    } catch (err) {
      if (metaOut && typeof metaOut === 'object') {
        metaOut.lastError = err?.message || String(err);
      }
      transportFailed = true;
      consecutiveTransportFailures++;
    }

    if (transportFailed) {
      if (consecutiveTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) break;
      continue;
    }

    const parts = parseKeyedBatchTitles(batchRaw, batch.length);
    if (parts) {
      for (let i = 0; i < batch.length; i++) {
        out[batch[i].idx] = sanitizeGeneratedChineseTitle(parts[i], maxLen);
      }
      continue;
    }

    // 仅在请求成功但批量分隔符被破坏时降为 3 并发逐条翻译，且遇连续传输故障即时止损
    let workerTransportFailures = 0;
    await runConcurrentWorkers(batch, 3, async (item) => {
      if (workerTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) return;
      try {
        const singleInput = item.title || item.context.slice(0, 120);
        const raw = await requestGoogleTranslate(singleInput, { fetchFn, timeoutMs: googleTimeout });
        workerTransportFailures = 0;
        out[item.idx] = sanitizeGeneratedChineseTitle(raw, maxLen);
      } catch (err) {
        if (metaOut && typeof metaOut === 'object') {
          metaOut.lastError = err?.message || String(err);
        }
        workerTransportFailures++;
      }
    });
    if (workerTransportFailures >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) break;
  }
  return out;
}

function isUpdateConversationConfirmed(res, convId, title) {
  if (!res || typeof res !== 'object') return false;
  const expectedId = String(convId || '').trim().toLowerCase();
  const resId = String(res.id || res.conversation?.id || '').trim().toLowerCase();
  const resTitle =
    typeof res.annotations?.title === 'string'
      ? res.annotations.title
      : typeof res.conversation?.annotations?.title === 'string'
        ? res.conversation.annotations.title
        : undefined;
  if (resId && expectedId && resId === expectedId) {
    return resTitle === undefined || resTitle === title;
  }
  return resTitle === title;
}

/**
 * 写回会话标题：优先使用支持未加载对话的 ConversationService/UpdateConversation，不支持时回退 UpdateConversationAnnotations。
 */
export async function writeConversationTitle(invokeRpc, convId, title, { timeoutMs = 0 } = {}) {
  if (typeof invokeRpc !== 'function') {
    throw new Error('缺少 Language Server RPC 调用通道');
  }
  const hasBudget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0;
  const totalBudget = hasBudget ? Number(timeoutMs) : 5500;
  const deadlineAt = Date.now() + totalBudget;
  const primaryTimeout = hasBudget
    ? Math.min(3000, Math.max(150, Math.ceil(totalBudget * 0.6)))
    : 3000;
  let wrote = false;
  try {
    const res = await invokeRpc(
      `${CONVERSATION_SERVICE_PREFIX}UpdateConversation`,
      {
        conversationId: convId,
        annotations: { title },
      },
      { timeoutMs: primaryTimeout, connectHeader: true }
    );
    if (isUpdateConversationConfirmed(res, convId, title)) {
      wrote = true;
    }
  } catch {
    // 主通道不可用或旧版客户端不支持，自动回退旧注解写回接口
  }

  if (!wrote) {
    const remaining = deadlineAt - Date.now();
    if (hasBudget && remaining < 150) {
      throw new Error('写入会话标题超时预算已耗尽');
    }
    const fallbackTimeout = hasBudget ? Math.min(2500, remaining) : 2500;
    await invokeRpc(
      'UpdateConversationAnnotations',
      {
        cascadeId: convId,
        cascadeIds: [convId],
        annotations: { title },
        mergeAnnotations: true,
      },
      { timeoutMs: fallbackTimeout }
    );
  }
}

export async function applyTranslatedTitles(
  pairs,
  { invokeRpc, dataDir, source = 'google', concurrency = 4 } = {}
) {
  if (!Array.isArray(pairs) || !pairs.length || typeof invokeRpc !== 'function') {
    return { applied: 0, failed: 0, records: [] };
  }

  const records = [];
  let applied = 0;
  let failed = 0;

  await runConcurrentWorkers(pairs, concurrency, async (pair) => {
    const convId = String(pair?.convId || '').trim();
    const title = String(pair?.title || '').trim();
    if (!convId || !title) {
      failed++;
      return;
    }
    try {
      await writeConversationTitle(invokeRpc, convId, title);
      applied++;
      records.push({
        convId,
        title,
        originalTitle: String(pair?.originalTitle || '').trim(),
        source: String(pair?.source || source || '').trim(),
        at: Date.now(),
      });
    } catch {
      failed++;
    }
  });

  if (records.length) {
    recordTranslatedTitles(records, { dataDir });
  }
  return { applied, failed, records };
}

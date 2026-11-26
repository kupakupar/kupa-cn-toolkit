import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { getDataDir } = require('./cn-core.cjs');
const {
  getEffectiveTrajectoryTitle,
  needsTitleTranslation,
  parseProtoTimestampMs,
  sanitizeGeneratedChineseTitle,
} = require('./title-utils.cjs');

export const TRANSLATED_TITLES_FILE = 'translated-titles.json';
export const CONVERSATION_SERVICE_PREFIX = '/product.v1.ConversationService/';
export const MAX_RECORDED_TITLES = 500;
export const TITLE_MAX_LEN = 28;
export const BUILTIN_TITLE_MODELS = [
  'MODEL_GOOGLE_GEMINI_2_5_FLASH',
  'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE',
];
export const TRANSLATE_ENDPOINTS = [
  'https://translate.googleapis.com/translate_a/single',
  'https://translate.google.com/translate_a/single',
];

const MODEL_BATCH_MAX_ITEMS = 12;
const MODEL_BATCH_MAX_CHARS = 1800;
const GOOGLE_BATCH_MAX_ITEMS = 12;
const GOOGLE_BATCH_MAX_CHARS = 1500;
const GOOGLE_TIMEOUT_MS = 8000;
const LS_RPC_TIMEOUT_MS = 5000;

function getTranslatedTitlesFilePath(dataDir) {
  return path.join(getDataDir(dataDir), TRANSLATED_TITLES_FILE);
}

export function readTranslatedTitlesMap(dataDir) {
  const filePath = getTranslatedTitlesFilePath(dataDir);
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return {};
    const parsed = JSON.parse(raw);
    const items = parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object'
      ? parsed.items
      : {};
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
  } catch {
    return {};
  }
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

  const dir = getDataDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const existing = readTranslatedTitlesMap(dataDir);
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
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(
    tmpPath,
    JSON.stringify({ version: 1, updatedAt: new Date(now).toISOString(), items: normalized }, null, 2),
    'utf8'
  );
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch {
    fs.copyFileSync(tmpPath, targetPath);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
  }
  return normalized;
}

export function getSummaryTimestampMs(summaryObj) {
  if (!summaryObj || typeof summaryObj !== 'object') return 0;
  return Math.max(
    parseProtoTimestampMs(summaryObj.lastModifiedTime),
    parseProtoTimestampMs(summaryObj.createdTime),
    parseProtoTimestampMs(summaryObj.lastUserInputTime),
    parseProtoTimestampMs(summaryObj.trajectoryMetadata?.createdAt),
    parseProtoTimestampMs(summaryObj.metadata?.createdAt)
  );
}

/**
 * 判断 ConversationService 返回的会话对象是否为顶层会话（排除蜂群与子智能体会话）。
 */
export function isTopLevelConversation(conv) {
  if (!conv || typeof conv !== 'object') return false;
  const id = String(conv.id || '').trim();
  if (!id) return false;
  const parentId = String(conv.metadata?.parentConversationId || '').trim();
  if (parentId) return false;
  const rootId = String(conv.metadata?.rootConversationId || '').trim();
  if (rootId && rootId.toLowerCase() !== id.toLowerCase()) return false;
  return true;
}

/**
 * 分页拉取 ConversationService 全量本地历史会话（含未点开加载的对话）。
 */
export async function listAllConversations(
  invokeRpc,
  { pageSize = 100, maxPages = 5, includeArchived = false, timeoutMs = 4000 } = {}
) {
  if (typeof invokeRpc !== 'function') {
    throw new Error('缺少 Language Server RPC 调用通道');
  }
  const effectivePageSize = Math.min(100, Math.max(1, Number(pageSize) || 100));
  const effectiveMaxPages = Math.max(1, Number(maxPages) || 5);
  const seenTokens = new Set();
  const seenIds = new Set();
  const conversations = [];
  let pageToken = '';

  for (let page = 0; page < effectiveMaxPages; page++) {
    const body = {
      pageSize: effectivePageSize,
      includeArchived: Boolean(includeArchived),
    };
    if (pageToken) {
      body.pageToken = pageToken;
    }
    const res = await invokeRpc(
      `${CONVERSATION_SERVICE_PREFIX}ListConversations`,
      body,
      { timeoutMs, connectHeader: true }
    );
    const batch = Array.isArray(res?.conversations) ? res.conversations : [];
    for (const conv of batch) {
      const id = String(conv?.id || '').trim();
      const key = id.toLowerCase();
      if (!key || seenIds.has(key)) continue;
      seenIds.add(key);
      conversations.push(conv);
    }
    const nextToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
    if (!nextToken || seenTokens.has(nextToken)) {
      break;
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  return conversations;
}

/**
 * 合并全量 ConversationService 列表与内存 GetAllCascadeTrajectories 摘要，过滤子会话并保留运行态信息。
 */
export function mergeConversationSummaries(conversations, trajectorySummaries) {
  const merged = {};
  const keyMap = new Map();

  if (Array.isArray(conversations)) {
    for (const conv of conversations) {
      if (!isTopLevelConversation(conv)) continue;
      const convId = String(conv.id || '').trim();
      const lower = convId.toLowerCase();
      if (!convId || keyMap.has(lower)) continue;
      const createdAt = typeof conv.metadata?.createTime === 'string' ? conv.metadata.createTime : '';
      const updatedAt = typeof conv.state?.updateTime === 'string' ? conv.state.updateTime : '';
      merged[convId] = {
        summary: typeof conv.state?.summary === 'string' ? conv.state.summary.trim() : '',
        annotations: conv.annotations && typeof conv.annotations === 'object' ? { ...conv.annotations } : {},
        status: typeof conv.state?.runState === 'string' ? conv.state.runState : '',
        lastModifiedTime: updatedAt || createdAt,
        createdTime: createdAt,
      };
      keyMap.set(lower, convId);
    }
  }

  if (trajectorySummaries && typeof trajectorySummaries === 'object') {
    for (const [rawId, traj] of Object.entries(trajectorySummaries)) {
      const trajId = String(rawId || '').trim();
      const lower = trajId.toLowerCase();
      if (!trajId || !traj || typeof traj !== 'object') continue;

      const trajParentId = String(
        traj.trajectoryMetadata?.parentConversationId || traj.parentConversationId || ''
      ).trim();
      if (trajParentId) continue;
      const trajRootId = String(traj.trajectoryMetadata?.rootConversationId || '').trim();
      if (trajRootId && trajRootId.toLowerCase() !== lower) continue;

      const canonicalKey = keyMap.get(lower);
      if (canonicalKey && merged[canonicalKey]) {
        const existing = merged[canonicalKey];
        const trajTitle = typeof traj.annotations?.title === 'string' ? traj.annotations.title.trim() : '';
        const existingTitle = typeof existing.annotations?.title === 'string' ? existing.annotations.title.trim() : '';
        const finalTitle = trajTitle || existingTitle;
        const mergedAnnotations = {
          ...(existing.annotations || {}),
          ...(traj.annotations && typeof traj.annotations === 'object' ? traj.annotations : {}),
        };
        if (finalTitle) {
          mergedAnnotations.title = finalTitle;
        }
        const trajSummary = typeof traj.summary === 'string' ? traj.summary.trim() : '';
        merged[canonicalKey] = {
          ...traj,
          summary: trajSummary || existing.summary || '',
          annotations: mergedAnnotations,
          status: typeof traj.status === 'string' && traj.status.trim() ? traj.status : existing.status,
          lastModifiedTime: traj.lastModifiedTime || existing.lastModifiedTime || '',
          createdTime: traj.createdTime || existing.createdTime || '',
        };
      } else {
        merged[trajId] = { ...traj };
        keyMap.set(lower, trajId);
      }
    }
  }

  return merged;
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

function extractModelResponseText(res) {
  if (!res || typeof res !== 'object') return '';
  if (typeof res.response === 'string' && res.response.trim()) return res.response.trim();
  if (typeof res.text === 'string' && res.text.trim()) return res.text.trim();
  if (typeof res.completion === 'string' && res.completion.trim()) return res.completion.trim();
  const parts = res?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const joined = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
    if (joined) return joined;
  }
  return '';
}

function isModelRetryableError(err) {
  if (!err) return false;
  if (err.status === 400 || err.status === 404 || err.status === 500) return true;
  return /invalid|unknown|unsupported|not found|unrecognized|model/i.test(String(err.message || ''));
}

export function resolveTitleCandidateModels(state = {}, currentModel = '') {
  const rawModelId = String(state?.thoughtTranslateModelId || '').trim();
  const legacyStrategy = String(state?.thoughtTranslateModel || '').trim();
  const candidates = [];
  const seen = new Set();
  const push = (model) => {
    const m = String(model || '').trim();
    if (!m || seen.has(m)) return;
    seen.add(m);
    candidates.push(m);
  };

  if (/^MODEL_[A-Z0-9_]{2,80}$/.test(rawModelId)) {
    push(rawModelId);
  } else if ((rawModelId === 'current' || legacyStrategy === 'current') && currentModel) {
    push(currentModel);
  }

  for (const b of BUILTIN_TITLE_MODELS) {
    push(b);
  }
  if (currentModel) push(currentModel);
  return candidates;
}

function stripCodeFence(raw) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  return m ? m[1].trim() : s;
}

export function parseKeyedBatchTitles(raw, count) {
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

function buildSingleTitlePrompt(title, context = '') {
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const cleanCtx = String(context || '').replace(/\s+/g, ' ').trim().slice(0, 320);
  if (cleanTitle && cleanCtx && cleanTitle.length < 18) {
    return `请根据以下英文会话标题与用户提问生成简短自然的简体中文会话标题（4到20个字，保留专有名词或常见技术词原文，仅输出一行标题本身，不要引号、句号或任何解释）：\n标题：${cleanTitle}\n提问：${cleanCtx}`;
  }
  if (cleanTitle) {
    return `请将以下英文会话标题翻译为简短自然的简体中文标题（4到20个字，保留专有名词或常见技术词原文，仅输出一行标题本身，不要引号、句号或任何解释）：\n${cleanTitle}`;
  }
  return `请根据以下对话内容生成一个简短的简体中文对话标题（4到16个字，只输出一行标题本身，不要引号、句号或任何解释）：\n${cleanCtx}`;
}

function buildBatchTitlePrompt(chunkItems) {
  const lines = chunkItems.map((it, idx) => `[[KDT_${idx}]] ${String(it.title || '').replace(/\s+/g, ' ').trim().slice(0, 240)}`);
  return [
    '请将以下多条英文会话标题分别翻译为简短自然的简体中文标题（每条4到20个字，保留 Mod、React、API、Root 等技术专有名词，只输出译文，不要额外解释）。',
    '每条结果必须严格以对应的 [[KDT_编号]] 开头独立占一行：',
    lines.join('\n'),
  ].join('\n');
}

async function requestGoogleTranslate(queryText, { fetchFn } = {}) {
  const doFetch = fetchFn || (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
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

  let lastErr = null;
  for (const endpoint of TRANSLATE_ENDPOINTS) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), GOOGLE_TIMEOUT_MS) : null;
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
        throw new Error(`HTTP ${res ? res.status : 'error'}`);
      }
      const data = await res.json();
      const translated = Array.isArray(data?.[0])
        ? data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('')
        : '';
      if (!translated && String(queryText || '').trim()) {
        throw new Error('空翻译响应');
      }
      return translated;
    } catch (err) {
      lastErr = err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastErr || new Error('免费网页翻译请求失败');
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

export async function translateTitlesBatch(
  rawItems,
  { state = {}, invokeRpc = null, fetchFn = null, currentModel = '', maxLen = TITLE_MAX_LEN } = {}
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

  const engine = state?.thoughtTranslateEngine === 'google' ? 'google' : 'model';

  if (engine === 'google') {
    const batches = packTitleBatches(actionable, GOOGLE_BATCH_MAX_ITEMS, GOOGLE_BATCH_MAX_CHARS);
    for (const batch of batches) {
      try {
        if (batch.length === 1) {
          const singleInput = batch[0].title || batch[0].context.slice(0, 120);
          const raw = await requestGoogleTranslate(singleInput, { fetchFn });
          out[batch[0].idx] = sanitizeGeneratedChineseTitle(raw, maxLen);
          continue;
        }
        const joinedInput = batch
          .map((it, idx) => (idx === 0 ? it.title || it.context.slice(0, 120) : `\n\n[[KDT_${idx}]]\n\n${it.title || it.context.slice(0, 120)}`))
          .join('');
        const raw = await requestGoogleTranslate(joinedInput, { fetchFn });
        const parts = parseKeyedBatchTitles(raw, batch.length);
        if (parts) {
          for (let i = 0; i < batch.length; i++) {
            out[batch[i].idx] = sanitizeGeneratedChineseTitle(parts[i], maxLen);
          }
          continue;
        }
      } catch {
        // 批量失败或标记异常时回退并发逐条翻译
      }

      await runConcurrentWorkers(batch, 3, async (item) => {
        try {
          const singleInput = item.title || item.context.slice(0, 120);
          const raw = await requestGoogleTranslate(singleInput, { fetchFn });
          out[item.idx] = sanitizeGeneratedChineseTitle(raw, maxLen);
        } catch {
          // 单条失败静默跳过，保留原英文标题
        }
      });
    }
    return out;
  }

  if (typeof invokeRpc !== 'function') {
    throw new Error('缺少 Language Server RPC 调用通道');
  }

  const candidateModels = resolveTitleCandidateModels(state, currentModel);
  let activeModelIdx = 0;

  const callLsModel = async (promptText) => {
    let lastErr = null;
    for (let i = activeModelIdx; i < candidateModels.length; i++) {
      const model = candidateModels[i];
      try {
        const res = await invokeRpc(
          'GetModelResponse',
          { prompt: promptText, model },
          { timeoutMs: LS_RPC_TIMEOUT_MS, connectHeader: true }
        );
        const text = extractModelResponseText(res);
        if (!text) {
          throw Object.assign(new Error('模型返回空标题响应'), { status: 500 });
        }
        activeModelIdx = i;
        return text;
      } catch (err) {
        lastErr = err;
        if (!isModelRetryableError(err) || i === candidateModels.length - 1) {
          throw err;
        }
      }
    }
    throw lastErr || new Error('模型标题翻译调用失败');
  };

  const batches = packTitleBatches(actionable, MODEL_BATCH_MAX_ITEMS, MODEL_BATCH_MAX_CHARS);
  for (const batch of batches) {
    if (batch.length === 1) {
      try {
        const raw = await callLsModel(buildSingleTitlePrompt(batch[0].title, batch[0].context));
        const parsed = parseKeyedBatchTitles(raw, 1);
        out[batch[0].idx] = sanitizeGeneratedChineseTitle(parsed ? parsed[0] : raw, maxLen);
      } catch {
        // 单条失败静默返回空串
      }
      continue;
    }

    let batchParts = null;
    try {
      const raw = await callLsModel(buildBatchTitlePrompt(batch));
      batchParts = parseKeyedBatchTitles(raw, batch.length);
    } catch {
      batchParts = null;
    }

    if (batchParts) {
      const retrySingle = [];
      for (let i = 0; i < batch.length; i++) {
        const clean = sanitizeGeneratedChineseTitle(batchParts[i], maxLen);
        if (clean) {
          out[batch[i].idx] = clean;
        } else {
          retrySingle.push(batch[i]);
        }
      }
      if (!retrySingle.length) continue;

      await runConcurrentWorkers(retrySingle, 2, async (item) => {
        try {
          const singleRaw = await callLsModel(buildSingleTitlePrompt(item.title, item.context));
          const parsed = parseKeyedBatchTitles(singleRaw, 1);
          out[item.idx] = sanitizeGeneratedChineseTitle(parsed ? parsed[0] : singleRaw, maxLen);
        } catch {
          // 跳过失败条目
        }
      });
      continue;
    }

    // 批量分隔符被破坏时降为 2 并发逐条翻译，绝不串行错位
    await runConcurrentWorkers(batch, 2, async (item) => {
      try {
        const singleRaw = await callLsModel(buildSingleTitlePrompt(item.title, item.context));
        const parsed = parseKeyedBatchTitles(singleRaw, 1);
        out[item.idx] = sanitizeGeneratedChineseTitle(parsed ? parsed[0] : singleRaw, maxLen);
      } catch {
        // 跳过失败条目
      }
    });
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
export async function writeConversationTitle(invokeRpc, convId, title) {
  if (typeof invokeRpc !== 'function') {
    throw new Error('缺少 Language Server RPC 调用通道');
  }
  let wrote = false;
  try {
    const res = await invokeRpc(
      `${CONVERSATION_SERVICE_PREFIX}UpdateConversation`,
      {
        conversationId: convId,
        annotations: { title },
      },
      { timeoutMs: 3000, connectHeader: true }
    );
    if (isUpdateConversationConfirmed(res, convId, title)) {
      wrote = true;
    }
  } catch {
    // 主通道不可用或旧版客户端不支持，自动回退旧注解写回接口
  }

  if (!wrote) {
    await invokeRpc(
      'UpdateConversationAnnotations',
      {
        cascadeId: convId,
        cascadeIds: [convId],
        annotations: { title },
        mergeAnnotations: true,
      },
      { timeoutMs: 2500 }
    );
  }
}

export async function applyTranslatedTitles(
  pairs,
  { invokeRpc, dataDir, source = 'llm', concurrency = 4 } = {}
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

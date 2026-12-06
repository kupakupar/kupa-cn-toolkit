/**
 * Kupa CN Toolkit — Local Usage Aggregation, Streamed Transcript Parser, Cache-Drop Detector & Heatmap (`lib/usage-aggregator.mjs`).
 *
 * - Aligns total input & cache hit-rate denominators with `context_monitor.js` (`input + cacheRead + cacheWrite`).
 * - Tracks model & compaction checkpoint boundaries across EVERY request (including short ones) and
 *   only uses real per-entry timestamps (never fabricated file mtime) for cache-drop detection.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function formatLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyDayBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
    cacheDrops: 0,
  };
}

export function detectCacheDrops(entries, { convId = '' } = {}) {
  if (!Array.isArray(entries) || entries.length < 3) return [];
  const drops = [];
  let prev = null; // 最近一次高命中/基准轮次
  let pendingDrop = null; // 首次低命中先观察，连续 >=2 轮均低命中才确认为持续掉命（彻底过滤服务端单次隐式分片回源）

  for (let i = 0; i < entries.length; i++) {
    const cm = entries[i]?.chatModel;
    const usage = cm?.usage;
    if (!usage || typeof usage !== 'object') continue;

    const inputTokens = toNum(usage.inputTokens);
    const cacheReadTokens = toNum(usage.cacheReadTokens);
    const cacheWriteTokens = toNum(usage.cacheWriteTokens);
    const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;

    const model = String(cm.model || usage.model || cm.responseModel || '').trim();
    const modelLabel = String(cm.modelDisplayName || model).trim();
    const checkpointIndex =
      cm.chatStartMetadata?.checkpointIndex !== undefined ? String(cm.chatStartMetadata.checkpointIndex) : '';
    const rawCreatedAt = String(cm.chatStartMetadata?.createdAt || '').trim();
    const tsMs = rawCreatedAt ? Date.parse(rawCreatedAt) : NaN;
    const firstStep = Array.isArray(entries[i]?.stepIndices) ? Number(entries[i].stepIndices[0]) : NaN;

    // 即使当前是短请求（<8k），也要更新模型/检查点边界，防止跨模型误报
    if (totalInput < 8000) {
      if (prev && ((model && prev.model && model !== prev.model) || checkpointIndex !== prev.checkpointIndex)) {
        prev = null;
        pendingDrop = null;
      }
      continue;
    }

    const hitRate = cacheReadTokens / totalInput;

    const checkWithinWindow = (base) => {
      if (!base) return false;
      const sameModel = !model || !base.model || model === base.model;
      const sameCheckpoint = checkpointIndex === base.checkpointIndex;
      if (!sameModel || !sameCheckpoint) return false;
      const hasStepAdvance =
        Number.isFinite(firstStep) && Number.isFinite(base.firstStep) && firstStep > base.firstStep;
      if (Number.isFinite(tsMs) && Number.isFinite(base.tsMs)) {
        const gapMs = tsMs - base.tsMs;
        if (gapMs === 0 && !hasStepAdvance) return false;
        return gapMs >= 0 && gapMs <= 10 * 60 * 1000;
      }
      if (Number.isFinite(firstStep) && Number.isFinite(base.firstStep)) {
        const stepGap = firstStep - base.firstStep;
        return stepGap > 0 && stepGap <= 15;
      }
      return false;
    };

    if (pendingDrop) {
      if (checkWithinWindow(pendingDrop.last) && hitRate < 0.35) {
        drops.push({
          convId,
          // 仅使用真实请求时间戳，绝不用文件 mtime 伪造近期掉命告警
          at: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : pendingDrop.at || '',
          prevPct: Math.round(pendingDrop.prevHitRate * 100),
          currPct: Math.round(hitRate * 100),
          wastedTokens: pendingDrop.wastedTokens + inputTokens + cacheWriteTokens,
          model: modelLabel || model,
        });
        pendingDrop = null;
        prev = { hitRate, model, checkpointIndex, tsMs, firstStep };
        continue;
      }
      // 下一轮迅速恢复命中（服务端单次分片轮换）-> 丢弃假警报
      pendingDrop = null;
    }

    if (prev && checkWithinWindow(prev) && prev.hitRate >= 0.5 && hitRate <= prev.hitRate - 0.35 && hitRate < 0.35) {
      pendingDrop = {
        prevHitRate: prev.hitRate,
        at: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : '',
        wastedTokens: inputTokens + cacheWriteTokens,
        last: { hitRate, model, checkpointIndex, tsMs, firstStep },
      };
      continue;
    }

    prev = { hitRate, model, checkpointIndex, tsMs, firstStep };
  }
  return drops;
}

export function aggregateConversationUsage(entries, { convId = '', fallbackIso = '' } = {}) {
  const daily = {};
  const fallbackMs = fallbackIso ? Date.parse(fallbackIso) : Date.now();
  const safeFallbackMs = Number.isFinite(fallbackMs) ? fallbackMs : Date.now();
  const seenMsgIds = new Set();
  const dedupedEntries = [];
  let totalRequests = 0;

  if (Array.isArray(entries)) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const cm = entry?.chatModel;
      const usage = cm?.usage;
      if (!usage || typeof usage !== 'object') {
        dedupedEntries.push(entry);
        continue;
      }

      const msgId = String(usage.messageId || usage.responseId || '').trim();
      if (msgId) {
        if (seenMsgIds.has(msgId)) continue;
        seenMsgIds.add(msgId);
      }
      dedupedEntries.push(entry);

      const inputTokens = toNum(usage.inputTokens);
      const outputTokens = toNum(usage.outputTokens);
      const thinkingTokens = toNum(usage.thinkingOutputTokens);
      const cacheReadTokens = toNum(usage.cacheReadTokens);
      const cacheWriteTokens = toNum(usage.cacheWriteTokens);
      if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) continue;

      const createdAt = String(cm.chatStartMetadata?.createdAt || '').trim();
      const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
      const dayKey = formatLocalDateKey(Number.isFinite(parsedMs) ? parsedMs : safeFallbackMs);
      if (!daily[dayKey]) daily[dayKey] = emptyDayBucket();
      const b = daily[dayKey];
      b.inputTokens += inputTokens;
      b.outputTokens += outputTokens;
      b.thinkingTokens += thinkingTokens;
      b.cacheReadTokens += cacheReadTokens;
      b.cacheWriteTokens += cacheWriteTokens;
      b.requests += 1;
      totalRequests += 1;
    }
  }

  const cacheDrops = detectCacheDrops(dedupedEntries, { convId });
  for (const drop of cacheDrops) {
    const ms = drop.at ? Date.parse(drop.at) : safeFallbackMs;
    const dayKey = formatLocalDateKey(Number.isFinite(ms) ? ms : safeFallbackMs);
    if (!daily[dayKey]) daily[dayKey] = emptyDayBucket();
    daily[dayKey].cacheDrops += 1;
  }

  return { daily, cacheDrops: cacheDrops.slice(-5), requests: totalRequests };
}

function parseOptionalStepIndex(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

const TYPE_CHECKPOINT_RE = /(?:^|[{,]\s*)"type"\s*:\s*"CHECKPOINT"/;
const TYPE_PLANNER_RE = /(?:^|[{,]\s*)"type"\s*:\s*"PLANNER_RESPONSE"/;
const HAS_NONZERO_TOKENS_RE =
  /(?:^|[{,]\s*)"(?:input|cache_read|output|cache_write)_tokens"\s*:\s*(?:"\s*(?:[1-9]|0\.\d*[1-9])|(?:[1-9]|0\.\d*[1-9]))/;

function pushTranscriptLine(line, entries, state) {
  const hasTokenKey = line.includes('_tokens');
  const maybePlannerTokens = hasTokenKey && HAS_NONZERO_TOKENS_RE.test(line) && TYPE_PLANNER_RE.test(line);
  if (!maybePlannerTokens) {
    if (line.includes('"CHECKPOINT"') && TYPE_CHECKPOINT_RE.test(line)) {
      try {
        const obj = JSON.parse(line);
        if (obj?.type === 'CHECKPOINT') state.checkpointEpoch++;
      } catch {
        // 忽略损坏行
      }
    }
    return;
  }

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (obj?.type === 'CHECKPOINT') {
    state.checkpointEpoch++;
    return;
  }
  if (obj?.type !== 'PLANNER_RESPONSE') return;

  const inputTokens = toNum(obj.input_tokens);
  const cacheReadTokens = toNum(obj.cache_read_tokens);
  const outputTokens = toNum(obj.output_tokens);
  const cacheWriteTokens = toNum(obj.cache_write_tokens);
  if (inputTokens + cacheReadTokens + outputTokens + cacheWriteTokens === 0) return;

  const stepIdx = parseOptionalStepIndex(obj.step_index);
  entries.push({
    stepIndices: Number.isFinite(stepIdx) ? [stepIdx] : [],
    chatModel: {
      model: String(obj.model || '').trim(),
      modelDisplayName: String(obj.model || '').trim(),
      usage: {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        cacheWriteTokens,
        thinkingOutputTokens: toNum(obj.thinking_output_tokens),
      },
      chatStartMetadata: {
        // 仅保留真实记录时间戳，不拿文件 mtime 伪造
        createdAt: String(obj.created_at || '').trim(),
        checkpointIndex: String(state.checkpointEpoch),
      },
    },
  });
}

export function parseTranscriptJsonlUsage(rawText, { convId = '', fallbackIso = '' } = {}) {
  const entries = [];
  const state = { checkpointEpoch: 0 };
  const text = String(rawText || '');
  let start = 0;
  while (start < text.length) {
    let nl = text.indexOf('\n', start);
    if (nl < 0) nl = text.length;
    const line = text.slice(start, nl).trim();
    start = nl + 1;
    if (line) pushTranscriptLine(line, entries, state);
  }
  return aggregateConversationUsage(entries, { convId, fallbackIso });
}

export async function parseTranscriptFileStreamed(filePath, { convId = '', fallbackIso = '' } = {}) {
  const entries = [];
  const state = { checkpointEpoch: 0 };
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line) pushTranscriptLine(line, entries, state);
    }
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      input.destroy();
    } catch {}
  }
  return aggregateConversationUsage(entries, { convId, fallbackIso });
}

function summarizeWindow(buckets) {
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let requests = 0;
  let cacheDrops = 0;
  let activeDays = 0;

  for (const b of buckets) {
    if (!b) continue;
    const dayTotal = b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens;
    if (dayTotal > 0 || b.requests > 0) activeDays++;
    inputTokens += b.inputTokens;
    outputTokens += b.outputTokens;
    thinkingTokens += b.thinkingTokens;
    cacheReadTokens += b.cacheReadTokens;
    cacheWriteTokens += b.cacheWriteTokens;
    requests += b.requests;
    cacheDrops += b.cacheDrops;
  }

  // 与 context_monitor.js 口径一致：totalInput 计入 input + cacheRead + cacheWrite
  const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = totalInput + outputTokens;
  const cacheHitRate = totalInput > 0 ? Math.round((cacheReadTokens / totalInput) * 1000) / 10 : 0;

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
    requests,
    activeDays,
    cacheDrops,
  };
}

export function buildUsageSummary(ledger, { nowMs = Date.now(), weeks = 12 } = {}) {
  const snapshots = ledger?.convSnapshots && typeof ledger.convSnapshots === 'object' ? ledger.convSnapshots : {};
  const mergedDaily = {};
  const allDrops = [];
  let trackedConversations = 0;

  for (const snap of Object.values(snapshots)) {
    if (!snap || typeof snap !== 'object') continue;
    if (snap.requests > 0 || (snap.daily && Object.keys(snap.daily).length > 0)) {
      trackedConversations++;
    }
    if (snap.daily && typeof snap.daily === 'object') {
      for (const [dayKey, b] of Object.entries(snap.daily)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || !b) continue;
        if (!mergedDaily[dayKey]) mergedDaily[dayKey] = emptyDayBucket();
        const dst = mergedDaily[dayKey];
        dst.inputTokens += toNum(b.inputTokens);
        dst.outputTokens += toNum(b.outputTokens);
        dst.thinkingTokens += toNum(b.thinkingTokens);
        dst.cacheReadTokens += toNum(b.cacheReadTokens);
        dst.cacheWriteTokens += toNum(b.cacheWriteTokens);
        dst.requests += toNum(b.requests);
        dst.cacheDrops += toNum(b.cacheDrops);
      }
    }
    if (Array.isArray(snap.cacheDrops)) {
      for (const d of snap.cacheDrops) {
        if (d && typeof d === 'object') allDrops.push(d);
      }
    }
  }

  const todayDate = new Date(nowMs);
  todayDate.setHours(0, 0, 0, 0);
  const todayKey = formatLocalDateKey(todayDate.getTime());

  const last7Keys = [];
  for (let i = 0; i < 7; i++) {
    const dt = new Date(todayDate.getTime() - i * 86_400_000);
    last7Keys.push(formatLocalDateKey(dt.getTime()));
  }

  const todayDowMon0 = (todayDate.getDay() + 6) % 7;
  const endSundayMs = todayDate.getTime() + (6 - todayDowMon0) * 86_400_000;
  const totalCells = Math.max(4, Math.min(26, weeks)) * 7;
  const startMondayMs = endSundayMs - (totalCells - 1) * 86_400_000;

  const rawCells = [];
  const nonZeroTotals = [];
  for (let idx = 0; idx < totalCells; idx++) {
    const cellMs = startMondayMs + idx * 86_400_000;
    const isFuture = cellMs > todayDate.getTime();
    const dateKey = formatLocalDateKey(cellMs);
    const b = !isFuture ? mergedDaily[dateKey] : null;
    const totalTokens = b ? b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens : 0;
    if (totalTokens > 0) nonZeroTotals.push(totalTokens);
    rawCells.push({
      date: dateKey,
      dow: idx % 7,
      week: Math.floor(idx / 7),
      totalTokens,
      cacheReadTokens: b ? b.cacheReadTokens : 0,
      requests: b ? b.requests : 0,
      cacheDrops: b ? b.cacheDrops : 0,
      future: isFuture,
      level: 0,
    });
  }

  nonZeroTotals.sort((a, b) => a - b);
  const q1 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.25)] : 0;
  const q2 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.5)] : 0;
  const q3 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.78)] : 0;

  for (const cell of rawCells) {
    if (cell.future || cell.totalTokens <= 0) {
      cell.level = 0;
    } else if (cell.totalTokens >= q3 && q3 > 0) {
      cell.level = 4;
    } else if (cell.totalTokens >= q2 && q2 > 0) {
      cell.level = 3;
    } else if (cell.totalTokens >= q1 && q1 > 0) {
      cell.level = 2;
    } else {
      cell.level = 1;
    }
  }

  const todaySummary = summarizeWindow(mergedDaily[todayKey] ? [mergedDaily[todayKey]] : []);
  allDrops.sort((a, b) => (Date.parse(b.at || '') || 0) - (Date.parse(a.at || '') || 0));
  // 仅当今日确有有效输入样本、近 30 分钟内发生持续掉命且今日整体命中率确有明显劣化（<70%）时才提示
  const recentCacheDrop =
    todaySummary.requests > 0 && todaySummary.cacheHitRate < 70
      ? allDrops.find((d) => {
          const ts = Date.parse(d.at || '');
          return Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts <= 30 * 60 * 1000;
        }) || null
      : null;

  return {
    ok: true,
    todayKey,
    today: todaySummary,
    last7d: summarizeWindow(last7Keys.map((k) => mergedDaily[k]).filter(Boolean)),
    total: summarizeWindow(Object.values(mergedDaily)),
    weeks,
    heatmap: rawCells,
    recentCacheDrop,
    trackedConversations,
    updatedAt: ledger?.updatedAt || new Date(nowMs).toISOString(),
  };
}

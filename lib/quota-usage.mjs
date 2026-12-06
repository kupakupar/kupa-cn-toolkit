/**
 * Kupa CN Toolkit — Quota & Local Usage Orchestration Service (`lib/quota-usage.mjs`).
 *
 * - Orchestrates LS RPC streaming pagination, atomic local ledger persistence, and cached quota/usage services.
 * - Re-exports pure domain parsers from `./quota-parser.mjs` and `./usage-aggregator.mjs` for stable compatibility.
 */
import { promises as fsp } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { callLocalLsRpc, callLocalLsRpcStream } from './ls-rpc.mjs';
import {
  formatResetCountdown,
  getExpiredSig,
  mergeSummaryWithFallback,
  parseQuotaPools,
  parseQuotaSummary,
  refreshBucketCountdown,
} from './quota-parser.mjs';
import {
  aggregateConversationUsage,
  buildUsageSummary,
  detectCacheDrops,
  formatLocalDateKey,
  parseTranscriptFileStreamed,
  parseTranscriptJsonlUsage,
} from './usage-aggregator.mjs';

export {
  formatResetCountdown, parseQuotaPools, parseQuotaSummary, formatLocalDateKey,
  detectCacheDrops, aggregateConversationUsage, parseTranscriptJsonlUsage, buildUsageSummary,
};

const require = createRequire(import.meta.url);
const { atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');
const { SCALAR, createStreamJsonProjector } = require('./stream-json-projector.cjs');

const QUOTA_CACHE_TTL_MS = 30_000;
const USAGE_CACHE_TTL_MS = 60_000;
const LEDGER_RETENTION_DAYS = 120;
const MAX_CONVS_SYNC_PER_PASS = 10;
const MAX_LS_PAGES_PER_CONV = 20;
const MAX_TRANSCRIPTS_PER_PASS = 220;
const MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
const TRANSCRIPT_STAT_CONCURRENCY = 8;
const TRANSCRIPT_SCAN_CONCURRENCY = 4;
const SYNC_CONCURRENCY = 2;
const STREAM_MAX_BYTES = 4 * 1024 * 1024;
const STREAM_MAX_DEPTH = 48;

// ---------------------------------------------------------------------------
// 1. Streaming Whitelist JSON Projector for GeneratorMetadata (Single & Plural)
// ---------------------------------------------------------------------------

const GENERATOR_ENTRY_SCHEMA = {
  stepIndices: { '*': SCALAR },
  chatModel: {
    model: SCALAR,
    modelDisplayName: SCALAR,
    responseModel: SCALAR,
    usage: {
      model: SCALAR,
      apiProvider: SCALAR,
      inputTokens: SCALAR,
      outputTokens: SCALAR,
      responseOutputTokens: SCALAR,
      thinkingOutputTokens: SCALAR,
      cacheReadTokens: SCALAR,
      cacheWriteTokens: SCALAR,
      messageId: SCALAR,
      responseId: SCALAR,
    },
    chatStartMetadata: {
      createdAt: SCALAR,
      startStepIndex: SCALAR,
      checkpointIndex: SCALAR,
    },
  },
};

const USAGE_PROJECTION_SCHEMA = {
  generatorMetadata: { '*': GENERATOR_ENTRY_SCHEMA },
  generatorMetadatas: { '*': GENERATOR_ENTRY_SCHEMA },
};

function streamGeneratorMetadataPage(rawAddr, csrfToken, cascadeId, offset = 0, { timeoutMs = 8000 } = {}) {
  return callLocalLsRpcStream(
    rawAddr,
    csrfToken,
    'GetCascadeTrajectoryGeneratorMetadata',
    { cascadeId, generatorMetadataOffset: offset, includeMessages: false },
    {
      timeoutMs,
      connectHeader: true,
      createProjector: () =>
        createStreamJsonProjector(USAGE_PROJECTION_SCHEMA, {
          maxBytes: STREAM_MAX_BYTES,
          maxDepth: STREAM_MAX_DEPTH,
          keyCap: 256,
          valCap: 512,
        }),
    }
  );
}

async function fetchAllGeneratorMetadataPages(rawAddr, csrfToken, cascadeId, { timeoutMs = 8000 } = {}) {
  const all = [];
  let offset = 0;
  for (let pageIdx = 0; pageIdx < MAX_LS_PAGES_PER_CONV; pageIdx++) {
    const page = await streamGeneratorMetadataPage(rawAddr, csrfToken, cascadeId, offset, { timeoutMs });
    const items = Array.isArray(page?.generatorMetadata)
      ? page.generatorMetadata
      : Array.isArray(page?.generatorMetadatas)
        ? page.generatorMetadatas
        : [];
    if (items.length === 0) break;
    all.push(...items);
    offset += items.length;
    if (items.length < 50 && pageIdx > 0) break;
  }
  return { generatorMetadata: all };
}

// ---------------------------------------------------------------------------
// 2. Safe Atomic Ledger Persistence & Brain Transcript Backfill
// ---------------------------------------------------------------------------

function mergeLedgers(diskLedger, memLedger) {
  const merged = {
    version: 1,
    updatedAt: memLedger.updatedAt || diskLedger.updatedAt || '',
    convSnapshots: { ...(diskLedger.convSnapshots || {}) },
  };
  for (const [id, snap] of Object.entries(memLedger.convSnapshots || {})) {
    const prev = merged.convSnapshots[id];
    if (!prev || (snap?.syncedAt || 0) >= (prev?.syncedAt || 0)) {
      merged.convSnapshots[id] = snap;
    }
  }
  return merged;
}

function readLedger(filePath, { backupCorrupt = false } = {}) {
  const empty = { version: 1, updatedAt: '', convSnapshots: {} };
  const res = readJsonSafeSync(filePath, {
    fallback: empty,
    backupCorrupt,
    validate: (p) => Boolean(p && typeof p === 'object' && p.convSnapshots && typeof p.convSnapshots === 'object'),
  });
  return res.ok && res.data ? res.data : empty;
}

function atomicWriteLedger(filePath, memLedger, nowMs = Date.now()) {
  const latestDisk = readLedger(filePath, { backupCorrupt: true });
  const finalData = mergeLedgers(latestDisk, memLedger);
  // 合并磁盘旧账本后再做 120 天窗口裁剪，防止已清理历史快照被 latestDisk 原地复活
  pruneOldLedgerEntries(finalData, nowMs);
  atomicWriteJsonSync(filePath, finalData, { retries: 4 });
}

async function runConcurrent(items, concurrency, fn) {
  if (!items.length) return;
  let i = 0;
  const worker = async () => { while (i < items.length) await fn(items[i++]); };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function pruneOldLedgerEntries(ledger, nowMs = Date.now()) {
  const cutoffMs = nowMs - LEDGER_RETENTION_DAYS * 86_400_000;
  const cutoffKey = formatLocalDateKey(cutoffMs);
  const snapshots = ledger.convSnapshots || {};
  for (const [convId, snap] of Object.entries(snapshots)) {
    if (!snap || typeof snap !== 'object') {
      delete snapshots[convId];
      continue;
    }
    if (snap.requests === 0) {
      if (!snap.syncedAt || snap.syncedAt < cutoffMs) delete snapshots[convId];
      continue;
    }
    if (snap.daily && typeof snap.daily === 'object') {
      for (const dayKey of Object.keys(snap.daily)) {
        if (dayKey < cutoffKey) delete snap.daily[dayKey];
      }
      if (Object.keys(snap.daily).length === 0) {
        delete snapshots[convId];
      }
    }
  }
}

async function scanBrainTranscriptsIntoLedger(ledger, brainDir, nowMs = Date.now()) {
  if (!brainDir) return { dirty: false, coveredIds: new Set() };
  const coveredIds = new Set();
  const cutoffMs = nowMs - LEDGER_RETENTION_DAYS * 86_400_000;
  let dirty = false;

  let entries;
  try {
    entries = await fsp.readdir(brainDir, { withFileTypes: true });
  } catch {
    return { dirty: false, coveredIds };
  }

  const dirIds = entries.filter((d) => !d.isFile()).map((d) => d.name);
  const toScan = [];

  await runConcurrent(dirIds, TRANSCRIPT_STAT_CONCURRENCY, async (convId) => {
    const tPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = await fsp.stat(tPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRANSCRIPT_BYTES) return;
    if (st.mtimeMs < cutoffMs) return;

    const sig = `${Math.floor(st.mtimeMs)}:${st.size}`;
    const prev = ledger.convSnapshots[convId];
    if (prev && prev.source === 'transcript' && prev.fileSig === sig && prev.requests > 0 && prev.cacheDropAlgo === 2) {
      coveredIds.add(convId);
      return;
    }
    if (
      prev &&
      ((prev.source === 'transcript-empty' && prev.fileSig === sig) ||
        ((prev.source === 'ls' || prev.source === 'ls-empty') && prev.checkedTranscriptSig === sig))
    ) {
      return;
    }
    toScan.push({ convId, tPath, st, sig });
  });

  // 按 mtimeMs 倒序优先扫描最近活跃会话，防止冷启动被老旧 UUID 挤占名额
  toScan.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const targets = toScan.slice(0, MAX_TRANSCRIPTS_PER_PASS);

  await runConcurrent(targets, TRANSCRIPT_SCAN_CONCURRENCY, async ({ convId, tPath, st, sig }) => {
    try {
      const agg =
        st.size > 1024 * 1024
          ? await parseTranscriptFileStreamed(tPath, { convId, fallbackIso: new Date(st.mtimeMs).toISOString() })
          : parseTranscriptJsonlUsage(await fsp.readFile(tPath, 'utf8'), {
              convId,
              fallbackIso: new Date(st.mtimeMs).toISOString(),
            });

      if (agg.requests > 0) {
        coveredIds.add(convId);
        ledger.convSnapshots[convId] = {
          source: 'transcript',
          fileSig: sig,
          cacheDropAlgo: 2,
          requests: agg.requests,
          syncedAt: nowMs,
          daily: agg.daily,
          cacheDrops: agg.cacheDrops,
        };
        dirty = true;
      } else {
        const prev = ledger.convSnapshots[convId];
        if (prev && (prev.source === 'ls' || prev.source === 'ls-empty')) {
          prev.checkedTranscriptSig = sig;
        } else {
          ledger.convSnapshots[convId] = { source: 'transcript-empty', fileSig: sig, cacheDropAlgo: 2, requests: 0, syncedAt: nowMs };
        }
        dirty = true;
      }
    } catch {
      // 跳过单个损坏或正在写入的日志，保留旧快照
    }
  });

  return { dirty, coveredIds };
}

// ---------------------------------------------------------------------------
// 3. Sidecar Service Factory
// ---------------------------------------------------------------------------

export function createQuotaUsageService({
  getLsConfigFn,
  getDataDirFn,
  getBrainDirFn = () => join(homedir(), '.gemini', 'antigravity', 'brain'),
  invokeRpcFn = null,
  streamGeneratorMetaFn = null,
} = {}) {
  let quotaCache = { at: 0, value: null, pending: null, expiredRetrySig: '', expiredRetryAt: 0 };
  let usageCache = { at: 0, value: null, pending: null };

  const getLedgerPath = () => join(getDataDirFn(), 'usage-stats.json');

  const callRpc = async (method, body = {}, opts = {}) => {
    const cfg = getLsConfigFn?.();
    if (!cfg || !cfg.addr) {
      throw Object.assign(new Error('尚未连接到 Antigravity 语言服务'), { code: 'ls_unavailable' });
    }
    if (typeof invokeRpcFn === 'function') {
      return invokeRpcFn(method, body, opts);
    }
    return callLocalLsRpc(cfg.addr, cfg.csrf || '', method, body, {
      timeoutMs: opts.timeoutMs || 4000,
      connectHeader: true,
    });
  };

  const fetchGenMeta = async (cascadeId) => {
    const cfg = getLsConfigFn?.();
    if (!cfg || !cfg.addr) return { generatorMetadata: [] };
    if (typeof streamGeneratorMetaFn === 'function') {
      return streamGeneratorMetaFn(cascadeId);
    }
    return fetchAllGeneratorMetadataPages(cfg.addr, cfg.csrf || '', cascadeId, { timeoutMs: 8000 });
  };

  async function getQuotaStatus({ force = false } = {}) {
    const now = Date.now();
    const expiredSig = getExpiredSig(quotaCache.value, now);
    // 同一已过期 resetTime 仅立即穿透一次，随后退避 15 秒，避免 LS 持续返回旧时间导致每次请求双倍 RPC
    const shouldBypassForExpiry = Boolean(
      expiredSig && (expiredSig !== quotaCache.expiredRetrySig || now - quotaCache.expiredRetryAt >= 15_000)
    );
    if (!force && !shouldBypassForExpiry && quotaCache.value && now - quotaCache.at < QUOTA_CACHE_TTL_MS) {
      const refreshedPools = quotaCache.value.pools.map((p) => {
        const nextBase = refreshBucketCountdown(p, now);
        return {
          ...nextBase,
          fiveHour: refreshBucketCountdown(p.fiveHour, now),
          weekly: refreshBucketCountdown(p.weekly, now),
          buckets: Array.isArray(p.buckets) ? p.buckets.map((b) => refreshBucketCountdown(b, now)) : undefined,
        };
      });
      return { ...quotaCache.value, pools: refreshedPools };
    }
    if (quotaCache.pending) return quotaCache.pending;

    quotaCache.pending = (async () => {
      try {
        const [summarySettled, userStatusSettled] = await Promise.allSettled([
          callRpc('RetrieveUserQuotaSummary', {}, { timeoutMs: 3500 }),
          callRpc(
            'GetUserStatus',
            { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } },
            { timeoutMs: 3500 }
          ),
        ]);

        const fetchedNow = Date.now();
        const userStatusRaw = userStatusSettled.status === 'fulfilled' ? userStatusSettled.value : null;
        const fallbackParsed = userStatusRaw ? parseQuotaPools(userStatusRaw, { nowMs: fetchedNow }) : null;

        let parsed = null;
        if (summarySettled.status === 'fulfilled' && summarySettled.value) {
          const summaryParsed = parseQuotaSummary(summarySettled.value, {
            nowMs: fetchedNow,
            plan: fallbackParsed?.plan || { name: '', tierName: '' },
            totalModels: fallbackParsed?.totalModels || 0,
          });
          if (summaryParsed.ok && summaryParsed.pools.length > 0) {
            parsed = mergeSummaryWithFallback(summaryParsed, fallbackParsed);
          }
        }
        if (!parsed && fallbackParsed && fallbackParsed.pools.length > 0) {
          parsed = fallbackParsed;
        }
        if (!parsed) {
          if (quotaCache.value && quotaCache.value.pools?.length > 0) {
            return { ...quotaCache.value, stale: true, error: '配额接口返回空数据，已保留上次有效余量' };
          }
          if (fallbackParsed && fallbackParsed.hasExplicitConfigList) {
            return fallbackParsed;
          }
          const reason =
            (summarySettled.status === 'rejected' && summarySettled.reason) ||
            (userStatusSettled.status === 'rejected' && userStatusSettled.reason);
          throw reason || new Error('配额拉取失败');
        }

        const nextExpiredSig = getExpiredSig(parsed, Date.now());
        quotaCache = {
          at: Date.now(),
          value: parsed,
          pending: null,
          expiredRetrySig: nextExpiredSig,
          expiredRetryAt: nextExpiredSig ? Date.now() : 0,
        };
        return parsed;
      } catch (err) {
        if (quotaCache.value) {
          return { ...quotaCache.value, stale: true, error: err?.message || '配额拉取失败' };
        }
        return {
          ok: false,
          hasWeekly: false,
          plan: { name: '', tierName: '' },
          pools: [],
          totalModels: 0,
          error: err?.message || '尚未连接到 Antigravity 语言服务',
          fetchedAt: new Date().toISOString(),
        };
      } finally {
        quotaCache.pending = null;
      }
    })();

    return quotaCache.pending;
  }

  async function syncUsageLedger({ force = false } = {}) {
    const now = Date.now();
    const ledgerPath = getLedgerPath();
    const ledger = readLedger(ledgerPath);
    let dirty = false;

    const brainDir = typeof getBrainDirFn === 'function' ? getBrainDirFn() : '';
    const transcriptScan = await scanBrainTranscriptsIntoLedger(ledger, brainDir, now);
    if (transcriptScan.dirty) dirty = true;

    try {
      const traj = await callRpc('GetAllCascadeTrajectories', { excludeSubtrajectories: true }, { timeoutMs: 3500 });
      const summaries =
        traj?.trajectorySummaries && typeof traj.trajectorySummaries === 'object' ? traj.trajectorySummaries : {};

      const candidates = Object.entries(summaries)
        .filter(([id]) => !transcriptScan.coveredIds.has(id))
        .map(([id, s]) => ({
          id,
          stepCount: Number(s?.stepCount || 0),
          lastModifiedTime: String(s?.lastModifiedTime || s?.createdTime || ''),
          modifiedMs: Date.parse(s?.lastModifiedTime || s?.createdTime || '') || 0,
        }))
        .filter((c) => {
          const prev = ledger.convSnapshots[c.id];
          if (!prev || prev.source === 'transcript-empty') return true;
          if (force && now - (prev.syncedAt || 0) > 15_000) {
            return true;
          }
          return prev.lastModifiedTime !== c.lastModifiedTime || prev.stepCount !== c.stepCount;
        })
        .sort((a, b) => b.modifiedMs - a.modifiedMs)
        .slice(0, MAX_CONVS_SYNC_PER_PASS);

      await runConcurrent(candidates, SYNC_CONCURRENCY, async (item) => {
        try {
          const gm = await fetchGenMeta(item.id);
          const entries = Array.isArray(gm?.generatorMetadata)
            ? gm.generatorMetadata
            : Array.isArray(gm?.generatorMetadatas)
              ? gm.generatorMetadatas
              : [];
          const agg = aggregateConversationUsage(entries, {
            convId: item.id,
            fallbackIso: item.lastModifiedTime,
          });
          const prev = ledger.convSnapshots[item.id];
          const checkedTranscriptSig =
            prev?.source === 'transcript-empty' ? prev.fileSig || '' : prev?.checkedTranscriptSig || '';
          if (agg.requests > 0) {
            ledger.convSnapshots[item.id] = {
              source: 'ls',
              ...(checkedTranscriptSig ? { checkedTranscriptSig } : {}),
              stepCount: item.stepCount,
              lastModifiedTime: item.lastModifiedTime,
              requests: agg.requests,
              syncedAt: Date.now(),
              daily: agg.daily,
              cacheDrops: agg.cacheDrops,
            };
            dirty = true;
          } else if (!prev || prev.requests === 0) {
            ledger.convSnapshots[item.id] = {
              source: 'ls-empty',
              ...(checkedTranscriptSig ? { checkedTranscriptSig } : {}),
              stepCount: item.stepCount, lastModifiedTime: item.lastModifiedTime, requests: 0, syncedAt: Date.now(),
            };
            dirty = true;
          }
        } catch {
          // 保留旧快照
        }
      });
    } catch {
      // LS 离线时直接返回本地统计
    }

    if (dirty) {
      pruneOldLedgerEntries(ledger, now);
      ledger.updatedAt = new Date(now).toISOString();
      try {
        atomicWriteLedger(ledgerPath, ledger, now);
      } catch {
        // 原子写失败时保留原磁盘账本，内存返回最新统计
      }
    }

    return buildUsageSummary(ledger, { nowMs: now, weeks: 12 });
  }

  async function getUsageStats({ force = false } = {}) {
    const now = Date.now();
    if (!force && usageCache.value && now - usageCache.at < USAGE_CACHE_TTL_MS) {
      return usageCache.value;
    }
    if (usageCache.pending) return usageCache.pending;

    usageCache.pending = (async () => {
      try {
        const summary = await syncUsageLedger({ force });
        usageCache = { at: Date.now(), value: summary, pending: null };
        return summary;
      } finally {
        usageCache.pending = null;
      }
    })();

    return usageCache.pending;
  }

  return {
    getQuotaStatus,
    getUsageStats,
    invalidate() {
      quotaCache.at = 0;
      usageCache.at = 0;
    },
  };
}

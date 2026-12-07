/**
 * Kupa CN Toolkit — Trajectory Metadata Cache & Sidebar Title Translation Coordinator (`sidecars/prompt_panel/title-coordinator.mjs`).
 *
 * - Owns trajectory summaries/running-set cache and serialized title mutation queue.
 * - Coordinates background English title detection & one-click batch history title translation.
 */
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { listAllConversations, mergeConversationSummaries } from '../../lib/conversation-catalog.mjs';
import { callLocalLsRpc } from '../../lib/ls-rpc.mjs';
import {
  TRANSLATED_TITLES_FILE,
  applyTranslatedTitles,
  collectPendingEnglishTitles,
  readTranslatedTitlesMap,
  resolveEffectiveTitleEngine,
  translateTitlesBatch,
} from '../../lib/title-translator.mjs';

const require = createRequire(import.meta.url);
const { getCnDataDir } = require('../../lib/runtime-config.cjs');

const RUNNING_STATUS_RE = /RUNNING|BUSY|IN_PROGRESS/i;
const AUTO_TITLE_RECENT_WINDOW_MS = 60 * 60 * 1000;

function makeActionError(status, message, code = 'bad_request') {
  return Object.assign(new Error(message), { httpStatus: status, code });
}

export function createTitleCoordinator({
  getLsConfigFn,
  getCnStateFn,
  isShutdownFn = () => false,
  callRpcFn = callLocalLsRpc,
  readTranslatedTitlesMapFn = null,
} = {}) {
  const cache = {
    titles: new Map(),
    running: new Set(),
    summaries: null,
    pendingEnglishCount: 0,
    fetchedAt: 0,
    fullAttemptedAt: 0,
    fullFetched: false,
    ok: false,
    pending: null,
  };

  let processedMapCache = { path: '', mtimeMs: -1, size: -1, map: null };
  let autoTitleRunning = false;
  let historyTitleTranslating = false;
  let titleMutationQueue = Promise.resolve();

  function getCachedProcessedTitlesMap() {
    if (typeof readTranslatedTitlesMapFn === 'function') {
      return readTranslatedTitlesMapFn();
    }
    const filePath = join(getCnDataDir(), TRANSLATED_TITLES_FILE);
    try {
      const st = statSync(filePath);
      if (
        processedMapCache.map &&
        processedMapCache.path === filePath &&
        processedMapCache.mtimeMs === st.mtimeMs &&
        processedMapCache.size === st.size
      ) {
        return processedMapCache.map;
      }
      const map = readTranslatedTitlesMap();
      processedMapCache = { path: filePath, mtimeMs: st.mtimeMs, size: st.size, map };
      return map;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        processedMapCache = { path: filePath, mtimeMs: -1, size: -1, map: null };
        return {};
      }
      return readTranslatedTitlesMap();
    }
  }

  function invalidateProcessedTitlesCache() {
    processedMapCache = { path: '', mtimeMs: -1, size: -1, map: null };
  }

  function enqueueTitleTask(fn) {
    const run = titleMutationQueue.then(fn, fn);
    titleMutationQueue = run.catch(() => {});
    return run;
  }

  function syncTrajectoryMetaFromSummaries(summaries, { preservePendingCount = false, markFullFetched = false } = {}) {
    if (!summaries || typeof summaries !== 'object') return;
    const entries = Object.entries(summaries);
    const shouldPreserve = preservePendingCount && cache.fullFetched;

    if (shouldPreserve) {
      const nextRunning = new Set();
      let titleChanged = false;
      let summaryChanged = !cache.summaries;
      const prevSummaries = cache.summaries || {};
      for (const [id, item] of entries) {
        const key = String(id).toLowerCase();
        const title = String(item?.annotations?.title || item?.summary || '').trim();
        if (title && cache.titles.get(key) !== title) {
          titleChanged = true;
        }
        if (RUNNING_STATUS_RE.test(String(item?.status || ''))) {
          nextRunning.add(key);
        }
        const prevItem = prevSummaries[id];
        if (
          !prevItem ||
          String(prevItem?.annotations?.title || prevItem?.summary || '').trim() !== title ||
          String(prevItem?.status || '') !== String(item?.status || '') ||
          String(prevItem?.lastModifiedTime || '') !== String(item?.lastModifiedTime || '')
        ) {
          summaryChanged = true;
        }
      }

      cache.running = nextRunning;
      if (titleChanged) {
        const nextTitles = new Map(cache.titles);
        for (const [id, item] of entries) {
          const key = String(id).toLowerCase();
          const title = String(item?.annotations?.title || item?.summary || '').trim();
          if (title) nextTitles.set(key, title);
        }
        cache.titles = nextTitles;
      }
      if (summaryChanged) {
        cache.summaries = {
          ...(cache.summaries || {}),
          ...summaries,
        };
      }
      if (titleChanged || !cache.ok) {
        cache.pendingEnglishCount = collectPendingEnglishTitles(cache.summaries, {
          mode: 'history',
          limit: 0,
        }).length;
      }
      if (markFullFetched) {
        cache.fullFetched = true;
      }
      cache.ok = true;
      cache.fetchedAt = Date.now();
      return;
    }

    const nextTitles = new Map(cache.titles);
    const nextRunning = new Set();
    for (const [id, item] of entries) {
      const key = String(id).toLowerCase();
      const title = String(item?.annotations?.title || item?.summary || '').trim();
      if (title) nextTitles.set(key, title);
      if (RUNNING_STATUS_RE.test(String(item?.status || ''))) {
        nextRunning.add(key);
      }
    }
    cache.titles = nextTitles;
    cache.running = nextRunning;
    cache.summaries = summaries;
    cache.pendingEnglishCount = collectPendingEnglishTitles(cache.summaries, {
      mode: 'history',
      limit: 0,
    }).length;
    if (markFullFetched) {
      cache.fullFetched = true;
    }
    cache.ok = true;
    cache.fetchedAt = Date.now();
  }

  function syncTranslatedRecordsIntoCache(records) {
    if (!Array.isArray(records) || !records.length) return;
    const nextTitles = new Map(cache.titles);
    const nextSummaries = cache.summaries && typeof cache.summaries === 'object' ? { ...cache.summaries } : null;
    for (const rec of records) {
      const convId = String(rec?.convId || '').trim();
      const title = String(rec?.title || '').trim();
      if (!convId || !title) continue;
      const key = convId.toLowerCase();
      nextTitles.set(key, title);
      if (nextSummaries) {
        const matchedKey = Object.prototype.hasOwnProperty.call(nextSummaries, convId)
          ? convId
          : Object.keys(nextSummaries).find((k) => k.toLowerCase() === key);
        if (matchedKey && nextSummaries[matchedKey]) {
          nextSummaries[matchedKey] = {
            ...nextSummaries[matchedKey],
            annotations: {
              ...(nextSummaries[matchedKey].annotations || {}),
              title,
            },
          };
        }
      }
    }
    cache.titles = nextTitles;
    if (nextSummaries) {
      cache.summaries = nextSummaries;
      cache.pendingEnglishCount = collectPendingEnglishTitles(nextSummaries, {
        mode: 'history',
        limit: 0,
      }).length;
    }
  }

  async function fetchFreshSummaries(addr, csrf, timeoutMs = 3000, { includeConversationList = true } = {}) {
    const invokeRpc = (method, bodyObj, rpcOpts) => callRpcFn(addr, csrf, method, bodyObj, rpcOpts);
    let convList = null;
    let trajMap = null;

    if (!includeConversationList) {
      const trajRes = await invokeRpc('GetAllCascadeTrajectories', { excludeSubtrajectories: true }, { timeoutMs });
      trajMap =
        trajRes?.trajectorySummaries && typeof trajRes.trajectorySummaries === 'object'
          ? trajRes.trajectorySummaries
          : null;
    } else {
      const [convRes, trajRes] = await Promise.allSettled([
        listAllConversations(invokeRpc, { pageSize: 100, maxPages: 5, includeArchived: false, timeoutMs }),
        invokeRpc('GetAllCascadeTrajectories', { excludeSubtrajectories: true }, { timeoutMs }),
      ]);

      if (convRes.status === 'rejected' && trajRes.status === 'rejected') {
        throw convRes.reason || trajRes.reason;
      }

      convList = convRes.status === 'fulfilled' && Array.isArray(convRes.value) ? convRes.value : null;
      trajMap =
        trajRes.status === 'fulfilled' &&
        trajRes.value?.trajectorySummaries &&
        typeof trajRes.value.trajectorySummaries === 'object'
          ? trajRes.value.trajectorySummaries
          : null;
    }

    if (!convList && !trajMap) {
      return null;
    }

    const summaries = mergeConversationSummaries(convList, trajMap);
    syncTrajectoryMetaFromSummaries(summaries, {
      preservePendingCount: !includeConversationList,
      markFullFetched: Boolean(includeConversationList),
    });
    return summaries;
  }

  function refreshTrajectoryMeta() {
    if (cache.pending) return cache.pending;
    const { addr, csrf } = getLsConfigFn?.() || {};
    if (!addr) return Promise.resolve();
    cache.fullAttemptedAt = Date.now();
    const pending = (async () => {
      try {
        await fetchFreshSummaries(addr, csrf, 2500, { includeConversationList: true });
      } catch {
        // Ignore transient LS RPC error and keep previous cache.
      } finally {
        cache.pending = null;
      }
    })();
    cache.pending = pending;
    return pending;
  }

  function ensureInitialMetaRefresh() {
    if (
      !cache.fullFetched &&
      !cache.pending &&
      (cache.fullAttemptedAt === 0 || Date.now() - cache.fullAttemptedAt >= 60_000)
    ) {
      void refreshTrajectoryMeta();
    }
  }

  async function autoTranslateRecentTitles() {
    if (isShutdownFn() || autoTitleRunning || historyTitleTranslating) return;
    const { addr, csrf } = getLsConfigFn?.() || {};
    if (!addr) return;

    const cnState = getCnStateFn?.({ force: false }) || null;
    if (!cnState || cnState.autoChineseTitle === false) return;

    autoTitleRunning = true;
    try {
      await enqueueTitleTask(async () => {
        if (isShutdownFn() || historyTitleTranslating) return;
        const summaries = await fetchFreshSummaries(addr, csrf, 2500, { includeConversationList: false }).catch(
          () => null
        );
        if (!summaries) return;

        const activeIds = new Set(cache.running);
        // 先快筛是否有近 1h/运行中的待译英文标题，空转时零读盘跳过 translated-titles.json
        const candidates = collectPendingEnglishTitles(summaries, {
          mode: 'auto',
          processedMap: null,
          activeIds,
          recentWindowMs: AUTO_TITLE_RECENT_WINDOW_MS,
          limit: 0,
        });
        if (!candidates.length) return;

        const processedMap = getCachedProcessedTitlesMap();
        const pending = candidates
          .filter((it) => !Object.prototype.hasOwnProperty.call(processedMap, it.convId.toLowerCase()))
          .slice(0, 10);
        if (!pending.length) return;

        const invokeRpc = (method, bodyObj, rpcOpts) => callRpcFn(addr, csrf, method, bodyObj, rpcOpts);
        const metaOut = {};
        const translated = await translateTitlesBatch(
          pending.map((it) => ({ title: it.effectiveTitle })),
          { state: cnState, metaOut }
        );
        const source = metaOut.engine || resolveEffectiveTitleEngine(cnState).engine || 'google';
        const pairs = pending
          .map((it, idx) => ({
            convId: it.convId,
            title: translated[idx],
            originalTitle: it.effectiveTitle,
            source,
          }))
          .filter((p) => Boolean(p.title));
        if (!pairs.length) return;

        const applyRes = await applyTranslatedTitles(pairs, { invokeRpc, source });
        if (applyRes.records.length) {
          invalidateProcessedTitlesCache();
          syncTranslatedRecordsIntoCache(applyRes.records);
        }
      });
    } catch {
      // 后台自动译名静默兜底，绝不影响 Sidecar 主循环
    } finally {
      autoTitleRunning = false;
    }
  }

  async function translateHistoryEnglishTitles() {
    if (historyTitleTranslating) {
      return {
        ok: true,
        busy: true,
        total: 0,
        translated: 0,
        skipped: 0,
        failed: 0,
        remaining: cache.pendingEnglishCount,
        message: '历史标题翻译正在进行中',
      };
    }
    const { addr, csrf } = getLsConfigFn?.() || {};
    if (!addr) {
      throw makeActionError(400, '尚未连接到 Antigravity 语言服务，请稍后重试', 'ls_unavailable');
    }

    historyTitleTranslating = true;
    try {
      return await enqueueTitleTask(async () => {
        const cnState = getCnStateFn?.({ force: true }) || {};
        let summaries = null;
        try {
          summaries = await fetchFreshSummaries(addr, csrf, 4000);
        } catch (err) {
          throw makeActionError(502, err?.message || '无法读取 Antigravity 会话列表', 'ls_fetch_failed');
        }
        if (!summaries) {
          throw makeActionError(502, '未能获取有效的会话列表数据', 'ls_empty_summaries');
        }

        const pending = collectPendingEnglishTitles(summaries, { mode: 'history', limit: 200 });
        if (!pending.length) {
          cache.pendingEnglishCount = 0;
          return {
            ok: true,
            total: 0,
            translated: 0,
            skipped: 0,
            failed: 0,
            remaining: 0,
            message: '当前侧边栏历史标题均已为中文，无需翻译',
          };
        }

        const invokeRpc = (method, bodyObj, rpcOpts) => callRpcFn(addr, csrf, method, bodyObj, rpcOpts);
        const metaOut = {};
        let translated = [];
        try {
          translated = await translateTitlesBatch(
            pending.map((it) => ({ title: it.effectiveTitle })),
            { state: cnState, metaOut }
          );
        } catch (err) {
          throw makeActionError(502, err?.message || '历史标题批量翻译失败', 'title_translate_failed');
        }

        const source = metaOut.engine || resolveEffectiveTitleEngine(cnState).engine || 'google';
        const pairs = [];
        let untranslated = 0;
        for (let i = 0; i < pending.length; i++) {
          if (translated[i]) {
            pairs.push({
              convId: pending[i].convId,
              title: translated[i],
              originalTitle: pending[i].effectiveTitle,
              source,
            });
          } else {
            untranslated++;
          }
        }
        if (pairs.length === 0 && metaOut.lastError) {
          throw makeActionError(502, `历史标题翻译失败：${metaOut.lastError}`, 'title_translate_failed');
        }

        const applyRes = await applyTranslatedTitles(pairs, { invokeRpc, source });
        if (applyRes.records.length) {
          invalidateProcessedTitlesCache();
          syncTranslatedRecordsIntoCache(applyRes.records);
        }
        await fetchFreshSummaries(addr, csrf, 2500).catch(() => null);

        return {
          ok: true,
          total: pending.length,
          translated: applyRes.applied,
          skipped: untranslated,
          failed: applyRes.failed,
          remaining: cache.pendingEnglishCount,
          engine: source,
          modelLabel: metaOut.modelLabel || '',
        };
      });
    } finally {
      historyTitleTranslating = false;
    }
  }

  return {
    refreshTrajectoryMeta,
    ensureInitialMetaRefresh,
    fetchFreshSummaries,
    autoTranslateRecentTitles,
    translateHistoryEnglishTitles,
    getStats: () => ({
      pendingEnglishCount: cache.pendingEnglishCount,
      translating: historyTitleTranslating,
      metaReady: cache.ok,
    }),
    getRunningSet: () => cache.running,
    getSummaries: () => cache.summaries,
  };
}

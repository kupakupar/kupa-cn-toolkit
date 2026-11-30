/**
 * Kupa CN Toolkit — Trajectory Metadata Cache & Sidebar Title Translation Coordinator (`sidecars/prompt_panel/title-coordinator.mjs`).
 *
 * - Owns trajectory summaries/running-set cache and serialized title mutation queue.
 * - Coordinates background English title detection & one-click batch history title translation.
 */
import { listAllConversations, mergeConversationSummaries } from '../../lib/conversation-catalog.mjs';
import { callLocalLsRpc } from '../../lib/ls-rpc.mjs';
import {
  applyTranslatedTitles,
  collectPendingEnglishTitles,
  readTranslatedTitlesMap,
  translateTitlesBatch,
} from '../../lib/title-translator.mjs';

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

  let autoTitleRunning = false;
  let historyTitleTranslating = false;
  let titleMutationQueue = Promise.resolve();

  function enqueueTitleTask(fn) {
    const run = titleMutationQueue.then(fn, fn);
    titleMutationQueue = run.catch(() => {});
    return run;
  }

  function syncTrajectoryMetaFromSummaries(summaries, { preservePendingCount = false, markFullFetched = false } = {}) {
    if (!summaries || typeof summaries !== 'object') return;
    const nextTitles = new Map(cache.titles);
    const nextRunning = new Set();
    for (const [id, item] of Object.entries(summaries)) {
      const key = String(id).toLowerCase();
      const title = String(item?.annotations?.title || item?.summary || '').trim();
      if (title) nextTitles.set(key, title);
      if (RUNNING_STATUS_RE.test(String(item?.status || ''))) {
        nextRunning.add(key);
      }
    }
    cache.titles = nextTitles;
    cache.running = nextRunning;
    const shouldPreserve = preservePendingCount && cache.fullFetched;
    if (shouldPreserve) {
      cache.summaries = {
        ...(cache.summaries || {}),
        ...summaries,
      };
    } else {
      cache.summaries = summaries;
    }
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

        const processedMap = readTranslatedTitlesMap();
        const activeIds = new Set(cache.running);
        const pending = collectPendingEnglishTitles(summaries, {
          mode: 'auto',
          processedMap,
          activeIds,
          recentWindowMs: AUTO_TITLE_RECENT_WINDOW_MS,
          limit: 10,
        });
        if (!pending.length) return;

        const invokeRpc = (method, bodyObj, rpcOpts) => callRpcFn(addr, csrf, method, bodyObj, rpcOpts);
        const translated = await translateTitlesBatch(
          pending.map((it) => ({ title: it.effectiveTitle })),
          { state: cnState, invokeRpc }
        );
        const source = cnState.thoughtTranslateEngine === 'google' ? 'google' : 'llm';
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
        let translated = [];
        try {
          translated = await translateTitlesBatch(
            pending.map((it) => ({ title: it.effectiveTitle })),
            { state: cnState, invokeRpc }
          );
        } catch (err) {
          throw makeActionError(502, err?.message || '历史标题批量翻译失败', 'title_translate_failed');
        }

        const source = cnState.thoughtTranslateEngine === 'google' ? 'google' : 'llm';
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

        const applyRes = await applyTranslatedTitles(pairs, { invokeRpc, source });
        if (applyRes.records.length) {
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

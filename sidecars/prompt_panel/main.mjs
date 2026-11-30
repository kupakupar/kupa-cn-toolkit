/**
 * Kupa CN Toolkit Sidecar Backend.
 * - Serves the control panel Web UI & local loopback bridge for desktop host.
 * - Manages Chinese localization / file-reveal / desktop loader status and settings.
 * - Runs background English sidebar title detection & one-click batch history title translation.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { createCdpInjector } from '../../lib/cdp-injector.mjs';
import { callLocalLsRpc, parseLsEndpoint } from '../../lib/ls-rpc.mjs';
import { invalidatePromptPredictions, predictNextPrompt } from '../../lib/prompt-predictor.mjs';
import { createQuotaUsageService } from '../../lib/quota-usage.mjs';
import { createSelfUpdater } from '../../lib/self-updater.mjs';
import { cleanBrainCache, exportConversationToFile, scanBrainCache } from '../../lib/workspace-tools.mjs';
import {
  applyTranslatedTitles,
  collectPendingEnglishTitles,
  listAllConversations,
  mergeConversationSummaries,
  readTranslatedTitlesMap,
  translateTitlesBatch,
} from '../../lib/title-translator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const RUNNING_STATUS_RE = /RUNNING|BUSY|IN_PROGRESS/i;
const DESKTOP_STATUS_TTL_MS = 30_000;
const SHORTCUTS_STATUS_TTL_MS = 30_000;
const AUTO_TITLE_INIT_DELAY_MS = 10_000;
const AUTO_TITLE_POLL_MS = 45_000;
const AUTO_TITLE_RECENT_WINDOW_MS = 60 * 60 * 1000;
const RELEASE_CHECK_INIT_DELAY_MS = 20_000;
const RELEASE_CHECK_POLL_MS = 6 * 60 * 60 * 1000;
const LS_WATCHDOG_MS = 30_000;
const LS_WATCHDOG_MAX_FAILS = 2;

const trajectoryMetaCache = {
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

let autoTitleInitTimer = null;
let autoTitleTimer = null;
let releaseCheckInitTimer = null;
let releaseCheckTimer = null;
let lsWatchdogTimer = null;
let lsConnectFailStreak = 0;
let autoTitleRunning = false;
let historyTitleTranslating = false;
let titleMutationQueue = Promise.resolve();
let shutdownCompleted = false;

let desktopInstaller = null;
try {
  desktopInstaller = require('../../desktop/install-desktop.cjs');
} catch {
  desktopInstaller = null;
}

let cnCore = null;
try {
  cnCore = require('../../lib/cn-core.cjs');
} catch {
  cnCore = null;
}

let cdpLauncher = null;
try {
  cdpLauncher = require('../../lib/cdp-launcher.cjs');
} catch {
  cdpLauncher = null;
}

let mainHost = null;
try {
  mainHost = require('../../desktop/main-host.cjs');
} catch {
  mainHost = null;
}

let ctxMonitorMod = null;
try {
  ctxMonitorMod = require('../../vendor/antigravity-desktop-cn/context_monitor.js');
} catch {
  ctxMonitorMod = null;
}

let desktopStatusCache = { at: 0, value: null };
let cnStatusCache = { at: 0, value: null };
let shortcutsStatusCache = { at: 0, value: null };

function resolveSidecarLsEndpoint() {
  const rawAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !csrf) return null;
  try {
    const ep = parseLsEndpoint(rawAddr);
    if (!ep || !Number.isInteger(ep.port) || ep.port <= 0) return null;
    const host = ep.host || '127.0.0.1';
    return { host, port: ep.port, csrf, key: `${host}:${ep.port}:${csrf}` };
  } catch {
    return null;
  }
}

const contextMonitorService =
  ctxMonitorMod && typeof ctxMonitorMod.createContextMonitorService === 'function'
    ? ctxMonitorMod.createContextMonitorService(resolveSidecarLsEndpoint)
    : null;

const quotaUsageService = createQuotaUsageService({
  getLsConfigFn: () => ({
    addr: String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim(),
    csrf: String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
  }),
  getDataDirFn: () => getDataDir(),
});

function getCachedShortcutsStatus({ force = false } = {}) {
  if (!cdpLauncher || typeof cdpLauncher.inspectShortcuts !== 'function') {
    return { supported: false, anyConfigured: false, shortcuts: [], error: '快捷方式管理模块未就绪' };
  }
  const now = Date.now();
  if (!force && shortcutsStatusCache.value && now - shortcutsStatusCache.at < SHORTCUTS_STATUS_TTL_MS) {
    return shortcutsStatusCache.value;
  }
  try {
    const val = cdpLauncher.inspectShortcuts();
    shortcutsStatusCache = { at: now, value: val };
    return val;
  } catch (err) {
    return { supported: false, anyConfigured: false, shortcuts: [], error: err?.message || '快捷方式检测失败' };
  }
}

function getDataDir() {
  const override = process.env.PROMPT_INJECTOR_DATA_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.gemini', 'config', 'plugin-data', 'prompt-injector');
}

function bridgeFilePath() {
  return join(getDataDir(), 'runtime-bridge.json');
}

function atomicWriteJson(filePath, data, { privateMode = false } = {}) {
  const payload = JSON.stringify(data, null, 2) + '\n';
  const rand = randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const dir = dirname(filePath);
  mkdirSync(dir, privateMode ? { recursive: true, mode: 0o700 } : { recursive: true });
  if (privateMode) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod error on Windows.
    }
  }
  const writeOpts = privateMode ? { encoding: 'utf-8', mode: 0o600 } : 'utf-8';
  try {
    writeFileSync(tmpPath, payload, writeOpts);
    if (privateMode) {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {}
    }
    try {
      renameSync(tmpPath, filePath);
    } catch {
      writeFileSync(filePath, payload, writeOpts);
    }
    if (privateMode) {
      try {
        chmodSync(filePath, 0o600);
      } catch {}
    }
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup error.
    }
  }
}

function writeBridgeInfo(info) {
  atomicWriteJson(
    bridgeFilePath(),
    {
      pid: process.pid,
      port: Number(info.port),
      secret: String(info.secret),
      updatedAt: new Date().toISOString(),
    },
    { privateMode: true }
  );
}

function readBridgeInfo() {
  try {
    const file = bridgeFilePath();
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, 'utf-8'));
    if (!data || !Number.isInteger(data.port) || data.port <= 0 || typeof data.secret !== 'string' || !data.secret) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function removeBridgeInfo(expectedPid = process.pid) {
  try {
    const cur = readBridgeInfo();
    if (cur && cur.pid === expectedPid && existsSync(bridgeFilePath())) {
      unlinkSync(bridgeFilePath());
    }
  } catch {
    // Ignore cleanup errors.
  }
}

function readPluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'));
    if (typeof manifest?.version === 'string' && manifest.version.trim()) {
      return manifest.version.trim();
    }
  } catch {
    // Ignore manifest read error.
  }
  return '2.0.0';
}

function getCachedDesktopStatus({ force = false } = {}) {
  if (!desktopInstaller) {
    return { supported: false, detectError: '桌面挂载模块未就绪', installed: false };
  }
  const now = Date.now();
  if (!force && desktopStatusCache.value && now - desktopStatusCache.at < DESKTOP_STATUS_TTL_MS) {
    return desktopStatusCache.value;
  }
  try {
    const val = desktopInstaller.inspectDesktopStatus({ skipLog: true });
    desktopStatusCache = { at: now, value: val };
    return val;
  } catch (err) {
    return { supported: false, detectError: err?.message || '检测失败', installed: false };
  }
}

const THOUGHT_BUILTIN_MODELS = [
  { id: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', label: 'Gemini 2.5 Flash (极速)', group: 'fast' },
  { id: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite (超极速)', group: 'fast' },
];
const THOUGHT_MODELS_TTL_MS = 300_000;
let lsModelsCache = { addr: '', fetchedAt: 0, accountModels: [], pending: null };

async function listCnTranslationModels() {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  let accountModels = lsModelsCache.accountModels;
  const fresh =
    lsModelsCache.addr === addr &&
    lsModelsCache.fetchedAt > 0 &&
    Date.now() - lsModelsCache.fetchedAt < THOUGHT_MODELS_TTL_MS;

  if (addr && !fresh) {
    if (!lsModelsCache.pending) {
      lsModelsCache.pending = (async () => {
        try {
          const j = await callLocalLsRpc(addr, csrf, 'GetUserStatus', {}, {
            timeoutMs: 2500,
            connectHeader: true,
          });
          const cfgs =
            j?.userStatus?.cascadeModelConfigData?.clientModelConfigs ||
            j?.cascadeModelConfigData?.clientModelConfigs ||
            [];
          if (Array.isArray(cfgs)) {
            const next = [];
            const seen = new Set();
            for (const c of cfgs) {
              const id = String(c?.modelOrAlias?.model || '').trim();
              const label = String(c?.label || c?.modelId || id).trim();
              if (!id || seen.has(id)) continue;
              if (/image|audio|tts|embed|video/i.test(id) || /orchestrator/i.test(label + id)) continue;
              seen.add(id);
              next.push({ id, label, group: 'account' });
            }
            lsModelsCache = { addr, fetchedAt: Date.now(), accountModels: next, pending: null };
            return next;
          }
        } catch {
          // 静默兜底保留内置极速模型
        } finally {
          lsModelsCache.pending = null;
        }
        return lsModelsCache.accountModels;
      })();
    }
    accountModels = await lsModelsCache.pending;
  }

  const models = [];
  const seen = new Set();
  for (const b of THOUGHT_BUILTIN_MODELS) {
    seen.add(b.id);
    models.push(b);
  }
  for (const a of accountModels) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    models.push(a);
  }
  return { models };
}

function getCachedCnStatus({ force = false } = {}) {
  if (!cnCore) {
    return { detectError: '中文增强模块未就绪', updateCovered: false };
  }
  const now = Date.now();
  if (!force && cnStatusCache.value && now - cnStatusCache.at < DESKTOP_STATUS_TTL_MS) {
    return cnStatusCache.value;
  }
  try {
    const val = cnCore.inspectEnvironment({ syncInitialState: true, skipLog: true });
    cnStatusCache = { at: now, value: val };
    return val;
  } catch (err) {
    return { detectError: err?.message || '检测失败', updateCovered: false };
  }
}

function syncTrajectoryMetaFromSummaries(summaries, { preservePendingCount = false, markFullFetched = false } = {}) {
  if (!summaries || typeof summaries !== 'object') return;
  const nextTitles = new Map(trajectoryMetaCache.titles);
  const nextRunning = new Set();
  for (const [id, item] of Object.entries(summaries)) {
    const key = String(id).toLowerCase();
    const title = String(item?.annotations?.title || item?.summary || '').trim();
    if (title) nextTitles.set(key, title);
    if (RUNNING_STATUS_RE.test(String(item?.status || ''))) {
      nextRunning.add(key);
    }
  }
  trajectoryMetaCache.titles = nextTitles;
  trajectoryMetaCache.running = nextRunning;
  const shouldPreserve = preservePendingCount && trajectoryMetaCache.fullFetched;
  if (shouldPreserve) {
    trajectoryMetaCache.summaries = {
      ...(trajectoryMetaCache.summaries || {}),
      ...summaries,
    };
  } else {
    trajectoryMetaCache.summaries = summaries;
    trajectoryMetaCache.pendingEnglishCount = collectPendingEnglishTitles(summaries, {
      mode: 'history',
      limit: 0,
    }).length;
  }
  if (markFullFetched) {
    trajectoryMetaCache.fullFetched = true;
  }
  trajectoryMetaCache.ok = true;
  trajectoryMetaCache.fetchedAt = Date.now();
}

function syncTranslatedRecordsIntoCache(records) {
  if (!Array.isArray(records) || !records.length) return;
  const nextTitles = new Map(trajectoryMetaCache.titles);
  const nextSummaries =
    trajectoryMetaCache.summaries && typeof trajectoryMetaCache.summaries === 'object'
      ? { ...trajectoryMetaCache.summaries }
      : null;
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
  trajectoryMetaCache.titles = nextTitles;
  if (nextSummaries) {
    trajectoryMetaCache.summaries = nextSummaries;
    trajectoryMetaCache.pendingEnglishCount = collectPendingEnglishTitles(nextSummaries, {
      mode: 'history',
      limit: 0,
    }).length;
  }
}

function enqueueTitleTask(fn) {
  const run = titleMutationQueue.then(fn, fn);
  titleMutationQueue = run.catch(() => {});
  return run;
}

async function fetchFreshSummaries(addr, csrf, timeoutMs = 3000, { includeConversationList = true } = {}) {
  const invokeRpc = (method, bodyObj, rpcOpts) => callLocalLsRpc(addr, csrf, method, bodyObj, rpcOpts);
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

async function autoTranslateRecentTitles() {
  if (shutdownCompleted || autoTitleRunning || historyTitleTranslating) return;
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr) return;

  const cnState = getCachedCnStatus()?.state || cnCore?.readState?.() || null;
  if (!cnState || cnState.autoChineseTitle === false) return;

  autoTitleRunning = true;
  try {
    await enqueueTitleTask(async () => {
      if (shutdownCompleted || historyTitleTranslating) return;
      const summaries = await fetchFreshSummaries(addr, csrf, 2500, { includeConversationList: false }).catch(
        () => null
      );
      if (!summaries) return;

      const processedMap = readTranslatedTitlesMap();
      const activeIds = new Set(trajectoryMetaCache.running);
      const pending = collectPendingEnglishTitles(summaries, {
        mode: 'auto',
        processedMap,
        activeIds,
        recentWindowMs: AUTO_TITLE_RECENT_WINDOW_MS,
        limit: 10,
      });
      if (!pending.length) return;

      const invokeRpc = (method, bodyObj, rpcOpts) => callLocalLsRpc(addr, csrf, method, bodyObj, rpcOpts);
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
      remaining: trajectoryMetaCache.pendingEnglishCount,
      message: '历史标题翻译正在进行中',
    };
  }
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr) {
    throw actionError(400, '尚未连接到 Antigravity 语言服务，请稍后重试', 'ls_unavailable');
  }

  historyTitleTranslating = true;
  try {
    return await enqueueTitleTask(async () => {
      const cnState = getCachedCnStatus({ force: true })?.state || cnCore?.readState?.() || {};
      let summaries = null;
      try {
        summaries = await fetchFreshSummaries(addr, csrf, 4000);
      } catch (err) {
        throw actionError(502, err?.message || '无法读取 Antigravity 会话列表', 'ls_fetch_failed');
      }
      if (!summaries) {
        throw actionError(502, '未能获取有效的会话列表数据', 'ls_empty_summaries');
      }

      const pending = collectPendingEnglishTitles(summaries, { mode: 'history', limit: 200 });
      if (!pending.length) {
        trajectoryMetaCache.pendingEnglishCount = 0;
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

      const invokeRpc = (method, bodyObj, rpcOpts) => callLocalLsRpc(addr, csrf, method, bodyObj, rpcOpts);
      let translated = [];
      try {
        translated = await translateTitlesBatch(
          pending.map((it) => ({ title: it.effectiveTitle })),
          { state: cnState, invokeRpc }
        );
      } catch (err) {
        throw actionError(502, err?.message || '历史标题批量翻译失败', 'title_translate_failed');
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
        remaining: trajectoryMetaCache.pendingEnglishCount,
        engine: source,
      };
    });
  } finally {
    historyTitleTranslating = false;
  }
}

function refreshTrajectoryMeta() {
  if (trajectoryMetaCache.pending) return trajectoryMetaCache.pending;
  trajectoryMetaCache.fullAttemptedAt = Date.now();
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const pending = (async () => {
    try {
      await fetchFreshSummaries(addr, csrf, 2500, { includeConversationList: true });
    } catch {
      // Ignore transient LS RPC error and keep previous cache.
    } finally {
      trajectoryMetaCache.pending = null;
    }
  })();
  trajectoryMetaCache.pending = pending;
  return pending;
}

function computeEtag(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

function jsonError(status, message, code = 'bad_request') {
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    contentType: 'application/json; charset=utf-8',
  });
}

function actionError(status, message, code = 'bad_request') {
  return Object.assign(new Error(message), { httpStatus: status, code });
}

let cdpInjector = null;

async function buildStateResponse(clientEtag = '', { force = false } = {}) {
  if (!trajectoryMetaCache.fullFetched && trajectoryMetaCache.fullAttemptedAt === 0 && !trajectoryMetaCache.pending) {
    void refreshTrajectoryMeta();
  }
  const core = {
    pluginVersion: readPluginVersion(),
    runtimeMode: 'cdp',
    cdp: cdpInjector
      ? cdpInjector.getStatus()
      : {
          mode: 'cdp',
          connected: false,
          connecting: false,
          port: 0,
          attachedCount: 0,
          attachedTargets: [],
          injectedFeatures: {},
          lastError: '',
        },
    shortcuts: getCachedShortcutsStatus({ force }),
    desktop: getCachedDesktopStatus({ force }),
    cnToolkit: getCachedCnStatus({ force }),
    cnTitleStats: {
      pendingEnglishCount: trajectoryMetaCache.pendingEnglishCount,
      translating: historyTitleTranslating,
      metaReady: trajectoryMetaCache.ok,
    },
    release: selfUpdater.getSnapshot(),
  };
  const etag = computeEtag(core);
  if (clientEtag && clientEtag === etag) {
    return { unchanged: true, etag };
  }
  return { ...core, etag };
}

function syncStaticRuleFilesFromState() {
  if (!cnCore) return;
  const initState = cnCore.readState();
  cnCore.syncCnLanguageRuleFile(initState.cnLanguageRule);
  if (typeof cnCore.syncCleanReplyRuleFile === 'function') {
    cnCore.syncCleanReplyRuleFile(initState.cleanReplyRule);
  }
  cnCore.syncPwshGuardRuleFile(initState.pwshCommandGuard);
  if (typeof cnCore.syncFastMcpRuleFile === 'function') {
    cnCore.syncFastMcpRuleFile(initState.fastMcpRule);
  }
}

const selfUpdater = createSelfUpdater({
  pluginRoot: PLUGIN_ROOT,
  runningVersion: readPluginVersion(),
  syncRulesFn: syncStaticRuleFilesFromState,
});

// 启动时同步静态中文规范、简洁排版规范、PowerShell 避坑规范与 MCP 提速路由规范文件
try {
  syncStaticRuleFilesFromState();
} catch {
  // Ignore startup rule sync error.
}

const CDP_BUNDLE_SETTING_KEYS = [
  'enableCn',
  'enableContextMonitor',
  'enableQuotaBadge',
  'enableProcessFold',
  'enableFileReveal',
  'enableTopbarWidget',
  'enablePromptPredict',
  'enableTaskNotify',
  'brandTitle',
];

async function handlePanelAction(action, data = {}) {
  switch (action) {
    case 'state': {
      const etag = typeof data?.etag === 'string' ? data.etag : '';
      const force = data?.force === true || data?.force === '1' || data?.force === 'true';
      return await buildStateResponse(etag, { force });
    }
    case 'panel.assets': {
      if (!mainHost || typeof mainHost.readPanelAssets !== 'function') {
        throw actionError(500, '面板资源读取模块未就绪', 'assets_unavailable');
      }
      return mainHost.readPanelAssets();
    }
    case 'ctx.metrics': {
      if (!contextMonitorService) {
        return {
          status: 'offline',
          running: false,
          conversationId: null,
          context: null,
          cache: null,
          speed: null,
          breakdown: null,
        };
      }
      return await contextMonitorService.getMetrics(data?.conversationId, Boolean(data?.force));
    }
    case 'thought.translate': {
      if (!mainHost || typeof mainHost.translateBatchToZhCN !== 'function') {
        throw actionError(500, '思考翻译模块未就绪', 'thought_translate_unavailable');
      }
      return await mainHost.translateBatchToZhCN(data?.texts);
    }
    case 'thought.translateModel': {
      if (!mainHost || typeof mainHost.translateBatchViaModel !== 'function') {
        throw actionError(500, '模型翻译模块未就绪', 'thought_model_unavailable');
      }
      const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
      const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
      if (!addr) {
        throw actionError(503, '尚未连接到 Antigravity 语言服务', 'ls_unavailable');
      }
      return await mainHost.translateBatchViaModel(data?.texts, {
        lsRpcFn: (method, body) =>
          callLocalLsRpc(addr, csrf, method, body, {
            timeoutMs: 25_000,
            connectHeader: true,
          }),
        modelStrategy: data?.modelStrategy || 'fast',
        modelId: data?.modelId || 'auto',
        currentModel: data?.currentModel || '',
      });
    }
    case 'thought.listModels': {
      return await listCnTranslationModels();
    }
    case 'prompt.predict': {
      const isPromptPredictEnabled = () => {
        const cur = cnCore?.readState?.();
        return cur ? cur.enablePromptPredict !== false : false;
      };
      if (!isPromptPredictEnabled()) {
        return { suggestion: '', disabled: true };
      }
      const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
      const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
      if (!addr) {
        throw actionError(503, '尚未连接到 Antigravity 语言服务', 'ls_unavailable');
      }
      let accountConfigs = [];
      try {
        const listed = await listCnTranslationModels();
        if (Array.isArray(listed?.models)) {
          accountConfigs = listed.models.map((m) => ({
            model: m.id,
            label: m.label,
          }));
        }
      } catch {
        // 忽略模型目录拉取失败，继续走内置极速模型链
      }
      if (!isPromptPredictEnabled()) {
        return { suggestion: '', disabled: true };
      }
      return await predictNextPrompt(data || {}, {
        isEnabledFn: isPromptPredictEnabled,
        accountConfigs,
        lsRpcFn: (method, body, rpcOpts) =>
          callLocalLsRpc(addr, csrf, method, body, {
            timeoutMs: rpcOpts?.timeoutMs || 9000,
            connectHeader: true,
          }),
      });
    }
    case 'file.reveal': {
      if (!cdpLauncher || typeof cdpLauncher.revealFileInExplorer !== 'function') {
        throw actionError(500, '文件定位模块未就绪', 'file_reveal_unavailable');
      }
      return cdpLauncher.revealFileInExplorer(data?.fileUri);
    }
    case 'cdp.status': {
      return {
        cdp: cdpInjector ? cdpInjector.getStatus() : { mode: 'cdp', connected: false, attachedCount: 0 },
        shortcuts: getCachedShortcutsStatus({ force: true }),
      };
    }
    case 'cdp.configureShortcuts': {
      if (!cdpLauncher || typeof cdpLauncher.configureShortcuts !== 'function') {
        throw actionError(500, '快捷方式配置模块未就绪', 'cdp_launcher_unavailable');
      }
      const shortcutResult = cdpLauncher.configureShortcuts({
        installDir: data?.installDir,
        createDedicated: data?.createDedicated !== false,
      });
      shortcutsStatusCache = { at: 0, value: null };
      return { ...(await buildStateResponse('', { force: true })), shortcutResult };
    }
    case 'cdp.restoreShortcuts': {
      if (!cdpLauncher || typeof cdpLauncher.restoreShortcuts !== 'function') {
        throw actionError(500, '快捷方式还原模块未就绪', 'cdp_launcher_unavailable');
      }
      const shortcutResult = cdpLauncher.restoreShortcuts({
        installDir: data?.installDir,
      });
      shortcutsStatusCache = { at: 0, value: null };
      return { ...(await buildStateResponse('', { force: true })), shortcutResult };
    }
    case 'cdp.restart': {
      if (!cdpLauncher || typeof cdpLauncher.restartInCdpMode !== 'function') {
        throw actionError(500, 'CDP 重启模块未就绪', 'cdp_launcher_unavailable');
      }
      const autoConfigure = data?.configureShortcuts !== false && process.platform !== 'darwin';
      const restartResult = cdpLauncher.restartInCdpMode({
        installDir: data?.installDir,
        configureShortcuts: autoConfigure,
        delayMs: data?.delayMs,
        dryRun: Boolean(data?.dryRun),
      });
      shortcutsStatusCache = { at: 0, value: null };
      return restartResult;
    }
    case 'cdp.reinject': {
      if (!cdpInjector) {
        throw actionError(500, 'CDP 动态注入引擎未就绪', 'cdp_unavailable');
      }
      const reinjectResult = await cdpInjector.reinjectAll({
        reloadPages: Boolean(data?.reloadPages),
      });
      return { ...(await buildStateResponse('', { force: true })), reinjectResult };
    }
    case 'desktop.status': {
      return getCachedDesktopStatus({ force: true });
    }
    case 'desktop.install':
    case 'desktop.uninstall': {
      if (!desktopInstaller) {
        throw actionError(500, '桌面挂载模块未就绪', 'desktop_unavailable');
      }
      const op = action === 'desktop.install' ? 'install' : 'uninstall';
      try {
        const res = desktopInstaller.dispatchDesktopAction(op, data || {});
        desktopStatusCache = { at: 0, value: null };
        cnStatusCache = { at: 0, value: null };
        return res;
      } catch (err) {
        throw actionError(400, err?.message || '调度桌面操作失败', 'desktop_action_failed');
      }
    }
    case 'cn.status': {
      return getCachedCnStatus({ force: true });
    }
    case 'cn.models': {
      return listCnTranslationModels();
    }
    case 'cn.settings': {
      if (!cnCore) {
        throw actionError(500, '中文增强模块未就绪', 'cn_unavailable');
      }
      try {
        const prevState = cnCore.readState();
        const cnStatus = cnCore.updateSettings(data || {});
        cnStatusCache = { at: Date.now(), value: cnStatus };

        if (cnStatus?.state?.enablePromptPredict === false) {
          invalidatePromptPredictions();
        }

        const bundleKeyChanged = CDP_BUNDLE_SETTING_KEYS.some(
          (k) => Object.prototype.hasOwnProperty.call(data || {}, k) && cnStatus?.state?.[k] !== prevState?.[k]
        );
        let needsReload = false;
        let syncWarning = '';
        if (bundleKeyChanged && cdpInjector) {
          // 仅关闭界面汉化或变更品牌标题需要刷新页面还原原文；其余模块支持无刷新即时热切换
          const cnTurnedOff = prevState?.enableCn !== false && cnStatus?.state?.enableCn === false;
          const brandChanged = prevState?.brandTitle !== cnStatus?.state?.brandTitle;
          needsReload = Boolean((cnTurnedOff || brandChanged) && !data?.reloadPages && cdpInjector.getStatus().connected);
          if (cdpInjector.getStatus().connected) {
            const syncRes = await cdpInjector.reinjectAll({ reloadPages: Boolean(data?.reloadPages) }).catch((e) => ({
              ok: false,
              message: e?.message || '同步窗口状态失败',
            }));
            if (syncRes && syncRes.ok === false) {
              syncWarning = syncRes.message || '设置已保存，但部分窗口未能即时同步，可点击「重新同步模块」重试';
            }
          } else {
            cdpInjector.invalidateBundleCache();
          }
        }
        return { ...(await buildStateResponse('')), cnStatus, needsReload, ...(syncWarning ? { syncWarning } : {}) };
      } catch (err) {
        throw actionError(400, err?.message || '更新中文增强设置失败', 'cn_settings_failed');
      }
    }
    case 'cn.action': {
      if (!cnCore) {
        throw actionError(500, '中文增强模块未就绪', 'cn_unavailable');
      }
      try {
        const res = cnCore.dispatchAction(data || {});
        cnStatusCache = { at: 0, value: null };
        desktopStatusCache = { at: 0, value: null };
        return res;
      } catch (err) {
        throw actionError(400, err?.message || '调度中文增强操作失败', 'cn_action_failed');
      }
    }
    case 'cn.scanHistoryTitles': {
      await refreshTrajectoryMeta();
      return {
        ...(await buildStateResponse('', { force: true })),
        scanResult: {
          ok: true,
          pendingEnglishCount: trajectoryMetaCache.pendingEnglishCount,
          metaReady: trajectoryMetaCache.ok,
        },
      };
    }
    case 'cn.translateHistoryTitles': {
      const historyTitleResult = await translateHistoryEnglishTitles();
      return { ...(await buildStateResponse('')), historyTitleResult };
    }
    case 'quota.status': {
      return await quotaUsageService.getQuotaStatus({
        force: data?.force === true || data?.force === '1' || data?.force === 'true',
      });
    }
    case 'usage.stats': {
      return await quotaUsageService.getUsageStats({
        force: data?.force === true || data?.force === '1' || data?.force === 'true',
      });
    }
    case 'brain.scan': {
      const minAgeHours = Number.isFinite(Number(data?.minAgeHours)) ? Number(data.minAgeHours) : 24;
      return scanBrainCache({
        activeConvIds: trajectoryMetaCache.running,
        minAgeHours,
      });
    }
    case 'brain.clean': {
      // 执行清理前实时刷新一次运行中会话，防止刚刚启动的活跃会话被旧缓存漏保护
      const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
      const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
      if (addr) {
        await fetchFreshSummaries(addr, csrf, 2000, { includeConversationList: false }).catch(() => null);
      }
      const minAgeHours = Number.isFinite(Number(data?.minAgeHours)) ? Number(data.minAgeHours) : 24;
      const categories = Array.isArray(data?.categories) ? data.categories : undefined;
      try {
        return cleanBrainCache({
          activeConvIds: trajectoryMetaCache.running,
          minAgeHours,
          categories,
          scanToken: typeof data?.scanToken === 'string' ? data.scanToken : '',
          dryRun: Boolean(data?.dryRun),
        });
      } catch (err) {
        throw actionError(400, err?.message || '清理脑区缓存失败', 'brain_clean_failed');
      }
    }
    case 'export.markdown': {
      try {
        return await exportConversationToFile({
          conversationId: typeof data?.conversationId === 'string' ? data.conversationId : '',
          title: typeof data?.title === 'string' ? data.title : '',
          includeThinking: Boolean(data?.includeThinking),
          trajectorySummaries: trajectoryMetaCache.summaries,
        });
      } catch (err) {
        throw actionError(400, err?.message || '导出 Markdown 失败', 'conversation_export_failed');
      }
    }
    case 'release.check': {
      const release = await selfUpdater.checkForUpdate({
        force: data?.force === true || data?.force === '1' || data?.force === 'true',
      });
      return { ...(await buildStateResponse('')), release };
    }
    case 'release.apply': {
      try {
        const applyResult = await selfUpdater.applyUpdate();
        if (cdpInjector && typeof cdpInjector.invalidateBundleCache === 'function') {
          cdpInjector.invalidateBundleCache();
        }
        cnStatusCache = { at: 0, value: null };
        desktopStatusCache = { at: 0, value: null };
        return { ...(await buildStateResponse('', { force: true })), applyResult };
      } catch (err) {
        throw actionError(400, err?.message || '自动升级失败', 'release_apply_failed');
      }
    }
    default:
      throw actionError(400, `未知操作: ${action}`, 'unknown_action');
  }
}

let shortcutAutoHealAttempted = false;
function autoHealShortcutsOnCdpConnect() {
  if (shortcutAutoHealAttempted || !cdpLauncher || process.platform === 'darwin') return;
  shortcutAutoHealAttempted = true;
  try {
    const st = getCachedShortcutsStatus({ force: true });
    if (st && st.supported && st.exeExists && (!st.officialConfigured || !st.dedicatedConfigured)) {
      // 官方更新可能重置桌面快捷方式：既然当前已在增强模式运行，静默自愈快捷方式
      cdpLauncher.configureShortcuts({ createDedicated: true });
      shortcutsStatusCache = { at: 0, value: null };
    }
  } catch {
    // 静默兜底，绝不干扰主循环
  }
}

cdpInjector = createCdpInjector({
  pluginRoot: PLUGIN_ROOT,
  getState: () => cnCore?.readState?.() || {},
  onConnected: () => {
    setTimeout(autoHealShortcutsOnCdpConnect, 1500).unref?.();
  },
  onBridgeCall: async (action, payload, ctx) => {
    if (!ctx || ctx.trustedHub !== true) {
      return {
        ok: false,
        error: '拒绝来自非可信宿主页面的桥接调用',
        code: 'cdp_untrusted_caller',
      };
    }
    try {
      const data = await handlePanelAction(action, payload || {});
      return { ok: true, data };
    } catch (err) {
      return {
        ok: false,
        error: err?.message || '操作失败',
        code: err?.code || 'cdp_bridge_error',
      };
    }
  },
});

// ---------------------------------------------------------------------------
// Loopback-only internal bridge server for desktop main host
// ---------------------------------------------------------------------------
const hookSecret = randomBytes(32).toString('hex');
const bridgeServer = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/bridge') {
    res.writeHead(404);
    res.end();
    return;
  }
  if (req.headers['x-hook-secret'] !== hookSecret) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 512 * 1024) {
      res.writeHead(413);
      res.end();
      req.destroy();
    }
  });
  req.on('end', async () => {
    try {
      const payload = body ? JSON.parse(body) : {};
      const act = String(payload?.action || '').trim();
      const out = await handlePanelAction(act, payload?.data || {});
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, data: out }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: false,
          error: err?.message || '操作失败',
          code: err?.code || 'bridge_error',
        })
      );
    }
  });
});

bridgeServer.listen(0, '127.0.0.1', () => {
  const addr = bridgeServer.address();
  if (addr && typeof addr === 'object') {
    writeBridgeInfo({ port: addr.port, secret: hookSecret });
  }
});

function probeTcpEndpoint(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let socket;
    try {
      socket = net.createConnection({ host, port });
    } catch {
      finish(false);
      return;
    }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      try {
        socket.destroy();
      } catch {}
      finish(true);
    });
    socket.once('timeout', () => {
      try {
        socket.destroy();
      } catch {}
      finish(false);
    });
    socket.once('error', () => {
      try {
        socket.destroy();
      } catch {}
      finish(false);
    });
  });
}

function startParentLsWatchdog() {
  if (lsWatchdogTimer || shutdownCompleted) return;
  const rawAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  if (!rawAddr) return;

  let endpoint = null;
  try {
    endpoint = parseLsEndpoint(rawAddr);
  } catch {
    return;
  }

  let checking = false;
  lsWatchdogTimer = setInterval(async () => {
    if (shutdownCompleted || checking) return;
    checking = true;
    try {
      if (process.ppid && process.ppid > 1) {
        try {
          process.kill(process.ppid, 0);
        } catch (err) {
          if (err?.code === 'ESRCH') {
            shutdown();
            process.exit(0);
          }
        }
      }

      const reachable = await probeTcpEndpoint(endpoint.host, endpoint.port, 1500);
      if (reachable) {
        lsConnectFailStreak = 0;
      } else {
        lsConnectFailStreak++;
        if (lsConnectFailStreak >= LS_WATCHDOG_MAX_FAILS) {
          shutdown();
          process.exit(0);
        }
      }
    } finally {
      checking = false;
    }
  }, LS_WATCHDOG_MS);
  if (typeof lsWatchdogTimer.unref === 'function') {
    lsWatchdogTimer.unref();
  }
}

function shutdown() {
  if (shutdownCompleted) return;
  shutdownCompleted = true;
  if (autoTitleInitTimer) {
    clearTimeout(autoTitleInitTimer);
    autoTitleInitTimer = null;
  }
  if (autoTitleTimer) {
    clearInterval(autoTitleTimer);
    autoTitleTimer = null;
  }
  if (releaseCheckInitTimer) {
    clearTimeout(releaseCheckInitTimer);
    releaseCheckInitTimer = null;
  }
  if (releaseCheckTimer) {
    clearInterval(releaseCheckTimer);
    releaseCheckTimer = null;
  }
  if (lsWatchdogTimer) {
    clearInterval(lsWatchdogTimer);
    lsWatchdogTimer = null;
  }
  if (cdpInjector) {
    try {
      cdpInjector.stop();
    } catch {
      // Ignore CDP shutdown errors.
    }
  }
  removeBridgeInfo(process.pid);
  try {
    bridgeServer.close();
  } catch {
    // Ignore close errors.
  }
}

process.on('exit', () => shutdown());
process.on('SIGINT', () => {
  shutdown();
  process.exit(0);
});
process.on('SIGTERM', () => {
  shutdown();
  process.exit(0);
});

// ---------------------------------------------------------------------------
// Sidecar Web UI & HTTP API
// ---------------------------------------------------------------------------
const app = new SidecarApp();

function registerApiAction(pathName, actionName, method = 'POST') {
  app.api(
    pathName,
    async (data) => {
      try {
        return await handlePanelAction(actionName, data);
      } catch (err) {
        return jsonError(err?.httpStatus || 400, err?.message || '操作失败', err?.code || 'bad_request');
      }
    },
    method
  );
}

function getStaticAssetVersion(filePath) {
  try {
    const content = readFileSync(filePath, 'utf-8');
    return createHash('sha256').update(content).digest('hex').slice(0, 8);
  } catch {
    return '0';
  }
}

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
  Pragma: 'no-cache',
};

app.page('/', () => {
  const cssVer = getStaticAssetVersion(join(__dirname, 'styles.css'));
  const jsVer = getStaticAssetVersion(join(__dirname, 'app.js'));
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8')
    .replace('href="/styles.css"', `href="/styles.css?v=${cssVer}"`)
    .replace('src="/app.js"', `src="/app.js?v=${jsVer}"`);
  return new Response(html, {
    contentType: 'text/html; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  });
});

app.api('/styles.css', () => new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
  contentType: 'text/css; charset=utf-8',
  headers: NO_CACHE_HEADERS,
}), 'GET');

app.api('/app.js', () => new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
  contentType: 'application/javascript; charset=utf-8',
  headers: NO_CACHE_HEADERS,
}), 'GET');

registerApiAction('/api/state', 'state', 'GET');
registerApiAction('/api/cdp/status', 'cdp.status', 'GET');
registerApiAction('/api/cdp/configure-shortcuts', 'cdp.configureShortcuts', 'POST');
registerApiAction('/api/cdp/restore-shortcuts', 'cdp.restoreShortcuts', 'POST');
registerApiAction('/api/cdp/restart', 'cdp.restart', 'POST');
registerApiAction('/api/cdp/reinject', 'cdp.reinject', 'POST');
registerApiAction('/api/desktop/status', 'desktop.status', 'GET');
registerApiAction('/api/cn/status', 'cn.status', 'GET');
registerApiAction('/api/cn/models', 'cn.models', 'GET');
registerApiAction('/api/cn/settings', 'cn.settings', 'POST');
registerApiAction('/api/cn/action', 'cn.action', 'POST');
registerApiAction('/api/cn/scan-history-titles', 'cn.scanHistoryTitles', 'POST');
registerApiAction('/api/cn/translate-history-titles', 'cn.translateHistoryTitles', 'POST');
registerApiAction('/api/quota/status', 'quota.status', 'GET');
registerApiAction('/api/usage/stats', 'usage.stats', 'GET');
registerApiAction('/api/brain/scan', 'brain.scan', 'GET');
registerApiAction('/api/brain/clean', 'brain.clean', 'POST');
registerApiAction('/api/export/markdown', 'export.markdown', 'POST');
registerApiAction('/api/file/reveal', 'file.reveal', 'POST');
registerApiAction('/api/release/check', 'release.check', 'POST');
registerApiAction('/api/release/apply', 'release.apply', 'POST');

app.api('/api/desktop/action', async (data) => {
  const op = String(data?.action || '').trim();
  const mapped = op === 'install' ? 'desktop.install' : op === 'uninstall' ? 'desktop.uninstall' : '';
  if (!mapped) {
    return jsonError(400, '不支持的桌面挂载操作', 'invalid_desktop_action');
  }
  try {
    return await handlePanelAction(mapped, data);
  } catch (err) {
    return jsonError(err?.httpStatus || 400, err?.message || '操作失败', err?.code || 'bad_request');
  }
}, 'POST');

if (cdpInjector) {
  cdpInjector.start();
}

autoTitleInitTimer = setTimeout(() => {
  autoTitleInitTimer = null;
  void autoTranslateRecentTitles();
}, AUTO_TITLE_INIT_DELAY_MS);
if (typeof autoTitleInitTimer.unref === 'function') autoTitleInitTimer.unref();
autoTitleTimer = setInterval(() => {
  void autoTranslateRecentTitles();
}, AUTO_TITLE_POLL_MS);
if (typeof autoTitleTimer.unref === 'function') autoTitleTimer.unref();

releaseCheckInitTimer = setTimeout(() => {
  releaseCheckInitTimer = null;
  void selfUpdater.checkForUpdate({ force: false });
}, RELEASE_CHECK_INIT_DELAY_MS);
if (typeof releaseCheckInitTimer.unref === 'function') releaseCheckInitTimer.unref();
releaseCheckTimer = setInterval(() => {
  void selfUpdater.checkForUpdate({ force: false });
}, RELEASE_CHECK_POLL_MS);
if (typeof releaseCheckTimer.unref === 'function') releaseCheckTimer.unref();

startParentLsWatchdog();

app.run();

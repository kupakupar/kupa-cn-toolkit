/**
 * Kupa CN Toolkit — Pure Sidecar Action Controller (`sidecars/prompt_panel/controller.mjs`).
 *
 * - Decoupled from `sidecar_sdk` so all 28 panel/bridge actions, ETag state caching,
 *   settings -> CDP sync, and brain cleanup safety checks are directly unit-testable in Node.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cleanBrainCacheAsync, scanBrainCacheAsync } from '../../lib/brain-cleaner.mjs';
import { exportConversationToFile } from '../../lib/conversation-exporter.mjs';
import {
  deletePromptPreset,
  listPromptPresets,
  markPromptPresetUsed,
  reorderPromptPresets,
  savePromptPreset,
} from '../../lib/prompt-presets.mjs';

function urlsShareOrigin(urlA, urlB) {
  const a = String(urlA || '').trim();
  const b = String(urlB || '').trim();
  if (!a || !b) return false;
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase();
  }
}

const require = createRequire(import.meta.url);
const { getPluginVersion, getLsConfigFromEnv, CDP_BUNDLE_SETTING_KEYS } = require('../../lib/runtime-config.cjs');
const defaultLlmTranslation = require('../../lib/llm-translation.cjs');

const CN_STATUS_TTL_MS = 5 * 60_000;
const PLUGIN_VERSION_TTL_MS = 30_000;
const SHORTCUTS_STATUS_TTL_MS = 10 * 60_000;
const DEFAULT_CDP_STATUS = Object.freeze({
  mode: 'cdp',
  connected: false,
  connecting: false,
  port: 0,
  attachedCount: 0,
  attachedTargets: [],
  injectedFeatures: {},
  lastError: '',
});
const DEFAULT_TITLE_STATS = Object.freeze({
  pendingEnglishCount: 0,
  translating: false,
  metaReady: false,
});

function parseOptionalPositiveNum(raw, fallback) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : fallback;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function actionError(status, message, code = 'bad_request') {
  return Object.assign(new Error(message), { httpStatus: status, code });
}

function computeEtag(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

function buildDesktopSummary(cnToolkit) {
  return {
    platform: cnToolkit?.platform || process.platform,
    supportedAutoRestart: cnToolkit?.supportedAutoRestart ?? process.platform === 'win32',
    hasSystemNode: Boolean(cnToolkit?.hasSystemNode),
    nodeExecutable: cnToolkit?.nodeExecutable || '',
    installDir: cnToolkit?.installDir || '',
    resourcesDir: cnToolkit?.resourcesDir || '',
    detectError: cnToolkit?.detectError || '',
    clientVersion: cnToolkit?.clientVersion || '',
  };
}

function buildReleaseQuickSig(rel) {
  if (!rel || typeof rel !== 'object') return '';
  return [
    rel.currentVersion || '',
    rel.runningVersion || '',
    rel.installedVersion || '',
    rel.latestVersion || '',
    rel.hasUpdate ? '1' : '0',
    rel.pendingRestart ? '1' : '0',
    rel.checking ? '1' : '0',
    rel.applying ? '1' : '0',
    rel.checkedAt || 0,
    rel.lastError || '',
    rel.appliedVersion || '',
    rel.appliedAt || '',
    rel.size || 0,
    rel.changelog || '',
  ].join('|');
}

function redactClientState(cnCore, state) {
  if (!state || typeof state !== 'object') return state;
  if (typeof cnCore?.redactStateForClient === 'function') {
    return cnCore.redactStateForClient(state);
  }
  const rawKey = typeof state.customTranslateApiKey === 'string' ? state.customTranslateApiKey.trim() : '';
  return {
    ...state,
    customTranslateApiKey: '',
    customTranslateHasApiKey: Boolean(rawKey),
    customTranslateApiKeyMask: rawKey ? (rawKey.length <= 8 ? '••••••' : `${rawKey.slice(0, 4)}••••${rawKey.slice(-4)}`) : '',
  };
}

function sanitizeCnToolkitForClient(cnCore, cnToolkit) {
  if (!cnToolkit || typeof cnToolkit !== 'object') return cnToolkit;
  if (!cnToolkit.state || typeof cnToolkit.state !== 'object') return cnToolkit;
  return {
    ...cnToolkit,
    state: redactClientState(cnCore, cnToolkit.state),
  };
}

const TRANSLATE_SETTING_KEYS = Object.freeze([
  'translateEngine',
  'translateModel',
  'titleTranslateEngine',
  'titleTranslateModel',
  'customTranslateBaseUrl',
  'customTranslateApiKey',
  'customTranslateModel',
  'clearCustomTranslateApiKey',
]);

export function createSidecarController({
  pluginRoot,
  cnCore = null,
  cdpLauncher = null,
  llmTranslation = defaultLlmTranslation,
  contextMonitorService = null,
  quotaUsageService = null,
  selfUpdater = null,
  titleCoordinator = null,
  promptPredictor = null,
  syncCoordinator = null,
  getCdpInjector = () => null,
  getLsConfigFn = getLsConfigFromEnv,
  scanBrainCacheFn = null,
  cleanBrainCacheFn = null,
  exportConversationFn = exportConversationToFile,
  listPromptPresetsFn = listPromptPresets,
  savePromptPresetFn = savePromptPreset,
  deletePromptPresetFn = deletePromptPreset,
  markPromptPresetUsedFn = markPromptPresetUsed,
  reorderPromptPresetsFn = reorderPromptPresets,
} = {}) {
  let cnStatusCache = { at: 0, value: null, desktopSummary: null };
  let cnStatusRev = 0;
  let shortcutsStatusCache = { at: 0, value: null };
  let shortcutsRev = 0;
  let shortcutsRefreshInFlight = null;
  let pluginVersionCache = { at: 0, value: '' };
  let lastStateMemo = { sig: '', etag: '' };
  const brainScanInFlight = new Map();
  let shortcutAutoHealAttempted = false;
  let activeReleaseJob = null;
  let releaseJobSeq = 0;

  function setCnStatusCache(val, at = Date.now()) {
    cnStatusCache = { at, value: val, desktopSummary: buildDesktopSummary(val) };
    cnStatusRev += 1;
    lastStateMemo = { sig: '', etag: '' };
  }

  function clearCnStatusCache() {
    cnStatusCache = { at: 0, value: null, desktopSummary: null };
    cnStatusRev += 1;
    lastStateMemo = { sig: '', etag: '' };
  }

  function setShortcutsStatusCache(val, at = Date.now()) {
    shortcutsStatusCache = { at, value: val };
    shortcutsRev += 1;
    lastStateMemo = { sig: '', etag: '' };
  }

  function clearShortcutsStatusCache() {
    shortcutsStatusCache = { at: 0, value: null };
    shortcutsRev += 1;
    lastStateMemo = { sig: '', etag: '' };
  }

  function getCachedPluginVersion({ force = false } = {}) {
    const now = Date.now();
    if (!force && pluginVersionCache.value && now - pluginVersionCache.at < PLUGIN_VERSION_TTL_MS) {
      return pluginVersionCache.value;
    }
    const ver = getPluginVersion(pluginRoot);
    pluginVersionCache = { at: now, value: ver };
    return ver;
  }

  function getCachedCnState() {
    return cnStatusCache.value?.state || null;
  }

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
      setShortcutsStatusCache(val, now);
      return val;
    } catch (err) {
      return { supported: false, anyConfigured: false, shortcuts: [], error: err?.message || '快捷方式检测失败' };
    }
  }

  function refreshShortcutsAsync() {
    if (!cdpLauncher || (typeof cdpLauncher.inspectShortcutsAsync !== 'function' && typeof cdpLauncher.inspectShortcuts !== 'function')) {
      return Promise.resolve({ supported: false, anyConfigured: false, shortcuts: [], error: '快捷方式管理模块未就绪' });
    }
    if (shortcutsRefreshInFlight) return shortcutsRefreshInFlight;
    const p = Promise.resolve()
      .then(() =>
        typeof cdpLauncher.inspectShortcutsAsync === 'function'
          ? cdpLauncher.inspectShortcutsAsync()
          : cdpLauncher.inspectShortcuts()
      )
      .then((val) => {
        setShortcutsStatusCache(val, Date.now());
        return val;
      })
      .catch((err) => ({
        supported: false,
        anyConfigured: false,
        shortcuts: [],
        error: err?.message || '快捷方式检测失败',
      }))
      .finally(() => {
        if (shortcutsRefreshInFlight === p) shortcutsRefreshInFlight = null;
      });
    shortcutsRefreshInFlight = p;
    return p;
  }

  async function getCachedShortcutsStatusAsync({ force = false, allowStale = false } = {}) {
    if (!cdpLauncher || (typeof cdpLauncher.inspectShortcutsAsync !== 'function' && typeof cdpLauncher.inspectShortcuts !== 'function')) {
      return { supported: false, anyConfigured: false, shortcuts: [], error: '快捷方式管理模块未就绪' };
    }
    const now = Date.now();
    if (!force && shortcutsStatusCache.value) {
      if (now - shortcutsStatusCache.at < SHORTCUTS_STATUS_TTL_MS) {
        return shortcutsStatusCache.value;
      }
      if (allowStale) {
        // 心跳轮询过期时先即时返回旧缓存并在后台异步刷新，杜绝周期性阻塞 Sidecar 事件循环
        void refreshShortcutsAsync();
        return shortcutsStatusCache.value;
      }
    }
    return await refreshShortcutsAsync();
  }

  function getCachedCnStatus({ force = false } = {}) {
    if (!cnCore) {
      return { detectError: '中文增强模块未就绪' };
    }
    const now = Date.now();
    if (!force && cnStatusCache.value && now - cnStatusCache.at < CN_STATUS_TTL_MS) {
      return cnStatusCache.value;
    }
    try {
      const val = cnCore.inspectEnvironment({ syncInitialState: true });
      setCnStatusCache(val, now);
      return val;
    } catch (err) {
      return { detectError: err?.message || '检测失败' };
    }
  }

  async function buildStateResponse(clientEtag = '', { force = false, refreshEnv = false } = {}) {
    titleCoordinator?.ensureInitialMetaRefresh?.();
    const shouldRefreshEnv = Boolean(refreshEnv);
    let cnToolkit = getCachedCnStatus({ force: shouldRefreshEnv });
    if (force && !shouldRefreshEnv && cnStatusCache.value && typeof cnCore?.readState === 'function') {
      try {
        const freshState = cnCore.readState();
        if (freshState && JSON.stringify(freshState) !== JSON.stringify(cnStatusCache.value.state)) {
          cnToolkit = { ...cnStatusCache.value, state: freshState };
          setCnStatusCache(cnToolkit, cnStatusCache.at);
        }
      } catch {
        // 轻量读盘失败时沿用已缓存状态
      }
    }

    const pluginVersion = getCachedPluginVersion({ force: shouldRefreshEnv });
    const cdpInjector = getCdpInjector?.() || null;
    const cdp = cdpInjector ? cdpInjector.getStatus() : DEFAULT_CDP_STATUS;
    const shortcuts = await getCachedShortcutsStatusAsync({
      force: shouldRefreshEnv,
      allowStale: !shouldRefreshEnv,
    });
    const cnTitleStats = titleCoordinator ? titleCoordinator.getStats() : DEFAULT_TITLE_STATS;
    const recentConversations =
      titleCoordinator && typeof titleCoordinator.getRecentConversations === 'function'
        ? titleCoordinator.getRecentConversations(20)
        : [];
    const release = selfUpdater ? selfUpdater.getSnapshot() : { currentVersion: pluginVersion };
    const promptPredict = promptPredictor && typeof promptPredictor.getStatus === 'function' ? promptPredictor.getStatus() : null;
    const localMt = typeof llmTranslation?.getLocalMtStatus === 'function' ? llmTranslation.getLocalMtStatus() : null;
    const syncSummary = syncCoordinator && typeof syncCoordinator.getSummary === 'function' ? syncCoordinator.getSummary() : null;

    const quickSig = [
      pluginVersion,
      cnStatusCache.value ? String(cnStatusRev) : `err:${cnToolkit?.detectError || ''}`,
      shortcutsStatusCache.value ? String(shortcutsRev) : `err:${shortcuts?.error || ''}`,
      `${cnTitleStats.pendingEnglishCount || 0}:${cnTitleStats.translating ? 1 : 0}:${cnTitleStats.metaReady ? 1 : 0}`,
      recentConversations.map((c) => `${c.id}:${c.title}`).join(','),
      buildReleaseQuickSig(release),
      promptPredict
        ? `${promptPredict.enabled ? 1 : 0}:${promptPredict.available ? 1 : 0}:${promptPredict.running ? 1 : 0}:${promptPredict.warmed ? 1 : 0}:${promptPredict.activeModel || ''}:${promptPredict.cacheSize || 0}:${promptPredict.lastError || ''}`
        : '',
      localMt
        ? `${localMt.ready ? 1 : 0}:${localMt.downloading ? 1 : 0}:${localMt.progressPct || 0}:${localMt.workerRunning ? 1 : 0}:${localMt.error || ''}`
        : '',
      syncCoordinator && typeof syncCoordinator.buildQuickSig === 'function' ? syncCoordinator.buildQuickSig(syncSummary) : '',
      JSON.stringify(cdp),
    ].join('\x1f');

    if (clientEtag && !force && !shouldRefreshEnv && lastStateMemo.etag && quickSig === lastStateMemo.sig) {
      if (clientEtag === lastStateMemo.etag) {
        return { unchanged: true, etag: lastStateMemo.etag };
      }
    }

    // 直接从 cnToolkit 推导 desktop 摘要，避免每次 /api/state 轮询重复解压读取 app.asar
    const desktopSummary =
      cnStatusCache.value === cnToolkit && cnStatusCache.desktopSummary
        ? cnStatusCache.desktopSummary
        : buildDesktopSummary(cnToolkit);

    const core = {
      pluginVersion,
      runtimeMode: 'cdp',
      cdp,
      shortcuts,
      desktop: desktopSummary,
      cnToolkit: sanitizeCnToolkitForClient(cnCore, cnToolkit),
      cnTitleStats,
      recentConversations,
      release,
      ...(promptPredict ? { promptPredict } : {}),
      ...(localMt ? { localMt } : {}),
      ...(syncSummary ? { sync: syncSummary } : {}),
    };
    const etag = quickSig === lastStateMemo.sig && lastStateMemo.etag ? lastStateMemo.etag : computeEtag(core);
    lastStateMemo = { sig: quickSig, etag };
    if (clientEtag && !force && !shouldRefreshEnv && clientEtag === etag) {
      return { unchanged: true, etag };
    }
    return { ...core, etag };
  }

  function autoHealShortcutsOnCdpConnect() {
    if (shortcutAutoHealAttempted || !cdpLauncher || process.platform === 'darwin') return;
    shortcutAutoHealAttempted = true;
    void refreshShortcutsAsync()
      .then(async (st) => {
        if (st && st.supported && st.exeExists && !st.dedicatedConfigured) {
          const configureFn = cdpLauncher.configureShortcutsAsync || cdpLauncher.configureShortcuts;
          if (typeof configureFn !== 'function') return;
          const res = await configureFn.call(cdpLauncher, { createDedicated: true });
          if (res && res.status && typeof res.status === 'object') {
            setShortcutsStatusCache(res.status, Date.now());
          } else {
            clearShortcutsStatusCache();
          }
        }
      })
      .catch(() => {
        // 静默兜底，绝不干扰主循环
      });
  }

  async function handlePanelAction(action, data = {}) {
    const cdpInjector = getCdpInjector?.() || null;

    switch (action) {
      case 'state': {
        const etag = typeof data?.etag === 'string' ? data.etag : '';
        const force = data?.force === true || data?.force === '1' || data?.force === 'true';
        const refreshEnv = data?.refreshEnv === true || data?.refreshEnv === '1' || data?.refreshEnv === 'true';
        return await buildStateResponse(etag, { force, refreshEnv });
      }
      case 'panel.assets': {
        return llmTranslation.readPanelAssets(pluginRoot);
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
        const fullState = (typeof cnCore?.readState === 'function' ? cnCore.readState() : null) || getCachedCnState() || {};
        return await llmTranslation.translateBatchToZhCN(data?.texts, { state: fullState });
      }
      case 'translate.models': {
        const engine = String(data?.engine || 'agy').trim();
        if (engine === 'custom') {
          const fullState = (typeof cnCore?.readState === 'function' ? cnCore.readState() : null) || getCachedCnState() || {};
          const incomingBaseUrl = typeof data?.baseUrl === 'string' ? data.baseUrl.trim() : '';
          const baseUrl = incomingBaseUrl || fullState.customTranslateBaseUrl || '';
          const canReuseSavedKey = !incomingBaseUrl || urlsShareOrigin(incomingBaseUrl, fullState.customTranslateBaseUrl);
          const apiKey =
            data?.clearApiKey === true
              ? ''
              : typeof data?.apiKey === 'string' && data.apiKey.trim()
                ? data.apiKey.trim()
                : canReuseSavedKey
                  ? fullState.customTranslateApiKey || ''
                  : '';
          try {
            return await llmTranslation.listCustomTranslateModels({ baseUrl, apiKey });
          } catch (err) {
            throw actionError(400, err?.message || '拉取自定义 API 模型失败', 'translate_models_failed');
          }
        }
        const force = data?.force === true || data?.force === '1' || data?.force === 'true';
        return await llmTranslation.listAgyTranslateModels({ force });
      }
      case 'translate.local': {
        const op = String(data?.op || 'status').trim();
        if (op === 'download') {
          if (typeof llmTranslation?.downloadLocalMtModel !== 'function') {
            throw actionError(500, '本地离线小模型模块未就绪', 'local_mt_unavailable');
          }
          if (data?.background === true) {
            void llmTranslation.downloadLocalMtModel().catch(() => {});
            return llmTranslation.getLocalMtStatus();
          }
          try {
            return await llmTranslation.downloadLocalMtModel();
          } catch (err) {
            throw actionError(502, err?.message || '离线小模型下载失败', 'local_mt_download_failed');
          }
        }
        if (op === 'cancel') {
          if (typeof llmTranslation?.cancelLocalMtDownload === 'function') {
            return llmTranslation.cancelLocalMtDownload();
          }
          return typeof llmTranslation?.getLocalMtStatus === 'function'
            ? llmTranslation.getLocalMtStatus()
            : { ready: false, downloading: false, progressPct: 0, canceled: false };
        }
        if (op === 'remove') {
          if (typeof llmTranslation?.removeLocalMtModel !== 'function') {
            throw actionError(500, '本地离线小模型模块未就绪', 'local_mt_unavailable');
          }
          try {
            return llmTranslation.removeLocalMtModel();
          } catch (err) {
            throw actionError(400, err?.message || '清理离线小模型失败', 'local_mt_remove_failed');
          }
        }
        return typeof llmTranslation?.getLocalMtStatus === 'function'
          ? llmTranslation.getLocalMtStatus()
          : { ready: false, downloading: false, progressPct: 0 };
      }
      case 'translate.test': {
        const fullState = (typeof cnCore?.readState === 'function' ? cnCore.readState() : null) || getCachedCnState() || {};
        const engine = typeof data?.engine === 'string' && data.engine.trim() ? data.engine.trim() : undefined;
        const model = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : undefined;
        const customBaseUrl =
          typeof data?.baseUrl === 'string' && data.baseUrl.trim()
            ? data.baseUrl.trim()
            : typeof data?.customBaseUrl === 'string' && data.customBaseUrl.trim()
              ? data.customBaseUrl.trim()
              : undefined;
        const canReuseSavedKey = !customBaseUrl || urlsShareOrigin(customBaseUrl, fullState.customTranslateBaseUrl);
        const customApiKey =
          data?.clearApiKey === true
            ? ''
            : typeof data?.apiKey === 'string' && data.apiKey.trim()
              ? data.apiKey.trim()
              : typeof data?.customApiKey === 'string' && data.customApiKey.trim()
                ? data.customApiKey.trim()
                : canReuseSavedKey
                  ? undefined
                  : '';
        const customModel =
          typeof data?.customModel === 'string' && data.customModel.trim()
            ? data.customModel.trim()
            : undefined;
        try {
          return await llmTranslation.testTranslateConfig({
            state: fullState,
            engine,
            model,
            customBaseUrl,
            customApiKey,
            customModel,
            target: data?.target === 'title' ? 'title' : 'thought',
            forceRefresh: data?.force === true,
          });
        } catch (err) {
          throw actionError(400, err?.message || '翻译连通测试失败', 'translate_test_failed');
        }
      }
      case 'promptPresets.list': {
        return listPromptPresetsFn();
      }
      case 'promptPresets.save': {
        return savePromptPresetFn(data || {});
      }
      case 'promptPresets.delete': {
        return deletePromptPresetFn(data || {});
      }
      case 'promptPresets.use': {
        return markPromptPresetUsedFn(data || {});
      }
      case 'promptPresets.reorder': {
        return reorderPromptPresetsFn(data || {});
      }
      case 'prompt.predict': {
        if (!promptPredictor || typeof promptPredictor.predictNextPrompt !== 'function') {
          return { suggestion: '', completed: false, disabled: true };
        }
        return await promptPredictor.predictNextPrompt(data || {});
      }
      case 'prompt.predictStatus': {
        if (!promptPredictor || typeof promptPredictor.getStatus !== 'function') {
          return { enabled: false, available: false };
        }
        return promptPredictor.getStatus();
      }
      case 'prompt.predictModels': {
        if (!promptPredictor || typeof promptPredictor.listModels !== 'function') {
          return { available: false, fetched: false, models: [] };
        }
        const force = data?.force === true || data?.force === '1' || data?.force === 'true';
        return await promptPredictor.listModels({ force });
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
          shortcuts: await getCachedShortcutsStatusAsync({ force: true }),
        };
      }
      case 'cdp.configureShortcuts': {
        const configureFn = cdpLauncher?.configureShortcutsAsync || cdpLauncher?.configureShortcuts;
        if (typeof configureFn !== 'function') {
          throw actionError(500, '快捷方式配置模块未就绪', 'cdp_launcher_unavailable');
        }
        const shortcutResult = await configureFn.call(cdpLauncher, {
          installDir: data?.installDir,
          createDedicated: data?.createDedicated !== false,
        });
        if (shortcutResult?.status && typeof shortcutResult.status === 'object') {
          setShortcutsStatusCache(shortcutResult.status, Date.now());
        } else {
          clearShortcutsStatusCache();
        }
        return { ...(await buildStateResponse('', { force: true })), shortcutResult };
      }
      case 'cdp.restoreShortcuts': {
        const restoreFn = cdpLauncher?.restoreShortcutsAsync || cdpLauncher?.restoreShortcuts;
        if (typeof restoreFn !== 'function') {
          throw actionError(500, '快捷方式还原模块未就绪', 'cdp_launcher_unavailable');
        }
        const shortcutResult = await restoreFn.call(cdpLauncher, {
          installDir: data?.installDir,
        });
        if (shortcutResult?.status && typeof shortcutResult.status === 'object') {
          setShortcutsStatusCache(shortcutResult.status, Date.now());
        } else {
          clearShortcutsStatusCache();
        }
        return { ...(await buildStateResponse('', { force: true })), shortcutResult };
      }
      case 'cdp.restart': {
        const restartFn = cdpLauncher?.restartInCdpModeAsync || cdpLauncher?.restartInCdpMode;
        if (typeof restartFn !== 'function') {
          throw actionError(500, 'CDP 重启模块未就绪', 'cdp_launcher_unavailable');
        }
        const autoConfigure = data?.configureShortcuts !== false && process.platform !== 'darwin';
        let coldApplyHook = data?.coldApplyHook || null;
        if (!coldApplyHook && !data?.skipColdApply && syncCoordinator && typeof syncCoordinator.getAutoColdApplyHook === 'function') {
          coldApplyHook = syncCoordinator.getAutoColdApplyHook({
            installMarketplace: data?.installMarketplace !== false,
          });
        }
        let syncFlushResult = null;
        if (!data?.dryRun && !coldApplyHook && syncCoordinator && typeof syncCoordinator.flushBeforeShutdown === 'function') {
          syncFlushResult = await syncCoordinator
            .flushBeforeShutdown({ timeoutMs: 4500, reason: 'restart' })
            .catch(() => null);
        }
        const restartResult = await restartFn.call(cdpLauncher, {
          installDir: data?.installDir,
          configureShortcuts: autoConfigure,
          delayMs: data?.delayMs,
          dryRun: Boolean(data?.dryRun),
          coldApplyHook,
        });
        if (restartResult?.shortcutResult?.status && typeof restartResult.shortcutResult.status === 'object') {
          setShortcutsStatusCache(restartResult.shortcutResult.status, Date.now());
        } else if (!data?.dryRun && autoConfigure) {
          clearShortcutsStatusCache();
        }
        return syncFlushResult ? { ...restartResult, syncFlushResult } : restartResult;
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
      case 'cn.status': {
        return sanitizeCnToolkitForClient(cnCore, getCachedCnStatus({ force: true }));
      }
      case 'cn.settings': {
        if (!cnCore) {
          throw actionError(500, '中文增强模块未就绪', 'cn_unavailable');
        }
        try {
          const prevState = cnCore.readState();
          const cnStatus = cnCore.updateSettings(data || {});
          setCnStatusCache(cnStatus, Date.now());

          const predictChanged =
            (Object.prototype.hasOwnProperty.call(data || {}, 'enablePromptPredict') &&
              cnStatus?.state?.enablePromptPredict !== prevState?.enablePromptPredict) ||
            (Object.prototype.hasOwnProperty.call(data || {}, 'promptPredictModel') &&
              cnStatus?.state?.promptPredictModel !== prevState?.promptPredictModel);
          if (predictChanged && promptPredictor && typeof promptPredictor.syncState === 'function') {
            if (cnStatus?.state?.promptPredictModel !== prevState?.promptPredictModel) {
              promptPredictor.clearCache?.();
            }
            promptPredictor.syncState({ resetBackoff: true });
          }

          const translateChanged = TRANSLATE_SETTING_KEYS.some(
            (k) => Object.prototype.hasOwnProperty.call(data || {}, k) && cnStatus?.state?.[k] !== prevState?.[k]
          );
          if (translateChanged || data?.clearCustomTranslateApiKey === true) {
            llmTranslation.stopAgyTranslator?.();
            if (cnStatus?.state?.translateEngine !== 'local' && cnStatus?.state?.titleTranslateEngine !== 'local') {
              llmTranslation.stopLocalMtWorker?.();
            }
            llmTranslation.clearThoughtTranslateCache?.();
          }

          const bundleKeyChanged = CDP_BUNDLE_SETTING_KEYS.some(
            (k) => Object.prototype.hasOwnProperty.call(data || {}, k) && cnStatus?.state?.[k] !== prevState?.[k]
          );
          let needsReload = false;
          let syncWarning = '';
          if (bundleKeyChanged && cdpInjector) {
            const cnTurnedOff = prevState?.enableCn !== false && cnStatus?.state?.enableCn === false;
            needsReload = Boolean(cnTurnedOff && !data?.reloadPages && cdpInjector.getStatus().connected);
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
          return {
            ...(await buildStateResponse('')),
            cnStatus: sanitizeCnToolkitForClient(cnCore, cnStatus),
            needsReload,
            ...(syncWarning ? { syncWarning } : {}),
          };
        } catch (err) {
          throw actionError(400, err?.message || '更新中文增强设置失败', 'cn_settings_failed');
        }
      }
      case 'cn.scanHistoryTitles': {
        await titleCoordinator?.refreshTrajectoryMeta?.();
        const stats = titleCoordinator ? titleCoordinator.getStats() : { pendingEnglishCount: 0, metaReady: false };
        return {
          ...(await buildStateResponse('', { force: true })),
          scanResult: {
            ok: true,
            pendingEnglishCount: stats.pendingEnglishCount,
            metaReady: stats.metaReady,
          },
        };
      }
      case 'cn.translateHistoryTitles': {
        if (!titleCoordinator) {
          throw actionError(500, '标题翻译协调器未就绪', 'title_coordinator_unavailable');
        }
        if (data?.op === 'cancel' && typeof titleCoordinator.cancelHistoryTitleTranslateJob === 'function') {
          const cancelRes = titleCoordinator.cancelHistoryTitleTranslateJob();
          return { ...(await buildStateResponse('')), ...cancelRes };
        }
        if (data?.op === 'status' && typeof titleCoordinator.getHistoryTitleJobStatus === 'function') {
          const job = titleCoordinator.getHistoryTitleJobStatus(data?.jobId || '');
          return { ...(await buildStateResponse('')), job };
        }
        if (data?.async === true && typeof titleCoordinator.startHistoryTitleTranslateJob === 'function') {
          const job = titleCoordinator.startHistoryTitleTranslateJob();
          return { ...(await buildStateResponse('')), async: true, job };
        }
        const historyTitleResult = await titleCoordinator.translateHistoryEnglishTitles();
        return { ...(await buildStateResponse('')), historyTitleResult };
      }
      case 'quota.status': {
        if (!quotaUsageService) {
          throw actionError(500, '配额服务未就绪', 'quota_unavailable');
        }
        return await quotaUsageService.getQuotaStatus({
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        });
      }
      case 'usage.stats': {
        if (!quotaUsageService) {
          throw actionError(500, '用量统计服务未就绪', 'usage_unavailable');
        }
        return await quotaUsageService.getUsageStats({
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        });
      }
      case 'brain.scan': {
        const minAgeHours = parseOptionalPositiveNum(data?.minAgeHours, 24);
        const scanFn = scanBrainCacheFn || scanBrainCacheAsync;
        const inflightKey = String(minAgeHours);
        if (brainScanInFlight.has(inflightKey)) {
          return await brainScanInFlight.get(inflightKey);
        }
        const p = Promise.resolve()
          .then(() =>
            scanFn({
              activeConvIds: titleCoordinator?.getRunningSet?.() || new Set(),
              minAgeHours,
            })
          )
          .finally(() => {
            if (brainScanInFlight.get(inflightKey) === p) {
              brainScanInFlight.delete(inflightKey);
            }
          });
        brainScanInFlight.set(inflightKey, p);
        return await p;
      }
      case 'brain.clean': {
        const { addr, csrf } = getLsConfigFn();
        if (addr && titleCoordinator) {
          await titleCoordinator.fetchFreshSummaries(addr, csrf, 2000, { includeConversationList: false }).catch(() => null);
        }
        const minAgeHours = parseOptionalPositiveNum(data?.minAgeHours, 24);
        const categories = Array.isArray(data?.categories) ? data.categories : undefined;
        const cleanFn = cleanBrainCacheFn || cleanBrainCacheAsync;
        try {
          return await cleanFn({
            activeConvIds: titleCoordinator?.getRunningSet?.() || new Set(),
            minAgeHours,
            categories,
            scanToken: typeof data?.scanToken === 'string' ? data.scanToken : '',
            requireScanToken: !data?.dryRun,
            dryRun: Boolean(data?.dryRun),
          });
        } catch (err) {
          throw actionError(400, err?.message || '清理脑区缓存失败', 'brain_clean_failed');
        }
      }
      case 'export.markdown': {
        try {
          return await exportConversationFn({
            conversationId: typeof data?.conversationId === 'string' ? data.conversationId : '',
            title: typeof data?.title === 'string' ? data.title : '',
            includeThinking: Boolean(data?.includeThinking),
            trajectorySummaries: titleCoordinator?.getSummaries?.() || null,
          });
        } catch (err) {
          throw actionError(400, err?.message || '导出 Markdown 失败', 'conversation_export_failed');
        }
      }
      case 'release.check': {
        if (!selfUpdater) {
          throw actionError(500, '更新服务未就绪', 'release_unavailable');
        }
        const release = await selfUpdater.checkForUpdate({
          force: data?.force === true || data?.force === '1' || data?.force === 'true',
        });
        return { ...(await buildStateResponse('')), release };
      }
      case 'sync.action': {
        if (!syncCoordinator || typeof syncCoordinator.handleAction !== 'function') {
          throw actionError(500, '云同步服务未就绪', 'sync_unavailable');
        }
        try {
          if (data?.op === 'restartApplyCold') {
            const restartFn = cdpLauncher?.restartInCdpModeAsync || cdpLauncher?.restartInCdpMode;
            if (typeof restartFn !== 'function') {
              throw actionError(500, 'CDP 重启模块未就绪', 'cdp_launcher_unavailable');
            }
            const coldApplyHook = syncCoordinator.prepareColdApplyRestartHook({
              installMarketplace: data?.installMarketplace !== false,
            });
            const autoConfigure = data?.configureShortcuts !== false && process.platform !== 'darwin';
            const restartResult = await restartFn.call(cdpLauncher, {
              installDir: data?.installDir,
              configureShortcuts: autoConfigure,
              delayMs: data?.delayMs,
              dryRun: Boolean(data?.dryRun),
              coldApplyHook,
            });
            return {
              ...(await buildStateResponse('', { force: true })),
              syncResult: { ok: true, restartResult, sync: syncCoordinator.getSummary() },
            };
          }
          const syncRes = await syncCoordinator.handleAction(data || {});
          if (
            data?.op === 'pull' ||
            data?.op === 'rollback' ||
            data?.op === 'applyCold' ||
            data?.op === 'installMarketplace'
          ) {
            clearCnStatusCache();
          }
          return {
            ...(await buildStateResponse('', { force: true })),
            syncResult: syncRes,
          };
        } catch (err) {
          if (err?.httpStatus) throw err;
          throw actionError(400, err?.message || '云同步操作失败', 'sync_action_failed');
        }
      }
      case 'release.apply': {
        if (!selfUpdater) {
          throw actionError(500, '更新服务未就绪', 'release_unavailable');
        }
        if (data?.op === 'status') {
          const reqId = typeof data?.jobId === 'string' ? data.jobId.trim() : '';
          const matched = activeReleaseJob && (!reqId || activeReleaseJob.id === reqId)
            ? { ...activeReleaseJob }
            : null;
          return { ...(await buildStateResponse('')), job: matched };
        }
        const runApplyUpdate = async () => {
          const applyResult = await selfUpdater.applyUpdate();
          if (cdpInjector && typeof cdpInjector.invalidateBundleCache === 'function') {
            cdpInjector.invalidateBundleCache();
          }
          clearCnStatusCache();
          pluginVersionCache = { at: 0, value: '' };
          return applyResult;
        };
        if (data?.async === true) {
          if (activeReleaseJob && activeReleaseJob.status === 'running') {
            return { ...(await buildStateResponse('')), async: true, reused: true, job: { ...activeReleaseJob } };
          }
          const job = {
            id: `rel_${Date.now()}_${++releaseJobSeq}`,
            status: 'running',
            startedAt: Date.now(),
            finishedAt: 0,
            result: null,
            error: '',
          };
          activeReleaseJob = job;
          void runApplyUpdate()
            .then((applyResult) => {
              job.status = 'done';
              job.result = applyResult;
              job.finishedAt = Date.now();
            })
            .catch((err) => {
              job.status = 'error';
              job.error = err?.message || '自动更新失败';
              job.finishedAt = Date.now();
            });
          return { ...(await buildStateResponse('')), async: true, job: { ...job } };
        }
        try {
          const applyResult = await runApplyUpdate();
          return { ...(await buildStateResponse('', { force: true })), applyResult };
        } catch (err) {
          throw actionError(400, err?.message || '自动升级失败', 'release_apply_failed');
        }
      }
      default:
        throw actionError(400, `未知操作: ${action}`, 'unknown_action');
    }
  }

  return {
    getCachedCnState,
    getCachedCnStatus,
    getCachedShortcutsStatus,
    clearCnStatusCache,
    buildStateResponse,
    handlePanelAction,
    autoHealShortcutsOnCdpConnect,
  };
}

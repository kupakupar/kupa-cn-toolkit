/**
 * Kupa CN Toolkit — Pure Sidecar Action Controller (`sidecars/prompt_panel/controller.mjs`).
 *
 * - Decoupled from `sidecar_sdk` so all 28 panel/bridge actions, ETag state caching,
 *   settings -> CDP sync, and brain cleanup safety checks are directly unit-testable in Node.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cleanBrainCache, scanBrainCache } from '../../lib/brain-cleaner.mjs';
import { exportConversationToFile } from '../../lib/conversation-exporter.mjs';
import { callLocalLsRpc } from '../../lib/ls-rpc.mjs';
import {
  deletePromptPreset,
  listPromptPresets,
  markPromptPresetUsed,
  savePromptPreset,
} from '../../lib/prompt-presets.mjs';
import {
  dismissPromptPrediction,
  invalidatePromptPredictions,
  lookupSavedPrediction,
  predictNextPrompt,
} from '../../lib/prompt-predictor.mjs';

const require = createRequire(import.meta.url);
const { getPluginVersion, getLsConfigFromEnv, CDP_BUNDLE_SETTING_KEYS } = require('../../lib/runtime-config.cjs');
const defaultLlmTranslation = require('../../lib/llm-translation.cjs');

const DESKTOP_STATUS_TTL_MS = 30_000;
const SHORTCUTS_STATUS_TTL_MS = 10 * 60_000;

function parseOptionalPositiveNum(raw, fallback) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : fallback;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

export function actionError(status, message, code = 'bad_request') {
  return Object.assign(new Error(message), { httpStatus: status, code });
}

function computeEtag(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

export function createSidecarController({
  pluginRoot,
  cnCore = null,
  cdpLauncher = null,
  desktopInstaller = null,
  llmTranslation = defaultLlmTranslation,
  contextMonitorService = null,
  quotaUsageService = null,
  selfUpdater = null,
  titleCoordinator = null,
  getCdpInjector = () => null,
  getLsConfigFn = getLsConfigFromEnv,
  callRpcFn = callLocalLsRpc,
  scanBrainCacheFn = scanBrainCache,
  cleanBrainCacheFn = cleanBrainCache,
  exportConversationFn = exportConversationToFile,
  predictNextPromptFn = predictNextPrompt,
  lookupSavedPredictionFn = lookupSavedPrediction,
  dismissPromptPredictionFn = dismissPromptPrediction,
  invalidatePromptPredictionsFn = invalidatePromptPredictions,
  listPromptPresetsFn = listPromptPresets,
  savePromptPresetFn = savePromptPreset,
  deletePromptPresetFn = deletePromptPreset,
  markPromptPresetUsedFn = markPromptPresetUsed,
} = {}) {
  let desktopStatusCache = { at: 0, value: null };
  let cnStatusCache = { at: 0, value: null };
  let shortcutsStatusCache = { at: 0, value: null };
  let shortcutsRefreshInFlight = null;
  let promptPredictEnabledCache = { at: 0, value: null };
  let shortcutAutoHealAttempted = false;

  function isPromptPredictEnabled() {
    const now = Date.now();
    if (promptPredictEnabledCache.value !== null && now - promptPredictEnabledCache.at < 1000) {
      return promptPredictEnabledCache.value;
    }
    const cur = cnCore?.readState?.();
    const enabled = cur ? cur.enablePromptPredict !== false : false;
    promptPredictEnabledCache = { at: now, value: enabled };
    return enabled;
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
      shortcutsStatusCache = { at: now, value: val };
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
        shortcutsStatusCache = { at: Date.now(), value: val };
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

  async function listCnTranslationModels() {
    const { addr, csrf } = getLsConfigFn();
    if (!addr) {
      return {
        models: llmTranslation.BUILTIN_FAST_TRANSLATE_MODELS.map((b) => ({
          id: b.model,
          label: b.label,
          group: 'fast',
        })),
      };
    }
    return await llmTranslation.listAvailableTranslationModels({
      endpointKey: `${addr}:${csrf}`,
      lsRpcFn: (method, body) =>
        callRpcFn(addr, csrf, method, body, {
          timeoutMs: 2500,
          connectHeader: true,
        }),
    });
  }

  async function buildStateResponse(clientEtag = '', { force = false } = {}) {
    titleCoordinator?.ensureInitialMetaRefresh?.();
    const cnToolkit = getCachedCnStatus({ force });
    const cdpInjector = getCdpInjector?.() || null;
    // 直接从 cnToolkit 推导 desktop 摘要，避免每次 /api/state 轮询重复解压读取 app.asar
    const desktopSummary = {
      platform: cnToolkit?.platform || process.platform,
      supportedAutoRestart: cnToolkit?.supportedAutoRestart ?? process.platform === 'win32',
      hasSystemNode: Boolean(cnToolkit?.hasSystemNode),
      nodeExecutable: cnToolkit?.nodeExecutable || '',
      installDir: cnToolkit?.installDir || '',
      resourcesDir: cnToolkit?.resourcesDir || '',
      asarPath: cnToolkit?.asarPath || '',
      writable: Boolean(cnToolkit?.writable),
      detectError: cnToolkit?.detectError || '',
      clientVersion: cnToolkit?.clientVersion || '',
      installed: Boolean(!cnToolkit?.detectError && cnToolkit?.hasKupadeskDesktop),
      hasCnToolkit: Boolean(cnToolkit?.hasCn),
      hasContextMonitor: Boolean(cnToolkit?.hasContextMonitor),
      hasFileReveal: Boolean(cnToolkit?.hasFileReveal),
    };
    const core = {
      pluginVersion: getPluginVersion(pluginRoot),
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
      shortcuts: await getCachedShortcutsStatusAsync({ force, allowStale: !force }),
      desktop: desktopSummary,
      cnToolkit,
      cnTitleStats: titleCoordinator
        ? titleCoordinator.getStats()
        : { pendingEnglishCount: 0, translating: false, metaReady: false },
      release: selfUpdater ? selfUpdater.getSnapshot() : { currentVersion: getPluginVersion(pluginRoot) },
    };
    const etag = computeEtag(core);
    if (clientEtag && clientEtag === etag) {
      return { unchanged: true, etag };
    }
    return { ...core, etag };
  }

  function autoHealShortcutsOnCdpConnect() {
    if (shortcutAutoHealAttempted || !cdpLauncher || process.platform === 'darwin') return;
    shortcutAutoHealAttempted = true;
    void refreshShortcutsAsync()
      .then((st) => {
        if (st && st.supported && st.exeExists && (!st.officialConfigured || !st.dedicatedConfigured)) {
          cdpLauncher.configureShortcuts({ createDedicated: true });
          shortcutsStatusCache = { at: 0, value: null };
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
        return await buildStateResponse(etag, { force });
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
        return await llmTranslation.translateBatchToZhCN(data?.texts);
      }
      case 'thought.translateModel': {
        const { addr, csrf } = getLsConfigFn();
        if (!addr) {
          throw actionError(503, '尚未连接到 Antigravity 语言服务', 'ls_unavailable');
        }
        return await llmTranslation.translateBatchViaModel(data?.texts, {
          endpointKey: `${addr}:${csrf}`,
          lsRpcFn: (method, body) =>
            callRpcFn(addr, csrf, method, body, {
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
      case 'prompt.predict.lookup': {
        if (!isPromptPredictEnabled()) {
          return { hit: false, state: '', suggestion: '', disabled: true };
        }
        return lookupSavedPredictionFn(data || {}, { isEnabledFn: isPromptPredictEnabled });
      }
      case 'prompt.predict.dismiss': {
        if (!isPromptPredictEnabled()) {
          return { ok: false, disabled: true };
        }
        return dismissPromptPredictionFn(data || {}, { isEnabledFn: isPromptPredictEnabled });
      }
      case 'prompt.predict': {
        if (!isPromptPredictEnabled()) {
          return { suggestion: '', disabled: true };
        }
        const { addr, csrf } = getLsConfigFn();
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
        return await predictNextPromptFn(data || {}, {
          isEnabledFn: isPromptPredictEnabled,
          accountConfigs,
          lsRpcFn: (method, body, rpcOpts) =>
            callRpcFn(addr, csrf, method, body, {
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
          shortcuts: await getCachedShortcutsStatusAsync({ force: true }),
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
          promptPredictEnabledCache = {
            at: Date.now(),
            value: cnStatus?.state ? cnStatus.state.enablePromptPredict !== false : null,
          };

          if (cnStatus?.state?.enablePromptPredict === false) {
            invalidatePromptPredictionsFn();
          }

          const bundleKeyChanged = CDP_BUNDLE_SETTING_KEYS.some(
            (k) => Object.prototype.hasOwnProperty.call(data || {}, k) && cnStatus?.state?.[k] !== prevState?.[k]
          );
          let needsReload = false;
          let syncWarning = '';
          if (bundleKeyChanged && cdpInjector) {
            const cnTurnedOff = prevState?.enableCn !== false && cnStatus?.state?.enableCn === false;
            const brandChanged = prevState?.brandTitle !== cnStatus?.state?.brandTitle;
            needsReload = Boolean(
              (cnTurnedOff || brandChanged) && !data?.reloadPages && cdpInjector.getStatus().connected
            );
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
          promptPredictEnabledCache = { at: 0, value: null };
          return res;
        } catch (err) {
          throw actionError(400, err?.message || '调度中文增强操作失败', 'cn_action_failed');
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
        return scanBrainCacheFn({
          activeConvIds: titleCoordinator?.getRunningSet?.() || new Set(),
          minAgeHours,
        });
      }
      case 'brain.clean': {
        const { addr, csrf } = getLsConfigFn();
        if (addr && titleCoordinator) {
          await titleCoordinator.fetchFreshSummaries(addr, csrf, 2000, { includeConversationList: false }).catch(() => null);
        }
        const minAgeHours = parseOptionalPositiveNum(data?.minAgeHours, 24);
        const categories = Array.isArray(data?.categories) ? data.categories : undefined;
        try {
          return cleanBrainCacheFn({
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
      case 'release.apply': {
        if (!selfUpdater) {
          throw actionError(500, '更新服务未就绪', 'release_unavailable');
        }
        try {
          const applyResult = await selfUpdater.applyUpdate();
          if (cdpInjector && typeof cdpInjector.invalidateBundleCache === 'function') {
            cdpInjector.invalidateBundleCache();
          }
          cnStatusCache = { at: 0, value: null };
          desktopStatusCache = { at: 0, value: null };
          promptPredictEnabledCache = { at: 0, value: null };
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
    getCachedCnStatus,
    getCachedDesktopStatus,
    getCachedShortcutsStatus,
    buildStateResponse,
    handlePanelAction,
    autoHealShortcutsOnCdpConnect,
  };
}

/**
 * Kupa CN Toolkit Sidecar Backend Entrypoint (`sidecars/prompt_panel/main.mjs`).
 *
 * Thin `sidecar_sdk` HTTP adapter & process lifecycle coordinator wiring:
 * - `./controller.mjs` (all 28 panel/bridge actions & status caches)
 * - `./title-coordinator.mjs` (trajectory cache & sidebar title translation)
 * - `./bridge-server.mjs` (authenticated loopback `/bridge` HTTP server)
 * - `./ls-watchdog.mjs` (parent process & LS TCP watchdog)
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { createCdpInjector } from '../../lib/cdp-injector.mjs';
import { parseLsEndpoint } from '../../lib/ls-rpc.mjs';
import { createQuotaUsageService } from '../../lib/quota-usage.mjs';
import { createSelfUpdater } from '../../lib/self-updater.mjs';
import { createLoopbackBridgeServer } from './bridge-server.mjs';
import { createSidecarController } from './controller.mjs';
import { startParentLsWatchdog } from './ls-watchdog.mjs';
import { createSyncCoordinator } from './sync-coordinator.mjs';
import { createTitleCoordinator } from './title-coordinator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const {
  getPluginVersion,
  getPluginDataDir: getDataDir,
  getCnDataDir,
  getLsConfigFromEnv,
} = require('../../lib/runtime-config.cjs');
const { syncAllStaticRules } = require('../../lib/rule-templates.cjs');

const AUTO_TITLE_INIT_DELAY_MS = 10_000;
const AUTO_TITLE_POLL_MS = 45_000;
const LOCAL_MT_PREWARM_DELAY_MS = 4_000;
const RELEASE_CHECK_INIT_DELAY_MS = 20_000;
const RELEASE_CHECK_POLL_MS = 6 * 60 * 60 * 1000;

function optionalRequire(spec) {
  try {
    return require(spec);
  } catch {
    return null;
  }
}

const cnCore = optionalRequire('../../lib/cn-core.cjs');
const cdpLauncher = optionalRequire('../../lib/cdp-launcher.cjs');
const llmTranslation = optionalRequire('../../lib/llm-translation.cjs');
const ctxMonitorMod = optionalRequire('../../lib/context-monitor.js');

function resolveSidecarLsEndpoint() {
  const { addr: rawAddr, csrf } = getLsConfigFromEnv();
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
  getLsConfigFn: () => getLsConfigFromEnv(),
  getDataDirFn: () => getDataDir(),
});

function syncStaticRuleFilesFromState() {
  if (!cnCore) return;
  syncAllStaticRules(cnCore.readState());
}

const selfUpdater = createSelfUpdater({
  pluginRoot: PLUGIN_ROOT,
  runningVersion: getPluginVersion(PLUGIN_ROOT),
  syncRulesFn: syncStaticRuleFilesFromState,
});

try { syncStaticRuleFilesFromState(); } catch {}

let shutdownCompleted = false;
let cdpInjector = null;
let controller = null;
let autoHealTimer = null;

const titleCoordinator = createTitleCoordinator({
  getLsConfigFn: () => getLsConfigFromEnv(),
  getCnStateFn: () => cnCore?.readState?.() || null,
  isShutdownFn: () => shutdownCompleted,
});

const syncCoordinator = createSyncCoordinator({
  getDataDirFn: () => getCnDataDir(),
  onKupaStateUpdated: () => { try { controller?.clearCnStatusCache?.(); syncStaticRuleFilesFromState(); } catch {} },
});

controller = createSidecarController({
  pluginRoot: PLUGIN_ROOT,
  cnCore,
  cdpLauncher,
  contextMonitorService,
  quotaUsageService,
  selfUpdater,
  titleCoordinator,
  syncCoordinator,
  getCdpInjector: () => cdpInjector,
});

cdpInjector = createCdpInjector({
  pluginRoot: PLUGIN_ROOT,
  getState: () => controller?.getCachedCnState?.() || cnCore?.readState?.() || {},
  onConnected: () => {
    if (shutdownCompleted || autoHealTimer) return;
    autoHealTimer = setTimeout(() => {
      autoHealTimer = null;
      if (!shutdownCompleted) void controller.autoHealShortcutsOnCdpConnect();
    }, 1500);
    autoHealTimer.unref?.();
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
      const data = await controller.handlePanelAction(action, payload || {});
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

const bridgeServer = createLoopbackBridgeServer({
  getDataDirFn: () => getDataDir(),
  onAction: (action, data) => controller.handlePanelAction(action, data),
});
void bridgeServer.start().catch(() => {});

let autoTitleInitTimer = null;
let autoTitleTimer = null;
let localMtPrewarmTimer = null;
let releaseCheckInitTimer = null;
let releaseCheckTimer = null;
let stopWatchdog = null;

function shutdown() {
  if (shutdownCompleted) return;
  shutdownCompleted = true;
  if (autoHealTimer) { clearTimeout(autoHealTimer); autoHealTimer = null; }
  if (autoTitleInitTimer) { clearTimeout(autoTitleInitTimer); autoTitleInitTimer = null; }
  if (autoTitleTimer) { clearInterval(autoTitleTimer); autoTitleTimer = null; }
  if (localMtPrewarmTimer) { clearTimeout(localMtPrewarmTimer); localMtPrewarmTimer = null; }
  if (releaseCheckInitTimer) { clearTimeout(releaseCheckInitTimer); releaseCheckInitTimer = null; }
  if (releaseCheckTimer) { clearInterval(releaseCheckTimer); releaseCheckTimer = null; }
  if (stopWatchdog) { stopWatchdog(); stopWatchdog = null; }
  try { cdpInjector?.stop(); } catch {}
  try { syncCoordinator.stop(); } catch {}
  try { llmTranslation?.stopAgyTranslator?.(); } catch {}
  try { llmTranslation?.stopLocalMtWorker?.(); } catch {}
  bridgeServer.stop();
}

let shutdownPromise = null;
function gracefulExit(reason) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = Promise.resolve(syncCoordinator.flushBeforeShutdown({ timeoutMs: 3500, reason }))
    .catch(() => {})
    .finally(() => { shutdown(); process.exit(0); });
  return shutdownPromise;
}

process.on('exit', () => shutdown());
process.on('SIGINT', () => void gracefulExit('SIGINT'));
process.on('SIGTERM', () => void gracefulExit('SIGTERM'));

// ---------------------------------------------------------------------------
// Sidecar Web UI & HTTP API
// ---------------------------------------------------------------------------
const app = new SidecarApp();

function jsonError(status, message, code = 'bad_request') {
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    contentType: 'application/json; charset=utf-8',
  });
}

function registerApiAction(pathName, actionName, method = 'POST') {
  app.api(
    pathName,
    async (data) => {
      try {
        return await controller.handlePanelAction(actionName, data);
      } catch (err) {
        return jsonError(err?.httpStatus || 400, err?.message || '操作失败', err?.code || 'bad_request');
      }
    },
    method
  );
}

const staticAssetCache = new Map();
let cachedIndexHtml = { key: '', html: '' };

function readCachedStaticAsset(filePath) {
  try {
    const st = statSync(filePath);
    const prev = staticAssetCache.get(filePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return prev;
    }
    const content = readFileSync(filePath, 'utf-8');
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 8);
    const entry = { mtimeMs: st.mtimeMs, size: st.size, content, hash };
    staticAssetCache.set(filePath, entry);
    return entry;
  } catch {
    return { mtimeMs: -1, size: 0, content: '', hash: '0' };
  }
}

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
  Pragma: 'no-cache',
};
const IMMUTABLE_ASSET_HEADERS = {
  'Cache-Control': 'public, max-age=31536000, immutable',
};

app.page('/', () => {
  const cssAsset = readCachedStaticAsset(join(__dirname, 'styles.css'));
  const jsAsset = readCachedStaticAsset(join(__dirname, 'app.js'));
  const htmlAsset = readCachedStaticAsset(join(__dirname, 'index.html'));
  const key = `${htmlAsset.hash}:${cssAsset.hash}:${jsAsset.hash}`;
  if (cachedIndexHtml.key !== key) {
    cachedIndexHtml = {
      key,
      html: htmlAsset.content
        .replace('href="/styles.css"', `href="/styles.css?v=${cssAsset.hash}"`)
        .replace('src="/app.js"', `src="/app.js?v=${jsAsset.hash}"`),
    };
  }
  return new Response(cachedIndexHtml.html, {
    contentType: 'text/html; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  });
});

app.api('/styles.css', (data) => new Response(readCachedStaticAsset(join(__dirname, 'styles.css')).content, {
  contentType: 'text/css; charset=utf-8',
  headers: data?.v ? IMMUTABLE_ASSET_HEADERS : NO_CACHE_HEADERS,
}), 'GET');

app.api('/app.js', (data) => new Response(readCachedStaticAsset(join(__dirname, 'app.js')).content, {
  contentType: 'application/javascript; charset=utf-8',
  headers: data?.v ? IMMUTABLE_ASSET_HEADERS : NO_CACHE_HEADERS,
}), 'GET');

const API_ROUTES = [
  ['/api/state', 'state', 'GET'],
  ['/api/cdp/status', 'cdp.status', 'GET'],
  ['/api/cdp/configure-shortcuts', 'cdp.configureShortcuts', 'POST'],
  ['/api/cdp/restore-shortcuts', 'cdp.restoreShortcuts', 'POST'],
  ['/api/cdp/restart', 'cdp.restart', 'POST'],
  ['/api/cdp/reinject', 'cdp.reinject', 'POST'],
  ['/api/cn/status', 'cn.status', 'GET'],
  ['/api/cn/settings', 'cn.settings', 'POST'],
  ['/api/cn/scan-history-titles', 'cn.scanHistoryTitles', 'POST'],
  ['/api/cn/translate-history-titles', 'cn.translateHistoryTitles', 'POST'],
  ['/api/translate/models', 'translate.models', 'POST'],
  ['/api/translate/local', 'translate.local', 'POST'],
  ['/api/translate/test', 'translate.test', 'POST'],
  ['/api/quota/status', 'quota.status', 'GET'],
  ['/api/usage/stats', 'usage.stats', 'GET'],
  ['/api/brain/scan', 'brain.scan', 'GET'],
  ['/api/brain/clean', 'brain.clean', 'POST'],
  ['/api/export/markdown', 'export.markdown', 'POST'],
  ['/api/file/reveal', 'file.reveal', 'POST'],
  ['/api/release/check', 'release.check', 'POST'],
  ['/api/release/apply', 'release.apply', 'POST'],
  ['/api/sync/action', 'sync.action', 'POST'],
];
for (const [route, actionName, method] of API_ROUTES) {
  registerApiAction(route, actionName, method);
}

if (cdpInjector) cdpInjector.start();
syncCoordinator.startIfEnabled();

autoTitleInitTimer = setTimeout(() => {
  autoTitleInitTimer = null;
  void titleCoordinator.autoTranslateRecentTitles();
}, AUTO_TITLE_INIT_DELAY_MS);
autoTitleInitTimer.unref?.();

localMtPrewarmTimer = setTimeout(() => {
  localMtPrewarmTimer = null;
  if (shutdownCompleted || !llmTranslation || typeof llmTranslation.warmupLocalMt !== 'function') return;
  try {
    const st = cnCore?.readState?.();
    const usesLocal = st && (st.translateEngine === 'local' || st.titleTranslateEngine === 'local');
    if (usesLocal && llmTranslation.getLocalMtStatus?.().ready) {
      void llmTranslation.warmupLocalMt({ startSleeping: true }).catch(() => {});
    }
  } catch {}
}, LOCAL_MT_PREWARM_DELAY_MS);
localMtPrewarmTimer.unref?.();
autoTitleTimer = setInterval(() => {
  void titleCoordinator.autoTranslateRecentTitles();
}, AUTO_TITLE_POLL_MS);
autoTitleTimer.unref?.();

releaseCheckInitTimer = setTimeout(() => {
  releaseCheckInitTimer = null;
  void selfUpdater.checkForUpdate({ force: false });
}, RELEASE_CHECK_INIT_DELAY_MS);
releaseCheckInitTimer.unref?.();
releaseCheckTimer = setInterval(() => {
  void selfUpdater.checkForUpdate({ force: false });
}, RELEASE_CHECK_POLL_MS);
releaseCheckTimer.unref?.();

stopWatchdog = startParentLsWatchdog({
  getLsConfigFn: () => getLsConfigFromEnv(),
  isShutdownFn: () => shutdownCompleted,
  onOrphanExit: (reason) => void gracefulExit(reason || 'orphan'),
});

app.run();

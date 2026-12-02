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
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { createCdpInjector } from '../../lib/cdp-injector.mjs';
import { parseLsEndpoint } from '../../lib/ls-rpc.mjs';
import { flushPromptPredictStore } from '../../lib/prompt-predictor.mjs';
import { createQuotaUsageService } from '../../lib/quota-usage.mjs';
import { createSelfUpdater } from '../../lib/self-updater.mjs';
import { createLoopbackBridgeServer } from './bridge-server.mjs';
import { createSidecarController } from './controller.mjs';
import { startParentLsWatchdog } from './ls-watchdog.mjs';
import { createTitleCoordinator } from './title-coordinator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const {
  getPluginVersion,
  getPluginDataDir: getDataDir,
  getLsConfigFromEnv,
} = require('../../lib/runtime-config.cjs');
const { syncAllStaticRules } = require('../../lib/rule-templates.cjs');

const AUTO_TITLE_INIT_DELAY_MS = 10_000;
const AUTO_TITLE_POLL_MS = 45_000;
const RELEASE_CHECK_INIT_DELAY_MS = 20_000;
const RELEASE_CHECK_POLL_MS = 6 * 60 * 60 * 1000;

function optionalRequire(spec) {
  try {
    return require(spec);
  } catch {
    return null;
  }
}

const desktopInstaller = optionalRequire('../../desktop/install-desktop.cjs');
const cnCore = optionalRequire('../../lib/cn-core.cjs');
const cdpLauncher = optionalRequire('../../lib/cdp-launcher.cjs');
const ctxMonitorMod = optionalRequire('../../vendor/antigravity-desktop-cn/context_monitor.js');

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

try {
  syncStaticRuleFilesFromState();
} catch {
  // Ignore startup rule sync error.
}

let shutdownCompleted = false;
let cdpInjector = null;
let controller = null;

const titleCoordinator = createTitleCoordinator({
  getLsConfigFn: () => getLsConfigFromEnv(),
  getCnStateFn: ({ force = false } = {}) =>
    controller?.getCachedCnStatus({ force })?.state || cnCore?.readState?.() || null,
  isShutdownFn: () => shutdownCompleted,
});

controller = createSidecarController({
  pluginRoot: PLUGIN_ROOT,
  cnCore,
  cdpLauncher,
  desktopInstaller,
  contextMonitorService,
  quotaUsageService,
  selfUpdater,
  titleCoordinator,
  getCdpInjector: () => cdpInjector,
});

cdpInjector = createCdpInjector({
  pluginRoot: PLUGIN_ROOT,
  getState: () => cnCore?.readState?.() || {},
  onConnected: () => {
    setTimeout(() => controller.autoHealShortcutsOnCdpConnect(), 1500).unref?.();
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
let releaseCheckInitTimer = null;
let releaseCheckTimer = null;
let stopWatchdog = null;

function shutdown() {
  if (shutdownCompleted) return;
  shutdownCompleted = true;
  if (autoTitleInitTimer) { clearTimeout(autoTitleInitTimer); autoTitleInitTimer = null; }
  if (autoTitleTimer) { clearInterval(autoTitleTimer); autoTitleTimer = null; }
  if (releaseCheckInitTimer) { clearTimeout(releaseCheckInitTimer); releaseCheckInitTimer = null; }
  if (releaseCheckTimer) { clearInterval(releaseCheckTimer); releaseCheckTimer = null; }
  if (stopWatchdog) { stopWatchdog(); stopWatchdog = null; }
  if (cdpInjector) {
    try { cdpInjector.stop(); } catch {}
  }
  try { flushPromptPredictStore(); } catch {}
  bridgeServer.stop();
}

process.on('exit', () => shutdown());
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });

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

const API_ROUTES = [
  ['/api/state', 'state', 'GET'],
  ['/api/cdp/status', 'cdp.status', 'GET'],
  ['/api/cdp/configure-shortcuts', 'cdp.configureShortcuts', 'POST'],
  ['/api/cdp/restore-shortcuts', 'cdp.restoreShortcuts', 'POST'],
  ['/api/cdp/restart', 'cdp.restart', 'POST'],
  ['/api/cdp/reinject', 'cdp.reinject', 'POST'],
  ['/api/desktop/status', 'desktop.status', 'GET'],
  ['/api/cn/status', 'cn.status', 'GET'],
  ['/api/cn/models', 'cn.models', 'GET'],
  ['/api/cn/settings', 'cn.settings', 'POST'],
  ['/api/cn/action', 'cn.action', 'POST'],
  ['/api/cn/scan-history-titles', 'cn.scanHistoryTitles', 'POST'],
  ['/api/cn/translate-history-titles', 'cn.translateHistoryTitles', 'POST'],
  ['/api/quota/status', 'quota.status', 'GET'],
  ['/api/usage/stats', 'usage.stats', 'GET'],
  ['/api/brain/scan', 'brain.scan', 'GET'],
  ['/api/brain/clean', 'brain.clean', 'POST'],
  ['/api/export/markdown', 'export.markdown', 'POST'],
  ['/api/file/reveal', 'file.reveal', 'POST'],
  ['/api/release/check', 'release.check', 'POST'],
  ['/api/release/apply', 'release.apply', 'POST'],
];
for (const [route, actionName, method] of API_ROUTES) {
  registerApiAction(route, actionName, method);
}

app.api('/api/desktop/action', async (data) => {
  const op = String(data?.action || '').trim();
  const mapped = op === 'install' ? 'desktop.install' : op === 'uninstall' ? 'desktop.uninstall' : '';
  if (!mapped) {
    return jsonError(400, '不支持的桌面挂载操作', 'invalid_desktop_action');
  }
  try {
    return await controller.handlePanelAction(mapped, data);
  } catch (err) {
    return jsonError(err?.httpStatus || 400, err?.message || '操作失败', err?.code || 'bad_request');
  }
}, 'POST');

if (cdpInjector) {
  cdpInjector.start();
}

autoTitleInitTimer = setTimeout(() => {
  autoTitleInitTimer = null;
  void titleCoordinator.autoTranslateRecentTitles();
}, AUTO_TITLE_INIT_DELAY_MS);
autoTitleInitTimer.unref?.();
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
  onOrphanExit: () => {
    shutdown();
    process.exit(0);
  },
});

app.run();

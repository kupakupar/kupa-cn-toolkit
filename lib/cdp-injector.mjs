/**
 * Kupa CN Toolkit — Zero-app.asar CDP Runtime Injector.
 *
 * Connects to Antigravity's sanctioned `--remote-debugging-port=0` loopback endpoint
 * (discovered via AGY_BROWSER_ACTIVE_PORT_FILE or DevToolsActivePort) using Node 24's
 * built-in WebSocket, attaches to local Hub pages, installs a bidirectional
 * Runtime.addBinding bridge, and dynamically injects:
 *   1. Chinese UI localization (localization_engine.js)
 *   2. Context window monitor (context_monitor.js renderer)
 *   3. Right-click "打开存放位置 / 复制完整路径" (cdp-file-reveal.js)
 *   4. Pure Logo topbar button + floating control panel + thought auto-translator
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const LOCAL_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const EXCLUDED_URL_RE = /^(?:devtools:|chrome-extension:|chrome:|edge:|about:|plugin:|data:|blob:)|\/sidecar\//i;
const DEFAULT_DISCOVER_INTERVAL_MS = 5000;
const MAX_BACKOFF_MS = 15_000;
const CDP_CMD_TIMEOUT_MS = 12_000;

export function encodeJsLiteral(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/<\/script/gi, '<\\/script');
}

export function getCandidateActivePortFiles(overrideFile = '') {
  const out = [];
  const pushUnique = (p) => {
    const trimmed = String(p || '').trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };

  if (overrideFile) {
    pushUnique(overrideFile);
    return out;
  }

  pushUnique(process.env.AGY_BROWSER_ACTIVE_PORT_FILE);

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    pushUnique(join(appData, 'Antigravity', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    pushUnique(join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  } else {
    const cfg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    pushUnique(join(cfg, 'Antigravity', 'DevToolsActivePort'));
  }
  return out;
}

export function parseDevToolsActivePort(rawText) {
  const lines = String(rawText || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const port = Number.parseInt(lines[0], 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const rawPath = lines[1] || '/devtools/browser';
  const wsPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return {
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
  };
}

export async function discoverCdpEndpoint({ activePortFileOverride = '', customPort = 0 } = {}) {
  const candidates = getCandidateActivePortFiles(activePortFileOverride);
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const content = readFileSync(filePath, 'utf8');
      const parsed = parseDevToolsActivePort(content);
      if (parsed) {
        return {
          ...parsed,
          activePortFile: filePath,
          portSource:
            filePath === String(process.env.AGY_BROWSER_ACTIVE_PORT_FILE || '').trim()
              ? 'env'
              : 'DevToolsActivePort',
        };
      }
    } catch {
      // Ignore unreadable or transient port file.
    }
  }

  const explicitPort = Number(customPort || process.env.KUPA_CDP_PORT || 0);
  if (Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535 && typeof fetch === 'function') {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 1500) : null;
    try {
      const res = await fetch(`http://127.0.0.1:${explicitPort}/json/version`, {
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (res.ok) {
        const info = await res.json();
        const wsUrl = String(info?.webSocketDebuggerUrl || '').trim();
        if (wsUrl.startsWith('ws://127.0.0.1:') || wsUrl.startsWith('ws://localhost:')) {
          return {
            port: explicitPort,
            wsPath: new URL(wsUrl).pathname,
            wsUrl,
            activePortFile: '',
            portSource: 'customPort',
          };
        }
      }
    } catch {
      // Custom port unreachable.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return null;
}

export function isEligibleCdpTarget(targetInfo) {
  if (!targetInfo || typeof targetInfo !== 'object') return false;
  if (targetInfo.type !== 'page') return false;
  const url = String(targetInfo.url || '').trim();
  const title = String(targetInfo.title || '').trim();
  if (!url || !LOCAL_ORIGIN_RE.test(url)) return false;
  if (EXCLUDED_URL_RE.test(url)) return false;
  if (title === 'Kupa CN Toolkit') return false;
  return true;
}

function buildCdpBridgeShimSource({ logoDataUrl = '', features = {}, bridgeToken = '' } = {}) {
  const initialFeatures = {
    cn: features.cn !== false,
    contextMonitor: features.contextMonitor !== false,
    quotaBadge: features.quotaBadge !== false,
    processFold: features.processFold !== false,
    fileReveal: features.fileReveal !== false,
    topbarWidget: features.topbarWidget !== false,
    promptPredict: features.promptPredict !== false,
    taskNotify: features.taskNotify !== false,
  };
  return `(() => {
  'use strict';
  if (typeof window === 'undefined') return;
  if (typeof document !== 'undefined' && document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded) {
    return;
  }
  const __kupaBridgeToken = ${encodeJsLiteral(String(bridgeToken || ''))};
  window.__kupaCdpMode = true;
  window.__kupadeskPanelEmbedded = true;
  window.__kupadeskLogoDataUrl = ${encodeJsLiteral(String(logoDataUrl || ''))};
  window.__kupaFeatures = Object.assign({}, window.__kupaFeatures || {}, ${encodeJsLiteral(initialFeatures)});

  if (!window.__kupaFeatureListeners) {
    window.__kupaFeatureListeners = new Set();
  }
  window.__kupaOnFeaturesChange = (fn) => {
    if (typeof fn !== 'function') return () => {};
    window.__kupaFeatureListeners.add(fn);
    return () => window.__kupaFeatureListeners.delete(fn);
  };
  window.__kupaSetFeatures = (next) => {
    const merged = Object.assign({}, window.__kupaFeatures || {}, next || {});
    window.__kupaFeatures = merged;
    if (merged.cn === false && typeof window.__agCnLocalizationDestroy === 'function') {
      try { window.__agCnLocalizationDestroy(); } catch (_e) {}
      window.__kupaCdpCnInstalled = '';
    }
    if (merged.contextMonitor === false && typeof window.__agCtxMonitorDestroy === 'function') {
      try { window.__agCtxMonitorDestroy(); } catch (_e) {}
    }
    if (merged.promptPredict === false && typeof window.__agPromptPredictDestroy === 'function') {
      try { window.__agPromptPredictDestroy(); } catch (_e) {}
    }
    if (merged.taskNotify === false && typeof window.__agTaskNotifyDestroy === 'function') {
      try { window.__agTaskNotifyDestroy(); } catch (_e) {}
    }
    if (merged.quotaBadge === false && typeof window.__agQuotaBadgeDestroy === 'function') {
      try { window.__agQuotaBadgeDestroy(); } catch (_e) {}
    }
    if (merged.processFold === false && typeof window.__agProcessFoldDestroy === 'function') {
      try { window.__agProcessFoldDestroy(); } catch (_e) {}
    }
    if (merged.fileReveal === false && typeof window.__agFileRevealDestroy === 'function') {
      try { window.__agFileRevealDestroy(); } catch (_e) {}
    }
    for (const fn of Array.from(window.__kupaFeatureListeners || [])) {
      try { fn(merged); } catch (_e) {}
    }
  };

  if (typeof window.__kupaCdpUpdateToken === 'function' && __kupaBridgeToken) {
    window.__kupaCdpUpdateToken(__kupaBridgeToken);
  }

  if (window.__kupaCdpBridgeInstalled) return;
  window.__kupaCdpBridgeInstalled = true;

  let activeToken = __kupaBridgeToken;
  window.__kupaCdpUpdateToken = (nextTok) => {
    if (typeof nextTok === 'string' && nextTok) activeToken = nextTok;
  };

  let nextReqId = 1;
  const pending = new Map();

  window.__kupaCdpRecv = (id, response) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(response);
  };

  function cdpInvoke(action, payload) {
    return new Promise((resolve) => {
      if (typeof window.__kupaCdpSend !== 'function') {
        resolve({ ok: false, offline: true, error: 'CDP 通道未就绪', code: 'cdp_binding_missing' });
        return;
      }
      const id = 'kupa_cdp_' + (nextReqId++);
      const reqTimeoutMs = action === 'release.apply' ? 65000 : 45000;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'CDP 桥接请求超时', code: 'cdp_timeout' });
      }, reqTimeoutMs);
      pending.set(id, { resolve, timer });
      try {
        window.__kupaCdpSend(JSON.stringify({ id, token: activeToken, action: String(action || ''), payload: payload || {} }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, error: (err && err.message) || 'CDP 桥接发送失败', code: 'cdp_send_error' });
      }
    });
  }

  window.__kupadeskDesktopBridge = {
    invoke: (action, payload) => cdpInvoke(action, payload),
  };

  window.__agCtxBridge = {
    getMetrics: (conversationId, force) =>
      cdpInvoke('ctx.metrics', { conversationId, force: Boolean(force) }).then((res) => {
        if (res && res.ok && res.data && typeof res.data === 'object') return res.data;
        return {
          status: 'offline',
          running: false,
          conversationId: null,
          context: null,
          cache: null,
          speed: null,
          breakdown: null,
        };
      }),
  };
})();`;
}

export function createCdpBundleBuilder({ pluginRoot = DEFAULT_PLUGIN_ROOT } = {}) {
  const root = resolve(pluginRoot);
  const locCache = new Map(); // brandTitle -> source
  let cachedStaticParts = null;

  function getLocalizationSource(brandTitle = 'english') {
    const mode = brandTitle === 'hidden' ? 'hidden' : 'english';
    if (locCache.has(mode)) return locCache.get(mode);
    const locMod = require(join(root, 'vendor', 'antigravity-desktop-cn', 'localization_engine.js'));
    if (typeof locMod?.generateJs !== 'function') {
      throw new Error('localization_engine.js 未导出 generateJs');
    }
    const raw = locMod.generateJs(mode);
    const sig = createHash('sha1').update(`${mode}\n${raw}`).digest('hex').slice(0, 12);
    const wrapped = `(() => {
  if (typeof window === 'undefined' || window.__kupaCdpCnInstalled === ${encodeJsLiteral(sig)}) return;
  if (!window.electronNative) return;
  if (typeof document !== 'undefined' && document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded) return;
  if (typeof window.__agCnLocalizationDestroy === 'function') {
    try { window.__agCnLocalizationDestroy(); } catch (_e) {}
  }
  window.__kupaCdpCnInstalled = ${encodeJsLiteral(sig)};
  const runLoc = () => {\n${raw}\n  };
  let bodyWaitTries = 0;
  const waitForBodyAndRun = () => {
    if (typeof document !== 'undefined' && document.body) {
      runLoc();
      return;
    }
    if (bodyWaitTries++ < 200) {
      setTimeout(waitForBodyAndRun, 25);
    }
  };
  if (typeof document !== 'undefined' && (document.readyState === 'loading' || !document.body)) {
    document.addEventListener('DOMContentLoaded', waitForBodyAndRun, { once: true });
    if (document.readyState !== 'loading') waitForBodyAndRun();
  } else {
    runLoc();
  }
})();`;
    locCache.set(mode, wrapped);
    return wrapped;
  }

  function getStaticParts() {
    if (cachedStaticParts) return cachedStaticParts;
    const mainHost = require(join(root, 'desktop', 'main-host.cjs'));
    const ctxMod = require(join(root, 'vendor', 'antigravity-desktop-cn', 'context_monitor.js'));
    const logoDataUrl = typeof mainHost.readLogoDataUrl === 'function' ? mainHost.readLogoDataUrl() : '';
    const panelAppJs = readFileSync(join(root, 'sidecars', 'prompt_panel', 'app.js'), 'utf8');
    const rendererWidgetJs = readFileSync(join(root, 'desktop', 'renderer-widget.js'), 'utf8');
    const fileRevealJs = readFileSync(join(root, 'lib', 'cdp-file-reveal.js'), 'utf8');
    const promptPredictPath = join(root, 'lib', 'cdp-prompt-predict.js');
    const promptPredictJs = existsSync(promptPredictPath) ? readFileSync(promptPredictPath, 'utf8') : '';
    const taskNotifyPath = join(root, 'lib', 'cdp-task-notify.js');
    const taskNotifyJs = existsSync(taskNotifyPath) ? readFileSync(taskNotifyPath, 'utf8') : '';
    const quotaBadgePath = join(root, 'lib', 'cdp-quota-badge.js');
    const quotaBadgeJs = existsSync(quotaBadgePath) ? readFileSync(quotaBadgePath, 'utf8') : '';
    const processFoldPath = join(root, 'lib', 'cdp-process-fold.js');
    const processFoldJs = existsSync(processFoldPath) ? readFileSync(processFoldPath, 'utf8') : '';
    const ctxRendererJs = typeof ctxMod?.RENDERER_INJECT_SOURCE === 'string' ? ctxMod.RENDERER_INJECT_SOURCE : '';
    cachedStaticParts = {
      logoDataUrl,
      panelAppJs,
      rendererWidgetJs,
      fileRevealJs,
      promptPredictJs,
      taskNotifyJs,
      quotaBadgeJs,
      processFoldJs,
      ctxRendererJs,
    };
    return cachedStaticParts;
  }

  function buildBundle(state = {}, { bridgeToken = '' } = {}) {
    const parts = getStaticParts();
    const enableCn = state.enableCn !== false;
    const enableContextMonitor = state.enableContextMonitor !== false;
    const enableQuotaBadge = state.enableQuotaBadge !== false;
    const enableProcessFold = state.enableProcessFold !== false;
    const enableFileReveal = state.enableFileReveal !== false;
    const enableTopbarWidget = state.enableTopbarWidget !== false;
    const enablePromptPredict = state.enablePromptPredict !== false;
    const enableTaskNotify = state.enableTaskNotify !== false;
    const brandTitle = state.brandTitle === 'hidden' ? 'hidden' : 'english';

    const features = {
      cn: enableCn,
      contextMonitor: enableContextMonitor,
      quotaBadge: enableQuotaBadge,
      processFold: enableProcessFold,
      fileReveal: enableFileReveal,
      topbarWidget: enableTopbarWidget,
      promptPredict: enablePromptPredict,
      taskNotify: enableTaskNotify,
    };

    const wrapModule = (name, code) =>
      `try {\n${code}\n} catch (__kupaModErr) {\n  __kupaBundleErrors.push(${encodeJsLiteral(name)} + ': ' + ((__kupaModErr && __kupaModErr.message) || String(__kupaModErr)));\n}`;

    const sections = [
      '/* Kupa CN Toolkit CDP Runtime Bundle */',
      '(() => {',
      '  const __kupaBundleErrors = [];',
      `  if (typeof window === 'undefined' || !window.electronNative || (typeof document !== 'undefined' && document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded)) {`,
      '    return { ok: false, skipped: true, errors: [] };',
      '  }',
      wrapModule('bridge', buildCdpBridgeShimSource({ logoDataUrl: parts.logoDataUrl, features, bridgeToken })),
    ];

    if (enableCn) {
      sections.push(wrapModule('cn', getLocalizationSource(brandTitle)));
    }
    if (enableContextMonitor && parts.ctxRendererJs) {
      sections.push(wrapModule('contextMonitor', parts.ctxRendererJs));
    }
    if (enableFileReveal && parts.fileRevealJs) {
      sections.push(wrapModule('fileReveal', parts.fileRevealJs));
    }
    if (enablePromptPredict && parts.promptPredictJs) {
      sections.push(wrapModule('promptPredict', parts.promptPredictJs));
    }
    if (enableTaskNotify && parts.taskNotifyJs) {
      sections.push(wrapModule('taskNotify', parts.taskNotifyJs));
    }
    if (enableQuotaBadge && parts.quotaBadgeJs) {
      sections.push(wrapModule('quotaBadge', parts.quotaBadgeJs));
    }
    if (enableProcessFold && parts.processFoldJs) {
      sections.push(wrapModule('processFold', parts.processFoldJs));
    }
    // 始终注入悬浮窗与思考译中逻辑，具体顶部图标显隐由 __kupaFeatures.topbarWidget 实时热控制
    sections.push(wrapModule('panelApp', parts.panelAppJs));
    sections.push(wrapModule('rendererWidget', parts.rendererWidgetJs));

    sections.push('  window.__kupaLastInjectRes = { ok: __kupaBundleErrors.length === 0, skipped: false, errors: __kupaBundleErrors };');
    sections.push('  return window.__kupaLastInjectRes;');
    sections.push('})();');

    return {
      source: sections.join('\n;\n'),
      features,
    };
  }

  function invalidate() {
    locCache.clear();
    cachedStaticParts = null;
  }

  return { buildBundle, invalidate };
}

export function createCdpInjector({
  getState = () => ({}),
  onBridgeCall = async () => ({ ok: false, error: '未注册桥接处理器' }),
  onConnected = null,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  discoverIntervalMs = DEFAULT_DISCOVER_INTERVAL_MS,
  WebSocketImpl = globalThis.WebSocket,
  activePortFileOverride = '',
  buildBundleOverride = null,
} = {}) {
  const bundleBuilder = buildBundleOverride
    ? {
        buildBundle: (st, extra) => buildBundleOverride(st, extra),
        invalidate: () => {},
      }
    : createCdpBundleBuilder({ pluginRoot });

  let running = false;
  let ws = null;
  let connecting = false;
  let connected = false;
  let reconnectTimer = null;
  let connectAttempt = 0;
  let nextCmdId = 1;

  let currentEndpoint = null;
  let lastConnectedAt = 0;
  let lastError = '';
  let lastFeatures = {
    cn: true,
    contextMonitor: true,
    quotaBadge: true,
    processFold: true,
    fileReveal: true,
    topbarWidget: true,
    promptPredict: true,
    taskNotify: true,
  };

  const pendingCmds = new Map(); // id -> { resolve, reject, timer }
  const attachedSessions = new Map(); // sessionId -> { targetId, url, title, scriptIds: [], injectedAt }
  const sessionOpQueues = new Map(); // sessionId -> Promise chain (串行化单窗口热更新，杜绝快速开关乱序)
  const targetToSession = new Map(); // targetId -> sessionId
  const attachingTargets = new Set(); // targetId

  function enqueueSessionOp(sessionId, fn) {
    const prev = sessionOpQueues.get(sessionId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    sessionOpQueues.set(sessionId, next);
    next.finally(() => {
      if (sessionOpQueues.get(sessionId) === next) {
        sessionOpQueues.delete(sessionId);
      }
    });
    return next;
  }

  function rejectAllPending(reason) {
    for (const [id, item] of pendingCmds.entries()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
      pendingCmds.delete(id);
    }
  }

  function sendCdp(method, params = {}, sessionId = undefined, timeoutMs = CDP_CMD_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) {
        reject(new Error('CDP WebSocket 未连接'));
        return;
      }
      const id = nextCmdId++;
      const frame = { id, method, params };
      if (sessionId) frame.sessionId = sessionId;

      const timer = setTimeout(() => {
        pendingCmds.delete(id);
        reject(new Error(`CDP 命令超时: ${method}`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      pendingCmds.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        pendingCmds.delete(id);
        reject(err);
      }
    });
  }

  async function probeSessionHub(sessionId, contextId = undefined) {
    const evalParams = {
      expression:
        '(() => ({ isHub: typeof window !== "undefined" && typeof window.electronNative === "object" && window.electronNative !== null, isPanel: Boolean(typeof document !== "undefined" && document.getElementById("card-desktop-mount") && !window.__kupadeskPanelEmbedded), href: String(typeof location !== "undefined" ? location.href : "") }))()',
      returnByValue: true,
      awaitPromise: false,
      silent: true,
    };
    if (Number.isInteger(contextId)) evalParams.contextId = contextId;
    const res = await sendCdp('Runtime.evaluate', evalParams, sessionId).catch(() => null);
    if (!res || res.exceptionDetails) return { isHub: false, isPanel: false, href: '' };
    const val = res?.result?.value;
    if (!val || typeof val !== 'object') return { isHub: false, isPanel: false, href: '' };
    const href = String(val.href || '');
    const hrefValid = !href || (LOCAL_ORIGIN_RE.test(href) && !EXCLUDED_URL_RE.test(href));
    return {
      isHub: Boolean(val.isHub) && hrefValid,
      isPanel: Boolean(val.isPanel),
      href,
    };
  }

  async function bindSessionForTrustedContext(sessionId, rec, contextId = undefined) {
    const bindParams = { name: '__kupaCdpSend' };
    if (Number.isInteger(contextId)) {
      bindParams.executionContextId = contextId;
      rec.trustedContextIds.add(contextId);
    }
    await sendCdp('Runtime.addBinding', bindParams, sessionId);
  }

  function injectSession(sessionId, { reload = false, contextId = undefined } = {}) {
    return enqueueSessionOp(sessionId, async () => {
      const info = attachedSessions.get(sessionId);
      if (!info || !info.trustedHub) return false;
      const state = getState() || {};
      const built = bundleBuilder.buildBundle(state, { bridgeToken: info.bridgeToken });
      lastFeatures = built.features;

      // 清理旧的 onNewDocument 脚本，防止重复累积
      const prevIds = Array.isArray(info.scriptIds) ? info.scriptIds.slice() : [];
      info.scriptIds = [];
      for (const sid of prevIds) {
        await sendCdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: sid }, sessionId).catch(() => {});
      }

      const added = await sendCdp(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: built.source },
        sessionId
      ).catch(() => null);
      if (added && added.identifier) {
        info.scriptIds.push(added.identifier);
      }

      if (reload) {
        await sendCdp('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
        info.injectedAt = Date.now();
        info.injectedOk = true;
        info.moduleErrors = [];
        info.lastError = '';
        return true;
      }

      const featureSyncExpr = `window.__kupaSetFeatures && window.__kupaSetFeatures(${encodeJsLiteral(built.features)});`;
      const evalParams = {
        expression: `(() => { window.__kupaLastInjectRes = null;\n${built.source}\n;\n${featureSyncExpr}\nconst __r = window.__kupaLastInjectRes; return __r && typeof __r === 'object' ? __r : { ok: true, errors: [] }; })()`,
        awaitPromise: false,
        returnByValue: true,
        silent: false,
      };
      const targetCtx = Number.isInteger(contextId) ? contextId : info.mainContextId;
      if (Number.isInteger(targetCtx)) evalParams.contextId = targetCtx;

      let evalRes;
      try {
        evalRes = await sendCdp('Runtime.evaluate', evalParams, sessionId);
      } catch (err) {
        info.injectedOk = false;
        info.lastError = err?.message || 'Runtime.evaluate 执行失败';
        lastError = info.lastError;
        return false;
      }

      if (evalRes?.exceptionDetails) {
        const desc =
          evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          '注入脚本运行异常';
        info.injectedOk = false;
        info.lastError = String(desc).slice(0, 240);
        lastError = info.lastError;
        return false;
      }

      const rv = evalRes?.result?.value;
      const modErrors = Array.isArray(rv?.errors) ? rv.errors.map(String) : [];
      info.moduleErrors = modErrors;
      if (rv && rv.skipped === true) {
        info.injectedOk = false;
        info.lastError = '目标页未通过宿主校验，已跳过注入';
        return false;
      }
      if (modErrors.length > 0) {
        info.injectedOk = false;
        info.lastError = `部分增强模块加载失败 (${modErrors[0]})`;
        lastError = info.lastError;
        info.injectedAt = Date.now();
        return false;
      }

      info.injectedOk = true;
      info.lastError = '';
      info.injectedAt = Date.now();
      return true;
    });
  }

  async function detachUntrustedSession(sessionId, targetId) {
    attachedSessions.delete(sessionId);
    if (targetToSession.get(targetId) === sessionId) {
      targetToSession.delete(targetId);
    }
    await sendCdp('Target.detachFromTarget', { sessionId }).catch(() => {});
  }

  async function verifyAndArmSession(sessionId, contextId = undefined) {
    const rec = attachedSessions.get(sessionId);
    if (!rec) return false;
    const probe = await probeSessionHub(sessionId, contextId);
    if (!probe.isHub || probe.isPanel) {
      rec.trustedHub = false;
      rec.trustedContextIds.clear();
      return false;
    }
    rec.trustedHub = true;
    if (probe.href) rec.url = probe.href;
    const bindCtx = Number.isInteger(contextId) ? contextId : rec.mainContextId;
    await bindSessionForTrustedContext(sessionId, rec, bindCtx);
    return injectSession(sessionId, { reload: false, contextId: bindCtx });
  }

  async function attachAndInjectTarget(targetInfo) {
    if (!connected || !isEligibleCdpTarget(targetInfo)) return;
    const targetId = String(targetInfo.targetId || '');
    if (!targetId) return;

    const existingSid = targetToSession.get(targetId);
    if (existingSid && attachedSessions.has(existingSid)) {
      const rec = attachedSessions.get(existingSid);
      rec.url = targetInfo.url || rec.url;
      rec.title = targetInfo.title || rec.title;
      return;
    }
    if (attachingTargets.has(targetId)) return;
    attachingTargets.add(targetId);

    try {
      const attached = await sendCdp('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = String(attached?.sessionId || '');
      if (!sessionId) return;

      const rec = {
        targetId,
        url: String(targetInfo.url || ''),
        title: String(targetInfo.title || ''),
        scriptIds: [],
        injectedAt: 0,
        injectedOk: false,
        trustedHub: false,
        bridgeToken: randomBytes(16).toString('hex'),
        mainFrameId: '',
        mainContextId: undefined,
        trustedContextIds: new Set(),
        moduleErrors: [],
        lastError: '',
      };

      targetToSession.set(targetId, sessionId);
      attachedSessions.set(sessionId, rec);

      await sendCdp('Runtime.enable', {}, sessionId);
      await sendCdp('Page.enable', {}, sessionId);
      const frameTree = await sendCdp('Page.getFrameTree', {}, sessionId).catch(() => null);
      if (frameTree?.frameTree?.frame?.id) {
        rec.mainFrameId = String(frameTree.frameTree.frame.id);
      }

      const armed = await verifyAndArmSession(sessionId, rec.mainContextId);
      if (!armed && !rec.trustedHub) {
        // 非 Antigravity Hub 页面（例如同实例内的本地预览页）：立即撤销并分离，不暴露任何维护权限
        await detachUntrustedSession(sessionId, targetId);
        return false;
      }
      return Boolean(armed);
    } catch {
      // 目标可能在附加期间关闭或导航，忽略单目标错误
      return false;
    } finally {
      attachingTargets.delete(targetId);
    }
  }

  async function handleBindingCall(sessionId, params) {
    if (!params || params.name !== '__kupaCdpSend') return;
    const rec = attachedSessions.get(sessionId);
    if (!rec || !rec.trustedHub) return;

    const callerCtxId = Number.isInteger(params.executionContextId) ? params.executionContextId : undefined;
    if (rec.trustedContextIds.size > 0) {
      if (callerCtxId === undefined || !rec.trustedContextIds.has(callerCtxId)) {
        return;
      }
    } else if (callerCtxId !== undefined && Number.isInteger(rec.mainContextId) && callerCtxId !== rec.mainContextId) {
      return;
    }

    let req;
    try {
      req = JSON.parse(String(params.payload || '{}'));
    } catch {
      return;
    }
    const id = req?.id;
    const token = typeof req?.token === 'string' ? req.token : '';
    const action = String(req?.action || '').trim();
    const payload = req?.payload && typeof req.payload === 'object' ? req.payload : {};
    if (!id || !action) return;
    if (!rec.bridgeToken || token !== rec.bridgeToken) return;

    let response;
    try {
      response = await onBridgeCall(action, payload, {
        sessionId,
        targetId: rec.targetId,
        url: rec.url,
        trustedHub: true,
        executionContextId: callerCtxId,
      });
    } catch (err) {
      response = {
        ok: false,
        error: err?.message || '操作失败',
        code: err?.code || 'cdp_bridge_error',
      };
    }

    if (!connected || !attachedSessions.has(sessionId) || !rec.trustedHub) return;
    if (rec.trustedContextIds.size > 0 && callerCtxId !== undefined && !rec.trustedContextIds.has(callerCtxId)) {
      return;
    }
    const expr = `window.__kupaCdpRecv && window.__kupaCdpRecv(${encodeJsLiteral(id)}, ${encodeJsLiteral(response)});`;
    const replyParams = { expression: expr, silent: true };
    if (callerCtxId !== undefined) replyParams.contextId = callerCtxId;
    await sendCdp('Runtime.evaluate', replyParams, sessionId).catch(() => {});
  }

  function handleWsMessage(rawData) {
    let msg;
    try {
      const text = typeof rawData === 'string' ? rawData : String(rawData);
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg && msg.id !== undefined) {
      const pending = pendingCmds.get(msg.id);
      if (!pending) return;
      pendingCmds.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || `CDP error ${msg.error.code}`));
      } else {
        pending.resolve(msg.result || {});
      }
      return;
    }

    const method = msg?.method;
    const params = msg?.params || {};
    const sessionId = msg?.sessionId;

    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      if (params.targetInfo) {
        void attachAndInjectTarget(params.targetInfo);
      }
      return;
    }

    if (method === 'Target.targetDestroyed') {
      const tid = String(params.targetId || '');
      const sid = targetToSession.get(tid);
      if (sid) {
        attachedSessions.delete(sid);
        targetToSession.delete(tid);
      }
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      const sid = String(params.sessionId || '');
      const rec = attachedSessions.get(sid);
      if (rec) {
        targetToSession.delete(rec.targetId);
        attachedSessions.delete(sid);
      }
      return;
    }

    if (method === 'Runtime.executionContextCreated' && sessionId) {
      const rec = attachedSessions.get(sessionId);
      const ctx = params.context;
      if (rec && ctx && Number.isInteger(ctx.id)) {
        const isDefault = Boolean(ctx.auxData?.isDefault);
        const frameId = String(ctx.auxData?.frameId || '');
        const isMain = isDefault && (!rec.mainFrameId || !frameId || frameId === rec.mainFrameId);
        if (isMain) {
          rec.mainContextId = ctx.id;
          if (rec.needsReverify) {
            rec.needsReverify = false;
            void verifyAndArmSession(sessionId, ctx.id).then((ok) => {
              if (!ok && !rec.trustedHub) {
                void detachUntrustedSession(sessionId, rec.targetId);
              }
            });
          }
        }
      }
      return;
    }

    if (method === 'Runtime.executionContextDestroyed' && sessionId) {
      const rec = attachedSessions.get(sessionId);
      if (rec && Number.isInteger(params.executionContextId)) {
        rec.trustedContextIds.delete(params.executionContextId);
        if (rec.mainContextId === params.executionContextId) {
          rec.mainContextId = undefined;
        }
      }
      return;
    }

    if (method === 'Runtime.executionContextsCleared' && sessionId) {
      const rec = attachedSessions.get(sessionId);
      if (rec) {
        rec.trustedContextIds.clear();
        rec.mainContextId = undefined;
        rec.trustedHub = false;
      }
      return;
    }

    if (method === 'Page.frameNavigated' && sessionId) {
      const rec = attachedSessions.get(sessionId);
      const frame = params.frame;
      if (rec && frame && !frame.parentId) {
        rec.mainFrameId = String(frame.id || rec.mainFrameId);
        rec.url = String(frame.url || rec.url);
        // 主框架导航时立即撤权，防止旧上下文或不可信页面继承维护通道
        rec.trustedHub = false;
        rec.trustedContextIds.clear();
        if (!isEligibleCdpTarget({ type: 'page', url: rec.url, title: rec.title })) {
          void detachUntrustedSession(sessionId, rec.targetId);
        } else {
          rec.needsReverify = true;
          if (Number.isInteger(rec.mainContextId)) {
            rec.needsReverify = false;
            void verifyAndArmSession(sessionId, rec.mainContextId).then((ok) => {
              if (!ok && !rec.trustedHub) {
                void detachUntrustedSession(sessionId, rec.targetId);
              }
            });
          }
        }
      }
      return;
    }

    if (method === 'Runtime.bindingCalled' && sessionId) {
      void handleBindingCall(sessionId, params);
    }
  }

  function scheduleReconnect(delayMs) {
    if (!running || reconnectTimer) return;
    const wait = Number.isFinite(delayMs)
      ? delayMs
      : Math.min(MAX_BACKOFF_MS, discoverIntervalMs * Math.max(1, Math.min(3, connectAttempt)));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void tryConnect();
    }, wait);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  function resetConnectionState() {
    connected = false;
    connecting = false;
    attachedSessions.clear();
    targetToSession.clear();
    attachingTargets.clear();
    rejectAllPending('CDP 连接已断开');
    ws = null;
  }

  async function tryConnect() {
    if (!running || connected || connecting) return;
    if (typeof WebSocketImpl !== 'function') {
      lastError = '当前 Node 运行时不支持 WebSocket';
      return;
    }

    connecting = true;
    try {
      const st = getState() || {};
      const ep = await discoverCdpEndpoint({
        activePortFileOverride,
        customPort: Number(st.cdpPort || 0),
      });
      if (!ep) {
        currentEndpoint = null;
        lastError = '';
        connecting = false;
        connectAttempt = 0;
        scheduleReconnect(discoverIntervalMs);
        return;
      }

      currentEndpoint = ep;
      const socket = new WebSocketImpl(ep.wsUrl);
      ws = socket;

      const onOpen = async () => {
        if (!running || ws !== socket) {
          try {
            socket.close();
          } catch {}
          return;
        }
        connecting = false;
        connected = true;
        connectAttempt = 0;
        lastConnectedAt = Date.now();
        lastError = '';
        if (typeof onConnected === 'function') {
          try {
            void onConnected(ep);
          } catch {}
        }

        try {
          await sendCdp('Target.setDiscoverTargets', { discover: true });
          const listed = await sendCdp('Target.getTargets', {});
          const infos = Array.isArray(listed?.targetInfos) ? listed.targetInfos : [];
          for (const ti of infos) {
            void attachAndInjectTarget(ti);
          }
        } catch (err) {
          lastError = err?.message || '初始化 CDP 目标监听失败';
        }
      };

      const onMessage = (ev) => {
        const data = ev && typeof ev === 'object' && 'data' in ev ? ev.data : ev;
        handleWsMessage(data);
      };

      const onClose = () => {
        if (ws !== socket) return;
        const wasConnected = connected;
        resetConnectionState();
        if (!wasConnected) {
          connectAttempt++;
          lastError = `无法连接 CDP 端口 :${ep.port}（可能为上次残余端口文件或未以 CDP 模式启动）`;
        }
        scheduleReconnect();
      };

      const onError = () => {
        // Error is followed by close; avoid unhandled error event.
      };

      if (typeof socket.addEventListener === 'function') {
        socket.addEventListener('open', onOpen);
        socket.addEventListener('message', onMessage);
        socket.addEventListener('close', onClose);
        socket.addEventListener('error', onError);
      } else if (typeof socket.on === 'function') {
        socket.on('open', onOpen);
        socket.on('message', onMessage);
        socket.on('close', onClose);
        socket.on('error', onError);
      }
    } catch (err) {
      connecting = false;
      connectAttempt++;
      lastError = err?.message || 'CDP 发现或连接异常';
      scheduleReconnect();
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      void tryConnect();
    },

    stop() {
      running = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const cur = ws;
      // 主动断连前向已附加的可信窗口发出轻量热卸载指令并反注册 onNewDocument 脚本，避免页面刷新后残留旧版注入
      if (cur && cur.readyState === 1) {
        for (const [sid, rec] of attachedSessions.entries()) {
          if (!rec.trustedHub) continue;
          try {
            if (Array.isArray(rec.scriptIds)) {
              for (const scriptId of rec.scriptIds) {
                if (!scriptId) continue;
                cur.send(
                  JSON.stringify({
                    id: nextCmdId++,
                    method: 'Page.removeScriptToEvaluateOnNewDocument',
                    params: { identifier: scriptId },
                    sessionId: sid,
                  })
                );
              }
            }
            const teardownParams = {
              expression:
                'try { window.__agPromptPredictDestroy && window.__agPromptPredictDestroy(); } catch (_e) {} try { window.__agCtxMonitorDestroy && window.__agCtxMonitorDestroy(); } catch (_e) {} try { window.__agTaskNotifyDestroy && window.__agTaskNotifyDestroy(); } catch (_e) {} try { window.__agQuotaBadgeDestroy && window.__agQuotaBadgeDestroy(); } catch (_e) {} try { window.__agProcessFoldDestroy && window.__agProcessFoldDestroy(); } catch (_e) {}',
              silent: true,
            };
            if (Number.isInteger(rec.mainContextId)) teardownParams.contextId = rec.mainContextId;
            cur.send(JSON.stringify({ id: nextCmdId++, method: 'Runtime.evaluate', params: teardownParams, sessionId: sid }));
          } catch {}
        }
      }
      sessionOpQueues.clear();
      resetConnectionState();
      if (cur) {
        try {
          cur.close();
        } catch {}
      }
    },

    async reinjectAll({ reloadPages = false } = {}) {
      bundleBuilder.invalidate();
      if (!connected) {
        await tryConnect();
        return { ok: false, connected: false, reinjected: 0, failed: 0, message: '当前未连接到 Antigravity CDP 通道' };
      }
      let count = 0;
      let failed = 0;
      for (const sid of Array.from(attachedSessions.keys())) {
        const rec = attachedSessions.get(sid);
        if (!rec || !rec.trustedHub) continue;
        const ok = await injectSession(sid, { reload: reloadPages }).catch(() => false);
        if (ok) count++;
        else failed++;
      }
      // 也顺手扫描一次可能新出现的页面目标
      try {
        const listed = await sendCdp('Target.getTargets', {});
        const infos = Array.isArray(listed?.targetInfos) ? listed.targetInfos : [];
        for (const ti of infos) {
          if (isEligibleCdpTarget(ti) && !targetToSession.has(ti.targetId)) {
            const attachedOk = await attachAndInjectTarget(ti);
            if (attachedOk) count++;
          }
        }
      } catch {
        // Ignore target refresh errors.
      }
      const allOk = failed === 0;
      return {
        ok: allOk,
        connected: true,
        reinjected: count,
        failed,
        reloaded: Boolean(reloadPages),
        message: !allOk
          ? `同步完成 ${count} 个窗口，另有 ${failed} 个窗口未生效`
          : reloadPages
            ? `已更新 ${count} 个窗口的运行态配置并刷新页面生效`
            : `已向 ${count} 个窗口即时同步免改 App 运行态注入`,
      };
    },

    invalidateBundleCache() {
      bundleBuilder.invalidate();
    },

    getStatus() {
      const st = getState() || {};
      const targets = [];
      let readyCount = 0;
      let failedCount = 0;
      let sessionError = '';
      for (const rec of attachedSessions.values()) {
        if (!rec.trustedHub) continue;
        if (rec.injectedOk) readyCount++;
        else if (rec.lastError) {
          failedCount++;
          if (!sessionError) sessionError = rec.lastError;
        }
        targets.push({
          targetId: rec.targetId,
          title: rec.title,
          url: rec.url,
          injectedAt: rec.injectedAt,
          injectedOk: Boolean(rec.injectedOk),
          moduleErrors: Array.isArray(rec.moduleErrors) ? rec.moduleErrors.slice() : [],
        });
      }
      return {
        mode: 'cdp',
        connected,
        connecting,
        port: currentEndpoint?.port || 0,
        portSource: currentEndpoint?.portSource || '',
        activePortFile: currentEndpoint?.activePortFile || '',
        attachedCount: readyCount,
        totalTargets: targets.length,
        failedCount,
        attachedTargets: targets,
        injectedFeatures: connected
          ? { ...lastFeatures }
          : {
              cn: st.enableCn !== false,
              contextMonitor: st.enableContextMonitor !== false,
              quotaBadge: st.enableQuotaBadge !== false,
              processFold: st.enableProcessFold !== false,
              fileReveal: st.enableFileReveal !== false,
              topbarWidget: st.enableTopbarWidget !== false,
              promptPredict: st.enablePromptPredict !== false,
              taskNotify: st.enableTaskNotify !== false,
            },
        lastConnectedAt,
        lastError: sessionError || lastError,
      };
    },
  };
}

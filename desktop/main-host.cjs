'use strict';

/**
 * Legacy Electron Main-Process Host (retained solely for pre-v2.0 `app.asar` patch users
 * until they click "清理旧版补丁残留").
 *
 * All canonical translation, model-ranking, and panel-asset logic now lives in
 * `lib/llm-translation.cjs`; this file delegates to it and re-exports the original
 * signatures for 100% backwards compatibility.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { LOCAL_ORIGIN_RE, getPluginDataDir } = require('../lib/runtime-config.cjs');
const {
  BUILTIN_FAST_TRANSLATE_MODELS,
  translateBatchToZhCN,
  clearThoughtTranslateCache,
  pickPreferredTranslationModel,
  buildModelTranslatePrompt,
  parseModelTranslateResponse,
  translateBatchViaModel,
  clearThoughtModelCache,
  listAvailableTranslationModels,
  isModelUnsupportedError,
  readLogoDataUrl,
  readPanelAssets,
} = require('../lib/llm-translation.cjs');

const ALLOWED_BRIDGE_ACTIONS = new Set([
  'state',
  'cdp.status',
  'cdp.configureShortcuts',
  'cdp.restoreShortcuts',
  'cdp.restart',
  'cdp.reinject',
  'cn.status',
  'cn.models',
  'cn.settings',
  'cn.action',
  'cn.scanHistoryTitles',
  'cn.translateHistoryTitles',
  'quota.status',
  'usage.stats',
  'brain.scan',
  'brain.clean',
  'export.markdown',
  'file.reveal',
  'release.check',
  'release.apply',
]);

const BRIDGE_ACTION_TIMEOUT_MS = {
  'release.apply': 65_000,
  'cn.translateHistoryTitles': 60_000,
  'usage.stats': 30_000,
  'brain.scan': 30_000,
  'brain.clean': 30_000,
  'release.check': 20_000,
  'cn.scanHistoryTitles': 15_000,
  'export.markdown': 15_000,
};

function isPluginDisabled() {
  try {
    const configPath = path.join(os.homedir(), '.gemini', 'config', 'config.json');
    if (!fs.existsSync(configPath)) return false;
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const plugins = cfg && typeof cfg === 'object' ? cfg.plugins : null;
    if (!plugins || typeof plugins !== 'object') return false;
    if (plugins['prompt-injector'] && plugins['prompt-injector'].enabled === false) return true;
    if (plugins['kupa-cn-toolkit'] && plugins['kupa-cn-toolkit'].enabled === false) return true;
    if (plugins.kupadesk && plugins.kupadesk.enabled === false) return true;
    return false;
  } catch (_e) {
    return false;
  }
}

function readBridgeInfo() {
  try {
    const bridgePath = path.join(getPluginDataDir(), 'runtime-bridge.json');
    if (!fs.existsSync(bridgePath)) return null;
    const data = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
    if (!data || !Number.isInteger(data.port) || data.port <= 0 || typeof data.secret !== 'string' || !data.secret) {
      return null;
    }
    return data;
  } catch (_e) {
    return null;
  }
}

function callSidecarBridge(action, data) {
  const bridge = readBridgeInfo();
  if (!bridge) {
    return Promise.resolve({ ok: false, offline: true, error: 'Kupa CN Toolkit 服务正在启动，请稍候…' });
  }
  const bodyStr = JSON.stringify({ action, data: data || {} });
  const timeout = BRIDGE_ACTION_TIMEOUT_MS[action] || 10_000;

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/bridge',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
          'X-Hook-Secret': bridge.secret,
        },
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(raw || '{}');
            if (res.statusCode >= 200 && res.statusCode < 300 && parsed && typeof parsed === 'object') {
              resolve(parsed);
            } else {
              resolve({
                ok: false,
                error: parsed?.error || `HTTP ${res.statusCode}`,
                code: parsed?.code || 'bridge_error',
              });
            }
          } catch (_e) {
            resolve({ ok: false, error: '无效的服务端响应', code: 'invalid_json' });
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });

    req.on('error', () => {
      resolve({ ok: false, offline: true, error: 'Kupa CN Toolkit 服务正在启动，请稍候…' });
    });

    req.write(bodyStr);
    req.end();
  });
}

function buildRendererInjectionBundle() {
  const rendererPath = path.join(__dirname, 'renderer-widget.js');
  if (!fs.existsSync(rendererPath)) return '';
  const rendererSource = fs.readFileSync(rendererPath, 'utf8');
  if (!rendererSource) return '';
  const runtimeCorePath = path.resolve(__dirname, '..', 'lib', 'cdp-runtime-core.js');
  const runtimeCoreSource = fs.existsSync(runtimeCorePath) ? fs.readFileSync(runtimeCorePath, 'utf8') : '';
  const lsRpcPath = path.join(__dirname, 'renderer-ls-rpc.js');
  const lsRpcSource = fs.existsSync(lsRpcPath) ? fs.readFileSync(lsRpcPath, 'utf8') : '';
  const thoughtPath = path.join(__dirname, 'renderer-thought-translate.js');
  const thoughtSource = fs.existsSync(thoughtPath) ? fs.readFileSync(thoughtPath, 'utf8') : '';
  const logoDataUrl = readLogoDataUrl();
  const logoPrefix = logoDataUrl ? `window.__kupadeskLogoDataUrl = ${JSON.stringify(logoDataUrl)};\n` : '';
  const chunks = [];
  if (runtimeCoreSource) chunks.push(runtimeCoreSource);
  const appPath = path.resolve(__dirname, '..', 'sidecars', 'prompt_panel', 'app.js');
  try {
    if (fs.existsSync(appPath)) {
      const appSource = fs.readFileSync(appPath, 'utf8');
      if (appSource) {
        chunks.push(`window.__kupadeskPanelEmbedded = true;\n${appSource}`);
      }
    }
  } catch (_e) {}
  if (lsRpcSource) chunks.push(lsRpcSource);
  chunks.push(rendererSource);
  if (thoughtSource) chunks.push(thoughtSource);
  return `${logoPrefix}${chunks.join('\n;\n')}`;
}

function initKupaDeskDesktop({ electron, hubUtils, languageServer } = {}) {
  if (typeof process === 'undefined' || process.type !== 'browser') return;
  if (!electron || !electron.app || !electron.ipcMain) return;
  if (global.__kupadeskDesktopHostInstalled) return;
  global.__kupadeskDesktopHostInstalled = true;

  const { app, ipcMain, BrowserWindow, webContents } = electron;
  const installerPath = path.join(__dirname, 'install-desktop.cjs');

  ipcMain.handle('kupadesk:desktop', async (event, action, payload) => {
    const senderUrl =
      (event && event.senderFrame && event.senderFrame.url) ||
      (event && event.sender && typeof event.sender.getURL === 'function' ? event.sender.getURL() : '');
    const isSubframe = Boolean(
      event && event.senderFrame && event.sender && event.sender.mainFrame && event.senderFrame !== event.sender.mainFrame
    );
    if (isSubframe || !LOCAL_ORIGIN_RE.test(senderUrl)) {
      return { ok: false, error: 'forbidden' };
    }
    if (isPluginDisabled()) {
      return { ok: false, disabled: true, error: 'Kupa CN Toolkit 插件已被禁用' };
    }

    const act = String(action || '').trim();
    if (act === 'panel.assets') {
      try {
        return { ok: true, data: readPanelAssets() };
      } catch (err) {
        return { ok: false, error: err?.message || '读取面板资源失败' };
      }
    }
    if (act === 'cn.models') {
      const bridgeRes = await callSidecarBridge('cn.models', payload || {});
      const hasAccountModels =
        bridgeRes?.ok &&
        Array.isArray(bridgeRes.data?.models) &&
        bridgeRes.data.models.some((m) => m && m.group === 'account');
      if (hasAccountModels) {
        return bridgeRes;
      }
      try {
        const data = await listAvailableTranslationModels({ languageServer });
        if (Array.isArray(data?.models) && data.models.length > 0) {
          return { ok: true, data };
        }
        if (bridgeRes?.ok) return bridgeRes;
        return { ok: true, data };
      } catch (err) {
        if (bridgeRes?.ok) return bridgeRes;
        return bridgeRes?.ok === false
          ? bridgeRes
          : { ok: false, error: err?.message || '获取模型列表失败', code: err?.code || '' };
      }
    }
    if (act === 'desktop.status') {
      try {
        const installer = require(installerPath);
        return { ok: true, data: installer.inspectDesktopStatus() };
      } catch (err) {
        return { ok: false, error: err?.message || '读取客户端状态失败' };
      }
    }
    if (act === 'desktop.install' || act === 'desktop.uninstall') {
      try {
        const installer = require(installerPath);
        const op = act.split('.')[1];
        return { ok: true, data: installer.dispatchDesktopAction(op, payload || {}) };
      } catch (err) {
        return { ok: false, error: err?.message || '调度客户端操作失败' };
      }
    }
    if (act === 'thought.translate') {
      try {
        const data = await translateBatchToZhCN(payload?.texts, { electron });
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err?.message || '思考内容翻译失败' };
      }
    }
    if (act === 'thought.translateModel') {
      try {
        const data = await translateBatchViaModel(payload?.texts, {
          languageServer,
          modelStrategy: payload?.modelStrategy || 'fast',
          modelId: payload?.modelId || 'auto',
          currentModel: payload?.currentModel || '',
        });
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err?.message || '模型翻译失败', code: err?.code || '' };
      }
    }
    if (act === 'thought.listModels') {
      try {
        const data = await listAvailableTranslationModels({ languageServer });
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err?.message || '获取模型列表失败', code: err?.code || '' };
      }
    }
    if (!ALLOWED_BRIDGE_ACTIONS.has(act)) {
      return { ok: false, error: `未知操作: ${act}`, code: 'unknown_action' };
    }

    return callSidecarBridge(act, payload || {});
  });

  function isTargetHubWebContents(wc) {
    if (!wc || wc.isDestroyed()) return false;
    const wcType = typeof wc.getType === 'function' ? wc.getType() : '';
    if (
      wcType === 'webview' ||
      wcType === 'devtools' ||
      wcType === 'remote' ||
      wcType === 'offscreen' ||
      wcType === 'backgroundPage'
    ) {
      return false;
    }
    if (hubUtils && typeof hubUtils.getLocalHubWindows === 'function' && typeof hubUtils.getHubWebContents === 'function') {
      try {
        const hubWins = hubUtils.getLocalHubWindows();
        if (Array.isArray(hubWins) && hubWins.length > 0) {
          return hubWins.some((w) => hubUtils.getHubWebContents(w) === wc);
        }
      } catch (_e) {}
    }
    return true;
  }

  function injectIntoWebContents(wc) {
    if (!isTargetHubWebContents(wc)) return;
    if (isPluginDisabled()) return;
    const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
    if (!LOCAL_ORIGIN_RE.test(url)) return;
    let source = '';
    try {
      source = buildRendererInjectionBundle();
    } catch (_e) {
      return;
    }
    if (!source) return;
    Promise.resolve(wc.executeJavaScript(source, false)).catch(() => {});
  }

  app.on('web-contents-created', (_event, wc) => {
    wc.on('dom-ready', () => injectIntoWebContents(wc));
    wc.on('did-finish-load', () => injectIntoWebContents(wc));
  });

  try {
    const list =
      typeof webContents?.getAllWebContents === 'function'
        ? webContents.getAllWebContents()
        : BrowserWindow.getAllWindows()
            .map((w) => !w.isDestroyed() && w.webContents)
            .filter(Boolean);
    for (const wc of list) {
      injectIntoWebContents(wc);
    }
  } catch (_e) {}
}

module.exports = {
  initKupaDeskDesktop,
  ALLOWED_BRIDGE_ACTIONS,
  readLogoDataUrl,
  readPanelAssets,
  buildRendererInjectionBundle,
  translateBatchToZhCN,
  clearThoughtTranslateCache,
  translateBatchViaModel,
  pickPreferredTranslationModel,
  buildModelTranslatePrompt,
  parseModelTranslateResponse,
  clearThoughtModelCache,
  listAvailableTranslationModels,
  isModelUnsupportedError,
  BUILTIN_FAST_TRANSLATE_MODELS,
};

#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Zero-Dependency Official MCP App Server (`mcp/app-server.mjs`).
 *
 * Exposes Kupa CN Toolkit in Antigravity's left sidebar ("Plugins" / "插件" section)
 * as a full-page interactive MCP App (`com.google.antigravity/ui` `type: "global"`),
 * reusing the existing Sidecar panel HTML/CSS/JS and loopback authenticated bridge
 * with zero runtime `node_modules` and zero duplicated business logic.
 */
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBridgeInfo } from '../sidecars/prompt_panel/bridge-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const { getPluginDataDir, getPluginVersion } = require('../lib/runtime-config.cjs');

export const APP_URI = 'ui://kupa-cn-toolkit/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_BRIDGE_TIMEOUT_MS = 35_000;
const LONG_BRIDGE_TIMEOUT_MS = 180_000;

function resolveBridgeTimeoutMs(action, data) {
  if (action === 'release.apply' || action === 'translate.test' || action === 'cn.translateHistoryTitles') {
    return LONG_BRIDGE_TIMEOUT_MS;
  }
  if (action === 'sync.action' && /^(?:push|pull|rollback|installMarketplace)$/.test(String(data?.op || ''))) {
    return LONG_BRIDGE_TIMEOUT_MS;
  }
  return DEFAULT_BRIDGE_TIMEOUT_MS;
}

export const ALLOWED_PANEL_ACTIONS = Object.freeze(
  new Set([
    'state',
    'cn.status',
    'cn.settings',
    'cn.scanHistoryTitles',
    'cn.translateHistoryTitles',
    'translate.models',
    'translate.local',
    'translate.test',
    'cdp.status',
    'cdp.configureShortcuts',
    'cdp.restoreShortcuts',
    'cdp.restart',
    'cdp.reinject',
    'quota.status',
    'usage.stats',
    'brain.scan',
    'brain.clean',
    'export.markdown',
    'file.reveal',
    'release.check',
    'release.apply',
    'sync.action',
  ])
);

const ALLOWED_TABS = new Set(['features', 'tools', 'maint']);

function escapeInlineTag(text, tagName) {
  const re = new RegExp(`</${tagName}`, 'gi');
  return String(text || '').replace(re, `<\\/${tagName}`);
}

export function buildMcpAppHtml({ pluginRoot = PLUGIN_ROOT } = {}) {
  const panelDir = path.join(pluginRoot, 'sidecars', 'prompt_panel');
  const sdkPath = path.join(pluginRoot, 'vendor', 'mcp-ext-apps', 'ext-apps-client.js');

  const rawHtml = fs.readFileSync(path.join(panelDir, 'index.html'), 'utf8');
  const rawCss = fs.readFileSync(path.join(panelDir, 'styles.css'), 'utf8');
  const rawAppJs = fs.readFileSync(path.join(panelDir, 'app.js'), 'utf8');
  const rawSdkJs = fs.readFileSync(sdkPath, 'utf8');
  const version = getPluginVersion(pluginRoot);

  let logoDataUri = '';
  try {
    const logoSvg = fs.readFileSync(path.join(pluginRoot, 'assets', 'logo.svg'), 'utf8');
    const dataMatch = logoSvg.match(/href="(data:image\/[^"]+)"/);
    logoDataUri = dataMatch
      ? dataMatch[1]
      : `data:image/svg+xml;base64,${Buffer.from(logoSvg, 'utf8').toString('base64')}`;
  } catch {}

  const bootstrapJs = `
(() => {
  const sdk = window.__kupaMcpExtApps;
  const mount = window.__kupadeskMountPanel;
  if (!sdk || typeof mount !== 'function') {
    const cap = document.querySelector('.loading-caption');
    if (cap) cap.textContent = 'Kupa CN Toolkit MCP App 初始化失败：缺少客户端运行时';
    return;
  }
  const { App, applyDocumentTheme, applyHostStyleVariables } = sdk;
  // 关闭逐帧 ResizeObserver 同步回流，改用动画落定后的防抖尺寸上报，彻底消除折叠抽屉期间的 iframe 高度抖动
  const app = new App({ name: 'Kupa CN Toolkit', version: ${JSON.stringify(version)} }, {}, { autoResize: false });
  let panelCtrl = null;
  let pendingTab = '';
  let latestToolState = null;
  let resizeReportTimer = 0;
  let resizeObs = null;
  let lastReportedW = 0;
  let lastReportedH = 0;

  function reportSettledSize() {
    resizeReportTimer = 0;
    try {
      const w = Math.ceil(window.innerWidth || document.documentElement.clientWidth || 0);
      const h = Math.ceil(Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement.scrollHeight || 0));
      if (w > 0 && h > 0 && (w !== lastReportedW || h !== lastReportedH)) {
        lastReportedW = w;
        lastReportedH = h;
        void app.sendSizeChanged({ width: w, height: h });
      }
    } catch {}
  }

  function startDebouncedResizeSync() {
    if (resizeObs || typeof ResizeObserver !== 'function') return;
    reportSettledSize();
    const schedule = () => {
      if (resizeReportTimer) clearTimeout(resizeReportTimer);
      resizeReportTimer = setTimeout(reportSettledSize, 260);
    };
    resizeObs = new ResizeObserver(schedule);
    resizeObs.observe(document.documentElement);
    if (document.body) resizeObs.observe(document.body);
  }

  function detectSystemTheme() {
    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  function normalizeTheme(raw) {
    if (!raw) return detectSystemTheme();
    return String(raw).toLowerCase() === 'light' ? 'light' : 'dark';
  }

  function showLoadingError(msg, onRetry) {
    const loadEl = document.getElementById('loading');
    if (loadEl) {
      loadEl.setAttribute('aria-busy', 'false');
      loadEl.classList.add('loading-failed');
    }
    const cap = document.querySelector('.loading-caption');
    if (cap) cap.textContent = msg;
    const retryBtn = document.getElementById('loading-retry-btn');
    if (retryBtn) {
      retryBtn.classList.remove('hidden');
      retryBtn.onclick = typeof onRetry === 'function' ? onRetry : null;
    } else if (loadEl && typeof onRetry === 'function') {
      let fbBtn = loadEl.querySelector('.kupa-loading-retry-fb');
      if (!fbBtn) {
        fbBtn = document.createElement('button');
        fbBtn.type = 'button';
        fbBtn.className = 'primary-btn sm kupa-loading-retry-fb';
        fbBtn.textContent = '重试连接';
        loadEl.appendChild(fbBtn);
      }
      fbBtn.onclick = onRetry;
    }
  }

  function clearLoadingError() {
    const loadEl = document.getElementById('loading');
    if (loadEl) {
      loadEl.setAttribute('aria-busy', 'true');
      loadEl.classList.remove('loading-failed');
      const fbBtn = loadEl.querySelector('.kupa-loading-retry-fb');
      if (fbBtn) fbBtn.remove();
    }
    const retryBtn = document.getElementById('loading-retry-btn');
    if (retryBtn) retryBtn.classList.add('hidden');
    const cap = document.querySelector('.loading-caption');
    if (cap) cap.textContent = '正在连接工作台…';
  }

  function applyHostCtx(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme) {
      const t = normalizeTheme(ctx.theme);
      try { applyDocumentTheme(t); } catch {}
      document.documentElement.dataset.theme = t;
      if (panelCtrl) panelCtrl.setTheme(t);
    }
    if (ctx.styles && ctx.styles.variables) {
      try { applyHostStyleVariables(ctx.styles.variables); } catch {}
    }
  }

  app.onhostcontextchanged = (ctx) => applyHostCtx(ctx);
  app.ontoolinput = (params) => {
    const tab = params && params.arguments && params.arguments.tab;
    if (tab === 'features' || tab === 'tools' || tab === 'maint') {
      pendingTab = tab;
      if (panelCtrl) panelCtrl.switchView(tab);
    }
  };
  app.ontoolresult = (result) => {
    const sc = result && result.structuredContent;
    if (sc && (sc.initialTab === 'features' || sc.initialTab === 'tools' || sc.initialTab === 'maint')) {
      pendingTab = sc.initialTab;
      if (panelCtrl) panelCtrl.switchView(sc.initialTab);
    }
    if (sc && sc.state && typeof sc.state === 'object') {
      latestToolState = sc.state;
      if (panelCtrl && typeof panelCtrl.hydrateState === 'function') {
        panelCtrl.hydrateState(sc.state);
        return;
      }
    }
    if (panelCtrl) panelCtrl.reload(true, false);
  };

  async function invokeBridge(action, data) {
    const res = await app.callServerTool({
      name: 'kupa_panel_invoke',
      arguments: { action, data: data || {} },
    });
    let payload = res && res.structuredContent;
    if (!payload && res && Array.isArray(res.content) && res.content[0] && typeof res.content[0].text === 'string') {
      try { payload = JSON.parse(res.content[0].text); } catch {}
    }
    if (!payload || payload.ok === false) {
      const err = new Error((payload && payload.error) || '后台服务暂时未就绪，请稍候重试');
      if (payload && payload.code) err.code = payload.code;
      throw err;
    }
    return payload.data;
  }

  let connecting = false;
  async function connectAndMount() {
    if (connecting) return;
    connecting = true;
    clearLoadingError();
    try {
      await app.connect();
      const ctx = app.getHostContext();
      applyHostCtx(ctx);
      const initialTheme = ctx && ctx.theme ? normalizeTheme(ctx.theme) : detectSystemTheme();
      document.documentElement.dataset.theme = initialTheme;
      panelCtrl = mount({
        root: document,
        themeEl: document.documentElement,
        embedded: true,
        initialTheme,
        initialState: latestToolState,
        isVisible: () => !document.hidden,
        invoke: invokeBridge,
      });
      if (pendingTab) panelCtrl.switchView(pendingTab);
      startDebouncedResizeSync();
    } catch (err) {
      showLoadingError('连接工作台失败，请点击重试或重新打开面板', () => {
        void connectAndMount();
      });
    } finally {
      connecting = false;
    }
  }
  void connectAndMount();
})();
`.trim();

  let html = rawHtml
    .replace(/<html\b([^>]*)>/i, (m, attrs) =>
      /data-mcp-global=/.test(attrs) ? m : `<html${attrs} data-mcp-global="1">`
    )
    .replace(
      /<img\s+id="mcp-brand-logo"([^>]*)>/i,
      (m, attrs) => (logoDataUri ? `<img id="mcp-brand-logo"${attrs} src="${logoDataUri}">` : m)
    )
    .replace(/^\s*<script\s+src="\/preload\.js"><\/script>\s*\r?\n?/im, '')
    .replace(/^\s*<link\s+rel="preconnect"[^>]*>\s*\r?\n?/gim, '')
    .replace(/^\s*<link\s+rel="stylesheet"[^>]*fonts\.googleapis\.com[^>]*>\s*\r?\n?/im, '')
    .replace(
      /<link\s+rel="stylesheet"\s+href="\/styles\.css"\s*\/?>/i,
      () =>
        `<script>(function(){try{var t=window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';if(!document.documentElement.dataset.theme)document.documentElement.dataset.theme=t;}catch(e){}})();</script>\n` +
        `<style>\n${escapeInlineTag(rawCss, 'style')}\n</style>`
    )
    .replace(
      /<script\s+src="\/app\.js"><\/script>/i,
      () =>
        `<script>window.__kupadeskPanelEmbedded = true;</script>\n` +
        `<script>\n${escapeInlineTag(rawSdkJs, 'script')}\n</script>\n` +
        `<script>\n${escapeInlineTag(rawAppJs, 'script')}\n</script>\n` +
        `<script>\n${escapeInlineTag(bootstrapJs, 'script')}\n</script>`
    );

  return html;
}

function listCandidateBridgeDirs(overrideDirs = null) {
  if (Array.isArray(overrideDirs) && overrideDirs.length > 0) {
    return overrideDirs.filter(Boolean);
  }
  const dirs = [];
  const primary = getPluginDataDir();
  if (primary) dirs.push(primary);
  const envMcpData = String(process.env.KUPA_MCP_PLUGIN_DATA || '').trim();
  if (envMcpData && !dirs.includes(envMcpData)) dirs.push(envMcpData);
  const envPluginData = String(process.env.PLUGIN_DATA || '').trim();
  if (envPluginData && !dirs.includes(envPluginData)) dirs.push(envPluginData);
  return dirs;
}

function resolveLiveBridgeInfo(bridgeDirs = null) {
  const dirs = listCandidateBridgeDirs(bridgeDirs);
  let best = null;
  let bestTs = -1;
  for (const dir of dirs) {
    const info = readBridgeInfo(dir);
    if (!info) continue;
    const ts = Date.parse(info.updatedAt || '') || 0;
    if (!best || ts >= bestTs) {
      best = info;
      bestTs = ts;
    }
  }
  return best;
}

function postBridgeOnce(info, action, data, timeoutMs) {
  return new Promise((resolveReq, rejectReq) => {
    const body = Buffer.from(JSON.stringify({ action, data: data || {} }), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: info.port,
        path: '/bridge',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'x-hook-secret': info.secret,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401) {
            const err = new Error('Sidecar 桥接鉴权已更新');
            err.code = 'bridge_unauthorized';
            rejectReq(err);
            return;
          }
          if (res.statusCode !== 200) {
            const err = new Error(`Sidecar 桥接返回 HTTP ${res.statusCode}`);
            err.code = 'bridge_http_error';
            rejectReq(err);
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            resolveReq(parsed);
          } catch {
            const err = new Error('Sidecar 桥接返回无效 JSON');
            err.code = 'bridge_bad_json';
            rejectReq(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('连接 Sidecar 超时'), { code: 'bridge_timeout' }));
    });
    req.on('error', (err) => rejectReq(err));
    req.write(body);
    req.end();
  });
}

async function invokeSidecarBridge(
  action,
  data = {},
  { bridgeDirs = null, timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS, maxAttempts = 2 } = {}
) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const info = resolveLiveBridgeInfo(bridgeDirs);
    if (!info) {
      lastErr = Object.assign(
        new Error('Kupa CN Toolkit 后台 Sidecar 尚未就绪，请稍候片刻或重启 Antigravity'),
        { code: 'sidecar_bridge_missing' }
      );
      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      break;
    }
    try {
      return await postBridgeOnce(info, action, data, timeoutMs);
    } catch (err) {
      lastErr = err;
      const retryable =
        err?.code === 'ECONNREFUSED' ||
        err?.code === 'ECONNRESET' ||
        err?.code === 'bridge_unauthorized';
      if (retryable && attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      break;
    }
  }
  return {
    ok: false,
    error: lastErr?.message || '连接 Kupa CN Toolkit Sidecar 失败',
    code: lastErr?.code || 'sidecar_unreachable',
  };
}

function summarizeStateForModel(version, stateRes) {
  if (!stateRes || stateRes.ok === false || !stateRes.data) {
    return `Kupa CN Toolkit v${version} 控制台已打开（后台 Sidecar 正在连接：${stateRes?.error || '等待就绪'}）。`;
  }
  const d = stateRes.data;
  const cdpText = d.cdp?.connected ? `已连接（端口 ${d.cdp.port || '--'}）` : '未连接';
  const syncText = d.sync?.enabled
    ? `已开启（${d.sync.backend === 'gdrive' ? 'Google Drive' : '本地云盘'} · v${d.sync.lastRevision || 0}）`
    : '未开启';
  return `Kupa CN Toolkit v${d.pluginVersion || version} 全屏控制台已打开 | 桌面实时增强：${cdpText} | 跨机云同步：${syncText}`;
}

export function createMcpAppServer({
  pluginRoot = PLUGIN_ROOT,
  bridgeDirs = null,
  invokeBridgeFn = null,
} = {}) {
  const version = getPluginVersion(pluginRoot);
  const callBridge =
    typeof invokeBridgeFn === 'function'
      ? invokeBridgeFn
      : (action, data) => invokeSidecarBridge(action, data, { bridgeDirs, timeoutMs: resolveBridgeTimeoutMs(action, data) });

  const resourceMeta = {
    uri: APP_URI,
    name: 'kupa-cn-toolkit-ui',
    title: 'Kupa CN Toolkit 控制台',
    description: 'Kupa CN Toolkit 中文增强、多引擎翻译、用量热力图、脑区瘦身与跨机云同步全屏控制台',
    mimeType: APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  };

  const toolsList = [
    {
      name: 'open_kupa_cn_toolkit',
      title: 'Kupa CN Toolkit',
      description:
        '打开 Kupa CN Toolkit 中文增强与效率工具箱全屏控制台（支持界面汉化、多引擎/内置离线小模型思考与标题译中、12 周用量热力图、对话导出 Markdown、脑区安全瘦身、快捷提示词预设与跨机云同步）。',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['features', 'tools', 'maint'],
            description: '默认聚焦的分页：features（功能）、tools（工具）或 maint（维护）',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'global', title: 'Kupa CN Toolkit' }],
        },
      },
    },
    {
      name: 'kupa_panel_invoke',
      title: 'Kupa CN Toolkit 内部面板桥接',
      description: '仅供 Kupa CN Toolkit MCP App 界面内部调用运行中的 Sidecar 面板动作。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          data: { type: 'object' },
        },
        required: ['action'],
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
  ];

  async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    // Notifications (no id) must never produce a JSON-RPC response
    if (!hasId) return null;

    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

    try {
      switch (method) {
        case 'initialize': {
          const clientVer = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : '2025-03-26';
          return ok({
            protocolVersion: clientVer,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: 'kupa-cn-toolkit',
              version,
            },
          });
        }
        case 'ping':
          return ok({});
        case 'resources/list':
          return ok({ resources: [resourceMeta] });
        case 'resources/templates/list':
          return ok({ resourceTemplates: [] });
        case 'resources/read': {
          const uri = String(params.uri || '').trim();
          if (uri !== APP_URI) {
            return fail(-32002, `未知资源 URI: ${uri}`);
          }
          const html = buildMcpAppHtml({ pluginRoot });
          return ok({
            contents: [
              {
                uri: APP_URI,
                mimeType: APP_MIME_TYPE,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          });
        }
        case 'tools/list':
          return ok({ tools: toolsList });
        case 'tools/call': {
          const name = String(params.name || '').trim();
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

          if (name === 'open_kupa_cn_toolkit') {
            const initialTab = ALLOWED_TABS.has(args.tab) ? args.tab : 'features';
            const stateRes = await callBridge('state', { force: true });
            const summary = summarizeStateForModel(version, stateRes);
            return ok({
              content: [{ type: 'text', text: summary }],
              structuredContent: {
                ok: Boolean(stateRes?.ok),
                initialTab,
                version,
                ...(stateRes?.ok ? { state: stateRes.data } : { error: stateRes?.error || '' }),
              },
            });
          }

          if (name === 'kupa_panel_invoke') {
            const action = String(args.action || '').trim();
            if (!ALLOWED_PANEL_ACTIONS.has(action)) {
              const denied = { ok: false, error: `不允许的面板动作: ${action || '(空)'}`, code: 'action_not_allowed' };
              return ok({
                content: [{ type: 'text', text: JSON.stringify(denied) }],
                structuredContent: denied,
              });
            }
            const data = args.data && typeof args.data === 'object' ? args.data : {};
            const res = await callBridge(action, data);
            const normalized =
              res && typeof res === 'object'
                ? res
                : { ok: false, error: '无效的 Sidecar 桥接响应', code: 'invalid_bridge_response' };
            return ok({
              content: [{ type: 'text', text: JSON.stringify(normalized) }],
              structuredContent: normalized,
            });
          }

          return fail(-32601, `未知工具: ${name}`);
        }
        default:
          return fail(-32601, `不支持的方法: ${method}`);
      }
    } catch (err) {
      return fail(-32603, err?.message || 'MCP 服务内部错误');
    }
  }

  return {
    handleJsonRpcMessage,
    getResourceMeta: () => resourceMeta,
    getToolsList: () => toolsList,
  };
}

function startStdioServer(opts = {}) {
  const srv = createMcpAppServer(opts);
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  let buffer = '';

  const writeMsg = (obj) => {
    if (!obj) return;
    output.write(`${JSON.stringify(obj)}\n`);
  };

  const processLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
      return;
    }
    const resp = await srv.handleJsonRpcMessage(parsed);
    if (resp) writeMsg(resp);
  };

  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
      buffer = '';
      writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '单条请求超出 2 MiB 上限' } });
      return;
    }
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      void processLine(line);
    }
  });
  input.on('end', () => {
    if (buffer.trim()) {
      const rest = buffer;
      buffer = '';
      void processLine(rest);
    }
  });
  return srv;
}

const isEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(import.meta.url));
    const b = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isEntry) {
  startStdioServer();
}

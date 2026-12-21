import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = __H_ROOT;
const ARTIFACT_DIR = __getArtifactDir().dir;
const ctxMonitor = require(path.join(ROOT, 'vendor/antigravity-desktop-cn/context_monitor.js'));
const runtimeCoreSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-runtime-core.js'), 'utf8');
const quotaBadgeSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-quota-badge.js'), 'utf8');
const promptPresetsSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-prompt-presets.js'), 'utf8');

function findBrowserExe() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('未找到可用的 Edge/Chrome 浏览器');
}

// 构造逼真 Mock 数据用于面板与底栏视觉实测
const MOCK_STATE = {
  pluginVersion: __readPluginVersion(),
  runtimeMode: 'cdp',
  cdp: {
    mode: 'cdp',
    connected: true,
    connecting: false,
    port: 1432,
    attachedCount: 1,
    attachedTargets: [{ targetId: 'hub-1', title: 'Antigravity', url: 'https://127.0.0.1:1434/' }],
    injectedFeatures: { cn: true, contextMonitor: true, quotaBadge: true, processFold: true, fileReveal: true },
    lastError: '',
  },
  shortcuts: { supported: true, anyConfigured: true, dedicatedConfigured: true, officialConfigured: true, shortcuts: [] },
  desktop: { clientVersion: '2.37.0' },
  cnToolkit: {
    hasCnLanguageRule: true,
    clientVersion: '2.37.0',
    bundledCnVersion: '2.37.0',
    state: {
      enableCn: true,
      enableContextMonitor: true,
      enableQuotaBadge: true,
      enableProcessFold: true,
      enableFileReveal: true,
      enablePromptPresets: true,
      autoChineseTitle: true,
      autoTranslateThinking: true,
      translateEngine: 'local',
    },
  },
  localMt: { ready: true, downloading: false, progressPct: 100 },
  cnTitleStats: { pendingEnglishCount: 0, translating: false, metaReady: true },
  etag: 'etag-visual-1',
};

const heatmap = Array.from({ length: 84 }, (_, i) => {
  const d = new Date(Date.now() - (83 - i) * 86400_000);
  const lv = i > 80 ? 0 : (i * 7 + 3) % 5;
  return {
    date: d.toISOString().slice(0, 10),
    totalTokens: lv * 4_200_000,
    requests: lv * 18,
    level: lv,
    future: i > 82,
  };
});

const MOCK_USAGE = {
  updatedAt: new Date().toISOString(),
  trackedConversations: 42,
  today: { totalTokens: 18_420_000, requests: 96, cacheHitRate: 93.4 },
  last7d: { totalTokens: 142_800_000, activeDays: 7, cacheHitRate: 91.8 },
  total: { totalTokens: 684_500_000, cacheReadTokens: 612_400_000, requests: 2140, cacheHitRate: 89.5 },
  recentCacheDrop: null,
  heatmap,
};

const MOCK_BRAIN = {
  reclaimableBytes: 731.5 * 1024 * 1024,
  cleanableConversationCount: 18,
  scanToken: 'tok-visual',
  categories: [
    { id: 'media', label: '浏览器截图与录屏', bytes: 512 * 1024 * 1024 },
    { id: 'scratch', label: '历史暂存脚本', bytes: 148.2 * 1024 * 1024 },
    { id: 'stepLogs', label: '旧工具日志', bytes: 71.3 * 1024 * 1024 },
  ],
};

const MOCK_QUOTA = {
  ok: true,
  source: 'summary',
  hasWeekly: true,
  plan: { name: 'Pro', tierName: 'Google AI Ultra' },
  pools: [
    {
      id: 'gemini-0',
      name: 'Gemini 模型',
      families: ['gemini'],
      remainingPct: 95,
      status: 'ok',
      overallStatus: 'ok',
      fiveHour: { remainingPct: 95, status: 'ok', resetTime: new Date(Date.now() + (4 * 60 + 15) * 60_000).toISOString() },
      weekly: { remainingPct: 60, status: 'ok', resetTime: new Date(Date.now() + (3 * 24 + 3) * 3600_000).toISOString() },
    },
    {
      id: 'claude-gpt-1',
      name: 'Claude 与 GPT 模型',
      families: ['claude', 'gpt'],
      remainingPct: 100,
      status: 'ok',
      overallStatus: 'ok',
      fiveHour: { remainingPct: 100, status: 'ok', resetTime: '' },
      weekly: { remainingPct: 100, status: 'ok', resetTime: '' },
    },
  ],
};

const MOCK_CTX_METRICS = {
  status: 'ready',
  running: false,
  conversationId: '11111111-2222-3333-4444-555555555555',
  context: {
    usedTokens: 449500,
    maxTokens: 512000,
    remainingTokens: 62500,
    usedFraction: 449500 / 512000,
    remainingFraction: 62500 / 512000,
    model: 'Gemini 4 Neon (XHigh)',
  },
  cache: {
    latest: { readTokens: 464300, writeTokens: 0, totalTokens: 480100, hitRate: 0.967 },
    session: { readTokens: 359380000, writeTokens: 0, totalTokens: 417400000, hitRate: 0.861, requests: 82 },
  },
  speed: {
    latestTps: 143,
    latestTokens: 820,
    latestDuration: 5.7,
    sessionTps: 111,
    peakTps: 158,
    avgTtftSeconds: 1.9,
    sampleCount: 8,
    totalResponseTokens: 12460,
    totalDuration: 112.2,
    ttftSeconds: 1.4,
    thinkingTokens: 320,
    totalThinkingTokens: 4820,
    recentSlots: [
      { tps: 76.4, tokens: 610, duration: 7.98, ttft: 2.4 },
      { tps: 94.2, tokens: 1240, duration: 13.16, ttft: 2.1 },
      { tps: 118.5, tokens: 1520, duration: 12.83, ttft: 1.7 },
      { tps: 88.0, tokens: 960, duration: 10.91, ttft: 2.6 },
      { tps: 158.0, tokens: 2480, duration: 15.70, ttft: 1.2 },
      { tps: 102.6, tokens: 1850, duration: 18.03, ttft: 1.9 },
      { tps: 124.8, tokens: 2980, duration: 23.88, ttft: 1.8 },
      { tps: 143.0, tokens: 820, duration: 5.73, ttft: 1.4 },
    ],
  },
  breakdown: {
    basis: 'window',
    denomTokens: 512000,
    categories: [
      { key: 'system_prompt', label: '系统提示词', color: '#34d399', tokens: 18400, fraction: 18400 / 512000, isFree: false },
      { key: 'mcp_tools', label: 'MCP 工具', color: '#fbbf24', tokens: 11200, fraction: 11200 / 512000, isFree: false },
      { key: 'tools', label: '系统工具', color: '#c084fc', tokens: 24600, fraction: 24600 / 512000, isFree: false },
      { key: 'rules', label: '规则文件', color: '#38bdf8', tokens: 6800, fraction: 6800 / 512000, isFree: false },
      { key: 'chat_messages', label: '对话消息', color: '#60a5fa', tokens: 388500, fraction: 388500 / 512000, isFree: false },
      { key: 'free_space', label: '可用空间', color: '#52525b', tokens: 62500, fraction: 62500 / 512000, isFree: true },
    ],
  },
};

const MOCK_PRESETS = [
  {
    id: 'preset-1',
    name: '01 项目体检（只看不改）',
    content: '# 项目体检（只看不改）\n\n仅查不改源码、配置或用户数据，按高频痛点、验证短板、真实 Bug 与过期文档四项输出报告。',
    pinned: true,
    sortOrder: 0,
    updatedAt: Date.now() - 3600_000,
  },
  {
    id: 'preset-2',
    name: '02 日常开发与局部整理',
    content: '# 日常开发与局部整理原则\n\n仅针对当前问题做局部整理，先写最小复现或行为测试再动手，收工前完成真实路径端到端验真。',
    pinned: false,
    sortOrder: 1,
    updatedAt: Date.now() - 7200_000,
  },
  {
    id: 'preset-3',
    name: '03 性能剖析与十倍加速',
    content: '# 性能剖析与批处理加速\n\n先用真实数据测量优化前耗时与热点，排查 N+1 与串行 IO，替换前做新旧实现差分对比。',
    pinned: false,
    sortOrder: 2,
    updatedAt: Date.now() - 10800_000,
  },
  {
    id: 'preset-4',
    name: '04 Apple HIG 静态视觉审查',
    content: '# 静态视觉与信息架构打底\n\n统一设计 Token、光学排版、等宽数字、灰阶表面层级与同心圆角，全站实拍深浅色多视口核查。',
    pinned: false,
    sortOrder: 3,
    updatedAt: Date.now() - 14400_000,
  },
];

const panelHtml = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
const panelCss = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
const panelJs = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
let brandLogoDataUri = '';
try {
  const logoSvg = fs.readFileSync(path.join(ROOT, 'assets/logo.svg'), 'utf8');
  const dm = logoSvg.match(/href="(data:image\/[^"]+)"/);
  brandLogoDataUri = dm ? dm[1] : `data:image/svg+xml;base64,${Buffer.from(logoSvg, 'utf8').toString('base64')}`;
} catch {}

const composerSandboxHtml = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<title>Antigravity Composer Visual Sandbox</title>
<style>
  :root {
    --background: #070708;
    --foreground: #FFFFFF;
    --secondary: rgb(255 255 255 / 0.075);
    --secondary-foreground: #BCBDC6;
    --muted: rgb(255 255 255 / 0.042);
    --muted-foreground: #87888F;
    --border: rgb(255 255 255 / 0.06);
    --card: #131317;
    --card-border: rgb(255 255 255 / 0.08);
    --glass-border: rgb(255 255 255 / 0.085);
    --glass-highlight: rgb(255 255 255 / 0.085);
    --glass-shadow: 0 20px 44px -12px rgb(0 0 0 / 0.5), 0 3px 10px -2px rgb(0 0 0 / 0.34);
    --primary: #2F71E3;
    --success: #7aae66;
    --warning: #f3c949;
    --error: #de5555;
    --chart-1: #60a5fa;
    --font-family: "Google Sans Flex", "Google Sans", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%;
    background: var(--background);
    color: var(--foreground);
    font-family: var(--font-family);
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    padding: 24px 28px 26px;
  }
  .composer {
    border-radius: 16px;
    background: #111114;
    border: 1px solid rgba(255,255,255,0.085);
    padding: 12px 14px 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .editor {
    min-height: 28px;
    color: var(--muted-foreground);
    font-size: 13.5px;
    outline: none;
  }
  .agy-composer-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .left, .right {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .native-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 8px;
    border: 0;
    border-radius: 9999px;
    background: transparent;
    color: var(--secondary-foreground);
    font: inherit;
    font-size: 12px;
    font-weight: 400;
    cursor: pointer;
  }
  .native-pill:hover { background: var(--secondary); color: var(--foreground); }
  .send-wrap { display: inline-flex; align-items: center; gap: 6px; margin-left: 2px; }
  .mic-btn {
    width: 28px; height: 28px; border: 0; border-radius: 9999px;
    background: transparent; color: var(--secondary-foreground);
    display: inline-flex; align-items: center; justify-content: center;
  }
  .send-btn {
    width: 30px; height: 30px; border: 0; border-radius: 9999px;
    background: #ffffff; color: #111318;
    display: inline-flex; align-items: center; justify-content: center;
  }
</style>
</head>
<body data-agy-theme="" class="dark">
  <div class="stage" data-testid="conversation-view" data-cascade-id="11111111-2222-3333-4444-555555555555">
    <div class="composer" data-testid="agent-input-box">
      <div class="editor" contenteditable="true">输入任何问题，或按 @ 引用文件…</div>
      <div class="agy-composer-footer">
        <div class="left">
          <button type="button" class="native-pill" data-testid="model-selector-trigger">Gemini 4 Neon 超高 ▾</button>
        </div>
        <div class="right">
          <button type="button" class="native-pill" data-testid="permissions-selector-trigger">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 1.8 3 4v4c0 3.1 2.1 5.4 5 6.2 2.9-.8 5-3.1 5-6.2V4L8 1.8z"/></svg>
            <span>极速</span>
          </button>
          <div class="send-wrap">
            <button type="button" class="mic-btn" aria-label="语音">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="6" y="2" width="4" height="7" rx="2"/><path d="M4 7.5a4 4 0 0 0 8 0M8 11.5V14"/></svg>
            </button>
            <button type="button" class="send-btn" data-testid="send-button" aria-label="发送">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 12V4M4.5 7.5 8 4l3.5 3.5"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <script>
    window.__kupadeskDesktopBridge = {
      invoke: async (action) => {
        if (action === 'quota.status') return { ok: true, data: ${JSON.stringify(MOCK_QUOTA)} };
        if (action === 'promptPresets.list') return { ok: true, data: { presets: ${JSON.stringify(MOCK_PRESETS)} } };
        return { ok: false };
      },
    };
    window.__agCtxBridge = {
      getMetrics: async () => (${JSON.stringify(MOCK_CTX_METRICS)}),
    };
  </script>
  <script src="/runtime-core.js"></script>
  <script src="/ctx-monitor.js"></script>
  <script src="/quota-badge.js"></script>
  <script src="/prompt-presets.js"></script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/panel') {
    const embedded = url.searchParams.get('embedded') === '1';
    const mcpGlobal = url.searchParams.get('mcpGlobal') === '1';
    const theme = url.searchParams.get('theme') === 'light' ? 'light' : 'dark';
    const injectedHtml = panelHtml
      .replace(
        '<html lang="zh-CN">',
        `<html lang="zh-CN" data-theme="${theme}" data-color-mode="${theme}"${mcpGlobal ? ' data-mcp-global="1"' : ''}>`
      )
      .replace(
        /<img\s+id="mcp-brand-logo"([^>]*)>/i,
        (m, attrs) => (brandLogoDataUri ? `<img id="mcp-brand-logo"${attrs} src="${brandLogoDataUri}">` : m)
      )
      .replace('<script src="/preload.js"></script>', '')
      .replace('<body>', `<body class="${embedded ? 'kd-embedded' : ''}">`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(injectedHtml);
    return;
  }
  if (url.pathname === '/composer') {
    const isLight = url.searchParams.get('theme') === 'light';
    let html = composerSandboxHtml;
    if (isLight) {
      html = html
        .replace('<html lang="zh-CN" data-theme="dark">', '<html lang="zh-CN" data-theme="light">')
        .replace('<body data-agy-theme="" class="dark">', '<body data-agy-theme="" class="light">')
        .replace('--background: #070708;', '--background: #f5f6f8;')
        .replace('--foreground: #FFFFFF;', '--foreground: #111318;')
        .replace('--secondary: rgb(255 255 255 / 0.075);', '--secondary: rgb(15 23 42 / 0.055);')
        .replace('--secondary-foreground: #BCBDC6;', '--secondary-foreground: #4b505c;')
        .replace('--muted: rgb(255 255 255 / 0.042);', '--muted: rgb(15 23 42 / 0.035);')
        .replace('--muted-foreground: #87888F;', '--muted-foreground: #767b87;')
        .replace('--border: rgb(255 255 255 / 0.06);', '--border: rgb(15 23 42 / 0.07);')
        .replace('--card: #131317;', '--card: #ffffff;')
        .replace('--card-border: rgb(255 255 255 / 0.08);', '--card-border: rgb(15 23 42 / 0.11);')
        .replace('--glass-border: rgb(255 255 255 / 0.085);', '--glass-border: rgb(15 23 42 / 0.09);')
        .replace('--glass-shadow: 0 20px 44px -12px rgb(0 0 0 / 0.5), 0 3px 10px -2px rgb(0 0 0 / 0.34);', '--glass-shadow: 0 12px 32px rgb(15 23 42 / 0.12), 0 1px 4px rgb(15 23 42 / 0.06);')
        .replace('background: #111114;', 'background: #ffffff;')
        .replace('border: 1px solid rgba(255,255,255,0.085);', 'border: 1px solid rgba(15,23,42,0.10);');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (url.pathname === '/styles.css') {
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
    res.end(panelCss);
    return;
  }
  if (url.pathname === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(panelJs);
    return;
  }
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname === '/runtime-core.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(runtimeCoreSource);
    return;
  }
  if (url.pathname === '/ctx-monitor.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(ctxMonitor.RENDERER_INJECT_SOURCE);
    return;
  }
  if (url.pathname === '/quota-badge.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(quotaBadgeSource);
    return;
  }
  if (url.pathname === '/prompt-presets.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(promptPresetsSource);
    return;
  }
  if (url.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(MOCK_STATE));
    return;
  }
  if (url.pathname === '/api/usage/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(MOCK_USAGE));
    return;
  }
  if (url.pathname === '/api/brain/scan') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(MOCK_BRAIN));
    return;
  }
  if (url.pathname === '/api/export/conversations') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      conversations: [
        { id: '11111111-2222-3333-4444-555555555555', title: '当前深度瘦身会话', updatedAt: Date.now() },
        { id: '22222222-3333-4444-5555-666666666666', title: '跨机云同步排查记录', updatedAt: Date.now() - 3600_000 },
      ],
    }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-vis-'));
const browserExe = findBrowserExe();

const proc = spawn(
  browserExe,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] }
);

let cdpPort = 0;
const deadline = Date.now() + 12000;
while (Date.now() < deadline) {
  const pf = path.join(userDataDir, 'DevToolsActivePort');
  if (fs.existsSync(pf)) {
    try {
      const first = fs.readFileSync(pf, 'utf8').trim().split(/\r?\n/)[0];
      if (Number(first) > 0) {
        cdpPort = Number(first);
        break;
      }
    } catch {
      // Edge on Windows may briefly hold DevToolsActivePort locked while flushing
    }
  }
  await new Promise((r) => setTimeout(r, 80));
}
if (!cdpPort) throw new Error('Headless Chromium 未就绪');

const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 1;
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  const id = seq++;
  const onMsg = (ev) => {
    const d = JSON.parse(String(ev.data));
    if (d.id === id) {
      ws.removeEventListener('message', onMsg);
      if (d.error) reject(new Error(d.error.message));
      else resolve(d.result);
    }
  };
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id, method, params }));
});

const evalJs = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  return r?.result?.value;
};

async function openUrl(u, width, height) {
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  await cdp('Page.navigate', { url: u });
  await new Promise((r) => setTimeout(r, 550));
}

async function saveShot(filename) {
  const shot = await cdp('Page.captureScreenshot', { format: 'png' });
  const outPath = path.join(ARTIFACT_DIR, filename);
  fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
  return outPath;
}

try {
  const consoleErrors = [];
  const pageExceptions = [];
  const networkFailures = [];
  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text || 'console.error');
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        pageExceptions.push(d?.exception?.description || d?.text || 'uncaught exception');
      } else if (msg.method === 'Network.responseReceived' && Number(msg.params?.response?.status) >= 400) {
        networkFailures.push(`${msg.params.response.status} ${msg.params.response.url}`);
      } else if (msg.method === 'Network.loadingFailed' && !msg.params?.canceled) {
        networkFailures.push(`loadingFailed ${msg.params?.errorText || ''} (${msg.params?.type || ''})`);
      }
    } catch {}
  });

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Network.enable');

  const report = { panelMeasurements: [], composerCheck: null, diagnostics: null };

  // 1. 测试面板三分页多视口 + 深浅双色、零横向溢出、顶栏零横跳与工具/维护一屏容纳
  const viewports = [
    { name: 'float-404x546-dark', w: 404, h: 546, embedded: true, theme: 'dark', shotPrefix: 'v2310-panel-dark' },
    { name: 'float-404x546-light', w: 404, h: 546, embedded: true, theme: 'light', shotPrefix: 'v2310-panel-light' },
    { name: 'narrow-340x640-dark', w: 340, h: 640, embedded: true, theme: 'dark', shotPrefix: 'step2-narrow-340-dark' },
    { name: 'wide-620x720-dark', w: 620, h: 720, embedded: false, theme: 'dark', shotPrefix: '' },
    { name: 'mcp-global-1280x800-dark', w: 1280, h: 800, embedded: false, mcpGlobal: true, theme: 'dark', shotPrefix: 'step2-mcp-dark' },
    { name: 'mcp-global-1280x800-light', w: 1280, h: 800, embedded: false, mcpGlobal: true, theme: 'light', shotPrefix: 'step2-mcp-light' },
    { name: 'mcp-narrow-680x800-dark', w: 680, h: 800, embedded: false, mcpGlobal: true, theme: 'dark', shotPrefix: 'step2-mcp-narrow' },
  ];

  for (const vp of viewports) {
    await openUrl(
      `http://127.0.0.1:${port}/panel?embedded=${vp.embedded ? 1 : 0}&mcpGlobal=${vp.mcpGlobal ? 1 : 0}&theme=${vp.theme}`,
      vp.w,
      vp.h
    );
    const mFeatures = await evalJs(`(() => ({
      scrollH: document.documentElement.scrollHeight,
      clientH: document.documentElement.clientHeight,
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      headerH: Math.round(document.querySelector('.shell-header')?.getBoundingClientRect()?.height || 0),
      tabSegLeft: Math.round(document.getElementById('panel-tab-seg')?.getBoundingClientRect()?.left || 0),
      setupOpen: document.getElementById('cdp-setup-wrap')?.classList?.contains('open'),
      kpiCardsVisible: Array.from(document.querySelectorAll('#mcp-kpi-strip .mcp-kpi-card')).filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0).length,
      kpiDesktopVal: document.getElementById('mcp-kpi-desktop-val')?.textContent?.trim() || '',
      kpiUsageVal: document.getElementById('mcp-kpi-usage-val')?.textContent?.trim() || '',
    }))()`);
    assert.equal(mFeatures.scrollW <= mFeatures.clientW, true, `${vp.name} 功能页不得横向溢出`);
    assert.equal(mFeatures.setupOpen, false, `${vp.name} 健康态顶部引导条应折叠为 0px`);
    if (vp.mcpGlobal) {
      assert.equal(mFeatures.kpiCardsVisible, 4, `${vp.name} MCP 全页模式必须展示全部 4 张 KPI 卡`);
      assert.equal(mFeatures.kpiDesktopVal, '已开启', `${vp.name} 桌面实时增强 KPI 应显示已开启`);
      assert.ok(mFeatures.kpiUsageVal && mFeatures.kpiUsageVal !== '--', `${vp.name} 今日用量 KPI 应自动拉取并显示真实数值 (got: ${mFeatures.kpiUsageVal})`);
      const selectProbe = await evalJs(`(() => {
        const root = document.documentElement;
        const prev = root.style.getPropertyValue('--color-background-tertiary');
        root.style.setProperty('--color-background-tertiary', ${JSON.stringify(vp.theme === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.05)')});
        const sel = document.getElementById('cn-title-engine-select');
        const st = getComputedStyle(sel);
        const optBgVar = getComputedStyle(root).getPropertyValue('--pi-option-bg').trim();
        const optFgVar = getComputedStyle(root).getPropertyValue('--pi-option-fg').trim();
        const out = { bg: st.backgroundColor, fg: st.color, scheme: st.colorScheme, optBgVar, optFgVar };
        if (prev) root.style.setProperty('--color-background-tertiary', prev);
        else root.style.removeProperty('--color-background-tertiary');
        return out;
      })()`);
      assert.ok(!selectProbe.bg.startsWith('rgba('), `${vp.name} 下拉框背景必须 100% 不透明，防止原生弹层叠加白底: ${selectProbe.bg}`);
      assert.equal(selectProbe.scheme, vp.theme, `${vp.name} 下拉框 color-scheme 必须与主题一致`);
      if (vp.theme === 'dark') {
        assert.notEqual(selectProbe.bg, 'rgb(255, 255, 255)', `${vp.name} 深色模式下下拉框背景不得回退为纯白`);
        assert.notEqual(selectProbe.optBgVar.toLowerCase(), '#ffffff', `${vp.name} 深色模式下 --pi-option-bg 不得为纯白`);
      }
    }
    if (vp.shotPrefix) await saveShot(`${vp.shotPrefix}-features.png`);

    // 切到工具分页
    await evalJs(`document.getElementById('tab-btn-tools').click()`);
    await new Promise((r) => setTimeout(r, 380));
    const mTools = await evalJs(`(() => ({
      scrollH: document.documentElement.scrollHeight,
      clientH: document.documentElement.clientHeight,
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      tabSegLeft: Math.round(document.getElementById('panel-tab-seg')?.getBoundingClientRect()?.left || 0),
      hmCells: document.querySelectorAll('#usage-heatmap .hm-cell').length,
      brainText: document.getElementById('brain-clean-btn')?.textContent?.trim(),
      exportOptionsCount: document.querySelectorAll('#export-conv-select option').length,
    }))()`);
    assert.equal(mTools.scrollW <= mTools.clientW, true, `${vp.name} 工具页不得横向溢出`);
    assert.equal(mTools.tabSegLeft, mFeatures.tabSegLeft, `${vp.name} 切到工具页顶栏分段控件不得横跳`);
    assert.ok(mTools.exportOptionsCount >= 1, `${vp.name} 导出对话下拉框必须包含有效选项`);
    if (vp.w === 404 && vp.h === 546) {
      assert.ok(mTools.scrollH <= mTools.clientH, `${vp.name} 工具页必须一屏装全不裁切图例 (scrollH=${mTools.scrollH} vs clientH=${mTools.clientH})`);
    }
    if (vp.shotPrefix) await saveShot(`${vp.shotPrefix}-tools.png`);

    // 切到维护分页
    await evalJs(`document.getElementById('tab-btn-maint').click()`);
    await new Promise((r) => setTimeout(r, 300));
    const mMaint = await evalJs(`(() => ({
      scrollH: document.documentElement.scrollHeight,
      clientH: document.documentElement.clientHeight,
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      tabSegLeft: Math.round(document.getElementById('panel-tab-seg')?.getBoundingClientRect()?.left || 0),
      gridBtns: document.querySelectorAll('.maint-btn-grid > button').length,
      clientVer: document.getElementById('info-client-ver')?.textContent?.trim(),
    }))()`);
    assert.equal(mMaint.scrollW <= mMaint.clientW, true, `${vp.name} 维护页不得横向溢出`);
    assert.equal(mMaint.tabSegLeft, mFeatures.tabSegLeft, `${vp.name} 切到维护页顶栏分段控件不得横跳`);
    assert.equal(mMaint.gridBtns, 4, '维护页快捷操作必须保持 2×2 完整对称');
    if (vp.w === 404 && vp.h === 546) {
      assert.ok(mMaint.scrollH <= mMaint.clientH, `${vp.name} 维护页必须一屏装全不裁切信息行 (scrollH=${mMaint.scrollH} vs clientH=${mMaint.clientH})`);
    }
    if (vp.shotPrefix) await saveShot(`${vp.shotPrefix}-maint.png`);

    report.panelMeasurements.push({ viewport: vp.name, features: mFeatures, tools: mTools, maint: mMaint });
  }

  // 2. 测试底栏微徽标（周+5h）+ 重构 Antigravity 风格上下文显示 + 浮层互斥
  await openUrl(`http://127.0.0.1:${port}/composer`, 640, 440);
  await new Promise((r) => setTimeout(r, 350));

  const domOrder = await evalJs(`(() => {
    const perm = document.querySelector('[data-testid="permissions-selector-trigger"]');
    const children = Array.from(perm.parentElement.children).map((c) => c.getAttribute('data-testid') || c.getAttribute('data-kupa-quota-badge') && 'quota-badge' || c.getAttribute('data-ag-ctx-role') || c.className);
    const sp = document.querySelector('[data-ag-ctx-role="speed"]');
    const qb = document.querySelector('[data-kupa-quota-badge="1"]');
    const ring = document.querySelector('[data-ag-ctx-role="ring"]');
    return {
      children,
      speedText: sp?.shadowRoot?.querySelector('.speed-pill')?.textContent?.trim(),
      quotaText: qb?.shadowRoot?.querySelector('.pill')?.textContent?.trim(),
      ctxText: ring?.shadowRoot?.querySelector('.trigger')?.textContent?.trim(),
    };
  })()`);

  // 打开快捷提示词预设浮层（深色）并截图
  await evalJs(`document.querySelector('[data-kupa-presets-trigger]').shadowRoot.querySelector('.kp-btn').click()`);
  await new Promise((r) => setTimeout(r, 320));
  const presetsPopState = await evalJs(`(() => {
    const trig = document.querySelector('[data-kupa-presets-trigger]')?.shadowRoot?.querySelector('.kp-btn');
    const sr = document.getElementById('kupa-presets-popover-host')?.shadowRoot;
    const pop = sr?.querySelector('.kp-pop');
    return {
      triggerH: Math.round(trig?.getBoundingClientRect()?.height || 0),
      open: Boolean(pop?.getAttribute('data-state') === 'open' && !pop?.classList?.contains('hidden')),
      itemCount: sr?.querySelectorAll('.kp-item')?.length || 0,
      hasSearch: Boolean(sr?.querySelector('.kp-search-wrap input')),
    };
  })()`);
  await saveShot('step2-composer-presets-dark.png');

  // 打开配额浮层 -> 校验预设浮层自动收起并截图
  await evalJs(`document.querySelector('[data-kupa-quota-badge="1"]').shadowRoot.querySelector('.pill').click()`);
  await new Promise((r) => setTimeout(r, 260));
  const presetsClosedAfterQuota = await evalJs(`(() => {
    const pop = document.getElementById('kupa-presets-popover-host')?.shadowRoot?.querySelector('.kp-pop');
    return Boolean(!pop || pop.getAttribute('data-state') !== 'open' || pop.classList.contains('hidden'));
  })()`);
  const quotaPopOpen = await evalJs(`document.getElementById('kupa-quota-popover-host')?.shadowRoot?.getElementById('kq-card')?.classList?.contains('open')`);
  await saveShot('v221-composer-quota-popover.png');

  // 打开「生成速率」专属浮层 -> 校验配额自动收起、仅展示速率视图且无上下文/缓存重复项，并截图
  await evalJs(`document.querySelector('[data-ag-ctx-role="speed"]').shadowRoot.getElementById('speed-trigger').click()`);
  await new Promise((r) => setTimeout(r, 280));
  const quotaClosedAfterSpeed = await evalJs(`!document.getElementById('kupa-quota-popover-host')?.shadowRoot?.getElementById('kq-card')?.classList?.contains('open')`);
  const speedPopState = await evalJs(`(() => {
    const sr = document.getElementById('ag-ctx-card-portal')?.shadowRoot;
    const card = sr?.getElementById('ctx-card');
    const ctxPane = sr?.getElementById('ctx-pane');
    const speedPane = sr?.getElementById('speed-pane');
    return {
      anchor: card?.getAttribute('data-anchor'),
      ariaLabel: card?.getAttribute('aria-label'),
      ctxHidden: Boolean(ctxPane?.hidden),
      speedHidden: Boolean(speedPane?.hidden),
      barsCount: sr?.querySelectorAll('#speed-bars .speed-bar')?.length || 0,
      text: speedPane?.textContent?.replace(/\\s+/g, ' ').trim() || '',
    };
  })()`);
  await saveShot('v237-composer-speed-popover-dark.png');

  // 切换到「上下文窗口」浮层 -> 校验仅展示上下文视图且无生成速率重复项，展开「构成」并截图
  await evalJs(`document.querySelector('[data-ag-ctx-role="ring"]').shadowRoot.getElementById('ctx-trigger').click()`);
  await new Promise((r) => setTimeout(r, 260));
  const quotaClosedAfterCtx = await evalJs(`!document.getElementById('kupa-quota-popover-host')?.shadowRoot?.getElementById('kq-card')?.classList?.contains('open')`);
  await evalJs(`document.getElementById('ag-ctx-card-portal').shadowRoot.getElementById('card-breakdown-toggle').click()`);
  await new Promise((r) => setTimeout(r, 340));
  const ctxPopState = await evalJs(`(() => {
    const sr = document.getElementById('ag-ctx-card-portal')?.shadowRoot;
    const card = sr?.getElementById('ctx-card');
    const ctxPane = sr?.getElementById('ctx-pane');
    const speedPane = sr?.getElementById('speed-pane');
    return {
      anchor: card?.getAttribute('data-anchor'),
      ariaLabel: card?.getAttribute('aria-label'),
      ctxHidden: Boolean(ctxPane?.hidden),
      speedHidden: Boolean(speedPane?.hidden),
      hasCardTps: Boolean(sr?.getElementById('card-tps')),
      text: ctxPane?.textContent?.replace(/\\s+/g, ' ').trim() || '',
    };
  })()`);
  await saveShot('v221-composer-ctx-popover.png');

  // 浅色主题下核验「生成速率」与「快捷提示词预设」浮层视觉
  await openUrl(`http://127.0.0.1:${port}/composer?theme=light`, 640, 440);
  await new Promise((r) => setTimeout(r, 320));
  await evalJs(`document.querySelector('[data-ag-ctx-role="speed"]').shadowRoot.getElementById('speed-trigger').click()`);
  await new Promise((r) => setTimeout(r, 280));
  await saveShot('v237-composer-speed-popover-light.png');
  await evalJs(`document.querySelector('[data-kupa-presets-trigger]').shadowRoot.querySelector('.kp-btn').click()`);
  await new Promise((r) => setTimeout(r, 320));
  await saveShot('step2-composer-presets-light.png');

  report.composerCheck = {
    domOrder,
    presetsPopState,
    presetsClosedAfterQuota,
    quotaPopOpen,
    quotaClosedAfterSpeed,
    quotaClosedAfterCtx,
    speedPopState,
    ctxPopState,
  };
  report.diagnostics = { consoleErrors, pageExceptions, networkFailures };
  console.log(JSON.stringify(report, null, 2));

  // 核心断言：零 Console 错误、零未捕获异常、零 4xx/5xx 网络失败
  assert.deepEqual(consoleErrors, [], `页面出现 Console 报错: ${consoleErrors.join('; ')}`);
  assert.deepEqual(pageExceptions, [], `页面出现未捕获异常: ${pageExceptions.join('; ')}`);
  assert.deepEqual(networkFailures, [], `页面出现异常网络请求: ${networkFailures.join('; ')}`);

  for (const pm of report.panelMeasurements) {
    assert.ok(pm.features.scrollW <= pm.features.clientW, `${pm.viewport} 功能页出现横向溢出`);
    assert.ok(pm.tools.scrollW <= pm.tools.clientW, `${pm.viewport} 工具页出现横向溢出`);
    assert.ok(pm.maint.scrollW <= pm.maint.clientW, `${pm.viewport} 维护页出现横向溢出`);
    assert.equal(pm.tools.hmCells, 84, '12周热力图必须渲染 84 格');
  }
  const floatDark = report.panelMeasurements.find((p) => p.viewport === 'float-404x546-dark');
  console.log(`404x546 Features=${floatDark.features.scrollH}/${floatDark.features.clientH}, Tools=${floatDark.tools.scrollH}/${floatDark.tools.clientH}, Maint=${floatDark.maint.scrollH}/${floatDark.maint.clientH}`);
  assert.deepEqual(domOrder.children.slice(0, 4), ['speed', 'quota-badge', 'ring', 'permissions-selector-trigger']);
  assert.equal(domOrder.speedText, '143t/s');
  assert.ok(presetsPopState.triggerH >= 28, `快捷提示词触发器命中高度应 >= 28px (got ${presetsPopState.triggerH})`);
  assert.equal(presetsPopState.open, true);
  assert.equal(presetsPopState.itemCount, 4);
  assert.equal(presetsPopState.hasSearch, true);
  assert.equal(presetsClosedAfterQuota, true);
  assert.equal(quotaPopOpen, true);
  assert.equal(quotaClosedAfterSpeed, true);
  assert.equal(quotaClosedAfterCtx, true);
  assert.equal(speedPopState.anchor, 'speed');
  assert.equal(speedPopState.ctxHidden, true);
  assert.equal(speedPopState.speedHidden, false);
  assert.equal(speedPopState.barsCount, 8);
  assert.ok(speedPopState.text.includes('生成速率') && speedPopState.text.includes('首字延迟') && !speedPopState.text.includes('上下文窗口') && !speedPopState.text.includes('本次缓存'));
  assert.equal(ctxPopState.anchor, 'ring');
  assert.equal(ctxPopState.ctxHidden, false);
  assert.equal(ctxPopState.speedHidden, true);
  assert.equal(ctxPopState.hasCardTps, false);
  assert.ok(ctxPopState.text.includes('上下文窗口') && ctxPopState.text.includes('本次缓存') && !ctxPopState.text.includes('生成速率'));
} finally {
  try { ws.close(); } catch {}
  try { proc.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 200));
  try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  await new Promise((r) => server.close(r));
}

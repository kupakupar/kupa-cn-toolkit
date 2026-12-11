import { PLUGIN_ROOT as __H_ROOT, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = __H_ROOT;
const ctxMonitor = require(path.join(ROOT, 'vendor/antigravity-desktop-cn/context_monitor.js'));
const runtimeCoreSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-runtime-core.js'), 'utf8');
const quotaBadgeSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-quota-badge.js'), 'utf8');
const promptPresetsSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-prompt-presets.js'), 'utf8');
const fileRevealSource = fs.readFileSync(path.join(ROOT, 'lib/cdp-file-reveal.js'), 'utf8');
const panelHtml = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
const panelCss = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
const panelJs = fs.readFileSync(path.join(ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');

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

const MOCK_STATE = {
  pluginVersion: __readPluginVersion(),
  runtimeMode: 'cdp',
  cdp: { mode: 'cdp', connected: true, connecting: false, port: 1432, attachedCount: 1, attachedTargets: [], lastError: '' },
  shortcuts: { supported: true, anyConfigured: true, dedicatedConfigured: true, officialConfigured: true, shortcuts: [] },
  desktop: { clientVersion: '2.39.0' },
  cnToolkit: {
    hasCnLanguageRule: true,
    clientVersion: '2.39.0',
    bundledCnVersion: '2.39.0',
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
  etag: 'etag-motion-1',
};

const MOCK_USAGE = {
  updatedAt: new Date().toISOString(),
  trackedConversations: 12,
  today: { totalTokens: 12_400_000, requests: 40, cacheHitRate: 92.1 },
  last7d: { totalTokens: 88_000_000, activeDays: 7, cacheHitRate: 91.0 },
  total: { totalTokens: 320_000_000, cacheReadTokens: 280_000_000, requests: 900, cacheHitRate: 88.5 },
  heatmap: Array.from({ length: 84 }, (_, i) => ({
    date: new Date(Date.now() - (83 - i) * 86400_000).toISOString().slice(0, 10),
    totalTokens: (i % 5) * 2_000_000,
    requests: (i % 5) * 8,
    level: i % 5,
    future: false,
  })),
};

const MOCK_PRESETS = [
  { id: 'p-1', name: '01 项目体检', content: '只看不改，全面体检', pinned: false, sortOrder: 0, updatedAt: 1000 },
  { id: 'p-2', name: '02 局部整理', content: '行为测试先行', pinned: false, sortOrder: 1, updatedAt: 2000 },
  { id: 'p-3', name: '03 性能剖析', content: '实测瓶颈后批处理加速', pinned: false, sortOrder: 2, updatedAt: 3000 },
  { id: 'p-4', name: '04 动效精修', content: '苹果式高阻尼弹簧与跟手拖拽', pinned: false, sortOrder: 3, updatedAt: 4000 },
];

const MOCK_QUOTA_A = {
  ok: true,
  hasWeekly: true,
  plan: { name: 'Pro', tierName: 'Google AI Ultra' },
  pools: [
    {
      id: 'gemini-0',
      name: 'Gemini 模型',
      families: ['gemini'],
      remainingPct: 90,
      status: 'ok',
      fiveHour: { remainingPct: 90, status: 'ok', resetTime: '' },
      weekly: { remainingPct: 70, status: 'ok', resetTime: '' },
    },
  ],
};

const MOCK_QUOTA_B = {
  ...MOCK_QUOTA_A,
  pools: [
    {
      ...MOCK_QUOTA_A.pools[0],
      remainingPct: 62,
      fiveHour: { remainingPct: 62, status: 'ok', resetTime: '' },
      weekly: { remainingPct: 54, status: 'ok', resetTime: '' },
    },
  ],
};

const MOCK_CTX_A = {
  status: 'ready',
  running: false,
  conversationId: 'aaaa1111-2222-3333-4444-555555555555',
  context: { usedTokens: 120000, maxTokens: 512000, remainingTokens: 392000, usedFraction: 120000 / 512000, remainingFraction: 392000 / 512000, model: 'Gemini 4 Neon' },
  cache: { latest: { readTokens: 90000, writeTokens: 0, totalTokens: 100000, hitRate: 0.9 }, session: { readTokens: 500000, writeTokens: 0, totalTokens: 600000, hitRate: 0.83, requests: 10 } },
  speed: {
    latestTps: 120,
    latestTokens: 640,
    latestDuration: 5.3,
    sessionTps: 105,
    peakTps: 150,
    avgTtftSeconds: 1.5,
    sampleCount: 4,
    totalResponseTokens: 2560,
    totalDuration: 24.4,
    ttftSeconds: 1.3,
    thinkingTokens: 120,
    totalThinkingTokens: 480,
    recentSlots: [
      { tps: 80, tokens: 400, duration: 5.0, ttft: 1.8 },
      { tps: 110, tokens: 550, duration: 5.0, ttft: 1.5 },
      { tps: 150, tokens: 750, duration: 5.0, ttft: 1.2 },
      { tps: 120, tokens: 640, duration: 5.3, ttft: 1.3 },
    ],
  },
  breakdown: {
    basis: 'window',
    denomTokens: 512000,
    categories: [
      { key: 'chat_messages', label: '对话消息', color: '#60a5fa', tokens: 120000, fraction: 120000 / 512000, isFree: false },
      { key: 'free_space', label: '可用空间', color: '#52525b', tokens: 392000, fraction: 392000 / 512000, isFree: true },
    ],
  },
};

const composerHtml = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<title>Motion Step 3 Sandbox</title>
<style>
  html, body { margin: 0; height: 100%; background: #0c0d10; color: #f5f5f7; font-family: system-ui, sans-serif; }
  .stage { height: 100%; display: flex; flex-direction: column; justify-content: space-between; padding: 16px 24px 24px; box-sizing: border-box; }
  .links { display: flex; justify-content: flex-end; align-items: flex-end; flex: 1; padding-bottom: 12px; }
  .composer { border-radius: 16px; background: #141519; border: 1px solid rgba(255,255,255,0.09); padding: 12px 14px 10px; display: flex; flex-direction: column; gap: 10px; }
  .editor { min-height: 28px; outline: none; }
  .agy-composer-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .left, .right { display: flex; align-items: center; gap: 4px; }
  .native-pill { height: 28px; padding: 0 8px; border: 0; border-radius: 9999px; background: transparent; color: #c7c9d1; cursor: pointer; }
</style>
</head>
<body class="dark">
  <div class="stage" data-testid="conversation-view" data-cascade-id="aaaa1111-2222-3333-4444-555555555555">
    <div class="links">
      <a id="test-file-link" href="file:///E:/Gemini/kupa-cn-toolkit/README.md" style="color:#2997ff">README.md</a>
    </div>
    <div class="composer" data-testid="agent-input-box">
      <div class="editor" contenteditable="true">输入问题…</div>
      <div class="agy-composer-footer">
        <div class="left">
          <button type="button" class="native-pill" data-testid="model-selector-trigger">Gemini 4 Neon ▾</button>
        </div>
        <div class="right">
          <button type="button" class="native-pill" data-testid="permissions-selector-trigger">极速</button>
        </div>
      </div>
    </div>
  </div>
  <script>
    window.__mockQuotaCall = 0;
    window.__mockPresets = ${JSON.stringify(MOCK_PRESETS)};
    window.__mockCtx = ${JSON.stringify(MOCK_CTX_A)};
    window.__kupadeskDesktopBridge = {
      invoke: async (action, payload) => {
        if (action === 'quota.status') {
          window.__mockQuotaCall++;
          return { ok: true, data: window.__mockQuotaCall > 1 ? ${JSON.stringify(MOCK_QUOTA_B)} : ${JSON.stringify(MOCK_QUOTA_A)} };
        }
        if (action === 'promptPresets.list') {
          return { ok: true, data: { presets: window.__mockPresets } };
        }
        if (action === 'promptPresets.reorder') {
          const map = new Map(window.__mockPresets.map((p) => [p.id, p]));
          window.__mockPresets = (payload.orderedIds || []).map((id, idx) => ({ ...map.get(id), sortOrder: idx }));
          return { ok: true, data: { presets: window.__mockPresets } };
        }
        return { ok: true, data: {} };
      },
    };
    window.__agCtxBridge = {
      getMetrics: async () => window.__mockCtx,
    };
  </script>
  <script src="/runtime-core.js"></script>
  <script src="/ctx-monitor.js"></script>
  <script src="/quota-badge.js"></script>
  <script src="/prompt-presets.js"></script>
  <script src="/file-reveal.js"></script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  if (url.pathname === '/panel') {
    const html = panelHtml
      .replace('<html lang="zh-CN">', '<html lang="zh-CN" data-theme="dark" data-color-mode="dark" data-mcp-global="1">')
      .replace('<script src="/preload.js"></script>', '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (url.pathname === '/composer') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(composerHtml); return; }
  if (url.pathname === '/styles.css') { res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }); res.end(panelCss); return; }
  if (url.pathname === '/app.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(panelJs); return; }
  if (url.pathname === '/runtime-core.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(runtimeCoreSource); return; }
  if (url.pathname === '/ctx-monitor.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(ctxMonitor.RENDERER_INJECT_SOURCE); return; }
  if (url.pathname === '/quota-badge.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(quotaBadgeSource); return; }
  if (url.pathname === '/prompt-presets.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(promptPresetsSource); return; }
  if (url.pathname === '/file-reveal.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(fileRevealSource); return; }
  if (url.pathname === '/api/state') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(MOCK_STATE)); return; }
  if (url.pathname === '/api/usage/stats') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(MOCK_USAGE)); return; }
  if (url.pathname === '/api/brain/scan') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ reclaimableBytes: 0, categories: [] })); return; }
  if (url.pathname === '/api/export/conversations') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, conversations: [] })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-motion3-'));
const proc = spawn(
  findBrowserExe(),
  ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank'],
  { stdio: ['ignore', 'pipe', 'pipe'] }
);

let cdpPort = 0;
const deadline = Date.now() + 12000;
while (Date.now() < deadline) {
  const pf = path.join(userDataDir, 'DevToolsActivePort');
  if (fs.existsSync(pf)) {
    try {
      const first = fs.readFileSync(pf, 'utf8').trim().split(/\r?\n/)[0];
      if (Number(first) > 0) { cdpPort = Number(first); break; }
    } catch {}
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
const evalJs = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const consoleErrors = [];
const pageExceptions = [];
const networkFailures = [];
ws.addEventListener('message', (ev) => {
  try {
    const m = JSON.parse(String(ev.data));
    if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
      consoleErrors.push((m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (m.method === 'Runtime.exceptionThrown') {
      pageExceptions.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception');
    } else if (m.method === 'Network.responseReceived' && Number(m.params?.response?.status) >= 400) {
      networkFailures.push(`${m.params.response.status} ${m.params.response.url}`);
    }
  } catch {}
});

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

try {
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Network.enable');

  // Test 1: 主面板与 MCP 工作台动效、方向性、4 段滑块对称、KPI 高亮与 Toast 反馈
  await test('真实 Chromium：主面板首屏零常驻 transform、Tab 方向感知、4 段滑块对称、KPI 选中与 Toast 成功/连错重播', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/panel` });
    await sleep(550);

    const init = await evalJs(`(() => {
      const app = document.getElementById('app');
      const feat = document.getElementById('pane-features');
      const activeTabBtn = document.querySelector('#panel-tab-seg .tab-seg-btn.on');
      return {
        appReady: app.classList.contains('ready'),
        appTransform: getComputedStyle(app).transform,
        initialTabDir: feat.getAttribute('data-tab-dir'),
        mcpTabWeight: Number(getComputedStyle(activeTabBtn).fontWeight),
      };
    })()`);
    assert.equal(init.appReady, true);
    assert.equal(init.appTransform, 'none', '首屏 .app.ready 动画结束后不得残留常驻 transform 合成层');
    assert.equal(init.initialTabDir, null, '首屏加载不应叠加方向切页动画');
    assert.ok(init.mcpTabWeight >= 600, `MCP 模式选中 Tab 应保持 600 字重 (got ${init.mcpTabWeight})`);

    // 快速来回切 Tab 并核查方向属性与第 4 张 KPI 卡高亮映射
    const tabRes = await evalJs(`(() => {
      const dirs = [];
      document.getElementById('tab-btn-tools').click();
      dirs.push(document.getElementById('pane-tools').getAttribute('data-tab-dir'));
      document.getElementById('tab-btn-maint').click();
      dirs.push(document.getElementById('pane-maint').getAttribute('data-tab-dir'));
      document.getElementById('tab-btn-features').click();
      dirs.push(document.getElementById('pane-features').getAttribute('data-tab-dir'));
      document.getElementById('mcp-kpi-sync').click();
      return {
        dirs,
        syncCurrent: document.getElementById('mcp-kpi-sync').classList.contains('is-current'),
        desktopCurrent: document.getElementById('mcp-kpi-desktop').classList.contains('is-current'),
      };
    })()`);
    assert.deepEqual(tabRes.dirs, ['right', 'right', 'left']);
    assert.equal(tabRes.syncCurrent, true, '点击跨机云同步 KPI 卡必须高亮第 4 张卡本身');
    assert.equal(tabRes.desktopCurrent, false, '点击跨机云同步 KPI 卡不得误高亮第 1 张卡');

    // 打开翻译引擎抽屉，验证 4 段滑块第 4 格对称精度 + scaleX 进度条
    await evalJs(`(() => {
      document.getElementById('tab-btn-features').click();
      document.getElementById('cn-translate-config-toggle').click();
      const customBtn = document.getElementById('cn-eng-btn-custom');
      if (customBtn) customBtn.click();
    })()`);
    await sleep(320);
    const segMetrics = await evalJs(`(() => {
      const seg = document.getElementById('cn-translate-engine-seg');
      const thumb = seg.querySelector('.seg-thumb');
      const sr = seg.getBoundingClientRect();
      const tr = thumb.getBoundingClientRect();
      const fill = document.getElementById('cn-local-mt-progress-fill');
      const fillTrans = getComputedStyle(fill).transitionProperty;
      return {
        rightGap: Math.round((sr.right - tr.right) * 10) / 10,
        segW: Math.round(sr.width),
        thumbW: Math.round(tr.width),
        fillTrans,
      };
    })()`);
    // 容器 border(1px) + padding(2px) = 3px 对称右缘距
    assert.ok(segMetrics.rightGap >= 2 && segMetrics.rightGap <= 4.5, `4 段滑块第 4 格右端边距应对称 (~3px)，实际 ${segMetrics.rightGap}px`);
    assert.ok(segMetrics.fillTrans.includes('transform') && !segMetrics.fillTrans.includes('width'), `进度条应走 transform 而非 width 重排 (got ${segMetrics.fillTrans})`);

    // 验证 .toast--success 独立语义样式（与 info 不同）
    const toastStyle = await evalJs(`(() => {
      const t = document.getElementById('toast');
      t.className = 'toast show';
      const infoBg = getComputedStyle(t).backgroundColor;
      t.className = 'toast toast--success show';
      const okBg = getComputedStyle(t).backgroundColor;
      const beforeContent = getComputedStyle(t, '::before').content;
      t.className = 'toast';
      return { infoBg, okBg, beforeContent };
    })()`);
    assert.notEqual(toastStyle.okBg, toastStyle.infoBg, '.toast--success 必须具备独立语义底色');
    assert.ok(toastStyle.beforeContent.includes('✓'), '.toast--success 应带有语义对勾');
  });

  // Test 2: 桌面注入组件跨浮层快切防叠影、DOM 复用复活死过渡、1:1 跟手拖拽排序与右键动态锚点
  await test('真实 Chromium：底栏跨浮层无叠影互切、速率柱 scaleY 复用、配额环复用、预设 1:1 跟手拖拽与右键动态锚点', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 640, height: 440, deviceScaleFactor: 2, mobile: false });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/composer` });
    await sleep(450);

    // 1. 跨浮层快速切换：预设 -> 配额 -> 速率 -> 上下文，验证前一个即时隐藏零双毛玻璃叠影
    const switchRes = await evalJs(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      const presetsBtn = document.querySelector('[data-kupa-presets-trigger]').shadowRoot.querySelector('.kp-btn');
      const quotaBtn = document.querySelector('[data-kupa-quota-badge="1"]').shadowRoot.querySelector('.pill');
      const speedBtn = document.querySelector('[data-ag-ctx-role="speed"]').shadowRoot.getElementById('speed-trigger');
      const ctxBtn = document.querySelector('[data-ag-ctx-role="ring"]').shadowRoot.getElementById('ctx-trigger');

      presetsBtn.click();
      await w(60);
      const pop = document.getElementById('kupa-presets-popover-host').shadowRoot.getElementById('kp-pop');
      const presetsSide = pop.getAttribute('data-side');
      const presetsOrigin = pop.style.transformOrigin;

      // 切到配额 -> 预设浮层应即刻 hidden（不叠影）
      quotaBtn.click();
      const presetsHiddenImmediately = pop.classList.contains('hidden');
      await w(80);
      const quotaCard = document.getElementById('kupa-quota-popover-host').shadowRoot.getElementById('kq-card');
      const firstArc = quotaCard.querySelector('.ring-arc');
      // 点刷新按钮 -> 验证同一 .ring-arc DOM 节点被原地复用（复活 stroke-dashoffset 过渡）
      quotaCard.querySelector('#kq-refresh-btn').click();
      await w(120);
      const sameQuotaArc = quotaCard.querySelector('.ring-arc') === firstArc;

      // 切到速率 -> 配额应即刻 hidden（不叠影）
      speedBtn.click();
      const quotaHiddenImmediately = quotaCard.hidden;
      await w(80);
      const ctxCard = document.getElementById('ag-ctx-card-portal').shadowRoot.getElementById('ctx-card');
      const barsBefore = Array.from(ctxCard.querySelectorAll('#speed-bars .speed-bar'));
      const barTrans = getComputedStyle(barsBefore[0]).transitionProperty;

      // 更新速率数据并刷新 -> 验证同一批 .speed-bar 节点原地复用
      window.__mockCtx = {
        ...window.__mockCtx,
        speed: {
          ...window.__mockCtx.speed,
          latestTps: 165,
          recentSlots: [
            { tps: 90, tokens: 420, duration: 4.7, ttft: 1.4 },
            { tps: 130, tokens: 600, duration: 4.6, ttft: 1.3 },
            { tps: 150, tokens: 750, duration: 5.0, ttft: 1.2 },
            { tps: 165, tokens: 820, duration: 5.0, ttft: 1.1 },
          ],
        },
      };
      ctxCard.querySelector('#speed-refresh-btn').click();
      await w(120);
      const barsAfter = Array.from(ctxCard.querySelectorAll('#speed-bars .speed-bar'));
      const sameSpeedBars = barsBefore.length === 4 && barsAfter.length === 4 && barsBefore.every((b, i) => b === barsAfter[i]);

      // 切到上下文 -> 速率隐藏、上下文可见
      ctxBtn.click();
      await w(60);
      const anchorAfterCtx = ctxCard.getAttribute('data-anchor');
      return {
        presetsSide,
        presetsOrigin,
        presetsHiddenImmediately,
        sameQuotaArc,
        quotaHiddenImmediately,
        barTrans,
        sameSpeedBars,
        anchorAfterCtx,
      };
    })()`);
    assert.equal(switchRes.presetsSide, 'above');
    assert.ok(switchRes.presetsOrigin.includes('bottom'), `预设浮层应锚定底部展开 (got ${switchRes.presetsOrigin})`);
    assert.equal(switchRes.presetsHiddenImmediately, true, '跨浮层切换时旧预设浮层应立即让位避免叠影');
    assert.equal(switchRes.sameQuotaArc, true, '配额刷新应就地复用 .ring-arc 以复活圆环过渡');
    assert.equal(switchRes.quotaHiddenImmediately, true, '切到速率浮层时配额浮层应立即让位避免叠影');
    assert.ok(switchRes.barTrans.includes('transform') && !switchRes.barTrans.includes('height'), `速率走势柱应走 scaleY 合成层 (got ${switchRes.barTrans})`);
    assert.equal(switchRes.sameSpeedBars, true, '速率走势柱刷新应就地复用 DOM 节点');
    assert.equal(switchRes.anchorAfterCtx, 'ring');

    // 2. 预设 1:1 跟手拖拽排序（验证生成 .kp-drag-ghost 浮卡 + 兄弟行 transform 让位 + 松手清理重排）
    const dragRes = await evalJs(`(async () => {
      const w = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('[data-kupa-presets-trigger]').shadowRoot.querySelector('.kp-btn').click();
      await w(180);
      const sr = document.getElementById('kupa-presets-popover-host').shadowRoot;
      const items = Array.from(sr.querySelectorAll('.kp-item[data-kp-id]'));
      const handle0 = items[0].querySelector('.kp-drag-handle');
      const r0 = handle0.getBoundingClientRect();
      const r2 = items[2].getBoundingClientRect();
      handle0.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: r0.left + 8, clientY: r0.top + 8 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, clientX: r0.left + 8, clientY: r0.top + 18 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, clientX: r0.left + 8, clientY: r2.bottom - 4 }));
      const ghostExistsDuringDrag = Boolean(sr.querySelector('.kp-drag-ghost'));
      const shiftedCount = Array.from(sr.querySelectorAll('.kp-item[data-kp-id]')).filter((el) => Boolean(el.style.transform)).length;
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, clientX: r0.left + 8, clientY: r2.bottom - 4 }));
      await w(80);
      const ghostClearedAfterDrop = !sr.querySelector('.kp-drag-ghost');
      const idsAfter = Array.from(sr.querySelectorAll('.kp-item[data-kp-id]')).map((el) => el.getAttribute('data-kp-id'));
      return { ghostExistsDuringDrag, shiftedCount, ghostClearedAfterDrop, idsAfter };
    })()`);
    assert.equal(dragRes.ghostExistsDuringDrag, true, '拖拽预设时应出现 1:1 跟手浮动卡片 .kp-drag-ghost');
    assert.ok(dragRes.shiftedCount >= 1, `拖拽经过兄弟行时应触发实时位移让位 (shifted=${dragRes.shiftedCount})`);
    assert.equal(dragRes.ghostClearedAfterDrop, true, '松手后必须清理 .kp-drag-ghost');
    assert.equal(dragRes.idsAfter[0], 'p-2', `拖过第 3 项后顺序应更新 (got ${dragRes.idsAfter.join(',')})`);

    // 3. 右键菜单贴近右下角触发 + 连续快速右键：验证动态 transform-origin 与零双同 ID 节点冲突
    const menuRes = await evalJs(`(async () => {
      const link = document.getElementById('test-file-link');
      link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 625, clientY: 425 }));
      link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 620, clientY: 420 }));
      await new Promise((r) => setTimeout(r, 60));
      const hosts = document.querySelectorAll('#__ag-file-reveal-menu-host');
      const menu = hosts[0]?.shadowRoot?.querySelector('.menu');
      const origin = menu?.style?.transformOrigin || '';
      const originY = menu?.getAttribute('data-origin-y') || '';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { hostCount: hosts.length, origin, originY };
    })()`);
    assert.equal(menuRes.hostCount, 1, '连续右键不得在 DOM 中遗留多个同 ID 菜单宿主');
    assert.equal(menuRes.originY, 'bottom', `贴近底边右键应向上展开 (got originY=${menuRes.originY}, origin=${menuRes.origin})`);
    assert.ok(menuRes.origin.includes('right'), `贴近右边右键应锚定右缘 (got ${menuRes.origin})`);
  });

  // Test 3: prefers-reduced-motion: reduce 真实系统偏好全链路验收
  await test('真实 Chromium：prefers-reduced-motion: reduce 下加载态不冻成坏弧且全浮层同步收尾零滞留', async () => {
    await cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });

    // 3a. 主面板加载圈降级检查
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/panel` });
    await sleep(450);
    const panelReduce = await evalJs(`(() => {
      const sp = document.createElement('span');
      sp.className = 'btn-spinner';
      document.body.appendChild(sp);
      const st = getComputedStyle(sp);
      const res = {
        matchedReduce: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        borderStyle: st.borderRightStyle,
        animName: st.animationName,
      };
      sp.remove();
      return res;
    })()`);
    assert.equal(panelReduce.matchedReduce, true);
    assert.equal(panelReduce.borderStyle, 'dotted', '减弱动效下 .btn-spinner 应降级为完整虚线脉冲环而非静止缺口弧');
    assert.equal(panelReduce.animName, 'reducePulse');

    // 3b. 桌面浮层与右键菜单在 reduce 下同步开启 & 同步 0ms 收尾移除
    await cdp('Emulation.setDeviceMetricsOverride', { width: 640, height: 440, deviceScaleFactor: 2, mobile: false });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/composer` });
    await sleep(420);
    const reduceOverlays = await evalJs(`(() => {
      // 预设同步开 & 同步关
      const presetsBtn = document.querySelector('[data-kupa-presets-trigger]').shadowRoot.querySelector('.kp-btn');
      presetsBtn.click();
      const pop = document.getElementById('kupa-presets-popover-host').shadowRoot.getElementById('kp-pop');
      const presetsOpenSync = pop.getAttribute('data-state') === 'open';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const presetsHiddenSync = pop.classList.contains('hidden');

      // 右键菜单同步开 & Esc 同步移除（不再死等 130ms）
      const link = document.getElementById('test-file-link');
      link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
      const menuOpenSync = Boolean(document.getElementById('__ag-file-reveal-menu-host')?.shadowRoot?.querySelector('.menu.open'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const menuRemovedSync = !document.getElementById('__ag-file-reveal-menu-host');
      const anyOverlayAfter = Boolean(window.__kupaRuntime?.isAnyKupaOverlayOpen?.());
      return { presetsOpenSync, presetsHiddenSync, menuOpenSync, menuRemovedSync, anyOverlayAfter };
    })()`);
    assert.equal(reduceOverlays.presetsOpenSync, true, 'reduce 下预设浮层应同步直达 open 态');
    assert.equal(reduceOverlays.presetsHiddenSync, true, 'reduce 下关闭预设浮层应同步 hidden 无异步滞留');
    assert.equal(reduceOverlays.menuOpenSync, true, 'reduce 下右键菜单应同步直达 open 态');
    assert.equal(reduceOverlays.menuRemovedSync, true, 'reduce 下关闭右键菜单应同步移除 DOM（0ms 滞留）');
    assert.equal(reduceOverlays.anyOverlayAfter, false, '全部关闭后 isAnyKupaOverlayOpen 必须立即归 false');
  });

  assert.deepEqual(consoleErrors, [], `页面出现 Console 报错: ${consoleErrors.join('; ')}`);
  assert.deepEqual(pageExceptions, [], `页面出现未捕获异常: ${pageExceptions.join('; ')}`);
  assert.deepEqual(networkFailures, [], `页面出现异常网络请求: ${networkFailures.join('; ')}`);

  console.log(`ALL MOTION STEP 3 TESTS PASSED (${passed}/${passed})`);
} finally {
  try { ws.close(); } catch {}
  try { proc.kill(); } catch {}
  await sleep(180);
  try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  await new Promise((r) => server.close(r));
}

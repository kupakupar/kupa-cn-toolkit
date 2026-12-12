import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = __H_ROOT;
const ARTIFACT_DIR = __getArtifactDir().dir;
const cnCore = require(path.join(ROOT, 'lib/cn-core.cjs'));
const { createCdpBundleBuilder } = await import('file:///' + path.join(ROOT, 'lib/cdp-injector.mjs').replace(/\\/g, '/'));
const processFoldSrc = fs.readFileSync(path.join(ROOT, 'lib/cdp-process-fold.js'), 'utf8');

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
  throw new Error('未找到可用浏览器');
}

// 1. cn-core 状态管理与严格布尔校验 + cdp-injector 打包校验
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-pf-core-'));
  try {
    assert.equal(cnCore.readState(tmpDir).enableProcessFold, true, 'enableProcessFold 默认必须开启');
    for (const bad of ['true', 'false', 1, 0, null]) {
      assert.throws(
        () => cnCore.updateSettings({ enableProcessFold: bad }, { dataDir: tmpDir }),
        /布尔值/,
        `非布尔值 ${JSON.stringify(bad)} 必须报错`
      );
    }
    let snap = cnCore.updateSettings({ enableProcessFold: false }, { dataDir: tmpDir });
    assert.equal(snap.state.enableProcessFold, false);
    snap = cnCore.updateSettings({ enableProcessFold: true }, { dataDir: tmpDir });
    assert.equal(snap.state.enableProcessFold, true);

    const builder = createCdpBundleBuilder({ pluginRoot: ROOT });
    const bundleOn = builder.buildBundle({ enableProcessFold: true });
    assert.equal(bundleOn.features.processFold, true);
    assert.ok(bundleOn.source.includes('__agProcessFoldInstalled'), '开启时 bundle 必须包含 cdp-process-fold.js');
    const bundleOff = builder.buildBundle({ enableProcessFold: false });
    assert.equal(bundleOff.features.processFold, false);
    assert.equal(bundleOff.source.includes('__agProcessFoldInstalled'), false, '关闭时 bundle 不应注入 cdp-process-fold.js');
    console.log('Test 1 (cn-core + cdp-injector 集成) PASSED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 1b. P0-4 回归：冷启动 readyState==='loading' && document.body===null 双竞态（body 先就绪 / DOMContentLoaded 先触发）均只建 1 个 Observer 且 destroy 零残留
{
  function runColdStartRace(order) {
    let observerCreates = 0;
    const connectedObservers = new Set();
    const timeouts = new Map();
    let nextTid = 1;
    const dclListeners = new Set();
    const visListeners = new Set();
    let bodyEl = null;

    const fakeHead = { appendChild() {} };
    const fakeDoc = {
      readyState: 'loading',
      hidden: false,
      get body() { return bodyEl; },
      head: fakeHead,
      documentElement: fakeHead,
      getElementById() { return null; },
      createElement() { return { id: '', textContent: '', setAttribute() {}, remove() {} }; },
      querySelectorAll() { return []; },
      addEventListener(type, fn) {
        if (type === 'DOMContentLoaded') dclListeners.add(fn);
        if (type === 'visibilitychange') visListeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'DOMContentLoaded') dclListeners.delete(fn);
        if (type === 'visibilitychange') visListeners.delete(fn);
      },
    };

    class MockMutationObserver {
      constructor(cb) {
        this.cb = cb;
        observerCreates++;
      }
      observe() { connectedObservers.add(this); }
      disconnect() { connectedObservers.delete(this); }
    }

    const sandbox = {
      document: fakeDoc,
      MutationObserver: MockMutationObserver,
      Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
      NodeFilter: { SHOW_TEXT: 4 },
      setTimeout(fn) {
        const id = nextTid++;
        timeouts.set(id, fn);
        return id;
      },
      clearTimeout(id) { timeouts.delete(id); },
      setInterval() { return 1; },
      clearInterval() {},
      getComputedStyle() { return { display: 'block', visibility: 'visible', opacity: '1' }; },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    vm.runInNewContext(processFoldSrc, sandbox);
    assert.equal(observerCreates, 0, `${order}: body 未就绪前不应创建 Observer`);
    assert.equal(dclListeners.size, 1, `${order}: 应注册 DOMContentLoaded 监听`);
    assert.equal(timeouts.size, 1, `${order}: 应排程 bodyWaitTimer`);

    bodyEl = { nodeType: 1, children: [], lastElementChild: null, querySelectorAll() { return []; } };
    const savedTimerFns = [...timeouts.values()];
    const savedDclFns = [...dclListeners];

    if (order === 'body-before-dcl') {
      // 顺序 A：25ms 定时器先检测到 body，随后 DOMContentLoaded 再触发
      for (const fn of savedTimerFns) fn();
      assert.equal(dclListeners.size, 0, 'body-before-dcl: start() 后必须移除 DOMContentLoaded 监听');
      for (const fn of savedDclFns) fn();
    } else {
      // 顺序 B：DOMContentLoaded 先触发，随后旧 25ms 定时器再触发（即使误触发也须守卫拦截）
      fakeDoc.readyState = 'interactive';
      for (const fn of savedDclFns) fn();
      assert.equal(timeouts.size, 0, 'dcl-before-timer: start() 后必须清除 bodyWaitTimer');
      for (const fn of savedTimerFns) fn();
    }

    assert.equal(observerCreates, 1, `${order}: 冷启动双竞态必须严格只创建 1 个 MutationObserver`);
    assert.equal(connectedObservers.size, 1, `${order}: 活跃 Observer 数量必须为 1`);
    sandbox.__agProcessFoldDestroy();
    assert.equal(connectedObservers.size, 0, `${order}: destroy() 后必须零残留连接态 Observer`);
    assert.equal(visListeners.size, 0, `${order}: destroy() 后必须解绑 visibilitychange 监听`);
  }

  runColdStartRace('body-before-dcl');
  runColdStartRace('dcl-before-timer');
  console.log('Test 1b (P0-4 冷启动双竞态单 Observer + destroy 零泄漏) PASSED');
}

// 2. 真实无头 Chromium DOM 行为与深/浅色视觉验证
const TEST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Process Fold Visual Test</title>
<style>
  :root {
    --background: #0c0c0e;
    --foreground: #eceef2;
    --muted-foreground: #87888f;
    --border: rgba(255, 255, 255, 0.1);
    --ring: #60a5fa;
  }
  html.light {
    --background: #ffffff;
    --foreground: #1b1c20;
    --muted-foreground: #666871;
    --border: rgba(0, 0, 0, 0.1);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px 28px;
    background: var(--background);
    color: var(--foreground);
    font-family: "Google Sans Flex", "Segoe UI", system-ui, sans-serif;
    font-size: 14px;
    line-height: 1.65;
  }
  .turn { max-width: 720px; margin: 0 auto 28px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
  .px-2 { padding-left: 8px; padding-right: 8px; }
  .py-1 { padding-top: 4px; padding-bottom: 4px; }
  .relative { position: relative; }
  .flex { display: flex; }
  .flex-row { flex-direction: row; }
  .flex-col { flex-direction: column; }
  .items-center { align-items: center; }
  .gap-0\\.5 { gap: 2px; }
  .worked-btn, .thought-btn {
    appearance: none; background: transparent; border: 0; color: var(--muted-foreground);
    font: inherit; font-size: 13.5px; padding: 4px 8px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
  }
  .plan-chip {
    appearance: none; background: transparent; border: 0; color: var(--muted-foreground);
    font: inherit; font-size: 12.5px; padding: 2px 6px; cursor: pointer;
  }
  p { margin: 0 0 10px; }
  h3 { margin: 14px 0 8px; font-size: 15px; font-weight: 600; }
  fieldset { border: 0; padding: 4px 8px; margin: 4px 0 0; color: var(--muted-foreground); font-size: 12px; }
  code { background: rgba(128,128,128,0.16); padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
</style>
</head>
<body>
  <div data-testid="conversation-view" id="pane-history">
  <!-- 场景 1：完整多步轮次（复刻用户截图结构：思考 + 3 条汇报 + 3 段工作 + 4/4 步骤 + 最终回复） -->
  <div class="turn" id="turn-multi">
    <div data-testid="agent-response" data-quotable="true">
      <h6 class="sr-only">智能体回复</h6>
      <div data-step-list="true">
        <div class="flex flex-row" data-step-index="5805">
          <div class="flex flex-col gap-0.5">
            <div class="relative"><button type="button" class="thought-btn">思考了 16 秒 ›</button></div>
            <div class="px-2 py-1" data-testid="planner-response-text">
              <p>收到，按方案 A（默认开启独立开关「简洁排版防刷屏」）直接做进 v2.2.2。</p>
              <p>执行计划：新增规则文件 → 接入面板开关 → 全量测试与独立审查 → 发布上线。</p>
            </div>
          </div>
        </div>
        <div class="relative"><div class="flex items-center"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 3 分钟 ›</button></div></div>
        <div class="px-2 py-1" data-step-index="5858"><p>8 行设置页截图已确认：无滚动条、行距匀称、底部留白充足，静候审查结论。</p></div>
        <div class="relative"><div class="flex items-center"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 15 秒 ›</button></div></div>
        <div class="px-2 py-1" data-step-index="5862"><p>独立审查已定位到规则同步状态边界问题，正在生成最终分级结论。</p></div>
        <div class="relative">
          <div class="flex items-center">
            <button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 12 分钟 ›</button>
            <button type="button" class="plan-chip" data-testid="step-plan-chip">◎ 4/4 个步骤</button>
          </div>
          <div data-testid="step-plan" style="margin:6px 0;border-radius:12px;border:1px solid var(--border);padding:10px 14px;">
            <ol style="margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px;">
              <li data-testid="step-plan-item" data-status="done" style="color:var(--muted-foreground);">✓ 核验对话区 DOM 边界与接入位置</li>
              <li data-testid="step-plan-item" data-status="done" style="color:var(--muted-foreground);">✓ 实现过程自动收纳模块与开关接入</li>
              <li data-testid="step-plan-item" data-status="done" style="color:var(--muted-foreground);">✓ 全量测试、视觉实测与独立审查</li>
              <li data-testid="step-plan-item" data-status="done" style="color:var(--muted-foreground);">✓ 发布 v2.2.3 并热同步实机验收</li>
            </ol>
          </div>
        </div>
        <div class="px-2 py-1" data-step-index="5929">
          <p>已按方案 A 完成 <strong>Kupa CN Toolkit v2.2.2</strong> 开发、独立审查加固、全量验证并正式发布上线，新的简洁排版规则已在本地自动生效。</p>
          <h3>本次新增与适配</h3>
          <p><strong>独立全局规则（默认开启）</strong>：新增 <code>clean-reply-rule.md</code>，按 Antigravity 桌面端适配结论先行、禁多层嵌套粘连与文末归集。</p>
          <p><strong>设置页零滑动开关</strong>：在控制面板新增独立开关，8 项设置总高 502px，严格零纵向滚动条。</p>
        </div>
      </div>
      <div data-testid="turn-cards-container"></div>
    </div>
    <fieldset class="min-w-0">2分钟前</fieldset>
  </div>

  <!-- 场景 2：单步纯思考轮次（不应被误折叠） -->
  <div class="turn" id="turn-single-thought">
    <div data-testid="agent-response">
      <h6 class="sr-only">智能体回复</h6>
      <div data-step-list="true">
        <div class="flex flex-row" data-step-index="5803">
          <div class="flex flex-col gap-0.5">
            <div class="relative"><button type="button" class="thought-btn">思考了 46 秒 ›</button></div>
            <div class="px-2 py-1" data-testid="planner-response-text"><p>单步直接回答的内容，不应隐藏。</p></div>
          </div>
        </div>
      </div>
    </div>
    <fieldset class="min-w-0">10分钟前</fieldset>
  </div>

  <!-- 场景 3：仅有单个原生工作块 + 最终回复（不套娃折叠，仅加顶部细分隔线） -->
  <div class="turn" id="turn-single-work">
    <div data-testid="agent-response">
      <h6 class="sr-only">智能体回复</h6>
      <div data-step-list="true">
        <div class="relative"><div class="flex items-center"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 22 秒 ›</button></div></div>
        <div class="px-2 py-1" data-step-index="6001"><p>仅一次工具调用后的最终答复。</p></div>
      </div>
    </div>
    <fieldset class="min-w-0">5分钟前</fieldset>
  </div>

  <!-- 场景 4：中断轮次（末尾无最终回复，绝不可折叠） -->
  <div class="turn" id="turn-aborted">
    <div data-testid="agent-response">
      <h6 class="sr-only">智能体回复</h6>
      <div data-step-list="true">
        <div class="px-2 py-1" data-step-index="6010"><p>正在启动构建...</p></div>
        <div class="relative"><div class="flex items-center"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 18 秒 ›</button></div></div>
      </div>
    </div>
    <fieldset class="min-w-0">3分钟前</fieldset>
  </div>

  <!-- 场景 6（P0 回归）：含 Copy 按钮的代码块 + 结语，绝不可被误判为工作块并隐藏 -->
  <div class="turn" id="turn-code-block">
    <div data-testid="agent-response">
      <h6 class="sr-only">智能体回复</h6>
      <div data-step-list="true">
        <div class="px-2 py-1" data-step-index="7010"><p>以下是修复后的代码片段：</p></div>
        <div class="relative"><pre><code>console.log('keep me visible');</code></pre><button type="button">Copy</button></div>
        <div class="px-2 py-1" data-step-index="7011"><p>运行后即可生效。</p></div>
      </div>
    </div>
    <fieldset class="min-w-0">4分钟前</fieldset>
  </div>

  <!-- 场景 7（P1-1 回归）：过程区含报错横幅，绝不可自动折叠隐藏异常 -->
  <div class="turn" id="turn-error-alert">
    <div data-testid="agent-response">
      <h6 class="sr-only">智能体回复</h6>
      <div data-step-list="true">
        <div class="px-2 py-1" data-step-index="7020"><p>准备执行脚本...</p></div>
        <div role="alert" style="display:block;padding:6px;">Error: permission denied</div>
        <div class="relative"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 5 秒 ›</button></div>
        <div class="px-2 py-1" data-step-index="7021"><p>执行失败，请检查权限。</p></div>
      </div>
    </div>
    <fieldset class="min-w-0">4分钟前</fieldset>
  </div>

  <!-- 场景 8（P1-6 + P2-1 回归）：纯图片最终回复 + 英文界面 + 小数秒耗时（1.5s + 2.5s = 4 秒，绝非错算成 10 秒） -->
  <div class="turn" id="turn-media-en">
    <div data-testid="agent-response">
      <h6 class="sr-only">Agent said</h6>
      <div data-step-list="true">
        <div class="flex flex-row" data-step-index="7030">
          <button type="button" class="thought-btn">Thought for 1.5s ›</button>
          <div data-testid="planner-response-text"><p>Generating preview image...</p></div>
        </div>
        <div class="relative"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">Worked for 2.5s ›</button></div>
        <div class="px-2 py-1" data-step-index="7031"><img alt="chart" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" style="width:40px;height:40px;display:block"></div>
      </div>
    </div>
    <fieldset class="min-w-0">1m ago</fieldset>
  </div>
  </div>

  <!-- 场景 9（P1-2 回归）：多栏分屏隔离，左屏空闲自动折叠，右屏取消按钮可见不误折 -->
  <div data-testid="conversation-view" id="pane-left">
    <div class="turn" id="turn-pane-left">
      <div data-testid="agent-response">
        <h6 class="sr-only">智能体回复</h6>
        <div data-step-list="true">
          <div class="px-2 py-1" data-step-index="7040"><p>左屏计划...</p></div>
          <div class="relative"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 8 秒 ›</button></div>
          <div class="px-2 py-1" data-step-index="7041"><p>左屏已完成。</p></div>
        </div>
      </div>
      <fieldset class="min-w-0">刚刚</fieldset>
    </div>
    <!-- 回归：真实 Antigravity 对话面板底部常驻 permissions-selector-trigger（极速），绝不可误判为待确认弹窗导致末尾轮次不收纳 -->
    <div data-testid="agent-input-box">
      <button type="button" data-testid="permissions-selector-trigger" style="display:inline-flex;width:52px;height:28px;">极速</button>
    </div>
  </div>
  <div data-testid="conversation-view" id="pane-right">
    <div class="turn" id="turn-pane-right">
      <div data-testid="agent-response">
        <h6 class="sr-only">智能体回复</h6>
        <div data-step-list="true">
          <div class="px-2 py-1" data-step-index="7050"><p>右屏计划...</p></div>
          <div class="relative"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 6 秒 ›</button></div>
          <div class="px-2 py-1" data-step-index="7051"><p>右屏继续流式中...</p></div>
        </div>
      </div>
      <fieldset class="min-w-0">刚刚</fieldset>
    </div>
    <button type="button" id="cancel-btn-right" data-testid="input-cancel-button" style="display:inline-block">停止</button>
  </div>

  <!-- 场景 5：运行中轮次（执行中绝不可折叠，完成后自动折叠） -->
  <div data-testid="conversation-view" id="pane-main-stream">
    <div class="turn" id="turn-streaming">
      <div data-testid="agent-response">
        <h6 class="sr-only">智能体处理中</h6>
        <div data-step-list="true">
          <div class="px-2 py-1" data-step-index="6020"><p>先检查运行日志...</p></div>
          <div class="relative"><div class="flex items-center"><button type="button" class="worked-btn" data-testid="worked-for-collapsible">工作了 9 秒 ›</button></div></div>
          <div class="px-2 py-1" data-step-index="6021"><p>正在继续流式输出中...</p></div>
        </div>
      </div>
    </div>
    <button type="button" id="cancel-btn" data-testid="input-cancel-button" style="display:inline-block">停止</button>
  </div>
</body>
</html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(TEST_HTML);
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-pf-edge-'));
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
    '--window-size=820,900',
    `http://127.0.0.1:${port}/`,
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] }
);

let cdpPort = 0;
const deadline = Date.now() + 15000;
while (!cdpPort && Date.now() < deadline) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  if (fs.existsSync(portFile)) {
    try {
      const firstLine = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0];
      if (Number(firstLine) > 0) cdpPort = Number(firstLine);
    } catch {
      // Edge on Windows may still hold DevToolsActivePort open for a few ms while writing
    }
  }
  if (!cdpPort) await new Promise((r) => setTimeout(r, 150));
}
if (!cdpPort) throw new Error('Headless Chromium 未开启 CDP');

const pages = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
const page = pages.find((p) => p.type === 'page' && p.url.includes(`127.0.0.1:${port}`));
if (!page?.webSocketDebuggerUrl) throw new Error('未找到测试页面 target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});

let msgId = 1;
function send(method, params = {}) {
  const id = msgId++;
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id === id) {
        ws.removeEventListener('message', onMsg);
        if (m.error) reject(new Error(m.error.message || JSON.stringify(m.error)));
        else resolve(m.result);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
  }
  return r.result?.value;
}

try {
  await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 760, deviceScaleFactor: 2, mobile: false });

  // 等待测试页完成加载后再注入脚本，避免注入到导航前的旧文档上下文
  for (let i = 0; i < 40; i++) {
    const ready = await evalJs(`Boolean(document.readyState === 'complete' && document.getElementById('turn-multi'))`);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  // 注入模拟 __kupaFeatures 与 cdp-process-fold.js
  await evalJs(`(() => {
    window.__kupaFeatures = { processFold: true };
    window.__kupaFeatureListeners = new Set();
    window.__kupaOnFeaturesChange = (fn) => { window.__kupaFeatureListeners.add(fn); return () => window.__kupaFeatureListeners.delete(fn); };
    window.__kupaSetFeatures = (next) => {
      window.__kupaFeatures = Object.assign({}, window.__kupaFeatures, next);
      for (const fn of [...window.__kupaFeatureListeners]) fn(window.__kupaFeatures);
    };
  })()`);
  await evalJs(processFoldSrc);
  await new Promise((r) => setTimeout(r, 150));

  // 校验初始 5 个场景（含无框原生样式与进度步骤置底）
  const initCheck = await evalJs(`(() => {
    const multiList = document.querySelector('#turn-multi [data-step-list]');
    const multiBar = multiList.querySelector('[data-kupa-pf-bar="1"]');
    const multiBtn = multiBar ? multiBar.querySelector('.kupa-pf-btn') : null;
    const multiBtnCs = multiBtn ? getComputedStyle(multiBtn) : null;
    const multiFinalEl = multiList.querySelector('[data-kupa-step-role="final"]');
    const planHostEl = multiList.querySelector('[data-kupa-step-role="process-with-plan"]');
    const stepPlanEl = multiList.querySelector('[data-testid="step-plan"]');
    const stepChipEl = multiList.querySelector('[data-testid="step-plan-chip"]');
    const lastWorkedBtn = planHostEl ? planHostEl.querySelector('[data-testid="worked-for-collapsible"]') : null;
    const multiProcessHidden = [...multiList.querySelectorAll('[data-kupa-step-role="process"]')].every(el => getComputedStyle(el).display === 'none');
    const multiFinalVisible = multiFinalEl ? getComputedStyle(multiFinalEl).display !== 'none' : false;
    const stepPlanVisible = stepPlanEl ? getComputedStyle(stepPlanEl).display !== 'none' : false;
    const stepChipVisible = stepChipEl ? getComputedStyle(stepChipEl).display !== 'none' : false;
    const lastWorkedHidden = lastWorkedBtn ? getComputedStyle(lastWorkedBtn).display === 'none' : false;
    const finalRect = multiFinalEl ? multiFinalEl.getBoundingClientRect() : null;
    const planRect = stepPlanEl ? stepPlanEl.getBoundingClientRect() : null;
    const singleThoughtHasBar = Boolean(document.querySelector('#turn-single-thought [data-kupa-pf-bar="1"]'));
    const singleWorkHasBar = Boolean(document.querySelector('#turn-single-work [data-kupa-pf-bar="1"]'));
    const singleWorkFinalRole = document.querySelector('#turn-single-work [data-step-index="6001"]').getAttribute('data-kupa-step-role');
    const abortedHasBar = Boolean(document.querySelector('#turn-aborted [data-kupa-pf-bar="1"]'));
    const abortedFolded = document.querySelector('#turn-aborted [data-step-list]').getAttribute('data-kupa-folded');
    const streamingHasBar = Boolean(document.querySelector('#turn-streaming [data-kupa-pf-bar="1"]'));
    return {
      installed: Boolean(window.__agProcessFoldInstalled),
      readyState: document.readyState,
      multiFolded: multiList.getAttribute('data-kupa-folded'),
      multiBarText: multiBar ? multiBar.innerText.replace(/\\s+/g, ' ').trim() : '',
      btnBorderWidth: multiBtnCs ? multiBtnCs.borderTopWidth : '',
      btnBg: multiBtnCs ? multiBtnCs.backgroundColor : '',
      multiProcessCount: multiList.querySelectorAll('[data-kupa-step-role="process"]').length,
      hasPlanHost: Boolean(planHostEl),
      multiProcessHidden,
      multiFinalVisible,
      stepPlanVisible,
      stepChipVisible,
      lastWorkedHidden,
      planBelowFinal: Boolean(finalRect && planRect && planRect.top >= finalRect.bottom - 2),
      singleThoughtHasBar,
      singleWorkHasBar,
      singleWorkFinalRole,
      abortedHasBar,
      abortedFolded,
      streamingHasBar,
    };
  })()`);
  console.log('INIT_CHECK_DEBUG:', JSON.stringify(initCheck));

  assert.equal(initCheck.multiFolded, 'true', '多步完成轮次必须默认折叠');
  assert.equal(initCheck.multiProcessCount, 5, '前 5 项过程节点必须标为 process');
  assert.equal(initCheck.hasPlanHost, true, '含步骤卡的节点必须标为 process-with-plan');
  assert.equal(initCheck.multiProcessHidden, true, '折叠态下过程节点必须隐藏');
  assert.equal(initCheck.multiFinalVisible, true, '最终回复必须保持可见');
  assert.equal(initCheck.stepPlanVisible, true, '折叠态下进度步骤卡必须保持可见');
  assert.equal(initCheck.stepChipVisible, true, '折叠态下进度步骤胶囊必须保持可见');
  assert.equal(initCheck.lastWorkedHidden, true, '折叠态下步骤卡同行的“工作了”按钮必须隐藏');
  assert.equal(initCheck.planBelowFinal, true, '折叠态下进度步骤卡必须位于最终回复下方');
  assert.equal(initCheck.btnBorderWidth, '0px', '顶部按钮必须无边框以融入原生反重力 UI');
  assert.equal(initCheck.btnBg, 'rgba(0, 0, 0, 0)', '顶部按钮静息态必须透明无底框');
  assert.ok(initCheck.multiBarText.includes('执行过程'), '折叠条应含执行过程文案');
  assert.ok(initCheck.multiBarText.includes('16 分钟'), `总耗时应约 16 分钟，实际: ${initCheck.multiBarText}`);
  assert.ok(initCheck.multiBarText.includes('3 段工作'), `应标明 3 段工作，实际: ${initCheck.multiBarText}`);
  assert.equal(initCheck.multiBarText.includes('4/4 个步骤'), false, '步骤胶囊已置底展示，顶部不再重复堆叠');
  assert.equal(initCheck.singleThoughtHasBar, false, '单步纯思考不应生成折叠条');
  assert.equal(initCheck.singleWorkHasBar, false, '单个原生工作块不应套娃折叠');
  assert.equal(initCheck.singleWorkFinalRole, 'final-sep', '单个工作块后应加分隔线标记');
  assert.equal(initCheck.abortedHasBar, false, '无最终回复的中断轮次绝不可折叠');
  assert.equal(initCheck.abortedFolded, null);
  assert.equal(initCheck.streamingHasBar, false, '运行中轮次绝不可折叠');
  console.log('Test 2 (无框原生样式 + 进度步骤卡无损置底 + 5 类轮次分类) PASSED:', initCheck.multiBarText);

  // 截取深色模式折叠态视觉图（仅截 #turn-multi 聚焦对比）
  const multiClipFolded = await evalJs(`(() => {
    const r = document.getElementById('turn-multi').getBoundingClientRect();
    return { x: Math.max(0, r.x - 16), y: Math.max(0, r.y - 16), width: r.width + 32, height: r.height + 32, scale: 1 };
  })()`);
  const shotFolded = await send('Page.captureScreenshot', { format: 'png', clip: multiClipFolded });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'v223-process-fold-dark-collapsed.png'), Buffer.from(shotFolded.data, 'base64'));

  // 场景 6：点击展开 -> 验证展示、左侧时间轴线、且后续外部 DOM 变动绝不把用户展开态重新折回去
  await evalJs(`document.querySelector('#turn-multi .kupa-pf-btn').click()`);
  await new Promise((r) => setTimeout(r, 120));
  // 模拟外部无关 DOM 变动触发 MutationObserver
  await evalJs(`(() => { const d = document.createElement('div'); d.id = 'noise'; document.body.appendChild(d); d.remove(); })()`);
  await new Promise((r) => setTimeout(r, 150));

  const expandCheck = await evalJs(`(() => {
    const multiList = document.querySelector('#turn-multi [data-step-list]');
    const btn = multiList.querySelector('.kupa-pf-btn');
    const processEls = [...multiList.querySelectorAll('[data-kupa-step-role="process"]')];
    const allVisible = processEls.every(el => getComputedStyle(el).display !== 'none');
    const firstBorder = getComputedStyle(processEls[0]).borderLeftWidth;
    return {
      folded: multiList.getAttribute('data-kupa-folded'),
      ariaExpanded: btn.getAttribute('aria-expanded'),
      label: btn.querySelector('.kupa-pf-label').textContent,
      allVisible,
      firstBorder,
    };
  })()`);
  assert.equal(expandCheck.folded, 'false', '点击后必须保持展开态');
  assert.equal(expandCheck.ariaExpanded, 'true');
  assert.equal(expandCheck.label, '执行过程');
  assert.equal(expandCheck.allVisible, true, '展开态下所有过程节点必须可见');
  assert.ok(parseFloat(expandCheck.firstBorder) >= 1, '展开态下过程节点应具备左侧时间轴边框');
  console.log('Test 3 (点击展开 + 抗 MutationObserver 防回折) PASSED');

  // Test 3b (v2.7.1 回归)：展开态子节点即使带 w-full (width:100%) 也绝不向右侧溢出裁切
  const overflowCheck = await evalJs(`(() => {
    const multiList = document.querySelector('#turn-multi [data-step-list]');
    const firstProc = multiList.querySelector('[data-kupa-step-role="process"]');
    const origW = firstProc.style.width;
    firstProc.style.width = '100%';
    const listRect = multiList.getBoundingClientRect();
    const procRect = firstProc.getBoundingClientRect();
    const prose = firstProc.querySelector('[data-testid="planner-response-text"]');
    const proseRect = prose ? prose.getBoundingClientRect() : procRect;
    const out = {
      listRight: Math.round(listRect.right),
      procRight: Math.round(procRect.right),
      proseRight: Math.round(proseRect.right),
      listClientW: multiList.clientWidth,
      listScrollW: multiList.scrollWidth,
    };
    firstProc.style.width = origW;
    return out;
  })()`);
  assert.ok(
    overflowCheck.procRight <= overflowCheck.listRight + 1,
    `展开态过程节点右侧不得溢出容器: procRight=${overflowCheck.procRight} > listRight=${overflowCheck.listRight}`
  );
  assert.ok(
    overflowCheck.proseRight <= overflowCheck.listRight + 1,
    `展开态正文右侧不得溢出容器: proseRight=${overflowCheck.proseRight} > listRight=${overflowCheck.listRight}`
  );
  assert.ok(
    overflowCheck.listScrollW <= overflowCheck.listClientW + 1,
    `展开态步骤容器不应产生横向溢出: scrollWidth=${overflowCheck.listScrollW} > clientWidth=${overflowCheck.listClientW}`
  );
  console.log('Test 3b (v2.7.1 展开态 w-full 零右侧溢出裁切回归) PASSED');

  // 截取深色模式展开态视觉图
  const multiClipExpanded = await evalJs(`(() => {
    const r = document.getElementById('turn-multi').getBoundingClientRect();
    return { x: Math.max(0, r.x - 16), y: Math.max(0, r.y - 16), width: r.width + 32, height: r.height + 32, scale: 1 };
  })()`);
  const shotExpanded = await send('Page.captureScreenshot', { format: 'png', clip: multiClipExpanded });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'v223-process-fold-dark-expanded.png'), Buffer.from(shotExpanded.data, 'base64'));

  // 场景 7：运行中轮次完成 -> 自动折叠；随后再次恢复运行 -> 自动解除折叠
  await evalJs(`(() => {
    const st = document.getElementById('turn-streaming');
    st.querySelector('h6').textContent = '智能体回复';
    const fsEl = document.createElement('fieldset');
    fsEl.textContent = '刚刚';
    st.appendChild(fsEl);
    document.getElementById('cancel-btn').style.display = 'none';
  })()`);
  await new Promise((r) => setTimeout(r, 200));
  const becameFolded = await evalJs(`document.querySelector('#turn-streaming [data-step-list]').getAttribute('data-kupa-folded')`);
  assert.equal(becameFolded, 'true', '运行中轮次完成后必须自动收纳过程区');

  // 模拟恢复运行（重新显示停止按钮并改为处理中）
  await evalJs(`(() => {
    const st = document.getElementById('turn-streaming');
    st.querySelector('h6').textContent = '智能体处理中';
    document.getElementById('cancel-btn').style.display = 'inline-block';
  })()`);
  await new Promise((r) => setTimeout(r, 200));
  const resumedFolded = await evalJs(`document.querySelector('#turn-streaming [data-step-list]').getAttribute('data-kupa-folded')`);
  assert.equal(resumedFolded, null, '轮次恢复运行时必须自动解开折叠');
  console.log('Test 4 (运行完成自动收纳 + 恢复运行自动解开) PASSED');

  // 场景 8：浅色模式截图（点击收起 #turn-multi）
  await evalJs(`(() => {
    document.documentElement.classList.add('light');
    document.querySelector('#turn-multi .kupa-pf-btn').click();
  })()`);
  await new Promise((r) => setTimeout(r, 120));
  const lightClip = await evalJs(`(() => {
    const r = document.getElementById('turn-multi').getBoundingClientRect();
    return { x: Math.max(0, r.x - 16), y: Math.max(0, r.y - 16), width: r.width + 32, height: r.height + 32, scale: 1 };
  })()`);
  const shotLight = await send('Page.captureScreenshot', { format: 'png', clip: lightClip });
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'v223-process-fold-light-collapsed.png'), Buffer.from(shotLight.data, 'base64'));

  // 场景 7b：独立审查 P0/P1/P2 全量边界回归校验
  const edgeCheck = await evalJs(`(() => {
    const codeBlockFolded = document.querySelector('#turn-code-block [data-step-list]').getAttribute('data-kupa-folded');
    const codePreVisible = getComputedStyle(document.querySelector('#turn-code-block pre')).display !== 'none';
    const errAlertFolded = document.querySelector('#turn-error-alert [data-step-list]').getAttribute('data-kupa-folded');
    const mediaEnFolded = document.querySelector('#turn-media-en [data-step-list]').getAttribute('data-kupa-folded');
    const mediaEnBar = document.querySelector('#turn-media-en [data-kupa-pf-bar="1"]')?.innerText?.replace(/\\s+/g, ' ')?.trim() || '';
    const paneLeftFolded = document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded');
    const paneRightFolded = document.querySelector('#turn-pane-right [data-step-list]').getAttribute('data-kupa-folded');
    return { codeBlockFolded, codePreVisible, errAlertFolded, mediaEnFolded, mediaEnBar, paneLeftFolded, paneRightFolded };
  })()`);
  assert.equal(edgeCheck.codeBlockFolded, null, 'P0: 含 Copy 按钮的代码块绝不可触发折叠');
  assert.equal(edgeCheck.codePreVisible, true, 'P0: 代码块必须保持可见');
  assert.equal(edgeCheck.errAlertFolded, null, 'P1-1: 含错误横幅的过程区绝不可自动折叠');
  assert.equal(edgeCheck.mediaEnFolded, 'true', 'P1-6: 纯图片英文最终回复必须正常收纳');
  assert.ok(edgeCheck.mediaEnBar.includes('4 秒'), `P2-1: 1.5s + 2.5s 必须准确折算为 4 秒，实际: ${edgeCheck.mediaEnBar}`);
  assert.equal(edgeCheck.paneLeftFolded, 'true', 'P1-2: 分屏左窗空闲轮次必须独立折叠');
  assert.equal(edgeCheck.paneRightFolded, null, 'P1-2: 分屏右窗取消按钮可见时不可折叠');

  // P1-4: 仅通过 style 属性隐藏右屏取消按钮（无 childList 变更）+ 仅通过 textNode.nodeValue 原地修改时长
  await evalJs(`(() => {
    document.getElementById('cancel-btn-right').style.display = 'none';
    const btn = document.querySelector('#turn-media-en [data-testid="worked-for-collapsible"]');
    btn.firstChild.nodeValue = 'Worked for 4.5s ›';
  })()`);
  await new Promise((r) => setTimeout(r, 180));
  const attrAndCharCheck = await evalJs(`({
    paneRightNowFolded: document.querySelector('#turn-pane-right [data-step-list]').getAttribute('data-kupa-folded'),
    mediaEnBarUpdated: document.querySelector('#turn-media-en [data-kupa-pf-bar="1"]')?.innerText?.replace(/\\s+/g, ' ')?.trim() || '',
  })`);
  assert.equal(attrAndCharCheck.paneRightNowFolded, 'true', 'P1-4: 纯 style.display 隐藏取消按钮必须即时感知并折叠');
  assert.ok(attrAndCharCheck.mediaEnBarUpdated.includes('6 秒'), `P1-4: textNode.nodeValue 原地改字后应更新为 6 秒，实际: ${attrAndCharCheck.mediaEnBarUpdated}`);
  console.log('Test 4b (P0 代码块防误吞 + P1 异常/纯图/分屏/属性文本监听 + P2 小数秒) PASSED');

  // 场景 7c（v2.3.5 回归）：鼠标悬停「1 个任务正在运行」弹出非模态 role="dialog" 后台任务气泡绝不可触发展开弹跳 + 切对话 0ms 同步折叠
  await evalJs(`(() => {
    const pop1 = document.createElement('div');
    pop1.id = 'bg-task-popover';
    pop1.setAttribute('role', 'dialog');
    pop1.setAttribute('data-side', 'top');
    pop1.setAttribute('data-align', 'start');
    pop1.style.cssText = 'position:fixed;left:40px;top:40px;width:240px;height:60px;background:#1a1b1f;';
    pop1.textContent = '后台任务 >_ 编译并验证内嵌 CEF 修复单元测试';
    document.body.appendChild(pop1);

    const pop2 = document.createElement('div');
    pop2.id = 'plain-nonmodal-popover';
    pop2.setAttribute('role', 'dialog');
    pop2.style.cssText = 'position:fixed;left:40px;top:110px;width:200px;height:40px;background:#1a1b1f;';
    pop2.textContent = '模型选择器浮层';
    document.body.appendChild(pop2);
  })()`);
  await new Promise((r) => setTimeout(r, 140));
  const afterHoverPopovers = await evalJs(`({
    paneLeftFolded: document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded'),
    paneRightFolded: document.querySelector('#turn-pane-right [data-step-list]').getAttribute('data-kupa-folded'),
  })`);
  assert.equal(afterHoverPopovers.paneLeftFolded, 'true', '非模态后台任务悬停气泡绝不可触发展开弹跳（左屏）');
  assert.equal(afterHoverPopovers.paneRightFolded, 'true', '非模态后台任务悬停气泡绝不可触发展开弹跳（右屏）');

  // 验证真正的阻塞 alertdialog 仍受保护，且移除后恢复折叠
  await evalJs(`(() => {
    document.getElementById('bg-task-popover')?.remove();
    document.getElementById('plain-nonmodal-popover')?.remove();
    const ad = document.createElement('div');
    ad.id = 'real-alert-dialog';
    ad.setAttribute('role', 'alertdialog');
    ad.style.cssText = 'position:fixed;left:40px;top:40px;width:260px;height:80px;background:#1a1b1f;';
    ad.innerHTML = '<span>确认授权</span><button type="button">允许</button>';
    document.body.appendChild(ad);
  })()`);
  await new Promise((r) => setTimeout(r, 140));
  const duringAlertDialog = await evalJs(`document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded')`);
  assert.equal(duringAlertDialog, null, '真实 alertdialog 弹窗出现时仍应保护末尾轮次不折叠');
  await evalJs(`document.getElementById('real-alert-dialog')?.remove()`);
  await new Promise((r) => setTimeout(r, 140));
  const afterAlertDismiss = await evalJs(`document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded')`);
  assert.equal(afterAlertDismiss, 'true', 'alertdialog 关闭后应重新折叠');

  // 切对话新插入 conversation-view 时在微任务内（远早于旧版 80ms）即同步完成折叠，彻底消除先展开再猛跳
  const syncFoldCheck = await evalJs(`(async () => {
    const pane = document.createElement('div');
    pane.id = 'pane-switched-new';
    pane.setAttribute('data-testid', 'conversation-view');
    pane.innerHTML = '<div class="turn"><div data-testid="agent-response"><h6 class="sr-only">智能体回复</h6><div data-step-list="true"><div data-step-index="9001"><p>切对话后的过程汇报...</p></div><div class="relative"><button type="button" data-testid="worked-for-collapsible">工作了 10 分钟 ›</button></div><div data-step-index="9002"><p>切对话后的最终回答。</p></div></div></div><fieldset>刚刚</fieldset></div>';
    document.body.appendChild(pane);
    // 仅等待 1 个微任务（0ms，未到任何 setTimeout(80)），验证已在 Paint 前同步折叠！
    await Promise.resolve();
    await Promise.resolve();
    return {
      foldedImmediately: pane.querySelector('[data-step-list]').getAttribute('data-kupa-folded'),
      hasBarImmediately: Boolean(pane.querySelector('[data-kupa-pf-bar="1"]')),
    };
  })()`);
  assert.equal(syncFoldCheck.foldedImmediately, 'true', '切换对话新挂载回复块必须在微任务阶段（Paint 前）即同步完成折叠');
  assert.equal(syncFoldCheck.hasBarImmediately, true, '切换对话首帧即应挂载执行过程折叠条');
  await evalJs(`document.getElementById('pane-switched-new')?.remove()`);

  // 场景 7d（v2.3.6 回归）：后台任务完成折叠行（「打包并安装 ... finished ›」）及其前序中间汇报必须一并收入「执行过程」
  const bgDoneCheck = await evalJs(`(async () => {
    const pane = document.createElement('div');
    pane.id = 'pane-bg-task-done';
    pane.setAttribute('data-testid', 'conversation-view');
    pane.innerHTML = '<div class="turn"><div data-testid="agent-response"><h6 class="sr-only">智能体回复</h6><div data-step-list="true"><div class="relative"><button type="button" data-testid="worked-for-collapsible">工作了 16 分钟 ›</button></div><div data-step-index="9101"><p>正在后台打包安装 V4.1 插件，完成后我将立即交付优化总结。</p></div><div data-step-index="9102"><button type="button" aria-expanded="false">打包并安装 PhantomWin V4.1 插件 finished ›</button></div><div data-step-index="9103"><p>V4.1 已全部完成并安装就绪。</p></div></div></div><fieldset>刚刚</fieldset></div>';
    document.body.appendChild(pane);
    await Promise.resolve();
    await Promise.resolve();
    const s9101 = pane.querySelector('[data-step-index="9101"]');
    const s9102 = pane.querySelector('[data-step-index="9102"]');
    const s9103 = pane.querySelector('[data-step-index="9103"]');
    const res = {
      folded: pane.querySelector('[data-step-list]').getAttribute('data-kupa-folded'),
      role9101: s9101.getAttribute('data-kupa-step-role'),
      role9102: s9102.getAttribute('data-kupa-step-role'),
      role9103: s9103.getAttribute('data-kupa-step-role'),
      hidden9101: getComputedStyle(s9101).display === 'none',
      hidden9102: getComputedStyle(s9102).display === 'none',
      visible9103: getComputedStyle(s9103).display !== 'none',
    };
    pane.remove();
    return res;
  })()`);
  assert.equal(bgDoneCheck.folded, 'true', '含后台任务完成行的完成轮次必须自动折叠');
  assert.equal(bgDoneCheck.role9101, 'process', '后台任务前的中间汇报必须归入 process 折叠隐藏');
  assert.equal(bgDoneCheck.role9102, 'process', '后台任务 finished 折叠行必须归入 process 折叠隐藏');
  assert.equal(bgDoneCheck.role9103, 'final', '最终正文答复必须保留为 final');
  assert.equal(bgDoneCheck.hidden9101, true);
  assert.equal(bgDoneCheck.hidden9102, true);
  assert.equal(bgDoneCheck.visible9103, true);
  console.log('Test 4c (v2.3.5/v2.3.6 后台任务悬停防弹跳 + 0ms 同步收纳 + 后台任务完成行归拢) PASSED');

  // 场景 8b（性能回归）：确认样式表已去除高开销 :has()，且流式字符更新不重复触碰已完成历史轮次
  const perfGuard = await evalJs(`(async () => {
    const styleText = document.getElementById('kupa-process-fold-style')?.textContent || '';
    const hasCssHas = styleText.includes(':has(');
    const planKeepExists = Boolean(document.querySelector('#turn-multi [data-kupa-plan-keep="1"]'));
    let historicAttrMutations = 0;
    const multiList = document.querySelector('#turn-multi [data-step-list]');
    const spy = new MutationObserver((recs) => { historicAttrMutations += recs.length; });
    spy.observe(multiList, { attributes: true, subtree: true, childList: true });
    // 向运行中轮次连续注入 10 次正文字符更新，验证历史已完成轮次零属性重写
    const streamP = document.querySelector('#turn-streaming [data-step-index="6021"] p');
    for (let i = 0; i < 10; i++) {
      streamP.firstChild.nodeValue += ' chunk' + i;
    }
    await new Promise((r) => setTimeout(r, 150));
    spy.disconnect();
    return { hasCssHas, planKeepExists, historicAttrMutations };
  })()`);
  assert.equal(perfGuard.hasCssHas, false, '样式表不得包含触发 Blink 全局失效的 :has() 选择器');
  assert.equal(perfGuard.planKeepExists, true, '含步骤卡的过程节点应通过 data-kupa-plan-keep 精准保留胶囊');
  assert.equal(perfGuard.historicAttrMutations, 0, '流式正文更新绝不可重复重写历史已完成轮次的 DOM 属性');
  console.log('Test 4d (去 :has() + 历史轮次零重复属性重写性能防线) PASSED');

  // 场景 8c（v2.3.14 P0 回归）：外层分屏槽位挂载运行中分屏绝不可击穿无关空闲分屏；planHostNode 失去步骤卡后必须清净 data-kupa-plan-keep
  const p0Guard = await evalJs(`(async () => {
    const outerSlot = document.createElement('div');
    outerSlot.className = 'split-slot';
    outerSlot.innerHTML = '<div data-testid="conversation-view" id="pane-new-busy"><div data-testid="agent-response"><h6 class="sr-only">智能体处理中</h6><div data-step-list="true"><div data-step-index="9801"><p>新分屏运行中...</p></div></div></div><button type="button" data-testid="input-cancel-button" style="display:inline-block">停止</button></div>';
    document.body.appendChild(outerSlot);
    await new Promise((r) => setTimeout(r, 140));
    const paneLeftStillFolded = document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded');
    outerSlot.remove();
    await new Promise((r) => setTimeout(r, 140));

    // 移除 #turn-multi 的步骤卡与胶囊，验证旧节点上的 data-kupa-plan-keep 必须清零
    const multiList = document.querySelector('#turn-multi [data-step-list]');
    const oldPlan = multiList.querySelector('[data-testid="step-plan"]');
    const oldChip = multiList.querySelector('[data-testid="step-plan-chip"]');
    const oldPlanParent = oldPlan?.parentElement;
    const oldChipParent = oldChip?.parentElement;
    oldPlan?.remove();
    oldChip?.remove();
    await new Promise((r) => setTimeout(r, 140));
    const leftoverPlanKeep = multiList.querySelectorAll('[data-kupa-plan-keep]').length;
    // 还原 DOM 以不影响后续断言
    if (oldChip && oldChipParent) oldChipParent.appendChild(oldChip);
    if (oldPlan && oldPlanParent) oldPlanParent.appendChild(oldPlan);
    await new Promise((r) => setTimeout(r, 140));
    return { paneLeftStillFolded, leftoverPlanKeep };
  })()`);
  assert.equal(p0Guard.paneLeftStillFolded, 'true', 'P0-2: 外层分屏槽位挂载运行中分屏绝不可跨屏解折叠空闲分屏末轮');
  assert.equal(p0Guard.leftoverPlanKeep, 0, 'P0-3: 步骤卡移除后必须彻底清理旧节点上的 data-kupa-plan-keep');
  console.log('Test 4e (v2.3.14 P0 分屏槽位隔离 + data-kupa-plan-keep 零残留回归) PASSED');

  // 场景 8d（v2.3.14 剪枝审批扫描回归）：窗格级轮外审批卡受保护，历史轮次残留审批卡绝不误阻末尾轮次折叠
  const pendingPruneGuard = await evalJs(`(async () => {
    const paneLeft = document.getElementById('pane-left');
    const outerCard = document.createElement('div');
    outerCard.setAttribute('data-testid', 'command-approval-card');
    outerCard.style.cssText = 'display:block;width:200px;height:40px;';
    outerCard.innerHTML = '<button type="button">批准执行</button>';
    paneLeft.appendChild(outerCard);
    await new Promise((r) => setTimeout(r, 140));
    const duringOuterCard = document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded');
    outerCard.remove();
    await new Promise((r) => setTimeout(r, 140));
    const afterOuterRemoved = document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded');

    // 在历史轮次 #turn-single-thought 的 agent-response 内挂一个旧审批卡，验证剪枝遍历直接跳过历史轮次、不影响本分屏末尾轮次 #turn-media-en 折叠
    const histCard = document.createElement('div');
    histCard.setAttribute('data-testid', 'permission-prompt-card');
    histCard.style.cssText = 'display:block;width:200px;height:40px;';
    histCard.innerHTML = '<button type="button">已处理</button>';
    document.querySelector('#turn-single-thought [data-testid="agent-response"]').appendChild(histCard);
    await new Promise((r) => setTimeout(r, 140));
    const lastStillFolded = document.querySelector('#turn-media-en [data-step-list]').getAttribute('data-kupa-folded');
    histCard.remove();
    await new Promise((r) => setTimeout(r, 140));
    return { duringOuterCard, afterOuterRemoved, lastStillFolded };
  })()`);
  assert.equal(pendingPruneGuard.duringOuterCard, null, '剪枝扫描仍必须命中窗格内、轮次之外的审批卡片并保护末尾轮次');
  assert.equal(pendingPruneGuard.afterOuterRemoved, 'true', '窗格审批卡片移除后末尾轮次必须自动重新折叠');
  assert.equal(pendingPruneGuard.lastStillFolded, 'true', '历史轮次内的旧审批节点绝不可阻断末尾轮次折叠');
  console.log('Test 4f (v2.3.14 剪枝等待确认扫描回归) PASSED');

  // 场景 8e（P0-6 + P0-7 + P1 user-message-content 剪枝 + P2 data-kupa-plan-hide 性能专项回归）
  const perfV2317 = await evalJs(`(async () => {
    const styleText = document.getElementById('kupa-process-fold-style')?.textContent || '';
    const hasUniversalNotPlan = styleText.includes(':not([data-testid="step-plan"])');
    const hasPlanHideRule = styleText.includes('[data-kupa-plan-hide="1"]');

    // P2: 在 #turn-multi 的 planHostNode 内新增非步骤卡兄弟节点，验证标上 data-kupa-plan-hide="1" 且折叠态隐藏、展开态显示
    const multiList = document.querySelector('#turn-multi [data-step-list]');
    const planHost = multiList.querySelector('[data-kupa-step-role="process-with-plan"]');
    const extraWorkNote = document.createElement('div');
    extraWorkNote.id = 'extra-plan-host-sibling';
    extraWorkNote.textContent = '非步骤卡工作日志';
    planHost.appendChild(extraWorkNote);
    await new Promise((r) => setTimeout(r, 140));
    const extraHideAttr = extraWorkNote.getAttribute('data-kupa-plan-hide');
    const extraHiddenWhenFolded = getComputedStyle(extraWorkNote).display === 'none';
    multiList.querySelector('.kupa-pf-btn').click();
    await new Promise((r) => setTimeout(r, 60));
    const extraVisibleWhenExpanded = getComputedStyle(extraWorkNote).display !== 'none';
    multiList.querySelector('.kupa-pf-btn').click();
    await new Promise((r) => setTimeout(r, 60));
    extraWorkNote.remove();

    // P1: hasVisiblePendingPromptInScope 剪枝必须跳过真实用户消息 [data-testid="user-message-content"]
    const paneLeft = document.getElementById('pane-left');
    const userMsg = document.createElement('div');
    userMsg.setAttribute('data-testid', 'user-message-content');
    userMsg.innerHTML = '<div data-testid="question-fake-card" style="display:block;width:120px;height:32px;"><button type="button">用户引用的旧卡片</button></div>';
    paneLeft.insertBefore(userMsg, paneLeft.firstChild);
    window.__agProcessFoldScan();
    const leftFoldedWithUserMsg = document.querySelector('#turn-pane-left [data-step-list]').getAttribute('data-kupa-folded');
    userMsg.remove();

    // P0-6: 虚拟滚动列表/行容器的 style(transform/height) 抖动与 class 变更绝不可对含 agent-response 的容器调 OUTER_PENDING_PROMPT_QUERY
    const paneHistory = document.getElementById('pane-history');
    const listWrap = document.createElement('div');
    listWrap.id = 'virt-list-wrap';
    while (paneHistory.firstChild) listWrap.appendChild(paneHistory.firstChild);
    paneHistory.appendChild(listWrap);
    await new Promise((r) => setTimeout(r, 140));

    let outerPromptQsaCount = 0;
    const origQsa = Element.prototype.querySelectorAll;
    Element.prototype.querySelectorAll = function(sel) {
      if (typeof sel === 'string' && sel.includes('approval') && (this === listWrap || this.classList?.contains('turn'))) {
        outerPromptQsaCount++;
      }
      return origQsa.call(this, sel);
    };
    const turnMulti = document.getElementById('turn-multi');
    for (let i = 0; i < 20; i++) {
      listWrap.style.height = (2000 + i * 10) + 'px';
      turnMulti.style.transform = 'translateY(' + (i * 12) + 'px)';
    }
    listWrap.classList.toggle('is-scrolling');
    listWrap.classList.toggle('is-scrolling');
    await new Promise((r) => setTimeout(r, 140));
    Element.prototype.querySelectorAll = origQsa;

    // P0-7: 虚拟滚动向上挂载历史轮次 + 同帧卸载非末轮历史轮次：微任务内绝不绕过防抖强同步回流，防抖后正常折叠
    const tempRemovedTurn = document.createElement('div');
    tempRemovedTurn.className = 'turn';
    tempRemovedTurn.innerHTML = '<div data-testid="agent-response"><h6 class="sr-only">智能体回复</h6><div data-step-list="true"><div data-step-index="8801"><p>旧占位轮次</p></div></div></div><fieldset>10分钟前</fieldset>';
    listWrap.insertBefore(tempRemovedTurn, listWrap.firstChild);
    await new Promise((r) => setTimeout(r, 140));

    let microtaskRectCalls = 0;
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function() {
      microtaskRectCalls++;
      return origRect.call(this);
    };
    const virtMountedTurn = document.createElement('div');
    virtMountedTurn.id = 'virt-mounted-turn';
    virtMountedTurn.className = 'turn';
    virtMountedTurn.innerHTML = '<div data-testid="agent-response"><h6 class="sr-only">智能体回复</h6><div data-step-list="true"><div data-step-index="8901"><p>虚拟滚动回看中间汇报...</p></div><div class="relative"><button type="button" data-testid="worked-for-collapsible">工作了 4 秒 ›</button></div><div data-step-index="8902"><p>虚拟滚动回看最终答复。</p></div></div></div><fieldset>9分钟前</fieldset>';
    listWrap.insertBefore(virtMountedTurn, listWrap.firstChild);
    tempRemovedTurn.remove();
    await Promise.resolve();
    await Promise.resolve();
    const foldedInMicrotask = virtMountedTurn.querySelector('[data-step-list]').getAttribute('data-kupa-folded');
    const rectsInMicrotask = microtaskRectCalls;
    Element.prototype.getBoundingClientRect = origRect;

    await new Promise((r) => setTimeout(r, 150));
    const foldedAfterDebounce = virtMountedTurn.querySelector('[data-step-list]').getAttribute('data-kupa-folded');
    virtMountedTurn.remove();
    while (listWrap.firstChild) paneHistory.appendChild(listWrap.firstChild);
    listWrap.remove();
    await new Promise((r) => setTimeout(r, 140));

    return {
      hasUniversalNotPlan,
      hasPlanHideRule,
      extraHideAttr,
      extraHiddenWhenFolded,
      extraVisibleWhenExpanded,
      leftFoldedWithUserMsg,
      outerPromptQsaCount,
      foldedInMicrotask,
      rectsInMicrotask,
      foldedAfterDebounce,
    };
  })()`);
  assert.equal(perfV2317.hasUniversalNotPlan, false, 'P2: 样式表不得保留落入 Blink 通用规则桶的 :not([data-testid="step-plan"])');
  assert.equal(perfV2317.hasPlanHideRule, true, 'P2: 样式表应使用 [data-kupa-plan-hide="1"] 精准隐藏非步骤卡子节点');
  assert.equal(perfV2317.extraHideAttr, '1', 'P2: planHostNode 内非步骤卡兄弟节点必须标上 data-kupa-plan-hide="1"');
  assert.equal(perfV2317.extraHiddenWhenFolded, true, 'P2: 折叠态下非步骤卡兄弟节点必须隐藏');
  assert.equal(perfV2317.extraVisibleWhenExpanded, true, 'P2: 展开态下非步骤卡兄弟节点必须恢复可见');
  assert.equal(perfV2317.leftFoldedWithUserMsg, 'true', 'P1: hasVisiblePendingPromptInScope 必须剪枝跳过 user-message-content');
  assert.equal(perfV2317.outerPromptQsaCount, 0, 'P0-6: 含 agent-response 的列表/行容器纯几何 style 与 class 抖动绝不可调用 OUTER_PENDING_PROMPT_QUERY');
  assert.equal(perfV2317.foldedInMicrotask, null, 'P0-7: 虚拟滚动挂载历史轮次不得绕过防抖在滚动微任务内强同步折叠');
  assert.equal(perfV2317.rectsInMicrotask, 0, 'P0-7: 虚拟滚动微任务阶段不得触发 getBoundingClientRect 强制同步回流');
  assert.equal(perfV2317.foldedAfterDebounce, 'true', 'P0-7: 虚拟滚动挂载历史轮次在防抖周期后必须正常自动折叠');
  console.log('Test 4g (P0-6 外部样式去重过滤 + P0-7 虚拟滚动防回流 + P1 user-message-content 剪枝 + P2 plan-hide) PASSED');

  // 场景 8b：工具输出默认折叠（mcp-tool-step / run-command-step），用户手动展开不被覆盖，待审批/报错不误折，已完成轮次纳入执行过程
  const toolCollapseCheck = await evalJs(`(async () => {
    const pane = document.getElementById('pane-left');
    const makeToolStep = (testId, title, { expanded = true, approval = false, error = false } = {}) => {
      const step = document.createElement('div');
      step.className = 'flex flex-col';
      step.setAttribute('data-testid', testId);
      const header = document.createElement('div');
      header.setAttribute('role', 'button');
      header.setAttribute('tabindex', '0');
      header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      header.textContent = title;
      const body = document.createElement('div');
      body.className = 'tool-out';
      body.style.display = expanded ? 'block' : 'none';
      body.innerHTML = '<pre>{"ok":true,"windows":["Antigravity"]}</pre>';
      if (approval) {
        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.textContent = 'Allow';
        approveBtn.style.cssText = 'display:inline-block;width:64px;height:24px;';
        body.appendChild(approveBtn);
      }
      if (error) {
        const err = document.createElement('div');
        err.setAttribute('role', 'alert');
        err.style.cssText = 'display:block;width:120px;height:20px;';
        err.textContent = 'Command failed';
        body.appendChild(err);
      }
      header.addEventListener('click', () => {
        const cur = header.getAttribute('aria-expanded') === 'true';
        header.setAttribute('aria-expanded', cur ? 'false' : 'true');
        body.style.display = cur ? 'none' : 'block';
      });
      step.appendChild(header);
      step.appendChild(body);
      return { step, header, body };
    };

    // 1) 流式运行中的对话轮次：mcp-tool-step 自动折叠，含 Allow 按钮的 run-command-step 与含 alert 的工具步骤保持展开
    const liveTurn = document.createElement('div');
    liveTurn.id = 'turn-tool-live';
    const liveResp = document.createElement('div');
    liveResp.setAttribute('data-testid', 'agent-response');
    const liveH6 = document.createElement('h6');
    liveH6.textContent = '思考中';
    const liveList = document.createElement('div');
    liveList.setAttribute('data-step-list', 'true');
    const mcp = makeToolStep('mcp-tool-step', 'list_windows · phantom-win_phantom-win', { expanded: true });
    const cmdWait = makeToolStep('run-command-step', 'npm test', { expanded: true, approval: true });
    const cmdErr = makeToolStep('mcp-tool-step', 'broken_tool', { expanded: true, error: true });
    const w1 = document.createElement('div'); w1.setAttribute('data-step-index', '1'); w1.appendChild(mcp.step);
    const w2 = document.createElement('div'); w2.setAttribute('data-step-index', '2'); w2.appendChild(cmdWait.step);
    const w3 = document.createElement('div'); w3.setAttribute('data-step-index', '3'); w3.appendChild(cmdErr.step);
    liveList.appendChild(w1); liveList.appendChild(w2); liveList.appendChild(w3);
    liveResp.appendChild(liveH6); liveResp.appendChild(liveList);
    liveTurn.appendChild(liveResp);
    pane.appendChild(liveTurn);
    await new Promise((r) => setTimeout(r, 140));

    const mcpCollapsedByDefault = mcp.header.getAttribute('aria-expanded');
    const cmdWaitKeptOpen = cmdWait.header.getAttribute('aria-expanded');
    const cmdErrKeptOpen = cmdErr.header.getAttribute('aria-expanded');

    // 2) 用户主动点击 mcp-tool-step 展开查看输出 -> 不得被后续扫描再次收起
    mcp.header.click();
    window.__agProcessFoldScan();
    await new Promise((r) => setTimeout(r, 120));
    const mcpStaysOpenAfterUserClick = mcp.header.getAttribute('aria-expanded');

    // 3) 审批按钮消失后，原本待审批的 run-command-step 自动折叠
    cmdWait.body.querySelector('button').remove();
    window.__agProcessFoldScan();
    await new Promise((r) => setTimeout(r, 120));
    const cmdCollapsedAfterApproval = cmdWait.header.getAttribute('aria-expanded');

    // 4) 已完成回合包含思考步骤 + 独立 mcp-tool-step（内含 <pre> 输出）+ 最终回复 -> 整体应纳入「执行过程」折叠
    const doneTurn = document.createElement('div');
    doneTurn.id = 'turn-tool-done';
    const doneResp = document.createElement('div');
    doneResp.setAttribute('data-testid', 'agent-response');
    doneResp.innerHTML = '<h6>智能体回复</h6><div data-step-list="true"><div data-step-index="1"><button type="button" data-testid="worked-for-collapsible">思考了 2 秒</button></div></div>';
    const doneList = doneResp.querySelector('[data-step-list="true"]');
    const doneMcp = makeToolStep('mcp-tool-step', 'list_windows · phantom-win_phantom-win', { expanded: true });
    const doneStep2 = document.createElement('div');
    doneStep2.setAttribute('data-step-index', '2');
    doneStep2.appendChild(doneMcp.step);
    const doneFinal = document.createElement('div');
    doneFinal.setAttribute('data-step-index', '3');
    doneFinal.innerHTML = '<div data-testid="planner-response-text"><p>窗口列表检查完成。</p></div>';
    doneList.appendChild(doneStep2);
    doneList.appendChild(doneFinal);
    const doneFooter = document.createElement('fieldset');
    doneTurn.appendChild(doneResp);
    doneTurn.appendChild(doneFooter);
    pane.appendChild(doneTurn);
    await new Promise((r) => setTimeout(r, 140));

    const doneFolded = doneList.getAttribute('data-kupa-folded');
    const doneStep2Role = doneStep2.getAttribute('data-kupa-step-role');
    const doneMcpExpanded = doneMcp.header.getAttribute('aria-expanded');

    liveTurn.remove();
    doneTurn.remove();
    await new Promise((r) => setTimeout(r, 100));

    return {
      mcpCollapsedByDefault,
      cmdWaitKeptOpen,
      cmdErrKeptOpen,
      mcpStaysOpenAfterUserClick,
      cmdCollapsedAfterApproval,
      doneFolded,
      doneStep2Role,
      doneMcpExpanded,
    };
  })()`);
  assert.equal(toolCollapseCheck.mcpCollapsedByDefault, 'false', '流式/挂载时自动展开的 mcp-tool-step 必须默认收起');
  assert.equal(toolCollapseCheck.cmdWaitKeptOpen, 'true', '包含 Allow 审批按钮的 run-command-step 不得自动收起');
  assert.equal(toolCollapseCheck.cmdErrKeptOpen, 'true', '包含错误告警的工具步骤不得自动收起');
  assert.equal(toolCollapseCheck.mcpStaysOpenAfterUserClick, 'true', '用户手动点击展开工具输出后不得被再次自动折叠');
  assert.equal(toolCollapseCheck.cmdCollapsedAfterApproval, 'false', '审批按钮消失后原本自动展开的命令输出应自动收起');
  assert.equal(toolCollapseCheck.doneFolded, 'true', '包含独立 mcp-tool-step(<pre>) 的已完成回合必须正常折叠');
  assert.equal(toolCollapseCheck.doneStep2Role, 'process', '含 <pre> 输出的独立 mcp-tool-step 应归类为 process 而非正文交付');
  assert.equal(toolCollapseCheck.doneMcpExpanded, 'false', '已完成回合内的 mcp-tool-step 也应处于默认收起态');
  console.log('Test 4h (工具输出默认收起、待审批/错误豁免、用户手点尊重与过程收纳) PASSED');

  // 场景 9：热关闭 -> 零残留卸载 -> 再热开启重注入恢复（ON -> OFF -> ON 完整闭环 + P1 settlePollTimer 历史卡片防空转 & document.hidden 守卫）
  await evalJs(`window.__kupaSetFeatures({ processFold: false })`);
  await new Promise((r) => setTimeout(r, 100));
  const afterDestroy = await evalJs(`({
    installed: Boolean(window.__agProcessFoldInstalled),
    styleExists: Boolean(document.getElementById('kupa-process-fold-style')),
    barCount: document.querySelectorAll('[data-kupa-pf-bar="1"]').length,
    foldedCount: document.querySelectorAll('[data-kupa-folded]').length,
    roleCount: document.querySelectorAll('[data-kupa-step-role]').length,
    planKeepCount: document.querySelectorAll('[data-kupa-plan-keep]').length,
    planHideCount: document.querySelectorAll('[data-kupa-plan-hide]').length,
  })`);
  assert.deepEqual(afterDestroy, { installed: false, styleExists: false, barCount: 0, foldedCount: 0, roleCount: 0, planKeepCount: 0, planHideCount: 0 });

  await evalJs(`(() => {
    window.__testActiveIntervals = new Set();
    window.__origSetInterval = window.setInterval.bind(window);
    window.__origClearInterval = window.clearInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      const id = window.__origSetInterval(fn, ms, ...args);
      if (ms === 1200) window.__testActiveIntervals.add(id);
      return id;
    };
    window.clearInterval = (id) => {
      window.__testActiveIntervals.delete(id);
      return window.__origClearInterval(id);
    };
  })()`);
  await evalJs(`window.__kupaSetFeatures({ processFold: true })`);
  await evalJs(processFoldSrc);
  await new Promise((r) => setTimeout(r, 120));

  const pollGuardCheck = await evalJs(`(async () => {
    const multiFolded = document.querySelector('#turn-multi [data-step-list]').getAttribute('data-kupa-folded');
    // 1) 当前 #turn-streaming 处于运行态：应有 1 个 1200ms settlePollTimer
    const intervalsWhileActive = window.__testActiveIntervals.size;
    // 2) 模拟窗口隐藏：settlePollTimer 必须自动暂停（活跃数为 0）
    let fakeHidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => fakeHidden });
    document.dispatchEvent(new Event('visibilitychange'));
    const intervalsWhileHidden = window.__testActiveIntervals.size;
    // 3) 窗口隐藏期间将 #turn-streaming 变为已完成，同时在历史轮次 #turn-single-thought 挂静态残留审批卡片
    const st = document.getElementById('turn-streaming');
    st.querySelector('h6').textContent = '智能体回复';
    document.getElementById('cancel-btn').style.display = 'none';
    const histCard = document.createElement('div');
    histCard.setAttribute('data-testid', 'permission-prompt-card');
    histCard.style.cssText = 'display:block;width:160px;height:36px;';
    histCard.innerHTML = '<button type="button">已处理</button>';
    document.querySelector('#turn-single-thought [data-testid="agent-response"]').appendChild(histCard);
    // 4) 模拟窗口切回可见：必须立即补扫并折叠 #turn-streaming，且历史卡片不得导致 settlePollTimer 永久空转！
    fakeHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 140));
    const streamingFoldedOnVisible = st.querySelector('[data-step-list]').getAttribute('data-kupa-folded');
    const intervalsWithHistCardOnly = window.__testActiveIntervals.size;
    histCard.remove();
    delete document.hidden;
    window.setInterval = window.__origSetInterval;
    window.clearInterval = window.__origClearInterval;
    return {
      installed: Boolean(window.__agProcessFoldInstalled),
      multiFolded,
      intervalsWhileActive,
      intervalsWhileHidden,
      streamingFoldedOnVisible,
      intervalsWithHistCardOnly,
    };
  })()`);
  assert.equal(pollGuardCheck.installed, true);
  assert.equal(pollGuardCheck.multiFolded, 'true');
  assert.equal(pollGuardCheck.intervalsWhileActive, 1, 'P1: 存在活跃运行轮次时应启动 1 个 settlePollTimer');
  assert.equal(pollGuardCheck.intervalsWhileHidden, 0, 'P1: document.hidden=true 时必须暂停 settlePollTimer 避免后台空转');
  assert.equal(pollGuardCheck.streamingFoldedOnVisible, 'true', 'P1: 切回可见时 visibilitychange 必须立即补扫并折叠已完成轮次');
  assert.equal(pollGuardCheck.intervalsWithHistCardOnly, 0, 'P1: 历史已完成轮次残留静态审批卡片绝不可导致 settlePollTimer 永久空转');
  console.log('Test 5 (ON -> OFF -> ON 零残留热卸载 + P1 settlePollTimer 隐藏停表与历史卡片防空转闭环) PASSED');
  console.log('ALL_PROCESS_FOLD_TESTS_PASSED');
} finally {
  try { ws.close(); } catch {}
  try { proc.kill(); } catch {}
  server.close();
  await new Promise((r) => setTimeout(r, 350));
  try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
}

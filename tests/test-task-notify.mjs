import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN_ROOT = __H_ROOT;
const TASK_NOTIFY_JS = readFileSync(join(PLUGIN_ROOT, 'lib', 'cdp-task-notify.js'), 'utf8');

const browserExe = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));
assert.ok(browserExe, '需要本地 Edge/Chrome 执行无头浏览器 E2E 测试');

async function cdpCall(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === id) {
        ws.removeEventListener('message', onMsg);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result || {});
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const html = `<!doctype html><html><body>
<aside id="sidebar">
  <div data-testid="conversation-row-sidebar" id="other-sidebar-row">
    <span data-testid="status-loading-spinner" style="display:inline-block;width:10px;height:10px;"></span>
  </div>
</aside>
<main id="chat" data-testid="conversation-view" data-cascade-id="11111111-1111-1111-1111-111111111111">
  <button id="ordinary-btn">确认</button>
  <div id="composer"></div>
  <div id="turn-area"></div>
</main>
<section id="overview" data-testid="overview-panel"></section>
</body></html>`;

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const cdpPort = 19220 + Math.floor(Math.random() * 500);
const userDataDir = mkdtempSync(join(tmpdir(), 'kupa-tn-edge-'));
const proc = spawn(
  browserExe,
  ['--headless=new', '--disable-gpu', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check', `http://127.0.0.1:${port}/`],
  { stdio: 'ignore', windowsHide: true }
);

let ws = null;
try {
  let wsUrl = '';
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.includes(`127.0.0.1:${port}`));
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
  }
  assert.ok(wsUrl, '无法连接无头浏览器 CDP');

  ws = new WebSocket(wsUrl);
  await new Promise((r, rej) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', rej, { once: true }); });

  let seq = 1;
  const evalJs = async (expression) => {
    const res = await cdpCall(ws, seq++, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  };

  for (let i = 0; i < 40; i++) {
    const ready = await evalJs(`Boolean(document.readyState === 'complete' && document.getElementById('composer'))`);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  await evalJs(`(() => {
    window.__emitted = [];
    window.__agTaskNotifyOnEmit = (e) => window.__emitted.push(e);
    window.__focused = false;
    document.hasFocus = () => window.__focused;
    window.__kupaFeatureListeners = new Set();
    window.__kupaOnFeaturesChange = (fn) => { window.__kupaFeatureListeners.add(fn); return () => window.__kupaFeatureListeners.delete(fn); };
    window.__kupaFeatures = {
      taskNotify: true,
      taskNotifyMinSec: 3,
      taskNotifySettleMs: 900,
      taskNotifyStageSettleMs: 2200,
    };
  })()`);

  await evalJs(TASK_NOTIFY_JS);

  // Test 1: Ordinary button outside approval container & unrelated sidebar spinner stay silent
  const t1 = await evalJs(`(async () => {
    await new Promise(r => setTimeout(r, 600));
    return window.__emitted.length;
  })()`);
  assert.equal(t1, 0, '普通按钮与侧栏无关对话转圈不应触发任何通知');
  console.log('PASS: 1. Ordinary button & unrelated sidebar spinner stay silent');

  // Test 2: Focused window stays silent on long task
  const t2 = await evalJs(`(async () => {
    window.__focused = true;
    const btn = document.createElement('button');
    btn.setAttribute('data-testid', 'input-cancel-button');
    btn.textContent = 'Stop';
    document.getElementById('composer').appendChild(btn);
    await new Promise(r => setTimeout(r, 3300));
    btn.remove();
    await new Promise(r => setTimeout(r, 1200));
    return window.__emitted.length;
  })()`);
  assert.equal(t2, 0);
  console.log('PASS: 2. Focused window stays silent on task completion');

  // Test 3: Stage handoff + active subagent/background task + brief pause MUST NOT trigger premature done alert!
  const t3 = await evalJs(`(async () => {
    window.__focused = false;
    const btn = document.createElement('button');
    btn.setAttribute('data-testid', 'input-cancel-button');
    btn.textContent = 'Stop';
    document.getElementById('composer').appendChild(btn);

    const stepChip = document.createElement('button');
    stepChip.setAttribute('data-testid', 'step-plan-chip');
    stepChip.textContent = '2/4 个步骤';
    document.getElementById('turn-area').appendChild(stepChip);

    await new Promise(r => setTimeout(r, 3200));

    // 主智能体暂停，交给子智能体与后台任务执行 -> 取消按钮消失但 subagent-stop & status-task-running 仍在！
    const subStop = document.createElement('button');
    subStop.setAttribute('data-testid', 'subagent-stop');
    subStop.textContent = 'Stop Subagent';
    const bgTask = document.createElement('span');
    bgTask.setAttribute('data-testid', 'status-task-running');
    bgTask.textContent = 'Running';
    document.getElementById('overview').appendChild(subStop);
    document.getElementById('overview').appendChild(bgTask);
    btn.remove();
    await new Promise(r => setTimeout(r, 1500));
    const duringSubagent = window.__emitted.length;

    // 子智能体和后台任务刚结束，步骤仍为 2/4，过了 1.2s (< 2.2s stageSettle) 主智能体唤醒继续下一步 -> 仍不能误报！
    subStop.remove();
    bgTask.remove();
    await new Promise(r => setTimeout(r, 1200));
    const duringStageGap = window.__emitted.length;
    document.getElementById('composer').appendChild(btn);
    stepChip.textContent = '4/4 个步骤';
    await new Promise(r => setTimeout(r, 600));

    // 真正全部完成后移去取消按钮，等待超过 settleMs (900ms) + 350ms 防抖 -> 准确弹出 1 次完成提醒！
    btn.remove();
    await new Promise(r => setTimeout(r, 1700));
    stepChip.remove();
    return { duringSubagent, duringStageGap, afterFinal: window.__emitted.slice() };
  })()`);
  assert.equal(t3.duringSubagent, 0, '子智能体/后台任务运行期间绝不能误报完成');
  assert.equal(t3.duringStageGap, 0, '阶段交接间隙绝不能误报完成');
  assert.equal(t3.afterFinal.length, 1, '全部真正完成后应准确提醒 1 次');
  assert.equal(t3.afterFinal[0].kind, 'done');
  console.log('PASS: 3. Stage handoff & active subagent/background task never emit premature done alert');

  // Test 4: Switching conversations while running MUST NOT emit false done alert
  const t4 = await evalJs(`(async () => {
    window.__focused = false;
    const chat = document.getElementById('chat');
    const btn = document.createElement('button');
    btn.setAttribute('data-testid', 'input-cancel-button');
    btn.textContent = 'Stop';
    document.getElementById('composer').appendChild(btn);
    await new Promise(r => setTimeout(r, 3200));
    // 切到另一段空闲会话
    chat.setAttribute('data-cascade-id', '22222222-2222-2222-2222-222222222222');
    btn.remove();
    await new Promise(r => setTimeout(r, 1300));
    return window.__emitted.length;
  })()`);
  assert.equal(t4, 1, '切换会话标签绝不能误判为任务完成');
  console.log('PASS: 4. Switching conversations during running task stays silent');

  // Test 5: Long task pausing into approval card emits ONLY approval (never both done + approval!)
  const t5 = await evalJs(`(async () => {
    window.__focused = false;
    const btn = document.createElement('button');
    btn.setAttribute('data-testid', 'input-cancel-button');
    btn.textContent = 'Stop';
    document.getElementById('composer').appendChild(btn);
    await new Promise(r => setTimeout(r, 3200));
    const card = document.createElement('div');
    card.setAttribute('data-testid', 'tool-approval-card');
    const allowBtn = document.createElement('button');
    allowBtn.textContent = '允许';
    card.appendChild(allowBtn);
    document.getElementById('turn-area').appendChild(card);
    btn.remove();
    await new Promise(r => setTimeout(r, 1200));
    card.remove();
    await new Promise(r => setTimeout(r, 400));
    return window.__emitted.slice();
  })()`);
  assert.equal(t5.length, 2, '长任务转审批时绝不能同时触发完成和审批双响');
  assert.equal(t5[1].kind, 'approval');
  console.log('PASS: 5. Long task transitioning to approval emits ONLY approval alert');

  // Test 6: Hot teardown closes AudioContext and cleans global hook
  const t6 = await evalJs(`(() => {
    window.__kupaFeatures.taskNotify = false;
    for (const fn of window.__kupaFeatureListeners) fn(window.__kupaFeatures);
    return { installed: window.__agTaskNotifyInstalled, hasTestHook: typeof window.__agTaskNotifyTestChime };
  })()`);
  assert.equal(t6.installed, false);
  assert.equal(t6.hasTestHook, 'undefined');
  console.log('PASS: 6. Zero-reload hot-toggle cleanly tears down task notifier & audio hook');
  console.log('\nALL 6 TASK NOTIFY E2E TESTS PASSED');
} finally {
  try { ws?.close(); } catch {}
  try { proc.kill(); } catch {}
  server.close();
  await new Promise((r) => setTimeout(r, 250));
  try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); } catch {}
}

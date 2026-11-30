import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const PLUGIN_ROOT = __H_ROOT;
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const require = createRequire(import.meta.url);

const {
  buildPredictionPrompt,
  clearPromptPredictCache,
  detectPreferredLanguage,
  invalidatePromptPredictions,
  predictNextPrompt,
  redactSecrets,
  sanitizePrediction,
} = await import(`file:///${PLUGIN_ROOT}/lib/prompt-predictor.mjs`);

const { createCdpBundleBuilder } = await import(`file:///${PLUGIN_ROOT}/lib/cdp-injector.mjs`);
const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

// ---------------------------------------------------------------------------
// 1. 隐私脱敏、语言识别、输出净化与模型回退单测
// ---------------------------------------------------------------------------
await test('redactSecrets 严格清理 API Key / GitHub Token / JWT / JSON 引号密码与残缺 PEM 私钥', async () => {
  const dirty =
    'Key sk-proj-1234567890abcdef12345678, google AIzaSyA12345678901234567890123, ' +
    'gh ghp_abcdefghijklmnopqrstuvwxyz123456, Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef1234567890, ' +
    '{"password": "JsonSecretPassword99", "api_key": "JsonApiKey8888"}, ' +
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtruncatedwithoutend';
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes('sk-proj-1234567890abcdef12345678'));
  assert.ok(!clean.includes('AIzaSyA12345678901234567890123'));
  assert.ok(!clean.includes('ghp_abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!clean.includes('JsonSecretPassword99'));
  assert.ok(!clean.includes('JsonApiKey8888'));
  assert.ok(!clean.includes('MIIEowIBAAKCAQEAtruncatedwithoutend'));
  assert.ok(clean.includes('[REDACTED]'));
});

await test('sanitizePrediction 拒绝代码围栏、多行回答、双向控制符、AI 客服语气、NONE 与复读', async () => {
  assert.equal(detectPreferredLanguage('帮我改一下这个按钮', '已修改完成'), 'zh-CN');
  assert.equal(detectPreferredLanguage('Fix the login bug', 'I fixed the login handler.'), 'en');

  assert.equal(sanitizePrediction('「跑一下单测确认没问题」'), '跑一下单测确认没问题');
  assert.equal(sanitizePrediction('建议：提交并推送改动'), '提交并推送改动');
  assert.equal(sanitizePrediction('```\nRun the unit tests\n```'), '', '必须拒绝代码围栏');
  assert.equal(sanitizePrediction('第一行\n第二行'), '', '必须拒绝多行输出');
  assert.equal(sanitizePrediction('正常文字\u202e反转'), '', '必须拒绝双向控制符');
  assert.equal(sanitizePrediction('NONE'), '');
  assert.equal(sanitizePrediction('无'), '');
  assert.equal(sanitizePrediction('好的，我可以帮你运行单元测试'), '');
  assert.equal(sanitizePrediction('Would you like me to commit these changes?'), '');
  assert.equal(sanitizePrediction('跑一下单测', { lastUser: '跑一下单测！' }), '');
  assert.equal(sanitizePrediction('a'.repeat(80)), '');
  const prompt = buildPredictionPrompt({ lastUser: '继续', lastAssistant: '已修复' });
  assert.ok(prompt.includes('<untrusted_transcript>'), '必须隔离不可信上下文');
});

await test('predictNextPrompt 支持热关闭失效拦截、极速模型降级、SHA256 缓存复用与并发去重', async () => {
  clearPromptPredictCache();
  let calls = 0;
  const calledModels = [];
  const lsRpcFn = async (method, body) => {
    assert.equal(method, 'GetModelResponse');
    calls++;
    calledModels.push(body.model);
    if (body.model === 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE') {
      throw Object.assign(new Error('model unsupported'), { status: 404 });
    }
    await new Promise((r) => setTimeout(r, 30));
    return { response: '“跑一下全量单测验证修复”' };
  };

  // 热关闭态直接拦截，0 RPC
  const rDisabled = await predictNextPrompt(
    { lastUser: 'a', lastAssistant: '已修复完成测试通过' },
    { lsRpcFn, isEnabledFn: () => false }
  );
  assert.equal(rDisabled.disabled, true);
  assert.equal(calls, 0);

  const payload = {
    conversationId: 'conv-1',
    turnKey: 'turn-1',
    lastUser: '把缓存过期逻辑修一下',
    lastAssistant: '已修复缓存 TTL 计算边界并更新了清理定时器。',
    changedSummary: '2 个文件已更改',
  };

  // 并发调用同 turnKey 应自动去重，仅触发一轮降级请求
  const [r1, r2] = await Promise.all([
    predictNextPrompt(payload, { lsRpcFn, isEnabledFn: () => true }),
    predictNextPrompt(payload, { lsRpcFn, isEnabledFn: () => true }),
  ]);
  assert.equal(r1.suggestion, '跑一下全量单测验证修复');
  assert.equal(r2.suggestion, '跑一下全量单测验证修复');
  assert.equal(r1.model, 'MODEL_GOOGLE_GEMINI_2_5_FLASH');
  assert.deepEqual(calledModels, ['MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', 'MODEL_GOOGLE_GEMINI_2_5_FLASH']);

  // 再次命中缓存，0 额外 RPC
  const r3 = await predictNextPrompt(payload, { lsRpcFn, isEnabledFn: () => true });
  assert.equal(r3.cached, true);
  assert.equal(calls, 2);

  // invalidatePromptPredictions 立即清空缓存并使旧版本失效
  invalidatePromptPredictions();
  const rSkip = await predictNextPrompt({ lastAssistant: 'OK' }, { lsRpcFn });
  assert.equal(rSkip.suggestion, '');
  assert.equal(rSkip.skipped, true);
  assert.equal(calls, 2);
});

await test('cn-core.cjs 严格布尔校验与损坏配置故障安全 + cdp-injector.mjs 按需裁剪', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-pp-state-'));
  try {
    const def = cnCore.readState(tmpDir);
    assert.equal(def.enablePromptPredict, true);
    assert.throws(
      () => cnCore.updateSettings({ enablePromptPredict: 'false' }, { dataDir: tmpDir }),
      /必须为布尔值/
    );
    cnCore.updateSettings({ enablePromptPredict: false }, { dataDir: tmpDir });
    assert.equal(cnCore.readState(tmpDir).enablePromptPredict, false);

    // 损坏 state.json 时必须故障安全暂停预测
    fs.writeFileSync(path.join(tmpDir, 'state.json'), '{broken json', 'utf8');
    assert.equal(cnCore.readState(tmpDir).enablePromptPredict, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const builder = createCdpBundleBuilder({ pluginRoot: PLUGIN_ROOT });
  const withPp = builder.buildBundle({ enablePromptPredict: true });
  new vm.Script(withPp.source, { filename: 'bundle-with-pp.js' });
  assert.ok(withPp.source.includes('__AG_PROMPT_PREDICT_START__'));
  assert.ok(!withPp.source.includes('__kupaAllowTestHost'), '生产注入包不得包含可写测试绕过标志');
  assert.equal(withPp.features.promptPredict, true);

  const withoutPp = builder.buildBundle({ enablePromptPredict: false });
  new vm.Script(withoutPp.source, { filename: 'bundle-without-pp.js' });
  assert.ok(!withoutPp.source.includes('__AG_PROMPT_PREDICT_START__'));
  assert.equal(withoutPp.features.promptPredict, false);
});

// ---------------------------------------------------------------------------
// 2. 真实 Chromium (Edge Headless) 端到端交互、防冲突、热卸载与动效实测
// ---------------------------------------------------------------------------
await test('真实 Chromium 下 Ghost Text 浮现、Tab 采纳、缓存重武装、Esc 忽略、弹窗/IME 防冲突与热卸载', async () => {
  assert.ok(fs.existsSync(EDGE_PATH), '需要本机 Edge 进行真实 Chromium 交互验证');
  const scriptSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'cdp-prompt-predict.js'), 'utf8');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-pp-edge-'));
  const proc = spawn(
    EDGE_PATH,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let port = 0;
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(portFile)) {
      port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0]);
      if (port > 0) break;
    }
    await sleep(100);
  }
  assert.ok(port > 0, 'Edge CDP 启动失败');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><style>
  :root { --background:#16171a; --foreground:#f4f4f5; --muted-foreground:#9ca3af; }
  body { margin:0; background:var(--background); color:var(--foreground); font-family:system-ui,sans-serif; padding:24px; }
  .relative { position:relative; }
  .w-full { width:100%; }
  .editor { min-height:40px; padding:8px; font-size:14px; line-height:24px; outline:none; border:1px solid #333; border-radius:8px; }
  .native-ph { pointer-events:none; position:absolute; left:8px; right:8px; top:8px; margin:0; line-height:24px; font-size:14px; opacity:0.6; }
  .listbox { position:fixed; top:10px; left:10px; width:160px; height:80px; background:#222; display:none; }
</style></head>
<body>
  <div id="thread">
    <div data-testid="user-message-content">把登录超时报错修一下</div>
    <div data-testid="agent-response">
      <h6 class="sr-only">智能体回复</h6>
      <div><button data-testid="thinking-collapsible-trigger">思考了 5 秒</button><div>SECRET_THINKING_SHOULD_NOT_LEAK</div></div>
      <div><p>已经修复登录接口超时逻辑，并补上了自动重试。</p></div>
      <div data-testid="turn-cards-container"><div data-testid="changed-files-card-header">3 个文件已更改 审查</div></div>
    </div>
  </div>
  <div data-testid="agent-input-box">
    <div class="relative w-full" id="composer-wrap">
      <div id="ed" class="editor" role="combobox" contenteditable="true"><p><br></p></div>
      <p id="native-ph" class="native-ph" data-lexical-placeholder="true">提问任何问题，使用 @ 提及，/ 执行操作</p>
    </div>
    <button id="cancel-btn" data-testid="input-cancel-button">取消</button>
  </div>
  <div id="popup-menu" role="listbox" class="listbox">Slash Command</div>
</body></html>`;

  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception');
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
      errors.push((m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.setDocumentContent', { frameId: target.id, html });
    await sleep(100);

    const evalRes = await send('Runtime.evaluate', {
      expression: `(async () => {
        window.__predictCalls = [];
        window.__kupaFeatures = { promptPredict: true };
        window.__kupaFeatureListeners = new Set();
        window.__kupaOnFeaturesChange = (fn) => { window.__kupaFeatureListeners.add(fn); return () => window.__kupaFeatureListeners.delete(fn); };
        window.__kupaSetFeatures = (next) => {
          window.__kupaFeatures = Object.assign({}, window.__kupaFeatures, next);
          if (window.__kupaFeatures.promptPredict === false && typeof window.__agPromptPredictDestroy === 'function') {
            window.__agPromptPredictDestroy();
          }
          for (const fn of window.__kupaFeatureListeners) fn(window.__kupaFeatures);
        };
        window.__kupadeskDesktopBridge = {
          invoke: async (action, payload) => {
            if (action === 'prompt.predict') {
              window.__predictCalls.push(payload);
              return { ok: true, data: { suggestion: '跑一下登录单测验证', modelLabel: 'Gemini 2.5 Flash Lite' } };
            }
            return { ok: true, data: {} };
          }
        };

        // 注入模块
        ${scriptSrc}

        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const ed = document.getElementById('ed');
        const wrap = document.getElementById('composer-wrap');
        const ph = document.getElementById('native-ph');
        const popup = document.getElementById('popup-menu');

        // 1. 运行中（cancel-btn 存在）不得提前预测或展示幽灵字
        await sleep(600);
        const callsWhileRunning = window.__predictCalls.length;
        const overlayWhileRunning = wrap.getAttribute('data-kupa-ghost-active');

        // 2. 模拟 AI 完成回复：移除 cancel-btn
        document.getElementById('cancel-btn').remove();
        await sleep(650);

        const ghostEl = wrap.querySelector('[data-kupa-prompt-ghost="1"]');
        const ghostVisible = ghostEl && ghostEl.getAttribute('data-state') === 'visible';
        const ghostText = ghostEl ? ghostEl.querySelector('.kupa-ghost-text')?.textContent : '';
        const phOpacityWhileGhost = getComputedStyle(ph).opacity;
        const firstPayload = window.__predictCalls[0] || {};
        const leakedThinking = String(firstPayload.lastAssistant || '').includes('SECRET_THINKING_SHOULD_NOT_LEAK');
        const hasChangedSummary = String(firstPayload.changedSummary || '').includes('3 个文件已更改');

        // 3. 弹窗打开时按 Tab 不得劫持
        ed.focus();
        popup.style.display = 'block';
        ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        await sleep(40);
        const textWithPopup = ed.innerText.trim();
        popup.style.display = 'none';

        // 4. Shift+Tab 不得采纳
        ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        await sleep(40);
        const textAfterShiftTab = ed.innerText.trim();

        // 5. 中文 IME 组合输入期间按 Tab 不得采纳
        ed.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        await sleep(30);
        const visibleDuringIme = ghostEl.getAttribute('data-state');
        ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        ed.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await sleep(80);

        // 6. 正常按 Tab 采纳进 contenteditable
        ed.focus();
        ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        await sleep(180);
        const textAfterTab = ed.innerText.trim();
        const stateAfterTab = ghostEl.getAttribute('data-state');

        // 7. 模拟 React Lexical 卸载旧占位符并重新挂载新 <p data-lexical-placeholder="true">（真实线上重影根因回归！）
        ph.remove();
        ed.innerHTML = '<p><br></p>';
        const remountedPh = document.createElement('p');
        remountedPh.className = 'native-ph';
        remountedPh.setAttribute('data-lexical-placeholder', 'true');
        remountedPh.textContent = '提问任何问题，使用 @ 提及，/ 执行操作';
        wrap.appendChild(remountedPh);
        ed.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(140);
        const callsAfterRearm = window.__predictCalls.length;
        const stateAfterRearm = ghostEl.getAttribute('data-state');
        const remountedPhOpacity = getComputedStyle(remountedPh).opacity;
        const remountedPhVisibility = getComputedStyle(remountedPh).visibility;

        // 8. 按 Esc 忽略本轮预测
        ed.focus();
        ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await sleep(60);
        const stateAfterEsc = ghostEl.getAttribute('data-state');
        const activeAttrAfterEsc = wrap.getAttribute('data-kupa-ghost-active');

        // 9. 热关闭：彻底清理 DOM、样式与全局标志
        window.__kupaSetFeatures({ promptPredict: false });
        await sleep(50);
        const installedAfterDestroy = Boolean(window.__agPromptPredictInstalled);
        const overlayAfterDestroy = Boolean(document.querySelector('[data-kupa-prompt-ghost="1"]'));
        const styleAfterDestroy = Boolean(document.getElementById('kupa-prompt-predict-style'));

        return {
          callsWhileRunning,
          overlayWhileRunning,
          ghostVisible,
          ghostText,
          phOpacityWhileGhost,
          leakedThinking,
          hasChangedSummary,
          textWithPopup,
          textAfterShiftTab,
          visibleDuringIme,
          textAfterTab,
          stateAfterTab,
          callsAfterRearm,
          stateAfterRearm,
          remountedPhOpacity,
          remountedPhVisibility,
          stateAfterEsc,
          activeAttrAfterEsc,
          installedAfterDestroy,
          overlayAfterDestroy,
          styleAfterDestroy,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    assert.equal(evalRes.exceptionDetails, undefined, JSON.stringify(evalRes.exceptionDetails));
    const r = evalRes.result.value;
    assert.equal(r.callsWhileRunning, 0, 'AI 运行中不应触发预测');
    assert.equal(r.overlayWhileRunning, null);
    assert.equal(r.ghostVisible, true, 'AI 结束后应平滑展示幽灵提示');
    assert.equal(r.ghostText, '跑一下登录单测验证');
    assert.equal(r.phOpacityWhileGhost, '0', '幽灵提示出现时原生占位符必须平滑淡出避免重影');
    assert.equal(r.leakedThinking, false, '绝不得把内部思考块混入预测上下文');
    assert.equal(r.hasChangedSummary, true, '应提取文件改动摘要辅助预测');
    assert.equal(r.textWithPopup, '', '存在下拉弹窗时 Tab 不得劫持');
    assert.equal(r.textAfterShiftTab, '', 'Shift+Tab 不得触发采纳');
    assert.equal(r.visibleDuringIme, 'hidden', 'IME 拼字时应立刻让位隐藏');
    assert.equal(r.textAfterTab, '跑一下登录单测验证', '按 Tab 应精准填入编辑器');
    assert.equal(r.stateAfterTab, 'hidden');
    assert.equal(r.callsAfterRearm, 1, '删空重武装必须 0ms 命中缓存，零重复调用');
    assert.equal(r.stateAfterRearm, 'visible');
    assert.equal(r.remountedPhOpacity, '0', 'React Lexical 重新挂载的新占位节点必须立刻隐藏，绝不重影');
    assert.equal(r.remountedPhVisibility, 'hidden', '新占位节点 visibility 必须为 hidden');
    assert.equal(r.stateAfterEsc, 'hidden');
    assert.equal(r.activeAttrAfterEsc, null);
    assert.equal(r.installedAfterDestroy, false);
    assert.equal(r.overlayAfterDestroy, false);
    assert.equal(r.styleAfterDestroy, false);
    assert.deepEqual(errors, [], '浏览器运行过程应零 console.error / 未捕获异常');
  } finally {
    try { ws.close(); } catch {}
    try { proc.kill(); } catch {}
    await sleep(250);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
});

console.log(`\nALL ${passed} PROMPT PREDICT TESTS PASSED!`);

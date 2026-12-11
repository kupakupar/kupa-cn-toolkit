import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './_helpers.mjs';
import {
  buildDialogueSnapshotPrompt,
  createPromptPredictorEngine,
  deriveEffortFromModelId,
  isValidPredictModelId,
  parseAgyModelsOutput,
  pickAutoPredictModel,
  redactSecrets,
  resolveAgyCliBinary,
  sanitizeSuggestion,
} from '../lib/prompt-predictor.mjs';
import { createCdpBundleBuilder } from '../lib/cdp-injector.mjs';
import { createSidecarController } from '../sidecars/prompt_panel/controller.mjs';

const require = createRequire(import.meta.url);
const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));
const runtimeConfig = require(path.join(PLUGIN_ROOT, 'lib/runtime-config.cjs'));

// ---------------------------------------------------------------------------
// 1. Pure parsers, model selection, redaction & output sanitization
// ---------------------------------------------------------------------------
{
  const sampleModels = [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-2-5-flash-image\tGemini Flash Image',
    'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  ].join('\n');
  const parsed = parseAgyModelsOutput(sampleModels);
  assert.equal(parsed.length, 4, '应过滤 Orchestrator 与 Image 模型');
  assert.equal(parsed.some((m) => /orchestrator|image/i.test(m.id)), false);
  assert.equal(pickAutoPredictModel(parsed), 'gemini-4-neon-low', '无 3.8-flash-low 时应首选 gemini-4-neon-low');
  assert.equal(
    pickAutoPredictModel([{ id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', effort: 'low' }, ...parsed]),
    'gemini-3.8-flash-low',
    '存在 3.8-flash-low 时应最优先选中'
  );
  assert.equal(deriveEffortFromModelId('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(deriveEffortFromModelId('custom-model'), 'low');
  assert.equal(isValidPredictModelId('auto'), true);
  assert.equal(isValidPredictModelId('gemini-4-neon-low'), true);
  assert.equal(isValidPredictModelId('--bad-flag'), false);
  assert.equal(isValidPredictModelId('bad model with space'), false);

  const redacted = redactSecrets(
    'key=sk-1234567890abcdef12345678 token="secret-value-1234" https://alice:superpass@example.com/path'
  );
  assert.equal(redacted.includes('sk-1234567890abcdef12345678'), false);
  assert.equal(redacted.includes('superpass'), false);
  assert.ok(redacted.includes('[REDACTED]'));

  assert.equal(sanitizeSuggestion('```text\n"提交并发布 v2.3.17"\n```'), '提交并发布 v2.3.17');
  assert.equal(sanitizeSuggestion('下一步建议：运行全量测试验证'), '运行全量测试验证');
  assert.equal(sanitizeSuggestion('NONE'), '');
  assert.equal(sanitizeSuggestion('暂无'), '');
  assert.equal(sanitizeSuggestion('好的，你可以继续运行测试'), '');
  assert.equal(sanitizeSuggestion('我建议你先检查日志'), '');
  assert.equal(sanitizeSuggestion('A'.repeat(80)), '');

  const binWin = resolveAgyCliBinary({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    homedir: 'C:\\Users\\demo',
    existsSyncFn: (p) => p.endsWith('magpie-agy-cli\\agy.exe') || p.endsWith('magpie-agy-cli/agy.exe'),
    spawnSyncFn: () => ({ status: 1, stdout: '' }),
  });
  assert.ok(binWin.includes('magpie-agy-cli'), 'Windows 下必须能自动识别 magpie-agy-cli\\agy.exe');

  const binOfficialWin = resolveAgyCliBinary({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    homedir: 'C:\\Users\\demo',
    existsSyncFn: (p) => p.endsWith('agy\\bin\\agy.exe') || p.endsWith('agy/bin/agy.exe'),
    spawnSyncFn: () => ({ status: 1, stdout: '' }),
  });
  assert.ok(binOfficialWin.includes('agy'), 'Windows 下必须能自动识别新版官方 %LOCALAPPDATA%\\agy\\bin\\agy.exe');

  const prompt = buildDialogueSnapshotPrompt({
    lastUser: '修复测试，token=ghp_1234567890abcdefghij1234',
    lastAssistant: '全部测试已通过，是否现在提交并打标签？',
    changedSummary: 'lib/prompt-predictor.mjs',
    recentUserPrompts: ['先检查门禁'],
  });
  assert.ok(prompt.includes('<dialogue_snapshot>'));
  assert.equal(prompt.includes('ghp_1234567890abcdefghij1234'), false, '发给 agy 的快照必须完成脱敏');
  console.log('Part 1 (模型解析、脱敏、清洗与多路径探测) PASSED');
}

// ---------------------------------------------------------------------------
// 2. Persistent `agy --input-format stream-json` worker lifecycle, cache, rotation & shutdown
// ---------------------------------------------------------------------------
{
  const spawned = [];
  function createFakeChild(cmd, args, opts) {
    const child = new EventEmitter();
    child.cmd = cmd;
    child.args = args;
    child.opts = opts;
    child.killed = false;
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.written = [];
    child.stdinEnded = false;
    child.killSignals = [];
    child.stdin = {
      write(chunk) {
        child.written.push(String(chunk));
        if (typeof child.onStdinWrite === 'function') child.onStdinWrite(String(chunk));
        return true;
      },
      end() {
        child.stdinEnded = true;
      },
      destroy() {},
    };
    child.stdout.destroy = () => {};
    child.stderr.destroy = () => {};
    child.kill = (sig) => {
      child.killSignals.push(sig);
      child.killed = true;
      if (child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('exit', 0));
      }
      return true;
    };
    spawned.push(child);
    return child;
  }

  let cfg = { enablePromptPredict: false, promptPredictModel: 'auto' };
  let turnBehavior = 'ok'; // 'ok' | 'error'
  let replyCounter = 0;

  const engine = createPromptPredictorEngine({
    getConfig: () => cfg,
    resolveBin: () => 'C:\\fake\\agy.exe',
    execFileImpl: async () => ({
      stdout: 'gemini-4-neon-low\tGemini 4 Neon (Low)\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n',
    }),
    spawnImpl: (cmd, args, opts) => {
      const child = createFakeChild(cmd, args, opts);
      let isFirstTurn = true;
      child.onStdinWrite = (rawLine) => {
        const msg = JSON.parse(rawLine.trim());
        assert.equal(msg.event, 'user');
        if (isFirstTurn) {
          isFirstTurn = false;
          setImmediate(() => {
            child.stdout.emit(
              'data',
              Buffer.from(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } })}\n`)
            );
          });
          return;
        }
        setImmediate(() => {
          if (turnBehavior === 'error') {
            child.stdout.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'simulated filter block' } })}\n`
              )
            );
            return;
          }
          replyCounter++;
          const text = replyCounter === 1 ? '提交并发布 v2.3.17' : '运行一次全量测试';
          child.stdout.emit(
            'data',
            Buffer.from(
              `${JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: text },
              })}\n`
            )
          );
          child.stdout.emit(
            'data',
            Buffer.from(
              `${JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', state: 'DONE', text_delta: '\n' },
              })}\n`
            )
          );
          child.stdout.emit(
            'data',
            Buffer.from(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: `${text}\n` } })}\n`)
          );
        });
      };
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon-low' } })}\n`));
      });
      return child;
    },
    maxTurnsPerWorker: 2,
    restartGraceMs: 10,
    turnTimeoutMs: 5000,
    warmupTimeoutMs: 5000,
  });

  // 默认关闭时零子进程
  engine.syncState();
  assert.equal(spawned.length, 0, '默认关闭时不得启动 agy 子进程');
  const offRes = await engine.predictNextPrompt({ turnKey: 'k0', lastAssistant: '已全部完成，是否提交？' });
  assert.equal(offRes.disabled, true);
  assert.equal(offRes.suggestion, '');

  // 开启后自动以官方 stream-json 协议在 tmpdir 启动并完成预热 + 推理
  cfg = { enablePromptPredict: true, promptPredictModel: 'auto' };
  const r1 = await engine.predictNextPrompt({
    turnKey: 'conv1:fp1',
    lastUser: '请帮我验证全部测试',
    lastAssistant: '全部测试通过，是否现在提交并发布 v2.3.17？',
  });
  assert.equal(r1.completed, true);
  assert.equal(r1.suggestion, '提交并发布 v2.3.17');
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, [
    '--model',
    'gemini-4-neon-low',
    '--effort',
    'low',
    '--disable-slash-commands',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]);
  assert.equal(spawned[0].opts.cwd, os.tmpdir(), 'agy 工作目录必须隔离在 os.tmpdir()');

  // 相同 turnKey 命中内存缓存（0 次新写入 stdin）
  const writesBeforeCache = spawned[0].written.length;
  const r1Cached = await engine.predictNextPrompt({
    turnKey: 'conv1:fp1',
    lastAssistant: '全部测试通过，是否现在提交并发布 v2.3.17？',
  });
  assert.equal(r1Cached.cached, true);
  assert.equal(r1Cached.suggestion, '提交并发布 v2.3.17');
  assert.equal(spawned[0].written.length, writesBeforeCache, '命中内存缓存不得重复消耗 agy 轮次');

  // 第 2 轮完成后触发 maxTurnsPerWorker=2 自动轮换新子进程
  const r2 = await engine.predictNextPrompt({
    turnKey: 'conv1:fp2',
    lastAssistant: '代码改动已写完，接下来需要验证回归。',
  });
  assert.equal(r2.completed, true);
  assert.equal(r2.suggestion, '运行一次全量测试');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawned[0].stdinEnded, true, '达到最大轮次后旧进程必须关闭 stdin 并退出');
  assert.equal(spawned.length, 2, '轮换后应自动拉起新的常驻 agy 进程');

  // 异常错误返回 completed: false 且写入 lastError
  turnBehavior = 'error';
  const rErr = await engine.predictNextPrompt({
    turnKey: 'conv1:fp-err',
    lastAssistant: '这是一段用于触发错误分支的模拟回复文本。',
  });
  assert.equal(rErr.completed, false);
  assert.equal(rErr.suggestion, '');
  assert.ok(engine.getStatus().lastError.includes('simulated filter block'));

  // 关闭开关立即终止常驻子进程
  cfg = { enablePromptPredict: false, promptPredictModel: 'auto' };
  engine.syncState();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawned[1].stdinEnded, true, '关闭开关必须立刻终止常驻 agy 进程');
  assert.equal(engine.getStatus().running, false);
  console.log('Part 2 (常驻 agy stream-json 预热、缓存、轮换与关停生命周期) PASSED');
}

// ---------------------------------------------------------------------------
// 3. cn-core.cjs + runtime-config.cjs + cdp-injector.mjs + controller.mjs 契约
// ---------------------------------------------------------------------------
{
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-predict-cfg-'));
  try {
    const st0 = cnCore.readState(tmpData);
    assert.equal(st0.enablePromptPredict, false, 'enablePromptPredict 默认必须关闭（opt-in）');
    assert.equal(st0.promptPredictModel, 'auto', 'promptPredictModel 默认必须为 auto');
    assert.equal(runtimeConfig.extractCdpFeatures({}).promptPredict, false, '空状态 extractCdpFeatures.promptPredict 必须默认 false');

    const builder = createCdpBundleBuilder({ pluginRoot: PLUGIN_ROOT });
    const bOff = builder.buildBundle({ ...st0, enablePromptPredict: false });
    assert.equal(bOff.source.includes('__AG_PROMPT_PREDICT_START__'), false, '关闭预知时不注入 cdp-prompt-predict.js');
    const bOn = builder.buildBundle({ ...st0, enablePromptPredict: true });
    assert.equal(bOn.source.includes('__AG_PROMPT_PREDICT_START__'), true, '开启预知时必须注入 cdp-prompt-predict.js');

    assert.throws(
      () => cnCore.updateSettings({ promptPredictModel: '--inject-flag' }, { dataDir: tmpData, manualDir: 'C:/missing' }),
      /无效的下一句预知模型标识/
    );

    let syncCalled = 0;
    let clearCalled = 0;
    const stubPredictor = {
      syncState: () => { syncCalled++; },
      clearCache: () => { clearCalled++; },
      getStatus: () => ({ enabled: true, available: true, running: true, warmed: true, activeModel: 'gemini-4-neon-low', cacheSize: 1, lastError: '' }),
      predictNextPrompt: async (d) => ({ completed: true, suggestion: `预测:${d.turnFp || 'ok'}` }),
      listModels: async () => ({ available: true, models: [{ id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' }] }),
    };
    const ctrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cnCore: {
        ...cnCore,
        readState: () => cnCore.readState(tmpData),
        inspectEnvironment: (o) => cnCore.inspectEnvironment({ ...o, dataDir: tmpData, manualDir: 'C:/missing' }),
        updateSettings: (p, o) => cnCore.updateSettings(p, { ...o, dataDir: tmpData, manualDir: 'C:/missing' }),
      },
      promptPredictor: stubPredictor,
    });

    await ctrl.handlePanelAction('cn.settings', { enablePromptPredict: true, promptPredictModel: 'gemini-4-neon-low' });
    assert.equal(syncCalled, 1, '切换预知开关/模型必须立即触发 promptPredictor.syncState()');
    assert.equal(clearCalled, 1, '切换模型必须清空旧模型预测缓存');

    const stateRes = await ctrl.handlePanelAction('state', { force: true });
    assert.equal(stateRes.promptPredict.activeModel, 'gemini-4-neon-low');
    const predRes = await ctrl.handlePanelAction('prompt.predict', { turnFp: 'abc', lastAssistant: '测试完成，是否发布？' });
    assert.equal(predRes.suggestion, '预测:abc');
    const modelsRes = await ctrl.handlePanelAction('prompt.predictModels', {});
    assert.equal(modelsRes.models[0].id, 'gemini-4-neon-low');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
  console.log('Part 3 (默认关闭策略、按需 CDP 注入与 Controller 联动) PASSED');
}

// ---------------------------------------------------------------------------
// 4. lib/cdp-prompt-predict.js 前端 Ghost Text DOM 沙箱端到端验证
// ---------------------------------------------------------------------------
{
  const listenersDoc = new Map();
  const listenersWin = new Map();
  class MiniEl {
    constructor(tag = 'div', attrs = {}) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map(Object.entries(attrs));
      this.children = [];
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.style = {};
      this.dataset = {};
      this._listeners = new Map();
      this.value = '';
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this._text = '';
      this.isConnected = false;
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v)); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v)); }
    get textContent() {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
      this.childNodes = this._text ? [{ nodeType: 3, nodeValue: this._text }] : [];
    }
    get firstElementChild() { return this.children[0] || null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(ch) {
      ch.parentElement = this;
      ch.parentNode = this;
      const setConn = (n, val) => {
        if (!n || n.nodeType !== 1) return;
        n.isConnected = val;
        for (const c of n.children) setConn(c, val);
      };
      setConn(ch, this.isConnected);
      this.children.push(ch);
      this.childNodes.push(ch);
      return ch;
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
        this.parentElement.childNodes = this.parentElement.childNodes.filter((x) => x !== this);
      }
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = false;
    }
    contains(n) {
      let cur = n;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return String(sel)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .some((part) => {
          if (part.startsWith('#')) return this.id === part.slice(1);
          const m = part.match(/^([a-z0-9-]+)?(?:\[([^\]=^]+)(\^)?(?:="([^"]*)")?\])?$/i);
          if (!m || (!m[1] && !m[2])) return false;
          if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
          if (m[2]) {
            const actual = this.getAttribute(m[2]);
            if (m[4] === undefined) return actual !== null;
            if (m[3] === '^') return typeof actual === 'string' && actual.startsWith(m[4]);
            return actual === m[4];
          }
          return true;
        });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    dispatchEvent(ev) {
      for (const fn of this._listeners.get(ev.type) || []) fn(ev);
      return true;
    }
    focus() { doc.activeElement = this; }
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    getBoundingClientRect() { return { left: 10, top: 10, right: 310, bottom: 42, width: 300, height: 32 }; }
  }

  const html = new MiniEl('html');
  html.isConnected = true;
  const head = new MiniEl('head');
  const body = new MiniEl('body');
  html.appendChild(head);
  html.appendChild(body);

  const convView = new MiniEl('div', { 'data-testid': 'conversation-view', 'data-cascade-id': 'conv-route-a-1' });
  const userMsg = new MiniEl('div', { 'data-testid': 'user-message-content' });
  userMsg.textContent = '帮我跑一下架构门禁和测试';
  const agentResp = new MiniEl('div', { 'data-testid': 'agent-response' });
  const replyText = new MiniEl('div', { 'data-testid': 'planner-response-text' });
  replyText.textContent = '全部 22 项测试已经通过，是否现在提交并发布？';
  agentResp.appendChild(replyText);

  const inputBox = new MiniEl('div', { 'data-testid': 'agent-input-box' });
  const editorWrap = new MiniEl('div');
  const nativePh = new MiniEl('p', { 'data-lexical-placeholder': 'true' });
  nativePh.textContent = 'Ask anything...';
  const textarea = new MiniEl('textarea');
  const cancelBtn = new MiniEl('button', { 'data-testid': 'input-cancel-button' });
  editorWrap.appendChild(nativePh);
  editorWrap.appendChild(textarea);
  inputBox.appendChild(editorWrap);
  inputBox.appendChild(cancelBtn);
  convView.appendChild(userMsg);
  convView.appendChild(agentResp);
  convView.appendChild(inputBox);
  body.appendChild(convView);

  let moCb = null;
  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    activeElement: textarea,
    createElement: (tag) => new MiniEl(tag),
    getElementById: (id) => html.querySelector(`#${id}`),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener: (t, fn) => {
      if (!listenersDoc.has(t)) listenersDoc.set(t, new Set());
      listenersDoc.get(t).add(fn);
    },
    removeEventListener: (t, fn) => listenersDoc.get(t)?.delete(fn),
    dispatchEvent: (ev) => {
      for (const fn of Array.from(listenersDoc.get(ev.type) || [])) fn(ev);
    },
  };

  let bridgeCalls = [];
  let failOnceIncomplete = true;
  const sandbox = {
    document: doc,
    location: { pathname: '/' },
    __kupaFeatures: { promptPredict: true },
    __kupadeskDesktopBridge: {
      invoke: async (action, payload) => {
        bridgeCalls.push({ action, payload });
        if (action === 'prompt.predict') {
          if (failOnceIncomplete) {
            failOnceIncomplete = false;
            return { ok: true, data: { completed: false, suggestion: '' } };
          }
          return { ok: true, data: { completed: true, suggestion: '好的，直接提交并发布' } };
        }
        return { ok: true, data: {} };
      },
    },
    MutationObserver: class {
      constructor(cb) { moCb = cb; }
      observe() {}
      disconnect() {}
    },
    Event: class { constructor(type) { this.type = type; } },
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      position: 'relative',
      pointerEvents: 'none',
      fontSize: '14px',
      lineHeight: '20px',
      fontFamily: 'sans-serif',
      paddingTop: '4px',
      paddingLeft: '8px',
      paddingRight: '8px',
    }),
    matchMedia: () => ({ matches: false }),
    addEventListener: (t, fn) => {
      if (!listenersWin.has(t)) listenersWin.set(t, new Set());
      listenersWin.get(t).add(fn);
    },
    removeEventListener: (t, fn) => listenersWin.get(t)?.delete(fn),
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 20)),
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    Promise,
    Map,
    Set,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const clientSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-prompt-predict.js'), 'utf8');
  vm.runInNewContext(clientSrc, sandbox, { filename: 'lib/cdp-prompt-predict.js' });
  await new Promise((r) => setTimeout(r, 35));

  // 回复进行中（存在 input-cancel-button）不应发预测请求
  assert.equal(bridgeCalls.length, 0, 'AI 正在生成时不得触发预测');

  // 模拟回复结束（移除取消按钮）：第 1 次返回 completed: false（预热中），不应污染缓存
  cancelBtn.remove();
  moCb([{ type: 'childList', target: inputBox, addedNodes: [], removedNodes: [cancelBtn] }]);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].action, 'prompt.predict');
  assert.equal(bridgeCalls.some((c) => c.action.includes('lookup') || c.action.includes('dismiss')), false, '路线 A 零落盘 RPC');

  // 再次模拟一轮运行->结束：由于上次 completed: false 未毒化缓存，本次能正常拿到幽灵字并展示
  inputBox.appendChild(cancelBtn);
  moCb([{ type: 'childList', target: inputBox, addedNodes: [cancelBtn], removedNodes: [] }]);
  await new Promise((r) => setTimeout(r, 25));
  cancelBtn.remove();
  moCb([{ type: 'childList', target: inputBox, addedNodes: [], removedNodes: [cancelBtn] }]);
  await new Promise((r) => setTimeout(r, 65));

  const ghostOverlay = editorWrap.querySelector('[data-kupa-prompt-ghost="1"]');
  assert.ok(ghostOverlay, '回复结束后应挂载幽灵字浮层');
  assert.equal(ghostOverlay.getAttribute('data-kupa-own'), '1', '幽灵字浮层必须带 data-kupa-own="1"');
  assert.equal(ghostOverlay.getAttribute('data-state'), 'visible');
  assert.equal(editorWrap.getAttribute('data-kupa-ghost-active'), '1');

  // 按 Tab 一键采纳填入 textarea
  let tabPrevented = false;
  doc.dispatchEvent({
    type: 'keydown',
    key: 'Tab',
    defaultPrevented: false,
    preventDefault() { tabPrevented = true; },
    stopPropagation() {},
  });
  assert.equal(tabPrevented, true, '按 Tab 应拦截默认行为并采纳建议');
  assert.equal(textarea.value, '好的，直接提交并发布');

  // 清空后缓存立即重武装，按 Esc 收起
  textarea.value = '';
  doc.dispatchEvent({ type: 'input', target: textarea });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ghostOverlay.getAttribute('data-state'), 'visible', '删空后应 0ms 从缓存重武装幽灵字');
  doc.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    defaultPrevented: false,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ghostOverlay.getAttribute('data-state'), 'hidden', '按 Esc 应立即收起幽灵字');

  // 对称卸载清理 100% DOM 与全局标记
  sandbox.window.__agPromptPredictDestroy();
  assert.equal(editorWrap.querySelector('[data-kupa-prompt-ghost="1"]'), null, 'destroy 后必须彻底移除幽灵字节点');
  assert.equal(sandbox.__agPromptPredictInstalled, false);
  console.log('Part 4 (cdp-prompt-predict.js 幽灵字渲染、Tab采纳、Esc收起与热卸载) PASSED');
}

console.log('\nALL ROUTE-A PROMPT PREDICTION TESTS PASSED!');

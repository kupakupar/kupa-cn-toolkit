import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './_helpers.mjs';
import { callLocalLsRpcStream, clearLsProtocolCache } from '../lib/ls-rpc.mjs';
import { createDeadlineBudget } from '../lib/hook-io.mjs';
import { runCommandGuard } from '../hooks/command-guard.mjs';

const require = createRequire(import.meta.url);
const projectorMod = require(path.join(PLUGIN_ROOT, 'lib/stream-json-projector.cjs'));
const llmTranslation = require(path.join(PLUGIN_ROOT, 'lib/llm-translation.cjs'));
const ctxMonitorMod = require(path.join(PLUGIN_ROOT, 'vendor/antigravity-desktop-cn/context_monitor.js'));

// 1. Canonical streaming JSON projector: drops non-whitelisted huge fields, preserves SCALAR/DURATION/SUMMARY_ENTRY
{
  const schema = {
    trajectorySummaries: { [projectorMod.SUMMARY_ENTRY]: { status: projectorMod.SCALAR } },
    generatorMetadata: {
      '*': {
        chatModel: {
          timeToFirstToken: projectorMod.DURATION,
          usage: { inputTokens: projectorMod.SCALAR },
        },
      },
    },
  };
  const proj = projectorMod.createStreamJsonProjector(schema);
  const raw = JSON.stringify({
    trajectorySummaries: {
      '11111111-2222-3333-4444-555555555555': { status: 'IDLE', giantPayload: 'x'.repeat(50000) },
    },
    generatorMetadata: [
      {
        chatModel: {
          timeToFirstToken: { seconds: 1, nanos: 500000000 },
          usage: { inputTokens: '1234', ignoredBlob: 'y'.repeat(50000) },
        },
      },
    ],
  });
  for (let i = 0; i < raw.length; i += 37) {
    proj.write(raw.slice(i, i + 37));
  }
  const out = proj.finish();
  assert.equal(out.trajectorySummaries['11111111-2222-3333-4444-555555555555'].status, 'IDLE');
  assert.equal(out.trajectorySummaries['11111111-2222-3333-4444-555555555555'].giantPayload, undefined);
  assert.equal(out.generatorMetadata[0].chatModel.timeToFirstToken.seconds, 1);
  assert.equal(out.generatorMetadata[0].chatModel.usage.inputTokens, '1234');
  assert.equal(out.generatorMetadata[0].chatModel.usage.ignoredBlob, undefined);
}

// 2. callLocalLsRpcStream over loopback HTTP + protocol cache
{
  clearLsProtocolCache();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ generatorMetadata: [{ chatModel: { model: 'g4' } }], unused: 'drop' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const res = await callLocalLsRpcStream(
      `127.0.0.1:${port}`,
      'tok',
      'GetCascadeTrajectoryGeneratorMetadata',
      { cascadeId: 'abc' },
      {
        connectHeader: true,
        createProjector: () =>
          projectorMod.createStreamJsonProjector({
            generatorMetadata: { '*': { chatModel: { model: projectorMod.SCALAR } } },
          }),
      }
    );
    assert.equal(res.generatorMetadata[0].chatModel.model, 'g4');
    assert.equal(res.unused, undefined);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

// 3. llm-translation exports only free online channel & panel assets (zero internal model RPC exports)
{
  assert.equal(typeof llmTranslation.translateBatchToZhCN, 'function');
  assert.equal(typeof llmTranslation.requestGoogleTranslate, 'function');
  assert.equal(typeof llmTranslation.clearThoughtTranslateCache, 'function');
  assert.equal(llmTranslation.listAvailableTranslationModels, undefined);
  assert.equal(llmTranslation.translateBatchViaModel, undefined);
  assert.equal(llmTranslation.clearThoughtModelCache, undefined);
}

// 4. hook-io deadline budget & testable runCommandGuard
{
  const b = createDeadlineBudget(2000);
  assert.ok(b.remainingMs() > 0 && b.remainingMs() <= 2000);
  assert.equal(b.expired(100), false);
  assert.ok(b.clamp(5000) <= 2000);
  assert.ok(b.clamp(100, 300) <= 100, 'clamp 不得突破 requestedMs 上限');

  const bZero = createDeadlineBudget(0);
  assert.equal(bZero.remainingMs(), 0, 'totalMs=0 必须立即耗尽而非回退默认值');
  assert.equal(bZero.clamp(500), 0);

  const res = runCommandGuard(
    { toolCall: { name: 'run_command', args: { CommandLine: 'python -c "print(\\"hi\\")"', NotificationTimeoutSeconds: 60 } } },
    { state: { pwshCommandGuard: true } }
  );
  assert.equal(res.decision, 'deny');
}

// 5. callLocalLsRpcStream HTTP 200 projector error must NOT trigger protocol fallback
{
  let hitCount = 0;
  const errServer = http.createServer((req, res) => {
    hitCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ huge: 'x'.repeat(2048) }));
  });
  await new Promise((r) => errServer.listen(0, '127.0.0.1', r));
  try {
    const port = errServer.address().port;
    await assert.rejects(
      () =>
        callLocalLsRpcStream(
          `127.0.0.1:${port}`,
          'tok',
          'GetCascadeTrajectoryGeneratorMetadata',
          {},
          {
            createProjector: () => projectorMod.createStreamJsonProjector({ huge: projectorMod.SCALAR }, { maxBytes: 128 }),
          }
        ),
      /内存上限/
    );
    assert.equal(hitCount, 1, 'HTTP 200 后投影器抛错不得切协议重试');
  } finally {
    await new Promise((r) => errServer.close(r));
  }
}


// 7. stream-json-projector: dropped subtree fast path avoids JSON.parse(), handles 1-byte chunk splits & rejects invalid JSON
{
  const origJsonParse = JSON.parse;
  let jsonParseCalls = 0;
  JSON.parse = (...args) => {
    jsonParseCalls += 1;
    return origJsonParse(...args);
  };
  try {
    const schema = {
      keepStr: projectorMod.SCALAR,
      keepNum: projectorMod.SCALAR,
      keepBool: projectorMod.SCALAR,
      keepNull: projectorMod.SCALAR,
      emptyStr: projectorMod.SCALAR,
    };
    const payload =
      '{"keepStr":"A\\nB\\"C\\u4e2d\\u6587","keepNum":-1.25e-2,"keepBool":true,"keepNull":null,"emptyStr":"",' +
      '"dropped":{"nestedKey":"hello\\n\\u4e2d\\u6587\\"world","nums":[0,-0,123,45.67,1e+5,true,false,null],"deep":{"k":"v"}}}';
    const proj = projectorMod.createStreamJsonProjector(schema);
    // 1-char chunking exercises every cross-chunk boundary (\uXXXX, escape, primitives, keys)
    for (let i = 0; i < payload.length; i++) {
      proj.write(payload[i]);
    }
    const out = proj.finish();
    assert.equal(out.keepStr, 'A\nB"C中文');
    assert.equal(out.keepNum, -0.0125);
    assert.equal(out.keepBool, true);
    assert.equal(out.keepNull, null);
    assert.equal(out.emptyStr, '');
    assert.equal(out.dropped, undefined);
    assert.equal(jsonParseCalls, 0, '流式投影器不得对原语或丢弃子树调用 JSON.parse');

    // Strict JSON rejection checks
    const badInputs = [
      '{"a": tru}',
      '{"a": 01}',
      '{"a": 1.}',
      '{"a": "raw\x01ctrl"}',
      '{"a": "\\q"}',
      '{"a": "\\u123g"}',
      '{"a": 1} trailing',
    ];
    for (const bad of badInputs) {
      assert.throws(() => {
        const p = projectorMod.createStreamJsonProjector({ a: projectorMod.SCALAR });
        p.write(bad);
        p.finish();
      }, /无效 JSON/);
    }
  } finally {
    JSON.parse = origJsonParse;
  }
}

// 8. context_monitor: 200-turn large conversation with 100 tokenBreakdown children/turn stays well under 4MB cap
{
  const convId = '22222222-3333-4444-5555-666666666666';
  const toolChildren = Array.from({ length: 100 }, (_, idx) => ({
    name: `mcp__demo_server__tool_action_${idx}`,
    numTokens: 120 + idx,
    children: [{ name: `sub_detail_${idx}`, numTokens: 60 }],
  }));
  const turns = Array.from({ length: 200 }, (_, i) => ({
    chatModel: {
      model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
      timeToFirstToken: '0.8s',
      streamingDuration: '1.5s',
      usage: {
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: String(20000 + i * 200),
        cacheReadTokens: '15000',
        cacheWriteTokens: '0',
        outputTokens: '180',
        responseOutputTokens: '150',
        thinkingOutputTokens: '30',
      },
      chatStartMetadata: {
        createdAt: '2026-12-05T16:00:00Z',
        startStepIndex: i * 2,
        checkpointIndex: i,
        contextWindowMetadata: {
          estimatedTokensUsed: String(40000 + i * 500),
          maxContextTokens: '200000',
          tokenBreakdown: {
            totalTokens: String(40000 + i * 500),
            groups: [
              { name: 'System Prompt', type: 'SYSTEM_PROMPT', source: 'system', numTokens: '5000', children: [{ name: 'sys', numTokens: '5000' }] },
              { name: 'MCP Tools', type: 'MCP_TOOLS', source: 'mcp', numTokens: '12000', children: toolChildren },
              { name: 'Chat Messages', type: 'CHAT_MESSAGES', source: 'chat', numTokens: String(23000 + i * 500), children: [{ name: 'msgs', numTokens: String(23000 + i * 500) }] },
            ],
          },
        },
      },
    },
  }));
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetAllCascadeTrajectories')) {
        res.end(JSON.stringify({ trajectorySummaries: { [convId]: { stepCount: 400, status: 'IDLE', lastModifiedTime: '2026-12-05T16:00:00Z' } } }));
      } else if (req.url.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 2.5 Pro', modelOrAlias: { model: 'MODEL_GOOGLE_GEMINI_2_5_PRO' } }] } } }));
      } else if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        const parsed = JSON.parse(body || '{}');
        const offset = Number(parsed.generatorMetadataOffset || 0);
        res.end(JSON.stringify({ generatorMetadata: offset >= turns.length ? [] : turns.slice(offset) }));
      } else {
        res.end('{}');
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const svc = ctxMonitorMod.createContextMonitorService(() => ({
      host: '127.0.0.1',
      port,
      csrf: 'csrf-200',
      key: `127.0.0.1:${port}:csrf-200`,
    }));
    const m = await svc.getMetrics(convId, true);
    assert.equal(m.status, 'ready', '200 轮含大量 tokenBreakdown children 的对话不得触及 4MB 投影上限失败');
    assert.equal(m.context.usedTokens, 40000 + 199 * 500);
    assert.equal(m.context.maxTokens, 200000);
    assert.ok(m.breakdown.categories.some((c) => c.key === 'mcp_tools' && c.tokens === 12000));
    assert.equal(m.speed.sampleCount, 200);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

// 9. context_monitor: WAITING_FOR_USER/IDLE -> RUNNING preserves incremental offset & avoids trailing empty-page RPC
{
  const convId = '33333333-4444-5555-6666-777777777777';
  const makeEntry = (used) => ({
    chatModel: {
      model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
      timeToFirstToken: '0.5s',
      streamingDuration: '1.0s',
      usage: {
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000',
        cacheReadTokens: '4000',
        outputTokens: '100',
        responseOutputTokens: '100',
      },
      chatStartMetadata: {
        contextWindowMetadata: { estimatedTokensUsed: String(used), maxContextTokens: '200000' },
      },
    },
  });
  let summaryState = { stepCount: 200, status: 'CASCADE_RUN_STATUS_WAITING_FOR_USER', lastModifiedTime: '2026-12-05T16:00:00Z', lastUserInputStepIndex: 195 };
  let items = [makeEntry(10000), makeEntry(20000), makeEntry(30000), makeEntry(40000), makeEntry(50000)];
  let genMetaOffsets = [];

  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetAllCascadeTrajectories')) {
        res.end(JSON.stringify({ trajectorySummaries: { [convId]: summaryState } }));
      } else if (req.url.endsWith('/GetUserStatus')) {
        res.end(JSON.stringify({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } }));
      } else if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        const parsed = JSON.parse(body || '{}');
        const offset = Number(parsed.generatorMetadataOffset || 0);
        genMetaOffsets.push(offset);
        res.end(JSON.stringify({ generatorMetadata: offset >= items.length ? [] : items.slice(offset) }));
      } else {
        res.end('{}');
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const origNow = Date.now;
  let fakeNow = origNow();
  Date.now = () => fakeNow;
  try {
    const port = srv.address().port;
    const svc = ctxMonitorMod.createContextMonitorService(() => ({
      host: '127.0.0.1',
      port,
      csrf: 'csrf-inc',
      key: `127.0.0.1:${port}:csrf-inc`,
    }));

    // Step 1: Cold load at WAITING_FOR_USER (offset=5)
    const m1 = await svc.getMetrics(convId, true);
    assert.equal(m1.context.usedTokens, 50000);
    assert.equal(m1.running, false);

    // Step 1b: Settled & unchanged summary after 15s (still < 60s silent TTL) must NOT hit GeneratorMetadata RPC
    genMetaOffsets = [];
    fakeNow += 15000;
    const m1Cached = await svc.getMetrics(convId, false);
    assert.equal(m1Cached.context.usedTokens, 50000);
    assert.deepEqual(genMetaOffsets, [], 'settled 且摘要未变时 60s 内不应穿透重拉 GeneratorMetadata');

    // Step 2: WAITING_FOR_USER -> RUNNING with unchanged stepCount (200) must stay incremental (offset=4) and send ONLY 1 RPC
    genMetaOffsets = [];
    fakeNow += 5000;
    summaryState = { stepCount: 200, status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedTime: '2026-12-05T16:00:02Z', lastUserInputStepIndex: 195 };
    const m2 = await svc.getMetrics(convId, false);
    assert.equal(m2.running, true);
    assert.deepEqual(genMetaOffsets, [4], 'WAITING_FOR_USER -> RUNNING 必须保留增量游标且不追发尾部空页 RPC');

    // Step 3: Append 1 new turn -> RUNNING -> IDLE, still incremental from offset=4 in 1 RPC
    genMetaOffsets = [];
    fakeNow += 5000;
    items.push(makeEntry(65000));
    summaryState = { stepCount: 201, status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedTime: '2026-12-05T16:00:05Z', lastUserInputStepIndex: 195 };
    const m3 = await svc.getMetrics(convId, false);
    assert.equal(m3.context.usedTokens, 65000);
    assert.deepEqual(genMetaOffsets, [4], '增量追加新轮次后仅需单次增量 RPC，不追发空页');

    // Step 4: Genuine stepCount rollback falls back to full scan from offset=0
    genMetaOffsets = [];
    fakeNow += 5000;
    items = [makeEntry(12000), makeEntry(24000)];
    summaryState = { stepCount: 150, status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedTime: '2026-12-05T16:00:10Z', lastUserInputStepIndex: 140 };
    const m4 = await svc.getMetrics(convId, false);
    assert.equal(m4.context.usedTokens, 24000);
    assert.equal(genMetaOffsets[0], 0, 'stepCount 真正回退时必须回退至 offset=0 全量重扫');
  } finally {
    Date.now = origNow;
    await new Promise((r) => srv.close(r));
  }
}

// 10. context_monitor renderer: VM compile, two-phase resolveConversationId (zero sibling scan), hidden-page pause + visibilitychange, MO O(1) attr filter
{
  new vm.Script(ctxMonitorMod.RENDERER_INJECT_SOURCE, { filename: 'context_monitor_renderer_check.js' });

  class MiniEl {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = String(tag || 'div').toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.style = { cssText: '' };
      this.dataset = {};
      this.classList = {
        toggle: () => {},
        contains: () => false,
      };
      this.hidden = false;
      this.clientWidth = 600;
      this.offsetWidth = 300;
      this.offsetHeight = 200;
      this.textContent = '';
      this.listeners = new Map();
      this.shadowRoot = null;
      this._isConnected = true;
      this.onQuerySelector = null;
      this.onGetClientRects = null;
      this.onClosest = null;
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v)); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v)); }
    get isConnected() { return this._isConnected; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? this.parentElement.children[i + 1] || null : null;
    }
    get nextElementSibling() { return this.nextSibling; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i > 0 ? this.parentElement.children[i - 1] || null : null;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!child) return child;
      if (child.parentElement) child.remove();
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = null;
      }
      return child;
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    }
    attachShadow() {
      this.shadowRoot = new MiniEl('#shadow-root');
      this.shadowRoot.host = this;
      return this.shadowRoot;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set());
      this.listeners.get(ev).add(fn);
    }
    removeEventListener(ev, fn) {
      this.listeners.get(ev)?.delete(fn);
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      for (const p of parts) {
        if (p.startsWith('#')) {
          if (this.id === p.slice(1)) return true;
        } else if (p.startsWith('.')) {
          const cls = (this.className || '').split(/\s+/);
          if (cls.includes(p.slice(1))) return true;
        } else if (p.startsWith('[') && p.endsWith(']')) {
          const inner = p.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq >= 0) {
            const k = inner.slice(0, eq).trim();
            const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (this.getAttribute(k) === v) return true;
          } else if (this.hasAttribute(inner.trim())) {
            return true;
          }
        } else if (this.tagName.toLowerCase() === p.toLowerCase()) {
          return true;
        }
      }
      return false;
    }
    closest(sel) {
      if (this.onClosest) this.onClosest(sel);
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      if (this.onQuerySelector) this.onQuerySelector(sel);
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.nodeType === 1) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getElementById(id) {
      return this.querySelector(`#${id}`);
    }
    getClientRects() {
      if (this.onGetClientRects) this.onGetClientRects();
      return [{ top: 0, left: 0, width: 100, height: 28, right: 100, bottom: 28 }];
    }
    getBoundingClientRect() {
      return { top: 400, left: 200, width: 40, height: 28, right: 240, bottom: 428 };
    }
  }

  const htmlEl = new MiniEl('html');
  const headEl = new MiniEl('head');
  const bodyEl = new MiniEl('body');
  htmlEl.appendChild(headEl);
  htmlEl.appendChild(bodyEl);

  // Build realistic conversation-view > flex-col > [hugeTranscript, composerShell > agent-input-box]
  const convId = '44444444-5555-6666-7777-888888888888';
  const convView = new MiniEl('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', convId);
  const innerCol = new MiniEl('div');
  const hugeTranscript = new MiniEl('div');
  let transcriptQueryCount = 0;
  let transcriptRectCount = 0;
  hugeTranscript.onQuerySelector = () => { transcriptQueryCount += 1; };
  hugeTranscript.onGetClientRects = () => { transcriptRectCount += 1; };

  const composerShell = new MiniEl('div');
  const inputBox = new MiniEl('div');
  inputBox.setAttribute('data-testid', 'agent-input-box');
  const footer = new MiniEl('div');
  footer.className = 'agy-composer-footer';
  const leftGroup = new MiniEl('div');
  const modelBtn = new MiniEl('button');
  modelBtn.setAttribute('data-testid', 'model-selector-trigger');
  leftGroup.appendChild(modelBtn);
  const rightGroup = new MiniEl('div');
  const permBtn = new MiniEl('button');
  permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
  rightGroup.appendChild(permBtn);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  inputBox.appendChild(footer);
  composerShell.appendChild(inputBox);
  innerCol.appendChild(hugeTranscript);
  innerCol.appendChild(composerShell);
  convView.appendChild(innerCol);
  bodyEl.appendChild(convView);

  // Also add a side-question subpane to verify Phase 2 still resolves subpane conversations
  const subConvId = '55555555-6666-7777-8888-999999999999';
  const subPane = new MiniEl('div');
  subPane.setAttribute('data-testid', 'side-question-tab-content');
  const subConv = new MiniEl('div');
  subConv.setAttribute('data-testid', 'side-question-tab-conversation');
  subConv.setAttribute('data-cascade-id', subConvId);
  const subBox = new MiniEl('div');
  subBox.setAttribute('data-testid', 'agent-input-box');
  const subFooter = new MiniEl('div');
  subFooter.className = 'agy-composer-footer';
  const subLeft = new MiniEl('div');
  const subRight = new MiniEl('div');
  const subSend = new MiniEl('button');
  subSend.setAttribute('data-testid', 'send-button');
  subRight.appendChild(subSend);
  subFooter.appendChild(subLeft);
  subFooter.appendChild(subRight);
  subBox.appendChild(subFooter);
  subPane.appendChild(subConv);
  subPane.appendChild(subBox);
  bodyEl.appendChild(subPane);

  const docListeners = new Map();
  let intervalCb = null;
  let intervalCleared = false;
  let capturedMoCb = null;
  const fetchedIds = [];

  const mockDoc = {
    documentElement: htmlEl,
    head: headEl,
    body: bodyEl,
    readyState: 'complete',
    hidden: false,
    createElement: (tag) => new MiniEl(tag),
    createElementNS: (_ns, tag) => new MiniEl(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t), parentElement: null }),
    getElementById: (id) => htmlEl.getElementById(id),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => {
      docListeners.get(ev)?.delete(fn);
    },
  };

  let isOwnNodeCalls = 0;
  const sandbox = {
    window: null,
    document: mockDoc,
    location: { pathname: '/' },
    performance: { now: () => Date.now() },
    getComputedStyle: () => ({ visibility: 'visible', backgroundColor: 'rgb(19, 19, 23)' }),
    matchMedia: () => ({ matches: false }),
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    MutationObserver: class MockMO {
      constructor(cb) { capturedMoCb = cb; }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class MockRO {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => { cb(Date.now()); return 1; },
    cancelAnimationFrame: () => {},
    setInterval: (cb) => { intervalCb = cb; return 99; },
    clearInterval: (id) => { if (id === 99) intervalCleared = true; },
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.dispatchEvent = () => {};
  sandbox.__kupaRuntime = {
    theme: { get: () => 'dark', subscribe: () => () => {} },
    isOwnNode: () => { isOwnNodeCalls += 1; return false; },
  };
  sandbox.__agCtxBridge = {
    getMetrics: async (id) => {
      fetchedIds.push(id);
      return { status: 'ready', running: false, conversationId: id, context: { usedTokens: 1000, maxTokens: 200000, remainingTokens: 199000, usedFraction: 0.005, remainingFraction: 0.995, model: 'Test' }, cache: null, speed: null, breakdown: null };
    },
  };

  vm.runInNewContext(ctxMonitorMod.RENDERER_INJECT_SOURCE, sandbox);
  try {
    // Wait a microtask for initial refreshInstance promises to settle
    await new Promise((r) => setImmediate(r));

    assert.equal(transcriptQueryCount, 0, '主对话 resolveConversationId 阶段 1 严禁扫描兄弟消息树 querySelector');
    assert.equal(transcriptRectCount, 0, '主对话 resolveConversationId 阶段 1 严禁对兄弟消息树触发 isVisible 回流');
    assert.ok(fetchedIds.includes(convId), '主对话 UUID 必须正确解析');
    assert.ok(fetchedIds.includes(subConvId), '子面板侧边问答 UUID 必须仍由阶段 2 正确解析');

    // Verify MO O(1) class/style filter short-circuits BEFORE closest()/isOwnNode()
    const randomNode = new MiniEl('span');
    let randomClosestCalls = 0;
    randomNode.onClosest = () => { randomClosestCalls += 1; };
    bodyEl.appendChild(randomNode);
    const ownBefore = isOwnNodeCalls;
    capturedMoCb([{ type: 'attributes', attributeName: 'class', target: randomNode }]);
    assert.equal(randomClosestCalls, 0, '无关节点 class 变更必须在 O(1) 过滤，不得调用 closest()');
    assert.equal(isOwnNodeCalls, ownBefore, '无关节点 class 变更必须在 O(1) 过滤，不得调用 isOwnNode()');

    // Verify hidden page pauses polling, and returning to visible triggers immediate refresh via visibilitychange
    const countBeforeHidden = fetchedIds.length;
    mockDoc.hidden = true;
    const origDateNow = Date.now;
    Date.now = () => origDateNow() + 60000;
    try {
      intervalCb();
      await new Promise((r) => setImmediate(r));
      assert.equal(fetchedIds.length, countBeforeHidden, 'document.hidden=true 时 pollTimer 必须暂停轮询');

      mockDoc.hidden = false;
      for (const fn of docListeners.get('visibilitychange') || []) fn();
      await new Promise((r) => setImmediate(r));
      assert.ok(fetchedIds.length > countBeforeHidden, 'visibilitychange 切回可见时必须立即补拉指标');
    } finally {
      Date.now = origDateNow;
    }
  } finally {
    sandbox.__agCtxMonitorDestroy?.();
  }
  assert.equal(intervalCleared, true, '热卸载必须清理 pollTimer');
  assert.equal((docListeners.get('visibilitychange') || new Set()).size, 0, '热卸载必须解绑 visibilitychange 监听');
}

console.log('ALL BATCH 2 STREAM, TRANSLATION & HOOK TESTS PASSED!');

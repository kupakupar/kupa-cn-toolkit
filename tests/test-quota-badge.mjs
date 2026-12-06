import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = __H_ROOT;
const badgeCode = fs.readFileSync(path.join(ROOT, 'lib/cdp-quota-badge.js'), 'utf8');
const cnCore = require(path.join(ROOT, 'lib/cn-core.cjs'));
const { createCdpBundleBuilder } = await import(`file:///${ROOT}/lib/cdp-injector.mjs`);
const {
  createQuotaUsageService,
  formatResetCountdown,
  parseQuotaSummary,
} = await import(`file:///${ROOT}/lib/quota-usage.mjs`);

function createMiniDom() {
  const docListeners = new Map();
  const winListeners = new Map();
  let observerCb = null;
  const timers = [];

  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _syncFromAttr() {
      this.set = new Set(String(this.el._attrs.class || '').trim().split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
      this.el._attrs.class = Array.from(this.set).join(' ');
    }
    add(...cls) { cls.forEach((c) => c && this.set.add(c)); this._syncToAttr(); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); this._syncToAttr(); }
    contains(c) { return this.set.has(c); }
  }

  class FakeElement {
    constructor(tagName = 'div') {
      this.tagName = String(tagName).toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.shadowRoot = null;
      this._attrs = {};
      this.dataset = new Proxy({}, {
        get: (_, prop) => this._attrs[`data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`],
        set: (_, prop, val) => {
          this._attrs[`data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`] = String(val);
          return true;
        },
        deleteProperty: (_, prop) => {
          delete this._attrs[`data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`];
          return true;
        },
      });
      this.style = { cssText: '' };
      this._textContent = '';
      this._innerHTML = '';
      this._listeners = new Map();
      this.title = '';
      this.type = '';
      this.hidden = false;
      this.clientWidth = 640;
      this.offsetWidth = 286;
      this.rect = { left: 600, top: 680, right: 696, bottom: 708, width: 96, height: 28 };
      this.classList = new FakeClassList(this);
    }
    get id() { return this._attrs.id || ''; }
    set id(v) { this._attrs.id = String(v); }
    get className() { return this._attrs.class || ''; }
    set className(v) { this._attrs.class = String(v || ''); this.classList._syncFromAttr(); }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body || cur._isShadowRoot) return true;
        cur = cur.parentNode || cur.parentElement;
      }
      return false;
    }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
    }
    get nextSibling() { return this.nextElementSibling; }
    setAttribute(k, v) {
      if (k === 'class') { this.className = String(v); return; }
      this._attrs[k] = String(v);
    }
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; }
    hasAttribute(k) { return k in this._attrs; }
    appendChild(child) {
      if (!child) return child;
      child.remove();
      child.parentElement = this._isShadowRoot ? null : this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      child.remove();
      const idx = this.children.indexOf(ref);
      child.parentElement = this._isShadowRoot ? null : this;
      child.parentNode = this;
      if (idx < 0) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    remove() {
      const parent = this.parentNode || this.parentElement;
      if (parent && Array.isArray(parent.children)) {
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.parentNode = null;
    }
    attachShadow() {
      const sr = new FakeElement('#shadow-root');
      sr._isShadowRoot = true;
      sr.host = this;
      sr.getElementById = (id) => queryAll(sr, `#${id}`)[0] || null;
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.stopPropagation = ev.stopPropagation || (() => {});
      ev.composedPath = ev.composedPath || (() => {
        const p = [];
        let cur = this;
        while (cur) {
          p.push(cur);
          cur = cur.parentElement || cur.parentNode || cur.host || null;
        }
        return p;
      });
      for (const fn of this._listeners.get(ev.type) || []) fn.call(this, ev);
    }
    click() { this.dispatchEvent({ type: 'click', target: this }); }
    getBoundingClientRect() { return this.rect; }
    set innerHTML(html) { this._innerHTML = String(html || ''); }
    get innerHTML() { return this._innerHTML; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    get textContent() { return this._textContent; }
    matches(sel) {
      return sel.split(',').some((s) => matchesSimple(this, s.trim()));
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) { return queryAll(this, sel); }
    querySelector(sel) { return queryAll(this, sel)[0] || null; }
  }

  function matchesSimple(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    const attrM = sel.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
    if (attrM) {
      const v = el.getAttribute(attrM[1]);
      return attrM[2] === undefined ? v !== null : v === attrM[2];
    }
    return el.tagName === sel.toUpperCase();
  }

  function queryAll(root, sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  }

  const doc = {
    hidden: false,
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => queryAll(doc.documentElement, `#${id}`)[0] || null,
    querySelectorAll: (sel) => queryAll(doc.documentElement, sel),
    querySelector: (sel) => queryAll(doc.documentElement, sel)[0] || null,
    addEventListener(type, fn, capture = false) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((e) => e.fn !== fn));
    },
    dispatchEvent(ev) {
      for (const e of docListeners.get(ev.type) || []) e.fn(ev);
    },
  };
  doc.documentElement.appendChild(doc.body);

  const featureListeners = new Set();
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    document: doc,
    __kupaFeatures: { quotaBadge: true },
    __kupaOnFeaturesChange(fn) {
      featureListeners.add(fn);
      return () => featureListeners.delete(fn);
    },
    _emitFeatures(next) {
      win.__kupaFeatures = { ...win.__kupaFeatures, ...next };
      for (const fn of [...featureListeners]) fn(win.__kupaFeatures);
    },
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    getComputedStyle: () => ({ backgroundColor: 'rgb(7, 7, 8)' }),
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (list) winListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
    setTimeout(fn, ms) {
      const t = setTimeout(fn, Math.min(ms || 0, 20));
      timers.push(t);
      return t;
    },
    clearTimeout,
    setInterval(fn, ms) {
      const t = setInterval(fn, Math.max(ms || 50, 120));
      timers.push(t);
      return t;
    },
    clearInterval,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    RegExp,
    JSON,
    console,
  };
  win.window = win;
  win.globalThis = win;

  return {
    win,
    doc,
    triggerMutation: () => observerCb && observerCb([]),
    cleanup: () => timers.forEach((t) => { clearTimeout(t); clearInterval(t); }),
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

// 1. parseQuotaSummary 完整解析周配额 + 5小时配额、本地化名称与 protobuf3 缺省 0
await test('quota-usage.mjs parseQuotaSummary 解析周配额与 5 小时配额双维度', async () => {
  const now = Date.parse('2026-11-30T03:45:00Z');
  const rawSummary = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Gemini 4 Neon, Orchestrator',
          buckets: [
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.6004, resetTime: '2026-12-03T07:02:02Z' },
            { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9458, resetTime: '2026-11-30T07:59:07Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Claude Opus 5.5, GPT-OSS 120B',
          buckets: [
            { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', resetTime: '2026-12-02T00:00:00Z' }, // protobuf3 0 omitted
            { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1 },
          ],
        },
      ],
    },
  };
  const parsed = parseQuotaSummary(rawSummary, { nowMs: now, plan: { name: 'Pro', tierName: 'Google AI Ultra' } });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasWeekly, true);
  assert.equal(parsed.pools.length, 2);
  assert.equal(parsed.pools[0].name, 'Gemini 模型');
  assert.equal(parsed.pools[0].fiveHour.remainingPct, 95);
  assert.equal(parsed.pools[0].weekly.remainingPct, 60);
  assert.ok(parsed.pools[0].weekly.resetText.includes('3天3小时'), `应包含跨日倒计时，实际: ${parsed.pools[0].weekly.resetText}`);
  assert.ok(/\(\d{1,2}\/\d{1,2} \d{2}:\d{2}\)/.test(parsed.pools[0].weekly.resetText), `跨日周配额也应含精确日期时刻，实际: ${parsed.pools[0].weekly.resetText}`);
  assert.equal(parsed.pools[1].name, 'Claude 与 GPT 模型');
  assert.deepEqual(parsed.pools[1].families, ['claude', 'gpt']);
  assert.equal(parsed.pools[1].weekly.remainingPct, 0, 'protobuf3 省略 0 时应解析为 0%');
  assert.equal(parsed.pools[1].weekly.status, 'critical');
  assert.equal(parsed.pools[1].overallStatus, 'critical');

  // 过期时间戳过滤与精确时刻
  assert.equal(formatResetCountdown(new Date(now - 5 * 60_000).toISOString(), now), '');
  assert.equal(formatResetCountdown(new Date(now + 20_000).toISOString(), now), '即将重置');
  assert.ok(/\(\d{2}:\d{2}\)/.test(formatResetCountdown(new Date(now + 4 * 3600_000).toISOString(), now)));
});

// 2. getQuotaStatus 并行调用 RetrieveUserQuotaSummary + GetUserStatus，失败时平滑降级
await test('createQuotaUsageService getQuotaStatus 优先周+5h 接口并在失败时降级', async () => {
  let summaryShouldFail = false;
  const svc = createQuotaUsageService({
    getLsConfigFn: () => ({ addr: '127.0.0.1:9999', csrf: 'tok' }),
    getDataDirFn: () => '.',
    invokeRpcFn: async (method) => {
      if (method === 'RetrieveUserQuotaSummary') {
        if (summaryShouldFail) throw new Error('404 unsupported');
        return {
          response: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.6, resetTime: new Date(Date.now() + 86400_000).toISOString() },
                  { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.94, resetTime: new Date(Date.now() + 3600_000).toISOString() },
                ],
              },
            ],
          },
        };
      }
      if (method === 'GetUserStatus') {
        return {
          userStatus: {
            planStatus: { planInfo: { planName: 'Pro' } },
            userTier: { name: 'Google AI Ultra' },
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: 'Gemini 4 Neon', modelOrAlias: { model: 'M1' }, quotaInfo: { remainingFraction: 0.94, resetTime: new Date(Date.now() + 3600_000).toISOString() } },
              ],
            },
          },
        };
      }
      return {};
    },
  });

  const q1 = await svc.getQuotaStatus({ force: true });
  assert.equal(q1.source, 'summary');
  assert.equal(q1.hasWeekly, true);
  assert.equal(q1.plan.tierName, 'Google AI Ultra');
  assert.equal(q1.pools[0].weekly.remainingPct, 60);
  assert.equal(q1.pools[0].fiveHour.remainingPct, 94);

  // P1-4 回归：新接口仅返回 Gemini 周配额时，必须按家族从旧接口补全 5h 且保留 Claude 池，绝不伪造 5h！
  let partialSummaryMode = false;
  let emptyFallbackMode = false;
  const svcMerge = createQuotaUsageService({
    getLsConfigFn: () => ({ addr: '127.0.0.1:9999', csrf: 'tok' }),
    getDataDirFn: () => '.',
    invokeRpcFn: async (method) => {
      if (method === 'RetrieveUserQuotaSummary') {
        if (emptyFallbackMode) throw new Error('404');
        if (partialSummaryMode) {
          return {
            response: {
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.71, resetTime: new Date(Date.now() + 86400_000).toISOString() }],
                },
              ],
            },
          };
        }
        return {};
      }
      if (method === 'GetUserStatus') {
        if (emptyFallbackMode) return {};
        return {
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: 'Gemini 4 Neon', modelOrAlias: { model: 'M1' }, quotaInfo: { remainingFraction: 0.23, resetTime: new Date(Date.now() + 3600_000).toISOString() } },
                { label: 'Claude Opus 5.5', modelOrAlias: { model: 'M2' }, quotaInfo: { remainingFraction: 0.42, resetTime: new Date(Date.now() + 3600_000).toISOString() } },
              ],
            },
          },
        };
      }
      return {};
    },
  });
  partialSummaryMode = true;
  const qMerged = await svcMerge.getQuotaStatus({ force: true });
  assert.equal(qMerged.pools.length, 2, '合并后必须保留未被新接口覆盖的 Claude 池');
  assert.equal(qMerged.pools[0].weekly.remainingPct, 71);
  assert.equal(qMerged.pools[0].fiveHour.remainingPct, 23, '缺失的 Gemini 5h 应由旧接口准确补全，绝不伪造成 71%');
  assert.equal(qMerged.pools[1].remainingPct, 42);

  // P2 回归：后续空对象 {} 响应绝不能清空上次有效配额快照
  emptyFallbackMode = true;
  const qStale = await svcMerge.getQuotaStatus({ force: true });
  assert.equal(qStale.stale, true);
  assert.equal(qStale.pools.length, 2, '空响应必须保留上次有效快照');

  summaryShouldFail = true;
  const q2 = await svc.getQuotaStatus({ force: true });
  assert.equal(q2.source, 'user-status');
  assert.equal(q2.hasWeekly, false);
  assert.equal(q2.pools[0].remainingPct, 94);
});

// 3. CDP bundle 与 cn-core.cjs 对 enableQuotaBadge 的默认开启与热裁剪
await test('cn-core.cjs 与 cdp-injector.mjs 正确支持 enableQuotaBadge 开关与热裁剪', async () => {
  const def = cnCore.readState(path.join(ROOT, '.nonexistent-test-dir-for-defaults'));
  assert.equal(def.enableQuotaBadge, true);

  const builder = createCdpBundleBuilder({ pluginRoot: ROOT });
  const full = builder.buildBundle({ enableQuotaBadge: true });
  new vm.Script(full.source, { filename: 'bundle-qb-on.js' });
  assert.equal(full.features.quotaBadge, true);
  assert.ok(full.source.includes('__agQuotaBadgeInstalled'));

  const off = builder.buildBundle({ enableQuotaBadge: false });
  new vm.Script(off.source, { filename: 'bundle-qb-off.js' });
  assert.equal(off.features.quotaBadge, false);
  assert.ok(!off.source.includes('__agQuotaBadgeInstalled'));
});

// 4. 底栏微徽标稳妥插在圆环之前（零 DOM 冲突）、展示 5h + 周配额、切模型切池、原生毛玻璃双环浮层、与上下文浮层互斥、热卸载
await test('cdp-quota-badge.js 锚定圆环左侧、双维度展示、浮层互斥与零重载卸载', async () => {
  const { win, doc, triggerMutation, cleanup } = createMiniDom();
  try {
    const composer = doc.createElement('div');
    const editor = doc.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    composer.appendChild(editor);

    const modelBtn = doc.createElement('button');
    modelBtn.setAttribute('data-testid', 'model-selector-trigger');
    modelBtn.textContent = 'Gemini 4 Neon 超高';
    composer.appendChild(modelBtn);

    const rightBar = doc.createElement('div');
    const permBtn = doc.createElement('button');
    permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
    permBtn.textContent = '极速';
    const ctxRing = doc.createElement('span');
    ctxRing.setAttribute('data-ag-ctx-role', 'ring');
    const sendBtn = doc.createElement('button');
    sendBtn.textContent = 'Send';
    rightBar.appendChild(ctxRing);
    rightBar.appendChild(permBtn);
    rightBar.appendChild(sendBtn);
    composer.appendChild(rightBar);
    doc.body.appendChild(composer);

    let quotaCalls = 0;
    const currentQuota = {
      ok: true,
      hasWeekly: true,
      plan: { name: 'Pro', tierName: 'Google AI Ultra' },
      pools: [
        {
          id: 'gemini-0',
          name: 'Gemini 模型',
          families: ['gemini'],
          remainingPct: 95,
          status: 'ok',
          fiveHour: { remainingPct: 95, status: 'ok', resetTime: new Date(Date.now() + 4 * 3600_000).toISOString() },
          weekly: { remainingPct: 60, status: 'ok', resetTime: new Date(Date.now() + 75 * 3600_000).toISOString() },
        },
        {
          id: 'claude-gpt-1',
          name: 'Claude 与 GPT 模型',
          families: ['claude', 'gpt'],
          remainingPct: 90,
          status: 'ok',
          fiveHour: { remainingPct: 90, status: 'ok', resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() },
          weekly: { remainingPct: 12, status: 'critical', resetTime: new Date(Date.now() + 40 * 3600_000).toISOString() },
        },
      ],
    };

    win.__kupadeskDesktopBridge = {
      invoke: async (action) => {
        if (action === 'quota.status') {
          quotaCalls++;
          return { ok: true, data: currentQuota };
        }
        return { ok: false };
      },
    };

    vm.runInNewContext(badgeCode, win);
    await new Promise((r) => setTimeout(r, 40));

    // 校验挂载顺序：badgeHost -> ctxRing -> permBtn -> sendBtn（全组位于极速左侧且零 DOM 争抢！）
    const badgeHost = rightBar.querySelector('[data-kupa-quota-badge="1"]');
    assert.ok(badgeHost, '应成功在底栏挂载微徽标');
    assert.equal(badgeHost.nextElementSibling, ctxRing, '微徽标应稳妥插在上下文圆环左侧');
    assert.equal(ctxRing.nextElementSibling, permBtn, '上下文圆环应稳妥位于权限按钮左侧');
    assert.equal(permBtn.nextElementSibling, sendBtn, '权限按钮后应紧跟发送按钮');
    assert.equal(badgeHost.dataset.hidden, 'false');
    assert.equal(badgeHost.dataset.level, 'ok');
    assert.equal(badgeHost.shadowRoot.querySelector('.pct-5h').textContent, '95%');
    assert.equal(badgeHost.shadowRoot.querySelector('.pct-wk').textContent, '60%');
    assert.equal(badgeHost.shadowRoot.querySelector('.wk-wrap').hidden, false);

    // 切换到 Claude 模型：5h 为 90% (ok)，但周配额 12% (critical) -> 整颗徽标应拉响 critical 视觉提示！
    modelBtn.textContent = 'Claude Opus 5.5';
    triggerMutation();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(badgeHost.shadowRoot.querySelector('.pct-5h').textContent, '90%');
    assert.equal(badgeHost.shadowRoot.querySelector('.pct-wk').textContent, '12%');
    assert.equal(badgeHost.shadowRoot.querySelector('.pct-wk').dataset.status, 'critical');
    assert.equal(badgeHost.dataset.level, 'critical', '周配额告急时整体图标色阶必须同步提醒');

    // 点击展开毛玻璃双维度浮层，包含每周配额限制 + 5 小时配额限制 + Ultra 徽章
    const pillBtn = badgeHost.shadowRoot.querySelector('.pill');
    pillBtn.click();
    const popHost = doc.getElementById('kupa-quota-popover-host');
    assert.ok(popHost);
    const popCard = popHost.shadowRoot.getElementById('kq-card');
    const popBody = popHost.shadowRoot.getElementById('kq-body');
    const popPlan = popHost.shadowRoot.getElementById('kq-plan');
    const popClose = popHost.shadowRoot.getElementById('kq-close-btn');
    assert.equal(popCard.classList.contains('open'), true);
    assert.equal(popClose.hidden, false, '点击固定后应显示常驻关闭按钮');
    assert.equal(popPlan.textContent, 'Ultra');
    assert.ok(popBody.innerHTML.includes('Gemini 模型'));
    assert.ok(popBody.innerHTML.includes('Claude 与 GPT 模型'));
    assert.ok(popBody.innerHTML.includes('每周配额限制'));
    assert.ok(popBody.innerHTML.includes('5 小时配额限制'));
    assert.ok(popBody.innerHTML.includes('60% 剩余'));

    // 收到上下文窗口浮层打开事件 -> 配额浮层自动互斥收起
    win.dispatchEvent(new win.CustomEvent('kupa-composer-popover-open', { detail: { source: 'ctx' } }));
    assert.equal(popCard.classList.contains('open'), false, '打开上下文浮层时配额浮层必须互斥收起');

    // 零重载热卸载
    win._emitFeatures({ quotaBadge: false });
    assert.equal(rightBar.querySelector('[data-kupa-quota-badge="1"]'), null);
    assert.equal(doc.getElementById('kupa-quota-popover-host'), null);
    assert.equal(win.__agQuotaBadgeInstalled, false);
    assert.ok(quotaCalls >= 1);
  } finally {
    cleanup();
  }
});

// 5. 上下文圆环关闭时平滑降级到权限按钮左侧
await test('cdp-quota-badge.js 在上下文圆环关闭时平滑降级到权限按钮左侧', async () => {
  const { win, doc, cleanup } = createMiniDom();
  try {
    const composer = doc.createElement('div');
    const rightBar = doc.createElement('div');
    const permBtn = doc.createElement('button');
    permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
    const sendBtn = doc.createElement('button');
    rightBar.appendChild(permBtn);
    rightBar.appendChild(sendBtn);
    composer.appendChild(rightBar);
    doc.body.appendChild(composer);

    win.__kupadeskDesktopBridge = {
      invoke: async () => ({
        ok: true,
        data: {
          ok: true,
          pools: [{ id: 'gemini', name: 'Gemini 模型', families: ['gemini'], remainingPct: 100, status: 'ok', fiveHour: { remainingPct: 100, status: 'ok', resetTime: '' }, weekly: null }],
        },
      }),
    };

    vm.runInNewContext(badgeCode, win);
    await new Promise((r) => setTimeout(r, 40));

    const badgeHost = rightBar.querySelector('[data-kupa-quota-badge="1"]');
    assert.ok(badgeHost);
    assert.equal(badgeHost.nextElementSibling, permBtn);
    assert.equal(badgeHost.shadowRoot.querySelector('.pct-5h').textContent, '100%');
    assert.equal(badgeHost.shadowRoot.querySelector('.wk-wrap').hidden, true);
  } finally {
    cleanup();
  }
});

// 6. 性能回归：MO 剪枝大消息子树免 DFS、ResizeObserver 消费 contentRect.width 零 clientWidth 回流、无变更跳过重复 DOM 写
await test('cdp-quota-badge.js 剪枝消息子树噪声并消除 ResizeObserver 同步回流与重复写', async () => {
  const { win, doc, cleanup } = createMiniDom();
  try {
    const observers = [];
    win.MutationObserver = class {
      constructor(cb) {
        this.cb = cb;
        observers.push(this);
      }
      observe(target) { this.target = target; }
      disconnect() {}
    };
    const roCallbacks = [];
    win.ResizeObserver = class {
      constructor(cb) { roCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    };

    const composer = doc.createElement('div');
    const rightBar = doc.createElement('div');
    let toolbarClientWidthReads = 0;
    Object.defineProperty(composer, 'clientWidth', {
      get() { toolbarClientWidthReads++; return 600; },
      configurable: true,
    });
    const permBtn = doc.createElement('button');
    permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
    rightBar.appendChild(permBtn);
    composer.appendChild(rightBar);
    doc.body.appendChild(composer);

    let rafQueue = [];
    win.requestAnimationFrame = (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    };
    win.cancelAnimationFrame = () => {};

    win.__kupadeskDesktopBridge = {
      invoke: async () => ({
        ok: true,
        data: {
          ok: true,
          pools: [{ id: 'gemini', name: 'Gemini 模型', families: ['gemini'], remainingPct: 88, status: 'ok', fiveHour: { remainingPct: 88, status: 'ok', resetTime: '' }, weekly: { remainingPct: 70, status: 'ok', resetTime: '' } }],
        },
      }),
    };

    vm.runInNewContext(badgeCode, win);
    await new Promise((r) => setTimeout(r, 40));

    // 通过 ResizeObserver 提供 contentRect.width（360 -> brief），零 clientWidth 读取
    toolbarClientWidthReads = 0;
    rafQueue = [];
    assert.ok(roCallbacks.length >= 1);
    roCallbacks[0]([{ contentRect: { width: 360 } }]);
    const badgeHost = rightBar.querySelector('[data-kupa-quota-badge="1"]');
    assert.equal(badgeHost.dataset.compact, 'brief');
    assert.equal(toolbarClientWidthReads, 0, 'ResizeObserver 命中 contentRect.width 时绝不应再同步读 clientWidth');

    // 向消息列表容器追加一个 [data-testid="agent-response"] 大节点：应被噪声剪枝直接跳过，零 querySelector DFS！
    const msgList = doc.createElement('div');
    doc.body.appendChild(msgList);
    const fakeResponse = doc.createElement('div');
    fakeResponse.setAttribute('data-testid', 'agent-response');
    let responseSubtreeQueries = 0;
    fakeResponse.querySelector = () => { responseSubtreeQueries++; return null; };
    const docObserver = observers[0];
    let docQueriesBefore = 0;
    const origDocQsa = doc.querySelectorAll;
    doc.querySelectorAll = (sel) => { docQueriesBefore++; return origDocQsa(sel); };

    docObserver.cb([{ type: 'childList', target: msgList, addedNodes: [fakeResponse], removedNodes: [] }]);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(responseSubtreeQueries, 0, '追加 agent-response 消息节点时必须剪枝，禁止对其子树运行 querySelector DFS');
    assert.equal(docQueriesBefore, 0, '纯噪声消息增删不应触发 240ms 全文档 scanAndMount');
    doc.querySelectorAll = origDocQsa;
  } finally {
    cleanup();
  }
});

console.log(`\nALL ${passed} QUOTA BADGE TESTS PASSED!`);

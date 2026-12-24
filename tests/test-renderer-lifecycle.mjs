import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './_helpers.mjs';

const widgetSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-widget.js'), 'utf8');
const thoughtSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-thought-translate.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');

function createClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach((c) => c && set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    toString: () => Array.from(set).join(' '),
  };
}

function createEl(tag = 'div', attrsInit = {}) {
  const attrs = new Map(Object.entries(attrsInit));
  const listeners = new Map();
  const el = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id: attrsInit.id || '',
    dataset: {},
    style: {
      setProperty(k, v) {
        this[k] = v;
      },
      removeProperty(k) {
        delete this[k];
      },
    },
    classList: createClassList(),
    children: [],
    childNodes: [],
    parentElement: null,
    isConnected: false,
    textContent: '',
    innerHTML: '',
    checked: false,
    disabled: false,
    hidden: false,
    value: '',
    scrollTop: 0,
    clientHeight: 120,
    offsetWidth: 200,
    offsetHeight: 120,
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.classList.toString();
      return attrs.has(k) ? attrs.get(k) : null;
    },
    setAttribute(k, v) {
      const val = String(v);
      if (k === 'id') this.id = val;
      attrs.set(k, val);
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement && child.parentElement !== this) {
        child.remove();
      }
      child.parentElement = this;
      const setConn = (n, v) => {
        if (!n || n.nodeType !== 1) return;
        n.isConnected = v;
        for (const c of n.children || []) setConn(c, v);
      };
      setConn(child, this.isConnected);
      this.children.push(child);
      this.childNodes.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (!child) return child;
      child.parentElement = this;
      child.isConnected = this.isConnected;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) {
        this.children.splice(idx, 0, child);
        this.childNodes.splice(idx, 0, child);
      } else {
        this.children.push(child);
        this.childNodes.push(child);
      }
      return child;
    },
    replaceChildren(...nodes) {
      for (const ch of this.children) {
        ch.parentElement = null;
        ch.isConnected = false;
      }
      this.children = [];
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      const p = this.parentElement;
      if (p) {
        p.children = p.children.filter((x) => x !== this);
        p.childNodes = p.childNodes.filter((x) => x !== this);
      }
      this.parentElement = null;
      this.isConnected = false;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSimple(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matchesSimple(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = listeners.get(evt.type);
      if (!set) return;
      for (const fn of Array.from(set)) fn(evt);
    },
    getBoundingClientRect: () => ({ left: 100, top: 10, right: 220, bottom: 38, width: 120, height: 28 }),
    focus() {},
    blur() {},
    attachShadow() {
      const sr = createEl('shadow-root');
      sr.host = this;
      sr.isConnected = this.isConnected;
      sr.getElementById = (id) => sr.querySelector(`#${id}`);
      const origQs = sr.querySelector.bind(sr);
      const virtualChildren = new Map();
      sr.querySelector = (sel) => {
        const real = origQs(sel);
        if (real) return real;
        if (sr.innerHTML && sel) {
          if (!virtualChildren.has(sel)) {
            const stub = createEl('div');
            stub.isConnected = true;
            virtualChildren.set(sel, stub);
          }
          return virtualChildren.get(sel);
        }
        return null;
      };
      this.shadowRoot = sr;
      return sr;
    },
    click() {
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    },
  };
  return el;
}

function matchesSimple(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const parts = String(selector || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (part.startsWith('#') && el.id === part.slice(1)) return true;
    if (part.startsWith('.') && el.classList.contains(part.slice(1))) return true;
    const tagAttrM = part.match(/^([a-z]+)?\[([^=\]]+)(?:="([^"]*)")?\]$/i);
    if (tagAttrM) {
      const [, tag, k, v] = tagAttrM;
      if (tag && el.tagName !== tag.toUpperCase()) continue;
      if (v === undefined ? el.hasAttribute(k) : el.getAttribute(k) === v) return true;
    }
    if (/^[a-z]+$/i.test(part) && el.tagName === part.toUpperCase()) return true;
  }
  return false;
}

// =========================================================================
// 1. desktop/renderer-ls-rpc.js 已彻底移除（不再拦截 fetch / WebSocket）
// =========================================================================
{
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, 'desktop/renderer-ls-rpc.js')),
    false,
    'desktop/renderer-ls-rpc.js 必须已彻底删除'
  );
  console.log('Part 1 (renderer-ls-rpc.js 已彻底移除校验) 通过 ✓');
}

// =========================================================================
// 2. renderer-widget.js: in-flight state IPC resolving after destroy creates zero ghost DOM
// =========================================================================
{
  const html = createEl('html');
  html.isConnected = true;
  const head = createEl('head');
  const body = createEl('body');
  html.appendChild(head);
  html.appendChild(body);
  const topbarHost = createEl('div', { 'data-testid': 'pane-titlebar-toolbar' });
  const topbarRight = createEl('div');
  const existingBtn = createEl('button');
  topbarRight.appendChild(existingBtn);
  topbarHost.appendChild(topbarRight);
  body.appendChild(topbarHost);
  const composerBox = createEl('div', { 'data-testid': 'agent-input-box' });
  body.appendChild(composerBox);

  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: html,
    head,
    body,
    createElement: (tag) => createEl(tag),
    getElementById: (id) => html.querySelector(`#${id}`),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };

  let resolveFirstState = null;
  let stateCalls = 0;
  const bridge = {
    invoke: (action) => {
      if (action === 'state') {
        stateCalls++;
        if (stateCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstState = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          data: {
            cnToolkit: { state: { enableFileReveal: true, autoTranslateThinking: true } },
            release: { updateAvailable: false },
          },
        });
      }
      return Promise.resolve({ ok: true, data: {} });
    },
  };

  const sandbox = {
    document: doc,
    location: { origin: 'http://127.0.0.1:42000', protocol: 'http:', hostname: '127.0.0.1' },
    __kupadeskDesktopBridge: bridge,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(24,24,27)' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    Promise,
    Map,
    Set,
    WeakMap,
    Date,
    URL,
    Object,
    Array,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  vm.runInContext(widgetSrc, ctx, { filename: 'renderer-widget.pass1.js' });
  assert.equal(typeof sandbox.window.__kupadeskDesktopDestroy, 'function');
  assert.equal(typeof resolveFirstState, 'function', '首次挂载应发起异步 state IPC');

  // Destroy BEFORE the in-flight state promise resolves!
  sandbox.window.__kupadeskDesktopDestroy();
  resolveFirstState({
    ok: true,
    data: {
      cnToolkit: { state: { enableFileReveal: true } },
      release: { updateAvailable: false },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    html.querySelectorAll('[data-kupadesk-topbar="1"]').length,
    0,
    'destroy() 后才返回的异步 state 不得重新创建幽灵顶栏 DOM'
  );
  assert.equal(
    html.querySelectorAll('#kupadesk-float-host').length,
    0,
    'destroy() 后不得残留浮窗宿主节点'
  );

  // Re-inject cleanly
  vm.runInContext(widgetSrc, ctx, { filename: 'renderer-widget.pass2.js' });
  await new Promise((r) => setTimeout(r, 20));
  sandbox.window.__kupadeskDesktopDestroy();
  assert.equal(html.querySelectorAll('[data-kupadesk-topbar="1"]').length, 0, '二次销毁后应零残留');
  console.log('Part 2 (renderer-widget.js 异步竞态销毁与重注入零残留) 通过 ✓');
}

// =========================================================================
// 2B. renderer-widget.js: P0-8 domObserver/isOwnNode + unobserveThoughtTarget singleton MO + offline storm guard + hidden pause
// =========================================================================
{
  const html = createEl('html');
  html.isConnected = true;
  const head = createEl('head');
  const body = createEl('body');
  html.appendChild(head);
  html.appendChild(body);
  const topbarHost = createEl('div', { 'data-testid': 'pane-titlebar-toolbar' });
  let topbarRectCalls = 0;
  topbarHost.getBoundingClientRect = () => {
    topbarRectCalls++;
    return { left: 100, top: 10, right: 220, bottom: 38, width: 120, height: 28 };
  };
  body.appendChild(topbarHost);

  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: html,
    head,
    body,
    createElement: (tag) => createEl(tag),
    getElementById: (id) => html.querySelector(`#${id}`),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of Array.from(docListeners.get(ev.type) || [])) fn(ev);
    },
  };

  let moConstructCount = 0;
  let activeMo = null;
  const moObserveLog = [];
  class SpyMutationObserver {
    constructor(cb) {
      moConstructCount++;
      this.cb = cb;
      this.targets = [];
      activeMo = this;
    }
    observe(target, opts) {
      this.targets.push({ target, opts });
      moObserveLog.push({ target, opts });
    }
    disconnect() {
      this.targets = [];
    }
  }

  let runtimeOwnCalls = 0;
  let stateCalls = 0;
  let stateShouldFail = true;
  const scheduledRafs = [];
  const intervalCbs = [];
  let fakeNow = 100_000;

  const sandbox = {
    document: doc,
    location: { origin: 'http://127.0.0.1:42000', protocol: 'http:', hostname: '127.0.0.1' },
    __kupaRuntime: {
      isOwnNode: (n) => {
        runtimeOwnCalls++;
        return Boolean(n && n.getAttribute?.('data-kupa-own') === '1');
      },
      markOwnHost: (el) => {
        el.setAttribute('data-kupa-own', '1');
        return el;
      },
      theme: { get: () => 'dark', subscribe: () => () => {} },
    },
    __kupadeskDesktopBridge: {
      invoke: async (action) => {
        if (action === 'state') {
          stateCalls++;
          if (stateShouldFail) return { ok: false, offline: true, error: 'offline' };
          return { ok: true, data: { etag: 'e1', cnToolkit: { state: { enableFileReveal: true } } } };
        }
        return { ok: true, data: {} };
      },
    },
    MutationObserver: SpyMutationObserver,
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(24,24,27)' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (cb, ms) => setTimeout(cb, Math.min(ms || 0, 10)),
    clearTimeout,
    setInterval: (cb) => {
      intervalCbs.push(cb);
      return intervalCbs.length;
    },
    clearInterval() {},
    requestAnimationFrame: (cb) => {
      scheduledRafs.push(cb);
      return scheduledRafs.length;
    },
    cancelAnimationFrame() {},
    Promise,
    Map,
    Set,
    WeakMap,
    Date: { now: () => fakeNow },
    URL,
    Object,
    Array,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  vm.runInContext(widgetSrc, ctx, { filename: 'renderer-widget.perf.js' });
  await new Promise((r) => setTimeout(r, 15));

  // 1. Root domObserver must NOT listen to 'class'
  assert.equal(moConstructCount, 1, '只能存在 1 个共享 MutationObserver 实例');
  const rootObs = activeMo.targets.find((x) => x.target === html);
  assert.ok(rootObs, '应监听 documentElement');
  assert.equal(rootObs.opts.attributeFilter.includes('class'), false, '根级 attributeFilter 不应包含 class');

  // 2. Non-header style/class noise skips isOwnNode & closest; host nodes never fall through to fallback closest
  const plainNode = createEl('div');
  body.appendChild(plainNode);
  let fallbackClosestCalls = 0;
  plainNode.closest = () => {
    fallbackClosestCalls++;
    return null;
  };
  plainNode.matches = () => false;
  runtimeOwnCalls = 0;
  const rafBefore = scheduledRafs.length;
  activeMo.cb([
    { type: 'attributes', attributeName: 'style', target: plainNode },
    { type: 'attributes', attributeName: 'class', target: plainNode },
    { type: 'attributes', attributeName: 'aria-expanded', target: plainNode },
  ]);
  assert.equal(runtimeOwnCalls, 0, '非顶栏 style/class 与 aria-expanded 噪声应在调用 isOwnNode 前被 O(1) 过滤');
  assert.equal(fallbackClosestCalls, 0, '噪声属性不得触发 closest()');
  assert.equal(scheduledRafs.length, rafBefore, '噪声属性不得调度 rAF');

  // 3. urgentTopbar header insertion must NOT synchronously call syncTopbarTriggers() inside MO microtask
  const hdr = createEl('header');
  body.appendChild(hdr);
  const rectBefore = topbarRectCalls;
  activeMo.cb([{ type: 'childList', target: body, addedNodes: [hdr], removedNodes: [] }]);
  assert.equal(topbarRectCalls, rectBefore, 'MO 微任务内不得同步执行 syncTopbarTriggers() 强制回流');
  assert.ok(scheduledRafs.length > rafBefore, '应合并到下一帧 rAF 执行');

  // 4. Offline !stateData storm guard: 10 syncUi frames within 1s must NOT fire more than 1 state IPC
  assert.equal(stateCalls, 1, '冷启动应先发起 1 次 state');
  for (let i = 0; i < 10; i++) {
    fakeNow += 16;
    const div = createEl('div');
    body.appendChild(div);
    activeMo.cb([{ type: 'childList', target: body, addedNodes: [div], removedNodes: [] }]);
    while (scheduledRafs.length) scheduledRafs.shift()();
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(stateCalls, 1, 'stateData 为空且在 2500ms 冷却期内，高频 DOM 变更不得引发并发 state IPC 风暴');

  // 5. After 2500ms cooldown + sidecar online, state loads; then hidden page must pause polling and visibilitychange resumes
  stateShouldFail = false;
  fakeNow += 3000;
  intervalCbs.forEach((cb) => cb());
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stateCalls, 2, '冷却结束后应恢复拉取并成功加载 state');

  doc.hidden = true;
  fakeNow += 30_000;
  intervalCbs.forEach((cb) => cb());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stateCalls, 2, 'document.hidden=true 时轮询必须完全暂停，零后台 IPC');

  doc.hidden = false;
  doc.dispatchEvent({ type: 'visibilitychange' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stateCalls, 3, '切回前台 visibilitychange 应立即补拉 state');

  // 6. unobserveThoughtTarget uses the SAME single MutationObserver and prunes detached targets
  const t1 = createEl('div');
  const t2 = createEl('div');
  const tDetached = createEl('div');
  body.appendChild(t1);
  body.appendChild(t2);
  body.appendChild(tDetached);
  sandbox.window.__kupaDesktopHost.observeThoughtTarget(t1);
  sandbox.window.__kupaDesktopHost.observeThoughtTarget(t2);
  sandbox.window.__kupaDesktopHost.observeThoughtTarget(tDetached);
  tDetached.remove();
  sandbox.window.__kupaDesktopHost.unobserveThoughtTarget(t1);
  assert.equal(moConstructCount, 1, 'unobserveThoughtTarget 严禁新建第二个 MutationObserver');
  const observedSet = new Set(activeMo.targets.map((x) => x.target));
  assert.equal(observedSet.has(html), true, '重建后必须保留根监听');
  assert.equal(observedSet.has(t2), true, '重建后必须保留仍连接的存活思考目标');
  assert.equal(observedSet.has(t1), false, '已解绑目标不得继续监听');
  assert.equal(observedSet.has(tDetached), false, '已脱离 DOM 的目标必须被同步剪枝');

  sandbox.window.__kupadeskDesktopDestroy();
  console.log('Part 2B (renderer-widget.js P0-8/P1 MO过滤、单Observer解绑、防IPC风暴与隐藏页暂停) 通过 ✓');
}

// =========================================================================
// 3. renderer-thought-translate.js: bridge thought.translate + destroy abort/DOM cleanup
// =========================================================================
{
  const html = createEl('html');
  html.isConnected = true;
  const head = createEl('head');
  const body = createEl('body');
  html.appendChild(head);
  html.appendChild(body);

  // Build an expanded thinking panel matching renderer-thought-translate selectors
  const container = createEl('div');
  const btn = createEl('button', { 'data-testid': 'thinking-collapsible-trigger', 'aria-expanded': 'true' });
  btn.textContent = 'Thought for 3s';
  const scrollDiv = createEl('div');
  scrollDiv.className = 'overflow-y-auto';
  const inner = createEl('div');
  const p = createEl('p');
  const pText = 'Analyzing the module boundaries and verifying lifecycle teardown behavior across layers.';
  p.textContent = pText;
  p.childNodes.push({ nodeType: 3, nodeValue: pText });
  inner.appendChild(p);
  scrollDiv.appendChild(inner);
  container.appendChild(btn);
  container.appendChild(scrollDiv);
  body.appendChild(container);

  const doc = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    createElement: (tag) => createEl(tag),
    getElementById: (id) => html.querySelector(`#${id}`),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };

  let bridgeTranslateCalled = 0;
  let resolveTranslate = null;
  const sandbox = {
    document: doc,
    location: { origin: 'http://127.0.0.1:42000' },
    __kupaDesktopHost: {
      getStateData: () => ({
        cnToolkit: {
          state: {
            autoTranslateThinking: true,
          },
        },
      }),
      isStateLoadedOnce: () => true,
      isPluginDisabled: () => false,
      getCurrentTheme: () => 'dark',
    },
    __kupadeskDesktopBridge: {
      invoke: (action) => {
        if (action === 'thought.translate') {
          bridgeTranslateCalled++;
          return new Promise((resolve) => {
            resolveTranslate = resolve;
          });
        }
        return Promise.resolve({ ok: true, data: {} });
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    AbortController,
    getComputedStyle: () => ({ position: 'static', fontSize: '13px', lineHeight: '20px', paddingLeft: '0px' }),
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    Promise,
    Map,
    Set,
    WeakMap,
    Date,
    Object,
    Array,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  vm.runInContext(thoughtSrc, ctx, { filename: 'renderer-thought-translate.js' });
  assert.ok(sandbox.window.__kupaThoughtTranslate, '__kupaThoughtTranslate 必须挂载');

  // Trigger scan via free online thought.translate bridge
  sandbox.window.__kupaThoughtTranslate.scanNow();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridgeTranslateCalled, 1, '思考翻译必须直走 bridge thought.translate 而不调用内部模型 RPC');
  assert.ok(container.querySelector('[data-kd-thought-ctrl="1"]'), '翻译进行中应已挂载思考翻译控制条');

  // Destroy while translation is still in-flight: must abort & ignore late response!
  sandbox.window.__agThoughtTranslateDestroy();
  assert.equal(container.querySelector('[data-kd-thought-ctrl="1"]'), null, 'destroy() 必须立即移除悬浮控制条');
  if (resolveTranslate) {
    resolveTranslate({ ok: true, data: { translations: ['迟到译文不应复活'], engine: 'google' } });
    resolveTranslate = null;
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(scrollDiv.querySelector('[data-kd-thought-trans="1"]'), null, '销毁后迟到译文不得复活 DOM');

  // Re-inject, complete a real translation so [data-kd-thought-trans="1"] is rendered, then destroy() must remove it
  vm.runInContext(thoughtSrc, ctx, { filename: 'renderer-thought-translate.pass2.js' });
  sandbox.window.__kupaThoughtTranslate.scanNow();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridgeTranslateCalled, 2, '重注入后应能正常发起翻译');
  if (resolveTranslate) {
    resolveTranslate({ ok: true, data: { translations: ['已分析模块边界并验证生命周期卸载行为。'], engine: 'google' } });
    resolveTranslate = null;
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(scrollDiv.querySelector('[data-kd-thought-trans="1"]'), '翻译完成后应已渲染译文包裹层');
  assert.equal(inner.classList.contains('kd-thought-orig-hidden'), true, '译文模式下原文应被隐藏');

  sandbox.window.__agThoughtTranslateDestroy();
  assert.equal(
    scrollDiv.querySelector('[data-kd-thought-trans="1"]'),
    null,
    'destroy() 必须彻底移除 [data-kd-thought-trans="1"] 节点而不是仅隐藏'
  );
  assert.equal(
    inner.classList.contains('kd-thought-orig-hidden'),
    false,
    'destroy() 必须恢复原文节点可见'
  );
  assert.equal(
    container.querySelector('[data-kd-thought-ctrl="1"]'),
    null,
    'destroy() 必须移除悬浮控制条'
  );
  console.log('Part 3 (renderer-thought-translate.js 降级回退与卸载清理) 通过 ✓');
}

// =========================================================================
// 4. sidecars/prompt_panel/app.js: concurrent loadState vs saveCnSetting epoch guard
// =========================================================================
{
  const elems = new Map();
  const getOrCreateById = (id) => {
    if (!elems.has(id)) {
      const el = createEl('div', { id });
      el.isConnected = true;
      elems.set(id, el);
    }
    return elems.get(id);
  };
  const loadingEl = getOrCreateById('loading');
  const loadingCaption = createEl('div');
  loadingCaption.classList.add('loading-caption');
  loadingEl.appendChild(loadingCaption);

  const root = {
    getElementById: (id) => getOrCreateById(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: createEl('html'),
    body: createEl('body'),
    getElementById: () => null,
    createElement: (tag) => createEl(tag),
    addEventListener() {},
    removeEventListener() {},
  };

  let resolveStaleLoad = null;
  let loadCalls = 0;
  let lastObservedState = null;

  const baseState = (enableFileReveal, etag) => ({
    etag,
    cnToolkit: {
      state: {
        enableFileReveal,
        enableRule: true,
        autoTranslateThinking: true,
      },
      summary: { installed: true, mode: 'cdp', status: 'ready' },
    },
    cdp: { active: true, port: 9222, targets: 1 },
    quota: { pools: [] },
    release: { currentVersion: '3.0.0', updateAvailable: false },
    mcp: { enabled: true },
  });

  const invokeFn = (action, payload) => {
    if (action === 'state') {
      loadCalls++;
      if (loadCalls === 1) {
        return new Promise((resolve) => {
          resolveStaleLoad = resolve;
        });
      }
      return Promise.resolve(baseState(false, 'etag-new'));
    }
    if (action === 'cn.settings') {
      return Promise.resolve({
        ...baseState(Boolean(payload.enableFileReveal), 'etag-saved'),
        needsReload: false,
      });
    }
    return Promise.resolve({});
  };

  const sandbox = {
    document: doc,
    __kupadeskPanelEmbedded: true,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    URLSearchParams,
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Map,
    Set,
    Date,
    Object,
    Array,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(appSrc, ctx, { filename: 'sidecars/prompt_panel/app.js' });

  const ctrl = sandbox.window.__kupadeskMountPanel({
    root,
    themeEl: doc.documentElement,
    embedded: true,
    invoke: invokeFn,
    onStateUpdate: (data) => {
      lastObservedState = data;
    },
  });

  assert.equal(typeof resolveStaleLoad, 'function', '初始化挂载应触发首次 state 拉取');

  // While initial loadState (enableFileReveal: true) is still in-flight, user toggles enableFileReveal -> false!
  const revealToggle = getOrCreateById('cdp-enable-reveal');
  revealToggle.checked = false;
  revealToggle.dispatchEvent({ type: 'change', target: revealToggle });

  // Wait for saveCnSetting to complete first
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lastObservedState?.cnToolkit?.state?.enableFileReveal, false, '保存设置后应立即提交新状态 (enableFileReveal=false)');

  // Now the earlier stale loadState (enableFileReveal: true) resolves late — epoch guard MUST discard it!
  resolveStaleLoad(baseState(true, 'etag-stale'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    lastObservedState?.cnToolkit?.state?.enableFileReveal,
    false,
    '早于写操作发起的迟到 loadState 必须被 stateEpoch 丢弃，禁止回滚覆盖新开关状态'
  );

  ctrl.destroy();
  console.log('Part 4 (app.js stateEpoch 防旧快照回滚覆盖) 通过 ✓');
}

console.log('ALL BATCH 5 RENDERER & PANEL LIFECYCLE TESTS PASSED!');

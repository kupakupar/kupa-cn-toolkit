import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './_helpers.mjs';

const lsRpcSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-ls-rpc.js'), 'utf8');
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
// 1. renderer-ls-rpc.js: install + destroy() restores fetch & WebSocket.prototype.send
// =========================================================================
{
  const origFetch = async () => ({ ok: true, status: 200, headers: new Map(), text: async () => '{}' });
  function FakeWS() {}
  const origSend = function fakeSend() {};
  FakeWS.prototype.send = origSend;

  const sandbox = {
    location: { origin: 'http://127.0.0.1:42000', protocol: 'http:', hostname: '127.0.0.1' },
    fetch: origFetch,
    WebSocket: FakeWS,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    AbortController,
    setTimeout,
    clearTimeout,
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
  vm.runInContext(lsRpcSrc, ctx, { filename: 'renderer-ls-rpc.js' });

  assert.ok(sandbox.window.__kupaRendererLsRpc, '__kupaRendererLsRpc 必须挂载');
  assert.notEqual(sandbox.window.fetch, origFetch, '安装后应包装 window.fetch');
  assert.notEqual(FakeWS.prototype.send, origSend, '安装后应包装 WebSocket.prototype.send');

  sandbox.window.__kupaRendererLsRpc.destroy();
  assert.equal(sandbox.window.fetch, origFetch, 'destroy() 必须还原原始 window.fetch');
  assert.equal(FakeWS.prototype.send, origSend, 'destroy() 必须还原原始 WebSocket.prototype.send');
  assert.equal(sandbox.window.__kupaRendererLsRpc, undefined, 'destroy() 必须清理 __kupaRendererLsRpc');
  assert.equal(sandbox.window.__kupaRendererLsRpcInstalled, false, 'destroy() 必须复位安装标志');

  // Re-inject cleanly
  vm.runInContext(lsRpcSrc, ctx, { filename: 'renderer-ls-rpc.reinject.js' });
  assert.ok(sandbox.window.__kupaRendererLsRpc, '销毁后重注入必须成功');
  sandbox.window.__kupaRendererLsRpc.destroy();
  console.log('Part 1 (renderer-ls-rpc.js 卸载还原与重注入) 通过 ✓');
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
            cnToolkit: { state: { enableCn: true, autoTranslateThinking: true } },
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
      cnToolkit: { state: { enableCn: true } },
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
// 3. renderer-thought-translate.js: missing __kupaRendererLsRpc graceful fallback & destroy abort/DOM cleanup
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
    // Intentionally omit __kupaRendererLsRpc to verify safeLsRpc degradation!
    __kupaDesktopHost: {
      getStateData: () => ({
        cnToolkit: {
          state: {
            autoTranslateThinking: true,
            thoughtTranslateEngine: 'model',
            thoughtTranslateModelId: 'auto',
          },
        },
      }),
      isStateLoadedOnce: () => true,
      isPluginDisabled: () => false,
      getCurrentTheme: () => 'dark',
    },
    __kupadeskDesktopBridge: {
      invoke: (action) => {
        if (action === 'thought.translateModel') {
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

  // Trigger scan while __kupaRendererLsRpc is missing
  sandbox.window.__kupaThoughtTranslate.scanNow();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bridgeTranslateCalled, 1, '缺失 __kupaRendererLsRpc 时必须降级到 bridge thought.translateModel 而不抛异常');
  assert.ok(container.querySelector('[data-kd-thought-ctrl="1"]'), '翻译进行中应已挂载思考翻译控制条');

  // Destroy while translation is still in-flight: must abort & ignore late response!
  sandbox.window.__agThoughtTranslateDestroy();
  assert.equal(container.querySelector('[data-kd-thought-ctrl="1"]'), null, 'destroy() 必须立即移除悬浮控制条');
  if (resolveTranslate) {
    resolveTranslate({ ok: true, data: { translations: ['迟到译文不应复活'], engine: 'model' } });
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
    resolveTranslate({ ok: true, data: { translations: ['已分析模块边界并验证生命周期卸载行为。'], engine: 'model' } });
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

  const baseState = (enableCn, etag) => ({
    etag,
    cnToolkit: {
      state: {
        enableCn,
        enableBrand: false,
        enableRule: true,
        autoTranslateThinking: true,
        thoughtTranslateEngine: 'model',
        thoughtTranslateModelId: 'auto',
      },
      summary: { installed: true, mode: 'cdp', status: 'ready' },
    },
    cdp: { active: true, port: 9222, targets: 1 },
    quota: { pools: [] },
    release: { currentVersion: '2.3.7', updateAvailable: false },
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
    if (action === 'cn.models') {
      return Promise.resolve({ models: [] });
    }
    if (action === 'cn.settings') {
      return Promise.resolve({
        ...baseState(Boolean(payload.enableCn), 'etag-saved'),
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

  // While initial loadState (enableCn: true) is still in-flight, user toggles enableCn -> false!
  const cnToggle = getOrCreateById('cdp-enable-cn');
  cnToggle.checked = false;
  cnToggle.dispatchEvent({ type: 'change', target: cnToggle });

  // Wait for saveCnSetting to complete first
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lastObservedState?.cnToolkit?.state?.enableCn, false, '保存设置后应立即提交新状态 (enableCn=false)');

  // Now the earlier stale loadState (enableCn: true) resolves late — epoch guard MUST discard it!
  resolveStaleLoad(baseState(true, 'etag-stale'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    lastObservedState?.cnToolkit?.state?.enableCn,
    false,
    '早于写操作发起的迟到 loadState 必须被 stateEpoch 丢弃，禁止回滚覆盖新开关状态'
  );

  ctrl.destroy();
  console.log('Part 4 (app.js stateEpoch 防旧快照回滚覆盖) 通过 ✓');
}

console.log('ALL BATCH 5 RENDERER & PANEL LIFECYCLE TESTS PASSED!');

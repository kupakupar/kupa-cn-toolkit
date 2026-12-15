import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ROOT = __H_ROOT;

// Test 1: plugin.json / hooks.json / sidecar.json 完成 Kupa CN Toolkit 剥离重构
{
  const plugin = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'kupa-cn-toolkit');
  assert.equal(plugin.displayName, 'Kupa CN Toolkit');
  assert.equal(plugin.version, __readPluginVersion());
  assert.equal(plugin.logo, 'assets/logo.svg');
  assert.equal(JSON.stringify(plugin).includes('/core'), false, 'plugin.json 不应残留 /core 引导');

  const hooksCfg = JSON.parse(readFileSync(join(ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooksCfg['kupa-cn-toolkit'], 'hooks.json 应使用 kupa-cn-toolkit 键');
  assert.equal('SessionStart' in hooksCfg['kupa-cn-toolkit'], false, '不应残留 SessionStart 注入 hook');
  assert.equal('PreInvocation' in hooksCfg['kupa-cn-toolkit'], false, '不应残留 PreInvocation 注入 hook');
  assert.equal('PreToolUse' in hooksCfg['kupa-cn-toolkit'], false, '不应残留已下线的 PreToolUse 命令守卫');
  assert.ok(hooksCfg['kupa-cn-toolkit'].Stop, '应保留 Stop 自动中文标题');

  const sidecar = JSON.parse(readFileSync(join(ROOT, 'sidecars/prompt_panel/sidecar.json'), 'utf8'));
  assert.equal(sidecar.display_name, 'Kupa CN Toolkit');
  assert.equal(sidecar.has_web_ui, true);
  assert.equal(sidecar.restart_policy, 'always');
  assert.equal(sidecar.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', 'sidecar.json 应声明官方 AUX_PANE 永久入口');

  for (const removedRel of [
    'hooks/inject.mjs',
    'lib/cloud-client.mjs',
    'lib/win-native.mjs',
    'lib/store.mjs',
    'lib/updater.mjs',
    'lib/zip-mini.mjs',
    'scripts',
    'skills/core',
    'desktop/install-desktop.cjs',
    'desktop/main-host.cjs',
    'desktop/renderer-ls-rpc.js',
    'lib/cn-runner.cjs',
    'vendor/antigravity-file-reveal-plugin',
    'hooks/command-guard.mjs',
    'lib/command-guard.cjs',
    'lib/cdp-prompt-predict.js',
    'lib/prompt-predictor.mjs',
  ]) {
    assert.equal(existsSync(join(ROOT, removedRel)), false, `应已删除旧文件或目录: ${removedRel}`);
  }
  console.log('Test 1 (plugin/hooks/sidecar 与目录剥离) PASSED');
}

// Test 2: 侧边面板 HTML/CSS 结构与已下线悬浮窗/预知清理校验
const llmTranslation = require(join(ROOT, 'lib/llm-translation.cjs'));
function readPanelBodyHtml() {
  const html = readFileSync(join(ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
  const m = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  assert.ok(m, 'index.html 必须包含 <body>');
  return m[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').trim();
}
{
  assert.equal(llmTranslation.readLogoDataUrl, undefined, 'readLogoDataUrl 必须已下线');
  assert.equal(llmTranslation.readPanelAssets, undefined, 'readPanelAssets 必须已下线');
  const bodyHtml = readPanelBodyHtml();
  const css = readFileSync(join(ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
  assert.ok(bodyHtml.includes('id="card-desktop-mount"'), 'bodyHtml 需包含桌面运行态维护卡片');
  assert.ok(bodyHtml.includes('id="card-group-translate"'), 'bodyHtml 需包含汉化与翻译分组卡片');
  assert.ok(bodyHtml.includes('id="card-group-ux"'), 'bodyHtml 需包含界面与效率分组卡片');
  assert.equal(bodyHtml.includes('id="card-cn-features"'), false, '不应残留已移除的规范与安全卡片');
  assert.equal(bodyHtml.includes('id="nav-tabs"'), false, '不应残留旧版 4 标签导航');
  assert.equal(bodyHtml.includes('id="cn-thought-opts-wrap"'), false, '不应残留思考模型引擎子选项');
  assert.equal(bodyHtml.includes('id="cn-prompt-predict"'), false, '不应残留已下线的下一句提示词预知开关');
  assert.equal(bodyHtml.includes('id="cn-prompt-predict-model"'), false, '不应残留已下线的预知模型选择器');
  assert.equal(bodyHtml.includes('id="cdp-enable-topbar"'), false, '不应残留已下线的标题栏悬浮入口开关');
  assert.equal(bodyHtml.includes('id="cn-restore-official-btn"'), false, '不应残留旧版 app.asar 一键还原入口');
  assert.equal(/<script\b/i.test(bodyHtml), false, 'bodyHtml 必须剔除 script 标签');
  assert.ok(css.includes('[data-mcp-global="1"]'), 'css 需包含官方左侧栏全局 MCP App 布局样式');
  console.log('Test 2 (面板结构与已下线悬浮窗/预知清理校验) PASSED');
}

// 轻量 DOM / Shadow DOM 沙箱构造器（支持 capture/bubble）
function createDomSandbox({ innerWidth = 1366, innerHeight = 820 } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const storage = new Map();
  const elementsById = new Map();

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
    toggle(c, force) {
      const has = this.set.has(c);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.set.add(c);
      else this.set.delete(c);
      this._syncToAttr();
      return next;
    }
    contains(c) { return this.set.has(c); }
  }

  class FakeElement {
    constructor(tagName = 'div', ownerDoc = null) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDoc;
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.shadowRoot = null;
      this._attrs = {};
      this.dataset = {};
      this.style = { cssText: '' };
      this._textContent = '';
      this._innerHTML = '';
      this._listeners = new Map();
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.type = '';
      this.scrollTop = 0;
      this.rect = { left: 100, top: 80, right: 500, bottom: 112, width: 400, height: 32 };
      this.classList = new FakeClassList(this);
    }
    get id() { return this._attrs.id || ''; }
    set id(v) {
      if (this._attrs.id && elementsById.get(this._attrs.id) === this) elementsById.delete(this._attrs.id);
      this._attrs.id = String(v);
      if (v) elementsById.set(this._attrs.id, this);
    }
    get className() { return this._attrs.class || ''; }
    set className(v) {
      this._attrs.class = String(v || '');
      this.classList._syncFromAttr();
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body || cur._isShadowRoot) return true;
        cur = cur.parentNode || cur.parentElement;
      }
      return false;
    }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
    }
    setAttribute(k, v) {
      const val = String(v);
      if (k === 'id') { this.id = val; return; }
      if (k === 'class') { this.className = val; return; }
      this._attrs[k] = val;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this._attrs.class ?? null;
      return k in this._attrs ? this._attrs[k] : null;
    }
    hasAttribute(k) { return k in this._attrs; }
    removeAttribute(k) { delete this._attrs[k]; }
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this._isShadowRoot ? null : this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentElement) {
        const oldIdx = child.parentElement.children.indexOf(child);
        if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
      }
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
    contains(node) {
      if (!node) return false;
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement || cur.parentNode;
      }
      return false;
    }
    attachShadow({ mode = 'open' } = {}) {
      const sr = new FakeElement('#shadow-root', this.ownerDocument);
      sr._isShadowRoot = true;
      sr.host = this;
      sr.mode = mode;
      sr.getElementById = (id) => findInTree(sr, (n) => n.id === id);
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener(type, fn, opts) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      const capture = opts === true || Boolean(opts && opts.capture);
      this._listeners.get(type).push({ fn, capture });
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.composedPath = ev.composedPath || (() => {
        const path = [];
        let cur = ev.target;
        while (cur) {
          path.push(cur);
          cur = cur.parentElement || cur.parentNode || cur.host || null;
        }
        path.push(doc, win);
        return path;
      });
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => { ev._stopped = true; });
      const isRootDispatch = !ev._dispatching;
      ev._dispatching = true;
      if (isRootDispatch) {
        doc._dispatchCapture(ev);
        if (!ev._stopped) {
          const pathNodes = [];
          let cur = this;
          while (cur) {
            pathNodes.push(cur);
            cur = cur.parentElement || cur.parentNode || cur.host || null;
          }
          for (let i = pathNodes.length - 1; i >= 1 && !ev._stopped; i--) {
            const node = pathNodes[i];
            if (typeof node._runListeners === 'function') node._runListeners(ev, true);
          }
        }
      }
      if (!ev._stopped) this._runListeners(ev, false);
      if (isRootDispatch) delete ev._dispatching;
      if (!ev._stopped) {
        const nextParent = this.parentElement || this.parentNode;
        if (nextParent) nextParent.dispatchEvent(ev);
        else if (this === doc.documentElement) {
          doc.dispatchEvent(ev);
          win.dispatchEvent(ev);
        }
      }
      return true;
    }
    _runListeners(ev, capturePhase) {
      ev.currentTarget = this;
      const list = this._listeners.get(ev.type) || [];
      for (const entry of [...list]) {
        if (Boolean(entry.capture) !== Boolean(capturePhase)) continue;
        entry.fn.call(this, ev);
      }
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    }
    focus() {
      doc.activeElement = this;
    }
    scrollIntoView() {}
    getBoundingClientRect() { return this.rect; }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      if (this.tagName === 'SELECT' || !this._innerHTML.includes('<')) {
        this.children = [];
        return;
      }
      this.children = parseMiniHtml(this._innerHTML, this, this.ownerDocument);
    }
    get innerHTML() { return this._innerHTML; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    get textContent() { return this._textContent; }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (parts.some((s) => matchesSimpleSelector(cur, s))) return cur;
        cur = cur.parentElement || (cur.parentNode && cur.parentNode._isShadowRoot ? null : cur.parentNode);
      }
      return null;
    }
    querySelectorAll(sel) { return queryAllInTree(this, sel); }
    querySelector(sel) { return queryAllInTree(this, sel)[0] || null; }
  }

  function findInTree(rootNode, pred) {
    for (const c of rootNode.children || []) {
      if (pred(c)) return c;
      const hit = findInTree(c, pred);
      if (hit) return hit;
    }
    return null;
  }

  function matchesSimpleSelector(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    sel = sel.trim();
    if (!sel) return false;
    let rest = sel;
    const tagM = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagM) {
      if (el.tagName !== tagM[0].toUpperCase()) return false;
      rest = rest.slice(tagM[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '#') {
        const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const end = rest.indexOf(']');
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        rest = rest.slice(end + 1);
        const eqIdx = inner.indexOf('=');
        if (eqIdx < 0) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else if (inner[eqIdx - 1] === '*') {
          const attr = inner.slice(0, eqIdx - 1).trim();
          const val = inner.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
          const actual = el.getAttribute(attr);
          if (!actual || !actual.includes(val)) return false;
        } else {
          const attr = inner.slice(0, eqIdx).trim();
          const val = inner.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
          if (el.getAttribute(attr) !== val) return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, sel) {
    return sel.split(',').some((part) => {
      const tokens = part.trim().split(/\s+/);
      if (tokens.length === 1) return matchesSimpleSelector(el, tokens[0]);
      if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !matchesSimpleSelector(cur, tokens[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }

  function queryAllInTree(rootNode, sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        if (matchesSelector(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(rootNode);
    return out;
  }

  const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link']);
  function parseMiniHtml(html, parentEl, ownerDoc) {
    const clean = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
    const stack = [parentEl];
    parentEl.children = [];
    const tagRe = /<\/?([a-zA-Z0-9_-]+)([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(clean)) !== null) {
      const full = m[0];
      const tag = m[1].toLowerCase();
      const attrStr = m[2] || '';
      if (full.startsWith('</')) {
        while (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() !== tag) {
          stack.pop();
        }
        if (stack.length > 1) stack.pop();
        continue;
      }
      const el = new FakeElement(tag, ownerDoc);
      for (const am of attrStr.matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g)) {
        const ak = am[1];
        if (!ak || ak === '/') continue;
        el.setAttribute(ak, am[2] !== undefined ? am[2] : '');
      }
      const curParent = stack[stack.length - 1];
      el.parentElement = curParent._isShadowRoot ? null : curParent;
      el.parentNode = curParent;
      curParent.children.push(el);
      if (!VOID_TAGS.has(tag) && !/\/\s*>$/.test(full)) {
        stack.push(el);
      }
    }
    return parentEl.children;
  }

  const doc = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    createElement: (tag) => new FakeElement(tag, doc),
    getElementById: (id) => findInTree(doc.documentElement, (n) => n.id === id),
    querySelectorAll: (sel) => queryAllInTree(doc.documentElement, sel),
    querySelector: (sel) => queryAllInTree(doc.documentElement, sel)[0] || null,
    addEventListener: (type, fn, opts) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      const capture = opts === true || Boolean(opts && opts.capture);
      docListeners.get(type).push({ fn, capture });
    },
    removeEventListener: (type, fn, opts) => {
      const list = docListeners.get(type);
      if (!list) return;
      if (opts === undefined) {
        docListeners.set(type, list.filter((entry) => entry.fn !== fn));
      } else {
        const capture = opts === true || Boolean(opts && opts.capture);
        docListeners.set(type, list.filter((entry) => !(entry.fn === fn && entry.capture === capture)));
      }
    },
    _dispatchCapture: (ev) => {
      const list = docListeners.get(ev.type) || [];
      for (const entry of [...list]) {
        if (entry.capture) entry.fn(ev);
      }
    },
    dispatchEvent: (ev) => {
      const list = docListeners.get(ev.type) || [];
      for (const entry of [...list]) {
        if (!entry.capture) entry.fn(ev);
      }
    },
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement.appendChild(doc.body);

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  const sentWsFrames = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
    }
    send(data) {
      sentWsFrames.push(data);
    }
  }
  FakeWebSocket.OPEN = 1;

  const timers = [];
  const win = {
    innerWidth,
    innerHeight,
    location: { pathname: '/', search: '', origin: 'http://127.0.0.1:42100' },
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type);
      if (list) winListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent: (ev) => {
      const list = winListeners.get(ev.type) || [];
      for (const fn of [...list]) fn(ev);
    },
    scrollToCalled: false,
    scrollTo: () => { win.scrollToCalled = true; },
    navigator: { clipboard: { writeText: async () => {} } },
    getComputedStyle: (el) => ({
      display: el?.style?.display || 'flex',
      visibility: 'visible',
      flexDirection: el?.style?.flexDirection || 'column',
      color: 'rgb(24, 24, 27)',
    }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    MutationObserver: FakeMutationObserver,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Headers: globalThis.Headers,
    Request: globalThis.Request,
    Event: class { constructor(type) { this.type = type; } },
    WebSocket: FakeWebSocket,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms || 0, 50)); timers.push(t); return t; },
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, Math.max(ms || 50, 200)); timers.push(t); return t; },
    clearInterval,
  };
  win.window = win;
  win.globalThis = win;

  return {
    win,
    doc,
    storage,
    sentWsFrames,
    cleanupTimers: () => { timers.forEach((t) => { clearTimeout(t); clearInterval(t); }); },
  };
}

function makeMockState(overrides = {}) {
  return {
    pluginVersion: '2.0.0',
    runtimeMode: 'cdp',
    cdp: {
      mode: 'cdp',
      connected: true,
      connecting: false,
      port: 54321,
      attachedCount: 1,
      attachedTargets: [{ targetId: 'hub-1', title: 'Antigravity', url: 'http://127.0.0.1:42100/' }],
      injectedFeatures: { cn: true, contextMonitor: true, fileReveal: true },
      lastError: '',
    },
    shortcuts: {
      supported: true,
      anyConfigured: true,
      dedicatedConfigured: true,
      officialConfigured: true,
      shortcuts: [],
    },
    desktop: { installed: false, clientVersion: '2.41.0', writable: true },
    cnToolkit: {
      hasCnLanguageRule: true,
      clientVersion: '2.41.0',
      bundledCnVersion: '2.41.0',
      writable: true,
      state: {
        enableCn: true,
        enableContextMonitor: true,
        enableFileReveal: true,
        autoChineseTitle: true,
        autoTranslateThinking: true,
      },
    },
    cnTitleStats: { pendingEnglishCount: 0, translating: false, metaReady: true },
    etag: 'etag-1',
    ...overrides,
  };
}

// Test 3: app.js 在嵌入模式下不自动挂载，Shadow DOM 单页控制台 + Bridge 映射全部准确
{
  const { win, doc, cleanupTimers } = createDomSandbox();
  try {
    let fetchCalled = false;
    win.fetch = async () => { fetchCalled = true; throw new Error('不应调用 fetch'); };
    win.__kupadeskPanelEmbedded = true;
    const appCode = readFileSync(join(ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
    vm.runInNewContext(appCode, win);

    assert.equal(typeof win.__kupadeskMountPanel, 'function');

    const host = doc.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    const scrollEl = doc.createElement('div');
    const bodyEl = doc.createElement('div');
    bodyEl.innerHTML = readPanelBodyHtml();
    scrollEl.appendChild(bodyEl);
    sr.appendChild(scrollEl);
    doc.body.appendChild(host);

    const calls = [];
    const invoke = async (action, payload) => {
      calls.push({ action, payload });
      return makeMockState();
    };

    const ctrl = win.__kupadeskMountPanel({
      root: sr,
      themeEl: host,
      scrollEl,
      embedded: true,
      initialTheme: 'dark',
      invoke,
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalled, false, '嵌入模式绝不应调用原生 fetch');
    assert.ok(calls.some((c) => c.action === 'state'), '挂载后应通过 Bridge 拉取 state');
    assert.equal(calls.some((c) => c.action === 'cn.models'), false, '挂载后不得再请求已下线的 cn.models');
    assert.equal(host.dataset.theme, 'dark');
    assert.equal(sr.getElementById('status-pill').textContent, '已开启');
    assert.equal(sr.getElementById('desktop-mount-badge').textContent, '已开启');
    assert.equal(sr.getElementById('card-cn-features'), null, '不应残留已移除的规范与安全卡片');
    assert.equal(sr.getElementById('cn-clean-reply-rule'), null, '不应残留已移除的简洁排版开关');
    assert.equal(sr.getElementById('cn-pwsh-guard'), null, '不应残留已移除的终端防卡死开关');
    assert.equal(sr.getElementById('cdp-setup-wrap').classList.contains('open'), false, '正常已开启态应自动收起引导区');
    assert.equal(sr.getElementById('cn-thought-opts-wrap'), null, '不应残留思考模型引擎子选项');
    assert.equal(sr.getElementById('cn-restore-official-btn'), null, '不应残留旧版 app.asar 还原按钮');
    assert.equal(sr.getElementById('pane-features').classList.contains('hidden'), false, '默认应停留在功能分页');
    assert.equal(sr.getElementById('pane-tools').classList.contains('hidden'), true, '工具分页默认应隐藏');
    assert.equal(sr.getElementById('pane-maint').classList.contains('hidden'), true, '维护分页默认应隐藏');
    assert.ok(sr.getElementById('cdp-enable-quota-badge'), '功能页应直接包含底栏配额微徽标开关');

    // 验证「功能 | 工具 | 维护」三分页切换与懒加载
    sr.getElementById('tab-btn-tools').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sr.getElementById('pane-tools').classList.contains('hidden'), false, '切换到工具分页后应显示工具页');
    assert.equal(sr.getElementById('pane-features').classList.contains('hidden'), true, '切换到工具分页后功能页应隐藏');
    assert.ok(calls.some((c) => c.action === 'usage.stats'), '首次进入工具页应懒加载本机用量统计');
    assert.ok(calls.some((c) => c.action === 'brain.scan'), '首次进入工具页应懒加载脑区缓存扫描');
    sr.getElementById('tab-btn-features').click();
    assert.equal(sr.getElementById('pane-features').classList.contains('hidden'), false);

    // 切换至维护分页，验证重新同步模块
    sr.getElementById('tab-btn-maint').click();
    assert.equal(sr.getElementById('pane-maint').classList.contains('hidden'), false, '切换到维护分页后应显示维护页');
    sr.getElementById('cdp-sync-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls.some((c) => c.action === 'cdp.reinject'));

    ctrl.destroy();
    console.log('Test 3 (app.js Shadow DOM 嵌入单页挂载与分页同步) PASSED');
  } finally {
    cleanupTimers();
  }
}

// Test 4: 轻量 renderer-widget.js 零悬浮窗/顶栏注入、零劫持、共享总线与全局 Toast 撤回/销毁闭环
{
  const { win, doc, storage, sentWsFrames, cleanupTimers } = createDomSandbox();
  try {
    const convView = doc.createElement('div');
    convView.setAttribute('data-testid', 'conversation-view');
    const toolbar = doc.createElement('div');
    toolbar.setAttribute('data-testid', 'pane-titlebar-toolbar');
    const flexRow = doc.createElement('div');
    const moreBtn = doc.createElement('button');
    moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    flexRow.appendChild(moreBtn);
    toolbar.appendChild(flexRow);
    convView.appendChild(toolbar);
    const inputBox = doc.createElement('div');
    inputBox.setAttribute('data-testid', 'agent-input-box');
    convView.appendChild(inputBox);
    doc.body.appendChild(convView);

    const origFetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
    const origWsSend = win.WebSocket.prototype.send;
    win.fetch = origFetch;

    const serverState = makeMockState();
    win.__kupadeskDesktopBridge = {
      invoke: async () => ({ ok: true, data: serverState }),
    };

    const widgetCode = readFileSync(join(ROOT, 'desktop/renderer-widget.js'), 'utf8');
    const thoughtCode = readFileSync(join(ROOT, 'desktop/renderer-thought-translate.js'), 'utf8');
    vm.runInNewContext(`${widgetCode}\n${thoughtCode}`, win);
    await new Promise((r) => setTimeout(r, 50));

    // 1. 绝不挂载任何顶栏图标、悬浮窗、底部胶囊或云核心弹层
    assert.equal(doc.querySelector('[data-kupadesk-topbar="1"]'), null, '不得再挂载过时的标题栏入口');
    assert.equal(doc.querySelector('[data-kupadesk-topbar="fallback"]'), null, '不得再挂载标题栏兜底入口');
    assert.equal(doc.getElementById('kupadesk-float-host'), null, '不得再挂载过时的桌面悬浮窗宿主');
    assert.equal(doc.querySelector('[data-kupadesk-bar="1"]'), null, '不得再渲染底部提示词胶囊');
    assert.equal(doc.getElementById('kupadesk-desktop-portal'), null, '不得再渲染云核心弹出层');

    // 2. 严格验证零劫持：window.fetch 与 WebSocket.prototype.send 必须原封不动
    assert.equal(win.fetch, origFetch, '严禁覆写或包装 window.fetch');
    assert.equal(win.WebSocket.prototype.send, origWsSend, '严禁覆写或包装 WebSocket.prototype.send');
    assert.equal(win.__kupaRendererLsRpc, undefined, '严禁挂载已移除的 __kupaRendererLsRpc');
    const rawWsPayload = JSON.stringify({ type: 'start', items: [{ text: 'hello' }] });
    const ws = new win.WebSocket('ws://127.0.0.1:42100/connect-websocket');
    ws.send(rawWsPayload);
    assert.equal(sentWsFrames.length, 1);
    assert.equal(sentWsFrames[0], rawWsPayload);

    // 3. 验证共享总线 __kupaDesktopHost 与服务端思考翻译偏好同步正常
    assert.equal(typeof win.__kupaDesktopHost?.bridgeCall, 'function');
    assert.equal(typeof win.__kupaDesktopHost?.observeThoughtTarget, 'function');
    assert.equal(typeof win.__kupaDesktopHost?.unobserveThoughtTarget, 'function');
    assert.equal(typeof win.__kupaDesktopHost?.showToast, 'function');
    const syncedPrefs = JSON.parse(storage.get('kd_thought_prefs_v1'));
    assert.equal(syncedPrefs.autoTranslateThinking, true);

    // 4. 验证全局 Toast 展示、带撤回按钮动作回调与销毁清理
    let undoClicked = 0;
    win.__kupadeskShowToast('已归档预设', 'success', {
      actionLabel: '撤销',
      onAction: () => { undoClicked++; },
    });
    const toastHost = doc.getElementById('kupadesk-toast-host');
    assert.ok(toastHost && toastHost.shadowRoot, '应挂载共享 Toast Shadow DOM 宿主');
    const toastEl = toastHost.shadowRoot.getElementById('kd-toast');
    const toastMsg = toastHost.shadowRoot.getElementById('kd-toast-msg');
    const toastAct = toastHost.shadowRoot.getElementById('kd-toast-act');
    assert.equal(toastEl.classList.contains('show'), true);
    assert.equal(toastEl.classList.contains('toast--success'), true);
    assert.equal(toastMsg.textContent, '已归档预设');
    assert.equal(toastAct.textContent, '撤销');
    assert.equal(toastAct.classList.contains('hidden'), false);
    toastAct.click();
    assert.equal(undoClicked, 1, '点击 Toast 动作按钮应触发 onAction 回调');
    assert.equal(toastEl.classList.contains('show'), false, '点击动作按钮后 Toast 应收起');

    // 5. 销毁后零 DOM 与全局引用残留
    win.__kupadeskDesktopDestroy();
    assert.equal(doc.getElementById('kupadesk-toast-host'), null, '销毁后必须移除 Toast 宿主');
    assert.equal(win.__kupadeskDesktopMounted, false);
    assert.equal(win.__kupaDesktopHost, undefined);
    assert.equal(win.__kupadeskShowToast, undefined);

    console.log('Test 4 (轻量 renderer-widget.js 零悬浮窗、零劫持、共享总线与 Toast 闭环) PASSED');
  } finally {
    cleanupTimers();
  }
}

console.log('ALL DESKTOP HOST & PANEL SHELL TESTS PASSED!');

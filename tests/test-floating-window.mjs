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
  ]) {
    assert.equal(existsSync(join(ROOT, removedRel)), false, `应已删除旧文件或目录: ${removedRel}`);
  }
  console.log('Test 1 (plugin/hooks/sidecar 与目录剥离) PASSED');
}

// Test 2: lib/llm-translation.cjs 面板资产加载与精简嵌入渲染拼装
const llmTranslation = require(join(ROOT, 'lib/llm-translation.cjs'));
function buildEmbeddedWidgetBundle() {
  const logoDataUrl = llmTranslation.readLogoDataUrl(ROOT);
  const appCode = readFileSync(join(ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
  const widgetCode = readFileSync(join(ROOT, 'desktop/renderer-widget.js'), 'utf8');
  const thoughtCode = readFileSync(join(ROOT, 'desktop/renderer-thought-translate.js'), 'utf8');
  return [
    `window.__kupadeskLogoDataUrl = ${JSON.stringify(logoDataUrl)};`,
    'window.__kupadeskPanelEmbedded = true;',
    appCode,
    widgetCode,
    thoughtCode,
  ].join('\n');
}
{
  const logoDataUrl = llmTranslation.readLogoDataUrl();
  assert.ok(logoDataUrl.startsWith('data:image/png;base64,'), 'readLogoDataUrl 需返回官方 Logo PNG Data URI');
  const assets = llmTranslation.readPanelAssets();
  assert.ok(assets.bodyHtml.includes('id="card-desktop-mount"'), 'bodyHtml 需包含桌面运行态维护卡片');
  assert.ok(assets.bodyHtml.includes('id="card-group-translate"'), 'bodyHtml 需包含汉化与翻译分组卡片');
  assert.ok(assets.bodyHtml.includes('id="card-group-ux"'), 'bodyHtml 需包含界面与效率分组卡片');
  assert.equal(assets.bodyHtml.includes('id="card-cn-features"'), false, '不应残留已移除的规范与安全卡片');
  assert.equal(assets.bodyHtml.includes('id="nav-tabs"'), false, '单页控制窗不应包含旧版 4 标签导航');
  assert.equal(assets.bodyHtml.includes('id="cn-thought-opts-wrap"'), false, '不应残留思考模型引擎展开区');
  assert.equal(assets.bodyHtml.includes('id="cn-prompt-predict"'), true, '应包含按需开启的下一句提示词预知开关');
  assert.equal(assets.bodyHtml.includes('id="cn-prompt-predict-model"'), true, '应包含预知模型选择器');
  assert.equal(assets.bodyHtml.includes('id="cn-restore-official-btn"'), false, '不应残留旧版 app.asar 一键还原入口');
  assert.equal(/<script\b/i.test(assets.bodyHtml), false, 'bodyHtml 必须剔除 script 标签');
  assert.ok(assets.css.includes(':host'), 'css 需适配 Shadow DOM :host');
  assert.ok(assets.css.includes('.kd-embedded'), 'css 需包含嵌入悬浮窗适配规则');

  const bundle = buildEmbeddedWidgetBundle();
  const logoIdx = bundle.indexOf('window.__kupadeskLogoDataUrl =');
  const flagIdx = bundle.indexOf('window.__kupadeskPanelEmbedded = true;');
  const appIdx = bundle.indexOf('window.__kupadeskMountPanel = mountKupaDeskPanel;');
  const widgetIdx = bundle.indexOf('window.__kupadeskDesktopMounted = true;');
  assert.ok(logoIdx >= 0 && flagIdx > logoIdx && appIdx > flagIdx && widgetIdx > appIdx);
  console.log('Test 2 (lib/llm-translation.cjs 面板资产加载与精简嵌入拼装) PASSED');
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
      injectedFeatures: { cn: true, contextMonitor: true, fileReveal: true, topbarWidget: true },
      lastError: '',
    },
    shortcuts: {
      supported: true,
      anyConfigured: true,
      dedicatedConfigured: true,
      officialConfigured: true,
      shortcuts: [],
    },
    desktop: { installed: false, clientVersion: '2.36.0', writable: true },
    cnToolkit: {
      hasCnLanguageRule: true,
      clientVersion: '2.37.0',
      bundledCnVersion: '2.37.0',
      writable: true,
      state: {
        enableCn: true,
        enableContextMonitor: true,
        enableFileReveal: true,
        enableTopbarWidget: true,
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
    const assets = llmTranslation.readPanelAssets();
    bodyEl.innerHTML = assets.bodyHtml;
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

// Test 4: renderer-widget.js 顶部 Kupa CN Toolkit 入口、零 fetch/WebSocket 劫持与悬浮窗全流程
{
  const { win, doc, storage, sentWsFrames, cleanupTimers } = createDomSandbox();
  try {
    let stateCallDisabled = false;
    const convView = doc.createElement('div');
    convView.setAttribute('data-testid', 'conversation-view');

    const toolbar = doc.createElement('div');
    toolbar.setAttribute('data-testid', 'pane-titlebar-toolbar');
    const flexRow = doc.createElement('div');
    flexRow.style.cssText = '-webkit-app-region: no-drag';
    const moreBtn = doc.createElement('button');
    moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    flexRow.appendChild(moreBtn);
    toolbar.appendChild(flexRow);
    convView.appendChild(toolbar);

    const inputBox = doc.createElement('div');
    inputBox.setAttribute('data-testid', 'agent-input-box');
    convView.appendChild(inputBox);
    doc.body.appendChild(convView);

    const forwardedFetchCalls = [];
    const origFetch = async (url, init) => {
      forwardedFetchCalls.push({ url, init });
      return { ok: true, json: async () => ({ ok: true }) };
    };
    const origWsSend = win.WebSocket.prototype.send;
    win.fetch = origFetch;

    const serverState = makeMockState({
      cnToolkit: {
        hasCnLanguageRule: true,
        bundledCnVersion: '2.37.0',
        writable: true,
        state: {
          enableTopbarWidget: true,
          autoChineseTitle: true,
          autoTranslateThinking: true,
        },
      },
    });

    win.__kupadeskDesktopBridge = {
      invoke: async (action) => {
        if (stateCallDisabled) return { ok: false, disabled: true, error: '插件已禁用' };
        if (action === 'panel.assets') return { ok: true, data: llmTranslation.readPanelAssets() };
        return { ok: true, data: serverState };
      },
    };

    // 预置旧版隐式 pinned:true 几何缓存，验证迁移后保留宽高但解除默认锁定
    storage.set('kd_float_win_v1', JSON.stringify({ width: 420, height: 580, dock: 'right', pinned: true }));

    const bundle = buildEmbeddedWidgetBundle();
    vm.runInNewContext(bundle, win);
    await new Promise((r) => setTimeout(r, 50));

    // 1. 验证顶部纯官方 Logo 图标入口、无文字标签、位置且绝不渲染底部胶囊
    const moreIdx = flexRow.children.indexOf(moreBtn);
    assert.ok(moreIdx > 0);
    const tbHost = flexRow.children[moreIdx - 1];
    assert.equal(tbHost.getAttribute('data-kupadesk-topbar'), '1');
    const tbBtn = tbHost.shadowRoot.getElementById('kd-tb-btn');
    const logoImg = tbHost.shadowRoot.getElementById('kd-tb-logo');
    const labelEl = tbHost.shadowRoot.getElementById('kd-tb-label');
    const alertEl = tbHost.shadowRoot.getElementById('kd-tb-alert');
    assert.equal(labelEl, null, '纯 Logo 入口不应渲染文字标签');
    assert.equal(tbBtn.getAttribute('aria-label'), 'Kupa CN Toolkit', '顶部图标按钮应具备可访问名称');
    assert.ok(tbBtn.title.includes('Kupa CN Toolkit'), '顶部图标按钮应保留悬停提示');
    assert.equal(logoImg.classList.contains('hidden'), false, '顶部 Logo 不应处于隐藏状态');
    assert.equal(logoImg.getAttribute('src'), llmTranslation.readLogoDataUrl(), '顶部 Logo 应与官方 logo.svg 完全一致');
    assert.equal(alertEl.classList.contains('hidden'), true, '未检测到覆盖时角标应隐藏');
    assert.equal(doc.querySelector('[data-kupadesk-bar="1"]'), null, '绝不应再渲染底部提示词胶囊');
    assert.equal(doc.getElementById('kupadesk-desktop-portal'), null, '绝不应再渲染云核心弹出层');

    // 2. 严格验证零劫持：window.fetch 与 WebSocket.prototype.send 必须原封不动，无任何包装拦截
    assert.equal(win.fetch, origFetch, '严禁覆写或包装 window.fetch');
    assert.equal(win.WebSocket.prototype.send, origWsSend, '严禁覆写或包装 WebSocket.prototype.send');
    assert.equal(win.__kupaRendererLsRpc, undefined, '严禁挂载已移除的 __kupaRendererLsRpc');
    const rawWsPayload = JSON.stringify({ type: 'start', items: [{ text: 'hello' }] });
    const ws = new win.WebSocket('ws://127.0.0.1:42100/connect-websocket');
    ws.send(rawWsPayload);
    assert.equal(sentWsFrames.length, 1);
    assert.equal(sentWsFrames[0], rawWsPayload);

    // 3. 验证服务端思考开关已同步到轻量本地偏好
    const syncedPrefs = JSON.parse(storage.get('kd_thought_prefs_v1'));
    assert.equal(syncedPrefs.autoTranslateThinking, true);

    // 4. 点击顶部按钮打开悬浮窗，验证单页控件、分屏锚定对齐、Logo、拖拽 blur 复位与 Esc 关闭
    tbHost.rect = { left: 592, top: 8, right: 620, bottom: 36, width: 28, height: 28 };
    tbBtn.click();
    await new Promise((r) => setTimeout(r, 80));
    const floatHost = doc.getElementById('kupadesk-float-host');
    const sr = floatHost.shadowRoot;
    const fwWin = sr.getElementById('kd-fw-win');
    assert.ok(fwWin && !fwWin.classList.contains('hidden'));
    assert.ok(fwWin.innerHTML.includes('Kupa CN Toolkit'), '悬浮窗标题应显示 Kupa CN Toolkit');
    assert.equal(fwWin.getAttribute('data-dock'), 'anchor', '旧版隐式 dock:right 应平滑迁移为 anchor 模式');
    assert.equal(fwWin.style.left, '200px', '分屏下悬浮窗应右缘对齐所点击 K 按钮（620 - 420 = 200px），绝不飞去屏幕最右缘');

    // 默认应为未固定态（旧缓存迁移后保留宽度 420px，并解除默认锁定）
    const pinBtn = sr.getElementById('kd-fw-pin-btn');
    assert.equal(fwWin.style.width, '420px', '迁移旧几何缓存应保留自定义宽度');
    assert.equal(pinBtn.classList.contains('on'), false, '悬浮窗默认不应锁定');
    assert.equal(pinBtn.getAttribute('aria-pressed'), 'false', '默认 aria-pressed 应为 false');

    // 默认未固定态点击外部应平滑收起
    win.dispatchEvent({ type: 'pointerdown', target: doc.body });
    assert.equal(fwWin.getAttribute('data-state'), 'closing', '默认未固定态点击外部应平滑退场');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fwWin.classList.contains('hidden'), true);

    // 重新打开并手动点击固定按钮：点击外部不应收起，Esc 仍可关闭
    tbBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    pinBtn.click();
    assert.equal(pinBtn.classList.contains('on'), true, '手动点击固定后应高亮');
    assert.equal(pinBtn.getAttribute('aria-pressed'), 'true');
    const savedGeo = JSON.parse(win.localStorage.getItem('kd_float_win_v1'));
    assert.equal(savedGeo.pinned, true);
    assert.equal(savedGeo.pinPrefV2, true);
    win.dispatchEvent({ type: 'pointerdown', target: doc.body });
    assert.equal(fwWin.classList.contains('hidden'), false, '已固定态点击外部不应收起');

    // 拖拽 blur 复位（已固定态下 blur 仅结束拖拽不关闭窗口）
    const chrome = sr.getElementById('kd-fw-chrome');
    chrome.dispatchEvent({ type: 'pointerdown', button: 0, pointerType: 'mouse', clientX: 900, clientY: 50, target: chrome });
    assert.equal(chrome.classList.contains('dragging'), true);
    win.dispatchEvent({ type: 'blur' });
    assert.equal(chrome.classList.contains('dragging'), false);
    assert.equal(fwWin.classList.contains('hidden'), false);

    // 0x0 隐藏工具栏兜底挂载
    toolbar.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    win.dispatchEvent({ type: 'resize' });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(doc.querySelector('[data-kupadesk-topbar="fallback"]'), '隐藏工具栏时应挂载右上角兜底按钮');
    toolbar.rect = { left: 100, top: 80, right: 500, bottom: 112, width: 400, height: 32 };
    win.dispatchEvent({ type: 'resize' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(doc.querySelector('[data-kupadesk-topbar="fallback"]'), null);

    // Esc 关闭悬浮窗（先退场 closing，动画结束后 hidden）
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(fwWin.getAttribute('data-state'), 'closing', 'Esc 关闭应先进入平滑退场态');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fwWin.classList.contains('hidden'), true);

    // 禁用插件自动隐藏按钮
    stateCallDisabled = true;
    const conv2Box = doc.createElement('div');
    conv2Box.setAttribute('data-testid', 'agent-input-box');
    doc.body.appendChild(conv2Box);
    win.dispatchEvent({ type: 'resize' });
    await new Promise((r) => setTimeout(r, 40));
    tbBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(flexRow.querySelector('[data-kupadesk-topbar="1"]').style.display, 'none');

    console.log('Test 4 (renderer-widget.js Kupa CN Toolkit 顶部入口、零劫持与悬浮窗全流程) PASSED');
  } finally {
    cleanupTimers();
  }
}

// Test 5: 未注入 window.__kupadeskLogoDataUrl 且旧版 panel.assets 不返回 logoDataUrl 时的纯 Logo 兜底与角标提醒回归
{
  const { win, doc, cleanupTimers } = createDomSandbox();
  try {
    const convView = doc.createElement('div');
    convView.setAttribute('data-testid', 'conversation-view');
    const toolbar = doc.createElement('div');
    toolbar.setAttribute('data-testid', 'pane-titlebar-toolbar');
    const flexRow = doc.createElement('div');
    flexRow.style.cssText = '-webkit-app-region: no-drag';
    const moreBtn = doc.createElement('button');
    moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    flexRow.appendChild(moreBtn);
    toolbar.appendChild(flexRow);
    convView.appendChild(toolbar);
    doc.body.appendChild(convView);

    win.fetch = async () => ({ ok: true, json: async () => ({}) });

    const assetsWithoutLogo = llmTranslation.readPanelAssets();
    delete assetsWithoutLogo.logoDataUrl;
    const coveredState = makeMockState();
    coveredState.release = {
      ...(coveredState.release || {}),
      hasUpdate: true,
      latestVersion: '2.9.0',
      pendingRestart: false,
    };

    win.__kupadeskDesktopBridge = {
      invoke: async (action) => {
        if (action === 'panel.assets') return { ok: true, data: assetsWithoutLogo };
        return { ok: true, data: coveredState };
      },
    };

    // 刻意不注入 window.__kupadeskLogoDataUrl，仅运行 renderer-widget.js 本身
    const widgetSource = readFileSync(join(ROOT, 'desktop/renderer-widget.js'), 'utf8');
    vm.runInNewContext(widgetSource, win);
    await new Promise((r) => setTimeout(r, 80));

    const tbHost = flexRow.querySelector('[data-kupadesk-topbar="1"]');
    assert.ok(tbHost, '应成功挂载顶部入口宿主');
    const tbBtn = tbHost.shadowRoot.getElementById('kd-tb-btn');
    const logoImg = tbHost.shadowRoot.getElementById('kd-tb-logo');
    const labelEl = tbHost.shadowRoot.getElementById('kd-tb-label');
    const alertEl = tbHost.shadowRoot.getElementById('kd-tb-alert');

    assert.equal(labelEl, null, '纯 Logo 模式下不应出现文字标签');
    assert.equal(logoImg.classList.contains('hidden'), false, '内置兜底 Logo 必须立即可见');
    assert.equal(logoImg.getAttribute('src'), llmTranslation.readLogoDataUrl(), '内置兜底 Logo 必须与 logo.svg 一致');
    assert.equal(tbBtn.getAttribute('aria-label'), 'Kupa CN Toolkit');
    assert.equal(alertEl.className, 'tb-alert', '检测到新版本更新时应显示右上角更新角标');
    assert.ok(tbBtn.title.includes('发现新版本 v2.9.0'), '更新提醒应保留在悬停提示中');

    console.log('Test 5 (无 __kupadeskLogoDataUrl 兜底与角标提醒回归) PASSED');
  } finally {
    cleanupTimers();
  }
}

// Test 6: 锚点 ResizeObserver 作用域、非锚定态零回流、首开不双拉与脱离宿主重建无旧控制器泄漏
{
  const { win, doc, cleanupTimers } = createDomSandbox();
  try {
    const convView = doc.createElement('div');
    convView.setAttribute('data-testid', 'conversation-view');
    const toolbar = doc.createElement('div');
    toolbar.setAttribute('data-testid', 'pane-titlebar-toolbar');
    const flexRow = doc.createElement('div');
    flexRow.style.cssText = '-webkit-app-region: no-drag';
    const moreBtn = doc.createElement('button');
    moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    flexRow.appendChild(moreBtn);
    toolbar.appendChild(flexRow);
    convView.appendChild(toolbar);
    doc.body.appendChild(convView);

    const activeRos = new Set();
    class FakeResizeObserver {
      constructor(cb) { this.cb = cb; this.target = null; }
      observe(t) { this.target = t; activeRos.add(this); }
      disconnect() { this.target = null; activeRos.delete(this); }
    }
    win.ResizeObserver = FakeResizeObserver;
    win.fetch = async () => ({ ok: true, json: async () => ({}) });

    let panelMountCount = 0;
    let panelDestroyCount = 0;
    let panelReloadCount = 0;
    win.__kupadeskMountPanel = () => {
      panelMountCount++;
      return {
        setTheme() {},
        reload() { panelReloadCount++; },
        resetTransients() {},
        destroy() { panelDestroyCount++; },
      };
    };

    const assets = llmTranslation.readPanelAssets();
    win.__kupadeskDesktopBridge = {
      invoke: async (action) => {
        if (action === 'panel.assets') return { ok: true, data: assets };
        return { ok: true, data: makeMockState() };
      },
    };

    const widgetSource = readFileSync(join(ROOT, 'desktop/renderer-widget.js'), 'utf8');
    vm.runInNewContext(widgetSource, win);
    await new Promise((r) => setTimeout(r, 30));

    const tbHost = flexRow.querySelector('[data-kupadesk-topbar="1"]');
    let anchorRectReads = 0;
    const origAnchorRect = tbHost.getBoundingClientRect.bind(tbHost);
    tbHost.getBoundingClientRect = () => {
      anchorRectReads++;
      return origAnchorRect();
    };
    let toolbarRectReads = 0;
    const origToolbarRect = toolbar.getBoundingClientRect.bind(toolbar);
    toolbar.getBoundingClientRect = () => {
      toolbarRectReads++;
      return origToolbarRect();
    };

    tbHost.rect = { left: 600, top: 8, right: 628, bottom: 36, width: 28, height: 28 };
    const tbBtn = tbHost.shadowRoot.getElementById('kd-tb-btn');
    tbBtn.click();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(panelMountCount, 1);
    assert.equal(panelReloadCount, 0, '首次新建悬浮窗控制器时不应立即重复调用 reload(true)');
    assert.equal(activeRos.size, 1, 'anchor 停靠打开时应挂载 1 个锚点 ResizeObserver');

    // Trigger ResizeObserver: must update float geometry WITHOUT re-running syncTopbarTriggers (toolbar rect reads stay 0)
    const toolbarBeforeRo = toolbarRectReads;
    tbHost.rect = { left: 720, top: 8, right: 748, bottom: 36, width: 28, height: 28 };
    for (const ro of Array.from(activeRos)) ro.cb();
    await new Promise((r) => setTimeout(r, 30));
    const floatHost = doc.getElementById('kupadesk-float-host');
    const fwWin = floatHost.shadowRoot.getElementById('kd-fw-win');
    assert.equal(toolbarRectReads, toolbarBeforeRo, '锚点 ResizeObserver 回调不得触发全页 syncTopbarTriggers()');
    assert.equal(fwWin.style.left, `${748 - 404}px`, '锚点 ResizeObserver 回调应同步更新悬浮窗位置');

    // Simple click without moving >= 4px keeps anchor mode intact; actual drag switches dock to float & disconnects ResizeObserver
    const chrome = floatHost.shadowRoot.getElementById('kd-fw-chrome');
    chrome.dispatchEvent({ type: 'pointerdown', button: 0, pointerType: 'mouse', clientX: 500, clientY: 50, target: chrome });
    win.dispatchEvent({ type: 'pointerup', clientX: 500, clientY: 50 });
    assert.equal(activeRos.size, 1, '未超过 4px 拖动阈值的轻点标题栏应保持 anchor 停靠');
    chrome.dispatchEvent({ type: 'pointerdown', button: 0, pointerType: 'mouse', clientX: 500, clientY: 50, target: chrome });
    win.dispatchEvent({ type: 'pointermove', clientX: 520, clientY: 60 });
    await new Promise((r) => setTimeout(r, 30));
    win.dispatchEvent({ type: 'pointerup', clientX: 520, clientY: 60 });
    assert.equal(activeRos.size, 0, '真正拖动切为 float 停靠后必须卸载锚点 ResizeObserver');
    const anchorReadsAfterFloat = anchorRectReads;
    win.dispatchEvent({ type: 'resize' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(anchorRectReads, anchorReadsAfterFloat, '非 anchor 停靠且 top 已确定时不得无条件读取 anchorEl.getBoundingClientRect()');

    // Detach floatHost externally, close & reopen -> old floatPanelCtrl.destroy() MUST be invoked before remount
    floatHost.remove();
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await new Promise((r) => setTimeout(r, 200));
    tbBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(panelMountCount, 2, '宿主节点脱离后重开应重建面板控制器');
    assert.equal(panelDestroyCount, 1, 'floatHost 脱离后重建前必须无条件调用旧 floatPanelCtrl.destroy()');

    win.__kupadeskDesktopDestroy();
    console.log('Test 6 (锚点 ResizeObserver、非锚定零回流、首开去重与脱离宿主流销毁回归) PASSED');
  } finally {
    cleanupTimers();
  }
}

console.log('ALL FLOATING WINDOW TESTS PASSED!');

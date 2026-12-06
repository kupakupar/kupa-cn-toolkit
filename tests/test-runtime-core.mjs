import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './_helpers.mjs';

const require = createRequire(import.meta.url);

// 1. localization_engine payload reduction (~300KB savings) & reinjection __agTranslateContextMenuItems safety
{
  const locMod = require(path.join(PLUGIN_ROOT, 'vendor/antigravity-desktop-cn/localization_engine.js'));
  const js = locMod.generateJs('english');
  const bytes = Buffer.byteLength(js, 'utf8');
  assert.ok(bytes < 820 * 1024, `汉化注入包体积应显著瘦身 (<820KB)，当前 ${(bytes / 1024).toFixed(1)}KB`);
  assert.ok(!js.includes('REPLACEMENT_ENTRIES_PLACEHOLDER'));
  assert.ok(js.includes("this.hasAttribute('data-kupa-own')"));
  new vm.Script(js, { filename: 'localization_engine_generated.js' });

  // Verify reinjection does NOT delete the newly-installed __agTranslateContextMenuItems
  const mockSandbox = {
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    document: {
      readyState: 'loading',
      addEventListener: () => {},
      removeEventListener: () => {},
      getElementById: () => null,
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    Element: { prototype: { attachShadow: () => ({}) } },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout,
    clearTimeout,
  };
  mockSandbox.globalThis = mockSandbox;
  mockSandbox.window = mockSandbox;
  vm.runInNewContext(js, mockSandbox, { filename: 'loc_pass_1.js' });
  assert.equal(typeof mockSandbox.__agTranslateContextMenuItems, 'function', '首次注入应挂载右键菜单翻译函数');
  // Re-inject without calling destroy beforehand (simulating brand toggle or hot sync)
  vm.runInNewContext(js, mockSandbox, { filename: 'loc_pass_2.js' });
  assert.equal(typeof mockSandbox.__agTranslateContextMenuItems, 'function', '重注入后不得误删新实例的右键菜单翻译函数');
  mockSandbox.__agCnLocalizationDestroy();
  assert.equal(typeof mockSandbox.__agTranslateContextMenuItems, 'undefined', '销毁当前实例后应清理右键菜单翻译函数');
}

// 2. cdp-runtime-core.js: light-page fallback, alpha transparency, Shadow-DOM isOwnNode, destroyAll
{
  const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-runtime-core.js'), 'utf8');
  const makeElem = (tag, props = {}) => {
    const attrs = new Map(Object.entries(props.attrs || {}));
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      dataset: props.dataset || {},
      classList: { contains: (c) => Boolean(props.classes?.includes(c)) },
      style: {},
      parentElement: props.parentElement || null,
      children: [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      closest(sel) {
        if (attrs.get('data-kupa-own') === '1' && sel.includes('data-kupa-own')) return this;
        return this.parentElement ? this.parentElement.closest(sel) : null;
      },
      getRootNode() {
        return props.rootNode || mockDoc;
      },
      appendChild(ch) {
        ch.parentElement = this;
        this.children.push(ch);
      },
      remove() {
        this.isConnected = false;
      },
    };
  };
  const mockHtml = makeElem('html');
  const mockBody = makeElem('body', { parentElement: mockHtml });
  const mockDoc = {
    readyState: 'complete',
    documentElement: mockHtml,
    body: mockBody,
    getElementById: () => null,
    createElement: (tag) => makeElem(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const sandbox = {
    document: mockDoc,
    getComputedStyle: (el) => {
      if (el.getAttribute('data-kupa-theme-probe') === '1') {
        // Simulate undefined --background falling back to transparent!
        return { color: 'rgba(0, 0, 0, 0)' };
      }
      if (el === mockBody) {
        return { backgroundColor: 'rgb(255, 255, 255)', display: 'block', visibility: 'visible', opacity: '1' };
      }
      return { backgroundColor: 'rgba(0, 0, 0, 0)', display: 'block', visibility: 'visible', opacity: '1' };
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    setTimeout,
    clearTimeout,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Set,
    WeakSet,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'cdp-runtime-core.js' });

  const rt = sandbox.window.__kupaRuntime;
  assert.ok(rt, '__kupaRuntime 必须成功挂载');
  // Light page without --background must fall through to white body backgroundColor -> 'light'
  assert.equal(rt.theme.get({ force: true }), 'light', '未定义 --background 的浅色页必须回退探测 body 背景色为 light');
  assert.equal(rt.resolveColorToSrgb('color(srgb 0 0 0 / 0)'), null, 'alpha=0 的 CSS Color 4 必须返回 null');
  assert.equal(rt.resolveColorToSrgb('oklch(0% 0 0 / 0)'), null, 'alpha=0 的 oklch 必须返回 null');
  assert.ok(rt.Z_INDEX.POPOVER < rt.Z_INDEX.TOAST, '弹窗层级必须低于 Toast');
  assert.ok(rt.Z_INDEX.TOAST < rt.Z_INDEX.CONTEXT_MENU, 'Toast 层级必须低于右键菜单');

  // Shadow-DOM-crossing isOwnNode check
  const hostEl = makeElem('div');
  rt.markOwnHost(hostEl);
  const shadowRoot = { host: hostEl, getRootNode() { return this; } };
  const innerBtn = makeElem('button', { rootNode: shadowRoot });
  assert.equal(rt.isOwnNode(innerBtn), true, 'isOwnNode 必须能跨 ShadowRoot 识别内部按钮');
  assert.equal(rt.isOwnNode(shadowRoot), true, 'isOwnNode 必须识别 ShadowRoot 本身');

  // destroyAll cleans up cleanly
  assert.equal(typeof rt.destroyAll, 'function');
  rt.destroyAll();
}

// 3. cdp-runtime-core.js 性能回归：rgb 正则快路径 + 64 条缓存、themeObserver rAF+100ms 防抖、isOwnNode O(1)/批缓存、waitForRoot requireBody
{
  const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-runtime-core.js'), 'utf8');
  let canvasCreates = 0;
  let getImageDataCalls = 0;
  let computedStyleCalls = 0;
  let closestCalls = 0;
  const observedEls = [];
  const moCallbacks = [];

  const makeElem = (tag, props = {}) => {
    const attrs = new Map(Object.entries(props.attrs || {}));
    return {
      nodeType: 1,
      id: props.id || '',
      tagName: tag.toUpperCase(),
      isConnected: true,
      dataset: props.dataset || {},
      classList: { contains: (c) => Boolean(props.classes?.includes(c)) },
      style: {},
      parentElement: props.parentElement || null,
      children: [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      closest(sel) {
        closestCalls++;
        if (attrs.get('data-kupa-own') === '1' && sel.includes('data-kupa-own')) return this;
        return this.parentElement ? this.parentElement.closest(sel) : null;
      },
      getRootNode() {
        return props.rootNode || mockDoc;
      },
      appendChild(ch) {
        ch.parentElement = this;
        this.children.push(ch);
      },
      remove() {
        this.isConnected = false;
      },
    };
  };

  const mockHtml = makeElem('html');
  let mockBody = null; // 模拟早期注入：documentElement 已存在但 body 尚未挂载
  let currentColor = 'rgb(20, 20, 24)';
  const mockDoc = {
    readyState: 'loading',
    documentElement: mockHtml,
    get body() { return mockBody; },
    getElementById: () => null,
    createElement: (tag) => {
      if (tag === 'canvas') {
        canvasCreates++;
        return {
          width: 1,
          height: 1,
          getContext: () => ({
            clearRect() {},
            fillRect() {},
            set fillStyle(v) { this._fill = v; },
            getImageData() {
              getImageDataCalls++;
              return { data: new Uint8ClampedArray([240, 240, 245, 255]) };
            },
          }),
        };
      }
      return makeElem(tag);
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  let rafSeq = 1;
  const rafMap = new Map();
  const sandbox = {
    document: mockDoc,
    MutationObserver: class {
      constructor(cb) { moCallbacks.push(cb); }
      observe(el) { observedEls.push(el); }
      disconnect() {}
    },
    getComputedStyle: () => {
      computedStyleCalls++;
      return { color: currentColor, backgroundColor: currentColor };
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (fn) => {
      const id = rafSeq++;
      const t = setTimeout(() => {
        rafMap.delete(id);
        fn();
      }, 5);
      rafMap.set(id, t);
      return id;
    },
    cancelAnimationFrame: (id) => {
      const t = rafMap.get(id);
      if (t) { clearTimeout(t); rafMap.delete(id); }
    },
    setTimeout,
    clearTimeout,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Set,
    WeakSet,
    Map,
    WeakMap,
    Promise,
    Uint8ClampedArray,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'cdp-runtime-core-perf.js' });

  const rt = sandbox.window.__kupaRuntime;

  // 3a. rgb()/rgba() 走 O(1) 正则快路径，零 Canvas 分配与 getImageData；非 rgb 色值命中 64 条缓存
  assert.deepEqual(Array.from(rt.resolveColorToSrgb('rgb(255, 0, 128)')), [1, 0, 128 / 255]);
  assert.equal(rt.resolveColorToSrgb('rgba(10, 20, 30, 0)'), null);
  assert.equal(canvasCreates, 0, 'rgb()/rgba() 绝不应创建 2D Canvas');
  assert.equal(getImageDataCalls, 0, 'rgb()/rgba() 绝不应触发 getImageData');

  const p3a = rt.resolveColorToSrgb('color(display-p3 0.9 0.9 0.9)');
  const p3b = rt.resolveColorToSrgb('color(display-p3 0.9 0.9 0.9)');
  assert.ok(p3a && p3a.length === 3);
  assert.deepEqual(Array.from(p3a), Array.from(p3b));
  assert.equal(getImageDataCalls, 1, '相同非 rgb 颜色字符串必须命中缓存，避免重复 getImageData');
  for (let i = 0; i < 80; i++) {
    rt.resolveColorToSrgb(`rgb(${i}, ${i}, ${i})`);
  }
  assert.equal(canvasCreates, 1, '超过 64 条 rgb 颜色后缓存淘汰仍保持零新 Canvas');

  // 3b. waitForRoot({ requireBody: true }) 真正等待 body 挂载 + themeObserver rAF+100ms 防抖
  const themeEvents = [];
  const unsub = rt.theme.subscribe((t) => themeEvents.push(t));
  assert.equal(observedEls.includes(mockHtml), true, '应已观察 documentElement');
  assert.equal(observedEls.length, 1, 'body 尚未创建时不应误判完成');

  mockBody = makeElem('body', { parentElement: mockHtml });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(observedEls.includes(mockBody), true, 'body 挂载后 waitForRoot(requireBody) 必须补挂 document.body 观测');

  computedStyleCalls = 0;
  currentColor = 'rgb(250, 250, 252)';
  // 模拟拖拽分屏时高频触发 20 次 html/body style 变化
  for (let i = 0; i < 20; i++) {
    moCallbacks[0]([]);
  }
  assert.equal(computedStyleCalls, 0, 'themeObserver 突变不得同步立即调用 getComputedStyle');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(computedStyleCalls, 1, '20 次连续突变经 rAF+100ms 防抖后应仅触发 1 次样式探测');
  assert.deepEqual(themeEvents, ['light'], '主题变化应精准广播给订阅者');
  unsub();

  // 3c. isOwnNode O(1) 快路径与同微任务父节点批缓存
  closestCalls = 0;
  const ownHost = makeElem('div', { parentElement: mockBody });
  rt.markOwnHost(ownHost);
  const shadow = { host: ownHost, getRootNode() { return this; } };
  const shadowBtn = makeElem('button', { rootNode: shadow });
  assert.equal(rt.isOwnNode(ownHost), true);
  assert.equal(rt.isOwnNode(shadowBtn), true);
  assert.equal(closestCalls, 0, '带 data-kupa-own="1" 的宿主与 ShadowRoot 内节点必须 O(1) 命中，零 closest() 遍历');

  const msgContainer = makeElem('div', { parentElement: mockBody });
  const siblings = Array.from({ length: 10 }, () => makeElem('span', { parentElement: msgContainer }));
  for (const sp of siblings) {
    assert.equal(rt.isOwnNode(sp), false);
  }
  // 仅第 1 个兄弟节点向上爬一次（span -> msgContainer -> body -> html = 4 次），后 9 个全部 O(1) 命中 parent 批缓存
  assert.ok(closestCalls <= 4, `同微任务 10 个宿主兄弟节点应复用父缓存，实际 closestCalls=${closestCalls}`);

  rt.destroyAll();
}

console.log('ALL BATCH 4 RUNTIME CORE & LOCALIZATION TESTS PASSED!');

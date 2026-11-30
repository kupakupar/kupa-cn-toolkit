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

console.log('ALL BATCH 4 RUNTIME CORE & LOCALIZATION TESTS PASSED!');

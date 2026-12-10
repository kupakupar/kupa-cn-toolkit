import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PLUGIN_ROOT = __H_ROOT;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupadesk-thought-test-'));
const tmpDataDir = path.join(tmpRoot, 'data');
const tmpCnDir = path.join(tmpDataDir, 'cn-toolkit');
fs.mkdirSync(tmpCnDir, { recursive: true });

try {
  // =========================================================================
  // Part 1: lib/cn-core.cjs autoTranslateThinking 与方案1规则迁移测试
  // =========================================================================
  const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));
  const stDefault = cnCore.readState(tmpCnDir);
  assert.equal(stDefault.autoTranslateThinking, true, 'autoTranslateThinking 默认应为 true');
  assert.equal('thoughtTranslateEngine' in stDefault, false, '不应残留已移除的 thoughtTranslateEngine');
  assert.equal('thoughtTranslateModel' in stDefault, false, '不应残留已移除的 thoughtTranslateModel');
  assert.equal('thoughtTranslateModelId' in stDefault, false, '不应残留已移除的 thoughtTranslateModelId');
  assert.equal('thoughtTranslateTrigger' in stDefault, false, '不应残留已移除的 thoughtTranslateTrigger');
  assert.equal(stDefault.enablePromptPredict, false, 'enablePromptPredict 默认应为 false（按需开启）');

  const afterDisable = cnCore.updateSettings(
    { autoTranslateThinking: false },
    { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }
  );
  assert.equal(afterDisable.state.autoTranslateThinking, false);

  const afterEnable = cnCore.updateSettings(
    { autoTranslateThinking: true },
    { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }
  );
  assert.equal(afterEnable.state.autoTranslateThinking, true);

  assert.equal(cnCore.CN_RULE_DEFAULT_TEXT.includes('禁止在内部推理中使用英文段落'), false, '方案1生效后不应再限制内部思考语言');
  assert.ok(cnCore.CN_RULE_DEFAULT_TEXT.includes('最终面向用户的回复内容'), '方案1应保留最终回复简体中文规范');
  assert.ok(cnCore.CN_RULE_DEFAULT_TEXT.includes('toolSummary'), '方案1应保留工具摘要简体中文规范');
  const tmpRuleFile = path.join(tmpRoot, 'rules', 'cn-language-rule.md');
  fs.mkdirSync(path.dirname(tmpRuleFile), { recursive: true });
  fs.writeFileSync(tmpRuleFile, '# 旧版\n- 禁止在内部推理中使用英文段落。\n', 'utf8');
  cnCore.syncCnLanguageRuleFile(true, tmpRuleFile);
  assert.equal(fs.readFileSync(tmpRuleFile, 'utf8'), cnCore.CN_RULE_DEFAULT_TEXT, '开启规则时应自动将旧版强制思考规则迁移为新版');
  fs.writeFileSync(tmpRuleFile, '# 用户自定义规则\n- 自定义内容\n', 'utf8');
  cnCore.syncCnLanguageRuleFile(true, tmpRuleFile);
  assert.ok(fs.readFileSync(tmpRuleFile, 'utf8').includes('用户自定义规则'), '不得覆盖用户手改的自定义规则文件');
  console.log('Part 1 (cn-core.cjs 思考翻译开关与方案1规则迁移) 通过 ✓');

  // =========================================================================
  // Part 2: lib/llm-translation.cjs translateBatchToZhCN 批量翻译 + 缓存 + 降级 + 真实探针
  // =========================================================================
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'desktop/main-host.cjs')), false, 'desktop/main-host.cjs 必须已彻底移除');
  const mainHost = require(path.join(PLUGIN_ROOT, 'lib/llm-translation.cjs'));
  mainHost.clearThoughtTranslateCache();

  // 2.1 Mock net.fetch 测试批量合并、分隔符还原、LRU 缓存、备用域名降级
  let mockFetchCalls = 0;
  let forcePrimaryFail = false;
  let forceBrokenDelimiter = false;
  const mockElectron = {
    net: {
      fetch: async (url, init) => {
        mockFetchCalls++;
        if (forcePrimaryFail && String(url).includes('translate.googleapis.com')) {
          throw new Error('simulated primary timeout');
        }
        const form = new URLSearchParams(String(init?.body || ''));
        const q = form.get('q') || '';
        let outText;
        if (forceBrokenDelimiter && q.includes('[[KDP_1]]')) {
          outText = '坏掉的无分隔符整段结果';
        } else {
          outText = q
            .split(/(\s*\[\[\s*KDP_\d+\s*\]\]\s*)/g)
            .map((part) => (/^\s*\[\[\s*KDP_\d+\s*\]\]\s*$/.test(part) ? part : `译:${part}`))
            .join('');
        }
        return {
          ok: true,
          status: 200,
          json: async () => [[[outText, q, null, null, 1]], null, 'en'],
        };
      },
    },
  };

  const rBatch = await mainHost.translateBatchToZhCN(['First paragraph', 'Second paragraph', ''], {
    electron: mockElectron,
  });
  assert.deepEqual(rBatch.translations, ['译:First paragraph', '译:Second paragraph', '']);
  assert.equal(rBatch.fetchedCount, 2);
  assert.equal(rBatch.cachedCount, 0);
  assert.equal(mockFetchCalls, 1, '两段应合并为 1 次批量请求');

  // 二次相同请求应全部命中 LRU 缓存（0 次网络请求）
  const rCached = await mainHost.translateBatchToZhCN(['First paragraph', 'Second paragraph'], {
    electron: mockElectron,
  });
  assert.deepEqual(rCached.translations, ['译:First paragraph', '译:Second paragraph']);
  assert.equal(rCached.cachedCount, 2);
  assert.equal(rCached.fetchedCount, 0);
  assert.equal(mockFetchCalls, 1, '命中缓存后不应再发网络请求');

  // 主域名失败自动切换备用域名 translate.google.com
  mainHost.clearThoughtTranslateCache();
  forcePrimaryFail = true;
  const rFallbackHost = await mainHost.translateBatchToZhCN(['Fallback host paragraph'], {
    electron: mockElectron,
  });
  assert.deepEqual(rFallbackHost.translations, ['译:Fallback host paragraph']);
  forcePrimaryFail = false;

  // 分隔符破坏时自动逐条回退不串段
  mainHost.clearThoughtTranslateCache();
  forceBrokenDelimiter = true;
  const beforeCalls = mockFetchCalls;
  const rSplitFallback = await mainHost.translateBatchToZhCN(['Seg A', 'Seg B'], {
    electron: mockElectron,
  });
  assert.deepEqual(rSplitFallback.translations, ['译:Seg A', '译:Seg B']);
  assert.equal(mockFetchCalls - beforeCalls, 3, '1 次批量失败 + 2 次逐条回退 = 3 次请求');
  forceBrokenDelimiter = false;

  // 2.2 真实请求一次 translate.googleapis.com（出口 IP 遇外部 429 限流时记警告并继续执行后续离线断言）
  mainHost.clearThoughtTranslateCache();
  try {
    const realRes = await mainHost.translateBatchToZhCN(
      [
        "I'm thinking through how to approach this.",
        'Considering the context, the user seeks to debug __KDC0__ while keeping __KDC1__ safe.',
      ],
      {}
    );
    assert.equal(realRes.translations.length, 2);
    assert.ok(/[\u4e00-\u9fff]/.test(realRes.translations[0]), '第一段应翻译为中文');
    assert.ok(/[\u4e00-\u9fff]/.test(realRes.translations[1]), '第二段应翻译为中文');
    assert.ok(realRes.translations[1].includes('__KDC0__') && realRes.translations[1].includes('__KDC1__'), '必须原样保留行内代码占位符');
  } catch (liveErr) {
    const msg = String(liveErr?.message || liveErr || '');
    if (/HTTP 429|超时|AbortError|ENOTFOUND|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
      console.warn(`[WARN] Part 2.2 在线免费接口受外部限流/网络影响 (${msg})，已跳过实时探针并继续执行全部离线断言`);
    } else {
      throw liveErr;
    }
  }

  // 2.3 验证内部模型 RPC 接口（GetModelResponse / translateBatchViaModel）已彻底下线
  assert.equal(mainHost.translateBatchViaModel, undefined, 'translateBatchViaModel 必须已移除');
  assert.equal(mainHost.listAvailableTranslationModels, undefined, 'listAvailableTranslationModels 必须已移除');
  assert.equal(mainHost.pickPreferredTranslationModel, undefined, 'pickPreferredTranslationModel 必须已移除');
  assert.equal(mainHost.clearThoughtModelCache, undefined, 'clearThoughtModelCache 必须已移除');

  // 2.4 免费 Google 通道：故障域名冷却避让 + 共享总 deadline 预算 + 批间有界并发 (2-3)
  mainHost.clearThoughtTranslateCache();
  {
    const hitHosts = [];
    let primaryBroken = true;
    const cooldownFetch = async (url, init) => {
      const host = new URL(url).hostname;
      hitHosts.push(host);
      if (primaryBroken && host === 'translate.googleapis.com') {
        throw new Error('simulated blocked primary');
      }
      const form = new URLSearchParams(String(init?.body || ''));
      const q = form.get('q') || '';
      const outText = q
        .split(/(\s*\[\[\s*KDP_\d+\s*\]\]\s*)/g)
        .map((part) => (/^\s*\[\[\s*KDP_\d+\s*\]\]\s*$/.test(part) ? part : `译:${part}`))
        .join('');
      return { ok: true, status: 200, json: async () => [[[outText, q, null, null, 1]], null, 'en'] };
    };
    const r1 = await mainHost.translateBatchToZhCN(['Cooldown test paragraph alpha'], { fetchFn: cooldownFetch });
    assert.deepEqual(r1.translations, ['译:Cooldown test paragraph alpha']);
    assert.deepEqual(hitHosts, ['translate.googleapis.com', 'translate.google.com'], '首次主域名失败后应切换备用域名');

    hitHosts.length = 0;
    const r2 = await mainHost.translateBatchToZhCN(['Cooldown test paragraph beta'], { fetchFn: cooldownFetch });
    assert.deepEqual(r2.translations, ['译:Cooldown test paragraph beta']);
    assert.deepEqual(hitHosts, ['translate.google.com'], '主域名处于冷却窗口时后续请求应直接走健康备用域名，0 次无效重试');

    // 共享总 deadline：两个挂起域名总耗时受 timeoutMs 约束，而非翻倍 2×timeoutMs
    const llmTranslation = require(path.join(PLUGIN_ROOT, 'lib/llm-translation.cjs'));
    llmTranslation.clearThoughtTranslateCache();
    const hangingFetch = (_url, init) =>
      new Promise((_res, rej) => {
        if (init?.signal) {
          init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), {
            once: true,
          });
        }
      });
    const t0 = Date.now();
    await assert.rejects(() => llmTranslation.requestGoogleTranslate('Deadline probe text', { fetchFn: hangingFetch, timeoutMs: 140 }));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 260, `双域名应共享 140ms 总 deadline，而非翻倍至 280ms+（实测 ${elapsed}ms）`);

    // 批间有界并发 (2-3)：4 个超 2000 字长段拆分 4 批后应并发而非串行
    mainHost.clearThoughtTranslateCache();
    let curInflight = 0;
    let maxInflight = 0;
    const parallelFetch = async (_url, init) => {
      curInflight++;
      if (curInflight > maxInflight) maxInflight = curInflight;
      await new Promise((r) => setTimeout(r, 25));
      curInflight--;
      const form = new URLSearchParams(String(init?.body || ''));
      const q = form.get('q') || '';
      return { ok: true, status: 200, json: async () => [[[`译:${q}`, q, null, null, 1]], null, 'en'] };
    };
    const longSegs = [0, 1, 2, 3].map((i) => `Batch_${i}_` + 'word '.repeat(500));
    const rPar = await mainHost.translateBatchToZhCN(longSegs, { fetchFn: parallelFetch });
    assert.equal(rPar.translations.length, 4);
    assert.ok(maxInflight >= 2 && maxInflight <= 3, `Google 批间并发应在 2-3 之间（实测 maxInflight=${maxInflight}）`);
  }


  // 2.6 readPanelAssets / readLogoDataUrl 按 mtimeMs 缓存且变更自动失效
  {
    const assetRoot = path.join(tmpRoot, 'asset-cache-fixture');
    fs.mkdirSync(path.join(assetRoot, 'sidecars', 'prompt_panel'), { recursive: true });
    fs.mkdirSync(path.join(assetRoot, 'assets'), { recursive: true });
    const htmlFile = path.join(assetRoot, 'sidecars', 'prompt_panel', 'index.html');
    const cssFile = path.join(assetRoot, 'sidecars', 'prompt_panel', 'styles.css');
    const logoFile = path.join(assetRoot, 'assets', 'logo.svg');
    fs.writeFileSync(htmlFile, '<html><body><div>V1</div><script>x()</script></body></html>', 'utf8');
    fs.writeFileSync(cssFile, '.a{color:red}', 'utf8');
    fs.writeFileSync(logoFile, '<svg><text>V1</text></svg>', 'utf8');

    const a1 = mainHost.readPanelAssets(assetRoot);
    assert.equal(a1.bodyHtml, '<div>V1</div>');
    assert.equal(a1.css, '.a{color:red}');
    const origReadFileSync = fs.readFileSync;
    let diskReads = 0;
    fs.readFileSync = (...args) => {
      if (String(args[0] || '').startsWith(assetRoot)) diskReads++;
      return origReadFileSync.apply(fs, args);
    };
    try {
      const a2 = mainHost.readPanelAssets(assetRoot);
      assert.equal(a2.bodyHtml, '<div>V1</div>');
      assert.equal(diskReads, 0, '未变更静态面板资产第二次读取必须命中 mtimeMs 缓存，0 次 readFileSync');
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    fs.writeFileSync(htmlFile, '<html><body><div>V2-UPDATED</div></body></html>', 'utf8');
    const a3 = mainHost.readPanelAssets(assetRoot);
    assert.equal(a3.bodyHtml, '<div>V2-UPDATED</div>', '文件体积/mtime 变更后缓存必须自动失效并读取新内容');
  }

  console.log('Part 2 (lib/llm-translation.cjs 免费翻译 + 冷却并发 + 资产缓存 + 真实探针) 通过 ✓');

  // =========================================================================
  // Part 3: desktop/renderer-widget.js 展开按需翻译 DOM 沙箱完整验证
  // =========================================================================
  // 构建轻量完整支持选择器、属性、ClassList 与 DOM 事件的模拟节点树
  class MockClassList {
    constructor(el) { this.el = el; }
    _set() { return new Set(String(this.el.className || '').split(/\s+/).filter(Boolean)); }
    contains(c) { return this._set().has(c); }
    add(...cs) { const s = this._set(); cs.forEach((c) => s.add(c)); this.el.className = [...s].join(' '); }
    remove(...cs) { const s = this._set(); cs.forEach((c) => s.delete(c)); this.el.className = [...s].join(' '); }
    toggle(c, f) {
      const has = this.contains(c);
      const next = f === undefined ? !has : Boolean(f);
      if (next) this.add(c); else this.remove(c);
      return next;
    }
  }

  class MockElement {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributes = new Map();
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.className = '';
      this.classList = new MockClassList(this);
      this.dataset = {};
      this.scrollTop = 0;
      this.clientHeight = 120;
      this._innerHTML = '';
      for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    }
    getBoundingClientRect() {
      return { width: 400, height: this.clientHeight || 120, top: 0, left: 0, right: 400, bottom: this.clientHeight || 120 };
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === docRoot) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstElementChild() { return this.children[0] || null; }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const sibs = this.parentNode.children;
      const idx = sibs.indexOf(this);
      return idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1] : null;
    }
    attachShadow() {
      const root = new MockElement('shadow-root');
      root.getElementById = (id) => root.querySelectorAll(`#${id}`)[0] || byId.get(id) || null;
      this.shadowRoot = root;
      return root;
    }
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
        this.parentNode.removeChild(this);
      }
    }
    insertBefore(ch, ref) {
      ch.parentElement = this;
      ch.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, ch);
      else this.childNodes.push(ch);
      return ch;
    }
    get textContent() {
      if (this.childNodes.length === 0 && this._innerHTML) {
        return this._innerHTML.replace(/<[^>]+>/g, '');
      }
      return this.childNodes.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = v === '' || v == null ? [] : [new MockText(String(v), this)];
      this._innerHTML = '';
    }
    get innerHTML() {
      if (this._innerHTML) return this._innerHTML;
      return this.childNodes.map((n) => {
        if (n.nodeType === 3) return n.nodeValue;
        const tag = n.tagName.toLowerCase();
        const cls = n.className ? ` class="${n.className}"` : '';
        let attrs = '';
        for (const [k, v] of n.attributes.entries()) attrs += ` ${k}="${v}"`;
        return `<${tag}${cls}${attrs}>${n.innerHTML}</${tag}>`;
      }).join('');
    }
    set innerHTML(v) {
      this._innerHTML = String(v ?? '');
      this.childNodes = [];
      for (const m of this._innerHTML.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) {
        const el = new MockElement('button');
        for (const am of (m[1] || '').matchAll(/([a-z0-9-]+)="([^"]*)"/gi)) {
          el.setAttribute(am[1], am[2]);
        }
        el.textContent = m[2].replace(/<[^>]+>/g, '');
        this.appendChild(el);
      }
      const noButtons = this._innerHTML.replace(/<button[\s\S]*?<\/button>/g, '');
      for (const m of noButtons.matchAll(/<span([^>]*)>([^<]*)<\/span>/g)) {
        const el = new MockElement('span');
        for (const am of (m[1] || '').matchAll(/([a-z0-9-]+)="([^"]*)"/gi)) {
          el.setAttribute(am[1], am[2]);
        }
        el.textContent = m[2];
        this.appendChild(el);
      }
    }
    setAttribute(k, v) {
      if (k === 'class') this.className = String(v);
      else this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      if (k === 'class') return this.className;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) { return k === 'class' ? Boolean(this.className) : this.attributes.has(k); }
    appendChild(ch) {
      ch.parentElement = this;
      ch.parentNode = this;
      this.childNodes.push(ch);
      return ch;
    }
    removeChild(ch) {
      const idx = this.childNodes.indexOf(ch);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        ch.parentElement = null;
        ch.parentNode = null;
      }
      return ch;
    }
    contains(node) {
      if (node === this) return true;
      return this.childNodes.some((c) => c === node || (c.contains && c.contains(node)));
    }
    matches(sel) {
      const parts = sel.split(',').map((s) => s.trim());
      return parts.some((p) => {
        if (!p) return false;
        if (p.startsWith('#')) {
          return this.getAttribute('id') === p.slice(1);
        }
        if (p.startsWith('.') && !p.includes('[')) {
          return this.classList.contains(p.slice(1));
        }
        // 支持 tag / .class 与多个 [attr="val"] 组合选择器（如 [data-testid="thinking-collapsible-trigger"][aria-expanded="true"]）
        const m = p.match(/^([a-z0-9-]+)?((?:\.[a-z0-9_-]+)*)((?:\[[a-z0-9-]+(?:="[^"]*")?\])*)$/i);
        if (!m || (!m[1] && !m[2] && !m[3])) return false;
        if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
        if (m[2]) {
          for (const cls of m[2].slice(1).split('.')) {
            if (!this.classList.contains(cls)) return false;
          }
        }
        if (m[3]) {
          for (const am of m[3].matchAll(/\[([a-z0-9-]+)(?:="([^"]*)")?\]/gi)) {
            const val = this.getAttribute(am[1]);
            if (am[2] === undefined ? val === null : val !== am[2]) return false;
          }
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
      const visit = (n) => {
        for (const ch of n.children || []) {
          if (ch.matches(sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return out;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      evt.target = evt.target || this;
      evt.preventDefault = evt.preventDefault || (() => {});
      evt.stopPropagation = evt.stopPropagation || (() => {});
      let stopped = false;
      const origStop = evt.stopPropagation;
      evt.stopPropagation = () => {
        stopped = true;
        origStop();
      };
      for (const item of docStub.listeners.get(evt.type) || []) {
        if (item.capture) item.fn(evt);
      }
      if (stopped) return;
      let cur = this;
      while (cur) {
        const inlineHandler = cur[`on${evt.type}`];
        if (typeof inlineHandler === 'function') inlineHandler.call(cur, evt);
        const list = cur.listeners?.get(evt.type) || [];
        for (const fn of list) fn(evt);
        if (stopped) break;
        cur = cur.parentNode;
      }
      if (!stopped) {
        for (const item of docStub.listeners.get(evt.type) || []) {
          if (!item.capture) item.fn(evt);
        }
      }
    }
  }

  class MockText {
    constructor(v, parent) {
      this.nodeType = 3;
      this.nodeValue = v;
      this.parentElement = parent;
      this.parentNode = parent;
    }
    get textContent() { return this.nodeValue; }
  }

  const docRoot = new MockElement('html');
  const headEl = new MockElement('head');
  const bodyEl = new MockElement('body');
  docRoot.appendChild(headEl);
  docRoot.appendChild(bodyEl);
  const byId = new Map();

  const docStub = {
    readyState: 'complete',
    documentElement: docRoot,
    head: headEl,
    body: bodyEl,
    listeners: new Map(),
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
    querySelector: (sel) => docRoot.querySelectorAll(sel)[0] || null,
    addEventListener(type, fn, capture = false) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push({ fn, capture: Boolean(capture) });
    },
  };
  const origCreate = docStub.createElement;
  docStub.createElement = (tag) => {
    const el = origCreate(tag);
    Object.defineProperty(el, 'id', {
      get: () => el.getAttribute('id') || '',
      set: (v) => {
        el.setAttribute('id', v);
        byId.set(String(v), el);
      },
    });
    return el;
  };
  // 让 innerHTML 也支持 id="..."（供 shadowRoot/barRoot 解析 kd-bar-wrap）
  const origInnerHtmlDesc = Object.getOwnPropertyDescriptor(MockElement.prototype, 'innerHTML');
  Object.defineProperty(MockElement.prototype, 'innerHTML', {
    get: origInnerHtmlDesc.get,
    set(v) {
      origInnerHtmlDesc.set.call(this, v);
      for (const m of String(v ?? '').matchAll(/<(div|span|button|label)\b[^>]*id="([^"]+)"/g)) {
        const ch = new MockElement(m[1], { id: m[2] });
        byId.set(m[2], ch);
        this.appendChild(ch);
      }
    },
  });

  let observerInstance = null;
  class MockMutationObserver {
    constructor(cb) { this.cb = cb; observerInstance = this; }
    observe() {}
    disconnect() {}
  }

  // 构建思考折叠块：
  function createThoughtBlock({ expanded, triggerText, blocks, noTestId = false }) {
    const wrap = new MockElement('div', { class: 'relative' });
    const attrs = {
      type: 'button',
      'aria-expanded': expanded ? 'true' : 'false',
    };
    if (!noTestId) attrs['data-testid'] = 'thinking-collapsible-trigger';
    const btn = new MockElement('button', attrs);
    btn.textContent = triggerText;
    wrap.appendChild(btn);

    let scrollDiv = null;
    if (expanded) {
      scrollDiv = new MockElement('div', { class: 'overflow-y-auto' });
      const inner = new MockElement('div');
      for (const b of blocks) inner.appendChild(b);
      scrollDiv.appendChild(inner);
      wrap.appendChild(scrollDiv);
    }
    bodyEl.appendChild(wrap);
    return { wrap, btn, scrollDiv, blocks };
  }

  const pCollapsed = createThoughtBlock({
    expanded: false,
    triggerText: 'Thought for 10s',
    blocks: [],
  });

  const zhP = new MockElement('p');
  zhP.textContent = '我正在分析这个中文需求：需要确认配置表结构与各参数说明是否已经更新完成。';
  const pChinese = createThoughtBlock({
    expanded: true,
    triggerText: 'Thought for 5s',
    blocks: [zhP],
  });

  const enP1 = new MockElement('p');
  enP1.textContent = "I'm thinking through how to approach this problem cleanly.";
  const enP2 = new MockElement('p');
  enP2.appendChild(new MockText('Considering the context, the user seeks to debug ', enP2));
  const codeNode = new MockElement('code');
  codeNode.textContent = 'Frida';
  enP2.appendChild(codeNode);
  enP2.appendChild(new MockText(' while keeping existing setup safe.', enP2));
  const enPre = new MockElement('pre');
  enPre.textContent = 'const x = 1;';
  const pEnglish = createThoughtBlock({
    expanded: true,
    triggerText: 'Thought for 37s',
    blocks: [enP1, enP2, enPre],
  });
  pEnglish.scrollDiv.scrollTop = 64;
  pEnglish.scrollDiv.clientHeight = 180;

  let autoTranslateSetting = true;
  let translateEngineSetting = 'google';
  let localMtReadyMock = true;
  let forceEchoMode = false;
  let forceFailBridgeOnce = false;
  let forceFailBridgeErr = '';
  let googleTranslateCalls = 0;
  let fetchCalledCount = 0;
  let holdTranslateMode = false; // false | 'queue'
  const rpcQueue = [];
  const requestedTextsHistory = [];
  let rafCount = 0;

  function createDeferred() {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  }

  class FakeWs {
    constructor(url) { this.url = url; this.readyState = 1; }
    send() {}
  }
  FakeWs.OPEN = 1;
  const origWsSend = FakeWs.prototype.send;
  const origFetch = async () => {
    fetchCalledCount++;
    return { ok: true, status: 200, text: async () => '{}' };
  };

  const localStoreMap = new Map();
  const timers = [];
  const sandbox = {
    URL, Promise, Set, Map, WeakMap, WeakSet, Date, Math, JSON, Object, Array, String, Number, Boolean, Error, RegExp,
    Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, URLSearchParams, AbortController,
    WebSocket: FakeWs,
    fetch: origFetch,
    MutationObserver: MockMutationObserver,
    document: docStub,
    location: { pathname: '/', origin: 'http://127.0.0.1:43210' },
    localStorage: {
      getItem: (k) => (localStoreMap.has(k) ? localStoreMap.get(k) : null),
      setItem: (k, v) => localStoreMap.set(k, String(v)),
      removeItem: (k) => localStoreMap.delete(k),
    },
    getComputedStyle: () => ({ color: 'rgb(24, 24, 27)', display: 'block', visibility: 'visible', flexDirection: 'column' }),
    requestAnimationFrame: (fn) => {
      rafCount++;
      return setTimeout(fn, 0);
    },
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, Math.min(ms, 20));
      timers.push(id);
      return id;
    },
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__kupadeskDesktopBridge = {
    invoke: async (action, payload) => {
      if (action === 'state') {
        return {
          ok: true,
          data: {
            cnToolkit: {
              state: {
                autoTranslateThinking: autoTranslateSetting,
                translateEngine: translateEngineSetting,
              },
            },
            etag: `etag-${autoTranslateSetting}-${translateEngineSetting}`,
          },
        };
      }
      if (action === 'cn.settings') {
        if (typeof payload?.autoTranslateThinking === 'boolean') {
          autoTranslateSetting = payload.autoTranslateThinking;
        }
        if (typeof payload?.translateEngine === 'string') {
          translateEngineSetting = payload.translateEngine;
        }
        return { ok: true, data: {} };
      }
      if (action === 'translate.local') {
        return { ok: true, data: { ready: localMtReadyMock, downloading: false, progressPct: localMtReadyMock ? 100 : 0 } };
      }
      if (action === 'thought.translate') {
        googleTranslateCalls++;
        if (forceFailBridgeOnce) {
          forceFailBridgeOnce = false;
          const errMsg = forceFailBridgeErr || 'simulated HTTP 503';
          forceFailBridgeErr = '';
          return { ok: false, error: errMsg, code: errMsg.includes('429') ? 'http_429' : 'http_503' };
        }
        const texts = Array.isArray(payload?.texts) ? payload.texts : [];
        requestedTextsHistory.push(...texts);
        const prefix = translateEngineSetting === 'local' ? '小模型译:' : '免费中文译:';
        const translations = texts.map((t) => (forceEchoMode ? t : `${prefix}${t}`));
        const respond = () => ({
          ok: true,
          data: { translations, engine: translateEngineSetting, cachedCount: 0, fetchedCount: texts.length },
        });
        if (holdTranslateMode === 'queue') {
          const d = createDeferred();
          rpcQueue.push({
            texts,
            src: texts.join('\n'),
            resolve: () => d.resolve(respond()),
          });
          return await d.promise;
        }
        return respond();
      }
      return { ok: true, data: {} };
    },
  };

  const widgetCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-widget.js'), 'utf8');
  const thoughtCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-thought-translate.js'), 'utf8');
  holdTranslateMode = 'queue';
  const vmCtx = vm.createContext(sandbox);
  vm.runInContext(widgetCode, vmCtx, { filename: 'renderer-widget.js' });
  vm.runInContext(thoughtCode, vmCtx, { filename: 'renderer-thought-translate.js' });

  await new Promise((r) => setTimeout(r, 90));

  // 验证 3.1：零 fetch/WebSocket 劫持；自动展开英文思考块立即走 thought.translate；折叠块与纯中文块 0 次请求
  assert.equal(sandbox.fetch, origFetch, '绝不得覆写或包装 window.fetch');
  assert.equal(sandbox.WebSocket.prototype.send, origWsSend, '绝不得覆写或包装 WebSocket.prototype.send');
  assert.equal(fetchCalledCount, 0, '渲染端思考翻译不得直接请求任何内部 RPC');
  assert.equal(googleTranslateCalls, 1, '自动展开的 2 段英文思考块应合并发起 1 次 thought.translate 批量请求');
  assert.equal(pCollapsed.scrollDiv, null);
  assert.equal(pCollapsed.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false, '未展开思考块不得挂载翻译胶囊或发请求');
  assert.equal(pChinese.scrollDiv.children.length, 1);
  assert.equal(pChinese.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);
  const origInner = pEnglish.scrollDiv.children[0];
  let ctrlEl = pEnglish.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  assert.ok(ctrlEl, '自动展开的英文思考块应在右上角挂载胶囊');
  assert.equal(ctrlEl.querySelectorAll('[data-kd-th-act="model-menu"]').length, 0, '胶囊内不应残留已移除的模型切换菜单按钮');

  // 验证 3.2：在途展示「翻译中…」且不提前挂载空译文；返回后原位渲染中文 + 代码保真 + 保持 scrollTop
  assert.equal(pEnglish.scrollDiv.children.length, 1, '翻译返回前不得提前向 scrollDiv 插入空节点');
  assert.ok(ctrlEl.textContent.includes('翻译中…'));

  holdTranslateMode = false;
  assert.equal(rpcQueue.length, 1);
  rpcQueue.shift().resolve();
  await new Promise((r) => setTimeout(r, 35));

  assert.equal(pEnglish.scrollDiv.children.length, 2, '译文到达瞬间应立即原位挂载译文容器');
  const transWrap = pEnglish.scrollDiv.children[1];
  const bodyElNode = transWrap.children.find((c) => c.classList.contains('kd-thought-body'));
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), true, '译出后原文容器即刻隐藏，实现原位覆盖');
  assert.equal(bodyElNode.children.length, 3, '2 段英文 + 1 pre 应原地稳定渲染全部 3 个节点');
  assert.equal(bodyElNode.children[0].classList.contains('kd-th-pending'), false);
  assert.ok(bodyElNode.children[0].textContent.includes('免费中文译:'));
  assert.equal(bodyElNode.children[1].classList.contains('kd-th-pending'), false);
  assert.equal(pEnglish.scrollDiv.scrollTop, 64, '渲染必须保持 scrollTop');
  assert.equal(transWrap.style.minHeight, '180px');
  assert.ok(transWrap.innerHTML.includes('<code class="kd-th-code">Frida</code>'));
  assert.ok(transWrap.innerHTML.includes('<pre class="kd-th-pre">const x = 1;</pre>'));
  assert.equal(ctrlEl.textContent.includes('翻译中…'), false);

  const pNode0 = bodyElNode.children[0];
  const pNode1 = bodyElNode.children[1];
  const pNode2 = bodyElNode.children[2];

  // 验证 3.3：增量追加第 3 段时，前 3 个 DOM 节点引用保持 === 不变，新增第 3 段在途呈 pending 占位
  holdTranslateMode = 'queue';
  const enP3 = new MockElement('p');
  enP3.textContent = 'Here is a third paragraph streamed incrementally.';
  origInner.appendChild(enP3);
  observerInstance.cb([{ type: 'childList', target: origInner }]);
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(googleTranslateCalls, 2, '增量新增第 3 段应仅请求新增段落');
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), true);
  assert.equal(bodyElNode.children[0], pNode0, '已有第 1 段 DOM 节点引用必须保持 === 不变');
  assert.equal(bodyElNode.children[1], pNode1, '已有第 2 段 DOM 节点引用必须保持 === 不变');
  assert.equal(bodyElNode.children[2], pNode2, '已有 pre 节点引用必须保持 === 不变');
  assert.equal(bodyElNode.children[3].classList.contains('kd-th-pending'), true, '增量在途第 3 段应以淡色 pending 原地占位');

  holdTranslateMode = false;
  while (rpcQueue.length) rpcQueue.shift().resolve();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(bodyElNode.children[3].classList.contains('kd-th-pending'), false);
  assert.ok(bodyElNode.children[3].textContent.includes('Here is a third paragraph streamed incrementally.'));

  // 验证 3.4：自动展开的流式思考定型段落实时译（Thinking... 下只译已定型第 1 段，跳过尾段；思考结束后自动补翻尾段）
  const sP1 = new MockElement('p');
  sP1.textContent = 'First settled paragraph in streaming thought process with enough English words.';
  const sP2 = new MockElement('p');
  sP2.textContent = 'Second currently typing tail paragraph that is still incomplete right now.';
  const callsBeforeStream = googleTranslateCalls;
  const pStream = createThoughtBlock({ expanded: true, triggerText: 'Thinking...', blocks: [sP1, sP2] });
  observerInstance.cb([{ type: 'childList', target: pStream.wrap }]);
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(googleTranslateCalls - callsBeforeStream, 1, '自动展开流式思考后应先翻译已定型第 1 段');
  assert.ok(requestedTextsHistory[requestedTextsHistory.length - 1].includes('First settled paragraph'));
  assert.equal(
    requestedTextsHistory[requestedTextsHistory.length - 1].includes('Second currently typing'),
    false,
    '流式进行中绝不能提前翻译还在吐字的最后一段'
  );

  // 思考结束（Thinking... -> Thought for 8s）触发补翻尾段
  pStream.btn.textContent = 'Thought for 8s';
  observerInstance.cb([{ type: 'childList', target: pStream.wrap }]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(googleTranslateCalls - callsBeforeStream, 2, '思考结束后应自动补翻剩余的尾段');
  assert.ok(requestedTextsHistory[requestedTextsHistory.length - 1].includes('Second currently typing'));

  pStream.btn.setAttribute('aria-expanded', 'false');
  pStream.wrap.removeChild(pStream.scrollDiv);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pStream.btn }]);
  await new Promise((r) => setTimeout(r, 40));

  // 验证 3.5c：防漏译全场景（截图同款「思考了 16 秒」中英混合 + 35 段长块不截断 + 叶子 div + characterData 原地续译）
  const mP0 = Object.assign(new MockElement('p'), { textContent: 'Initial thoughts:' });
  const mP1 = Object.assign(new MockElement('p'), {
    textContent: "The provided information presents three distinct elements. It's essential to identify each element cleanly.",
  });
  const mP2 = Object.assign(new MockElement('p'), { textContent: '初始想法：' });
  const mP3 = new MockElement('p');
  mP3.appendChild(new MockText('目前，最终回复用简体中文；工具摘要（', mP3));
  const mCode = new MockElement('code');
  mCode.textContent = 'toolSummary';
  mP3.appendChild(mCode);
  mP3.appendChild(new MockText(' / 子智能体）一律使用简体中文。', mP3));
  const histLenBeforeMixed = requestedTextsHistory.length;
  const pMixed = createThoughtBlock({
    expanded: true,
    triggerText: '思考了 16 秒',
    blocks: [mP0, mP1, mP2, mP3],
    noTestId: true,
  });
  observerInstance.cb([{ type: 'childList', target: pMixed.wrap }]);
  await new Promise((r) => setTimeout(r, 120));

  const mCtrl = pMixed.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  assert.ok(mCtrl, '无 data-testid 的「思考了 16 秒」自动展开块必须被正确识别并自动译完');

  const mixedSent = requestedTextsHistory.slice(histLenBeforeMixed).join('\n');
  assert.ok(mixedSent.includes('Initial thoughts:'), '极短英文标题必须被送入翻译，不能漏翻');
  assert.ok(mixedSent.includes('The provided information'), '混合思考块开头的英文段必须被翻译');
  assert.equal(mixedSent.includes('初始想法'), false, '混合块里的纯中文段不得送往模型浪费 Token');
  assert.equal(mixedSent.includes('最终回复用简体中文'), false, '含技术代码标识符的中文段不得误发送翻译');

  const mTransWrap = pMixed.scrollDiv.children[1];
  assert.ok(mTransWrap, '中英混合块译出后必须挂载译文容器');
  assert.ok(mTransWrap.innerHTML.includes('免费中文译:Initial thoughts:'));
  assert.ok(mTransWrap.innerHTML.includes('初始想法：'));
  assert.ok(mTransWrap.innerHTML.includes('<code class="kd-th-code">toolSummary</code>'));

  // 长思考块（35 段英文 > 旧上限 30）+ 叶子 <div> 提取，验证自动展开无需点击即可全部 35 段无截断译完
  const longBlocks = [];
  for (let idx = 0; idx < 35; idx++) {
    const tag = idx % 2 === 0 ? 'div' : 'p';
    const node = Object.assign(new MockElement(tag), {
      textContent: `Long paragraph item number ${idx} verifies no thirty block truncation remains in renderer.`,
    });
    longBlocks.push(node);
  }
  const pLong = createThoughtBlock({
    expanded: true,
    triggerText: '思考了 1 分 12 秒',
    blocks: longBlocks,
    noTestId: true,
  });
  observerInstance.cb([{ type: 'childList', target: pLong.wrap }]);
  await new Promise((r) => setTimeout(r, 150));
  const longCtrl = pLong.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  assert.ok(longCtrl, '「思考了 1 分 12 秒」必须被准确识别');

  const longBody = pLong.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
  assert.ok(longBody && longBody.children.length === 35, '35 段混合 div/p 思考块必须全部提取并渲染 35 个子节点');
  assert.ok(
    longBody.children[34].textContent.includes('免费中文译:Long paragraph item number 34'),
    '第 35 段（超越原 30 段限制）必须完整译出，禁止截断漏译'
  );

  // 纯 characterData 变更（正在思考... -> 思考了 16 秒）触发补翻尾段
  const cP0 = Object.assign(new MockElement('p'), {
    textContent: 'CharacterData first settled paragraph in Chinese streaming header test.',
  });
  const cP1 = Object.assign(new MockElement('p'), {
    textContent: 'CharacterData tail paragraph waiting until streaming finishes cleanly.',
  });
  const pChar = createThoughtBlock({
    expanded: false,
    triggerText: '正在思考...',
    blocks: [],
    noTestId: true,
  });
  const callsBeforeChar = googleTranslateCalls;
  pChar.btn.dispatchEvent({ type: 'click', target: pChar.btn });
  pChar.btn.setAttribute('aria-expanded', 'true');
  const charScroll = new MockElement('div', { class: 'overflow-y-auto' });
  const charInner = new MockElement('div');
  charInner.appendChild(cP0);
  charInner.appendChild(cP1);
  charScroll.appendChild(charInner);
  pChar.wrap.appendChild(charScroll);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pChar.btn }]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(googleTranslateCalls - callsBeforeChar, 1, '「正在思考...」期间应只先译定型第 1 段');

  // 模拟 React 原地更改按钮的文本节点，仅发出 characterData 记录
  pChar.btn.childNodes[0].nodeValue = '思考了 16 秒';
  observerInstance.cb([{ type: 'characterData', target: pChar.btn.childNodes[0] }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(googleTranslateCalls - callsBeforeChar, 2, '按钮文本通过 characterData 变为「思考了 16 秒」后应自动补翻尾段');
  assert.ok(requestedTextsHistory[requestedTextsHistory.length - 1].includes('CharacterData tail paragraph'));

  for (const tmpBlock of [
    { block: pMixed, sd: pMixed.scrollDiv },
    { block: pLong, sd: pLong.scrollDiv },
    { block: pChar, sd: charScroll },
  ]) {
    tmpBlock.block.btn.setAttribute('aria-expanded', 'false');
    tmpBlock.block.wrap.removeChild(tmpBlock.sd);
    observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: tmpBlock.block.btn }]);
  }
  await new Promise((r) => setTimeout(r, 40));

  // 验证 3.6：通过外置控制胶囊切换模式（原文 -> 双语 -> 译文）
  const origModeBtn = ctrlEl.querySelectorAll('[data-kd-th-act="mode"]').find((b) => b.getAttribute('data-kd-th-mode') === 'original');
  ctrlEl.dispatchEvent({ type: 'click', target: origModeBtn });
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), false);
  assert.equal(transWrap.style.display, 'none');

  const biModeBtn = ctrlEl.querySelectorAll('[data-kd-th-act="mode"]').find((b) => b.getAttribute('data-kd-th-mode') === 'bilingual');
  ctrlEl.dispatchEvent({ type: 'click', target: biModeBtn });
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), false);
  assert.equal(transWrap.classList.contains('kd-bilingual'), true);

  const trModeBtn = ctrlEl.querySelectorAll('[data-kd-th-act="mode"]').find((b) => b.getAttribute('data-kd-th-mode') === 'translated');
  ctrlEl.dispatchEvent({ type: 'click', target: trModeBtn });
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), true);

  // 验证 3.7：用户点击收起清理胶囊 + 再次点击展开同内容命中缓存（0 新增 Token）
  const callsBeforeCollapse = googleTranslateCalls;
  pEnglish.btn.dispatchEvent({ type: 'click', target: pEnglish.btn });
  pEnglish.btn.setAttribute('aria-expanded', 'false');
  pEnglish.wrap.removeChild(pEnglish.scrollDiv);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pEnglish.btn }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(pEnglish.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);

  pEnglish.btn.dispatchEvent({ type: 'click', target: pEnglish.btn });
  pEnglish.btn.setAttribute('aria-expanded', 'true');
  const reExpandedScroll = new MockElement('div', { class: 'overflow-y-auto' });
  const reInner = new MockElement('div');
  const reP1 = new MockElement('p');
  reP1.textContent = "I'm thinking through how to approach this problem cleanly.";
  reInner.appendChild(reP1);
  const reP2 = new MockElement('p');
  reP2.appendChild(new MockText('Considering the context, the user seeks to debug ', reP2));
  const reCode = new MockElement('code');
  reCode.textContent = 'Frida';
  reP2.appendChild(reCode);
  reP2.appendChild(new MockText(' while keeping existing setup safe.', reP2));
  reInner.appendChild(reP2);
  const reP3 = new MockElement('p');
  reP3.textContent = 'Here is a third paragraph streamed incrementally.';
  reInner.appendChild(reP3);
  reExpandedScroll.appendChild(reInner);
  pEnglish.wrap.appendChild(reExpandedScroll);

  observerInstance.cb([{ type: 'childList', target: pEnglish.wrap }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(googleTranslateCalls, callsBeforeCollapse, '折叠再展开同内容应 100% 命中渲染层缓存，0 次新增翻译请求');
  assert.equal(reInner.classList.contains('kd-thought-orig-hidden'), true);

  // 验证 3.8：domObserver 自触发循环拦截
  const rafBeforeNoise = rafCount;
  observerInstance.cb([
    { type: 'attributes', attributeName: 'style', target: reExpandedScroll },
    { type: 'attributes', attributeName: 'class', target: reInner },
    { type: 'childList', target: reExpandedScroll, addedNodes: [reExpandedScroll.children[1]], removedNodes: [] },
  ]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rafCount, rafBeforeNoise, '受管思考区自身变更不应触发 domObserver 调度');

  // 验证 3.9：隐藏滚动容器不误触发；显示后自动走 thought.translate 免费翻译通道
  const callsBeforeHidden = googleTranslateCalls;
  pCollapsed.btn.setAttribute('aria-expanded', 'true');
  const cScroll = new MockElement('div', { class: 'overflow-y-auto' });
  cScroll.style.display = 'none';
  const cInner = new MockElement('div');
  const cP = new MockElement('p');
  cP.textContent = 'This is a brand new expanded thought process from the collapsed block.';
  cInner.appendChild(cP);
  cScroll.appendChild(cInner);
  pCollapsed.wrap.appendChild(cScroll);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pCollapsed.btn }]);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(googleTranslateCalls, callsBeforeHidden, 'display:none 的隐藏思考块不得触发翻译');

  cScroll.style.display = '';
  pCollapsed.btn.dispatchEvent({ type: 'click', target: pCollapsed.btn });
  observerInstance.cb([{ type: 'childList', target: pCollapsed.wrap }]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(googleTranslateCalls, callsBeforeHidden + 1, '展示后展开单段块应走 thought.translate 通道');
  assert.ok(cScroll.children[1].innerHTML.includes('免费中文译:This is a brand new expanded thought process'));

  // 验证 3.10：关闭总开关彻底恢复原文并清理胶囊，期间新展开块 0 次请求
  autoTranslateSetting = false;
  const fakeTrigger2 = new MockElement('div', { 'data-testid': 'agent-input-box' });
  bodyEl.appendChild(fakeTrigger2);
  observerInstance.cb([{ type: 'childList', target: bodyEl }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(reInner.classList.contains('kd-thought-orig-hidden'), false);
  assert.equal(cInner.classList.contains('kd-thought-orig-hidden'), false);
  assert.equal(pEnglish.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);
  assert.equal(pCollapsed.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);
  const prevGoogle = googleTranslateCalls;

  const pNewWhileOff = createThoughtBlock({
    expanded: true,
    triggerText: 'Thought for 3s',
    blocks: [Object.assign(new MockElement('p'), { textContent: 'New thought block expanded while feature is disabled by user setting.' })],
  });
  observerInstance.cb([{ type: 'childList', target: pNewWhileOff.wrap }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(googleTranslateCalls, prevGoogle);

  // 收起遗留展开块并恢复自动译中状态
  for (const [blk, sd] of [
    [pEnglish, reExpandedScroll],
    [pCollapsed, cScroll],
    [pNewWhileOff, pNewWhileOff.scrollDiv],
  ]) {
    blk.btn.setAttribute('aria-expanded', 'false');
    if (sd && sd.parentNode === blk.wrap) blk.wrap.removeChild(sd);
    observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: blk.btn }]);
  }
  for (const oldBox of bodyEl.querySelectorAll('[data-testid="agent-input-box"]')) {
    oldBox.remove();
  }
  autoTranslateSetting = true;
  holdTranslateMode = false;
  rpcQueue.length = 0;
  const fakeTrigger3 = new MockElement('div', { 'data-testid': 'agent-input-box' });
  bodyEl.appendChild(fakeTrigger3);
  observerInstance.cb([{ type: 'childList', target: bodyEl }]);
  await new Promise((r) => setTimeout(r, 120));

  // 验证 3.11：单容器内的空行(\n\n)与 <br> 保段提取及局部 __KDCn__ 重映射渲染
  const multiLineDiv = new MockElement('div');
  multiLineDiv.appendChild(new MockText('First streamed paragraph introduces ', multiLineDiv));
  const mlCode1 = new MockElement('code');
  mlCode1.textContent = 'alpha';
  multiLineDiv.appendChild(mlCode1);
  multiLineDiv.appendChild(new MockText(' behavior.\n\nSecond paragraph explains ', multiLineDiv));
  const mlCode2 = new MockElement('code');
  mlCode2.textContent = 'beta';
  multiLineDiv.appendChild(mlCode2);
  multiLineDiv.appendChild(new MockElement('br'));
  multiLineDiv.appendChild(new MockText('continued on next line.', multiLineDiv));

  const pMultiLine = createThoughtBlock({
    expanded: true,
    triggerText: 'Thought for 4s',
    blocks: [multiLineDiv],
  });
  observerInstance.cb([{ type: 'childList', target: pMultiLine.wrap }]);
  await new Promise((r) => setTimeout(r, 120));

  const mlWrap = pMultiLine.scrollDiv.children[1];
  const mlBody = mlWrap?.children.find((c) => c.classList.contains('kd-thought-body'));
  assert.ok(mlBody, '单容器多空行思考块必须渲染出译文主体');
  assert.equal(mlBody.children.length, 2, '含 \\n\\n 空行的单容器流式思考必须按空行拆为 2 个独立段落，禁止压成一大长段');
  assert.ok(mlBody.children[0].innerHTML.includes('<code class="kd-th-code">alpha</code>'));
  assert.ok(mlBody.children[1].innerHTML.includes('<code class="kd-th-code">beta</code>'), '分段重映射后第 2 段局部 __KDC0__ 必须正确还原为 beta');
  assert.ok(mlBody.children[1].innerHTML.includes('<br>continued on next line.'), '单换行与 <br> 必须在译文中保留为 <br>');

  pMultiLine.btn.setAttribute('aria-expanded', 'false');
  pMultiLine.wrap.removeChild(pMultiLine.scrollDiv);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pMultiLine.btn }]);
  await new Promise((r) => setTimeout(r, 40));

  // 验证 3.12：Thinking for 5s / 已思考 5 秒 流式识别 + 在途请求锁不打断不重复重发
  holdTranslateMode = 'queue';
  rpcQueue.length = 0;
  const lockP0 = Object.assign(new MockElement('p'), {
    textContent: 'First settled paragraph under Thinking for 5s header.',
  });
  const lockP1 = Object.assign(new MockElement('p'), {
    textContent: 'Currently typing paragraph under Thinking for 5s header.',
  });
  const pLockStream = createThoughtBlock({
    expanded: true,
    triggerText: 'Thinking for 5s',
    blocks: [lockP0, lockP1],
  });
  observerInstance.cb([{ type: 'childList', target: pLockStream.wrap }]);
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(rpcQueue.length, 1, 'Thinking for 5s 流式态只应先译第 1 个已定型段');
  assert.ok(rpcQueue[0].src.includes('First settled paragraph'));
  assert.equal(rpcQueue[0].src.includes('Currently typing'), false);

  // 在第 1 段仍在途时，模拟继续吐字换行新增 lockP2，连续变更绝不能打断第 1 段在途请求或重发
  const lockInner = pLockStream.scrollDiv.children[0];
  lockP1.textContent = 'Second paragraph now settled during active Thinking for 5s stream.';
  const lockP2 = Object.assign(new MockElement('p'), {
    textContent: 'Third currently typing tail while first request is still running.',
  });
  lockInner.appendChild(lockP2);
  observerInstance.cb([{ type: 'childList', target: lockInner }]);
  observerInstance.cb([{ type: 'characterData', target: new MockText('delta', lockP2) }]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(rpcQueue.length, 1, '在途期间连续 DOM 变化必须入锁排队，严禁并发取消重发');

  // 放行第 1 段 -> 必须完整落地不被 ++reqSeq 作废，随后自动补译 newly settled lockP1，跳过尾段 lockP2
  rpcQueue.shift().resolve();
  await new Promise((r) => setTimeout(r, 35));
  const lockWrap = pLockStream.scrollDiv.children[1];
  const lockBody = lockWrap?.children.find((c) => c.classList.contains('kd-thought-body'));
  assert.ok(lockBody && lockBody.children[0].textContent.includes('免费中文译:'), '在途首段回调必须顺利落地，不能被中途打断作废');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(rpcQueue.length, 1, '首段完成后应自动接续翻译刚定型的第 2 段');
  assert.ok(rpcQueue[0].src.includes('Second paragraph now settled'));
  assert.equal(rpcQueue[0].src.includes('Third currently typing'), false);

  // 切换到汉化后的流式标题「已思考 5 秒」并追加第 4 段 -> 第 3 段进队列，第 4 段仍跳过
  pLockStream.btn.textContent = '已思考 5 秒';
  const lockP3 = Object.assign(new MockElement('p'), {
    textContent: 'Fourth unfinished tail under Chinese streaming header text.',
  });
  lockInner.appendChild(lockP3);
  rpcQueue.shift().resolve();
  observerInstance.cb([{ type: 'childList', target: pLockStream.wrap }]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(rpcQueue.length, 1, '「已思考 5 秒」仍须识别为流式态，仅送翻刚定型的第 3 段');
  assert.ok(rpcQueue[0].src.includes('Third currently typing'));
  assert.equal(rpcQueue[0].src.includes('Fourth unfinished'), false);

  // 最终转为完成态「思考了 6 秒」后释放队列，第 4 段自动补齐译完
  holdTranslateMode = false;
  pLockStream.btn.textContent = '思考了 6 秒';
  while (rpcQueue.length) rpcQueue.shift().resolve();
  observerInstance.cb([{ type: 'childList', target: pLockStream.wrap }]);
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(lockBody.children.length, 4);
  assert.equal(lockBody.children.every((c) => !c.classList.contains('kd-th-pending')), true, '思考结束后全部 4 段都应按序译完');

  pLockStream.btn.setAttribute('aria-expanded', 'false');
  pLockStream.wrap.removeChild(pLockStream.scrollDiv);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pLockStream.btn }]);
  await new Promise((r) => setTimeout(r, 40));

  // 验证 3.13：外层共享 .relative 隔离 + 严禁提取按钮(2.5 Flash ▾ 等) + data-ag-localization-skip 保护
  const outerRel = new MockElement('div', { class: 'relative' });
  const nestWrapA = new MockElement('div');
  const nestBtnA = new MockElement('button', { type: 'button', 'aria-expanded': 'true' });
  nestBtnA.textContent = 'Thought for 4s';
  const nestScrollA = new MockElement('div', { class: 'overflow-y-auto' });
  const nestInnerA = new MockElement('div');
  const nestPA = Object.assign(new MockElement('p'), {
    textContent: 'Isolated paragraph A inside shared outer relative wrapper.',
  });
  const strayBtnInThought = new MockElement('button', { type: 'button' });
  strayBtnInThought.textContent = '2.5 Lite ▾';
  nestInnerA.appendChild(nestPA);
  nestInnerA.appendChild(strayBtnInThought);
  const rogueCtrl = new MockElement('div', { 'data-kd-thought-ctrl': '1' });
  rogueCtrl.appendChild(Object.assign(new MockElement('button'), { textContent: '2.5 Flash ▾' }));
  rogueCtrl.appendChild(Object.assign(new MockElement('button'), { textContent: '译文' }));
  nestScrollA.appendChild(nestInnerA);
  nestScrollA.appendChild(rogueCtrl);
  nestWrapA.appendChild(nestBtnA);
  nestWrapA.appendChild(nestScrollA);

  const nestWrapB = new MockElement('div');
  const nestBtnB = new MockElement('button', { type: 'button', 'aria-expanded': 'true' });
  nestBtnB.textContent = 'Thought for 7s';
  const nestScrollB = new MockElement('div', { class: 'overflow-y-auto' });
  const nestInnerB = new MockElement('div');
  const nestPB = Object.assign(new MockElement('p'), {
    textContent: 'Isolated paragraph B inside second child of shared wrapper.',
  });
  nestInnerB.appendChild(nestPB);
  nestScrollB.appendChild(nestInnerB);
  nestWrapB.appendChild(nestBtnB);
  nestWrapB.appendChild(nestScrollB);

  outerRel.appendChild(nestWrapA);
  outerRel.appendChild(nestWrapB);
  bodyEl.appendChild(outerRel);

  const histLenIsolation = requestedTextsHistory.length;
  observerInstance.cb([{ type: 'childList', target: outerRel }]);
  await new Promise((r) => setTimeout(r, 140));

  const ctrlOnA = nestWrapA.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  const ctrlOnB = nestWrapB.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  assert.ok(ctrlOnA, '外层共享 .relative 下块 A 应就近挂载独立胶囊');
  assert.ok(ctrlOnB, '外层共享 .relative 下块 B 应就近挂载独立胶囊');
  assert.equal(outerRel.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false, '绝不可越层挂载到公共 .relative 祖先上');

  const sentIsolation = requestedTextsHistory.slice(histLenIsolation).join('\n');
  assert.ok(sentIsolation.includes('Isolated paragraph A'));
  assert.ok(sentIsolation.includes('Isolated paragraph B'));
  assert.equal(/2\.5 Flash|2\.5 Lite|译文|双语|原文/.test(sentIsolation), false, '任何按钮/胶囊文案绝不得被抽入思考翻译请求');

  const transWrapOnA = nestScrollA.children.find((c) => c.getAttribute('data-kd-thought-trans') === '1');
  assert.equal(ctrlOnA.getAttribute('data-ag-localization-skip'), 'true', '控制胶囊必须带汉化跳过标记');
  assert.equal(nestScrollA.getAttribute('data-ag-localization-skip'), 'true', '思考正文滚动容器必须带汉化跳过标记');
  assert.equal(transWrapOnA?.getAttribute('data-ag-localization-skip'), 'true', '译文容器必须带汉化跳过标记');

  // 验证 3.14：localization_engine.js 生成脚本文法合法性及 3 子节点(含胶囊)隔离判断
  const locEngineSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, 'vendor/antigravity-desktop-cn/localization_engine.js'),
    'utf8'
  );
  const startFn = locEngineSrc.indexOf('function generateJs(');
  const markerStart = locEngineSrc.indexOf('const jsSource = `${SIGNATURE_START}', startFn);
  const markerEnd = locEngineSrc.indexOf('\n${SIGNATURE_END}`;', markerStart);
  assert.ok(markerStart > 0 && markerEnd > markerStart);
  const declStmt = locEngineSrc
    .slice(markerStart, markerEnd + '\n${SIGNATURE_END}`;'.length)
    .replace(/^const jsSource =/, 'generatedJs =');
  const tplBox = {
    SIGNATURE_START: "'__ANTIGRAVITY_CHINESE_LOCALIZATION_START__';",
    SIGNATURE_END: "'__ANTIGRAVITY_CHINESE_LOCALIZATION_END__';",
    generatedJs: '',
  };
  vm.runInNewContext(declStmt, tplBox);
  const renderedLocJs = tplBox.generatedJs
    .replace('DICT_PLACEHOLDER', '{}')
    .replace('REPLACEMENT_ENTRIES_PLACEHOLDER', '[]');
  assert.doesNotThrow(() => new vm.Script(renderedLocJs, { filename: 'localization_generated.js' }));

  const helperSliceStart = locEngineSrc.indexOf('function isKupaDeskOwnElement(el)');
  const helperSliceEnd = locEngineSrc.indexOf('function markThoughtContentSibling(node)', helperSliceStart);
  assert.ok(helperSliceStart > 0 && helperSliceEnd > helperSliceStart);
  const helperBox = { Node: { ELEMENT_NODE: 1 } };
  vm.runInNewContext(locEngineSrc.slice(helperSliceStart, helperSliceEnd), helperBox);
  const hdrEl = new MockElement('button');
  const bodyThoughtEl = new MockElement('div');
  const kdCtrlEl = new MockElement('div', { 'data-kd-thought-ctrl': '1' });
  const thirdSystemEl = new MockElement('div');
  assert.equal(helperBox.hasOnlyThoughtHeaderAndBody({ children: [hdrEl, bodyThoughtEl, kdCtrlEl] }), true, '含 KupaDesk 胶囊时仍应识别为仅 2 个宿主思考子节点');
  assert.equal(helperBox.hasOnlyThoughtHeaderAndBody({ children: [hdrEl, bodyThoughtEl, thirdSystemEl] }), false, '若出现第 3 个宿主节点则不应误放宽');

  // 验证 3.15：高频连续流式吐字下的防抖饥饿消除（已思考 5s..9s 持续吐字，前 2 段定型段落仍须稳定译出）
  // 与新增 v2.35.2 动态模板及 kupadesk_extra.json 词条验证
  {
    const starvP0 = Object.assign(new MockElement('p'), {
      textContent: 'Initial planning requires parallel execution of the first two steps cleanly.',
    });
    const starvP1 = Object.assign(new MockElement('p'), {
      textContent: 'Executing parallel step updates requires strict validation before editing targets.',
    });
    const starvP2 = new MockElement('p');
    const starvTailText = new MockText('Newline conventions must match raw byte patterns', starvP2);
    starvP2.appendChild(starvTailText);

    const callsBeforeStarve = googleTranslateCalls;
    const pStarve = createThoughtBlock({
      expanded: true,
      triggerText: '已思考 5 秒',
      blocks: [starvP0, starvP1, starvP2],
    });
    observerInstance.cb([{ type: 'childList', target: pStarve.wrap }]);

    // 每 5ms 持续向第 3 段高频追加文本并变更计时（短于 20ms 沙箱防抖窗口，共持续 ~80ms）
    for (let tick = 1; tick <= 16; tick++) {
      await new Promise((r) => setTimeout(r, 5));
      pStarve.btn.textContent = `已思考 ${5 + Math.floor(tick / 4)} 秒`;
      starvTailText.nodeValue += ` tok${tick}`;
      observerInstance.cb([{ type: 'characterData', target: starvTailText }]);
    }

    assert.equal(
      googleTranslateCalls > callsBeforeStarve,
      true,
      '持续每 5ms 高频流式吐字时，节流窗口绝不可被饿死，前 2 段已定型段落必须在流式期间成功发起翻译'
    );
    const starveBody = pStarve.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(starveBody, '持续流式思考块应已挂载并渲染中文译文主体');
    assert.ok(starveBody.children[0].textContent.includes('免费中文译:'), '流式思考期间第 1 段必须已变为亮色中文');
    assert.ok(starveBody.children[1].textContent.includes('免费中文译:'), '流式思考期间第 2 段必须已变为亮色中文');
    assert.equal(
      pStarve.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'),
      true,
      '持续流式期间必须渲染控制胶囊'
    );

    pStarve.btn.setAttribute('aria-expanded', 'false');
    pStarve.wrap.removeChild(pStarve.scrollDiv);
    observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pStarve.btn }]);
    await new Promise((r) => setTimeout(r, 30));

    // 验证 localization_engine.js loadDictionary & generateJs 与新增 v2.35.2 动态规则
    const extraDict = JSON.parse(
      fs.readFileSync(
        path.join(PLUGIN_ROOT, 'vendor/antigravity-desktop-cn/dicts/kupadesk_extra.json'),
        'utf8'
      )
    );
    assert.equal(extraDict['Inbox Mode'], '收件箱模式');
    assert.equal(extraDict['Working Section'], '工作中分区');
    assert.equal(extraDict['Applies to /btw and messages sent after this turn'], '适用于 /btw 及本轮之后发送的消息');
    assert.equal(extraDict['Dictation languages'], '听写语言');

    const genDynStart = renderedLocJs.indexOf('function getDynamicProductUiTranslation(value, node = null)');
    assert.ok(genDynStart > 0);
    // Find exact matching closing brace of getDynamicProductUiTranslation in renderedLocJs
    let braceDepth = 0;
    let fnCloseIdx = -1;
    for (let i = renderedLocJs.indexOf('{', genDynStart); i < renderedLocJs.length; i++) {
      const ch = renderedLocJs[i];
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth--;
        if (braceDepth === 0) {
          fnCloseIdx = i + 1;
          break;
        }
      }
    }
    assert.ok(fnCloseIdx > genDynStart);
    const dynBox = {
      norm: (s) => String(s || '').replace(/\s+/g, ' ').trim(),
      map: new Map(Object.entries(extraDict)),
      lowerMap: new Map(Object.entries(extraDict).map(([k, v]) => [k.toLowerCase(), v])),
      translateSideQuestionOriginAttr: () => null,
      getSideQuestionOriginTextNodeTranslation: () => null,
      getModelUnavailableRetryTranslation: () => null,
      isContentBodyContainer: () => false,
    };
    vm.runInNewContext(renderedLocJs.slice(genDynStart, fnCloseIdx), dynBox);
    assert.equal(dynBox.getDynamicProductUiTranslation('Resolved "Demo"'), '已解决 "Demo"');
    assert.equal(dynBox.getDynamicProductUiTranslation('Allowed in DemoProj'), '已在 DemoProj 中允许');
    assert.equal(locEngineSrc.includes('patchArchive'), false, 'localization_engine.js 不应残留 app.asar 改包函数');
  }

  // 验证 3.16：真实流式停笔场景（已思考 18 秒 标题未切回完成态，末段停笔 >650ms 后必须自动补译末段 + data-slot-out 防误判）
  {
    const tailP0 = Object.assign(new MockElement('p'), {
      textContent: 'Inline allocator limits ensure zero heap allocations for ignored actors cleanly.',
    });
    const tailP1 = Object.assign(new MockElement('p'), {
      textContent: 'Visibility trace risks hitting characters or steep walls so slope filtering is needed.',
    });
    const tailP2 = Object.assign(new MockElement('p'), {
      textContent: 'Filtering out enemies and steep walls during vertical stepping prevents invalid snap locations on sheer cliffs.',
    });
    const pTailSettle = createThoughtBlock({
      expanded: true,
      triggerText: '已思考 18 秒',
      blocks: [tailP0, tailP1, tailP2],
    });
    observerInstance.cb([{ type: 'childList', target: pTailSettle.wrap }]);
    // 初期 (< 120ms)：前 2 段已定型先翻完，第 3 段尚未过静默收敛期
    await new Promise((r) => setTimeout(r, 120));
    const tailBody = pTailSettle.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(tailBody, '应渲染思考译文容器');
    assert.ok(tailBody.children[0].textContent.includes('免费中文译:'), '前 2 段应率先翻译');
    assert.ok(tailBody.children[1].textContent.includes('免费中文译:'), '第 2 段应率先翻译');

    // 等待末段停笔超过 650ms（即使标题仍停留在「已思考 18 秒」流式态，也必须自动补译末段！）
    await new Promise((r) => setTimeout(r, 760));
    assert.ok(
      tailBody.children[2].textContent.includes('免费中文译:'),
      '已思考 18 秒流式态下，最后一段停笔超过收敛阈值后必须自动补译，绝不能永久停留在英文'
    );
    assert.equal(tailBody.children[2].classList.contains('kd-th-pending'), false, '末段补译后不应仍为 pending 态');

    pTailSettle.btn.setAttribute('aria-expanded', 'false');
    pTailSettle.wrap.removeChild(pTailSettle.scrollDiv);
    observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pTailSettle.btn }]);
    await new Promise((r) => setTimeout(r, 40));

    // data-slot-out 过渡动画旧文本「已思考 18 秒」不得把已完成标题「思考了 18 秒」误判为流式态
    const animP0 = Object.assign(new MockElement('p'), {
      textContent: 'First paragraph under animated finished thinking header transition.',
    });
    const animP1 = Object.assign(new MockElement('p'), {
      textContent: 'Final paragraph must translate immediately when slot-in is finished.',
    });
    const pAnimDone = createThoughtBlock({
      expanded: true,
      triggerText: '',
      blocks: [animP0, animP1],
    });
    const slotOut = new MockElement('span', { 'data-slot-out': '' });
    slotOut.textContent = '已思考 18 秒';
    const slotIn = new MockElement('span', { 'data-slot-in': '' });
    slotIn.textContent = '思考了 18 秒';
    pAnimDone.btn.appendChild(slotOut);
    pAnimDone.btn.appendChild(slotIn);
    observerInstance.cb([{ type: 'childList', target: pAnimDone.wrap }]);
    await new Promise((r) => setTimeout(r, 120));
    const animBody = pAnimDone.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(animBody && animBody.children[1].textContent.includes('免费中文译:'), '完成态过渡动画期间末段应立即翻译不被 data-slot-out 误判为流式态');

    // v2.3.14 P0-4 回归：自动展开思考块先挂完全空的 overflow-y-auto 容器、随后再异步插入首段正文时必须自动触发翻译
    const pEmptyFirst = createThoughtBlock({
      expanded: true,
      triggerText: 'Thought for 4s',
      blocks: [],
    });
    // 清空 createThoughtBlock 默认放入的空 inner div，精确复现 0 子节点空滚动容器场景
    while (pEmptyFirst.scrollDiv.children.length > 0) {
      pEmptyFirst.scrollDiv.removeChild(pEmptyFirst.scrollDiv.children[0]);
    }
    observerInstance.cb([{ type: 'childList', target: pEmptyFirst.wrap, addedNodes: [pEmptyFirst.scrollDiv] }]);
    await new Promise((r) => setTimeout(r, 90));
    const lateInner = new MockElement('div');
    const lateP = Object.assign(new MockElement('p'), {
      textContent: 'Delayed first paragraph inserted after empty expanded scroll container.',
    });
    lateInner.appendChild(lateP);
    pEmptyFirst.scrollDiv.appendChild(lateInner);
    observerInstance.cb([{ type: 'childList', target: pEmptyFirst.scrollDiv, addedNodes: [lateInner] }]);
    await new Promise((r) => setTimeout(r, 150));
    const lateTransWrap = pEmptyFirst.scrollDiv.children.find((c) => c.getAttribute?.('data-kd-thought-trans') === '1');
    const lateBody = lateTransWrap?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(
      lateBody && lateBody.children[0] && lateBody.children[0].textContent.includes('免费中文译:'),
      'P0-4: 先挂空滚动容器、后插首段正文的思考块必须自动触发翻译'
    );

    // v2.3.14 增量单块刷新回归：已展开思考块内部流式新增正文时，必须只刷新当前块而绝不触发全页 button[aria-expanded="true"] 扫描
    let fullExpandedQueryCount = 0;
    const origDocQsa = docStub.querySelectorAll;
    docStub.querySelectorAll = (sel) => {
      if (sel === 'button[aria-expanded="true"]') fullExpandedQueryCount++;
      return origDocQsa(sel);
    };
    try {
      const lateP2 = Object.assign(new MockElement('p'), {
        textContent: 'Second streamed paragraph updated via targeted single-panel refresh.',
      });
      lateInner.appendChild(lateP2);
      observerInstance.cb([
        { type: 'childList', target: lateInner, addedNodes: [lateP2] },
        { type: 'characterData', target: new MockText('delta', lateP2) },
      ]);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fullExpandedQueryCount, 0, '已展开思考块内部流式更新绝不可触发全页 button[aria-expanded="true"] 枚举');
      assert.ok(
        lateBody && lateBody.children[1] && lateBody.children[1].textContent.includes('免费中文译:'),
        '单块增量刷新必须正常译出新增的第 2 段正文'
      );
    } finally {
      docStub.querySelectorAll = origDocQsa;
    }

    // 清理 3.16 遗留展开面板
    for (const [blk, sd] of [
      [pAnimDone, pAnimDone.scrollDiv],
      [pEmptyFirst, pEmptyFirst.scrollDiv],
    ]) {
      blk.btn.setAttribute('aria-expanded', 'false');
      if (sd && sd.parentNode === blk.wrap) blk.wrap.removeChild(sd);
      observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: blk.btn }]);
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  // 验证 3.17（P0-8）：全页 style 噪声零 querySelectorAll + 折叠思考块不误升全页扫描 + 批内 Set 去重 + __kupaRuntime.isOwnNode 短路
  {
    let qsaCountOnNoise = 0;
    const workbench = new MockElement('div', { class: 'monaco-workbench' });
    const listWrap = new MockElement('div', { class: 'part' });
    const rowBox = new MockElement('div');
    const rowChildren = [];
    for (let i = 0; i < 15; i++) {
      const ch = new MockElement('div');
      rowBox.appendChild(ch);
      rowChildren.push(ch);
    }
    listWrap.appendChild(rowBox);
    workbench.appendChild(listWrap);
    bodyEl.appendChild(workbench);

    // 在折叠思考块旁制造兄弟 childList 变更，验证折叠态绝不触发全页扫描
    const collapsedSiblingHost = new MockElement('div');
    const collapsedBtn = new MockElement('button', {
      type: 'button',
      'data-testid': 'thinking-collapsible-trigger',
      'aria-expanded': 'false',
    });
    collapsedBtn.textContent = 'Thought for 4s';
    const siblingCard = new MockElement('div');
    collapsedSiblingHost.appendChild(collapsedBtn);
    collapsedSiblingHost.appendChild(siblingCard);
    bodyEl.appendChild(collapsedSiblingHost);

    let fullScanQueries = 0;
    let rowBoxQsaCalls = 0;
    let addedChildQsaCalls = 0;
    const origDocQsa = docStub.querySelectorAll;
    const origRowBoxQsa = rowBox.querySelectorAll.bind(rowBox);
    rowBox.querySelectorAll = (sel) => {
      rowBoxQsaCalls++;
      return origRowBoxQsa(sel);
    };
    const origWorkbenchQsa = workbench.querySelectorAll.bind(workbench);
    workbench.querySelectorAll = (sel) => {
      qsaCountOnNoise++;
      return origWorkbenchQsa(sel);
    };
    docStub.querySelectorAll = (sel) => {
      if (sel === 'button[aria-expanded="true"]') fullScanQueries++;
      return origDocQsa(sel);
    };

    try {
      // 1) 50 条工作台 style 变更不得触发任何 querySelectorAll 或全页扫描
      const styleRecords = Array.from({ length: 50 }, (_, i) => ({
        type: 'attributes',
        attributeName: 'style',
        target: rowChildren[i % rowChildren.length],
      }));
      observerInstance.cb(styleRecords);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(qsaCountOnNoise, 0, '工作台 style 噪声绝不可穿透触发工作台子树 querySelectorAll');
      assert.equal(rowBoxQsaCalls, 0, '无活跃思考块时 style 噪声应 O(1) 早退，不得扫父容器');
      assert.equal(fullScanQueries, 0, '工作台 style 噪声绝不可触发全页扫描');

      // 2) 折叠思考块旁的 childList 变更不得误判为已展开思考块触发全页扫描
      const toolDelta = new MockElement('span');
      siblingCard.appendChild(toolDelta);
      observerInstance.cb([{ type: 'childList', target: siblingCard, addedNodes: [toolDelta], removedNodes: [] }]);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fullScanQueries, 0, '折叠态 thinking-collapsible-trigger 不得触发全页 button[aria-expanded="true"] 扫描');

      // 3) 同父级下 15 条并发 childList 变更必须批内去重（rowBox 至多扫描 1 次，且已挂在 target 下的 added 子节点不重复 querySelectorAll）
      rowBoxQsaCalls = 0;
      const batchChildRecords = rowChildren.map((ch) => {
        const leaf = new MockElement('span');
        const origLeafQsa = leaf.querySelectorAll.bind(leaf);
        leaf.querySelectorAll = (sel) => {
          addedChildQsaCalls++;
          return origLeafQsa(sel);
        };
        ch.appendChild(leaf);
        return { type: 'childList', target: ch, addedNodes: [leaf], removedNodes: [] };
      });
      observerInstance.cb(batchChildRecords);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(rowBoxQsaCalls <= 1, `批内共享父容器 rowBox 最多扫描 1 次（实测 ${rowBoxQsaCalls}）`);
      assert.equal(addedChildQsaCalls, 0, '非根容器下已挂载的 added 子节点不得在 depth=0 扫描后重复 querySelectorAll');
      assert.equal(qsaCountOnNoise, 0, 'isPageRootOrTurnList 必须在 .part / .monaco-workbench 截断，不得上爬扫描工作台');

      // 4) 当 __kupaRuntime.isOwnNode 存在时直接采用其结果，不再对非插件节点二次调用 target.closest
      let runtimeOwnCalls = 0;
      let fallbackClosestCalls = 0;
      const probeNode = new MockElement('div');
      const origProbeClosest = probeNode.closest.bind(probeNode);
      probeNode.closest = (sel) => {
        if (sel.includes('data-kupa-own')) fallbackClosestCalls++;
        return origProbeClosest(sel);
      };
      bodyEl.appendChild(probeNode);
      const prevRuntime = sandbox.__kupaRuntime;
      sandbox.__kupaRuntime = {
        isOwnNode: () => {
          runtimeOwnCalls++;
          return false;
        },
      };
      try {
        observerInstance.cb([{ type: 'childList', target: probeNode, addedNodes: [], removedNodes: [] }]);
      } finally {
        sandbox.__kupaRuntime = prevRuntime;
        probeNode.remove();
      }
      assert.ok(runtimeOwnCalls >= 1, '应优先调用 __kupaRuntime.isOwnNode');
      assert.equal(fallbackClosestCalls, 0, '当 __kupaRuntime.isOwnNode 返回 false 时不得再回落执行第二次全祖先 closest()');
    } finally {
      docStub.querySelectorAll = origDocQsa;
      workbench.remove();
      collapsedSiblingHost.remove();
    }
  }

  // 验证 3.18（P1）：流式回显有界重试上限，杜绝 120–150ms 死循环 RPC 风暴
  {
    const echoP0 = Object.assign(new MockElement('p'), {
      textContent: 'Inspecting AuthTokenProvider and SessionManager initialization cleanly.',
    });
    const echoP1 = Object.assign(new MockElement('p'), {
      textContent: 'Still streaming tail text while settled paragraph echoes back.',
    });
    const callsBeforeEcho = googleTranslateCalls;
    forceEchoMode = true;
    const pEcho = createThoughtBlock({
      expanded: true,
      triggerText: 'Thinking...',
      blocks: [echoP0, echoP1],
    });
    observerInstance.cb([{ type: 'childList', target: pEcho.wrap }]);
    await new Promise((r) => setTimeout(r, 260));
    forceEchoMode = false;
    const totalEchoCalls = googleTranslateCalls - callsBeforeEcho;
    assert.ok(
      totalEchoCalls >= 1 && totalEchoCalls <= 2,
      `流式回显重试必须有界停止（上限 2 次），严禁无限循环（实测 ${totalEchoCalls} 次）`
    );

    pEcho.btn.setAttribute('aria-expanded', 'false');
    pEcho.wrap.removeChild(pEcho.scrollDiv);
    observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pEcho.btn }]);
    await new Promise((r) => setTimeout(r, 40));
  }

  // 验证 3.19（P1）：局部 characterData 监听按块解绑（unobserveThoughtTarget）、纯中文不挂监听、关开关释放全部监听
  {
    const observedList = [];
    const unobservedList = [];
    let resetCalls = 0;
    const origHost = sandbox.__kupaDesktopHost;
    sandbox.__kupaDesktopHost = {
      ...origHost,
      observeThoughtTarget: (t) => {
        observedList.push(t);
        return origHost.observeThoughtTarget?.(t);
      },
      unobserveThoughtTarget: (t) => {
        unobservedList.push(t);
        return origHost.unobserveThoughtTarget?.(t);
      },
      resetThoughtTargets: () => {
        resetCalls++;
        return origHost.resetThoughtTargets?.();
      },
    };
    try {
      // 1) 纯中文思考块不挂载局部 characterData 监听
      const pZhOnly = createThoughtBlock({
        expanded: true,
        triggerText: '正在思考...',
        blocks: [Object.assign(new MockElement('p'), { textContent: '当前纯中文思考流式内容不需要触发英文翻译监听。' })],
      });
      observerInstance.cb([{ type: 'childList', target: pZhOnly.wrap }]);
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(observedList.includes(pZhOnly.wrap), false, '纯中文思考块不得挂载局部 characterData 监听');
      pZhOnly.wrap.remove();

      // 2) 同时展开块 A 与块 B -> 仅收起块 B 时必须立即对其调 unobserveThoughtTarget（即便块 A 仍展开！）
      const pObsA = createThoughtBlock({
        expanded: true,
        triggerText: 'Thought for 3s',
        blocks: [Object.assign(new MockElement('p'), { textContent: 'Observer lifecycle test panel alpha remains open.' })],
      });
      const pObsB = createThoughtBlock({
        expanded: true,
        triggerText: 'Thought for 4s',
        blocks: [Object.assign(new MockElement('p'), { textContent: 'Observer lifecycle test panel beta will collapse.' })],
      });
      observerInstance.cb([
        { type: 'childList', target: pObsA.wrap },
        { type: 'childList', target: pObsB.wrap },
      ]);
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(observedList.includes(pObsA.wrap) && observedList.includes(pObsB.wrap), '两个活跃英文块均应挂局部观测');

      pObsB.btn.setAttribute('aria-expanded', 'false');
      pObsB.wrap.removeChild(pObsB.scrollDiv);
      observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pObsB.btn }]);
      await new Promise((r) => setTimeout(r, 90));
      assert.ok(
        unobservedList.includes(pObsB.wrap),
        '当块 A 仍展开时收起块 B 必须立即调用 unobserveThoughtTarget(panelB) 释放局部观测，不得等全清空'
      );

      // 3) 关闭自动翻译总开关时，仍连接的块 A 也必须释放局部监听
      autoTranslateSetting = false;
      await sandbox.__kupaDesktopHost.reloadState({ force: true });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        unobservedList.includes(pObsA.wrap) || resetCalls > 0,
        '关闭思考译中总开关时必须立即解绑所有剩余活跃思考块的局部监听'
      );

      pObsA.wrap.remove();
      pObsB.wrap.remove();
      autoTranslateSetting = true;
      await sandbox.__kupaDesktopHost.reloadState({ force: true });
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      sandbox.__kupaDesktopHost = origHost;
    }
  }

  // 验证 3.20（P1）：renderThoughtOverlay 读写分离（scrollTop===0 零写后回读、clientHeight 短路 getBoundingClientRect、__kdSegKey 不写 DOM 属性）
  {
    const pReflow = createThoughtBlock({
      expanded: true,
      triggerText: 'Thought for 5s',
      blocks: [
        Object.assign(new MockElement('p'), {
          textContent: 'Reflow audit test verifies zero redundant layout reads after DOM writes.',
        }),
      ],
    });
    let rectCalls = 0;
    let scrollTopWrites = 0;
    let scrollTopReads = 0;
    let _stVal = 0;
    pReflow.scrollDiv.clientHeight = 140;
    pReflow.scrollDiv.getBoundingClientRect = () => {
      rectCalls++;
      return { width: 400, height: 140, top: 0, left: 0, right: 400, bottom: 140 };
    };
    Object.defineProperty(pReflow.scrollDiv, 'scrollTop', {
      get: () => {
        scrollTopReads++;
        return _stVal;
      },
      set: (v) => {
        scrollTopWrites++;
        _stVal = v;
      },
      configurable: true,
    });
    observerInstance.cb([{ type: 'childList', target: pReflow.wrap }]);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(rectCalls, 0, 'clientHeight > 0 时应直接短路，不调用 getBoundingClientRect()');
    assert.equal(scrollTopWrites, 0, '未滚动思考块（scrollTop === 0）不得写回 scrollTop 触发同步回流');
    const rfBody = pReflow.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(rfBody && rfBody.children[0] && typeof rfBody.children[0].__kdSegKey === 'string', '应使用内存属性 __kdSegKey 缓存段签名');
    assert.equal(rfBody.children[0].dataset?.kdSegKey, undefined, '不得把大段源码/译文全文写入 DOM 属性 dataset.kdSegKey');
    pReflow.btn.setAttribute('aria-expanded', 'false');
    pReflow.wrap.removeChild(pReflow.scrollDiv);
    observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pReflow.btn }]);
    await new Promise((r) => setTimeout(r, 40));
  }

  // 验证 3.21：免费翻译通道异常时控制胶囊进入错误重试态，点击重试后成功译出
  {
    forceFailBridgeOnce = true;
    const pFail = createThoughtBlock({
      expanded: true,
      triggerText: 'Thought for 6s',
      blocks: [
        Object.assign(new MockElement('p'), {
          textContent: 'Bridge error recovery paragraph verifies retry button restores translation cleanly.',
        }),
      ],
    });
    observerInstance.cb([{ type: 'childList', target: pFail.wrap }]);
    await new Promise((r) => setTimeout(r, 120));
    const failCtrl = pFail.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
    assert.ok(failCtrl && failCtrl.textContent.includes('重试'), '通道出错后控制胶囊应停留在错误重试态');
    const retryBtn = failCtrl.querySelectorAll('[data-kd-th-act="retry"]')[0];
    assert.ok(retryBtn, '错误态胶囊应渲染可点击的 retry 按钮');
    failCtrl.dispatchEvent({ type: 'click', target: retryBtn });
    await new Promise((r) => setTimeout(r, 120));
    const retryBody = pFail.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(retryBody && retryBody.children[0]?.textContent.includes('免费中文译:'), '点击重试后应成功译出中文');
    pFail.wrap.remove();
  }

  // 验证 3.22：免费在线触发 HTTP 429 限流时展示「免费限流(429)」与「切小模型」按钮，点击一键切至本地离线小模型并立即重译
  {
    translateEngineSetting = 'google';
    localMtReadyMock = true;
    forceFailBridgeOnce = true;
    forceFailBridgeErr = '免费在线翻译触发限流 (HTTP 429)，建议切至本地离线小模型';
    const p429 = createThoughtBlock({
      expanded: true,
      triggerText: 'Thought for 5s',
      blocks: [
        Object.assign(new MockElement('p'), {
          textContent: 'Rate limit fallback paragraph tests one-click switch to built-in local small model.',
        }),
      ],
    });
    observerInstance.cb([{ type: 'childList', target: p429.wrap }]);
    await new Promise((r) => setTimeout(r, 120));
    const rlCtrl = p429.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
    assert.ok(rlCtrl && rlCtrl.textContent.includes('免费限流(429)'), '429 限流态胶囊应清晰提示免费限流(429)');
    const switchBtn = rlCtrl.querySelectorAll('[data-kd-th-act="switch-local"]')[0];
    assert.ok(switchBtn && switchBtn.textContent.includes('切小模型'), '免费通道 429 时应提供一键「切小模型」引导按钮');
    rlCtrl.dispatchEvent({ type: 'click', target: switchBtn });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(translateEngineSetting, 'local', '点击「切小模型」应将 translateEngine 切换为 local');
    const localBody = p429.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(localBody && localBody.children[0]?.textContent.includes('小模型译:'), '切换小模型后应立即自动重译');
    p429.wrap.remove();
  }

  for (const t of timers) clearTimeout(t);
  console.log('Part 3 (renderer-widget.js 按需展开自动译中沙箱) 全部断言通过 ✓');
  console.log('\nALL THOUGHT TRANSLATION TESTS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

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
  // Part 1: lib/cn-core.cjs autoTranslateThinking 与引擎/自选模型/触发时机测试
  // =========================================================================
  const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));
  const stDefault = cnCore.readState(tmpCnDir);
  assert.equal(stDefault.autoTranslateThinking, true, 'autoTranslateThinking 默认应为 true');
  assert.equal(stDefault.thoughtTranslateEngine, 'google', 'thoughtTranslateEngine 默认应为 google（免费翻译通道）');
  assert.equal(stDefault.thoughtTranslateModel, 'fast', 'thoughtTranslateModel 默认应为 fast');
  assert.equal(stDefault.thoughtTranslateModelId, 'auto', 'thoughtTranslateModelId 默认应为 auto');
  assert.equal(stDefault.thoughtTranslateTrigger, 'auto-expanded', 'thoughtTranslateTrigger 默认应为 auto-expanded');

  const afterCustom = cnCore.updateSettings(
    {
      autoTranslateThinking: false,
      thoughtTranslateEngine: 'model',
      thoughtTranslateModelId: 'MODEL_PLACEHOLDER_M403',
      thoughtTranslateTrigger: 'auto-expanded',
    },
    { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }
  );
  assert.equal(afterCustom.state.autoTranslateThinking, false);
  assert.equal(afterCustom.state.thoughtTranslateEngine, 'model');
  assert.equal(afterCustom.state.thoughtTranslateModelId, 'MODEL_PLACEHOLDER_M403');
  assert.equal(afterCustom.state.thoughtTranslateModel, 'fast');
  assert.equal(afterCustom.state.thoughtTranslateTrigger, 'auto-expanded');

  const afterCurrent = cnCore.updateSettings(
    { thoughtTranslateModelId: 'current' },
    { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }
  );
  assert.equal(afterCurrent.state.thoughtTranslateModelId, 'current');
  assert.equal(afterCurrent.state.thoughtTranslateModel, 'current');

  assert.throws(
    () => cnCore.updateSettings({ thoughtTranslateEngine: 'invalid-eng' }, { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }),
    /无效的思考翻译引擎/
  );
  assert.throws(
    () => cnCore.updateSettings({ thoughtTranslateModelId: 'bad-model-id' }, { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }),
    /无效的思考翻译模型/
  );
  assert.throws(
    () => cnCore.updateSettings({ thoughtTranslateTrigger: 'bad-trigger' }, { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }),
    /无效的思考翻译触发时机/
  );

  const afterEnable = cnCore.updateSettings(
    {
      autoTranslateThinking: true,
      thoughtTranslateEngine: 'google',
      thoughtTranslateModelId: 'auto',
      thoughtTranslateTrigger: 'manual-expand',
    },
    { dataDir: tmpCnDir, manualDir: 'C:/nonexistent-antigravity-dir' }
  );
  assert.equal(afterEnable.state.autoTranslateThinking, true);
  assert.equal(afterEnable.state.thoughtTranslateEngine, 'google');
  assert.equal(afterEnable.state.thoughtTranslateModelId, 'auto');
  assert.equal(afterEnable.state.thoughtTranslateTrigger, 'manual-expand');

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
  console.log('Part 1 (cn-core.cjs 思考翻译与方案1规则迁移) 通过 ✓');

  // =========================================================================
  // Part 2: desktop/main-host.cjs translateBatchToZhCN 批量翻译 + 缓存 + 降级 + 真实探针
  // =========================================================================
  const mainHost = require(path.join(PLUGIN_ROOT, 'desktop/main-host.cjs'));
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

  // 2.2 真实请求一次 translate.googleapis.com（验证截图风格英文与 __KDC0__ 占位符保真）
  mainHost.clearThoughtTranslateCache();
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

  // 2.3 内置极速模型选型 + 自选模型 + 并发小包 + 围栏剥离 + 备选顺延链 + 列表导出
  mainHost.clearThoughtModelCache();
  const mockConfigs = [
    { label: 'Orchestrator (Neon)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M537' } },
    { label: 'Gemini 2.5 Flash Image', modelOrAlias: { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_IMAGE_PREVIEW' } },
    { label: 'Claude Opus 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M400' } },
    { label: 'Claude Sonnet 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M403' } },
    { label: 'GPT-OSS 120B (Medium)', modelOrAlias: { model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM' } },
    { label: 'Gemini 3.8 Flash (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M320' } },
  ];
  const pickedAuto = mainHost.pickPreferredTranslationModel(mockConfigs, {
    modelId: 'auto',
    currentModel: 'MODEL_PLACEHOLDER_M400',
  });
  assert.equal(pickedAuto.model, 'MODEL_GOOGLE_GEMINI_2_5_FLASH', 'auto 策略应首选极速无思考版 Gemini 2.5 Flash');
  const pickedCustom = mainHost.pickPreferredTranslationModel(mockConfigs, {
    modelId: 'MODEL_PLACEHOLDER_M403',
    currentModel: 'MODEL_PLACEHOLDER_M400',
  });
  assert.equal(pickedCustom.model, 'MODEL_PLACEHOLDER_M403', '指定具体 modelId 时必须精准命中该模型');
  const pickedCurrent = mainHost.pickPreferredTranslationModel(mockConfigs, {
    modelId: 'current',
    currentModel: 'MODEL_PLACEHOLDER_M400',
  });
  assert.equal(pickedCurrent.model, 'MODEL_PLACEHOLDER_M400', 'current 策略应跟随当前对话模型');

  // languageServer 未就绪时应抛出 ls_unavailable 便于前端无缝同源兜底
  await assert.rejects(
    () => mainHost.translateBatchViaModel(['Hello'], { languageServer: null }),
    (err) => err && err.code === 'ls_unavailable'
  );

  let modelRpcCalls = 0;
  let rejectFlash25 = false;
  let breakModelDelimiter = false;
  const mockLsRpcFn = async (method, body) => {
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: mockConfigs } } };
    }
    if (method === 'GetModelResponse') {
      modelRpcCalls++;
      if (rejectFlash25 && body.model === 'MODEL_GOOGLE_GEMINI_2_5_FLASH') {
        throw Object.assign(new Error('invalid model'), { status: 400 });
      }
      const sepPos = String(body.prompt || '').indexOf('：\n');
      const srcText = sepPos >= 0 ? body.prompt.slice(sepPos + 2) : body.prompt;
      if (breakModelDelimiter && srcText.includes('[[KDP_1]]')) {
        return { response: '没有分隔符的模型结果' };
      }
      const translated = srcText
        .split(/(\s*\[\[\s*KDP_\d+\s*\]\]\s*)/g)
        .map((part) => (/^\s*\[\[\s*KDP_\d+\s*\]\]\s*$/.test(part) ? part : `模型译(${body.model || 'auto'}):${part}`))
        .join('');
      return { response: `\`\`\`markdown\n${translated}\n\`\`\`` };
    }
    throw new Error(`unexpected rpc ${method}`);
  };

  // 验证 listAvailableTranslationModels：含内置极速模型与去重过滤后的账号模型
  const listed = await mainHost.listAvailableTranslationModels({ lsRpcFn: mockLsRpcFn });
  assert.ok(listed.models.some((m) => m.id === 'MODEL_GOOGLE_GEMINI_2_5_FLASH'));
  assert.ok(listed.models.some((m) => m.id === 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE'));
  assert.ok(listed.models.some((m) => m.id === 'MODEL_PLACEHOLDER_M403'));
  assert.equal(listed.models.some((m) => m.id === 'MODEL_PLACEHOLDER_M537'), false, '应过滤 Orchestrator');
  assert.equal(listed.models.some((m) => m.id === 'MODEL_GOOGLE_GEMINI_2_5_FLASH_IMAGE_PREVIEW'), false, '应过滤 Image 模型');

  // 验证 3 段输入前两段独立 + 第 3 段并发执行（共 3 次 RPC）
  const mBatch = await mainHost.translateBatchViaModel(['First __KDC0__ seg', 'Second seg', 'Third seg'], { lsRpcFn: mockLsRpcFn });
  assert.deepEqual(mBatch.translations, [
    '模型译(MODEL_GOOGLE_GEMINI_2_5_FLASH):First __KDC0__ seg',
    '模型译(MODEL_GOOGLE_GEMINI_2_5_FLASH):Second seg',
    '模型译(MODEL_GOOGLE_GEMINI_2_5_FLASH):Third seg',
  ]);
  assert.equal(mBatch.model, 'MODEL_GOOGLE_GEMINI_2_5_FLASH');
  assert.equal(mBatch.fetchedCount, 3);
  assert.equal(modelRpcCalls, 3, '前两段各自独立抢跑 + 第 3 段并发，共 3 个小包执行');

  // 缓存命中验证
  const mCached = await mainHost.translateBatchViaModel(['First __KDC0__ seg', 'Second seg', 'Third seg'], { lsRpcFn: mockLsRpcFn });
  assert.equal(mCached.cachedCount, 3);
  assert.equal(mCached.fetchedCount, 0);
  assert.equal(modelRpcCalls, 3, '命中模型缓存后应为 0 次新增 RPC');

  // 指定自选模型时按新模型重译（不串用 2.5 Flash 缓存）
  const callsBeforeCustom = modelRpcCalls;
  const mCustom = await mainHost.translateBatchViaModel(['First __KDC0__ seg'], {
    lsRpcFn: mockLsRpcFn,
    modelId: 'MODEL_PLACEHOLDER_M403',
  });
  assert.deepEqual(mCustom.translations, ['模型译(MODEL_PLACEHOLDER_M403):First __KDC0__ seg']);
  assert.equal(modelRpcCalls - callsBeforeCustom, 1);

  // 分隔符破坏逐条兜底 + 2.5 Flash 被拒时顺延切换 2.5 Flash Lite
  mainHost.clearThoughtModelCache();
  rejectFlash25 = true;
  breakModelDelimiter = true;
  const callsBeforeFallback = modelRpcCalls;
  const mFallback = await mainHost.translateBatchViaModel(['Solo first', 'Part A', 'Part B'], {
    lsRpcFn: mockLsRpcFn,
    currentModel: 'MODEL_PLACEHOLDER_M400',
  });
  assert.deepEqual(mFallback.translations, [
    '模型译(MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE):Solo first',
    '模型译(MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE):Part A',
    '模型译(MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE):Part B',
  ]);
  assert.equal(mFallback.model, 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE');
  assert.ok(modelRpcCalls - callsBeforeFallback >= 5);
  rejectFlash25 = false;
  breakModelDelimiter = false;
  console.log('Part 2 (main-host.cjs 免费翻译 + 内置极速模型并发分包 + 真实探针) 通过 ✓');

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
        if (p === '.relative') return this.classList.contains('relative');
        if (p === 'button') return this.tagName === 'BUTTON';
        if (p === 'aside') return this.tagName === 'ASIDE';
        if (p === 'button[aria-expanded="true"]') return this.tagName === 'BUTTON' && this.getAttribute('aria-expanded') === 'true';
        if (p.startsWith('.')) return this.classList.contains(p.slice(1));
        const attrMatch = p.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
        if (attrMatch) {
          const val = this.getAttribute(attrMatch[1]);
          return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
        }
        if (p.startsWith('#')) {
          return this.getAttribute('id') === p.slice(1);
        }
        return false;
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
  let thoughtEngineSetting = 'model';
  let thoughtModelSetting = 'fast';
  let thoughtModelIdSetting = 'auto';
  let thoughtTriggerSetting = 'manual-expand';
  let enableMainModelIpc = false;
  let force415Once = false;
  let googleTranslateCalls = 0;
  let mainModelTranslateCalls = 0;
  let sameOriginModelCalls = 0;
  let capturedLsAuthToken = '';
  let lastRpcContentType = '';
  let holdTranslateMode = false; // false | 'queue'
  const rpcQueue = [];
  const requestedModelsHistory = [];
  const requestedTextsHistory = [];
  let rafCount = 0;

  function createDeferred() {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  }

  function encodeGrpcWebJsonFrame(obj) {
    const encoded = new TextEncoder().encode(JSON.stringify(obj));
    const out = new Uint8Array(5 + encoded.byteLength);
    const view = new DataView(out.buffer);
    view.setUint8(0, 0);
    view.setUint32(1, encoded.byteLength, false);
    out.set(encoded, 5);
    return out;
  }

  function decodeGrpcWebJsonFrame(bytes) {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return JSON.parse(new TextDecoder('utf-8').decode(buf.subarray(5)));
  }

  const localStoreMap = new Map();
  const timers = [];
  const sandbox = {
    URL, Promise, Set, Map, WeakMap, WeakSet, Date, Math, JSON, Object, Array, String, Number, Boolean, Error, RegExp,
    Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, URLSearchParams,
    WebSocket: class {
      constructor(url) { this.url = url; this.readyState = 1; }
      send() {}
    },
    MutationObserver: MockMutationObserver,
    document: docStub,
    location: { pathname: '/', origin: 'http://127.0.0.1:43210' },
    localStorage: {
      getItem: (k) => (localStoreMap.has(k) ? localStoreMap.get(k) : null),
      setItem: (k, v) => localStoreMap.set(k, String(v)),
      removeItem: (k) => localStoreMap.delete(k),
    },
    __APP_CONFIG__: { csrfToken: 'app-cfg-csrf-999' },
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
  sandbox.WebSocket.OPEN = 1;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.fetch = async (url, init = {}) => {
    const u = String(url);
    const hdrToken = init.headers?.['x-codeium-csrf-token'] || init.headers?.['X-Codeium-Csrf-Token'] || '';
    const ct = init.headers?.['Content-Type'] || init.headers?.['content-type'] || '';
    if (u.includes('GetUserStatus')) {
      assert.equal(hdrToken, 'app-cfg-csrf-999', '未发消息时同源 GetUserStatus 必须直接读取 __APP_CONFIG__.csrfToken');
      assert.equal(ct, 'application/json', '同源 RPC 应优先发送 Connect JSON');
      const payload = {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              { label: 'Orchestrator (Neon)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M537' } },
              { label: 'Claude Opus 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M400' } },
              { label: 'Claude Sonnet 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M403' } },
              { label: 'GPT-OSS 120B (Medium)', modelOrAlias: { model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM' } },
              { label: 'Gemini 3.8 Flash (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M320' } },
            ],
          },
        },
      };
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : '') },
        text: async () => JSON.stringify(payload),
      };
    }
    if (u.includes('GetModelResponse')) {
      if (force415Once && ct === 'application/json') {
        force415Once = false;
        return {
          ok: false,
          status: 415,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ message: 'unsupported media type' }),
        };
      }
      sameOriginModelCalls++;
      capturedLsAuthToken = hdrToken;
      lastRpcContentType = ct;
      assert.equal(hdrToken, 'app-cfg-csrf-999', '同源 GetModelResponse 必须携带 __APP_CONFIG__.csrfToken');
      const reqBody = init.body instanceof Uint8Array ? decodeGrpcWebJsonFrame(init.body) : JSON.parse(String(init.body || '{}'));
      requestedModelsHistory.push(reqBody.model || '');
      const sepIdx = String(reqBody.prompt || '').indexOf('：\n');
      const rawText = sepIdx >= 0 ? reqBody.prompt.slice(sepIdx + 2) : reqBody.prompt;
      requestedTextsHistory.push(rawText);
      const outText = rawText
        .split(/(\s*\[\[\s*KDP_\d+\s*\]\]\s*)/g)
        .map((part) => (/^\s*\[\[\s*KDP_\d+\s*\]\]\s*$/.test(part) ? part : `模型中文译(${reqBody.model}):${part}`))
        .join('');
      const isGrpc = ct === 'application/grpc-web+json';
      const frame = encodeGrpcWebJsonFrame({ response: outText });
      const respond = () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? (isGrpc ? 'application/grpc-web+json' : 'application/json') : '') },
        arrayBuffer: async () => frame.buffer,
        text: async () => JSON.stringify({ response: outText }),
      });
      if (holdTranslateMode === 'queue') {
        const d = createDeferred();
        rpcQueue.push({ src: rawText, model: reqBody.model, resolve: () => d.resolve(respond()) });
        return await d.promise;
      }
      return respond();
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };
  sandbox.__kupadeskDesktopBridge = {
    invoke: async (action, payload) => {
      if (action === 'state') {
        return {
          ok: true,
          data: {
            conversationId: null,
            isStaging: true,
            global: { presets: [], defaults: {}, cloud: {} },
            conversation: { enabled: false, channel: 'system-instruction', selectedCloudIds: [], selectedPresetIds: [] },
            cloud: { activated: false, prompts: [] },
            cnToolkit: {
              state: {
                autoTranslateThinking: autoTranslateSetting,
                thoughtTranslateEngine: thoughtEngineSetting,
                thoughtTranslateModel: thoughtModelSetting,
                thoughtTranslateModelId: thoughtModelIdSetting,
                thoughtTranslateTrigger: thoughtTriggerSetting,
              },
            },
            preview: { status: 'disabled', hasContent: false, byteLength: 0 },
            etag: `etag-${autoTranslateSetting}-${thoughtEngineSetting}-${thoughtModelIdSetting}-${thoughtTriggerSetting}`,
          },
        };
      }
      if (action === 'cn.settings') {
        if (payload?.thoughtTranslateEngine) thoughtEngineSetting = payload.thoughtTranslateEngine;
        if (payload?.thoughtTranslateModelId) thoughtModelIdSetting = payload.thoughtTranslateModelId;
        if (payload?.thoughtTranslateTrigger) thoughtTriggerSetting = payload.thoughtTranslateTrigger;
        return { ok: true, data: {} };
      }
      if (action === 'thought.translateModel') {
        if (!enableMainModelIpc) {
          return { ok: false, error: '未知操作: thought.translateModel', code: 'unknown_action' };
        }
        mainModelTranslateCalls++;
        const list = (payload?.texts || []).map((t) => `主进程模型译:${t}`);
        return {
          ok: true,
          data: { translations: list, engine: 'model', model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', modelLabel: 'Gemini 2.5 Flash (极速)' },
        };
      }
      if (action === 'thought.translate') {
        googleTranslateCalls++;
        const list = (payload?.texts || []).map((t) => `免费网页译:${t}`);
        return { ok: true, data: { translations: list, cachedCount: 0, fetchedCount: list.length } };
      }
      return { ok: true, data: {} };
    },
  };

  const lsRpcCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-ls-rpc.js'), 'utf8');
  const widgetCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-widget.js'), 'utf8');
  const thoughtCode = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-thought-translate.js'), 'utf8');
  // 在加载前打开队列拦截，真实模拟页面初始渲染即「自动展开」的场景
  holdTranslateMode = 'queue';
  const vmCtx = vm.createContext(sandbox);
  vm.runInContext(lsRpcCode, vmCtx, { filename: 'renderer-ls-rpc.js' });
  vm.runInContext(widgetCode, vmCtx, { filename: 'renderer-widget.js' });
  vm.runInContext(thoughtCode, vmCtx, { filename: 'renderer-thought-translate.js' });

  // 注意：此处刻意不预先调用 sandbox.fetch，也不点击思考块，真实模拟 Ctrl + R 后未点任何按钮的自动展开场景！
  await new Promise((r) => setTimeout(r, 90));

  // 验证 3.1：任何展开态思考块（含未手动点开的自动展开）必须立刻开译；折叠块与纯中文块 0 次请求
  assert.equal(sameOriginModelCalls, 2, '自动展开的 2 段英文思考块（即使服务端残留 manual-expand）也应无需点击立刻发起 2 路并发翻译');
  assert.equal(googleTranslateCalls, 0, '内置模型模式下绝不得静默降级请求免费 Google 翻译');
  assert.equal(pCollapsed.scrollDiv, null);
  assert.equal(pCollapsed.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false, '未展开思考块不得挂载翻译胶囊或发请求');
  assert.equal(pChinese.scrollDiv.children.length, 1);
  assert.equal(pChinese.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);
  const origInner = pEnglish.scrollDiv.children[0];
  let ctrlEl = pEnglish.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  assert.ok(ctrlEl, '自动展开的英文思考块应在右上角挂载胶囊');
  const modelMenuBtn = ctrlEl.querySelectorAll('[data-kd-th-act="model-menu"]')[0];
  assert.ok(modelMenuBtn && modelMenuBtn.textContent.includes('2.5 Flash'), '右上角应展示紧凑模型选择按钮 2.5 Flash ▾');

  // 验证 3.2：首段抢跑 + 4路并发逐段流水回填（第 1 段先返回 -> 第 1 段立刻翻面中文、第 2 段原地淡色占位、0 弹跳）
  assert.equal(requestedModelsHistory[0], 'MODEL_GOOGLE_GEMINI_2_5_FLASH', '默认应使用极速 Gemini 2.5 Flash');
  assert.equal(pEnglish.scrollDiv.children.length, 1, '首段到达前不得提前向 scrollDiv 插入节点');
  assert.ok(ctrlEl.textContent.includes('翻译中…'));

  // 仅放行第 1 个并发包（首段），第 2 段仍在翻译中！
  const firstRpc = rpcQueue.find((r) => r.src.includes('approaching') || r.src.includes('approach'));
  assert.ok(firstRpc);
  firstRpc.resolve();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(pEnglish.scrollDiv.children.length, 2, '首段到达瞬间应立即原位挂载译文容器');
  const transWrap = pEnglish.scrollDiv.children[1];
  const bodyElNode = transWrap.children.find((c) => c.classList.contains('kd-thought-body'));
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), true, '首段译出后原文容器即刻隐藏，实现原位覆盖');
  assert.equal(bodyElNode.children.length, 3, '2 段英文 + 1 pre 应原地稳定渲染全部 3 个节点（第 2 段占位）');
  assert.equal(bodyElNode.children[0].classList.contains('kd-th-pending'), false, '第 1 段应立刻显示亮色中文');
  assert.ok(bodyElNode.children[0].textContent.includes('模型中文译(MODEL_GOOGLE_GEMINI_2_5_FLASH):'));
  assert.equal(bodyElNode.children[1].classList.contains('kd-th-pending'), true, '未返回的第 2 段应在原地以淡色 .kd-th-pending 占位');
  assert.equal(pEnglish.scrollDiv.scrollTop, 64, '流水渲染必须保持 scrollTop');
  assert.equal(transWrap.style.minHeight, '180px');

  const pNode0 = bodyElNode.children[0];
  const pNode2 = bodyElNode.children[2];

  // 放行第 2 个并发包
  holdTranslateMode = false;
  for (const item of rpcQueue) if (item !== firstRpc) item.resolve();
  rpcQueue.length = 0;
  await new Promise((r) => setTimeout(r, 35));

  assert.equal(bodyElNode.children[0], pNode0, '次段到达时第 1 段 DOM 节点引用必须保持 === 不变');
  assert.equal(bodyElNode.children[2], pNode2, '次段到达时 pre 节点引用必须保持 === 不变');
  assert.equal(bodyElNode.children[1].classList.contains('kd-th-pending'), false, '次段译文到达后原地去掉 pending 类转为亮色中文');
  assert.ok(transWrap.innerHTML.includes('<code class="kd-th-code">Frida</code>'));
  assert.ok(transWrap.innerHTML.includes('<pre class="kd-th-pre">const x = 1;</pre>'));
  assert.equal(ctrlEl.textContent.includes('翻译中…'), false);

  // 验证 3.3：增量追加段落 + 415 自动回退 gRPC-Web 帧解码
  const pNode1 = bodyElNode.children[1];
  holdTranslateMode = 'queue';
  force415Once = true;
  const enP3 = new MockElement('p');
  enP3.textContent = 'Here is a third paragraph streamed incrementally.';
  origInner.appendChild(enP3);
  observerInstance.cb([{ type: 'childList', target: origInner }]);
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(sameOriginModelCalls, 3, '单段增量 415 时自动回退 gRPC-Web 完成发起');
  assert.equal(lastRpcContentType, 'application/grpc-web+json');
  assert.equal(origInner.classList.contains('kd-thought-orig-hidden'), true);
  assert.equal(bodyElNode.children[0], pNode0);
  assert.equal(bodyElNode.children[1], pNode1);
  assert.equal(bodyElNode.children[2], pNode2);
  assert.equal(bodyElNode.children[3].classList.contains('kd-th-pending'), true, '增量在途第 3 段应以淡色 pending 原地占位');

  holdTranslateMode = false;
  while (rpcQueue.length) rpcQueue.shift().resolve();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(bodyElNode.children[3].classList.contains('kd-th-pending'), false);
  assert.ok(bodyElNode.children[3].textContent.includes('Here is a third paragraph streamed incrementally.'));

  // 验证 3.4：自动展开的流式思考定型段落实时译（不点按钮：Thinking... 下只译已定型第 1 段，跳过尾段；思考结束后自动补翻尾段）
  const sP1 = new MockElement('p');
  sP1.textContent = 'First settled paragraph in streaming thought process with enough English words.';
  const sP2 = new MockElement('p');
  sP2.textContent = 'Second currently typing tail paragraph that is still incomplete right now.';
  const callsBeforeStream = sameOriginModelCalls;
  const pStream = createThoughtBlock({ expanded: true, triggerText: 'Thinking...', blocks: [sP1, sP2] });
  observerInstance.cb([{ type: 'childList', target: pStream.wrap }]);
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(sameOriginModelCalls - callsBeforeStream, 1, '自动展开流式思考 320ms 后应无需点击自动翻译已定型第 1 段');
  assert.ok(requestedTextsHistory[requestedTextsHistory.length - 1].includes('First settled paragraph'));
  assert.equal(
    requestedTextsHistory[requestedTextsHistory.length - 1].includes('Second currently typing'),
    false,
    '流式进行中绝不能提前翻译还在吐字的最后一段，避免反复浪费 Token'
  );

  // 思考结束（Thinking... -> Thought for 8s）触发补翻尾段
  pStream.btn.textContent = 'Thought for 8s';
  observerInstance.cb([{ type: 'childList', target: pStream.wrap }]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sameOriginModelCalls - callsBeforeStream, 2, '思考结束后应自动补翻剩余的尾段');
  assert.ok(requestedTextsHistory[requestedTextsHistory.length - 1].includes('Second currently typing'));

  pStream.btn.setAttribute('aria-expanded', 'false');
  pStream.wrap.removeChild(pStream.scrollDiv);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pStream.btn }]);
  await new Promise((r) => setTimeout(r, 40));

  // 验证 3.5：点击胶囊模型按钮打开浮动菜单并切换为 Claude Sonnet 5.5 (Low) -> 缓存隔离立即重译
  const curModelBtn = ctrlEl.querySelectorAll('[data-kd-th-act="model-menu"]')[0];
  ctrlEl.dispatchEvent({ type: 'click', target: curModelBtn });
  const menuEl = bodyEl.querySelectorAll('[data-kd-thought-menu="1"]')[0];
  assert.ok(menuEl, '点击右上角模型按钮应弹出模型选择菜单');
  const m403Btn = menuEl.querySelectorAll('[data-kd-menu-model="MODEL_PLACEHOLDER_M403"]')[0];
  assert.ok(m403Btn, '菜单中应列出账号可用的 Claude Sonnet 5.5 (Low)');
  const callsBeforeSwitch = sameOriginModelCalls;
  menuEl.dispatchEvent({ type: 'click', target: m403Btn });
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(bodyEl.querySelectorAll('[data-kd-thought-menu="1"]').length, 0, '选完模型后菜单应自动关闭');
  assert.ok(sameOriginModelCalls > callsBeforeSwitch, '切换自选模型后不得命中 2.5 Flash 缓存，应立即按新模型重译');
  assert.equal(requestedModelsHistory[requestedModelsHistory.length - 1], 'MODEL_PLACEHOLDER_M403');
  assert.ok(transWrap.innerHTML.includes('模型中文译(MODEL_PLACEHOLDER_M403):'));
  assert.ok(ctrlEl.querySelectorAll('[data-kd-th-act="model-menu"]')[0].textContent.includes('Sonnet 5.5'), '胶囊模型按钮文字应更新为 Sonnet 5.5');
  assert.equal(JSON.parse(localStoreMap.get('kd_thought_prefs_v1')).modelId, 'MODEL_PLACEHOLDER_M403', '自选模型偏好应写入本地轻量缓存');

  // 切回自动极速以便后续验证
  const afterModelBtn = ctrlEl.querySelectorAll('[data-kd-th-act="model-menu"]')[0];
  ctrlEl.dispatchEvent({ type: 'click', target: afterModelBtn });
  const menuEl2 = bodyEl.querySelectorAll('[data-kd-thought-menu="1"]')[0];
  menuEl2.dispatchEvent({ type: 'click', target: menuEl2.querySelectorAll('[data-kd-menu-model="auto"]')[0] });
  await new Promise((r) => setTimeout(r, 60));

  // 验证 3.5b：自动展开后 4 路并发乱序返回时必须通过有序滑动窗口严格按从上往下顺序提交渲染
  const oP0 = Object.assign(new MockElement('p'), { textContent: 'Order check paragraph zero explains initial configuration details.' });
  const oP1 = Object.assign(new MockElement('p'), { textContent: 'Order check paragraph one analyzes subsequent validation strategy.' });
  const oP2 = Object.assign(new MockElement('p'), { textContent: 'Order check paragraph two discusses multi-step batching protocol.' });
  const oP3 = Object.assign(new MockElement('p'), { textContent: 'Order check paragraph three concludes with final verification notes.' });
  rpcQueue.length = 0;
  holdTranslateMode = 'queue';
  const pOrdered = createThoughtBlock({ expanded: true, triggerText: 'Thought for 9s', blocks: [oP0, oP1, oP2, oP3] });
  observerInstance.cb([{ type: 'childList', target: pOrdered.wrap }]);
  await new Promise((r) => setTimeout(r, 80));

  const oCtrl = pOrdered.wrap.children.find((c) => c.getAttribute('data-kd-thought-ctrl') === '1');
  assert.ok(oCtrl, '四段英文块自动展开后应立即挂载右上角胶囊并开译');
  assert.equal(rpcQueue.length, 3, '4 段思考内容应自动拆分为 [0]、[1]、[2+3] 共 3 个并发包');
  const q0 = rpcQueue.find((r) => r.src.includes('paragraph zero'));
  const q1 = rpcQueue.find((r) => r.src.includes('paragraph one'));
  const q2 = rpcQueue.find((r) => r.src.includes('paragraph two'));
  assert.ok(q0 && q1 && q2);

  // 场景 A：末尾包 q2 最先返回，但头部 q0 尚未返回 -> 绝不可抢跑显示末尾译文
  q2.resolve();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(pOrdered.scrollDiv.children.length, 1, 'q0 未到达前不得因 q2 先返回而提前贴出末尾中文（避免下面先出、上面未译）');

  // 场景 B：q0 返回，此时 q1 仍在路上、q2 已就绪 -> 只应提交第 0 段，第 1/2/3 段全部保持 pending 占位
  q0.resolve();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(pOrdered.scrollDiv.children.length, 2);
  const oWrap = pOrdered.scrollDiv.children[1];
  const oBody = oWrap.children.find((c) => c.classList.contains('kd-thought-body'));
  assert.equal(oBody.children.length, 4);
  assert.equal(oBody.children[0].classList.contains('kd-th-pending'), false, '第 0 段到达后应最先显示中文');
  assert.ok(oBody.children[0].textContent.includes('paragraph zero'));
  assert.equal(oBody.children[1].classList.contains('kd-th-pending'), true, '第 1 段未返回，保持 pending 占位');
  assert.equal(oBody.children[2].classList.contains('kd-th-pending'), true, '即便 q2 已提前就绪，在第 1 段之前也绝不能越级跳译第 2 段');
  assert.equal(oBody.children[3].classList.contains('kd-th-pending'), true, '第 3 段同样须等待前序段落完成，保持自上而下顺序');

  // 场景 C：q1 返回 -> 滑动窗口瞬间连续推进提交 [1] 与缓存的 [2+3]，四段全部变亮色中文
  holdTranslateMode = false;
  q1.resolve();
  rpcQueue.length = 0;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(oBody.children.every((c) => !c.classList.contains('kd-th-pending')), true, '中间段返回后第 1、2、3 段应全部按序变为中文');
  assert.equal(oCtrl.textContent.includes('翻译中…'), false);

  // 清理 pOrdered 避免干扰后续聚焦断言
  pOrdered.btn.setAttribute('aria-expanded', 'false');
  pOrdered.wrap.removeChild(pOrdered.scrollDiv);
  observerInstance.cb([{ type: 'attributes', attributeName: 'aria-expanded', target: pOrdered.btn }]);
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
  assert.ok(mTransWrap.innerHTML.includes('模型中文译(MODEL_GOOGLE_GEMINI_2_5_FLASH):Initial thoughts:'));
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
    longBody.children[34].textContent.includes('模型中文译(MODEL_GOOGLE_GEMINI_2_5_FLASH):Long paragraph item number 34'),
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
  const callsBeforeChar = sameOriginModelCalls;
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
  assert.equal(sameOriginModelCalls - callsBeforeChar, 1, '「正在思考...」期间应只先译定型第 1 段');

  // 模拟 React 原地更改按钮的文本节点，仅发出 characterData 记录
  pChar.btn.childNodes[0].nodeValue = '思考了 16 秒';
  observerInstance.cb([{ type: 'characterData', target: pChar.btn.childNodes[0] }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sameOriginModelCalls - callsBeforeChar, 2, '按钮文本通过 characterData 变为「思考了 16 秒」后应自动补翻尾段');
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
  const callsBeforeCollapse = sameOriginModelCalls;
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
  assert.equal(sameOriginModelCalls, callsBeforeCollapse, '折叠再展开同内容应 100% 命中渲染层缓存，不消耗新增 Token');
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

  // 验证 3.9：隐藏滚动容器不误触发 + 主动展开折叠块在主进程开启后优先单段直走 thought.translateModel + 切回免费网页引擎缓存隔离
  enableMainModelIpc = true;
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
  assert.equal(mainModelTranslateCalls, 0, 'display:none 的隐藏思考块不得触发翻译');

  cScroll.style.display = '';
  pCollapsed.btn.dispatchEvent({ type: 'click', target: pCollapsed.btn });
  observerInstance.cb([{ type: 'childList', target: pCollapsed.wrap }]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(mainModelTranslateCalls, 1, '展示后展开单段块应走主进程 thought.translateModel 通道');
  assert.ok(cScroll.children[1].innerHTML.includes('主进程模型译:This is a brand new expanded thought process'));

  thoughtEngineSetting = 'google';
  const fakeTrigger = new MockElement('div', { 'data-testid': 'agent-input-box' });
  bodyEl.appendChild(fakeTrigger);
  observerInstance.cb([{ type: 'childList', target: bodyEl }]);
  await new Promise((r) => setTimeout(r, 180));
  assert.ok(googleTranslateCalls >= 1, '切回免费 Google 引擎后不应误命中模型缓存');
  assert.ok(cScroll.children[1].innerHTML.includes('免费网页译:This is a brand new expanded thought process'));

  // 验证 3.10：WebSocket 帧头捕获与关闭总开关清理
  const wsProbe = new sandbox.WebSocket('ws://127.0.0.1:43210/connect-websocket');
  wsProbe.send(
    JSON.stringify({
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
      headers: { 'x-codeium-csrf-token': ['app-cfg-csrf-999'] },
      payload: { cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PLACEHOLDER_M400' } } } },
    })
  );
  autoTranslateSetting = false;
  bodyEl.removeChild(fakeTrigger);
  const fakeTrigger2 = new MockElement('div', { 'data-testid': 'agent-input-box' });
  bodyEl.appendChild(fakeTrigger2);
  observerInstance.cb([{ type: 'childList', target: bodyEl }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(reInner.classList.contains('kd-thought-orig-hidden'), false);
  assert.equal(cInner.classList.contains('kd-thought-orig-hidden'), false);
  assert.equal(pEnglish.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);
  assert.equal(pCollapsed.wrap.children.some((c) => c.getAttribute('data-kd-thought-ctrl') === '1'), false);
  const prevGoogle = googleTranslateCalls;
  const prevMainModel = mainModelTranslateCalls;
  const prevSameOrigin = sameOriginModelCalls;

  const pNewWhileOff = createThoughtBlock({
    expanded: true,
    triggerText: 'Thought for 3s',
    blocks: [Object.assign(new MockElement('p'), { textContent: 'New thought block expanded while feature is disabled by user setting.' })],
  });
  observerInstance.cb([{ type: 'childList', target: pNewWhileOff.wrap }]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(googleTranslateCalls, prevGoogle);
  assert.equal(mainModelTranslateCalls, prevMainModel);
  assert.equal(sameOriginModelCalls, prevSameOrigin);

  // 收起遗留展开块并恢复模型自动译中状态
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
  thoughtEngineSetting = 'model';
  thoughtModelIdSetting = 'auto';
  enableMainModelIpc = false;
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
  assert.ok(lockBody && lockBody.children[0].textContent.includes('模型中文译('), '在途首段回调必须顺利落地，不能被中途打断作废');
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

  const modelMenuTriggerA = ctrlOnA.querySelectorAll('[data-kd-th-act="model-menu"]')[0];
  ctrlOnA.dispatchEvent({ type: 'click', target: modelMenuTriggerA });
  const openedMenuA = bodyEl.querySelectorAll('[data-kd-thought-menu="1"]')[0];
  assert.equal(openedMenuA?.getAttribute('data-ag-localization-skip'), 'true', '模型浮动菜单必须带汉化跳过标记');
  if (openedMenuA) openedMenuA.remove();

  // 验证 3.14：localization_engine.js 生成脚本文法合法性及 3 子节点(含胶囊)隔离判断
  const locEngineSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, 'vendor/antigravity-desktop-cn/localization_engine.js'),
    'utf8'
  );
  const startFn = locEngineSrc.indexOf('function generateJs() {');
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

    const callsBeforeStarve = sameOriginModelCalls;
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
      sameOriginModelCalls > callsBeforeStarve,
      true,
      '持续每 5ms 高频流式吐字时，节流窗口绝不可被饿死，前 2 段已定型段落必须在流式期间成功发起翻译'
    );
    const starveBody = pStarve.scrollDiv.children[1]?.children.find((c) => c.classList.contains('kd-thought-body'));
    assert.ok(starveBody, '持续流式思考块应已挂载并渲染中文译文主体');
    assert.ok(starveBody.children[0].textContent.includes('模型中文译('), '流式思考期间第 1 段必须已变为亮色中文');
    assert.ok(starveBody.children[1].textContent.includes('模型中文译('), '流式思考期间第 2 段必须已变为亮色中文');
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
    assert.ok(locEngineSrc.includes("'New Window': '新建窗口'"));
    assert.ok(locEngineSrc.includes("title: '确认退出'"));
    assert.ok(locEngineSrc.includes("title: '连接设备'"));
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
    assert.ok(tailBody.children[0].textContent.includes('模型中文译('), '前 2 段应率先翻译');
    assert.ok(tailBody.children[1].textContent.includes('模型中文译('), '第 2 段应率先翻译');

    // 等待末段停笔超过 650ms（即使标题仍停留在「已思考 18 秒」流式态，也必须自动补译末段！）
    await new Promise((r) => setTimeout(r, 760));
    assert.ok(
      tailBody.children[2].textContent.includes('模型中文译('),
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
    assert.ok(animBody && animBody.children[1].textContent.includes('模型中文译('), '完成态过渡动画期间末段应立即翻译不被 data-slot-out 误判为流式态');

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
      lateBody && lateBody.children[0] && lateBody.children[0].textContent.includes('模型中文译('),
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
        lateBody && lateBody.children[1] && lateBody.children[1].textContent.includes('模型中文译('),
        '单块增量刷新必须正常译出新增的第 2 段正文'
      );
    } finally {
      docStub.querySelectorAll = origDocQsa;
    }
  }

  for (const t of timers) clearTimeout(t);
  console.log('Part 3 (renderer-widget.js 按需展开自动译中沙箱) 全部断言通过 ✓');
  console.log('\nALL THOUGHT TRANSLATION TESTS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

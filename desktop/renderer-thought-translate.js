/**
 * Kupa CN Toolkit — On-Demand Thought Auto-Translation Module (`desktop/renderer-thought-translate.js`).
 *
 * - Translates expanded AI thinking panels via fast same-origin LS model streaming or Google fallback.
 * - Exposes `window.__kupaThoughtTranslate` and symmetric `window.__agThoughtTranslateDestroy()`.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__agThoughtTranslateInstalled) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__agThoughtTranslateInstalled = true;

    const FALLBACK_LS_ENV = {
      origin: '',
      csrfToken: '',
      tokensByOrigin: new Map(),
      useGrpcWeb: false,
      lastModel: '',
      origFetch: null,
      modelCatalog: null,
      catalogFetchedAt: 0,
      catalogPending: null,
    };
    const BUILTIN_FAST_TRANSLATE_MODELS = window.__kupaRendererLsRpc?.BUILTIN_FAST_TRANSLATE_MODELS || [
      { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', label: 'Gemini 2.5 Flash (极速)' },
      { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite (超极速)' },
    ];
    const getLsRpcEnv = () => window.__kupaRendererLsRpc?.env || FALLBACK_LS_ENV;
    const lsRpcCall = (name, ...args) => {
      const fn = window.__kupaRendererLsRpc && window.__kupaRendererLsRpc[name];
      if (typeof fn !== 'function') {
        throw new Error('同源 RPC 模块未就绪: ' + name);
      }
      return fn(...args);
    };
    const safeLsRpc = (name, fallbackVal, ...args) => {
      const fn = window.__kupaRendererLsRpc && window.__kupaRendererLsRpc[name];
      if (typeof fn !== 'function') return fallbackVal;
      try {
        return fn(...args);
      } catch (_e) {
        return fallbackVal;
      }
    };

    const getStateData = () => window.__kupaDesktopHost?.getStateData?.() || null;
    const isStateLoadedOnce = () => Boolean(window.__kupaDesktopHost?.isStateLoadedOnce?.());
    const isPluginDisabled = () => Boolean(window.__kupaDesktopHost?.isPluginDisabled?.());
    const getCurrentTheme = () =>
      window.__kupaDesktopHost?.getCurrentTheme?.() || window.__kupaRuntime?.theme?.get?.() || 'dark';
    const reloadHostState = (opts) => {
      if (window.__kupaDesktopHost?.reloadState) {
        void window.__kupaDesktopHost.reloadState(opts);
      }
    };
    const applyStateFromSetting = (res) => {
      if (window.__kupaDesktopHost?.applyStateFromSetting) {
        window.__kupaDesktopHost.applyStateFromSetting(res);
      }
    };

    async function bridgeCall(action, payload) {
      if (window.__kupaDesktopHost?.bridgeCall) {
        return window.__kupaDesktopHost.bridgeCall(action, payload);
      }
      const res = await window.__kupadeskDesktopBridge.invoke(action, payload || {});
      if (!res || res.ok === false) {
        const err = new Error(res?.error || '操作失败');
        err.code = res?.code || '';
        err.disabled = Boolean(res?.disabled);
        throw err;
      }
      return res.data;
    }

    const esc = (s) =>
      window.__kupaRuntime?.esc
        ? window.__kupaRuntime.esc(s)
        : String(s ?? '').replace(/[&<>"']/g, (c) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
          }[c]));

    const prefersReducedMotion = () =>
      window.__kupaRuntime?.prefersReducedMotion
        ? window.__kupaRuntime.prefersReducedMotion()
        : Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function isOwnNode(target) {
      if (!target) return false;
      if (window.__kupaRuntime?.isOwnNode && window.__kupaRuntime.isOwnNode(target)) return true;
      if (
        target.getAttribute &&
        (target.getAttribute('data-kupa-own') === '1' ||
          target.getAttribute('data-kd-thought-trans') === '1' ||
          target.getAttribute('data-kd-thought-ctrl') === '1' ||
          target.getAttribute('data-kd-thought-menu') === '1' ||
          target.getAttribute('data-kupa-prompt-ghost') === '1')
      ) {
        return true;
      }
      if (
        target.closest &&
        target.closest('[data-kupa-own="1"], [data-kd-thought-trans="1"], [data-kd-thought-ctrl="1"], [data-kd-thought-menu="1"], [data-kupa-prompt-ghost="1"], #kupadesk-float-host, #kupadesk-toast-host, [data-kupadesk-topbar]')
      ) {
        return true;
      }
      return false;
    }

    let destroyed = false;

    const THOUGHT_STYLE_ID = 'kd-thought-translate-style';
    const THOUGHT_ATTR = 'data-kd-thought-trans';
    const THOUGHT_CTRL_ATTR = 'data-kd-thought-ctrl';
    const THOUGHT_MENU_ATTR = 'data-kd-thought-menu';
    const THOUGHT_ORIG_HIDDEN_CLS = 'kd-thought-orig-hidden';
    const LOCALIZATION_SKIP_ATTR = 'data-ag-localization-skip';
    const THOUGHT_PREFS_STORAGE_KEY = 'kd_thought_prefs_v1';
    const THOUGHT_LABEL_RE = /^(Thought\s+for\s+\S+|Thought\s+Process|Thinking(?:\s+for\s+\S+|\s*\.{1,3}|\s*…)?|思考了\s*\S+|已思考\s*\S+|思考过程|思维过程|正在思考|思考中)/i;
    const THOUGHT_STREAMING_RE = /^(?:Thinking(?:\s*\.{1,3}|\s*…|\s+for\s+\S.*)?$|正在思考|思考中|已思考\s*\S)/i;
    const THOUGHT_BLOCK_CACHE_MAX = 500;
    const thoughtBlockCache = new Map();
    const thoughtPanelStates = typeof WeakMap === 'function' ? new WeakMap() : null;
    const activeThoughtScrolls = new Set();
    let thoughtScanTimer = null;
    let lastThoughtScopeKey = '';
    let activeThoughtMenuEl = null;
    let activeThoughtMenuAnchor = null;
    let closingThoughtMenuEl = null;
    let menuCloseTimer = null;

    function readLocalThoughtPrefs() {
      try {
        const ls = typeof window !== 'undefined' ? window.localStorage : null;
        if (!ls || typeof ls.getItem !== 'function') return {};
        const raw = ls.getItem(THOUGHT_PREFS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (_e) {
        return {};
      }
    }

    function writeLocalThoughtPrefs(next) {
      try {
        const ls = typeof window !== 'undefined' ? window.localStorage : null;
        if (!ls || typeof ls.setItem !== 'function') return;
        ls.setItem(THOUGHT_PREFS_STORAGE_KEY, JSON.stringify(next || {}));
      } catch (_e) {}
    }

    let thoughtPrefOverrides = readLocalThoughtPrefs();
    let activeThoughtPrefSaves = 0;

    function syncServerThoughtPrefs(nextData) {
      if (activeThoughtPrefSaves > 0) return;
      const s = nextData?.cnToolkit?.state;
      if (!s || typeof s !== 'object') return;
      const next = { ...thoughtPrefOverrides };
      let changedLocal = false;
      if (typeof s.thoughtTranslateEngine === 'string' && s.thoughtTranslateEngine !== next.engine) {
        next.engine = s.thoughtTranslateEngine;
        changedLocal = true;
      }
      const srvModelId =
        typeof s.thoughtTranslateModelId === 'string' && s.thoughtTranslateModelId.trim()
          ? s.thoughtTranslateModelId.trim()
          : s.thoughtTranslateModel === 'current'
          ? 'current'
          : undefined;
      if (srvModelId !== undefined && srvModelId !== next.modelId) {
        next.modelId = srvModelId;
        changedLocal = true;
      }
      if (typeof s.autoTranslateThinking === 'boolean' && s.autoTranslateThinking !== next.autoTranslateThinking) {
        next.autoTranslateThinking = s.autoTranslateThinking;
        changedLocal = true;
      }
      if (typeof s.thoughtTranslateTrigger === 'string' && s.thoughtTranslateTrigger !== next.trigger) {
        next.trigger = s.thoughtTranslateTrigger;
        changedLocal = true;
      }
      thoughtPrefOverrides = next;
      if (changedLocal) writeLocalThoughtPrefs(next);
    }

    function getThoughtTranslateEngine() {
      const raw = thoughtPrefOverrides.engine || getStateData()?.cnToolkit?.state?.thoughtTranslateEngine;
      return raw === 'model' ? 'model' : 'google';
    }

    function getThoughtTranslateModelId() {
      const ov = String(thoughtPrefOverrides.modelId || '').trim();
      if (ov === 'auto' || ov === 'current' || /^MODEL_[A-Z0-9_]{2,80}$/.test(ov)) return ov;
      const s = getStateData()?.cnToolkit?.state;
      const srvId = String(s?.thoughtTranslateModelId || '').trim();
      if (srvId === 'auto' || srvId === 'current' || /^MODEL_[A-Z0-9_]{2,80}$/.test(srvId)) return srvId;
      if (s?.thoughtTranslateModel === 'current') return 'current';
      return 'auto';
    }

    function getThoughtTranslateTrigger() {
      return 'auto-expanded';
    }

    function getThoughtCacheScope(engine = getThoughtTranslateEngine()) {
      if (engine === 'google') return 'google';
      const mid = getThoughtTranslateModelId();
      if (mid === 'current') return `model:${getLsRpcEnv().lastModel || 'current'}`;
      return `model:${mid || 'auto'}`;
    }

    function saveThoughtPref(patch) {
      const next = { ...thoughtPrefOverrides };
      if (patch.thoughtTranslateEngine === 'model' || patch.thoughtTranslateEngine === 'google') {
        next.engine = patch.thoughtTranslateEngine;
      }
      if (typeof patch.thoughtTranslateModelId === 'string' && patch.thoughtTranslateModelId.trim()) {
        next.modelId = patch.thoughtTranslateModelId.trim();
      }
      if (
        patch.thoughtTranslateTrigger === 'manual-expand' ||
        patch.thoughtTranslateTrigger === 'auto-expanded'
      ) {
        next.trigger = patch.thoughtTranslateTrigger;
      }
      thoughtPrefOverrides = next;
      writeLocalThoughtPrefs(next);
      applyThoughtAutoTranslateState();
      activeThoughtPrefSaves += 1;
      void bridgeCall('cn.settings', patch)
        .then((res) => {
          applyStateFromSetting(res);
        })
        .catch(() => {})
        .finally(() => {
          activeThoughtPrefSaves = Math.max(0, activeThoughtPrefSaves - 1);
        });
    }

    function getCachedThoughtBlock(text, engine = getThoughtTranslateEngine(), scopeOverride = '') {
      const scope = scopeOverride || getThoughtCacheScope(engine);
      const key = `${scope}:${text}`;
      if (!thoughtBlockCache.has(key)) return null;
      const val = thoughtBlockCache.get(key);
      thoughtBlockCache.delete(key);
      thoughtBlockCache.set(key, val);
      return val;
    }

    function setCachedThoughtBlock(text, val, engine = getThoughtTranslateEngine(), scopeOverride = '') {
      if (!text || typeof val !== 'string') return;
      const scope = scopeOverride || getThoughtCacheScope(engine);
      const key = `${scope}:${text}`;
      if (thoughtBlockCache.has(key)) {
        thoughtBlockCache.delete(key);
      } else if (thoughtBlockCache.size >= THOUGHT_BLOCK_CACHE_MAX) {
        const oldest = thoughtBlockCache.keys().next().value;
        if (oldest !== undefined) thoughtBlockCache.delete(oldest);
      }
      thoughtBlockCache.set(key, val);
    }


    async function translateTextsViaRendererModel(texts, { modelId = 'auto', onPartial, signal = null, isCancelled = null } = {}) {
      const checkAborted = () => Boolean((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled()));
      if (checkAborted()) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      let configs = Array.isArray(getLsRpcEnv().modelCatalog) ? getLsRpcEnv().modelCatalog : [];
      const needCatalog = modelId === 'current' || !/^MODEL_[A-Z0-9_]{2,80}$/.test(modelId);
      if (needCatalog && !configs.length) {
        configs = await lsRpcCall("getModelCatalog", );
      } else if (!configs.length) {
        void lsRpcCall("getModelCatalog", );
      }
      if (checkAborted()) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      const normalized = lsRpcCall('normalizeModelCatalog', configs);
      const rankedAccount = lsRpcCall("rankAccountModels", configs);
      const picked = lsRpcCall("pickPreferredModel", configs, {
        strategy: modelId === 'current' ? 'current' : 'fast',
        modelId,
        currentModel: getLsRpcEnv().lastModel,
      });

      const candidates = [];
      const seenCand = new Set();
      const pushCand = (model, label) => {
        const key = String(model || '').trim();
        if (seenCand.has(key)) return;
        seenCand.add(key);
        candidates.push({ model: key, label: label || key });
      };
      if (picked.model) pushCand(picked.model, picked.label);
      for (const b of BUILTIN_FAST_TRANSLATE_MODELS) pushCand(b.model, b.label);
      for (const a of rankedAccount.slice(0, 3)) pushCand(a.model, a.label);
      if (getLsRpcEnv().lastModel) {
        const hit = normalized.find((x) => x.model === getLsRpcEnv().lastModel);
        pushCand(getLsRpcEnv().lastModel, hit?.label || getLsRpcEnv().lastModel);
      }
      candidates.push({ model: '', label: '默认模型' });

      let activeCandIdx = 0;
      let activeModel = candidates[0].model;
      let activeLabel = candidates[0].label;

      const askModel = async (promptText) => {
        let lastErr = null;
        for (let i = activeCandIdx; i < candidates.length; i++) {
          if (checkAborted()) {
            throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
          }
          const cand = candidates[i];
          const reqBody = cand.model ? { prompt: promptText, model: cand.model } : { prompt: promptText };
          try {
            const res = await lsRpcCall("callSameOriginLsRpc", 'GetModelResponse', reqBody, { signal });
            const text = String(res?.response || '').trim();
            if (!text) throw new Error('模型返回空翻译结果');
            activeCandIdx = i;
            activeModel = cand.model;
            activeLabel = cand.label;
            return text;
          } catch (err) {
            if (err && (err.aborted || err.name === 'AbortError')) throw err;
            lastErr = err;
            const retryable =
              err &&
              (err.status === 400 ||
                err.status === 404 ||
                err.status === 500 ||
                /invalid|unknown|unsupported|not found|unrecognized|model/i.test(String(err.message || '')));
            if (!retryable || i === candidates.length - 1) throw err;
          }
        }
        throw lastErr || new Error('模型翻译失败');
      };

      // 对超长段落按句/行分块翻译并拼回完整段落，绝不静默丢弃尾部
      const rawItems = texts.slice(0, 200).map((t) => String(t ?? '').trim());
      const expandedChunks = [];
      const itemChunkPlan = [];
      const seenChunk = new Set();
      for (const fullText of rawItems) {
        if (!fullText) {
          itemChunkPlan.push({ fullText: '', chunks: [] });
          continue;
        }
        const parts = lsRpcCall("splitLongThoughtText", fullText, 3600);
        itemChunkPlan.push({ fullText, chunks: parts });
        for (const p of parts) {
          if (p && !seenChunk.has(p)) {
            seenChunk.add(p);
            expandedChunks.push(p);
          }
        }
      }

      const batches = lsRpcCall("planProgressiveBatches", expandedChunks);
      const chunkMapOut = new Map();

      let bCursor = 0;
      let nextItemCommitIdx = 0;
      async function runBatchWorker() {
        while (bCursor < batches.length) {
          if (checkAborted()) return;
          const batchIdx = bCursor++;
          const batch = batches[batchIdx];
          let results;
          if (batch.length === 1) {
            const raw = await askModel(lsRpcCall("buildModelPrompt", batch[0], 1));
            const parsed = lsRpcCall("parseModelResponse", raw, 1);
            if (!parsed) throw new Error('模型返回空翻译结果');
            results = parsed;
          } else {
            const combined = batch.map((t, idx) => (idx === 0 ? t : `\n\n[[KDP_${idx}]]\n\n${t}`)).join('');
            const raw = await askModel(lsRpcCall("buildModelPrompt", combined, batch.length));
            const split = lsRpcCall("parseModelResponse", raw, batch.length);
            if (split) {
              results = split;
            } else {
              results = new Array(batch.length);
              let cursor = 0;
              await Promise.all(
                Array.from({ length: Math.min(2, batch.length) }, async () => {
                  while (cursor < batch.length) {
                    if (checkAborted()) return;
                    const idx = cursor++;
                    const singleRaw = await askModel(lsRpcCall("buildModelPrompt", batch[idx], 1));
                    const parsed = lsRpcCall("parseModelResponse", singleRaw, 1);
                    results[idx] = parsed ? parsed[0] : batch[idx];
                  }
                })
              );
            }
          }
          if (checkAborted()) return;
          for (let i = 0; i < batch.length; i++) {
            const src = batch[i];
            const dst = results[i] ?? src;
            chunkMapOut.set(src, dst);
          }
          // 严格按段落先后顺序连续提交（前面段落未齐前绝不跳贴后面段落）
          const orderedPairs = [];
          while (nextItemCommitIdx < itemChunkPlan.length) {
            const plan = itemChunkPlan[nextItemCommitIdx];
            if (!plan.fullText) {
              nextItemCommitIdx++;
              continue;
            }
            if (!plan.chunks.every((c) => chunkMapOut.has(c))) break;
            const joined = plan.chunks.map((c) => chunkMapOut.get(c) ?? c).join('\n');
            orderedPairs.push({ src: plan.fullText, dst: joined });
            nextItemCommitIdx++;
          }
          if (orderedPairs.length > 0 && typeof onPartial === 'function' && !checkAborted()) {
            onPartial(orderedPairs, { model: activeModel, modelLabel: activeLabel });
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(4, Math.max(1, batches.length)) }, () => runBatchWorker()));
      if (checkAborted()) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }

      return {
        translations: itemChunkPlan.map((plan) => {
          if (!plan.fullText) return '';
          return plan.chunks.map((c) => chunkMapOut.get(c) ?? c).join('\n');
        }),
        engine: 'model',
        model: activeModel,
        modelLabel: activeLabel,
      };
    }

    async function requestThoughtTranslation(texts, { onPartial, signal = null, isCancelled = null } = {}) {
      const engine = getThoughtTranslateEngine();
      const modelId = getThoughtTranslateModelId();
      const modelStrategy = modelId === 'current' ? 'current' : 'fast';
      if (engine === 'google') {
        const res = await bridgeCall('thought.translate', { texts });
        return { ...(res || {}), engine: 'google', modelLabel: '免费网页翻译' };
      }

      const targetOrigin = safeLsRpc('getTargetOrigin', '');
      // 多段内容且渲染进程 CSRF 令牌就绪时优先走同源并发流水，享受首段秒出与逐段翻面
      const canSameOriginStream =
        texts.length > 1 &&
        Boolean(targetOrigin) &&
        Boolean(safeLsRpc('resolveCsrfToken', '', targetOrigin)) &&
        typeof getLsRpcEnv().origFetch === 'function';
      if (canSameOriginStream) {
        try {
          return await translateTextsViaRendererModel(texts, { modelId, onPartial, signal, isCancelled });
        } catch (err) {
          if (err && (err.aborted || err.name === 'AbortError')) throw err;
          if (err && (err.status === 401 || err.status === 403)) {
            // 若页面令牌暂时失效，交由主进程再试一次
          } else {
            throw err;
          }
        }
      }

      if ((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled())) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }

      try {
        return await bridgeCall('thought.translateModel', {
          texts,
          modelStrategy,
          modelId,
          currentModel: getLsRpcEnv().lastModel,
        });
      } catch (err) {
        if ((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled())) {
          throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
        }
        const canFallbackToRenderer =
          err &&
          (err.code === 'unknown_action' ||
            err.code === 'ls_unavailable' ||
            /未知操作|未就绪|unknown_action/i.test(String(err.message || '')));
        if (canFallbackToRenderer) {
          return await translateTextsViaRendererModel(texts, { modelId, onPartial, signal, isCancelled });
        }
        throw err;
      }
    }

    function isThoughtPrefsReady() {
      return isStateLoadedOnce() || typeof thoughtPrefOverrides.autoTranslateThinking === 'boolean';
    }

    function isThoughtAutoTranslateEnabled() {
      if (isPluginDisabled()) return false;
      const st = getStateData()?.cnToolkit?.state;
      if (st) {
        return st.autoTranslateThinking !== false;
      }
      if (typeof thoughtPrefOverrides.autoTranslateThinking === 'boolean') {
        return thoughtPrefOverrides.autoTranslateThinking;
      }
      return false;
    }

    function ensureThoughtTranslateStyles() {
      try {
        if (document.getElementById(THOUGHT_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = THOUGHT_STYLE_ID;
        style.textContent = `
          .${THOUGHT_ORIG_HIDDEN_CLS} { display: none !important; }
          .kd-thought-ctrl {
            position: absolute;
            top: 2px;
            right: 4px;
            z-index: 2;
            display: inline-flex;
            align-items: center;
            gap: 2px;
            padding: 2px 4px;
            border-radius: 7px;
            border: 1px solid transparent;
            font-size: 11px;
            line-height: 1.2;
            color: var(--muted-foreground, #888);
            opacity: 0.72;
            transition:
              opacity 150ms cubic-bezier(0.2, 0, 0, 1),
              background-color 150ms cubic-bezier(0.2, 0, 0, 1),
              border-color 150ms cubic-bezier(0.2, 0, 0, 1);
            user-select: none;
            pointer-events: auto;
          }
          .kd-thought-ctrl.kd-has-trailing {
            right: 28px;
          }
          .kd-thought-ctrl:hover,
          .kd-thought-ctrl:focus-within {
            opacity: 1;
            background: color-mix(in srgb, var(--card, #222327) 84%, transparent);
            border-color: var(--border, rgba(128, 128, 128, 0.22));
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
          }
          .kd-thought-ctrl[data-theme="light"]:hover,
          .kd-thought-ctrl[data-theme="light"]:focus-within {
            background: color-mix(in srgb, var(--card, #ffffff) 88%, transparent);
            border-color: rgba(15, 23, 42, 0.12);
          }
          .kd-thought-ctrl-state {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-size: 11px;
            color: var(--muted-foreground, #888);
            padding: 1px 4px;
            white-space: nowrap;
            font-variant-numeric: tabular-nums;
          }
          .kd-thought-ctrl-state.err { color: #e56b6f; }
          .kd-thought-ctrl-state.loading::before {
            content: "";
            width: 5px;
            height: 5px;
            border-radius: 50%;
            background: var(--primary, #38bdf8);
            animation: kdThPulse 1.6s ease-in-out infinite;
          }
          @keyframes kdThPulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.35; transform: scale(0.8); }
          }
          .kd-thought-tab {
            border: 1px solid transparent;
            background: transparent;
            color: var(--muted-foreground, #888);
            font: inherit;
            font-size: 11px;
            line-height: 1.2;
            padding: 2px 5px;
            border-radius: 5px;
            cursor: pointer;
            transition:
              background-color 140ms cubic-bezier(0.2, 0, 0, 1),
              color 140ms cubic-bezier(0.2, 0, 0, 1),
              border-color 140ms cubic-bezier(0.2, 0, 0, 1),
              transform 90ms cubic-bezier(0.2, 0, 0, 1);
          }
          .kd-thought-tab:hover {
            background: var(--muted, rgba(128, 128, 128, 0.14));
            color: var(--secondary-foreground, inherit);
          }
          .kd-thought-tab:active { transform: scale(0.95); }
          .kd-thought-tab.on {
            background: var(--muted, rgba(128, 128, 128, 0.18));
            border-color: var(--border, rgba(128, 128, 128, 0.25));
            color: var(--secondary-foreground, inherit);
            font-weight: 500;
          }
          .kd-thought-tab.err { color: #e56b6f; }
          .kd-thought-model-btn { max-width: 116px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.92; font-weight: 500; }
          .kd-th-pending {
            opacity: 0.56;
            animation: kdThPending 1.8s ease-in-out infinite;
          }
          @keyframes kdThPending {
            0%, 100% { opacity: 0.48; }
            50% { opacity: 0.72; }
          }
          .kd-th-reveal {
            animation: kdThReveal 190ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          @keyframes kdThReveal {
            from { opacity: 0.54; transform: translate3d(0, 2px, 0); }
            to { opacity: 1; transform: translate3d(0, 0, 0); }
          }
          .kd-thought-menu {
            position: fixed;
            z-index: 2147483001;
            min-width: 224px;
            max-width: 280px;
            max-height: min(360px, calc(100vh - 32px));
            overflow-y: auto;
            padding: 6px;
            border-radius: 10px;
            border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
            background: color-mix(in srgb, var(--card, #1e2024) 92%, transparent);
            backdrop-filter: blur(14px);
            -webkit-backdrop-filter: blur(14px);
            color: var(--foreground, #f4f4f5);
            box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.06);
            font-size: 12px;
            line-height: 1.35;
            user-select: none;
            scrollbar-width: thin;
            transform-origin: top right;
            opacity: 0;
            transform: translate3d(0, -4px, 0) scale(0.97);
            transition: opacity 160ms cubic-bezier(0.22, 1, 0.36, 1), transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          .kd-thought-menu.open {
            opacity: 1;
            transform: translate3d(0, 0, 0) scale(1);
          }
          .kd-thought-menu.closing {
            pointer-events: none;
            opacity: 0;
            transform: scale(0.985);
            transition: opacity 120ms cubic-bezier(0.4, 0, 1, 1), transform 120ms cubic-bezier(0.4, 0, 1, 1);
          }
          .kd-thought-menu[data-theme="light"] {
            background: color-mix(in srgb, #ffffff 94%, transparent);
            color: #1d1f21;
            border-color: rgba(15, 23, 42, 0.11);
            box-shadow: 0 10px 28px rgba(0, 0, 0, 0.11), 0 1px 4px rgba(0, 0, 0, 0.06);
          }
          .kd-thought-menu-hd {
            padding: 5px 8px 3px;
            font-size: 10.5px;
            font-weight: 600;
            color: var(--muted-foreground, #888);
          }
          .kd-thought-menu-item {
            width: 100%;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 6px 8px;
            border: 1px solid transparent;
            border-radius: 6px;
            background: transparent;
            color: inherit;
            font: inherit;
            text-align: left;
            cursor: pointer;
            transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), border-color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
          }
          .kd-thought-menu-item:hover { background: var(--muted, rgba(128, 128, 128, 0.14)); }
          .kd-thought-menu-item:active { transform: scale(0.98); }
          .kd-thought-menu-item.on {
            background: color-mix(in srgb, var(--primary, #3b82f6) 16%, transparent);
            border-color: color-mix(in srgb, var(--primary, #3b82f6) 34%, transparent);
            color: var(--primary, #60a5fa);
            font-weight: 500;
          }
          .kd-thought-menu[data-theme="light"] .kd-thought-menu-item.on {
            color: var(--primary, #007acc);
          }
          .kd-thought-menu-sep {
            height: 1px;
            margin: 5px 4px;
            background: var(--border, rgba(128, 128, 128, 0.18));
          }
          .kd-thought-trans-wrap {
            margin: 0;
            padding: 0 4px 0 8px;
            box-sizing: border-box;
            color: inherit;
            font-size: inherit;
            line-height: 1.55;
            word-break: break-word;
          }
          .kd-thought-trans-wrap.kd-bilingual {
            margin-top: 8px;
            padding-top: 8px;
            border-top: 1px dashed var(--border, rgba(128, 128, 128, 0.25));
          }
          .kd-thought-body.hidden { display: none; }
          .kd-th-p { margin: 0 0 8px 0; }
          .kd-th-p:last-child { margin-bottom: 0; }
          .kd-th-h { margin: 8px 0 4px 0; font-weight: 600; font-size: 13px; }
          .kd-th-h:first-child { margin-top: 0; }
          .kd-th-li { margin: 0 0 4px 0; padding-left: 14px; position: relative; }
          .kd-th-li::before { content: "•"; position: absolute; left: 3px; opacity: 0.7; }
          .kd-th-quote {
            margin: 4px 0 6px 0;
            padding-left: 8px;
            border-left: 2px solid var(--border, rgba(128, 128, 128, 0.35));
            opacity: 0.92;
          }
          .kd-th-code {
            font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
            font-size: 12px;
            padding: 1px 4px;
            border-radius: 4px;
            background: var(--muted, rgba(128, 128, 128, 0.16));
          }
          .kd-th-pre {
            margin: 6px 0;
            padding: 6px 8px;
            border-radius: 6px;
            background: var(--muted, rgba(128, 128, 128, 0.14));
            font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
            font-size: 12px;
            white-space: pre-wrap;
            overflow-x: auto;
          }
          @media (prefers-reduced-motion: reduce) {
            .kd-thought-ctrl, .kd-thought-tab, .kd-thought-menu, .kd-thought-menu-item {
              transition-duration: 0.01ms !important;
            }
            .kd-thought-ctrl-state.loading::before, .kd-th-pending, .kd-th-reveal {
              animation: none !important;
            }
          }
        `;
        const host = document.head || document.documentElement;
        if (host && typeof host.appendChild === 'function') host.appendChild(style);
      } catch (_e) {}
    }

    function getThoughtTriggerLabel(btn) {
      if (!btn) return '';
      const aria = String(btn.getAttribute?.('aria-label') || '').trim();
      if (aria) return aria;
      const collect = (node) => {
        if (!node) return '';
        if (node.nodeType === 3) return String(node.nodeValue || '');
        if (node.nodeType !== 1) return '';
        if (node.hasAttribute?.('data-slot-out') || node.getAttribute?.('aria-hidden') === 'true') return '';
        if (isNonContentOwnEl(node)) return '';
        let out = '';
        for (const ch of Array.from(node.childNodes || [])) out += collect(ch);
        return out;
      };
      return collect(btn).replace(/\s+/g, ' ').trim() || String(btn.textContent || '').trim();
    }

    function isUntranslatedThoughtEcho(src, dst) {
      const a = String(src || '').replace(/\s+/g, ' ').trim();
      const b = String(dst || '').replace(/\s+/g, ' ').trim();
      if (!a || !b) return true;
      if (!blockNeedsTranslation(a)) return false;
      const zhInDst = (b.match(/[\u4e00-\u9fff]/g) || []).length;
      if (zhInDst > 0) return false;
      if (a.toLowerCase() === b.toLowerCase()) {
        const enWords = a.replace(/__KDC\d+__/g, ' ').match(/[A-Za-z]{2,}/g) || [];
        return enWords.length >= 4;
      }
      return false;
    }

    function isThoughtTriggerButton(btn) {
      if (!btn || isOwnNode(btn)) return false;
      const testId = btn.getAttribute ? btn.getAttribute('data-testid') : '';
      if (testId === 'thinking-collapsible-trigger') return true;
      const ariaLabel = String(btn.getAttribute?.('aria-label') || '').trim();
      if (ariaLabel && THOUGHT_LABEL_RE.test(ariaLabel)) return true;
      const text = getThoughtTriggerLabel(btn);
      return Boolean(text && THOUGHT_LABEL_RE.test(text));
    }

    function isNonContentOwnEl(el) {
      if (!el) return false;
      if (isOwnNode(el)) return true;
      if (el.getAttribute) {
        if (
          el.getAttribute(THOUGHT_ATTR) === '1' ||
          el.getAttribute(THOUGHT_CTRL_ATTR) === '1' ||
          el.getAttribute(THOUGHT_MENU_ATTR) === '1'
        ) {
          return true;
        }
      }
      return false;
    }

    function isSkippableThoughtSourceNode(node) {
      if (!node || node.nodeType !== 1) return false;
      if (isNonContentOwnEl(node)) return true;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'BUTTON' || tag === 'SVG' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        return true;
      }
      if (node.getAttribute?.('aria-hidden') === 'true') return true;
      if (
        node.classList?.contains?.('kd-thought-ctrl') ||
        node.classList?.contains?.('kd-thought-trans-wrap') ||
        node.classList?.contains?.('kd-thought-menu')
      ) {
        return true;
      }
      return false;
    }

    function containsNestedThoughtTrigger(el, selfBtn) {
      if (!el || typeof el.querySelectorAll !== 'function') return false;
      const triggers = el.querySelectorAll('[data-testid="thinking-collapsible-trigger"]');
      for (const b of triggers) {
        if (b && b !== selfBtn) return true;
      }
      const buttons = el.querySelectorAll('button');
      for (const b of buttons) {
        if (!b || b === selfBtn || isNonContentOwnEl(b)) continue;
        if (b.hasAttribute?.('aria-expanded') && isThoughtTriggerButton(b)) return true;
      }
      return false;
    }

    function findScrollDivForButton(container, btn) {
      if (!container || !container.children) return null;
      const children = Array.from(container.children);
      const anchorIdx = children.findIndex((c) => c === btn || (typeof c?.contains === 'function' && c.contains(btn)));
      const candidates = anchorIdx >= 0 ? children.slice(anchorIdx + 1) : children;
      let fallback = null;
      for (const el of candidates) {
        if (!el || el === btn || (typeof el.contains === 'function' && el.contains(btn))) continue;
        if (isNonContentOwnEl(el)) continue;
        if (containsNestedThoughtTrigger(el, btn)) continue;
        const cls = String(el.className || '');
        if (cls.includes('overflow-y-auto')) return el;
        if (
          !fallback &&
          (el.tagName === 'DIV' || el.tagName === 'SECTION') &&
          ((el.children && el.children.length > 0) || Boolean(String(el.textContent || '').trim()))
        ) {
          fallback = el;
        }
      }
      return fallback;
    }

    function getThoughtOrigNodes(scrollDiv) {
      if (!scrollDiv || !scrollDiv.children) return [];
      return Array.from(scrollDiv.children).filter((c) => c && !isNonContentOwnEl(c));
    }

    function resolveThoughtContainerAndScroll(btn) {
      let cur = btn?.parentElement || null;
      for (let depth = 0; cur && depth < 4; depth++) {
        if (
          cur === document.body ||
          cur === document.documentElement ||
          isNonContentOwnEl(cur) ||
          cur.getAttribute?.('data-testid') === 'conversation-view'
        ) {
          break;
        }
        const scrollDiv = findScrollDivForButton(cur, btn);
        if (scrollDiv) {
          return { container: cur, scrollDiv };
        }
        cur = cur.parentElement;
      }
      return null;
    }

    const pendingEmptyThoughtScrolls = new Map(); // scrollDiv -> { container, btn }
    const observedThoughtScrolls = new Set();

    function ensureLocalThoughtObserver(container, scrollDiv) {
      if (destroyed || !scrollDiv || observedThoughtScrolls.has(scrollDiv)) return;
      const host = window.__kupaDesktopHost;
      if (!host || typeof host.observeThoughtTarget !== 'function') return;
      observedThoughtScrolls.add(scrollDiv);
      host.observeThoughtTarget(container || scrollDiv);
    }

    function syncLocalThoughtObservers() {
      if (observedThoughtScrolls.size === 0) return;
      let changed = false;
      for (const sd of Array.from(observedThoughtScrolls)) {
        if (!activeThoughtScrolls.has(sd) && !pendingEmptyThoughtScrolls.has(sd)) {
          observedThoughtScrolls.delete(sd);
          changed = true;
        }
      }
      if (changed && observedThoughtScrolls.size === 0) {
        try {
          window.__kupaDesktopHost?.resetThoughtTargets?.();
        } catch (_e) {}
      }
    }

    function findExpandedThoughtPanels() {
      const buttons = Array.from(document.querySelectorAll('button[aria-expanded="true"]'));
      const seen = new Set();
      const panels = [];
      for (const btn of buttons) {
        if (!isThoughtTriggerButton(btn)) continue;
        const hit = resolveThoughtContainerAndScroll(btn);
        if (!hit) continue;
        const { container, scrollDiv } = hit;
        if (seen.has(scrollDiv)) continue;
        if (scrollDiv.hidden || scrollDiv.style?.display === 'none') continue;
        const origNodes = getThoughtOrigNodes(scrollDiv);
        if (!origNodes.length) {
          // 流式思考先挂空滚动容器、后插首段正文时纳入待观察集合并挂局部观察器，杜绝永久漏译
          pendingEmptyThoughtScrolls.set(scrollDiv, { container, btn });
          ensureLocalThoughtObserver(container, scrollDiv);
          continue;
        }
        pendingEmptyThoughtScrolls.delete(scrollDiv);
        const innerBox = origNodes.length === 1 ? origNodes[0] : origNodes;
        seen.add(scrollDiv);
        const btnText = getThoughtTriggerLabel(btn);
        panels.push({
          container,
          btn,
          scrollDiv,
          innerBox,
          isStreaming: THOUGHT_STREAMING_RE.test(btnText),
        });
      }
      return panels;
    }

    const BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE']);
    const NESTED_BLOCK_RE = /^(P|H[1-6]|LI|PRE|UL|OL|BLOCKQUOTE|DIV)$/;

    function hasChildBlockElement(el) {
      if (!el || !el.children) return false;
      for (const ch of el.children) {
        if (isSkippableThoughtSourceNode(ch)) continue;
        if (NESTED_BLOCK_RE.test(String(ch.tagName || '').toUpperCase())) return true;
        if (hasChildBlockElement(ch)) return true;
      }
      return false;
    }

    function normalizePreservingLineBreaks(str) {
      return String(str ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    function remapCodeTokensForSegment(segText, allCodes) {
      const localCodes = [];
      const indexMap = new Map();
      const mappedText = String(segText || '').replace(/__KDC(\d+)__/g, (m, nStr) => {
        const origIdx = Number(nStr);
        if (!Array.isArray(allCodes) || origIdx < 0 || origIdx >= allCodes.length) return m;
        let localIdx = indexMap.get(origIdx);
        if (localIdx === undefined) {
          localIdx = localCodes.length;
          localCodes.push(allCodes[origIdx]);
          indexMap.set(origIdx, localIdx);
        }
        return `__KDC${localIdx}__`;
      });
      return { text: mappedText, codes: localCodes };
    }

    function extractInlineWithCodeTokens(root) {
      const codes = [];
      function walkInline(node) {
        if (!node || isSkippableThoughtSourceNode(node)) return '';
        if (node.nodeType === 3) {
          return String(node.nodeValue ?? '');
        }
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BR') return '\n';
        if (tag === 'CODE') {
          const idx = codes.length;
          codes.push(String(node.textContent ?? ''));
          return `__KDC${idx}__`;
        }
        let out = '';
        for (const ch of Array.from(node.childNodes || [])) {
          out += walkInline(ch);
        }
        return out;
      }
      const raw = normalizePreservingLineBreaks(walkInline(root));
      return { text: raw, codes };
    }

    function extractThoughtBlocks(origRootOrNodes) {
      const roots = Array.isArray(origRootOrNodes) ? origRootOrNodes : origRootOrNodes ? [origRootOrNodes] : [];
      const blocks = [];

      function pushTextBlock(type, text, codes = []) {
        const clean = String(text || '').trim();
        if (!clean) return;
        blocks.push({ type, text: clean, codes });
      }

      function pushSplitInlineBlocks(type, text, codes = []) {
        const segs = String(text || '').split(/\n{2,}/);
        for (const seg of segs) {
          const trimmed = seg.trim();
          if (!trimmed) continue;
          if (!codes.length) {
            pushTextBlock(type, trimmed, []);
          } else {
            const remapped = remapCodeTokensForSegment(trimmed, codes);
            pushTextBlock(type, remapped.text, remapped.codes);
          }
        }
      }

      function walk(node) {
        if (!node || isSkippableThoughtSourceNode(node)) return;
        if (node.nodeType === 3) {
          const normText = normalizePreservingLineBreaks(node.nodeValue);
          if (normText) pushSplitInlineBlocks('p', normText, []);
          return;
        }
        const tag = String(node.tagName || '').toUpperCase();
        if (!tag || tag === 'STYLE' || tag === 'SCRIPT') return;
        if (tag === 'PRE') {
          const raw = String(node.textContent || '');
          if (raw.trim()) blocks.push({ type: 'pre', raw });
          return;
        }
        if ((BLOCK_TAGS.has(tag) || tag === 'DIV') && !hasChildBlockElement(node)) {
          const { text, codes } = extractInlineWithCodeTokens(node);
          const normType = tag.startsWith('H') ? 'h' : tag === 'LI' ? 'li' : tag === 'BLOCKQUOTE' ? 'quote' : 'p';
          pushSplitInlineBlocks(normType, text, codes);
          return;
        }
        for (const ch of Array.from(node.childNodes || [])) {
          walk(ch);
        }
      }

      for (const root of roots) {
        walk(root);
      }

      if (blocks.length === 0) {
        for (const root of roots) {
          const { text, codes } = extractInlineWithCodeTokens(root);
          if (text) pushSplitInlineBlocks('p', text, codes);
        }
      }
      return blocks;
    }

    function blockNeedsTranslation(text) {
      const clean = String(text || '')
        .replace(/__KDC\d+__/g, ' ')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/(?:[A-Za-z]:)?(?:\/|\\)[^\s]+/g, ' ');
      const zhChars = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
      const enWords = clean.match(/[A-Za-z]{2,}/g) || [];
      const enLetters = enWords.reduce((sum, w) => sum + w.length, 0);
      if (zhChars === 0 && enWords.length >= 1 && enLetters >= 5) return true;
      if (enWords.length >= 2 && enLetters >= 10 && enLetters / Math.max(1, enLetters + zhChars * 2.5) >= 0.35) {
        return true;
      }
      if (enLetters >= 20 && /[A-Za-z]{2,}(?:\s+[A-Za-z0-9'’,-]+){3,}/.test(clean)) {
        return true;
      }
      return false;
    }

    function shouldTranslateBlocks(blocks) {
      return blocks.some((b) => b.type !== 'pre' && blockNeedsTranslation(b.text));
    }

    function formatTranslatedInlineHtml(text, codes) {
      const escaped = esc(text).replace(/\n/g, '<br>');
      return escaped.replace(/__KDC(\d+)__/g, (_m, nStr) => {
        const idx = Number(nStr);
        if (!Array.isArray(codes) || idx < 0 || idx >= codes.length) return _m;
        return `<code class="kd-th-code">${esc(codes[idx])}</code>`;
      });
    }

    function getPanelState(scrollDiv) {
      if (thoughtPanelStates && thoughtPanelStates.has(scrollDiv)) {
        return thoughtPanelStates.get(scrollDiv);
      }
      const st = {
        viewMode: 'translated',
        status: 'idle', // idle | ready | error（一旦有译文后绝不回退为 loading）
        updating: false,
        dirtyWhileUpdating: false,
        awaitingManual: false,
        errorMsg: '',
        modelLabel: '',
        signature: '',
        reqSeq: 0,
        followUpTries: 0,
        streamTimer: null,
        tailTimer: null,
        followUpTimer: null,
        abortController: null,
        lastTailText: '',
        lastTailChangedAt: 0,
        partialDeferred: false,
        lastBlocks: [],
        lastBtn: null,
        container: null,
        ctrlEl: null,
        lastCtrlKey: '',
        lockedMinHeight: 0,
        origStyle: null,
      };
      if (thoughtPanelStates) thoughtPanelStates.set(scrollDiv, st);
      return st;
    }

    function sampleOrigMetrics(scrollDiv, innerBox, st) {
      const origNodes = Array.isArray(innerBox) ? innerBox : innerBox ? [innerBox] : [];
      if (!scrollDiv || !origNodes.length || !st) return;
      if (origNodes.some((n) => n.classList && n.classList.contains(THOUGHT_ORIG_HIDDEN_CLS))) return;
      if (!st.lockedMinHeight) {
        const rectH = typeof scrollDiv.getBoundingClientRect === 'function' ? scrollDiv.getBoundingClientRect().height : 0;
        const h = Number(scrollDiv.clientHeight || rectH || 0);
        if (h > 0) st.lockedMinHeight = Math.min(Math.round(h), 600);
      }
      if (!st.origStyle && typeof getComputedStyle === 'function') {
        try {
          const firstNode = origNodes[0];
          const targetEl = firstNode?.firstElementChild || firstNode;
          const cs = getComputedStyle(targetEl);
          if (cs) {
            const next = {};
            if (cs.paddingLeft && cs.paddingLeft !== '0px') next.paddingLeft = cs.paddingLeft;
            if (cs.fontSize) next.fontSize = cs.fontSize;
            if (cs.lineHeight) next.lineHeight = cs.lineHeight;
            if (Object.keys(next).length > 0) st.origStyle = next;
          }
        } catch (_e) {}
      }
    }

    function closeThoughtModelMenu({ immediate = false } = {}) {
      if (menuCloseTimer) {
        clearTimeout(menuCloseTimer);
        menuCloseTimer = null;
      }
      if (closingThoughtMenuEl) {
        try { closingThoughtMenuEl.remove(); } catch (_e) {}
        closingThoughtMenuEl = null;
      }
      if (activeThoughtMenuEl) {
        const menuToClose = activeThoughtMenuEl;
        activeThoughtMenuEl = null;
        activeThoughtMenuAnchor = null;
        menuToClose.setAttribute(THOUGHT_MENU_ATTR, 'closing');
        if (immediate || prefersReducedMotion()) {
          try { menuToClose.remove(); } catch (_e) {}
        } else {
          closingThoughtMenuEl = menuToClose;
          menuToClose.classList.remove('open');
          menuToClose.classList.add('closing');
          menuCloseTimer = setTimeout(() => {
            menuCloseTimer = null;
            if (closingThoughtMenuEl === menuToClose) closingThoughtMenuEl = null;
            try { menuToClose.remove(); } catch (_e) {}
          }, 130);
        }
      }
    }

    function shortModelDisplayName(label, modelId) {
      const id = String(modelId || '').trim();
      if (id === 'current') return '跟随对话';
      const src = String(label || '').trim();
      if (/2\.5.*flash.*lite/i.test(src + id)) return '2.5 Lite';
      if (/2\.5.*flash/i.test(src + id) || id === 'auto' || !id) return '2.5 Flash';
      if (/gpt-oss/i.test(src + id)) return 'GPT-OSS';
      if (src) {
        return src
          .replace(/\((极速|超极速|Low|Medium|High|XHigh)\)/gi, '')
          .replace(/^Gemini\s+/i, '')
          .replace(/^Claude\s+/i, '')
          .trim()
          .slice(0, 12);
      }
      return '自选模型';
    }

    function resolveCurrentModelButtonMeta(st) {
      const mid = getThoughtTranslateModelId();
      if (mid === 'current') return { short: '跟随对话', full: '跟随当前对话模型' };
      const builtin = BUILTIN_FAST_TRANSLATE_MODELS.find((b) => b.model === mid);
      if (builtin) return { short: shortModelDisplayName(builtin.label, builtin.model), full: builtin.label };
      const catalog = safeLsRpc('normalizeModelCatalog', [], getLsRpcEnv().modelCatalog || []);
      const hit = catalog.find((c) => c.model === mid);
      if (hit) return { short: shortModelDisplayName(hit.label, hit.model), full: hit.label };
      if (/^MODEL_/.test(mid)) return { short: shortModelDisplayName('', mid), full: mid };
      if (st?.modelLabel) return { short: shortModelDisplayName(st.modelLabel, ''), full: st.modelLabel };
      return { short: '2.5 Flash', full: '自动极速 (Gemini 2.5 Flash)' };
    }

    function renderThoughtModelMenuItems(menuEl, modelsList, container, scrollDiv, inner, curSt) {
      const curModelId = getThoughtTranslateModelId();
      const curEngine = getThoughtTranslateEngine();

      const fastItems = [
        { id: 'auto', label: '自动优先极速 (2.5 Flash)' },
        { id: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite' },
      ];
      const acctItems = modelsList
        .filter(
          (m) =>
            m &&
            m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH' &&
            m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE'
        )
        .map((m) => ({ id: m.id, label: m.label || m.id }));
      const groups = [
        { title: 'AI 模型（实验 · 调用客户端内部接口）', items: fastItems },
        ...(acctItems.length ? [{ title: '账号可用模型', items: acctItems }] : []),
        { title: '对话跟随', items: [{ id: 'current', label: '跟随当前对话模型' }] },
      ];

      const groupHtml = groups
        .map((gr) => {
          const rows = gr.items
            .map((it) => {
              const on = curEngine === 'model' && curModelId === it.id;
              return `<button type="button" class="kd-thought-menu-item${on ? ' on' : ''}" data-kd-menu-model="${esc(it.id)}"><span>${esc(it.label)}</span><span>${on ? '✓' : ''}</span></button>`;
            })
            .join('');
          return `<div class="kd-thought-menu-hd">${esc(gr.title)}</div>${rows}`;
        })
        .join('');

      const isGoogle = curEngine === 'google';
      const freeEngineBtn = `<div class="kd-thought-menu-hd">默认推荐</div><button type="button" class="kd-thought-menu-item${isGoogle ? ' on' : ''}" data-kd-menu-engine="google"><span>免费在线翻译（不耗额度）</span><span>${isGoogle ? '✓' : ''}</span></button>`;

      menuEl.innerHTML = `${freeEngineBtn}<div class="kd-thought-menu-sep"></div>${groupHtml}`;

      menuEl.onclick = (e) => {
        const itemBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('button') : null;
        if (!itemBtn) return;
        e.preventDefault();
        e.stopPropagation();
        const pickedModel = itemBtn.getAttribute('data-kd-menu-model');
        const pickedEngine = itemBtn.getAttribute('data-kd-menu-engine');
        closeThoughtModelMenu();
        if (pickedModel) {
          curSt.awaitingManual = false;
          curSt.signature = '';
          curSt.modelLabel = '';
          curSt.status = 'idle';
          saveThoughtPref({ thoughtTranslateEngine: 'model', thoughtTranslateModelId: pickedModel });
          void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
        } else if (pickedEngine) {
          if (pickedEngine === getThoughtTranslateEngine() && curSt.status !== 'error') return;
          curSt.signature = '';
          curSt.status = 'idle';
          saveThoughtPref({ thoughtTranslateEngine: pickedEngine });
          void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
        }
      };
    }

    function positionThoughtMenu(menuEl, anchorBtn) {
      const rect = typeof anchorBtn?.getBoundingClientRect === 'function' ? anchorBtn.getBoundingClientRect() : null;
      if (!rect || typeof window === 'undefined') return;
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const mh = Math.min(360, menuEl.offsetHeight || 220);
      const mw = Math.min(280, menuEl.offsetWidth || 236);
      const openAbove = rect.bottom + mh + 12 > vh && rect.top - mh - 8 > 8;
      const top = openAbove ? Math.max(8, Math.round(rect.top - mh - 6)) : Math.min(Math.max(8, vh - mh - 8), Math.round(rect.bottom + 5));
      const left = Math.max(8, Math.min(vw - mw - 8, Math.round(rect.right - mw)));
      menuEl.style.top = `${top}px`;
      menuEl.style.left = `${left}px`;
      menuEl.style.transformOrigin = openAbove ? 'bottom right' : 'top right';
    }

    function openThoughtModelMenu(anchorBtn, container, scrollDiv, inner, curSt) {
      if (destroyed) return;
      if (activeThoughtMenuEl && activeThoughtMenuAnchor === anchorBtn) {
        closeThoughtModelMenu();
        return;
      }
      closeThoughtModelMenu();
      const menuEl = document.createElement('div');
      menuEl.setAttribute(THOUGHT_MENU_ATTR, '1');
      menuEl.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
      menuEl.className = 'kd-thought-menu';
      menuEl.dataset.theme = getCurrentTheme();

      const initialModels = [
        ...BUILTIN_FAST_TRANSLATE_MODELS.map((b) => ({ id: b.model, label: b.label, group: 'fast' })),
        ...safeLsRpc('rankAccountModels', [], getLsRpcEnv().modelCatalog || [])
          .filter((a) => !BUILTIN_FAST_TRANSLATE_MODELS.some((b) => b.model === a.model))
          .map((a) => ({ id: a.model, label: a.label, group: 'account' })),
      ];
      renderThoughtModelMenuItems(menuEl, initialModels, container, scrollDiv, inner, curSt);
      (document.body || document.documentElement).appendChild(menuEl);
      positionThoughtMenu(menuEl, anchorBtn);
      activeThoughtMenuEl = menuEl;
      activeThoughtMenuAnchor = anchorBtn;

      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        menuEl.classList.add('open');
      } else {
        requestAnimationFrame(() => {
          if (!destroyed && activeThoughtMenuEl === menuEl) menuEl.classList.add('open');
        });
      }

      void Promise.resolve(safeLsRpc('listTranslationModels', []))
        .then((fullModels) => {
          if (!destroyed && activeThoughtMenuEl === menuEl && menuEl.isConnected && Array.isArray(fullModels) && fullModels.length) {
            renderThoughtModelMenuItems(menuEl, fullModels, container, scrollDiv, inner, curSt);
            positionThoughtMenu(menuEl, anchorBtn);
          }
        })
        .catch(() => {});
    }

    function getOrCreateCtrlEl(container, scrollDiv, st) {
      let ctrlEl = st.ctrlEl;
      if (!ctrlEl || ctrlEl.parentElement !== container) {
        ctrlEl =
          Array.from(container.children || []).find((c) => c && c.getAttribute?.(THOUGHT_CTRL_ATTR) === '1') || null;
      }
      if (!ctrlEl) {
        if (typeof getComputedStyle === 'function') {
          try {
            if (getComputedStyle(container)?.position === 'static' && container.style) {
              container.style.position = 'relative';
            }
          } catch (_e) {}
        }
        ctrlEl = document.createElement('div');
        ctrlEl.setAttribute(THOUGHT_CTRL_ATTR, '1');
        ctrlEl.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
        ctrlEl.className = 'kd-thought-ctrl';
        ctrlEl.addEventListener('click', (e) => {
          const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-kd-th-act]') : null;
          if (!btn) return;
          e.preventDefault();
          e.stopPropagation();
          const thAct = btn.getAttribute('data-kd-th-act');
          const curSt = getPanelState(scrollDiv);
          const origNodes = getThoughtOrigNodes(scrollDiv);
          if (!origNodes.length) return;
          const inner = origNodes.length === 1 ? origNodes[0] : origNodes;
          if (thAct === 'mode') {
            const nextMode = btn.getAttribute('data-kd-th-mode');
            if (nextMode === 'translated' || nextMode === 'bilingual' || nextMode === 'original') {
              curSt.viewMode = nextMode;
              renderThoughtOverlay(container, scrollDiv, inner, curSt);
            }
          } else if (thAct === 'retry') {
            curSt.signature = '';
            void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
          } else if (thAct === 'translate-now') {
            curSt.awaitingManual = false;
            curSt.signature = '';
            void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { manualTrigger: true });
          } else if (thAct === 'model-menu') {
            openThoughtModelMenu(btn, container, scrollDiv, inner, curSt);
          }
        });
        container.appendChild(ctrlEl);
      }
      st.ctrlEl = ctrlEl;
      return ctrlEl;
    }

    function removeThoughtCtrl(st) {
      if (st && st.ctrlEl) {
        if (activeThoughtMenuAnchor && st.ctrlEl.contains && st.ctrlEl.contains(activeThoughtMenuAnchor)) {
          closeThoughtModelMenu();
        }
        try {
          st.ctrlEl.remove();
        } catch (_e) {}
        st.ctrlEl = null;
        st.lastCtrlKey = '';
      }
    }

    function formatShortThoughtErr(msg) {
      const raw = String(msg || '').trim();
      if (!raw) return '翻译失败';
      if (/超时|timeout|abort/i.test(raw)) return '翻译超时';
      const m = raw.match(/HTTP\s*(\d{3})/i);
      if (m) return `翻译失败(${m[1]})`;
      if (/未就绪|会话/i.test(raw)) return '等待连接';
      return '翻译失败';
    }

    function renderThoughtCtrl(container, scrollDiv, innerBox, st) {
      if (!container || !st) return;
      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const blocks = st.lastBlocks || [];
      const hasAnyTranslated = blocks.some(
        (b) =>
          b.type !== 'pre' &&
          blockNeedsTranslation(b.text) &&
          getCachedThoughtBlock(b.text, engine, scope) !== null
      );
      if (!hasAnyTranslated && !st.updating && st.status !== 'error' && !st.awaitingManual) {
        removeThoughtCtrl(st);
        return;
      }

      const ctrlEl = getOrCreateCtrlEl(container, scrollDiv, st);
      ctrlEl.style.display = '';
      ctrlEl.dataset.theme = getCurrentTheme();
      const firstEl = container.firstElementChild;
      const hasTrailing = Boolean(
        firstEl &&
          firstEl !== st.lastBtn &&
          typeof firstEl.contains === 'function' &&
          firstEl.contains(st.lastBtn) &&
          firstEl.children &&
          firstEl.children.length > 1
      );
      if (ctrlEl.classList) {
        ctrlEl.classList.toggle('kd-has-trailing', hasTrailing);
      }

      // 修复单向门 Bug：无论当前是 AI 模型还是免费在线翻译，始终保留切换菜单入口，点击即可双向切换！
      const modelMeta = engine === 'model' ? resolveCurrentModelButtonMeta(st) : { short: '免费翻译', full: '免费在线翻译' };
      const modelBtnHtml = `<button type="button" class="kd-thought-tab kd-thought-model-btn" data-kd-th-act="model-menu" title="切换思考翻译方式与模型（当前：${esc(modelMeta.full)}）">${esc(modelMeta.short)} ▾</button>`;

      const ctrlKey = `${scope}|${getThoughtTranslateTrigger()}|${hasAnyTranslated ? 1 : 0}|${st.updating ? 1 : 0}|${st.awaitingManual ? 1 : 0}|${st.status}|${st.errorMsg || ''}|${st.viewMode}|${modelMeta.short}|${hasTrailing ? 1 : 0}`;
      if (st.lastCtrlKey === ctrlKey) return;
      st.lastCtrlKey = ctrlKey;

      let html = '';
      if (!hasAnyTranslated) {
        if (st.updating) {
          html = `${modelBtnHtml}<span class="kd-thought-ctrl-state loading">翻译中…</span>`;
        } else if (st.status === 'error') {
          html =
            `${modelBtnHtml}<span class="kd-thought-ctrl-state err" title="${esc(st.errorMsg || '翻译失败')}">${esc(formatShortThoughtErr(st.errorMsg))}</span>` +
            `<button type="button" class="kd-thought-tab" data-kd-th-act="retry" title="${esc(st.errorMsg || '重试')}">重试</button>`;
        } else if (st.awaitingManual) {
          html =
            `${modelBtnHtml}<button type="button" class="kd-thought-tab" data-kd-th-act="translate-now" title="翻译此思考块">翻译</button>`;
        }
      } else {
        let prefix = modelBtnHtml;
        if (st.updating) {
          prefix += '<span class="kd-thought-ctrl-state loading">翻译中…</span>';
        } else if (st.status === 'error') {
          prefix += `<button type="button" class="kd-thought-tab err" data-kd-th-act="retry" title="${esc(st.errorMsg || '重试')}">重试</button>`;
        } else if (st.awaitingManual) {
          prefix +=
            '<button type="button" class="kd-thought-tab" data-kd-th-act="translate-now" title="翻译新增思考内容">翻译</button>';
        }
        const trTitle = st.modelLabel ? ` title="由 ${esc(st.modelLabel)} 翻译"` : '';
        html =
          prefix +
          `<button type="button" class="kd-thought-tab${st.viewMode === 'translated' ? ' on' : ''}" data-kd-th-act="mode" data-kd-th-mode="translated"${trTitle}>译文</button>` +
          `<button type="button" class="kd-thought-tab${st.viewMode === 'bilingual' ? ' on' : ''}" data-kd-th-act="mode" data-kd-th-mode="bilingual">双语</button>` +
          `<button type="button" class="kd-thought-tab${st.viewMode === 'original' ? ' on' : ''}" data-kd-th-act="mode" data-kd-th-mode="original">原文</button>`;
      }
      ctrlEl.innerHTML = html;
    }

    function getOrCreateTransWrap(scrollDiv) {
      let wrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.setAttribute(THOUGHT_ATTR, '1');
        wrap.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
        wrap.className = 'kd-thought-trans-wrap';
        const bodyEl = document.createElement('div');
        bodyEl.className = 'kd-thought-body';
        wrap.appendChild(bodyEl);
        scrollDiv.appendChild(wrap);
      } else {
        wrap.setAttribute?.(LOCALIZATION_SKIP_ATTR, 'true');
      }
      activeThoughtScrolls.add(scrollDiv);
      let bodyEl = Array.from(wrap.children || []).find((c) => c && c.classList?.contains('kd-thought-body'));
      if (!bodyEl) {
        bodyEl = document.createElement('div');
        bodyEl.className = 'kd-thought-body';
        wrap.appendChild(bodyEl);
      }
      return { wrap, bodyEl };
    }

    function patchThoughtBody(bodyEl, blocks, st) {
      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const items = [];
      for (const b of blocks) {
        if (b.type === 'pre') {
          items.push({
            tag: 'PRE',
            cls: 'kd-th-pre',
            segKey: `pre\u0000${b.raw}`,
            isText: true,
            content: b.raw,
          });
          continue;
        }
        const needsTrans = blockNeedsTranslation(b.text);
        const tr = needsTrans ? getCachedThoughtBlock(b.text, engine, scope) : null;
        const isPending = needsTrans && tr === null && Boolean(st.updating);
        const rawDisplay = String(tr !== null ? tr : b.text);
        const segParts = rawDisplay.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
        const parts = segParts.length ? segParts : [rawDisplay];
        const tag = b.type === 'quote' ? 'BLOCKQUOTE' : b.type === 'h' || b.type === 'li' ? 'DIV' : 'P';
        const baseCls =
          b.type === 'h' ? 'kd-th-h' : b.type === 'li' ? 'kd-th-li' : b.type === 'quote' ? 'kd-th-quote' : 'kd-th-p';
        const cls = isPending ? `${baseCls} kd-th-pending` : baseCls;
        const codesKey = Array.isArray(b.codes) && b.codes.length ? `\u0000C:${b.codes.join('\u0001')}` : '';
        for (let pIdx = 0; pIdx < parts.length; pIdx++) {
          const partText = parts[pIdx];
          const displayHtml = formatTranslatedInlineHtml(partText, b.codes);
          const statePrefix = tr !== null ? `T:${partText}` : isPending ? `P:${partText}` : `O:${partText}`;
          const segKey = `${scope}\u0000${b.type}\u0000${pIdx}\u0000${statePrefix}${codesKey}`;
          items.push({
            tag,
            cls,
            segKey,
            isText: false,
            content: displayHtml,
          });
        }
      }

      const existingNodes = Array.from(bodyEl.children || []);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const cur = existingNodes[i];
        if (cur && cur.tagName === item.tag && cur.dataset && cur.dataset.kdSegKey === item.segKey) {
          continue;
        }
        if (cur && cur.tagName === item.tag) {
          const prevKey = cur.dataset ? String(cur.dataset.kdSegKey || '') : '';
          const becameTranslated = prevKey.includes('\u0000P:') && item.segKey.includes('\u0000T:');
          cur.className = becameTranslated ? `${item.cls} kd-th-reveal` : item.cls;
          if (!cur.dataset) cur.dataset = {};
          cur.dataset.kdSegKey = item.segKey;
          if (item.isText) cur.textContent = item.content;
          else cur.innerHTML = item.content;
        } else {
          const el = document.createElement(item.tag.toLowerCase());
          el.className = item.cls;
          if (!el.dataset) el.dataset = {};
          el.dataset.kdSegKey = item.segKey;
          if (item.isText) el.textContent = item.content;
          else el.innerHTML = item.content;
          if (cur) {
            bodyEl.insertBefore(el, cur);
            cur.remove();
            existingNodes[i] = el;
          } else {
            bodyEl.appendChild(el);
          }
        }
      }

      const afterChildren = Array.from(bodyEl.children || []);
      for (let i = afterChildren.length - 1; i >= items.length; i--) {
        afterChildren[i].remove();
      }
    }

    function renderThoughtOverlay(container, scrollDiv, innerBox, st) {
      ensureThoughtTranslateStyles();
      renderThoughtCtrl(container, scrollDiv, innerBox, st);

      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const blocks = st.lastBlocks || [];
      const hasAnyTranslated = blocks.some(
        (b) =>
          b.type !== 'pre' &&
          blockNeedsTranslation(b.text) &&
          getCachedThoughtBlock(b.text, engine, scope) !== null
      );
      const existingWrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      const origNodes = Array.isArray(innerBox) ? innerBox : innerBox ? [innerBox] : [];

      if (!hasAnyTranslated) {
        for (const origNode of origNodes) {
          if (origNode.classList) {
            origNode.classList.remove(THOUGHT_ORIG_HIDDEN_CLS);
          }
        }
        if (existingWrap) {
          existingWrap.style.display = 'none';
          existingWrap.style.minHeight = '';
        }
        return;
      }

      const prevScrollTop = typeof scrollDiv.scrollTop === 'number' ? scrollDiv.scrollTop : null;
      if (st.viewMode === 'translated') {
        sampleOrigMetrics(scrollDiv, innerBox, st);
      }

      const effectiveHideOriginal = hasAnyTranslated && st.viewMode === 'translated';
      const { wrap, bodyEl } = getOrCreateTransWrap(scrollDiv);

      if (st.origStyle) {
        if (st.origStyle.paddingLeft) wrap.style.paddingLeft = st.origStyle.paddingLeft;
        if (st.origStyle.fontSize) wrap.style.fontSize = st.origStyle.fontSize;
        if (st.origStyle.lineHeight) wrap.style.lineHeight = st.origStyle.lineHeight;
      }
      wrap.style.minHeight = effectiveHideOriginal && st.lockedMinHeight > 0 ? `${st.lockedMinHeight}px` : '';
      if (wrap.classList) {
        wrap.classList.toggle('kd-bilingual', st.viewMode === 'bilingual');
      }

      if (st.viewMode === 'original') {
        wrap.style.display = 'none';
      } else {
        wrap.style.display = '';
        patchThoughtBody(bodyEl, blocks, st);
      }

      for (const origNode of origNodes) {
        if (origNode.classList) {
          origNode.classList.toggle(THOUGHT_ORIG_HIDDEN_CLS, effectiveHideOriginal);
        }
      }
      if (prevScrollTop !== null && scrollDiv.scrollTop !== prevScrollTop) {
        scrollDiv.scrollTop = prevScrollTop;
      }
    }

    function restoreThoughtPanelToOriginal(scrollDiv, { removeDom = false } = {}) {
      if (!scrollDiv) return;
      for (const origNode of getThoughtOrigNodes(scrollDiv)) {
        if (origNode && origNode.classList) {
          origNode.classList.remove(THOUGHT_ORIG_HIDDEN_CLS);
        }
      }
      const wrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      if (wrap) {
        if (removeDom) {
          try { wrap.remove(); } catch (_e) {}
        } else {
          wrap.style.display = 'none';
          wrap.style.minHeight = '';
        }
      }
      const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
      if (st) {
        if (st.streamTimer) {
          clearTimeout(st.streamTimer);
          st.streamTimer = null;
        }
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
        if (st.followUpTimer) {
          clearTimeout(st.followUpTimer);
          st.followUpTimer = null;
        }
        if (st.abortController) {
          try { st.abortController.abort(); } catch (_e) {}
          st.abortController = null;
        }
        removeThoughtCtrl(st);
        st.reqSeq++;
        st.updating = false;
        st.dirtyWhileUpdating = false;
        st.partialDeferred = false;
        st.lastTailText = '';
        st.lastTailChangedAt = 0;
        st.awaitingManual = false;
        st.signature = '';
        st.lockedMinHeight = 0;
      }
    }

    function applyThoughtAutoTranslateState() {
      const curEngine = getThoughtTranslateEngine();
      const curScope = getThoughtCacheScope(curEngine);
      const cfgChanged = Boolean(lastThoughtScopeKey && lastThoughtScopeKey !== curScope);
      lastThoughtScopeKey = curScope;

      if (!isThoughtAutoTranslateEnabled()) {
        closeThoughtModelMenu();
        for (const scrollDiv of Array.from(activeThoughtScrolls)) {
          if (!scrollDiv.isConnected) {
            const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
            if (st) removeThoughtCtrl(st);
            activeThoughtScrolls.delete(scrollDiv);
            continue;
          }
          restoreThoughtPanelToOriginal(scrollDiv);
        }
      } else {
        if (cfgChanged) {
          for (const scrollDiv of Array.from(activeThoughtScrolls)) {
            const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
            if (st) {
              st.signature = '';
              st.modelLabel = '';
              st.awaitingManual = false;
              st.status = 'idle';
            }
          }
        }
        scheduleThoughtScan(cfgChanged ? 10 : 60);
      }
    }

    async function processThoughtPanel(
      container,
      scrollDiv,
      innerBox,
      btn,
      { force = false, fromDebounce = false, manualTrigger = false } = {}
    ) {
      if (destroyed) return;
      if (!isThoughtAutoTranslateEnabled()) {
        restoreThoughtPanelToOriginal(scrollDiv);
        return;
      }
      if (!btn || btn.getAttribute?.('aria-expanded') !== 'true') {
        restoreThoughtPanelToOriginal(scrollDiv);
        return;
      }
      const st = getPanelState(scrollDiv);
      st.container = container;
      st.lastBtn = btn;
      activeThoughtScrolls.add(scrollDiv);
      ensureLocalThoughtObserver(container, scrollDiv);
      scrollDiv.setAttribute?.(LOCALIZATION_SKIP_ATTR, 'true');

      const scheduleStreamRetry = (delayMs) => {
        if (destroyed || st.streamTimer) return;
        st.streamTimer = setTimeout(() => {
          st.streamTimer = null;
          if (destroyed || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
          const freshOrig = getThoughtOrigNodes(scrollDiv);
          if (!freshOrig.length) return;
          const freshInner = freshOrig.length === 1 ? freshOrig[0] : freshOrig;
          void processThoughtPanel(container, scrollDiv, freshInner, btn, { fromDebounce: true, manualTrigger });
        }, delayMs);
      };

      const getTailSettleMs = (txt) => (/[.!?。！？:：)\]"'”’]\s*$/.test(String(txt || '')) ? 650 : 1150);

      const scheduleTailSettle = (delayMs) => {
        if (destroyed || st.tailTimer) return;
        st.tailTimer = setTimeout(() => {
          st.tailTimer = null;
          if (destroyed || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
          const freshOrig = getThoughtOrigNodes(scrollDiv);
          if (!freshOrig.length) return;
          const freshInner = freshOrig.length === 1 ? freshOrig[0] : freshOrig;
          void processThoughtPanel(container, scrollDiv, freshInner, btn, { fromDebounce: true, manualTrigger });
        }, delayMs);
      };

      const blocks = extractThoughtBlocks(innerBox);
      if (!blocks.length || !shouldTranslateBlocks(blocks)) {
        return;
      }

      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const textItems = blocks.filter((b) => b.type !== 'pre').map((b) => b.text);
      const translatableItems = textItems.filter((t) => blockNeedsTranslation(t));
      const tailText = textItems.length >= 2 ? textItems[textItems.length - 1] : '';
      if (tailText !== st.lastTailText) {
        st.lastTailText = tailText;
        st.lastTailChangedAt = Date.now();
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
      }
      const btnText = getThoughtTriggerLabel(btn);
      const isStreaming = THOUGHT_STREAMING_RE.test(btnText);
      const signature = `${scope}\u0000${isStreaming ? 'S' : 'F'}\u0000${textItems.join('\n\u0000\n')}`;
      if (
        !force &&
        !manualTrigger &&
        !st.partialDeferred &&
        signature === st.signature &&
        (st.status === 'ready' || st.updating)
      ) {
        return;
      }

      if (st.updating && !force && !manualTrigger) {
        st.lastBlocks = blocks;
        st.dirtyWhileUpdating = true;
        const hasAnyCached = blocks.some(
          (b) =>
            b.type !== 'pre' &&
            blockNeedsTranslation(b.text) &&
            getCachedThoughtBlock(b.text, engine, scope) !== null
        );
        if (hasAnyCached) {
          renderThoughtOverlay(container, scrollDiv, innerBox, st);
        }
        return;
      }

      st.lastBlocks = blocks;
      const missingSet = new Set();
      for (const t of translatableItems) {
        if (t && getCachedThoughtBlock(t, engine, scope) === null) missingSet.add(t);
      }

      // 全部命中当前模型/引擎缓存：0ms 同步渲染
      if (missingSet.size === 0) {
        if (st.streamTimer) {
          clearTimeout(st.streamTimer);
          st.streamTimer = null;
        }
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
        st.followUpTries = 0;
        st.dirtyWhileUpdating = false;
        st.partialDeferred = false;
        st.signature = signature;
        st.updating = false;
        st.awaitingManual = false;
        st.status = 'ready';
        st.errorMsg = '';
        renderThoughtOverlay(container, scrollDiv, innerBox, st);
        return;
      }

      // 只要处于展开状态均自动翻译；流式阶段优先翻已定型段，若仅剩末段且已静默停笔达到收敛阈值则立即补译末段
      let targetItems = Array.from(missingSet);
      if (isStreaming && !force) {
        if (textItems.length >= 2) {
          const settledItems = textItems.slice(0, -1).filter((t) => blockNeedsTranslation(t));
          const settledMissing = [];
          const seenSettled = new Set();
          for (const t of settledItems) {
            if (t && !seenSettled.has(t) && getCachedThoughtBlock(t, engine, scope) === null) {
              seenSettled.add(t);
              settledMissing.push(t);
            }
          }
          if (settledMissing.length === 0) {
            if (!tailText || !missingSet.has(tailText)) {
              st.partialDeferred = false;
              return;
            }
            const settleMs = getTailSettleMs(tailText);
            const idleMs = Date.now() - (st.lastTailChangedAt || 0);
            if (idleMs < settleMs) {
              st.partialDeferred = true;
              scheduleTailSettle(Math.max(120, settleMs - idleMs));
              return;
            }
            targetItems = [tailText];
          } else {
            if (!fromDebounce) {
              scheduleStreamRetry(150);
              return;
            }
            targetItems = settledMissing;
          }
        } else if (!fromDebounce) {
          scheduleStreamRetry(700);
          return;
        }
      }

      if (st.streamTimer) {
        clearTimeout(st.streamTimer);
        st.streamTimer = null;
      }
      if (st.tailTimer) {
        clearTimeout(st.tailTimer);
        st.tailTimer = null;
      }
      if (st.followUpTimer) {
        clearTimeout(st.followUpTimer);
        st.followUpTimer = null;
      }
      if (st.abortController) {
        try {
          st.abortController.abort();
        } catch (_e) {}
      }
      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      st.abortController = abortCtrl;
      st.signature = signature;
      st.partialDeferred = targetItems.length < missingSet.size;
      st.awaitingManual = false;
      st.dirtyWhileUpdating = false;
      st.updating = true;
      st.errorMsg = '';
      const mySeq = ++st.reqSeq;
      renderThoughtOverlay(container, scrollDiv, innerBox, st);

      try {
        const res = await requestThoughtTranslation(targetItems, {
          signal: abortCtrl ? abortCtrl.signal : null,
          isCancelled: () => destroyed || mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled(),
          onPartial: (pairs, meta) => {
            if (destroyed || mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
            for (const p of pairs) {
              if (p && typeof p.dst === 'string' && p.dst.trim() && !isUntranslatedThoughtEcho(p.src, p.dst)) {
                setCachedThoughtBlock(p.src, p.dst, engine, scope);
              }
            }
            if (meta?.modelLabel) st.modelLabel = String(meta.modelLabel);
            renderThoughtOverlay(container, scrollDiv, innerBox, st);
          },
        });
        if (destroyed || mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
        const usedEngine = res?.engine === 'google' ? 'google' : engine;
        const usedScope = usedEngine === engine ? scope : getThoughtCacheScope(usedEngine);
        const translatedList = Array.isArray(res?.translations) ? res.translations : [];
        for (let i = 0; i < targetItems.length; i++) {
          if (
            typeof translatedList[i] === 'string' &&
            translatedList[i].trim() &&
            !isUntranslatedThoughtEcho(targetItems[i], translatedList[i])
          ) {
            setCachedThoughtBlock(targetItems[i], translatedList[i], usedEngine, usedScope);
          }
        }
        st.updating = false;
        st.status = 'ready';
        st.errorMsg = '';
        if (res?.modelLabel) st.modelLabel = String(res.modelLabel);
        st.dirtyWhileUpdating = false;

        const freshOrigAfter = getThoughtOrigNodes(scrollDiv);
        const freshInnerAfter =
          freshOrigAfter.length > 0 ? (freshOrigAfter.length === 1 ? freshOrigAfter[0] : freshOrigAfter) : innerBox;
        const latestBlocks = extractThoughtBlocks(freshInnerAfter);
        st.lastBlocks = latestBlocks;
        renderThoughtOverlay(container, scrollDiv, freshInnerAfter, st);

        const latestHasMissing = latestBlocks.some(
          (b) =>
            b.type !== 'pre' &&
            blockNeedsTranslation(b.text) &&
            getCachedThoughtBlock(b.text, usedEngine, usedScope) === null
        );
        const latestBtnText = getThoughtTriggerLabel(btn);
        const latestStreaming = THOUGHT_STREAMING_RE.test(latestBtnText);
        const latestTextItems = latestBlocks.filter((b) => b.type !== 'pre').map((b) => b.text);
        const latestTailText = latestTextItems.length >= 2 ? latestTextItems[latestTextItems.length - 1] : '';
        if (latestTailText !== st.lastTailText) {
          st.lastTailText = latestTailText;
          st.lastTailChangedAt = Date.now();
        }
        const latestSettledItems =
          latestStreaming && latestTextItems.length >= 2
            ? latestTextItems.slice(0, -1).filter((t) => blockNeedsTranslation(t))
            : latestTextItems.filter((t) => blockNeedsTranslation(t));
        const latestHasSettledMissing = latestSettledItems.some(
          (t) => getCachedThoughtBlock(t, usedEngine, usedScope) === null
        );

        if (!latestStreaming && latestHasMissing && (st.followUpTries || 0) < 3) {
          st.partialDeferred = false;
          st.followUpTries = (st.followUpTries || 0) + 1;
          st.signature = '';
          if (st.followUpTimer) {
            clearTimeout(st.followUpTimer);
            st.followUpTimer = null;
          }
          st.followUpTimer = setTimeout(() => {
            st.followUpTimer = null;
            if (!destroyed && scrollDiv.isConnected && isThoughtAutoTranslateEnabled()) {
              const freshOrig = getThoughtOrigNodes(scrollDiv);
              if (!freshOrig.length) return;
              const freshInner = freshOrig.length === 1 ? freshOrig[0] : freshOrig;
              void processThoughtPanel(container, scrollDiv, freshInner, btn, { manualTrigger: true });
            }
          }, 60);
        } else if (latestStreaming && latestHasSettledMissing) {
          st.partialDeferred = true;
          st.followUpTries = 0;
          if (!st.streamTimer) {
            scheduleStreamRetry(150);
          }
        } else if (latestStreaming && latestHasMissing) {
          st.partialDeferred = true;
          st.followUpTries = 0;
          if (latestTextItems.length >= 2) {
            const settleMs = getTailSettleMs(latestTailText);
            const remaining = Math.max(120, settleMs - (Date.now() - (st.lastTailChangedAt || 0)));
            scheduleTailSettle(remaining);
          } else if (!st.streamTimer) {
            scheduleStreamRetry(700);
          }
        } else {
          st.partialDeferred = false;
          st.followUpTries = 0;
        }
      } catch (err) {
        if (err && (err.aborted || err.name === 'AbortError')) return;
        if (destroyed || mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
        st.updating = false;
        st.dirtyWhileUpdating = false;
        st.status = 'error';
        st.errorMsg = err?.message || '翻译失败';
        renderThoughtOverlay(container, scrollDiv, innerBox, st);
      }
    }

    let pendingFullThoughtScan = false;
    const dirtyThoughtScrolls = new Set();

    function cleanupCollapsedThoughtScroll(sd) {
      const st = thoughtPanelStates && thoughtPanelStates.get(sd);
      if (st) {
        if (st.streamTimer) {
          clearTimeout(st.streamTimer);
          st.streamTimer = null;
        }
        if (st.tailTimer) {
          clearTimeout(st.tailTimer);
          st.tailTimer = null;
        }
        if (st.followUpTimer) {
          clearTimeout(st.followUpTimer);
          st.followUpTimer = null;
        }
        if (st.abortController) {
          try {
            st.abortController.abort();
          } catch (_e) {}
          st.abortController = null;
        }
        removeThoughtCtrl(st);
        st.reqSeq++;
        st.updating = false;
        st.dirtyWhileUpdating = false;
        st.partialDeferred = false;
        st.lastTailText = '';
        st.lastTailChangedAt = 0;
        // 复位呈现签名但保留译文缓存，再次展开同一复用 DOM 节点时 0ms 重建工具栏与译文
        st.signature = '';
      }
      activeThoughtScrolls.delete(sd);
      pendingEmptyThoughtScrolls.delete(sd);
    }

    function scanExpandedThoughts({ onlyScrolls = null } = {}) {
      if (destroyed) return;
      if (onlyScrolls && onlyScrolls.size > 0) {
        let needFullFallback = false;
        let touched = false;
        for (const sd of onlyScrolls) {
          const st = thoughtPanelStates && thoughtPanelStates.get(sd);
          const pendingMeta = pendingEmptyThoughtScrolls.get(sd);
          const container = st?.container || pendingMeta?.container || null;
          const btn = st?.lastBtn || pendingMeta?.btn || null;
          const btnStillOpen = Boolean(btn && btn.isConnected && btn.getAttribute?.('aria-expanded') === 'true');
          if (!sd || !sd.isConnected || !btnStillOpen || !container) {
            cleanupCollapsedThoughtScroll(sd);
            touched = true;
            // 按钮仍展开但旧 scrollDiv 已被 React 替换时退回一次全量发现
            if (btnStillOpen) needFullFallback = true;
            continue;
          }
          if (sd.hidden || sd.style?.display === 'none') continue;
          if (!isThoughtPrefsReady()) {
            reloadHostState({ force: true });
            return;
          }
          if (!isThoughtAutoTranslateEnabled()) return;
          const origNodes = getThoughtOrigNodes(sd);
          if (!origNodes.length) {
            pendingEmptyThoughtScrolls.set(sd, { container, btn });
            ensureLocalThoughtObserver(container, sd);
            continue;
          }
          pendingEmptyThoughtScrolls.delete(sd);
          const innerBox = origNodes.length === 1 ? origNodes[0] : origNodes;
          void processThoughtPanel(container, sd, innerBox, btn);
        }
        if (touched) syncLocalThoughtObservers();
        if (!needFullFallback) return;
      }

      for (const sd of Array.from(activeThoughtScrolls)) {
        const st = thoughtPanelStates && thoughtPanelStates.get(sd);
        const stillExpanded = Boolean(
          sd &&
            sd.isConnected &&
            st?.lastBtn &&
            st.lastBtn.isConnected &&
            st.lastBtn.getAttribute?.('aria-expanded') === 'true'
        );
        if (!stillExpanded) {
          cleanupCollapsedThoughtScroll(sd);
        }
      }
      for (const [sd, meta] of Array.from(pendingEmptyThoughtScrolls.entries())) {
        const stillOpen = Boolean(
          sd && sd.isConnected && meta?.btn && meta.btn.isConnected && meta.btn.getAttribute?.('aria-expanded') === 'true'
        );
        if (!stillOpen) {
          pendingEmptyThoughtScrolls.delete(sd);
        }
      }
      syncLocalThoughtObservers();
      if (!isThoughtPrefsReady()) {
        reloadHostState({ force: true });
        return;
      }
      if (!isThoughtAutoTranslateEnabled()) return;
      const panels = findExpandedThoughtPanels();
      for (const { container, btn, scrollDiv, innerBox } of panels) {
        void processThoughtPanel(container, scrollDiv, innerBox, btn);
      }
    }

    function scheduleThoughtScan(delayMs = 60, { full = true } = {}) {
      if (destroyed) return;
      if (full) pendingFullThoughtScan = true;
      if (thoughtScanTimer) return;
      thoughtScanTimer = setTimeout(() => {
        thoughtScanTimer = null;
        if (destroyed) return;
        const runFull = pendingFullThoughtScan || dirtyThoughtScrolls.size === 0;
        const batch = runFull ? null : new Set(dirtyThoughtScrolls);
        pendingFullThoughtScan = false;
        dirtyThoughtScrolls.clear();
        scanExpandedThoughts(runFull ? {} : { onlyScrolls: batch });
      }, delayMs);
    }


    const THOUGHT_NOISE_SEL =
      '[data-testid="planner-response-text"], [data-testid="agent-input-box"], [role="tooltip"], .monaco-editor';
    const THOUGHT_TRIGGER_HINT_SEL = '[data-testid="thinking-collapsible-trigger"], button[aria-expanded="true"]';

    function findActiveThoughtScroll(el) {
      if (!el) return null;
      if (activeThoughtScrolls.size > 0 && thoughtPanelStates) {
        for (const sd of activeThoughtScrolls) {
          const st = thoughtPanelStates.get(sd);
          if (
            (st?.container && typeof st.container.contains === 'function' && st.container.contains(el)) ||
            (typeof sd.contains === 'function' && sd.contains(el))
          ) {
            return sd;
          }
        }
      }
      if (pendingEmptyThoughtScrolls.size > 0) {
        for (const [sd, meta] of pendingEmptyThoughtScrolls.entries()) {
          if (
            (meta?.container && typeof meta.container.contains === 'function' && meta.container.contains(el)) ||
            (typeof sd.contains === 'function' && sd.contains(el))
          ) {
            return sd;
          }
        }
      }
      return null;
    }

    function nodeHasThoughtTrigger(n) {
      if (!n || n.nodeType !== 1 || isOwnNode(n)) return false;
      if (typeof n.matches === 'function' && n.matches(THOUGHT_TRIGGER_HINT_SEL)) {
        return n.getAttribute?.('data-testid') === 'thinking-collapsible-trigger' || isThoughtTriggerButton(n);
      }
      if (typeof n.querySelectorAll === 'function') {
        const btns = n.querySelectorAll(THOUGHT_TRIGGER_HINT_SEL);
        for (const b of btns) {
          if (b && (b.getAttribute?.('data-testid') === 'thinking-collapsible-trigger' || isThoughtTriggerButton(b))) {
            return true;
          }
        }
        return false;
      }
      return false;
    }

    function isPageRootOrTurnList(el) {
      if (!el) return true;
      if (el === document.body || el === document.documentElement) return true;
      const tid = el.getAttribute?.('data-testid');
      if (tid === 'conversation-view' || tid === 'agent-response') return true;
      if (el.getAttribute?.('data-step-list') === 'true') return true;
      return false;
    }

    function hasNearbyThoughtTrigger(el) {
      let cur = el;
      for (let depth = 0; cur && depth < 3; depth++) {
        if (isPageRootOrTurnList(cur)) break;
        if (nodeHasThoughtTrigger(cur)) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    const handleThoughtMutations = (records) => {
      if (destroyed || !Array.isArray(records)) return;
      let needThought = false;
      let needFull = false;
      let urgentThought = false;
      for (const r of records) {
        if (needFull && urgentThought) break;
        const rawTarget = r.target && r.target.nodeType === 3 ? r.target.parentElement : r.target;
        if (!rawTarget || isOwnNode(rawTarget)) continue;
        if (typeof rawTarget.closest === 'function' && rawTarget.closest(THOUGHT_NOISE_SEL)) continue;
        if (r.type === 'characterData') {
          const hitSd = findActiveThoughtScroll(rawTarget);
          if (hitSd) {
            dirtyThoughtScrolls.add(hitSd);
            needThought = true;
          }
          continue;
        }
        if (r.type === 'attributes') {
          if (
            (r.attributeName === 'class' || r.attributeName === 'style') &&
            (activeThoughtScrolls.has(r.target) || (r.target.parentElement && activeThoughtScrolls.has(r.target.parentElement)))
          ) {
            continue;
          }
          if (r.attributeName === 'aria-expanded') {
            if (rawTarget.tagName === 'BUTTON' && isThoughtTriggerButton(rawTarget)) {
              needThought = true;
              needFull = true;
              urgentThought = true;
            }
            continue;
          }
          // 放行思考面板的 hidden / style / data-testid 显隐变化（如初始 hidden 滚动区切可见）
          if (
            !needFull &&
            (r.attributeName === 'hidden' || r.attributeName === 'style' || r.attributeName === 'data-testid')
          ) {
            const hitSd = findActiveThoughtScroll(rawTarget);
            if (hitSd) {
              dirtyThoughtScrolls.add(hitSd);
              needThought = true;
            } else if (hasNearbyThoughtTrigger(rawTarget)) {
              needThought = true;
              needFull = true;
            }
          }
          continue;
        }
        if (r.type === 'childList') {
          if (needFull) continue;
          const added = r.addedNodes || [];
          const removed = r.removedNodes || [];
          const changed = [...Array.from(added), ...Array.from(removed)];
          if (changed.length > 0 && changed.every((n) => isOwnNode(n))) continue;

          const hitSd = findActiveThoughtScroll(rawTarget);
          if (hitSd) {
            dirtyThoughtScrolls.add(hitSd);
            needThought = true;
            continue;
          }
          if ((activeThoughtScrolls.size > 0 || pendingEmptyThoughtScrolls.size > 0) && removed.length > 0) {
            let foundDetached = false;
            for (const sd of activeThoughtScrolls) {
              if (!sd || !sd.isConnected) {
                dirtyThoughtScrolls.add(sd);
                foundDetached = true;
              }
            }
            for (const sd of pendingEmptyThoughtScrolls.keys()) {
              if (!sd || !sd.isConnected) {
                dirtyThoughtScrolls.add(sd);
                foundDetached = true;
              }
            }
            if (foundDetached) {
              needThought = true;
              continue;
            }
          }
          // 向上回溯最多 2 层检查是否位于思考块容器内（兼容先挂空 scrollDiv 后插正文与单测仅传 target）
          if (hasNearbyThoughtTrigger(rawTarget)) {
            needThought = true;
            needFull = true;
            continue;
          }
          for (const n of added) {
            if (nodeHasThoughtTrigger(n)) {
              needThought = true;
              needFull = true;
              break;
            }
          }
        }
      }
      if (needThought) scheduleThoughtScan(urgentThought ? 20 : 60, { full: needFull });
    };

    let unsubThoughtTheme = null;
    if (window.__kupaRuntime?.theme && typeof window.__kupaRuntime.theme.subscribe === 'function') {
      unsubThoughtTheme = window.__kupaRuntime.theme.subscribe((nextTheme) => {
        if (destroyed) return;
        const t = nextTheme || getCurrentTheme();
        if (activeThoughtMenuEl) activeThoughtMenuEl.dataset.theme = t;
        for (const sd of activeThoughtScrolls) {
          const st = thoughtPanelStates && thoughtPanelStates.get(sd);
          if (st?.ctrlEl) st.ctrlEl.dataset.theme = t;
        }
      });
    }

    // 仅在独立运行（未挂载 renderer-widget 共享观测器）时自行创建 MutationObserver，避免双全树监听
    let standaloneObserver = null;
    let cancelThoughtRootWait = null;
    if (!window.__kupaDesktopHost && typeof MutationObserver === 'function') {
      standaloneObserver = new MutationObserver(handleThoughtMutations);
      const startStandaloneObserver = (targetRoot) => {
        if (destroyed || !targetRoot || !standaloneObserver) return;
        standaloneObserver.observe(targetRoot, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'data-cascade-id', 'data-testid', 'aria-expanded'],
        });
      };
      if (document.documentElement) {
        startStandaloneObserver(document.documentElement);
      } else if (window.__kupaRuntime?.waitForRoot) {
        cancelThoughtRootWait = window.__kupaRuntime.waitForRoot(startStandaloneObserver);
      }
    }

    const onOutsidePointerDown = (e) => {
      if (!activeThoughtMenuEl) return;
      const t = e.target;
      const insideMenu = t === activeThoughtMenuEl || (typeof activeThoughtMenuEl.contains === 'function' && activeThoughtMenuEl.contains(t));
      const onAnchor = t && typeof t.closest === 'function' && t.closest('[data-kd-th-act="model-menu"]');
      if (!insideMenu && !onAnchor) closeThoughtModelMenu();
    };
    const onWindowBlur = () => {
      closeThoughtModelMenu();
    };
    const onDocKeyDown = (e) => {
      if (e.key === 'Escape' && activeThoughtMenuEl) {
        closeThoughtModelMenu();
      }
    };
    const onDocClick = (e) => {
      if (destroyed) return;
      const target = e.target;
      if (target && typeof target.closest === 'function' && target.closest(`[${THOUGHT_CTRL_ATTR}="1"]`)) {
        return;
      }
      const btn = target && typeof target.closest === 'function' ? target.closest('button') : null;
      if (!btn || !isThoughtTriggerButton(btn)) return;
      setTimeout(() => {
        if (!destroyed) scanExpandedThoughts();
      }, 30);
    };

    window.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('keydown', onDocKeyDown);
    document.addEventListener('click', onDocClick, true);

    const onDomReady = () => {
      if (!destroyed) scheduleThoughtScan(50);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    } else {
      scheduleThoughtScan(50);
    }

    const destroyThoughtTranslate = () => {
      if (destroyed) return;
      destroyed = true;
      if (cancelThoughtRootWait) {
        try { cancelThoughtRootWait(); } catch (_e) {}
        cancelThoughtRootWait = null;
      }
      if (thoughtScanTimer) {
        clearTimeout(thoughtScanTimer);
        thoughtScanTimer = null;
      }
      if (standaloneObserver) {
        try { standaloneObserver.disconnect(); } catch (_e) {}
        standaloneObserver = null;
      }
      observedThoughtScrolls.clear();
      pendingEmptyThoughtScrolls.clear();
      dirtyThoughtScrolls.clear();
      pendingFullThoughtScan = false;
      try { window.__kupaDesktopHost?.resetThoughtTargets?.(); } catch (_e) {}
      if (typeof unsubThoughtTheme === 'function') {
        try { unsubThoughtTheme(); } catch (_e) {}
        unsubThoughtTheme = null;
      }
      window.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('keydown', onDocKeyDown);
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('DOMContentLoaded', onDomReady);
      closeThoughtModelMenu({ immediate: true });
      for (const sd of Array.from(activeThoughtScrolls)) {
        try { restoreThoughtPanelToOriginal(sd, { removeDom: true }); } catch (_e) {}
      }
      activeThoughtScrolls.clear();
      try {
        const styleEl = document.getElementById(THOUGHT_STYLE_ID);
        if (styleEl) styleEl.remove();
      } catch (_e) {}
      window.__agThoughtTranslateInstalled = false;
      delete window.__kupaThoughtTranslate;
      delete window.__agThoughtTranslateDestroy;
    };

    window.__agThoughtTranslateDestroy = destroyThoughtTranslate;
    window.__kupaThoughtTranslate = Object.freeze({
      syncServerPrefs: syncServerThoughtPrefs,
      applyAutoTranslateState: applyThoughtAutoTranslateState,
      closeModelMenu: closeThoughtModelMenu,
      scanNow: scanExpandedThoughts,
      onMutations: handleThoughtMutations,
      isActiveThoughtScroll: (el) =>
        Boolean(el && (activeThoughtScrolls.has(el) || (el.parentElement && activeThoughtScrolls.has(el.parentElement)))),
    });

    // 若宿主状态已先就绪，立即同步首帧偏好并扫描已展开思考面板
    const initialData = getStateData();
    if (initialData) {
      syncServerThoughtPrefs(initialData);
      applyThoughtAutoTranslateState();
    }
  } catch (_err) {}
})();

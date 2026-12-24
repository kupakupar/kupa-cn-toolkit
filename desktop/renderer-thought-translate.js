/**
 * Kupa CN Toolkit — On-Demand Thought Auto-Translation Module (`desktop/renderer-thought-translate.js`).
 *
 * - Translates expanded AI thinking panels via the free online translation bridge (zero internal model RPCs).
 * - Exposes `window.__kupaThoughtTranslate` and symmetric `window.__agThoughtTranslateDestroy()`.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__agThoughtTranslateInstalled) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__agThoughtTranslateInstalled = true;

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
    const showHostToast = (msg, variant = 'info') => {
      try {
        window.__kupaDesktopHost?.showToast?.(msg, variant);
      } catch (_e) {}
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

    function isOwnElementSelf(el) {
      if (!el || el.nodeType !== 1 || !el.getAttribute) return false;
      return (
        el.getAttribute('data-kupa-own') === '1' ||
        el.getAttribute('data-kd-thought-trans') === '1' ||
        el.getAttribute('data-kd-thought-ctrl') === '1'
      );
    }

    function isOwnNode(target) {
      if (!target) return false;
      if (window.__kupaRuntime && typeof window.__kupaRuntime.isOwnNode === 'function') {
        return Boolean(window.__kupaRuntime.isOwnNode(target));
      }
      if (isOwnElementSelf(target)) {
        return true;
      }
      if (
        target.closest &&
        target.closest('[data-kupa-own="1"], [data-kd-thought-trans="1"], [data-kd-thought-ctrl="1"], #kupadesk-toast-host')
      ) {
        return true;
      }
      return false;
    }

    let destroyed = false;

    const THOUGHT_STYLE_ID = 'kd-thought-translate-style';
    const THOUGHT_ATTR = 'data-kd-thought-trans';
    const THOUGHT_CTRL_ATTR = 'data-kd-thought-ctrl';
    const THOUGHT_ORIG_HIDDEN_CLS = 'kd-thought-orig-hidden';
    const LOCALIZATION_SKIP_ATTR = 'data-ag-localization-skip';
    const THOUGHT_PREFS_STORAGE_KEY = 'kd_thought_prefs_v1';
    const THOUGHT_LABEL_RE = /^(Thought\s+for\s+\S+|Thought\s+Process|Thinking(?:\s+for\s+\S+|\s*\.{1,3}|\s*…)?|思考了\s*\S+|已思考\s*\S+|思考耗时\s*\S+|思考用时\s*\S+|思考时间\s*\S+|思考过程|思维过程|思维链|思路|正在思考|思考中)/i;
    const THOUGHT_STREAMING_RE = /^(?:Thinking(?:\s*\.{1,3}|\s*…|\s+for\s+\S.*)?$|正在思考|思考中|已思考\s*\S)/i;
    const THOUGHT_BLOCK_CACHE_MAX = 1500;
    const THOUGHT_STREAM_ECHO_RETRY_MAX = 2;
    const thoughtBlockCache = new Map();
    const thoughtPanelStates = typeof WeakMap === 'function' ? new WeakMap() : null;
    const activeThoughtScrolls = new Set();
    const deferredSelectionScrolls = new Set();
    let thoughtScanTimer = null;
    let switchingToLocalMt = false;
    let localMtDownloadPct = 0;
    let localMtPollTimer = null;

    function hasSelectionInside(el) {
      if (!el || typeof window.getSelection !== 'function') return false;
      try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount <= 0) return false;
        if (sel.anchorNode && el.contains(sel.anchorNode)) return true;
        if (sel.focusNode && el.contains(sel.focusNode)) return true;
        const range = sel.getRangeAt(0);
        if (range && typeof range.intersectsNode === 'function' && range.intersectsNode(el)) return true;
      } catch (_e) {}
      return false;
    }

    function onThoughtSelectionChange() {
      if (destroyed || deferredSelectionScrolls.size === 0) return;
      try {
        const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
        if (sel && !sel.isCollapsed) return;
      } catch (_e) {}
      for (const sd of Array.from(deferredSelectionScrolls)) {
        deferredSelectionScrolls.delete(sd);
        if (sd && sd.isConnected) dirtyThoughtScrolls.add(sd);
      }
      if (dirtyThoughtScrolls.size > 0) scheduleThoughtScan(40);
    }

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

    function syncServerThoughtPrefs(nextData) {
      const s = nextData?.cnToolkit?.state;
      if (!s || typeof s !== 'object') return;
      const next = { ...thoughtPrefOverrides };
      let changedLocal = false;
      if (typeof s.autoTranslateThinking === 'boolean' && s.autoTranslateThinking !== next.autoTranslateThinking) {
        next.autoTranslateThinking = s.autoTranslateThinking;
        changedLocal = true;
      }
      if (typeof s.translateEngine === 'string' && s.translateEngine !== next.translateEngine) {
        next.translateEngine = s.translateEngine;
        changedLocal = true;
      }
      if (typeof s.translateModel === 'string' && s.translateModel !== next.translateModel) {
        next.translateModel = s.translateModel;
        changedLocal = true;
      }
      if (typeof s.customTranslateBaseUrl === 'string' && s.customTranslateBaseUrl !== next.customTranslateBaseUrl) {
        next.customTranslateBaseUrl = s.customTranslateBaseUrl;
        changedLocal = true;
      }
      if (typeof s.customTranslateModel === 'string' && s.customTranslateModel !== next.customTranslateModel) {
        next.customTranslateModel = s.customTranslateModel;
        changedLocal = true;
      }
      thoughtPrefOverrides = next;
      if (changedLocal) writeLocalThoughtPrefs(next);
    }

    function getThoughtTranslateEngine() {
      const st = getStateData()?.cnToolkit?.state;
      const raw = String(st?.translateEngine || thoughtPrefOverrides.translateEngine || 'google').trim();
      return raw === 'local' || raw === 'agy' || raw === 'custom' ? raw : 'google';
    }

    function getThoughtCacheScope(engineOverride = '') {
      const eng = engineOverride || getThoughtTranslateEngine();
      if (eng === 'google') return 'google';
      if (eng === 'local') return 'local';
      const st = getStateData()?.cnToolkit?.state;
      if (eng === 'agy') {
        const model = String(st?.translateModel || thoughtPrefOverrides.translateModel || 'auto').trim() || 'auto';
        return `agy:${model}`;
      }
      const base = String(st?.customTranslateBaseUrl || thoughtPrefOverrides.customTranslateBaseUrl || '').trim();
      const model = String(st?.customTranslateModel || thoughtPrefOverrides.customTranslateModel || '').trim();
      return `custom:${base}|${model}`;
    }

    function getCachedThoughtBlock(text, engine = 'google', scopeOverride = '') {
      const scope = scopeOverride || getThoughtCacheScope(engine);
      const key = `${scope}:${text}`;
      if (!thoughtBlockCache.has(key)) return null;
      const val = thoughtBlockCache.get(key);
      thoughtBlockCache.delete(key);
      thoughtBlockCache.set(key, val);
      return val;
    }

    function setCachedThoughtBlock(text, val, engine = 'google', scopeOverride = '') {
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

    async function requestThoughtTranslation(texts, { signal = null, isCancelled = null } = {}) {
      if ((signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled())) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      const res = await bridgeCall('thought.translate', { texts });
      const eng = res?.engine || getThoughtTranslateEngine();
      const fallbackLabel =
        eng === 'google'
          ? '免费在线翻译'
          : eng === 'local'
            ? '本地离线小模型'
            : eng === 'agy'
              ? '官方 agy'
              : '自定义 API';
      return { ...(res || {}), engine: eng, modelLabel: res?.modelLabel || fallbackLabel };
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
        window.__kupaRuntime?.ui?.ensureLightTokensStyle?.();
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
            gap: 3px;
            padding: 2px 3px;
            border-radius: 8px;
            border: 1px solid transparent;
            font-size: 11px;
            line-height: 1.25;
            color: var(--kupa-muted, var(--muted-foreground, #989aa4));
            opacity: 0.86;
            transition:
              opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
              background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
              border-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
            user-select: none;
            pointer-events: auto;
          }
          .kd-thought-ctrl.kd-has-trailing {
            right: 28px;
          }
          .kd-thought-ctrl:hover,
          .kd-thought-ctrl:focus-within {
            opacity: 1;
            background: var(--kupa-glass, color-mix(in srgb, var(--card, #16181e) 86%, transparent));
            border-color: var(--kupa-border, var(--border, rgba(255, 255, 255, 0.12)));
            backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
            -webkit-backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
          }
          .kd-thought-ctrl[data-theme="light"]:hover,
          .kd-thought-ctrl[data-theme="light"]:focus-within {
            background: var(--kupa-glass, color-mix(in srgb, var(--card, #ffffff) 88%, transparent));
            border-color: var(--kupa-border, rgba(15, 23, 42, 0.12));
          }
          .kd-thought-ctrl-state {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-size: 11px;
            color: var(--kupa-muted, var(--muted-foreground, #989aa4));
            padding: 2px 5px;
            white-space: nowrap;
            font-variant-numeric: tabular-nums;
          }
          .kd-thought-ctrl-state.err { color: var(--kupa-err, #ff5e57); }
          .kd-thought-ctrl[data-theme="light"] .kd-thought-ctrl-state.err,
          .kd-thought-ctrl[data-theme="light"] .kd-thought-tab.err { color: var(--error, #c62828); }
          .kd-thought-ctrl-state.loading::before {
            content: "";
            width: 5px;
            height: 5px;
            border-radius: 50%;
            background: var(--kupa-primary, var(--primary, #2997ff));
            animation: kdThPulse 1.6s ease-in-out infinite;
          }
          @keyframes kdThPulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.35; transform: scale(0.8); }
          }
          .kd-thought-tab {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-height: 24px;
            border: 1px solid transparent;
            background: transparent;
            color: var(--kupa-muted, var(--muted-foreground, #989aa4));
            font: inherit;
            font-size: 11px;
            line-height: 1.25;
            font-variant-numeric: tabular-nums;
            padding: 2px 7px;
            border-radius: 6px;
            cursor: pointer;
            transition:
              background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
              color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
              border-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
              transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
          }
          .kd-thought-tab:hover {
            background: var(--muted, rgba(128, 128, 128, 0.14));
            color: var(--secondary-foreground, inherit);
          }
          .kd-thought-tab:focus-visible {
            outline: 2px solid var(--kupa-primary, var(--primary, #2997ff));
            outline-offset: 1px;
          }
          .kd-thought-tab:active { transform: scale(0.95); }
          .kd-thought-tab.on {
            background: var(--muted, rgba(128, 128, 128, 0.18));
            border-color: var(--kupa-border, var(--border, rgba(128, 128, 128, 0.25)));
            color: var(--foreground, inherit);
            font-weight: 500;
          }
          .kd-thought-tab.err { color: var(--kupa-err, #ff5e57); }
          .kd-thought-tab.accent {
            color: var(--kupa-primary, var(--primary, #2997ff));
            background: color-mix(in srgb, var(--kupa-primary, #2997ff) 12%, transparent);
            border-color: color-mix(in srgb, var(--kupa-primary, #2997ff) 28%, transparent);
            font-weight: 500;
          }
          .kd-thought-tab.accent:hover {
            background: color-mix(in srgb, var(--kupa-primary, #2997ff) 20%, transparent);
            color: var(--kupa-primary, var(--primary, #2997ff));
          }
          .kd-th-pending {
            opacity: 0.68;
            animation: kdThPending 1.8s ease-in-out infinite;
          }
          @keyframes kdThPending {
            0%, 100% { opacity: 0.62; }
            50% { opacity: 0.84; }
          }
          .kd-th-reveal {
            animation: kdThReveal var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1));
          }
          @keyframes kdThReveal {
            from { opacity: 0.54; transform: translate3d(0, 2px, 0); }
            to { opacity: 1; transform: none; }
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
          .kd-th-h { margin: 8px 0 4px 0; font-weight: 600; font-size: 13px; line-height: 1.4; }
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
            font-family: var(--kupa-mono, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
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
            font-family: var(--kupa-mono, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
            font-size: 12px;
            line-height: 1.5;
            white-space: pre-wrap;
            overflow-x: auto;
          }
          @media (prefers-reduced-motion: reduce) {
            .kd-thought-ctrl, .kd-thought-tab {
              transition-duration: 0.01ms !important;
            }
            .kd-thought-tab:active { transform: none !important; }
            .kd-thought-ctrl-state.loading::before, .kd-th-pending, .kd-th-reveal {
              animation: none !important;
            }
          }
          @media (prefers-reduced-transparency: reduce) {
            .kd-thought-ctrl:hover, .kd-thought-ctrl:focus-within {
              background: var(--kupa-card, var(--card, #141519));
              backdrop-filter: none;
              -webkit-backdrop-filter: none;
            }
          }
          @media (forced-colors: active) {
            .kd-thought-ctrl { opacity: 1; }
            .kd-thought-tab.on { border: 1px solid Highlight; }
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
        if (isOwnElementSelf(node)) return '';
        let out = '';
        for (const ch of node.childNodes || []) out += collect(ch);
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
      if (isOwnElementSelf(el)) return true;
      if (isOwnNode(el)) return true;
      return false;
    }

    function isSkippableThoughtSourceNode(node) {
      if (!node || node.nodeType !== 1) return false;
      if (isOwnElementSelf(node)) return true;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'BUTTON' || tag === 'SVG' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        return true;
      }
      if (node.getAttribute?.('aria-hidden') === 'true') return true;
      if (
        node.classList?.contains?.('kd-thought-ctrl') ||
        node.classList?.contains?.('kd-thought-trans-wrap')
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
    const observedThoughtScrolls = new Map(); // scrollDiv -> observedTarget

    function ensureLocalThoughtObserver(container, scrollDiv) {
      if (destroyed || !scrollDiv || observedThoughtScrolls.has(scrollDiv)) return;
      const host = window.__kupaDesktopHost;
      if (!host || typeof host.observeThoughtTarget !== 'function') return;
      const target = container || scrollDiv;
      observedThoughtScrolls.set(scrollDiv, target);
      host.observeThoughtTarget(target);
    }

    function unobserveLocalThoughtScroll(sd) {
      if (!sd || !observedThoughtScrolls.has(sd)) return false;
      const target = observedThoughtScrolls.get(sd);
      observedThoughtScrolls.delete(sd);
      let targetStillUsed = false;
      for (const otherTarget of observedThoughtScrolls.values()) {
        if (otherTarget === target) {
          targetStillUsed = true;
          break;
        }
      }
      if (!targetStillUsed) {
        try {
          const host = window.__kupaDesktopHost;
          if (host && typeof host.unobserveThoughtTarget === 'function') {
            host.unobserveThoughtTarget(target);
          } else if (observedThoughtScrolls.size === 0) {
            host?.resetThoughtTargets?.();
          }
        } catch (_e) {}
      }
      return true;
    }

    function syncLocalThoughtObservers() {
      if (observedThoughtScrolls.size === 0) return;
      let changed = false;
      for (const sd of Array.from(observedThoughtScrolls.keys())) {
        if (!activeThoughtScrolls.has(sd) && !pendingEmptyThoughtScrolls.has(sd)) {
          if (unobserveLocalThoughtScroll(sd)) changed = true;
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
        if (scrollDiv.hidden || scrollDiv.style?.display === 'none') {
          pendingEmptyThoughtScrolls.set(scrollDiv, { container, btn });
          continue;
        }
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
        for (const ch of node.childNodes || []) {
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
        for (const ch of node.childNodes || []) {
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
        echoRetryCounts: new Map(),
      };
      if (thoughtPanelStates) thoughtPanelStates.set(scrollDiv, st);
      return st;
    }

    function sampleOrigMetrics(scrollDiv, innerBox, st) {
      const origNodes = Array.isArray(innerBox) ? innerBox : innerBox ? [innerBox] : [];
      if (!scrollDiv || !origNodes.length || !st) return;
      if (origNodes.some((n) => n.classList && n.classList.contains(THOUGHT_ORIG_HIDDEN_CLS))) return;
      if (!st.lockedMinHeight) {
        let h = Number(scrollDiv.clientHeight || 0);
        if (!(h > 0) && typeof scrollDiv.getBoundingClientRect === 'function') {
          h = Number(scrollDiv.getBoundingClientRect().height || 0);
        }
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

    function getOrCreateCtrlEl(container, scrollDiv, st, { containerNeedsRelPos = null } = {}) {
      let ctrlEl = st.ctrlEl;
      if (!ctrlEl || ctrlEl.parentElement !== container) {
        ctrlEl =
          Array.from(container.children || []).find((c) => c && c.getAttribute?.(THOUGHT_CTRL_ATTR) === '1') || null;
      }
      if (!ctrlEl) {
        const needRel =
          containerNeedsRelPos !== null
            ? Boolean(containerNeedsRelPos)
            : Boolean(
                typeof getComputedStyle === 'function' &&
                  (() => {
                    try {
                      return getComputedStyle(container)?.position === 'static';
                    } catch (_e) {
                      return false;
                    }
                  })()
              );
        if (needRel && container.style) {
          container.style.position = 'relative';
        }
        ctrlEl = document.createElement('div');
        ctrlEl.setAttribute('data-kupa-own', '1');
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
              if (nextMode !== 'original') {
                const eng = getThoughtTranslateEngine();
                const sc = getThoughtCacheScope(eng);
                const cachedHit = (curSt.lastBlocks || []).some(
                  (b) => b.type !== 'pre' && blockNeedsTranslation(b.text) && getCachedThoughtBlock(b.text, eng, sc) !== null
                );
                if (!cachedHit) {
                  curSt.signature = '';
                  void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { manualTrigger: true });
                  return;
                }
              }
              renderThoughtOverlay(container, scrollDiv, inner, curSt);
            }
          } else if (thAct === 'retry') {
            curSt.signature = '';
            void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { force: true, manualTrigger: true });
          } else if (thAct === 'switch-local') {
            void switchThoughtToLocalMt(container, scrollDiv, inner, curSt);
          } else if (thAct === 'translate-now') {
            curSt.awaitingManual = false;
            curSt.signature = '';
            void processThoughtPanel(container, scrollDiv, inner, curSt.lastBtn, { manualTrigger: true });
          }
        });
        container.appendChild(ctrlEl);
      }
      st.ctrlEl = ctrlEl;
      return ctrlEl;
    }

    function removeThoughtCtrl(st) {
      if (st && st.ctrlEl) {
        try {
          st.ctrlEl.remove();
        } catch (_e) {}
        st.ctrlEl = null;
        st.lastCtrlKey = '';
      }
    }

    function isRateLimitThoughtErr(msg) {
      return /(?:HTTP\s*429|\b429\b|限流|rate\s*limit)/i.test(String(msg || ''));
    }

    function stopLocalMtSwitchPoll() {
      if (localMtPollTimer) {
        clearTimeout(localMtPollTimer);
        localMtPollTimer = null;
      }
      switchingToLocalMt = false;
      localMtDownloadPct = 0;
    }

    function refreshAllThoughtCtrls() {
      for (const sd of Array.from(activeThoughtScrolls)) {
        if (!sd || !sd.isConnected) continue;
        const st = thoughtPanelStates && thoughtPanelStates.get(sd);
        if (!st || !st.ctrlEl || !st.ctrlEl.parentElement) continue;
        const origNodes = getThoughtOrigNodes(sd);
        const inner = origNodes.length === 1 ? origNodes[0] : origNodes;
        renderThoughtCtrl(st.ctrlEl.parentElement, sd, inner, st);
      }
    }

    async function switchThoughtToLocalMt(container, scrollDiv, inner, st) {
      if (destroyed || switchingToLocalMt) return;
      switchingToLocalMt = true;
      localMtDownloadPct = 0;
      refreshAllThoughtCtrls();
      const activateAndRetry = async (toastMsg) => {
        await bridgeCall('cn.settings', { translateEngine: 'local' });
        thoughtPrefOverrides = { ...thoughtPrefOverrides, translateEngine: 'local' };
        writeLocalThoughtPrefs(thoughtPrefOverrides);
        reloadHostState({ force: true });
        showHostToast(toastMsg || '已切换至本地离线小模型，正在重新翻译…', 'success');
        if (!destroyed && scrollDiv && scrollDiv.isConnected && st) {
          st.signature = '';
          st.errorMsg = '';
          st.status = 'idle';
          void processThoughtPanel(container, scrollDiv, inner, st.lastBtn, { force: true, manualTrigger: true });
        }
      };

      try {
        const status = await bridgeCall('translate.local', { op: 'status' });
        if (destroyed) return;
        if (status?.ready) {
          await activateAndRetry('已切换至本地离线小模型，正在重新翻译…');
          stopLocalMtSwitchPoll();
          refreshAllThoughtCtrls();
          return;
        }
        const dlLabel = '混元 Hy-MT3 1.8B (1.28 GB)';
        await bridgeCall('translate.local', { op: 'download', background: true });
        if (destroyed) return;
        showHostToast(`正在后台下载 ${dlLabel}，完成后将自动切换并重译`, 'info');
        let attempts = 0;
        const poll = async () => {
          localMtPollTimer = null;
          if (destroyed) {
            switchingToLocalMt = false;
            localMtDownloadPct = 0;
            return;
          }
          attempts += 1;
          try {
            const cur = await bridgeCall('translate.local', { op: 'status' });
            if (destroyed) {
              switchingToLocalMt = false;
              localMtDownloadPct = 0;
              return;
            }
            const rawPct = Number.isFinite(Number(cur?.progressPct)) ? Number(cur.progressPct) : Number(cur?.progress?.pct);
            if (Number.isFinite(rawPct)) {
              localMtDownloadPct = Math.max(0, Math.min(99, Math.round(rawPct)));
              refreshAllThoughtCtrls();
            }
            if (cur?.ready) {
              await activateAndRetry(`${dlLabel} 下载完成，已自动切换并重译`);
              stopLocalMtSwitchPoll();
              refreshAllThoughtCtrls();
              return;
            }
            if (!cur?.downloading && cur?.error) {
              const errMsg = window.__kupaRuntime?.formatUserError?.(cur.error, '离线模型下载失败') || cur.error;
              showHostToast(`离线模型下载失败：${errMsg}`, 'error');
              stopLocalMtSwitchPoll();
              refreshAllThoughtCtrls();
              return;
            }
            if (!cur?.downloading) {
              stopLocalMtSwitchPoll();
              refreshAllThoughtCtrls();
              return;
            }
            if (attempts >= 300) {
              stopLocalMtSwitchPoll();
              refreshAllThoughtCtrls();
              showHostToast('离线模型仍在后台下载，可在左侧面板查看进度', 'info');
              return;
            }
          } catch (_pollErr) {
            if (attempts >= 300) {
              stopLocalMtSwitchPoll();
              refreshAllThoughtCtrls();
              showHostToast('离线模型仍在后台下载，可在左侧面板查看进度', 'info');
              return;
            }
          }
          localMtPollTimer = setTimeout(poll, 1500);
        };
        localMtPollTimer = setTimeout(poll, 1500);
      } catch (err) {
        stopLocalMtSwitchPoll();
        refreshAllThoughtCtrls();
        const errMsg = window.__kupaRuntime?.formatUserError?.(err, '切换本地离线小模型失败，请在面板中重试') || err?.message || '切换本地离线小模型失败，请在面板中重试';
        showHostToast(errMsg, 'error');
      }
    }

    function formatShortThoughtErr(msg) {
      const raw = String(msg || '').trim();
      if (!raw) return '翻译失败';
      if (isRateLimitThoughtErr(raw)) return '免费限流(429)';
      if (/超时|timeout|abort/i.test(raw)) return '翻译超时';
      if (/HTTP\s*5\d{2}/i.test(raw)) return '服务暂不可用';
      if (/HTTP\s*(?:401|403)/i.test(raw)) return '密钥校验失败';
      const m = raw.match(/HTTP\s*(\d{3})/i);
      if (m) return `翻译失败(${m[1]})`;
      if (/未就绪|会话/i.test(raw)) return '等待连接';
      return '翻译失败';
    }

    function renderThoughtCtrl(container, scrollDiv, innerBox, st, precomputed = null) {
      if (!container || !st) return;
      const engine = precomputed?.engine || getThoughtTranslateEngine();
      const scope = precomputed?.scope || getThoughtCacheScope(engine);
      const blocks = st.lastBlocks || [];
      const hasAnyTranslated =
        typeof precomputed?.hasAnyTranslated === 'boolean'
          ? precomputed.hasAnyTranslated
          : blocks.some(
              (b) =>
                b.type !== 'pre' &&
                blockNeedsTranslation(b.text) &&
                getCachedThoughtBlock(b.text, engine, scope) !== null
            );
      if (!hasAnyTranslated && !st.updating && st.status !== 'error' && !st.awaitingManual) {
        removeThoughtCtrl(st);
        return;
      }

      const ctrlEl = getOrCreateCtrlEl(container, scrollDiv, st, {
        containerNeedsRelPos:
          typeof precomputed?.containerNeedsRelPos === 'boolean' ? precomputed.containerNeedsRelPos : null,
      });
      if (ctrlEl.style.display !== '') ctrlEl.style.display = '';
      const nextTheme = getCurrentTheme();
      if (ctrlEl.dataset && ctrlEl.dataset.theme !== nextTheme) ctrlEl.dataset.theme = nextTheme;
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

      const ctrlKey = `${scope}|${hasAnyTranslated ? 1 : 0}|${st.updating ? 1 : 0}|${st.awaitingManual ? 1 : 0}|${st.status}|${st.errorMsg || ''}|${st.viewMode}|${hasTrailing ? 1 : 0}|${switchingToLocalMt ? localMtDownloadPct + 1 : 0}`;
      if (st.lastCtrlKey === ctrlKey) return;
      st.lastCtrlKey = ctrlKey;

      const activeBtn =
        document.activeElement && typeof ctrlEl.contains === 'function' && ctrlEl.contains(document.activeElement)
          ? document.activeElement
          : null;
      const savedAct = activeBtn?.getAttribute?.('data-kd-th-act') || '';
      const savedMode = activeBtn?.getAttribute?.('data-kd-th-mode') || '';

      let html = '';
      const friendlyErr =
        st.status === 'error'
          ? window.__kupaRuntime?.formatUserError?.(st.errorMsg, '翻译失败，请稍后重试') || st.errorMsg || '翻译失败'
          : '';
      const offerLocalSwitch = engine === 'google' && st.status === 'error' && isRateLimitThoughtErr(st.errorMsg);
      const localSwitchBtn = offerLocalSwitch
        ? switchingToLocalMt
          ? `<button type="button" class="kd-thought-tab accent" data-kd-th-act="switch-local" disabled>${localMtDownloadPct > 0 ? `下载中 ${localMtDownloadPct}%` : '下载中…'}</button>`
          : '<button type="button" class="kd-thought-tab accent" data-kd-th-act="switch-local" title="切换至内置混元 Hy-MT3 1.8B 离线模型（免密钥无上限）">切小模型</button>'
        : '';
      if (!hasAnyTranslated) {
        if (st.updating) {
          html = '<span class="kd-thought-ctrl-state loading">翻译中…</span>';
        } else if (st.status === 'error') {
          html =
            `<span class="kd-thought-ctrl-state err" title="${esc(friendlyErr)}">${esc(formatShortThoughtErr(st.errorMsg))}</span>` +
            `<button type="button" class="kd-thought-tab" data-kd-th-act="retry" title="${esc(friendlyErr)}">重试</button>` +
            localSwitchBtn;
        } else if (st.awaitingManual) {
          html = '<button type="button" class="kd-thought-tab" data-kd-th-act="translate-now" title="翻译此思考块">翻译</button>';
        }
      } else {
        let prefix = '';
        if (st.updating) {
          prefix += '<span class="kd-thought-ctrl-state loading">翻译中…</span>';
        } else if (st.status === 'error') {
          prefix +=
            `<span class="kd-thought-ctrl-state err" title="${esc(friendlyErr)}">部分未译</span>` +
            `<button type="button" class="kd-thought-tab err" data-kd-th-act="retry" title="${esc(friendlyErr)}">重试</button>` +
            localSwitchBtn;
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
      if (savedAct) {
        const sel = savedMode
          ? `[data-kd-th-act="${savedAct}"][data-kd-th-mode="${savedMode}"]`
          : `[data-kd-th-act="${savedAct}"]`;
        try {
          ctrlEl.querySelector(sel)?.focus?.({ preventScroll: true });
        } catch (_e) {}
      }
    }

    function getOrCreateTransWrap(scrollDiv) {
      let wrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.setAttribute('data-kupa-own', '1');
        wrap.setAttribute(THOUGHT_ATTR, '1');
        wrap.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
        wrap.className = 'kd-thought-trans-wrap';
        const bodyEl = document.createElement('div');
        bodyEl.className = 'kd-thought-body';
        wrap.appendChild(bodyEl);
        scrollDiv.appendChild(wrap);
      } else {
        if (wrap.getAttribute?.('data-kupa-own') !== '1') wrap.setAttribute?.('data-kupa-own', '1');
        if (wrap.getAttribute?.(LOCALIZATION_SKIP_ATTR) !== 'true') wrap.setAttribute?.(LOCALIZATION_SKIP_ATTR, 'true');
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

    function patchThoughtBody(bodyEl, blocks, st, precomputed = null) {
      const engine = precomputed?.engine || getThoughtTranslateEngine();
      const scope = precomputed?.scope || getThoughtCacheScope(engine);
      const blockMeta = Array.isArray(precomputed?.blockMeta) ? precomputed.blockMeta : null;
      const items = [];
      for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const b = blocks[bIdx];
        if (b.type === 'pre') {
          items.push({
            tag: 'PRE',
            cls: 'kd-th-pre',
            segKey: `pre\u0000${b.raw}`,
            isText: true,
            rawText: b.raw,
            codes: null,
          });
          continue;
        }
        const meta = blockMeta ? blockMeta[bIdx] : null;
        const needsTrans = meta ? meta.needsTrans : blockNeedsTranslation(b.text);
        const tr = meta ? meta.tr : needsTrans ? getCachedThoughtBlock(b.text, engine, scope) : null;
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
          const statePrefix = tr !== null ? `T:${partText}` : isPending ? `P:${partText}` : `O:${partText}`;
          const segKey = `${scope}\u0000${b.type}\u0000${pIdx}\u0000${statePrefix}${codesKey}`;
          items.push({
            tag,
            cls,
            segKey,
            isText: false,
            rawText: partText,
            codes: b.codes,
          });
        }
      }

      let mutated = false;
      const existingNodes = Array.from(bodyEl.children || []);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const cur = existingNodes[i];
        if (cur && cur.tagName === item.tag && cur.__kdSegKey === item.segKey) {
          continue;
        }
        mutated = true;
        if (cur && cur.tagName === item.tag) {
          const prevKey = String(cur.__kdSegKey || '');
          const becameTranslated = !prefersReducedMotion() && prevKey.includes('\u0000P:') && item.segKey.includes('\u0000T:');
          cur.className = becameTranslated ? `${item.cls} kd-th-reveal` : item.cls;
          if (becameTranslated) {
            setTimeout(() => {
              try { cur.classList?.remove('kd-th-reveal'); } catch (_e) {}
            }, 240);
          }
          cur.__kdSegKey = item.segKey;
          if (item.isText) cur.textContent = item.rawText;
          else cur.innerHTML = formatTranslatedInlineHtml(item.rawText, item.codes);
        } else {
          const el = document.createElement(item.tag.toLowerCase());
          el.className = item.cls;
          el.__kdSegKey = item.segKey;
          if (item.isText) el.textContent = item.rawText;
          else el.innerHTML = formatTranslatedInlineHtml(item.rawText, item.codes);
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
        mutated = true;
        afterChildren[i].remove();
      }
      return mutated;
    }

    function renderThoughtOverlay(container, scrollDiv, innerBox, st) {
      const engine = getThoughtTranslateEngine();
      const scope = getThoughtCacheScope(engine);
      const blocks = st.lastBlocks || [];
      let hasAnyTranslated = false;
      const blockMeta = new Array(blocks.length);
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (b.type === 'pre') {
          blockMeta[i] = { needsTrans: false, tr: null };
          continue;
        }
        const needsTrans = blockNeedsTranslation(b.text);
        const tr = needsTrans ? getCachedThoughtBlock(b.text, engine, scope) : null;
        if (tr !== null) hasAnyTranslated = true;
        blockMeta[i] = { needsTrans, tr };
      }

      // READ PHASE：统一前置所有几何与样式读取，杜绝与后续写 DOM 交错触发双次强制回流
      const prevScrollTop =
        hasAnyTranslated && typeof scrollDiv.scrollTop === 'number' ? scrollDiv.scrollTop : 0;
      if (hasAnyTranslated && st.viewMode === 'translated') {
        sampleOrigMetrics(scrollDiv, innerBox, st);
      }
      let containerNeedsRelPos = null;
      if (
        (hasAnyTranslated || st.updating || st.status === 'error' || st.awaitingManual) &&
        (!st.ctrlEl || st.ctrlEl.parentElement !== container) &&
        typeof getComputedStyle === 'function'
      ) {
        try {
          containerNeedsRelPos = getComputedStyle(container)?.position === 'static';
        } catch (_e) {
          containerNeedsRelPos = false;
        }
      }

      // WRITE PHASE：批量应用所有 DOM 变更
      ensureThoughtTranslateStyles();
      renderThoughtCtrl(container, scrollDiv, innerBox, st, {
        hasAnyTranslated,
        engine,
        scope,
        containerNeedsRelPos,
      });

      const existingWrap = Array.from(scrollDiv.children || []).find((c) => c && c.getAttribute?.(THOUGHT_ATTR) === '1');
      const origNodes = Array.isArray(innerBox) ? innerBox : innerBox ? [innerBox] : [];

      if (hasSelectionInside(scrollDiv)) {
        deferredSelectionScrolls.add(scrollDiv);
        return;
      }
      deferredSelectionScrolls.delete(scrollDiv);

      if (!hasAnyTranslated) {
        for (const origNode of origNodes) {
          if (origNode.classList) {
            origNode.classList.remove(THOUGHT_ORIG_HIDDEN_CLS);
          }
        }
        if (existingWrap) {
          if (existingWrap.style.display !== 'none') existingWrap.style.display = 'none';
          if (existingWrap.style.minHeight !== '') existingWrap.style.minHeight = '';
        }
        return;
      }

      const effectiveHideOriginal = hasAnyTranslated && st.viewMode === 'translated';
      const { wrap, bodyEl } = getOrCreateTransWrap(scrollDiv);

      if (st.origStyle) {
        if (st.origStyle.paddingLeft && wrap.style.paddingLeft !== st.origStyle.paddingLeft) {
          wrap.style.paddingLeft = st.origStyle.paddingLeft;
        }
        if (st.origStyle.fontSize && wrap.style.fontSize !== st.origStyle.fontSize) {
          wrap.style.fontSize = st.origStyle.fontSize;
        }
        if (st.origStyle.lineHeight && wrap.style.lineHeight !== st.origStyle.lineHeight) {
          wrap.style.lineHeight = st.origStyle.lineHeight;
        }
      }
      const nextMinHeight = effectiveHideOriginal && st.lockedMinHeight > 0 ? `${st.lockedMinHeight}px` : '';
      if (wrap.style.minHeight !== nextMinHeight) wrap.style.minHeight = nextMinHeight;
      if (wrap.classList) {
        wrap.classList.toggle('kd-bilingual', st.viewMode === 'bilingual');
      }

      let bodyMutated = false;
      if (st.viewMode === 'original') {
        if (wrap.style.display !== 'none') {
          wrap.style.display = 'none';
          bodyMutated = true;
        }
      } else {
        if (wrap.style.display !== '') {
          wrap.style.display = '';
          bodyMutated = true;
        }
        if (patchThoughtBody(bodyEl, blocks, st, { engine, scope, blockMeta })) {
          bodyMutated = true;
        }
      }

      let visibilityChanged = false;
      for (const origNode of origNodes) {
        if (origNode.classList) {
          const had = origNode.classList.contains(THOUGHT_ORIG_HIDDEN_CLS);
          if (had !== effectiveHideOriginal) {
            origNode.classList.toggle(THOUGHT_ORIG_HIDDEN_CLS, effectiveHideOriginal);
            visibilityChanged = true;
          }
        }
      }
      // 仅当原滚动位置非 0 且本次确有内容/显隐变更时恢复 scrollTop，避免未滚动面板写后强读触发同步回流
      if (prevScrollTop > 0 && (bodyMutated || visibilityChanged)) {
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
        if (st.echoRetryCounts) st.echoRetryCounts.clear();
      }
    }

    function applyThoughtAutoTranslateState() {
      if (!isThoughtAutoTranslateEnabled()) {
        for (const scrollDiv of Array.from(activeThoughtScrolls)) {
          if (!scrollDiv.isConnected) {
            const st = thoughtPanelStates && thoughtPanelStates.get(scrollDiv);
            if (st) removeThoughtCtrl(st);
          } else {
            restoreThoughtPanelToOriginal(scrollDiv);
          }
          activeThoughtScrolls.delete(scrollDiv);
        }
        pendingEmptyThoughtScrolls.clear();
        dirtyThoughtScrolls.clear();
        syncLocalThoughtObservers();
      } else {
        scheduleThoughtScan(60);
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
        activeThoughtScrolls.delete(scrollDiv);
        unobserveLocalThoughtScroll(scrollDiv);
        return;
      }
      if (!btn || btn.getAttribute?.('aria-expanded') !== 'true') {
        restoreThoughtPanelToOriginal(scrollDiv);
        activeThoughtScrolls.delete(scrollDiv);
        unobserveLocalThoughtScroll(scrollDiv);
        return;
      }
      if (scrollDiv.getAttribute?.(LOCALIZATION_SKIP_ATTR) !== 'true') {
        scrollDiv.setAttribute?.(LOCALIZATION_SKIP_ATTR, 'true');
      }

      const blocks = extractThoughtBlocks(innerBox);
      if (!blocks.length || !shouldTranslateBlocks(blocks)) {
        // 纯中文或无可译文本块：不挂载局部 characterData 监听、不入活跃集合，杜绝 16Hz 空转与脱离泄漏
        activeThoughtScrolls.delete(scrollDiv);
        unobserveLocalThoughtScroll(scrollDiv);
        return;
      }

      const st = getPanelState(scrollDiv);
      st.container = container;
      st.lastBtn = btn;
      activeThoughtScrolls.add(scrollDiv);
      ensureLocalThoughtObserver(container, scrollDiv);
      if (force && st.echoRetryCounts) {
        st.echoRetryCounts.clear();
      }

      const isStreamEchoExhausted = (txt, sc) =>
        Boolean(!force && st.echoRetryCounts && (st.echoRetryCounts.get(`${sc}:${txt}`) || 0) >= THOUGHT_STREAM_ECHO_RETRY_MAX);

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
      if (st.viewMode === 'original' && !manualTrigger && !force) {
        renderThoughtOverlay(container, scrollDiv, innerBox, st);
        return;
      }
      const missingSet = new Set();
      for (const t of translatableItems) {
        if (!t) continue;
        if (isStreaming && isStreamEchoExhausted(t, scope)) continue;
        if (getCachedThoughtBlock(t, engine, scope) === null) missingSet.add(t);
      }

      // 全部命中当前模型/引擎缓存（或流式回显已达重试上限）：0ms 同步渲染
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
            if (
              t &&
              !seenSettled.has(t) &&
              !isStreamEchoExhausted(t, scope) &&
              getCachedThoughtBlock(t, engine, scope) === null
            ) {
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
        });
        if (destroyed || mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
        const usedEngine = typeof res?.engine === 'string' && res.engine ? res.engine : engine;
        const usedScope = usedEngine === engine ? scope : getThoughtCacheScope(usedEngine);
        const translatedList = Array.isArray(res?.translations) ? res.translations : [];
        let maxEchoRetriesThisTurn = 0;
        for (let i = 0; i < targetItems.length; i++) {
          const srcText = targetItems[i];
          const dstText = translatedList[i];
          const echoKey = `${usedScope}:${srcText}`;
          if (
            typeof dstText === 'string' &&
            dstText.trim() &&
            !isUntranslatedThoughtEcho(srcText, dstText)
          ) {
            setCachedThoughtBlock(srcText, dstText, usedEngine, usedScope);
            if (st.echoRetryCounts) st.echoRetryCounts.delete(echoKey);
          } else if (srcText && st.echoRetryCounts) {
            const nextCount = (st.echoRetryCounts.get(echoKey) || 0) + 1;
            if (st.echoRetryCounts.size >= 120 && !st.echoRetryCounts.has(echoKey)) {
              const oldest = st.echoRetryCounts.keys().next().value;
              if (oldest !== undefined) st.echoRetryCounts.delete(oldest);
            }
            st.echoRetryCounts.set(echoKey, nextCount);
            if (nextCount > maxEchoRetriesThisTurn) maxEchoRetriesThisTurn = nextCount;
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

        const latestBtnText = getThoughtTriggerLabel(btn);
        const latestStreaming = THOUGHT_STREAMING_RE.test(latestBtnText);
        const isLatestEchoExhausted = (txt) =>
          Boolean(
            latestStreaming &&
              st.echoRetryCounts &&
              (st.echoRetryCounts.get(`${usedScope}:${txt}`) || 0) >= THOUGHT_STREAM_ECHO_RETRY_MAX
          );
        const latestHasMissing = latestBlocks.some(
          (b) =>
            b.type !== 'pre' &&
            blockNeedsTranslation(b.text) &&
            !isLatestEchoExhausted(b.text) &&
            getCachedThoughtBlock(b.text, usedEngine, usedScope) === null
        );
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
          (t) => !isLatestEchoExhausted(t) && getCachedThoughtBlock(t, usedEngine, usedScope) === null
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
            const retryDelay = maxEchoRetriesThisTurn > 0 ? Math.min(1200, 300 * maxEchoRetriesThisTurn) : 150;
            scheduleStreamRetry(retryDelay);
          }
        } else if (latestStreaming && latestHasMissing) {
          st.partialDeferred = true;
          st.followUpTries = 0;
          if (latestTextItems.length >= 2) {
            const settleMs = getTailSettleMs(latestTailText);
            const baseRemaining = Math.max(120, settleMs - (Date.now() - (st.lastTailChangedAt || 0)));
            const retryDelay = maxEchoRetriesThisTurn > 0 ? Math.max(baseRemaining, Math.min(1200, 300 * maxEchoRetriesThisTurn)) : baseRemaining;
            scheduleTailSettle(retryDelay);
          } else if (!st.streamTimer) {
            scheduleStreamRetry(700);
          }
        } else {
          st.partialDeferred = false;
          st.followUpTries = 0;
        }
      } catch (err) {
        if (st.abortController === abortCtrl) {
          try {
            abortCtrl?.abort();
          } catch (_e) {}
          st.abortController = null;
        }
        if (err && (err.aborted || err.name === 'AbortError')) return;
        if (destroyed || mySeq !== st.reqSeq || !scrollDiv.isConnected || !isThoughtAutoTranslateEnabled()) return;
        st.reqSeq++;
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
        if (st.echoRetryCounts) st.echoRetryCounts.clear();
        // 复位呈现签名但保留译文缓存，再次展开同一复用 DOM 节点时 0ms 重建工具栏与译文
        st.signature = '';
      }
      activeThoughtScrolls.delete(sd);
      pendingEmptyThoughtScrolls.delete(sd);
      unobserveLocalThoughtScroll(sd);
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
      '[data-testid="planner-response-text"], [data-testid="agent-input-box"], [role="tooltip"], .monaco-editor, .monaco-list, .scrollbar, .xterm, .monaco-sash';
    const THOUGHT_TRIGGER_HINT_SEL =
      '[data-testid="thinking-collapsible-trigger"][aria-expanded="true"], button[aria-expanded="true"]';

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
        if (n.getAttribute?.('aria-expanded') !== 'true') return false;
        return n.getAttribute?.('data-testid') === 'thinking-collapsible-trigger' || isThoughtTriggerButton(n);
      }
      if (typeof n.querySelectorAll === 'function') {
        const btns = n.querySelectorAll(THOUGHT_TRIGGER_HINT_SEL);
        for (const b of btns) {
          if (!b || b.getAttribute?.('aria-expanded') !== 'true') continue;
          if (b.getAttribute?.('data-testid') === 'thinking-collapsible-trigger' || isThoughtTriggerButton(b)) {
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
      const cl = el.classList;
      if (
        cl &&
        (cl.contains('monaco-workbench') ||
          cl.contains('split-view-container') ||
          cl.contains('split-view-view') ||
          cl.contains('part') ||
          cl.contains('monaco-scrollable-element') ||
          cl.contains('monaco-list'))
      ) {
        return true;
      }
      return false;
    }

    function hasNearbyThoughtTrigger(el, visitedSet = null) {
      let cur = el;
      for (let depth = 0; cur && depth < 3; depth++) {
        if (isPageRootOrTurnList(cur)) break;
        if (!visitedSet || !visitedSet.has(cur)) {
          if (visitedSet) visitedSet.add(cur);
          if (nodeHasThoughtTrigger(cur)) return true;
        }
        cur = cur.parentElement;
      }
      return false;
    }

    const handleThoughtMutations = (records) => {
      if (destroyed || !Array.isArray(records)) return;
      let needThought = false;
      let needFull = false;
      let urgentThought = false;
      let visitedNearby = null;
      for (const r of records) {
        if (needFull) {
          if (urgentThought) break;
          if (r.type !== 'attributes' || r.attributeName !== 'aria-expanded') continue;
        }
        if (r.type === 'attributes') {
          const attr = r.attributeName;
          if (attr !== 'aria-expanded' && attr !== 'hidden' && attr !== 'style') continue;
          if (
            (attr === 'hidden' || attr === 'style') &&
            activeThoughtScrolls.size === 0 &&
            pendingEmptyThoughtScrolls.size === 0
          ) {
            continue;
          }
        } else if (r.type === 'characterData') {
          if (activeThoughtScrolls.size === 0 && pendingEmptyThoughtScrolls.size === 0) continue;
        }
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
          if (r.attributeName === 'aria-expanded') {
            if (rawTarget.tagName === 'BUTTON' && isThoughtTriggerButton(rawTarget)) {
              needThought = true;
              needFull = true;
              urgentThought = true;
            }
            continue;
          }
          if (
            r.attributeName === 'style' &&
            (activeThoughtScrolls.has(r.target) || (r.target.parentElement && activeThoughtScrolls.has(r.target.parentElement)))
          ) {
            continue;
          }
          // 仅放行已追踪思考块内的 hidden / style 显隐变化，严禁对全页任意 style 爬父链跑 querySelectorAll
          if (r.attributeName === 'hidden' || r.attributeName === 'style') {
            const hitSd = findActiveThoughtScroll(rawTarget);
            if (hitSd) {
              dirtyThoughtScrolls.add(hitSd);
              needThought = true;
            }
          }
          continue;
        }
        if (r.type === 'childList') {
          const added = r.addedNodes || [];
          const removed = r.removedNodes || [];
          let hasChanged = false;
          let allOwn = true;
          for (let i = 0; i < added.length; i++) {
            hasChanged = true;
            if (!isOwnNode(added[i])) {
              allOwn = false;
              break;
            }
          }
          if (allOwn) {
            for (let i = 0; i < removed.length; i++) {
              hasChanged = true;
              if (!isOwnNode(removed[i])) {
                allOwn = false;
                break;
              }
            }
          }
          if (hasChanged && allOwn) continue;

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
          // 向上回溯最多 2 层检查是否位于已展开思考块容器内（批内 Set 去重避免重复扫同一父节点）
          const targetIsRoot = isPageRootOrTurnList(rawTarget);
          if (!targetIsRoot) {
            if (!visitedNearby) visitedNearby = new Set();
            if (hasNearbyThoughtTrigger(rawTarget, visitedNearby)) {
              needThought = true;
              needFull = true;
              continue;
            }
          }
          // 若 rawTarget 非根容器，depth=0 已扫描 rawTarget 及全部后代，仅对根容器或脱离原父级的 added 节点补查
          for (let i = 0; i < added.length; i++) {
            const n = added[i];
            if (!targetIsRoot && n && n.parentElement === rawTarget) continue;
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
          attributeFilter: ['style', 'hidden', 'aria-expanded'],
        });
      };
      if (document.documentElement) {
        startStandaloneObserver(document.documentElement);
      } else if (window.__kupaRuntime?.waitForRoot) {
        cancelThoughtRootWait = window.__kupaRuntime.waitForRoot(startStandaloneObserver);
      }
    }

    let lastLocalMtPrewakeAt = 0;
    const maybePrewakeLocalMt = () => {
      if (destroyed) return;
      if (!isThoughtAutoTranslateEnabled() || getThoughtTranslateEngine() !== 'local') return;
      const now = Date.now();
      if (now - lastLocalMtPrewakeAt < 20_000) return;
      lastLocalMtPrewakeAt = now;
      try {
        void invokeBridge('translate.local', { op: 'wake', background: true });
      } catch (_e) {}
    };

    const onDocPointerEnter = (e) => {
      if (destroyed) return;
      const target = e.target;
      const btn = target && typeof target.closest === 'function' ? target.closest('button') : null;
      if (!btn || !isThoughtTriggerButton(btn)) return;
      maybePrewakeLocalMt();
    };

    const onDocClick = (e) => {
      if (destroyed) return;
      const target = e.target;
      if (target && typeof target.closest === 'function' && target.closest(`[${THOUGHT_CTRL_ATTR}="1"]`)) {
        return;
      }
      const btn = target && typeof target.closest === 'function' ? target.closest('button') : null;
      if (!btn || !isThoughtTriggerButton(btn)) return;
      maybePrewakeLocalMt();
      setTimeout(() => {
        if (!destroyed) scanExpandedThoughts();
      }, 30);
    };

    document.addEventListener('pointerenter', onDocPointerEnter, true);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('selectionchange', onThoughtSelectionChange);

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
      stopLocalMtSwitchPoll();
      if (standaloneObserver) {
        try { standaloneObserver.disconnect(); } catch (_e) {}
        standaloneObserver = null;
      }
      observedThoughtScrolls.clear();
      pendingEmptyThoughtScrolls.clear();
      dirtyThoughtScrolls.clear();
      deferredSelectionScrolls.clear();
      pendingFullThoughtScan = false;
      try { window.__kupaDesktopHost?.resetThoughtTargets?.(); } catch (_e) {}
      if (typeof unsubThoughtTheme === 'function') {
        try { unsubThoughtTheme(); } catch (_e) {}
        unsubThoughtTheme = null;
      }
      document.removeEventListener('pointerenter', onDocPointerEnter, true);
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('selectionchange', onThoughtSelectionChange);
      document.removeEventListener('DOMContentLoaded', onDomReady);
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

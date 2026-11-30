'__AG_PROMPT_PREDICT_START__';
(() => {
  'use strict';

  try {
    const g = globalThis;
    if (g.__agPromptPredictInstalled) return;
    if (typeof g.window === 'undefined' || typeof g.document === 'undefined') return;
    if (!g.window.__kupadeskDesktopBridge || typeof g.window.__kupadeskDesktopBridge.invoke !== 'function') return;

    let isTopFrame = false;
    try {
      isTopFrame = Boolean(g.window.top && g.window.self && g.window.top === g.window.self);
    } catch (_e) {
      isTopFrame = false;
    }
    if (!isTopFrame) return;

    if (g.document.getElementById('card-desktop-mount') && !g.__kupadeskPanelEmbedded) return;
    if (g.__kupaFeatures && g.__kupaFeatures.promptPredict === false) return;

    g.__agPromptPredictInstalled = true;

    const STYLE_ID = 'kupa-prompt-predict-style';
    const OVERLAY_ATTR = 'data-kupa-prompt-ghost';
    const ACTIVE_WRAP_ATTR = 'data-kupa-ghost-active';
    const NATIVE_PH_ATTR = 'data-kupa-native-ph';
    const SR_HINT_ID = 'kupa-prompt-predict-sr';
    const SKIP_LOC_ATTR = 'data-ag-localization-skip';
    const TURN_CACHE_MAX = 40;
    const DISMISSED_MAX = 40;
    const SETTLE_AFTER_RUN_MS = 450;

    let destroyed = false;
    let isComposing = false;
    let wasRunning = false;
    let reqSeq = 0;
    let pendingTimer = null;
    let scanRaf = 0;
    let lastConvId = '';
    let activeConvId = '';
    let activeTurnKey = '';
    let activeSuggestion = '';
    let activeVisible = false;
    let shownTurnKey = '';
    let consecutiveIgnores = 0;
    let ignoredSkipCounter = 0;

    let boundPaneRoot = null;
    let boundWrapper = null;
    let boundEditor = null;
    let boundNativePh = null;
    let overlayEl = null;
    let ghostTextEl = null;
    let ghostKbdEl = null;
    let srHintEl = null;
    let fadeOutTimer = null;
    let rootWaitTimer = null;
    let unsubFeatures = null;

    const turnCache = new Map(); // hashedTurnKey -> suggestion (string, '' means silent/NONE)
    const dismissedTurns = new Map(); // hashedTurnKey -> timestamp (bounded LRU)

    const CLIENT_SECRET_PATTERNS = [
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      /[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      /("(?:api[_-]?key|secret|token|password|passwd|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|authorization|csrf[_-]?token)"\s*:\s*")([^"\r\n]{4,})(")/gi,
      /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
      /\bAIza[0-9A-Za-z_-]{20,}\b/g,
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
      /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
      /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      /((?:api[_-]?key|secret|token|password|passwd|csrf[_-]?token|access[_-]?token)\s*[:=]\s*["']?)[^\s"'`,;]{6,}/gi,
    ];

    function redactBeforeSlice(raw) {
      let out = String(raw || '');
      if (!out) return '';
      for (const re of CLIENT_SECRET_PATTERNS) {
        out = out.replace(re, (...args) => {
          if (args.length >= 6 && typeof args[1] === 'string' && args[3] === '"') {
            return `${args[1]}[REDACTED]${args[3]}`;
          }
          if (args.length >= 4 && typeof args[1] === 'string' && args[1]) {
            return `${args[1]}[REDACTED]`;
          }
          return '[REDACTED]';
        });
      }
      return out;
    }

    function fnv1aHex(input) {
      const s = String(input || '');
      let h1 = 0x811c9dc5;
      let h2 = 0x9e3779b9;
      for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= ch ^ (i & 0xff);
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
      }
      return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
    }

    function isFeatureEnabled() {
      return !g.__kupaFeatures || g.__kupaFeatures.promptPredict !== false;
    }

    function prefersReducedMotion() {
      const rt = g.window?.__kupaRuntime;
      if (rt && typeof rt.prefersReducedMotion === 'function') return rt.prefersReducedMotion();
      return Boolean(
        g.window.matchMedia && g.window.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
    }

    function detectThemeMode() {
      const rt = g.window?.__kupaRuntime;
      if (rt?.theme && typeof rt.theme.get === 'function') return rt.theme.get();
      try {
        const root = g.document.documentElement;
        const body = g.document.body;
        const explicit = String(
          root?.dataset?.theme || body?.dataset?.theme || root?.getAttribute?.('data-color-mode') || ''
        ).toLowerCase();
        if (explicit === 'dark' || explicit === 'light') return explicit;
        if (body?.classList?.contains('light') || root?.classList?.contains('light')) return 'light';
        if (body?.classList?.contains('dark') || root?.classList?.contains('dark')) return 'dark';
        if (typeof g.window.matchMedia === 'function') {
          return g.window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
      } catch (_e) {}
      return 'dark';
    }

    function ensureStyle() {
      if (destroyed) return;
      const doc = g.document;
      if (doc.getElementById(STYLE_ID)) return;
      const head = doc.head || doc.documentElement;
      if (!head) return;
      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = `
        [${ACTIVE_WRAP_ATTR}="1"] [data-lexical-placeholder="true"],
        [${ACTIVE_WRAP_ATTR}="1"] [${NATIVE_PH_ATTR}="1"] {
          opacity: 0 !important;
          visibility: hidden !important;
          transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1) !important;
        }
        [${ACTIVE_WRAP_ATTR}="1"] textarea::placeholder,
        [${ACTIVE_WRAP_ATTR}="1"] input::placeholder {
          opacity: 0 !important;
          color: transparent !important;
        }
        .kupa-ghost-sr {
          position: absolute;
          width: 1px;
          height: 1px;
          padding: 0;
          margin: -1px;
          overflow: hidden;
          clip: rect(0, 0, 0, 0);
          white-space: nowrap;
          border: 0;
        }
        .kupa-ghost-overlay {
          position: absolute;
          left: 8px;
          right: 8px;
          top: 8px;
          z-index: 1;
          display: flex;
          align-items: flex-start;
          gap: 6px;
          min-width: 0;
          max-width: calc(100% - 16px);
          pointer-events: none;
          user-select: none;
          font-size: 14px;
          line-height: 24px;
          opacity: 0;
          transform: translate3d(0, 2px, 0);
          transition:
            opacity 180ms cubic-bezier(0.22, 1, 0.36, 1),
            transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
          will-change: opacity, transform;
        }
        .kupa-ghost-overlay[data-state="visible"] {
          opacity: 1;
          transform: translate3d(0, 0, 0);
        }
        .kupa-ghost-overlay[data-state="accepted"] {
          opacity: 0;
          transform: translate3d(5px, 0, 0);
          transition:
            opacity 110ms cubic-bezier(0.4, 0, 1, 1),
            transform 110ms cubic-bezier(0.4, 0, 1, 1);
        }
        .kupa-ghost-overlay[data-state="hidden"] {
          opacity: 0;
          transform: translate3d(0, 2px, 0);
          visibility: hidden;
        }
        .kupa-ghost-text {
          min-width: 0;
          flex: 0 1 auto;
          display: -webkit-box;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
          overflow: hidden;
          overflow-wrap: anywhere;
          white-space: normal;
          color: rgba(244, 244, 245, 0.64);
        }
        .kupa-ghost-overlay[data-theme="light"] .kupa-ghost-text {
          color: rgba(29, 31, 33, 0.66);
        }
        .kupa-ghost-kbd {
          pointer-events: auto;
          cursor: pointer;
          flex: none;
          margin-top: 2px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          height: 19px;
          padding: 0 5px;
          border-radius: 5px;
          font-family: inherit;
          font-size: 10.5px;
          font-weight: 500;
          letter-spacing: 0.01em;
          line-height: 1;
          color: rgba(244, 244, 245, 0.78);
          background: rgba(255, 255, 255, 0.08);
          border: 1px solid rgba(255, 255, 255, 0.16);
          box-shadow: 0 1px 0 rgba(0, 0, 0, 0.25);
          transition:
            opacity 120ms cubic-bezier(0.2, 0, 0, 1),
            background-color 120ms cubic-bezier(0.2, 0, 0, 1),
            border-color 120ms cubic-bezier(0.2, 0, 0, 1),
            transform 90ms cubic-bezier(0.2, 0, 0, 1);
        }
        .kupa-ghost-overlay[data-theme="light"] .kupa-ghost-kbd {
          color: rgba(29, 31, 33, 0.76);
          background: rgba(0, 0, 0, 0.05);
          border-color: rgba(0, 0, 0, 0.16);
          box-shadow: 0 1px 0 rgba(0, 0, 0, 0.08);
        }
        .kupa-ghost-kbd:hover {
          background: color-mix(in srgb, var(--foreground, currentColor) 14%, transparent);
          border-color: color-mix(in srgb, var(--foreground, currentColor) 26%, transparent);
        }
        .kupa-ghost-kbd:active {
          transform: scale(0.94);
        }
        @media (prefers-reduced-motion: reduce) {
          [${ACTIVE_WRAP_ATTR}="1"] [data-lexical-placeholder="true"],
          [${ACTIVE_WRAP_ATTR}="1"] [${NATIVE_PH_ATTR}="1"],
          .kupa-ghost-overlay,
          .kupa-ghost-kbd {
            transition: none !important;
            transform: none !important;
          }
        }
      `;
      head.appendChild(style);
    }

    function setTurnCache(key, suggestion) {
      if (turnCache.has(key)) turnCache.delete(key);
      turnCache.set(key, suggestion);
      while (turnCache.size > TURN_CACHE_MAX) {
        const first = turnCache.keys().next().value;
        turnCache.delete(first);
      }
    }

    function markTurnDismissed(key) {
      if (!key) return;
      if (dismissedTurns.has(key)) dismissedTurns.delete(key);
      dismissedTurns.set(key, Date.now());
      while (dismissedTurns.size > DISMISSED_MAX) {
        const first = dismissedTurns.keys().next().value;
        dismissedTurns.delete(first);
      }
    }

    function isElementVisible(el) {
      if (!el || !el.isConnected) return false;
      if (el.closest && el.closest('[hidden], [inert]')) return false;
      const st = g.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      return Boolean(r && r.width > 0 && r.height > 0);
    }

    function findPaneRootForComposer(box) {
      if (!box) return g.document;
      let cur = box.parentElement;
      let fallbackContainer = null;
      while (cur && cur !== g.document.body && cur !== g.document.documentElement) {
        if (
          cur.getAttribute &&
          (cur.getAttribute('data-testid') === 'conversation-view' || cur.hasAttribute('data-cascade-id'))
        ) {
          return cur;
        }
        if (!fallbackContainer && cur.querySelector && cur.querySelector('[data-testid="agent-response"]')) {
          fallbackContainer = cur;
        }
        cur = cur.parentElement;
      }
      return fallbackContainer || g.document;
    }

    function getConversationIdForPane(paneRoot) {
      if (paneRoot && paneRoot !== g.document) {
        const selfId = paneRoot.getAttribute && paneRoot.getAttribute('data-cascade-id');
        if (selfId) return String(selfId).trim();
        const nested = paneRoot.querySelector && paneRoot.querySelector('[data-cascade-id]');
        if (nested) {
          const val = String(nested.getAttribute('data-cascade-id') || '').trim();
          if (val) return val;
        }
      }
      try {
        const m = String(g.location?.pathname || '').match(/\/c\/([0-9a-f-]{8,})/i);
        if (m) return m[1];
      } catch (_e) {}
      const el = g.document.querySelector('[data-cascade-id]');
      return el ? String(el.getAttribute('data-cascade-id') || '').trim() : '';
    }

    function findActiveComposerParts() {
      const boxes = Array.from(g.document.querySelectorAll('[data-testid="agent-input-box"]')).filter(isElementVisible);
      if (!boxes.length) return null;

      const activeEl = g.document.activeElement;
      let chosenBox =
        boxes.find((b) => activeEl && (b === activeEl || (b.contains && b.contains(activeEl)))) ||
        boxes[0];

      const editor = chosenBox.querySelector('[contenteditable="true"], textarea');
      if (!editor || !editor.parentElement) return null;
      const paneRoot = findPaneRootForComposer(chosenBox);
      return { box: chosenBox, wrapper: editor.parentElement, editor, paneRoot };
    }

    function getEditorText(editor) {
      if (!editor) return '';
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        return String(editor.value || '').replace(/[\u200b\ufeff]/g, '').trim();
      }
      return String(editor.innerText || editor.textContent || '')
        .replace(/[\u200b\ufeff\u00a0]/g, '')
        .trim();
    }

    function isEditorEmpty(editor) {
      if (!editor || !editor.isConnected) return false;
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        return String(editor.value || '').length === 0;
      }
      if (getEditorText(editor).length > 0) return false;
      if (editor.querySelector && editor.querySelector('img, [data-lexical-decorator="true"], [data-uri]')) {
        return false;
      }
      return true;
    }

    function hasVisiblePopupMenu() {
      const candidates = g.document.querySelectorAll(
        '[role="listbox"], [role="menu"], [data-radix-popper-content-wrapper]'
      );
      for (const el of candidates) {
        if (!el || !el.isConnected) continue;
        if (el.closest && el.closest('#kupadesk-float-host, [data-kupa-own="1"]')) continue;
        const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (rect && rect.width > 10 && rect.height > 10) {
          const st = g.getComputedStyle(el);
          if (st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05) {
            return true;
          }
        }
      }
      return false;
    }

    function isPaneRunning(paneRoot, box) {
      if (box && box.querySelector && box.querySelector('[data-testid="input-cancel-button"]')) return true;
      if (paneRoot && paneRoot.querySelector && paneRoot.querySelector('[data-testid="input-cancel-button"]')) {
        return true;
      }
      return false;
    }

    function extractCleanElementText(rootEl) {
      if (!rootEl) return '';
      const skipSelectors = [
        'h6.sr-only',
        '[data-testid="worked-for-collapsible"]',
        '[data-testid="step-plan-chip"]',
        '[data-testid="system-message-row"]',
        '[data-testid="turn-cards-container"]',
        '[data-kd-thought-trans="1"]',
        '[data-kd-thought-ctrl="1"]',
        '[data-kd-thought-menu="1"]',
        '[data-kupa-pf-bar="1"]',
      ];
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = String(node.nodeValue || '').trim();
          if (t) parts.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        for (const sel of skipSelectors) {
          if (node.matches && node.matches(sel)) return;
        }
        if (node.querySelector && node.children && node.children.length <= 3) {
          const trig = node.querySelector(':scope > [data-testid="thinking-collapsible-trigger"]');
          if (trig) return;
        }
        if (node.getAttribute && node.getAttribute('data-testid') === 'thinking-collapsible-trigger') {
          return;
        }
        if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') {
          return;
        }
        for (const ch of node.childNodes) {
          walk(ch);
        }
      };
      walk(rootEl);
      return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function extractLastTurnContext(paneRoot) {
      const scope = paneRoot || g.document;
      const resps = Array.from(scope.querySelectorAll('[data-testid="agent-response"]'));
      if (!resps.length) return null;
      const lastResp = resps[resps.length - 1];
      const rawAssistant = extractCleanElementText(lastResp);
      if (!rawAssistant || rawAssistant.length < 6) return null;

      const userNodes = Array.from(scope.querySelectorAll('[data-testid="user-message-content"]'));
      const rawUser = userNodes.length
        ? String(userNodes[userNodes.length - 1].innerText || userNodes[userNodes.length - 1].textContent || '').trim()
        : '';

      const changedHeader = lastResp.querySelector('[data-testid="changed-files-card-header"]');
      const rawChanged = changedHeader
        ? String(changedHeader.innerText || changedHeader.textContent || '')
            .replace(/\s+/g, ' ')
            .replace(/审查\s*$/, '')
            .trim()
        : '';

      // 先在完整文本上做凭据脱敏，再截断与建哈希键（避免残缺 PEM 绕过脱敏，也避免明文落入缓存键）
      const safeUser = redactBeforeSlice(rawUser);
      const safeAssistant = redactBeforeSlice(rawAssistant);
      const safeChanged = redactBeforeSlice(rawChanged);
      const convId = getConversationIdForPane(paneRoot);
      const turnHash = fnv1aHex(
        `${convId}\u0000r${resps.length}\u0000u${userNodes.length}\u0000${safeUser}\u0000${safeAssistant}\u0000${safeChanged}`
      );
      return {
        conversationId: convId,
        turnKey: `${convId || 'local'}:${resps.length}:${turnHash}`,
        lastUser: safeUser.slice(-500),
        lastAssistant: safeAssistant.slice(-1600),
        changedSummary: safeChanged.slice(0, 180),
      };
    }

    function cleanupEditorBinding() {
      if (boundNativePh) {
        boundNativePh.removeAttribute(NATIVE_PH_ATTR);
        boundNativePh = null;
      }
      if (boundWrapper) {
        boundWrapper.removeAttribute(ACTIVE_WRAP_ATTR);
      }
      if (boundEditor && srHintEl) {
        const curDesc = String(boundEditor.getAttribute('aria-describedby') || '');
        if (curDesc.includes(SR_HINT_ID)) {
          const nextDesc = curDesc
            .split(/\s+/)
            .filter((x) => x && x !== SR_HINT_ID)
            .join(' ');
          if (nextDesc) boundEditor.setAttribute('aria-describedby', nextDesc);
          else boundEditor.removeAttribute('aria-describedby');
        }
      }
      if (overlayEl && overlayEl.parentElement) {
        overlayEl.remove();
      }
      if (srHintEl && srHintEl.parentElement) {
        srHintEl.remove();
      }
      overlayEl = null;
      ghostTextEl = null;
      ghostKbdEl = null;
      srHintEl = null;
      // 编辑器换绑/重挂时强制复位 IME 组合态与可见状态，杜绝残留状态或隐身误采纳
      isComposing = false;
      activeVisible = false;
      activeSuggestion = '';
      activeTurnKey = '';
      activeConvId = '';
    }

    function detectNativePlaceholderNode(wrapper, editor) {
      if (!wrapper) return null;
      const lexicalPh = wrapper.querySelector && wrapper.querySelector('[data-lexical-placeholder="true"]');
      if (lexicalPh && lexicalPh !== editor && !lexicalPh.hasAttribute(OVERLAY_ATTR)) {
        return lexicalPh;
      }
      for (const ch of Array.from(wrapper.children)) {
        if (ch === editor || ch.hasAttribute(OVERLAY_ATTR)) continue;
        if (
          ch.tagName === 'P' ||
          ch.hasAttribute('data-placeholder') ||
          /placeholder/i.test(String(ch.className || ''))
        ) {
          const cs = g.getComputedStyle(ch);
          if (cs.pointerEvents === 'none' || cs.position === 'absolute') {
            return ch;
          }
        }
      }
      return null;
    }

    function syncNativePlaceholderBinding(wrapper, editor) {
      if (!wrapper) return null;
      if (boundNativePh && !boundNativePh.isConnected) {
        boundNativePh = null;
      }
      const nextPh = detectNativePlaceholderNode(wrapper, editor);
      if (boundNativePh && boundNativePh !== nextPh) {
        boundNativePh.removeAttribute(NATIVE_PH_ATTR);
      }
      boundNativePh = nextPh;
      if (nextPh) {
        if (nextPh.getAttribute(NATIVE_PH_ATTR) !== '1') {
          nextPh.setAttribute(NATIVE_PH_ATTR, '1');
        }
        if (overlayEl) {
          try {
            const pcs = g.getComputedStyle(nextPh);
            if (pcs.top && pcs.top !== 'auto') overlayEl.style.top = pcs.top;
            if (pcs.left && pcs.left !== 'auto') overlayEl.style.left = pcs.left;
            if (pcs.right && pcs.right !== 'auto') overlayEl.style.right = pcs.right;
            if (pcs.fontSize) overlayEl.style.fontSize = pcs.fontSize;
            if (pcs.lineHeight) overlayEl.style.lineHeight = pcs.lineHeight;
          } catch (_e) {}
        }
      }
      return nextPh;
    }

    function ensureOverlayAttached() {
      if (destroyed) return null;
      const parts = findActiveComposerParts();
      if (!parts) return null;
      ensureStyle();

      if (boundWrapper !== parts.wrapper || boundEditor !== parts.editor || boundPaneRoot !== parts.paneRoot) {
        cleanupEditorBinding();
        boundWrapper = parts.wrapper;
        boundEditor = parts.editor;
        boundPaneRoot = parts.paneRoot;

        overlayEl = g.document.createElement('div');
        overlayEl.className = 'kupa-ghost-overlay';
        overlayEl.setAttribute(OVERLAY_ATTR, '1');
        if (g.window?.__kupaRuntime?.markOwnHost) g.window.__kupaRuntime.markOwnHost(overlayEl);
        else {
          overlayEl.setAttribute('data-kupa-own', '1');
          overlayEl.setAttribute(SKIP_LOC_ATTR, 'true');
        }
        overlayEl.setAttribute('aria-hidden', 'true');
        overlayEl.setAttribute('data-state', 'hidden');
        overlayEl.setAttribute('data-theme', detectThemeMode());

        ghostTextEl = g.document.createElement('span');
        ghostTextEl.className = 'kupa-ghost-text';

        ghostKbdEl = g.document.createElement('kbd');
        ghostKbdEl.className = 'kupa-ghost-kbd';
        ghostKbdEl.textContent = 'Tab';
        ghostKbdEl.title = '按 Tab 填入输入框编辑，按 Esc 收起';
        ghostKbdEl.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
        });
        ghostKbdEl.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          acceptActiveSuggestion();
        });

        srHintEl = g.document.createElement('span');
        srHintEl.id = SR_HINT_ID;
        srHintEl.className = 'kupa-ghost-sr';
        srHintEl.setAttribute(OVERLAY_ATTR, '1');
        srHintEl.setAttribute(SKIP_LOC_ATTR, 'true');

        overlayEl.appendChild(ghostTextEl);
        overlayEl.appendChild(ghostKbdEl);
        parts.wrapper.appendChild(overlayEl);
        parts.wrapper.appendChild(srHintEl);
      }

      // 每次检查都重新识别 React Lexical 动态重建的原生占位节点，彻底杜绝新占位文字重影
      syncNativePlaceholderBinding(parts.wrapper, parts.editor);
      return parts;
    }

    function syncEditorAriaHint(text) {
      if (!boundEditor || !srHintEl) return;
      if (text) {
        srHintEl.textContent = `下一句提示词建议：${text}，按 Tab 填入编辑，按 Esc 收起`;
        const cur = String(boundEditor.getAttribute('aria-describedby') || '');
        if (!cur.split(/\s+/).includes(SR_HINT_ID)) {
          boundEditor.setAttribute('aria-describedby', cur ? `${cur} ${SR_HINT_ID}` : SR_HINT_ID);
        }
      } else {
        srHintEl.textContent = '';
      }
    }

    function showGhost(text, turnKey, convId) {
      if (destroyed || !isFeatureEnabled() || !text) return;
      const parts = ensureOverlayAttached();
      if (!parts || !overlayEl || !ghostTextEl) return;
      if (getConversationIdForPane(parts.paneRoot) !== convId) return;
      if (!isEditorEmpty(parts.editor) || isComposing || isPaneRunning(parts.paneRoot, parts.box)) return;

      clearTimeout(fadeOutTimer);
      activeSuggestion = text;
      activeTurnKey = turnKey;
      activeConvId = convId;
      activeVisible = true;
      shownTurnKey = turnKey;

      overlayEl.setAttribute('data-theme', detectThemeMode());
      ghostTextEl.textContent = text;
      ghostTextEl.title = text;
      syncEditorAriaHint(text);
      parts.wrapper.setAttribute(ACTIVE_WRAP_ATTR, '1');
      overlayEl.setAttribute('data-state', 'hidden');
      if (prefersReducedMotion() || typeof g.requestAnimationFrame !== 'function') {
        overlayEl.setAttribute('data-state', 'visible');
      } else {
        g.requestAnimationFrame(() => {
          if (!destroyed && activeVisible && overlayEl && boundEditor === parts.editor && isEditorEmpty(parts.editor)) {
            overlayEl.setAttribute('data-state', 'visible');
          }
        });
      }
    }

    function hideGhost({ mode = 'hidden', clearActive = false } = {}) {
      clearTimeout(fadeOutTimer);
      activeVisible = false;
      syncEditorAriaHint('');
      if (clearActive) {
        activeSuggestion = '';
        activeTurnKey = '';
        activeConvId = '';
      }
      if (boundWrapper) {
        boundWrapper.removeAttribute(ACTIVE_WRAP_ATTR);
      }
      if (!overlayEl) return;
      if (mode === 'accepted' && !prefersReducedMotion()) {
        overlayEl.setAttribute('data-state', 'accepted');
        fadeOutTimer = setTimeout(() => {
          if (!activeVisible && overlayEl) {
            overlayEl.setAttribute('data-state', 'hidden');
          }
        }, 125);
      } else {
        overlayEl.setAttribute('data-state', 'hidden');
      }
    }

    function isSelectionSafeForAccept(editor) {
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        return editor.selectionStart === editor.selectionEnd;
      }
      const sel = g.window.getSelection && g.window.getSelection();
      if (!sel || sel.rangeCount === 0) return true;
      const anchor = sel.anchorNode;
      if (anchor && anchor !== editor && !(editor.contains && editor.contains(anchor))) {
        return true;
      }
      return Boolean(sel.isCollapsed);
    }

    function insertTextIntoEditor(editor, text) {
      if (!editor || !editor.isConnected || !text) return false;
      if (!isEditorEmpty(editor)) return false;

      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        editor.focus();
        if (String(editor.value || '').length > 0) return false;
        const proto = editor.tagName === 'TEXTAREA' ? g.HTMLTextAreaElement?.prototype : g.HTMLInputElement?.prototype;
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(editor, text);
        else editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        try {
          editor.setSelectionRange(text.length, text.length);
        } catch (_e) {}
        return true;
      }

      // 优先使用原生 Lexical 选区 + 单次标准编辑事务（严禁直接覆写根节点 textContent 破坏 Lexical 协调器）
      try {
        editor.focus();
        const sel = g.window.getSelection && g.window.getSelection();
        if (sel) {
          const anchor = sel.anchorNode;
          const inside = Boolean(anchor && (anchor === editor || (editor.contains && editor.contains(anchor))));
          if (!inside) {
            const range = g.document.createRange();
            const targetNode = editor.firstElementChild || editor;
            range.selectNodeContents(targetNode);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      } catch (_e) {}

      // 通道 1：浏览器原生 insertText（Lexical / contenteditable 均通过 beforeinput 原生接管为单次事务）
      try {
        if (typeof g.document.execCommand === 'function') {
          const ok = g.document.execCommand('insertText', false, text);
          if (ok || !isEditorEmpty(editor)) {
            return true;
          }
        }
      } catch (_e) {}

      // 通道 2：标准 ClipboardEvent('paste')（Lexical PlainTextPlugin / RichTextPlugin 原生监听）
      try {
        if (typeof g.DataTransfer === 'function' && typeof g.ClipboardEvent === 'function') {
          const dt = new g.DataTransfer();
          dt.setData('text/plain', text);
          const ev = new g.ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          });
          editor.dispatchEvent(ev);
          if (ev.defaultPrevented || !isEditorEmpty(editor)) {
            return true;
          }
        }
      } catch (_e) {}

      // 通道 3：标准 InputEvent('beforeinput')
      try {
        if (typeof g.InputEvent === 'function') {
          const ev = new g.InputEvent('beforeinput', {
            inputType: 'insertText',
            data: text,
            bubbles: true,
            cancelable: true,
          });
          editor.dispatchEvent(ev);
          return Boolean(ev.defaultPrevented || !isEditorEmpty(editor));
        }
      } catch (_e) {}

      return false;
    }

    function canAcceptActiveSuggestion() {
      if (destroyed || !isFeatureEnabled()) return false;
      if (!activeVisible || !activeSuggestion || !activeTurnKey) return false;
      if (!overlayEl || overlayEl.getAttribute('data-state') !== 'visible') return false;
      if (!boundEditor || !boundEditor.isConnected) return false;
      if (isComposing || hasVisiblePopupMenu()) return false;
      const parts = findActiveComposerParts();
      if (!parts || parts.editor !== boundEditor) return false;
      if (isPaneRunning(parts.paneRoot, parts.box)) return false;
      if (getConversationIdForPane(parts.paneRoot) !== activeConvId) return false;
      if (!isEditorEmpty(boundEditor)) return false;
      if (!isSelectionSafeForAccept(boundEditor)) return false;
      const ctx = extractLastTurnContext(parts.paneRoot);
      if (!ctx || ctx.turnKey !== activeTurnKey) return false;
      return true;
    }

    function acceptActiveSuggestion() {
      if (!canAcceptActiveSuggestion()) return false;
      const textToInsert = activeSuggestion;
      const editor = boundEditor;
      consecutiveIgnores = 0;
      ignoredSkipCounter = 0;
      shownTurnKey = '';
      hideGhost({ mode: 'accepted', clearActive: false });
      return insertTextIntoEditor(editor, textToInsert);
    }

    function dismissActiveSuggestion() {
      if (!activeVisible) return false;
      if (activeTurnKey) markTurnDismissed(activeTurnKey);
      shownTurnKey = '';
      hideGhost({ mode: 'hidden', clearActive: true });
      return true;
    }

    function shouldSkipDueToBackoff() {
      if (consecutiveIgnores >= 12) return true;
      if (consecutiveIgnores >= 6) {
        ignoredSkipCounter++;
        return ignoredSkipCounter % 2 === 1;
      }
      return false;
    }

    async function requestPredictionForContext(ctx, expectedEditor, expectedPaneRoot) {
      if (destroyed || !isFeatureEnabled() || !ctx || !ctx.turnKey) return;
      if (dismissedTurns.has(ctx.turnKey)) return;

      if (turnCache.has(ctx.turnKey)) {
        const cached = turnCache.get(ctx.turnKey);
        if (cached) showGhost(cached, ctx.turnKey, ctx.conversationId);
        else hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      if (shouldSkipDueToBackoff()) return;

      const mySeq = ++reqSeq;
      try {
        const res = await g.window.__kupadeskDesktopBridge.invoke('prompt.predict', {
          conversationId: ctx.conversationId,
          turnKey: ctx.turnKey,
          lastUser: ctx.lastUser,
          lastAssistant: ctx.lastAssistant,
          changedSummary: ctx.changedSummary,
        });
        if (destroyed || mySeq !== reqSeq || !isFeatureEnabled()) return;
        if (!res || res.ok === false || res.data?.disabled) return;
        const suggestion = String(res.data?.suggestion || '').trim();
        setTurnCache(ctx.turnKey, suggestion);
        if (!suggestion) {
          hideGhost({ mode: 'hidden', clearActive: true });
          return;
        }
        if (dismissedTurns.has(ctx.turnKey)) return;
        const parts = findActiveComposerParts();
        if (!parts || parts.editor !== expectedEditor || parts.paneRoot !== expectedPaneRoot) return;
        if (getConversationIdForPane(parts.paneRoot) !== ctx.conversationId) return;
        if (!isEditorEmpty(parts.editor) || isComposing || isPaneRunning(parts.paneRoot, parts.box)) return;
        const latestCtx = extractLastTurnContext(parts.paneRoot);
        if (!latestCtx || latestCtx.turnKey !== ctx.turnKey) return;
        showGhost(suggestion, ctx.turnKey, ctx.conversationId);
      } catch (_e) {
        // 预测失败保持静默，绝不打断用户输入
      }
    }

    function schedulePredictionCheck(delayMs, expectedEditor, expectedPaneRoot, expectedConvId) {
      clearTimeout(pendingTimer);
      if (destroyed || !isFeatureEnabled()) return;
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (destroyed || !isFeatureEnabled()) return;
        const parts = ensureOverlayAttached();
        if (!parts || parts.editor !== expectedEditor || parts.paneRoot !== expectedPaneRoot) return;
        if (getConversationIdForPane(parts.paneRoot) !== expectedConvId) return;
        if (isPaneRunning(parts.paneRoot, parts.box) || isComposing || !isEditorEmpty(parts.editor)) return;
        const ctx = extractLastTurnContext(parts.paneRoot);
        if (!ctx) return;
        void requestPredictionForContext(ctx, parts.editor, parts.paneRoot);
      }, delayMs);
    }

    function syncState() {
      if (destroyed) return;
      if (!isFeatureEnabled()) {
        clearTimeout(pendingTimer);
        reqSeq++;
        hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const parts = ensureOverlayAttached();
      if (!parts) {
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const convId = getConversationIdForPane(parts.paneRoot);
      if (convId !== lastConvId) {
        lastConvId = convId;
        consecutiveIgnores = 0;
        ignoredSkipCounter = 0;
        shownTurnKey = '';
        wasRunning = isPaneRunning(parts.paneRoot, parts.box);
        reqSeq++;
        clearTimeout(pendingTimer);
        hideGhost({ mode: 'hidden', clearActive: true });
      }

      const running = isPaneRunning(parts.paneRoot, parts.box);
      if (running) {
        if (!wasRunning && shownTurnKey) {
          consecutiveIgnores++;
          shownTurnKey = '';
        }
        wasRunning = true;
        reqSeq++;
        clearTimeout(pendingTimer);
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const justFinished = wasRunning;
      wasRunning = false;

      if (!isEditorEmpty(parts.editor)) {
        clearTimeout(pendingTimer);
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: false });
        return;
      }

      const ctx = extractLastTurnContext(parts.paneRoot);
      // 若当前轮次内容已变更，立刻撤销旧预测，杜绝跨轮次残留
      if (activeTurnKey && (!ctx || ctx.turnKey !== activeTurnKey)) {
        hideGhost({ mode: 'hidden', clearActive: true });
      }

      // 若用户采纳后又删空输入框，且仍处于同一已完成轮次：0ms 从缓存重武装，不重复调用模型
      if (
        !activeVisible &&
        ctx &&
        activeSuggestion &&
        activeTurnKey === ctx.turnKey &&
        activeConvId === convId &&
        !dismissedTurns.has(ctx.turnKey)
      ) {
        showGhost(activeSuggestion, ctx.turnKey, convId);
        return;
      }

      // 仅在刚结束一轮 AI 回复后自动触发新预测（回看旧历史对话不额外发起模型请求，避免意外消耗额度）
      if (justFinished) {
        schedulePredictionCheck(SETTLE_AFTER_RUN_MS, parts.editor, parts.paneRoot, convId);
        return;
      }

      // 若之前已为本轮生成过缓存且未被 Esc 忽略，切换回来时 0ms 复用缓存
      if (!activeVisible && ctx && !dismissedTurns.has(ctx.turnKey) && turnCache.has(ctx.turnKey)) {
        const cached = turnCache.get(ctx.turnKey);
        if (cached) showGhost(cached, ctx.turnKey, convId);
      }
    }

    function scheduleSync() {
      if (destroyed || scanRaf) return;
      if (typeof g.requestAnimationFrame === 'function') {
        scanRaf = g.requestAnimationFrame(() => {
          scanRaf = 0;
          syncState();
        });
      } else {
        scanRaf = setTimeout(() => {
          scanRaf = 0;
          syncState();
        }, 16);
      }
    }

    function isOwnOverlayNode(target) {
      if (!target) return false;
      if (overlayEl && (target === overlayEl || (overlayEl.contains && overlayEl.contains(target)))) return true;
      if (srHintEl && (target === srHintEl || (srHintEl.contains && srHintEl.contains(target)))) return true;
      return Boolean(target.getAttribute && target.getAttribute(OVERLAY_ATTR) === '1');
    }

    const onKeyDown = (e) => {
      if (destroyed || !isFeatureEnabled() || !activeVisible || !activeSuggestion) return;
      if (e.defaultPrevented) return;
      if (!boundEditor || !boundEditor.isConnected) return;
      if (isComposing || e.isComposing || e.keyCode === 229) return;
      if (hasVisiblePopupMenu()) return;

      const activeEl = g.document.activeElement;
      const insideEditor =
        activeEl === boundEditor || (boundEditor.contains && boundEditor.contains(activeEl));
      if (!insideEditor) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismissActiveSuggestion();
        return;
      }

      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
      if (!isEditorEmpty(boundEditor)) return;

      if (e.key === 'Tab' || e.key === 'ArrowRight') {
        if (!canAcceptActiveSuggestion()) return;
        e.preventDefault();
        e.stopPropagation();
        acceptActiveSuggestion();
      }
    };

    const onCompositionStart = (e) => {
      if (!boundEditor || !e.target) return;
      if (e.target !== boundEditor && !(boundEditor.contains && boundEditor.contains(e.target))) return;
      isComposing = true;
      if (activeVisible) hideGhost({ mode: 'hidden', clearActive: false });
    };

    const onCompositionEnd = (e) => {
      if (boundEditor && e.target && e.target !== boundEditor && !(boundEditor.contains && boundEditor.contains(e.target))) {
        return;
      }
      isComposing = false;
      scheduleSync();
    };

    const onInput = (e) => {
      if (!boundEditor || !e.target) return;
      if (e.target !== boundEditor && !(boundEditor.contains && boundEditor.contains(e.target))) return;
      if (!isEditorEmpty(boundEditor)) {
        reqSeq++;
        clearTimeout(pendingTimer);
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: false });
      } else {
        scheduleSync();
      }
    };

    const onFocusIn = () => {
      scheduleSync();
    };

    const domObserver = new MutationObserver((records) => {
      if (destroyed) return;
      const rt = g.window?.__kupaRuntime;
      for (const r of records) {
        const t = r.target;
        if (isOwnOverlayNode(t) || (rt?.isOwnNode && rt.isOwnNode(t))) continue;
        // 流式输出期间高频 DOM 变动仅在可能涉及控件/取消按钮变更时同步，过滤正文纯文本噪声
        if (wasRunning && t && t.nodeType === 1 && typeof t.closest === 'function') {
          if (t.closest('[data-testid="planner-response-text"], .monaco-editor')) continue;
        }
        scheduleSync();
        return;
      }
    });

    let observerStarted = false;
    function attachObserverWhenReady() {
      if (destroyed || observerStarted) return;
      const root = g.document.documentElement || g.document.body;
      if (root) {
        observerStarted = true;
        domObserver.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-testid', 'data-cascade-id', 'hidden', 'inert'],
        });
        syncState();
        return;
      }
      rootWaitTimer = setTimeout(attachObserverWhenReady, 30);
    }

    const onDomReady = () => {
      if (destroyed) return;
      attachObserverWhenReady();
    };

    g.document.addEventListener('keydown', onKeyDown, true);
    g.document.addEventListener('compositionstart', onCompositionStart, true);
    g.document.addEventListener('compositionend', onCompositionEnd, true);
    g.document.addEventListener('input', onInput, true);
    g.document.addEventListener('focusin', onFocusIn, true);

    if (typeof g.window.__kupaOnFeaturesChange === 'function') {
      unsubFeatures = g.window.__kupaOnFeaturesChange((features) => {
        if (features && features.promptPredict === false && typeof g.window.__agPromptPredictDestroy === 'function') {
          g.window.__agPromptPredictDestroy();
          return;
        }
        scheduleSync();
      });
    }

    g.window.__agPromptPredictDestroy = () => {
      if (destroyed) return;
      destroyed = true;
      reqSeq++;
      clearTimeout(pendingTimer);
      clearTimeout(fadeOutTimer);
      clearTimeout(rootWaitTimer);
      if (scanRaf) {
        if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(scanRaf);
        else clearTimeout(scanRaf);
        scanRaf = 0;
      }
      try { domObserver.disconnect(); } catch (_e) {}
      g.document.removeEventListener('DOMContentLoaded', onDomReady);
      g.document.removeEventListener('keydown', onKeyDown, true);
      g.document.removeEventListener('compositionstart', onCompositionStart, true);
      g.document.removeEventListener('compositionend', onCompositionEnd, true);
      g.document.removeEventListener('input', onInput, true);
      g.document.removeEventListener('focusin', onFocusIn, true);
      if (typeof unsubFeatures === 'function') {
        try { unsubFeatures(); } catch (_e) {}
      }
      cleanupEditorBinding();
      const styleEl = g.document.getElementById(STYLE_ID);
      if (styleEl) {
        try { styleEl.remove(); } catch (_e) {}
      }
      boundPaneRoot = null;
      boundWrapper = null;
      boundEditor = null;
      turnCache.clear();
      dismissedTurns.clear();
      g.__agPromptPredictInstalled = false;
      delete g.window.__agPromptPredictDestroy;
    };

    if (g.document.readyState === 'loading') {
      g.document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    } else {
      attachObserverWhenReady();
    }
  } catch (_err) {}
})();
'__AG_PROMPT_PREDICT_END__';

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
    const TURN_CACHE_MAX = 60;
    const DISMISSED_MAX = 60;
    const LOOKUP_CACHE_MAX = 100;
    const CONV_STATE_MAX = 40;
    const SETTLE_AFTER_RUN_MS = 450;
    const BACKOFF_COOLDOWN_MS = 10 * 60 * 1000;

    let destroyed = false;
    let isComposing = false;
    let reqSeq = 0;
    let lookupSeq = 0;
    let pendingTimer = null;
    let scanRaf = 0;
    let lastConvId = '';
    let activeConvId = '';
    let activeTurnKey = '';
    let activeTurnFp = '';
    let activeSuggestion = '';
    let activeVisible = false;

    let boundPaneRoot = null;
    let boundWrapper = null;
    let boundWrapperPatchedPos = false;
    let boundWrapperPrevPos = '';
    let boundEditor = null;
    let boundNativePh = null;
    let overlayEl = null;
    let ghostTextEl = null;
    let ghostKbdEl = null;
    let srHintEl = null;
    let fadeOutTimer = null;
    let rootWaitTimer = null;
    let unsubFeatures = null;

    const turnCache = new Map(); // turnKey -> suggestion (string, '' means silent/NONE)
    const dismissedTurns = new Map(); // turnKey -> timestamp (bounded LRU)
    const lookedUpTurns = new Map(); // turnKey -> timestamp (bounded LRU; avoids redundant lookup RPCs)
    const convStates = new Map(); // convSlot -> { wasRunning, pendingAfterClear, pendingTurnKey, shownTurnKey, consecutiveIgnores, ignoredSkipCounter, backoffUntil }
    let lastCtxMemo = null; // memoized extractLastTurnContext snapshot to avoid O(n) idle DOM walks

    // Canonical secret redaction table — kept in exact parity with lib/prompt-predictor.mjs
    // (enforced by tools/check-architecture.mjs).
    const CLIENT_SECRET_PATTERNS = [
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      /(['"](?:api[_-]?key|aws_secret_access_key|secret(?:[_-]?key)?|token|password|passwd|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|authorization|csrf[_-]?token)['"]\s*:\s*['"])([^'"\r\n]{4,})(['"])/gi,
      /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
      /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
      /\bAIza[0-9A-Za-z_-]{20,}\b/g,
      /\bAKIA[0-9A-Z]{16}\b/g,
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
      /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
      /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
      /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      /([a-z][a-z0-9+.-]{1,15}:\/\/[^:\s/@"'`]{1,64}:)([^@\s/"'`]{4,})(@)/gi,
      /((?:api[_-]?key|aws_secret_access_key|secret(?:[_-]?key)?|token|password|passwd|csrf[_-]?token|access[_-]?token)\s*[:=]\s*["']?)[^\s"'`,;]{6,}/gi,
    ];

    const PEM_END_LINE_RE = /^-----END [A-Z0-9 ]*PRIVATE KEY-----$/;
    const PEM_B64_LINE_RE = /^[A-Za-z0-9+/=]{16,}$/;

    function redactTruncatedPemEnds(text) {
      if (!text.includes('-----END ')) return text;
      const lines = text.split(/\r?\n/);
      const out = [];
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (PEM_END_LINE_RE.test(trimmed)) {
          while (out.length > 0 && PEM_B64_LINE_RE.test(out[out.length - 1].trim())) {
            out.pop();
          }
          out.push('[REDACTED]');
        } else {
          out.push(lines[i]);
        }
      }
      return out.join('\n');
    }

    function redactBeforeSlice(raw) {
      let out = String(raw || '');
      if (!out) return '';
      for (const re of CLIENT_SECRET_PATTERNS) {
        out = out.replace(re, (...args) => {
          if (
            args.length >= 6 &&
            typeof args[1] === 'string' &&
            typeof args[3] === 'string' &&
            (args[3] === '"' || args[3] === "'" || args[3] === '@')
          ) {
            return `${args[1]}[REDACTED]${args[3]}`;
          }
          if (args.length >= 4 && typeof args[1] === 'string' && args[1]) {
            return `${args[1]}[REDACTED]`;
          }
          return '[REDACTED]';
        });
      }
      return redactTruncatedPemEnds(out);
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

    function getConvState(convId) {
      const key = String(convId || 'local');
      let st = convStates.get(key);
      if (st) {
        convStates.delete(key);
        convStates.set(key, st);
        return st;
      }
      st = {
        wasRunning: false,
        pendingAfterClear: false,
        pendingTurnKey: '',
        shownTurnKey: '',
        consecutiveIgnores: 0,
        ignoredSkipCounter: 0,
        backoffUntil: 0,
      };
      convStates.set(key, st);
      while (convStates.size > CONV_STATE_MAX) {
        const first = convStates.keys().next().value;
        convStates.delete(first);
      }
      return st;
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
          align-items: center;
          gap: 6px;
          min-width: 0;
          max-width: calc(100% - 16px);
          pointer-events: none;
          user-select: none;
          font-size: 14px;
          line-height: 24px;
          color: var(--muted-foreground, color-mix(in srgb, currentColor 48%, transparent));
          opacity: 0;
          transform: translate3d(0, 2px, 0);
          transition:
            opacity 160ms cubic-bezier(0.22, 1, 0.36, 1),
            transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        .kupa-ghost-overlay[data-state="visible"] {
          opacity: 1;
          transform: translate3d(0, 0, 0);
        }
        .kupa-ghost-overlay[data-state="accepted"] {
          opacity: 0;
          transform: translate3d(4px, 0, 0);
          transition:
            opacity 100ms cubic-bezier(0.4, 0, 1, 1),
            transform 100ms cubic-bezier(0.4, 0, 1, 1);
        }
        .kupa-ghost-overlay[data-state="hidden"] {
          opacity: 0;
          transform: translate3d(0, 2px, 0);
          visibility: hidden;
        }
        .kupa-ghost-text {
          min-width: 0;
          flex: 0 1 auto;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: inherit;
          opacity: 0.92;
        }
        .kupa-ghost-kbd {
          position: relative;
          pointer-events: auto;
          cursor: pointer;
          flex: none;
          margin: 0;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          height: 15px;
          padding: 0 4px;
          border-radius: 3.5px;
          font-family: inherit;
          font-size: 9.5px;
          font-weight: 400;
          letter-spacing: 0.01em;
          line-height: 1;
          color: inherit;
          opacity: 0.48;
          background: transparent;
          border: 1px solid color-mix(in srgb, currentColor 24%, transparent);
          box-shadow: none;
          transition:
            opacity 130ms cubic-bezier(0.2, 0, 0, 1),
            background-color 130ms cubic-bezier(0.2, 0, 0, 1),
            border-color 130ms cubic-bezier(0.2, 0, 0, 1),
            transform 90ms cubic-bezier(0.2, 0, 0, 1);
        }
        .kupa-ghost-kbd::after {
          content: '';
          position: absolute;
          inset: -6px -6px;
        }
        .kupa-ghost-kbd:hover {
          opacity: 0.88;
          background: color-mix(in srgb, currentColor 9%, transparent);
          border-color: color-mix(in srgb, currentColor 36%, transparent);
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

    function markTurnLookedUp(key) {
      if (!key) return;
      if (lookedUpTurns.has(key)) lookedUpTurns.delete(key);
      lookedUpTurns.set(key, Date.now());
      while (lookedUpTurns.size > LOOKUP_CACHE_MAX) {
        const first = lookedUpTurns.keys().next().value;
        lookedUpTurns.delete(first);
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

    const BLOCK_BREAK_TAGS = new Set(['P', 'DIV', 'LI', 'BR', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR']);
    const INVISIBLE_TEXT_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'SVG', 'TEMPLATE']);

    // 零回流块级文本提取：保留段落/换行语义（对齐 innerText 与历史落盘 turnFp），跳过隐藏/脚本/SVG 文本且绝不触发强制布局
    function extractBlockAwareText(root) {
      if (!root) return '';
      const chunks = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const val = String(node.nodeValue || '');
          if (val) chunks.push(val);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = String(node.tagName || '').toUpperCase();
        if (INVISIBLE_TEXT_TAGS.has(tag)) return;
        if (node.hidden || node.style?.display === 'none' || node.style?.visibility === 'hidden') return;
        if (node.getAttribute?.('aria-hidden') === 'true') return;
        if (node.classList?.contains?.('sr-only')) return;
        if (tag === 'BR') {
          chunks.push('\n');
          return;
        }
        const isBlock = BLOCK_BREAK_TAGS.has(tag);
        if (isBlock && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) {
          chunks.push('\n');
        }
        for (const ch of node.childNodes) walk(ch);
        if (isBlock && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) {
          chunks.push('\n');
        }
      };
      walk(root);
      return chunks.join('').replace(/\n{3,}/g, '\n\n').trim();
    }

    function getEditorText(editor) {
      if (!editor) return '';
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        return String(editor.value || '').replace(/[\u200b\ufeff]/g, '').trim();
      }
      return extractBlockAwareText(editor)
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
      // 仅当 paneRoot 属于具体会话分屏而非全局 document 时扫描分屏内取消按钮，避免分屏互相误判
      if (paneRoot && paneRoot !== g.document && paneRoot.querySelector && paneRoot.querySelector('[data-testid="input-cancel-button"]')) {
        return true;
      }
      return false;
    }

    const CLEAN_TEXT_SKIP_SELECTOR = [
      'h6.sr-only',
      'button',
      '[data-kupa-step-role="process"]',
      '[data-testid="worked-for-collapsible"]',
      '[data-testid="step-plan-chip"]',
      '[data-testid="system-message-row"]',
      '[data-testid="turn-cards-container"]',
      '[data-kd-thought-trans="1"]',
      '[data-kd-thought-ctrl="1"]',
      '[data-kd-thought-menu="1"]',
      '[data-kupa-pf-bar="1"]',
    ].join(', ');

    function extractCleanElementText(rootEl) {
      if (!rootEl) return '';
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = String(node.nodeValue || '').trim();
          if (t) parts.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        if (node.tagName === 'BUTTON' || INVISIBLE_TEXT_TAGS.has(node.tagName)) return;
        if (node.matches && node.matches(CLEAN_TEXT_SKIP_SELECTOR)) return;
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
      const resps = scope.querySelectorAll('[data-testid="agent-response"]');
      if (!resps.length) return null;
      const lastResp = resps[resps.length - 1];
      const userNodes = scope.querySelectorAll('[data-testid="user-message-content"]');
      const lastUserNode = userNodes.length ? userNodes[userNodes.length - 1] : null;
      const convId = getConversationIdForPane(paneRoot);

      // 优先以末段 planner-response-text 长度作轻量指纹，避免大轮次每次拼接整棵 lastResp.textContent
      const replyNodes = lastResp.querySelectorAll('[data-testid="planner-response-text"]');
      const tailReply = replyNodes.length ? replyNodes[replyNodes.length - 1] : lastResp;
      const respLen = String(tailReply.textContent || '').length;
      const userLen = lastUserNode ? String(lastUserNode.textContent || '').length : 0;
      const respKids = (lastResp.childNodes ? lastResp.childNodes.length : 0) * 1000 + replyNodes.length;
      if (
        lastCtxMemo &&
        lastCtxMemo.convId === convId &&
        lastCtxMemo.lastResp === lastResp &&
        lastCtxMemo.tailReply === tailReply &&
        lastCtxMemo.respLen === respLen &&
        lastCtxMemo.respKids === respKids &&
        lastCtxMemo.lastUserNode === lastUserNode &&
        lastCtxMemo.userLen === userLen
      ) {
        return lastCtxMemo.ctx;
      }

      const rawAssistant = extractCleanElementText(lastResp);
      if (!rawAssistant || rawAssistant.length < 6) {
        lastCtxMemo = { convId, lastResp, tailReply, respLen, respKids, lastUserNode, userLen, ctx: null };
        return null;
      }

      const rawUser = lastUserNode ? extractBlockAwareText(lastUserNode) : '';

      const recentUserPrompts = [];
      if (userNodes.length > 1) {
        const startIdx = Math.max(0, userNodes.length - 3);
        for (let i = startIdx; i < userNodes.length - 1; i++) {
          const t = extractBlockAwareText(userNodes[i]);
          if (t) {
            const safePrev = redactBeforeSlice(t.slice(0, 300)).replace(/\s+/g, ' ').trim().slice(0, 80);
            if (safePrev) recentUserPrompts.push(safePrev);
          }
        }
      }

      const changedHeader = lastResp.querySelector('[data-testid="changed-files-card-header"]');
      const rawChanged = changedHeader
        ? extractBlockAwareText(changedHeader)
            .replace(/\s+/g, ' ')
            .replace(/审查\s*$/, '')
            .trim()
        : '';

      // 先对有界文本做凭据脱敏，再建稳定指纹（不混入条数与 changedHeader，抗懒加载/汉化抖动）
      const safeUser = redactBeforeSlice(rawUser.slice(-8192));
      const safeAssistant = redactBeforeSlice(rawAssistant.slice(-8192));
      const safeChanged = redactBeforeSlice(rawChanged.slice(0, 1024));
      const normUserTail = safeUser.replace(/\s+/g, ' ').trim().slice(-160);
      const normAssistantTail = safeAssistant.replace(/\s+/g, ' ').trim().slice(-400);
      const turnFp = fnv1aHex(`${normUserTail}\u0000${normAssistantTail}`);
      const ctx = {
        conversationId: convId,
        turnFp,
        turnKey: `${convId || 'local'}:${turnFp}`,
        lastUser: safeUser.slice(-500),
        lastAssistant: safeAssistant.slice(-1600),
        changedSummary: safeChanged.slice(0, 180),
        recentUserPrompts,
      };
      lastCtxMemo = { convId, lastResp, tailReply, respLen, respKids, lastUserNode, userLen, ctx };
      return ctx;
    }

    function cleanupEditorBinding() {
      if (boundNativePh) {
        boundNativePh.removeAttribute(NATIVE_PH_ATTR);
        boundNativePh = null;
      }
      if (boundWrapper) {
        boundWrapper.removeAttribute(ACTIVE_WRAP_ATTR);
        if (boundWrapperPatchedPos) {
          boundWrapper.style.position = boundWrapperPrevPos;
          boundWrapperPatchedPos = false;
          boundWrapperPrevPos = '';
        }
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
      activeTurnFp = '';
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

    function syncNativePlaceholderBinding(wrapper, editor, { forceGeometry = false } = {}) {
      if (!wrapper) return null;
      if (boundNativePh && (!boundNativePh.isConnected || boundNativePh.parentElement !== wrapper)) {
        boundNativePh = null;
      }
      if (
        !forceGeometry &&
        boundNativePh &&
        boundNativePh.getAttribute(NATIVE_PH_ATTR) === '1' &&
        overlayEl &&
        overlayEl.dataset.kupaPhSynced === '1'
      ) {
        return boundNativePh;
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
            overlayEl.style.top = pcs.top && pcs.top !== 'auto' ? pcs.top : '';
            overlayEl.style.left = pcs.left && pcs.left !== 'auto' ? pcs.left : '';
            overlayEl.style.right = pcs.right && pcs.right !== 'auto' ? pcs.right : '';
            overlayEl.style.fontSize = pcs.fontSize || '';
            overlayEl.style.lineHeight = pcs.lineHeight || '';
            overlayEl.dataset.kupaPhSynced = '1';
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

      const overlayDetached = !overlayEl || !overlayEl.isConnected;
      if (
        boundWrapper !== parts.wrapper ||
        boundEditor !== parts.editor ||
        boundPaneRoot !== parts.paneRoot ||
        overlayDetached
      ) {
        cleanupEditorBinding();
        boundWrapper = parts.wrapper;
        boundEditor = parts.editor;
        boundPaneRoot = parts.paneRoot;

        try {
          if (g.getComputedStyle(parts.wrapper).position === 'static') {
            boundWrapperPrevPos = parts.wrapper.style.position || '';
            parts.wrapper.style.position = 'relative';
            boundWrapperPatchedPos = true;
          }
        } catch (_e) {}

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

        ghostTextEl = g.document.createElement('span');
        ghostTextEl.className = 'kupa-ghost-text';

        ghostKbdEl = g.document.createElement('kbd');
        ghostKbdEl.className = 'kupa-ghost-kbd';
        ghostKbdEl.textContent = 'Tab';
        ghostKbdEl.title = '按 Tab / → 填入输入框编辑，按 Esc 收起';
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

    function showGhost(text, turnKey, turnFp, convId) {
      if (destroyed || !isFeatureEnabled() || !text) return;
      const parts = ensureOverlayAttached();
      if (!parts || !overlayEl || !ghostTextEl) return;
      if (getConversationIdForPane(parts.paneRoot) !== convId) return;
      if (!isEditorEmpty(parts.editor) || isComposing || isPaneRunning(parts.paneRoot, parts.box)) return;

      clearTimeout(fadeOutTimer);
      const cState = getConvState(convId);
      activeSuggestion = text;
      activeTurnKey = turnKey;
      activeTurnFp = turnFp;
      activeConvId = convId;
      activeVisible = true;
      cState.shownTurnKey = turnKey;

      // 展示幽灵文字前强制刷新一次占位坐标，防止窗口缩放/分屏拖宽后沿用旧内联像素
      syncNativePlaceholderBinding(parts.wrapper, parts.editor, { forceGeometry: true });
      ghostTextEl.textContent = text;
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
        activeTurnFp = '';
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
        }, 115);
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
      const cState = getConvState(activeConvId);
      cState.consecutiveIgnores = 0;
      cState.ignoredSkipCounter = 0;
      cState.backoffUntil = 0;
      cState.shownTurnKey = '';
      hideGhost({ mode: 'accepted', clearActive: false });
      return insertTextIntoEditor(editor, textToInsert);
    }

    function recordIgnore(cState) {
      if (!cState) return;
      cState.consecutiveIgnores++;
      if (cState.consecutiveIgnores >= 10) {
        cState.backoffUntil = Date.now() + BACKOFF_COOLDOWN_MS;
      }
    }

    function dismissActiveSuggestion() {
      if (!activeVisible) return false;
      const dismissedKey = activeTurnKey;
      const dismissedFp = activeTurnFp;
      const dismissedConvId = activeConvId;
      if (dismissedKey) markTurnDismissed(dismissedKey);
      const cState = getConvState(dismissedConvId);
      cState.shownTurnKey = '';
      recordIgnore(cState);
      hideGhost({ mode: 'hidden', clearActive: true });
      if (dismissedFp) {
        try {
          void g.window.__kupadeskDesktopBridge
            .invoke('prompt.predict.dismiss', {
              conversationId: dismissedConvId,
              turnFp: dismissedFp,
            })
            .catch(() => {});
        } catch (_e) {}
      }
      return true;
    }

    function shouldSkipDueToBackoff(cState) {
      if (!cState) return false;
      if (cState.backoffUntil > 0) {
        if (Date.now() < cState.backoffUntil) return true;
        // 冷却到期后衰减回 5 次并放行一次探测，杜绝永久沉默
        cState.backoffUntil = 0;
        cState.consecutiveIgnores = 5;
        cState.ignoredSkipCounter = 0;
        return false;
      }
      if (cState.consecutiveIgnores >= 6) {
        cState.ignoredSkipCounter++;
        return cState.ignoredSkipCounter % 2 === 1;
      }
      return false;
    }

    async function lookupPersistedPrediction(ctx, expectedEditor, expectedPaneRoot) {
      if (destroyed || !isFeatureEnabled() || !ctx || !ctx.turnKey || !ctx.turnFp) return;
      if (dismissedTurns.has(ctx.turnKey) || turnCache.has(ctx.turnKey) || lookedUpTurns.has(ctx.turnKey)) return;
      markTurnLookedUp(ctx.turnKey);

      const mySeq = ++lookupSeq;
      try {
        const res = await g.window.__kupadeskDesktopBridge.invoke('prompt.predict.lookup', {
          conversationId: ctx.conversationId,
          turnFp: ctx.turnFp,
        });
        if (destroyed || mySeq !== lookupSeq || !isFeatureEnabled()) return;
        if (!res || res.ok === false || res.data?.disabled || !res.data?.hit) return;

        const state = String(res.data.state || '');
        if (state === 'dismissed') {
          markTurnDismissed(ctx.turnKey);
          return;
        }
        const suggestion = state === 'shown' ? String(res.data.suggestion || '').trim() : '';
        setTurnCache(ctx.turnKey, suggestion);
        if (!suggestion || dismissedTurns.has(ctx.turnKey)) return;

        const parts = findActiveComposerParts();
        if (!parts || parts.editor !== expectedEditor || parts.paneRoot !== expectedPaneRoot) return;
        if (getConversationIdForPane(parts.paneRoot) !== ctx.conversationId) return;
        if (!isEditorEmpty(parts.editor) || isComposing || isPaneRunning(parts.paneRoot, parts.box)) return;
        const latestCtx = extractLastTurnContext(parts.paneRoot);
        if (!latestCtx || latestCtx.turnKey !== ctx.turnKey) return;
        showGhost(suggestion, ctx.turnKey, ctx.turnFp, ctx.conversationId);
      } catch (_e) {
        // 持久化查询失败静默降级，绝不打断输入
      }
    }

    async function requestPredictionForContext(ctx, expectedEditor, expectedPaneRoot) {
      if (destroyed || !isFeatureEnabled() || !ctx || !ctx.turnKey) return;
      if (dismissedTurns.has(ctx.turnKey)) return;

      if (turnCache.has(ctx.turnKey)) {
        const cached = turnCache.get(ctx.turnKey);
        if (cached) showGhost(cached, ctx.turnKey, ctx.turnFp, ctx.conversationId);
        else hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const cState = getConvState(ctx.conversationId);
      if (shouldSkipDueToBackoff(cState)) return;

      const mySeq = ++reqSeq;
      markTurnLookedUp(ctx.turnKey);
      try {
        const res = await g.window.__kupadeskDesktopBridge.invoke('prompt.predict', {
          conversationId: ctx.conversationId,
          turnFp: ctx.turnFp,
          turnKey: ctx.turnKey,
          lastUser: ctx.lastUser,
          lastAssistant: ctx.lastAssistant,
          changedSummary: ctx.changedSummary,
          recentUserPrompts: ctx.recentUserPrompts,
        });
        if (destroyed || mySeq !== reqSeq || !isFeatureEnabled()) return;
        if (!res || res.ok === false || res.data?.disabled) return;
        if (res.data?.dismissed || res.data?.state === 'dismissed') {
          markTurnDismissed(ctx.turnKey);
          hideGhost({ mode: 'hidden', clearActive: true });
          return;
        }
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
        showGhost(suggestion, ctx.turnKey, ctx.turnFp, ctx.conversationId);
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
        lookupSeq++;
        hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const parts = ensureOverlayAttached();
      if (!parts) {
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const convId = getConversationIdForPane(parts.paneRoot);
      const cState = getConvState(convId);
      const running = isPaneRunning(parts.paneRoot, parts.box);

      if (convId !== lastConvId) {
        lastConvId = convId;
        reqSeq++;
        lookupSeq++;
        clearTimeout(pendingTimer);
        hideGhost({ mode: 'hidden', clearActive: true });
      }

      if (running) {
        if (!cState.wasRunning && cState.shownTurnKey) {
          recordIgnore(cState);
          cState.shownTurnKey = '';
        }
        cState.wasRunning = true;
        cState.pendingAfterClear = false;
        cState.pendingTurnKey = '';
        reqSeq++;
        lookupSeq++;
        clearTimeout(pendingTimer);
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: true });
        return;
      }

      const justFinished = cState.wasRunning;
      cState.wasRunning = false;

      // 先判定输入框是否非空：用户在长对话打字期间直接早退，避免每键扫描 200 轮历史回复后再抛弃 ctx
      if (!isEditorEmpty(parts.editor)) {
        clearTimeout(pendingTimer);
        if (justFinished) {
          const ctxOnFinish = extractLastTurnContext(parts.paneRoot);
          if (ctxOnFinish) {
            // 回复完成瞬间输入框已有草稿：记住待触发标记，若用户随后删空草稿仍可补预测
            cState.pendingAfterClear = true;
            cState.pendingTurnKey = ctxOnFinish.turnKey;
          }
        }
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
        showGhost(activeSuggestion, ctx.turnKey, ctx.turnFp, convId);
        return;
      }

      // 刚结束一轮 AI 回复（含并行切回或删空草稿后补发）→ 自动触发新预测
      const shouldGenerate =
        justFinished ||
        Boolean(cState.pendingAfterClear && ctx && (!cState.pendingTurnKey || cState.pendingTurnKey === ctx.turnKey));
      if (shouldGenerate) {
        cState.pendingAfterClear = false;
        cState.pendingTurnKey = '';
        schedulePredictionCheck(SETTLE_AFTER_RUN_MS, parts.editor, parts.paneRoot, convId);
        return;
      }

      if (!activeVisible && ctx && !dismissedTurns.has(ctx.turnKey)) {
        if (turnCache.has(ctx.turnKey)) {
          const cached = turnCache.get(ctx.turnKey);
          if (cached) showGhost(cached, ctx.turnKey, ctx.turnFp, convId);
          return;
        }
        // 重启/重载或切回已预知过的对话：只向后端查询落盘缓存（0 模型消耗），绝不因回看历史发起新预测
        if (!lookedUpTurns.has(ctx.turnKey)) {
          void lookupPersistedPrediction(ctx, parts.editor, parts.paneRoot);
        }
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
        lookupSeq++;
        clearTimeout(pendingTimer);
        if (activeVisible) hideGhost({ mode: 'hidden', clearActive: false });
      } else {
        scheduleSync();
      }
    };

    const onFocusIn = () => {
      scheduleSync();
    };

    const RELEVANT_MUTATION_SEL =
      '[data-testid="agent-input-box"], [data-testid="conversation-view"], [data-testid="agent-response"], [data-testid="input-cancel-button"], [data-testid="user-message-content"], [data-cascade-id]';
    const FLOATING_POPOVER_SEL =
      '[role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-slot="tooltip-content"], [data-slot="popover-content"]';

    function isNoisyPredictNode(el) {
      if (!el || el.nodeType !== 1) return false;
      const role = el.getAttribute('role');
      if (role === 'tooltip') return true;
      if (role === 'dialog' && el.hasAttribute('data-side') && el.getAttribute('aria-modal') !== 'true') return true;
      return Boolean(el.closest && el.closest(`.monaco-editor, ${FLOATING_POPOVER_SEL}`));
    }

    function isPaneForNodeRunning(node, fallbackRunning) {
      const pane = node && typeof node.closest === 'function' ? node.closest('[data-testid="conversation-view"]') : null;
      if (!pane) return fallbackRunning;
      if (pane.querySelector && pane.querySelector('[data-testid="input-cancel-button"]')) return true;
      const cid = getConversationIdForPane(pane);
      if (cid) {
        const st = convStates.get(cid);
        if (st) return Boolean(st.wasRunning);
      }
      return fallbackRunning;
    }

    function hasRelevantPredictMutation(r, fallbackRunning, rt) {
      const t = r.target && r.target.nodeType === 1 ? r.target : r.target?.parentElement;
      if (!t || isNoisyPredictNode(t)) return false;
      const nodeRunning = isPaneForNodeRunning(t, fallbackRunning);
      if (nodeRunning && t.closest && t.closest('[data-testid="agent-response"]')) return false;
      if (r.type === 'attributes') {
        if (r.attributeName === 'hidden' || r.attributeName === 'inert') {
          return Boolean(
            t.matches?.(RELEVANT_MUTATION_SEL) ||
            t.closest?.('[data-testid="agent-input-box"], [data-testid="conversation-view"]') ||
            t.querySelector?.('[data-testid="agent-input-box"], [data-testid="conversation-view"], [data-testid="input-cancel-button"]')
          );
        }
        return Boolean(
          t.matches?.(RELEVANT_MUTATION_SEL) ||
          t.hasAttribute?.('data-cascade-id') ||
          t.closest?.('[data-testid="agent-input-box"], [data-testid="input-cancel-button"]')
        );
      }
      if (r.type === 'childList') {
        const added = r.addedNodes || [];
        const removed = r.removedNodes || [];
        // 若我们的幽灵浮层被宿主意外卸载，必须立即放行触发自愈重挂
        if (overlayEl && removed.length > 0) {
          for (const n of removed) {
            if (n === overlayEl || (n && typeof n.contains === 'function' && n.contains(overlayEl))) {
              return true;
            }
          }
        }
        const allChanged = [...Array.from(added), ...Array.from(removed)];
        if (
          allChanged.length > 0 &&
          allChanged.every((n) => isOwnOverlayNode(n) || (rt?.isOwnNode && rt.isOwnNode(n)) || isNoisyPredictNode(n))
        ) {
          return false;
        }
        // 若容器在输入栏内部（如 Lexical 占位/取消按钮变化），直接放行
        if (t.closest?.('[data-testid="agent-input-box"]')) return true;
        // 仅当新增或移除节点涉及回复/输入栏/会话容器/取消按钮时才触发同步，过滤纯悬浮 tooltip 与无关侧栏抖动
        for (const n of added) {
          if (!n || n.nodeType !== 1 || isOwnOverlayNode(n) || (rt?.isOwnNode && rt.isOwnNode(n)) || isNoisyPredictNode(n)) continue;
          if (n.tagName === 'FIELDSET' || n.matches?.(RELEVANT_MUTATION_SEL) || n.querySelector?.(RELEVANT_MUTATION_SEL)) {
            return true;
          }
        }
        for (const n of removed) {
          if (!n || n.nodeType !== 1 || isOwnOverlayNode(n) || (rt?.isOwnNode && rt.isOwnNode(n)) || isNoisyPredictNode(n)) continue;
          if (n.tagName === 'FIELDSET' || n.matches?.(RELEVANT_MUTATION_SEL) || n.querySelector?.(RELEVANT_MUTATION_SEL)) {
            return true;
          }
        }
        // 在已有末尾回复内结构变化（非运行中且非纯 tooltip）
        if (!nodeRunning && t.closest?.('[data-testid="agent-response"]')) return true;
        return false;
      }
      return false;
    }

    let resizeRaf = 0;
    const onWinResize = () => {
      if (destroyed) return;
      if (overlayEl) overlayEl.dataset.kupaPhSynced = '0';
      if (!activeVisible || resizeRaf) return;
      if (typeof g.requestAnimationFrame === 'function') {
        resizeRaf = g.requestAnimationFrame(() => {
          resizeRaf = 0;
          if (!destroyed && activeVisible && boundWrapper && boundEditor) {
            syncNativePlaceholderBinding(boundWrapper, boundEditor, { forceGeometry: true });
          }
        });
      } else if (boundWrapper && boundEditor) {
        syncNativePlaceholderBinding(boundWrapper, boundEditor, { forceGeometry: true });
      }
    };

    const domObserver = new MutationObserver((records) => {
      if (destroyed) return;
      const rt = g.window?.__kupaRuntime;
      const curState = convStates.get(lastConvId || 'local');
      const curRunning = Boolean(curState?.wasRunning);
      for (const r of records) {
        const t = r.target;
        if (isOwnOverlayNode(t) || (rt?.isOwnNode && rt.isOwnNode(t))) continue;
        if (hasRelevantPredictMutation(r, curRunning, rt)) {
          scheduleSync();
          return;
        }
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
    g.window.addEventListener('resize', onWinResize);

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
      lookupSeq++;
      clearTimeout(pendingTimer);
      clearTimeout(fadeOutTimer);
      clearTimeout(rootWaitTimer);
      if (scanRaf) {
        if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(scanRaf);
        else clearTimeout(scanRaf);
        scanRaf = 0;
      }
      if (resizeRaf) {
        if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(resizeRaf);
        resizeRaf = 0;
      }
      try { domObserver.disconnect(); } catch (_e) {}
      g.document.removeEventListener('DOMContentLoaded', onDomReady);
      g.document.removeEventListener('keydown', onKeyDown, true);
      g.document.removeEventListener('compositionstart', onCompositionStart, true);
      g.document.removeEventListener('compositionend', onCompositionEnd, true);
      g.document.removeEventListener('input', onInput, true);
      g.document.removeEventListener('focusin', onFocusIn, true);
      g.window.removeEventListener('resize', onWinResize);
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
      lastCtxMemo = null;
      turnCache.clear();
      dismissedTurns.clear();
      lookedUpTurns.clear();
      convStates.clear();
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

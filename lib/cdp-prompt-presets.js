/**
 * Kupa CN Toolkit — Composer Quick Prompt Presets ("快捷提示词预设").
 *
 * - Mounts a compact native-style trigger button beside each composer's model selector
 *   (`[data-testid="model-selector-trigger"]`, fallback before permissions trigger).
 * - Opens a theme-aware Shadow DOM popover anchored above the active composer:
 *   - Browse, search, pin, edit, delete, and create local long-form multi-paragraph presets.
 *   - One-click imports current composer text into the preset editor to save drafts effortlessly.
 *   - One-click inserts any preset into that composer's Lexical/textarea editor (without
 *     auto-sending) so the user can fine-tune before submitting.
 * - Coordinates mutual exclusion with Context Window & Quota popovers via
 *   `kupa-composer-popover-open`, and supports zero-reload hot-toggle via
 *   `window.__kupaFeatures.promptPresets` and `window.__agPromptPresetsDestroy()`.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded) return;

    const TRIGGER_HOST_ATTR = 'data-kupa-presets-trigger';
    const POPOVER_HOST_ID = 'kupa-presets-popover-host';
    const SKIP_LOC_ATTR = 'data-ag-localization-skip';
    const POPOVER_OPEN_EVENT = 'kupa-composer-popover-open';
    const MAX_NAME_CHARS = 60;
    const MAX_CONTENT_CHARS = 32_000;
    const MAX_PREVIEW_CHARS = 160;

    function isFeatureEnabled() {
      if (window.__kupaFeatures && typeof window.__kupaFeatures.promptPresets === 'boolean') {
        return window.__kupaFeatures.promptPresets;
      }
      return true;
    }

    if (window.__agPromptPresetsInstalled) {
      if (!isFeatureEnabled() && typeof window.__agPromptPresetsDestroy === 'function') {
        window.__agPromptPresetsDestroy();
      }
      return;
    }
    if (!isFeatureEnabled()) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__agPromptPresetsInstalled = true;

    const getRuntime = () => window.__kupaRuntime || null;
    const POPOVER_Z = getRuntime()?.Z_INDEX?.POPOVER || 2147482960;

    const esc = (s) => {
      const rt = getRuntime();
      return rt?.esc
        ? rt.esc(s)
        : String(s ?? '').replace(/[&<>"']/g, (c) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
          }[c]));
    };

    const prefersReducedMotion = () => {
      const rt = getRuntime();
      return rt?.prefersReducedMotion
        ? rt.prefersReducedMotion()
        : Boolean(typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    };

    function detectTheme() {
      const rt = getRuntime();
      if (rt?.theme && typeof rt.theme.get === 'function') {
        return rt.theme.get();
      }
      try {
        const htmlEl = document.documentElement;
        const bodyEl = document.body;
        const explicit = String(
          htmlEl?.dataset?.theme ||
            bodyEl?.dataset?.theme ||
            htmlEl?.getAttribute?.('data-color-mode') ||
            ''
        ).toLowerCase();
        if (explicit === 'dark' || explicit === 'light') return explicit;
        if (bodyEl?.classList?.contains('light') || htmlEl?.classList?.contains('light')) return 'light';
        if (bodyEl?.classList?.contains('dark') || htmlEl?.classList?.contains('dark')) return 'dark';
        if (typeof window.matchMedia === 'function') {
          return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
      } catch {}
      return 'dark';
    }

    function markOwnHost(el) {
      if (!el || typeof el.setAttribute !== 'function') return el;
      const rt = getRuntime();
      if (rt && typeof rt.markOwnHost === 'function') return rt.markOwnHost(el);
      el.setAttribute('data-kupa-own', '1');
      el.setAttribute(SKIP_LOC_ATTR, 'true');
      return el;
    }

    function toast(msg, variant = 'info', opts = undefined) {
      if (typeof window.__kupadeskShowToast === 'function') {
        try {
          window.__kupadeskShowToast(msg, variant, opts);
        } catch {}
      }
    }

    const DRAFT_STORAGE_KEY = 'kupa_preset_draft_v1';

    function formatErr(err, fallback) {
      return window.__kupaRuntime?.formatUserError?.(err, fallback) || err?.message || fallback;
    }

    const state = {
      presets: [],
      loadPhase: 'idle', // 'idle' | 'loading' | 'ready' | 'refreshing' | 'saving'
      loadError: '',
      mode: 'list', // 'list' | 'editor'
      searchQuery: '',
      activeIdx: -1,
      editingId: '',
      draftName: '',
      draftContent: '',
      draftPinned: false,
      origName: '',
      origContent: '',
      origPinned: false,
      restoredDraftNotice: false,
      discardConfirm: '', // '' | 'back' | 'close'
      formError: '',
      confirmDeleteId: '',
      confirmDeleteTimer: null,
      drag: null,
      justDraggedUntil: 0,
      reorderSeq: 0,
      instances: new Map(), // composerBox -> { host, root, btn, labelEl, composerBox, ro }
      popoverHost: null,
      popoverRoot: null,
      popoverOpen: false,
      activeInst: null,
      hideTimer: null,
      scanTimer: null,
      rootWaitTimer: null,
      resizeRaf: 0,
      observerAttached: false,
      observer: null,
      unsubFeatures: null,
      theme: 'dark',
      destroyed: false,
    };

    const KUPA_SHARED_CSS = `${getRuntime()?.ui?.SHADOW_TOKENS_CSS || ''}${getRuntime()?.ui?.A11Y_PREFS_CSS || ''}`;

    const TRIGGER_CSS = `${KUPA_SHARED_CSS}
      :host {
        --kp-fg: var(--kupa-muted, var(--muted-foreground, #989aa4));
        --kp-fg-hover: var(--kupa-fg, var(--foreground, #f5f5f7));
        --kp-hover: var(--kupa-hover, rgba(255, 255, 255, 0.08));
        --kp-primary: var(--kupa-primary, var(--primary, #2997ff));
        --kp-active: color-mix(in srgb, var(--kp-primary) 15%, transparent);
        --kp-font: var(--kupa-font, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
        display: inline-flex;
        align-items: center;
        flex: none;
        font-family: var(--kp-font);
      }
      .kp-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        height: 28px;
        padding: 0 8px;
        border-radius: 7px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--kp-fg);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        white-space: nowrap;
        cursor: pointer;
        user-select: none;
        transition:
          background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .kp-btn:hover {
        background: var(--kp-hover);
        color: var(--kp-fg-hover);
      }
      .kp-btn:active {
        transform: scale(0.96);
      }
      .kp-btn:focus-visible {
        outline: 2px solid var(--kp-primary);
        outline-offset: 2px;
      }
      .kp-btn.open {
        background: var(--kp-active);
        color: var(--kp-primary);
      }
      .kp-btn.compact {
        width: 28px;
        padding: 0;
      }
      .kp-btn.compact .kp-label {
        display: none;
      }
      .kp-btn svg {
        width: 14px;
        height: 14px;
        flex: none;
      }
      @media (prefers-reduced-motion: reduce) {
        .kp-btn { transition: none !important; transform: none !important; }
      }
      @media (forced-colors: active) {
        .kp-btn.open { border: 1px solid Highlight; }
      }
    `;

    const POPOVER_CSS = `${KUPA_SHARED_CSS}
      :host {
        --kp-bg: var(--kupa-glass, var(--card, #16181e));
        --kp-surface: var(--kupa-card, var(--card, #141519));
        --kp-input: var(--kupa-surface, #1c1e24);
        --kp-fg: var(--kupa-fg, var(--foreground, #f5f5f7));
        --kp-muted: var(--kupa-muted, var(--muted-foreground, #989aa4));
        --kp-border: var(--kupa-border, rgba(255, 255, 255, 0.11));
        --kp-border-strong: var(--kupa-border-strong, rgba(255, 255, 255, 0.19));
        --kp-divider: var(--kupa-divider, rgba(255, 255, 255, 0.08));
        --kp-highlight: var(--kupa-highlight, rgba(255, 255, 255, 0.08));
        --kp-hover: var(--kupa-hover, rgba(255, 255, 255, 0.08));
        --kp-primary: var(--kupa-primary, var(--primary, #2997ff));
        --kp-primary-fg: var(--kupa-primary-fg, #ffffff);
        --kp-danger: var(--kupa-err, var(--error, #ff5e57));
        --kp-shadow: var(--kupa-shadow, 0 12px 32px rgba(0, 0, 0, 0.44), 0 2px 6px rgba(0, 0, 0, 0.22));
        --kp-font: var(--kupa-font, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
        font-family: var(--kp-font);
      }
      * {
        box-sizing: border-box;
      }
      .kp-pop {
        position: fixed;
        width: 400px;
        max-width: calc(100vw - 20px);
        max-height: min(560px, calc(100vh - 36px));
        display: flex;
        flex-direction: column;
        border-radius: 12px;
        background: var(--kp-bg);
        backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
        -webkit-backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
        color: var(--kp-fg);
        border: 1px solid var(--kp-border);
        box-shadow: inset 0 1px 0 var(--kp-highlight), var(--kp-shadow);
        overflow: hidden;
        pointer-events: auto;
        transform-origin: bottom left;
        opacity: 0;
        transform: translate3d(0, 6px, 0) scale(0.975);
        transition:
          opacity var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1)),
          transform var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1));
      }
      .kp-pop[data-side="below"] {
        transform-origin: top left;
        transform: translate3d(0, -6px, 0) scale(0.975);
      }
      .kp-pop[data-state="open"] {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
        transition:
          opacity var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)),
          transform var(--kupa-dur-enter, 190ms) var(--kupa-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
      }
      .kp-pop.hidden {
        display: none;
      }
      .kp-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid var(--kp-border);
        flex: none;
      }
      .kp-head-left {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .kp-title {
        font-size: 13px;
        font-weight: 600;
        line-height: 1.35;
        color: var(--kp-fg);
        white-space: nowrap;
      }
      .kp-count {
        font-size: 11px;
        font-variant-numeric: tabular-nums;
        color: var(--kp-muted);
        background: var(--kp-hover);
        padding: 1px 6px;
        border-radius: 999px;
      }
      .kp-head-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex: none;
      }
      .kp-btn-primary,
      .kp-btn-ghost,
      .kp-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        font: inherit;
        cursor: pointer;
        border-radius: 6px;
        transition:
          background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          border-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .kp-btn-primary:active:not(:disabled),
      .kp-btn-ghost:active:not(:disabled) {
        transform: scale(0.96);
      }
      .kp-icon-btn:active:not(:disabled) {
        transform: scale(0.92);
      }
      .kp-btn-primary {
        height: 28px;
        padding: 0 11px;
        border: 1px solid transparent;
        background: var(--kp-primary);
        color: var(--kp-primary-fg);
        font-size: 12px;
        font-weight: 500;
      }
      .kp-btn-primary:hover {
        filter: brightness(1.06);
      }
      .kp-btn-primary:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .kp-btn-ghost {
        height: 28px;
        padding: 0 10px;
        border: 1px solid var(--kp-border);
        background: transparent;
        color: var(--kp-fg);
        font-size: 12px;
        font-weight: 500;
      }
      .kp-btn-ghost:hover {
        background: var(--kp-hover);
        border-color: var(--kp-border-strong);
      }
      .kp-icon-btn {
        width: 26px;
        height: 26px;
        padding: 0;
        border: 1px solid transparent;
        background: transparent;
        color: var(--kp-muted);
      }
      .kp-icon-btn:hover {
        background: var(--kp-hover);
        color: var(--kp-fg);
      }
      .kp-icon-btn.pinned {
        color: var(--kp-primary);
      }
      .kp-icon-btn.danger:hover {
        color: var(--kp-danger);
        background: color-mix(in srgb, var(--kp-danger) 12%, transparent);
      }
      .kp-search-wrap {
        padding: 8px 12px 4px;
        flex: none;
      }
      .kp-input,
      .kp-textarea {
        width: 100%;
        border: 1px solid var(--kp-border);
        background: var(--kp-input);
        color: var(--kp-fg);
        font: inherit;
        border-radius: 6px;
        outline: none;
        transition: border-color 120ms ease;
      }
      .kp-input:focus,
      .kp-textarea:focus {
        border-color: var(--kp-primary);
      }
      .kp-input:focus-visible,
      .kp-textarea:focus-visible {
        outline: 2px solid color-mix(in srgb, var(--kp-primary) 55%, transparent);
        outline-offset: 1px;
      }
      .kp-input {
        height: 30px;
        padding: 0 10px;
        font-size: 12.5px;
      }
      .kp-textarea {
        padding: 8px 10px;
        font-size: 12.5px;
        line-height: 1.5;
        min-height: 164px;
        max-height: 240px;
        resize: vertical;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .kp-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 6px;
      }
      .kp-body::-webkit-scrollbar,
      .kp-textarea::-webkit-scrollbar {
        width: 6px;
        height: 6px;
      }
      .kp-body::-webkit-scrollbar-button,
      .kp-textarea::-webkit-scrollbar-button {
        display: none;
        width: 0;
        height: 0;
      }
      .kp-body::-webkit-scrollbar-thumb,
      .kp-textarea::-webkit-scrollbar-thumb {
        background: color-mix(in srgb, var(--kp-fg) 18%, transparent);
        border-radius: 999px;
      }
      /* 列表行 + 细内缩分割线（去除浮层套碎卡片，对齐同心圆角 12px - 6px = 6px） */
      .kp-list {
        display: flex;
        flex-direction: column;
        gap: 0;
      }
      .kp-item {
        position: relative;
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 6px;
        padding: 9px 10px;
        border-radius: 6px;
        border: 1px solid transparent;
        background: transparent;
        cursor: pointer;
        text-align: left;
        transition:
          background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          border-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          transform var(--kupa-dur-enter, 190ms) var(--kupa-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
      }
      .kp-item + .kp-item::before {
        content: "";
        position: absolute;
        top: 0;
        left: 10px;
        right: 10px;
        height: 1px;
        background: var(--kp-divider);
        pointer-events: none;
      }
      .kp-item.has-drag {
        padding-left: 4px;
      }
      .kp-item:hover,
      .kp-item[data-active="1"] {
        background: var(--kp-hover);
      }
      .kp-item[data-active="1"] {
        border-color: color-mix(in srgb, var(--kp-primary) 42%, transparent);
      }
      .kp-item:focus-visible,
      .kp-icon-btn:focus-visible,
      .kp-btn-primary:focus-visible,
      .kp-btn-ghost:focus-visible,
      .kp-link-btn:focus-visible,
      .kp-confirm-del:focus-visible,
      .kp-confirm-cancel:focus-visible {
        outline: 2px solid var(--kp-primary);
        outline-offset: 2px;
      }
      .kp-drag-handle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 28px;
        margin-top: 1px;
        border-radius: 5px;
        color: var(--kp-muted);
        opacity: 0.62;
        cursor: grab;
        flex: none;
        touch-action: none;
        user-select: none;
        transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
      }
      .kp-item:hover .kp-drag-handle,
      .kp-drag-handle:hover {
        opacity: 0.92;
      }
      .kp-drag-handle:hover {
        background: var(--kp-hover);
        color: var(--kp-fg);
      }
      .kp-drag-handle:active {
        cursor: grabbing;
      }
      .kp-drag-handle.disabled {
        opacity: 0.2;
        cursor: not-allowed;
      }
      .kp-drag-handle.disabled:hover {
        background: transparent;
        color: var(--kp-muted);
      }
      .kp-pop.is-dragging-list {
        user-select: none;
        cursor: grabbing;
      }
      .kp-pop.is-dragging-list .kp-item {
        cursor: grabbing;
      }
      .kp-pop.is-dragging-list .kp-item:hover {
        background: transparent;
      }
      .kp-pop.is-dragging-list .kp-item + .kp-item::before {
        opacity: 0.45;
      }
      .kp-item.is-dragging {
        opacity: 0.26;
        background: var(--kp-hover);
        border-style: dashed;
        border-color: color-mix(in srgb, var(--kp-primary) 55%, transparent);
      }
      .kp-drag-ghost {
        position: fixed;
        top: 0;
        left: 0;
        z-index: 30;
        pointer-events: none;
        border-radius: 8px;
        background: var(--kp-surface);
        border: 1px solid color-mix(in srgb, var(--kp-primary) 55%, var(--kp-border));
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.34), 0 2px 6px rgba(0, 0, 0, 0.18);
        opacity: 0.96;
        will-change: transform;
      }
      .kp-drag-ghost::before {
        display: none !important;
      }
      .kp-item.drop-before::after,
      .kp-item.drop-after::after {
        content: '';
        position: absolute;
        left: 6px;
        right: 6px;
        height: 2px;
        border-radius: 999px;
        background: var(--kp-primary);
        box-shadow: 0 0 0 1px color-mix(in srgb, var(--kp-primary) 26%, transparent);
        pointer-events: none;
        z-index: 2;
      }
      .kp-item.drop-before::after {
        top: -1px;
      }
      .kp-item.drop-after::after {
        bottom: -1px;
      }
      .kp-item-main {
        min-width: 0;
        flex: 1 1 auto;
      }
      .kp-item-name-row {
        display: flex;
        align-items: center;
        gap: 5px;
        margin-bottom: 3px;
      }
      .kp-item-name {
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.35;
        color: var(--kp-fg);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .kp-item-pin {
        font-size: 11px;
        color: var(--kp-primary);
        flex: none;
      }
      .kp-item-chars {
        font-size: 11px;
        font-variant-numeric: tabular-nums;
        color: var(--kp-muted);
        flex: none;
        margin-left: auto;
      }
      .kp-item-preview {
        font-size: 11.5px;
        line-height: 1.45;
        color: var(--kp-muted);
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        overflow: hidden;
        word-break: break-word;
      }
      .kp-item-actions {
        display: flex;
        align-items: center;
        gap: 2px;
        flex: none;
        opacity: 0.72;
        transition: opacity 120ms ease;
      }
      .kp-item:hover .kp-item-actions,
      .kp-item-actions.confirming {
        opacity: 1;
      }
      .kp-confirm-del {
        height: 26px;
        padding: 0 8px;
        border-radius: 6px;
        border: 1px solid color-mix(in srgb, var(--kp-danger) 55%, transparent);
        background: color-mix(in srgb, var(--kp-danger) 14%, transparent);
        color: var(--kp-danger);
        font: inherit;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .kp-confirm-cancel {
        height: 26px;
        padding: 0 7px;
        border-radius: 6px;
        border: 1px solid var(--kp-border);
        background: transparent;
        color: var(--kp-muted);
        font: inherit;
        font-size: 11.5px;
        cursor: pointer;
        white-space: nowrap;
      }
      .kp-confirm-cancel:hover {
        color: var(--kp-fg);
        background: var(--kp-hover);
      }
      .kp-discard-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 9px;
        border-radius: 7px;
        font-size: 11.5px;
        color: var(--kp-fg);
        background: color-mix(in srgb, var(--kp-danger) 10%, var(--kp-surface));
        border: 1px solid color-mix(in srgb, var(--kp-danger) 35%, transparent);
      }
      .kp-discard-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex: none;
      }
      .kp-draft-notice {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 9px;
        border-radius: 7px;
        font-size: 11.5px;
        color: var(--kp-muted);
        background: color-mix(in srgb, var(--kp-primary) 8%, var(--kp-surface));
        border: 1px solid color-mix(in srgb, var(--kp-primary) 24%, transparent);
      }
      .kp-empty {
        padding: 24px 14px;
        text-align: center;
        color: var(--kp-muted);
      }
      .kp-empty-title {
        font-size: 13px;
        font-weight: 600;
        color: var(--kp-fg);
        margin-bottom: 6px;
      }
      .kp-empty-desc {
        font-size: 12px;
        line-height: 1.5;
        margin-bottom: 14px;
      }
      .kp-foot {
        padding: 7px 12px;
        border-top: 1px solid var(--kp-border);
        font-size: 11px;
        color: var(--kp-muted);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex: none;
      }
      .kp-form {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 6px 6px 6px;
      }
      .kp-field {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .kp-label-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11.5px;
        color: var(--kp-muted);
        font-variant-numeric: tabular-nums;
      }
      .kp-link-btn {
        border: 0;
        background: transparent;
        color: var(--kp-primary);
        font: inherit;
        font-size: 11.5px;
        cursor: pointer;
        padding: 0;
      }
      .kp-link-btn:hover {
        text-decoration: underline;
      }
      .kp-err {
        font-size: 11.5px;
        color: var(--kp-danger);
        background: color-mix(in srgb, var(--kp-danger) 10%, transparent);
        border: 1px solid color-mix(in srgb, var(--kp-danger) 28%, transparent);
        border-radius: 7px;
        padding: 6px 8px;
      }
      .kp-form-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding-top: 2px;
      }
      .kp-form-foot-right {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      @media (prefers-reduced-motion: reduce) {
        .kp-pop, .kp-item, .kp-item-actions, .kp-icon-btn, .kp-btn-primary, .kp-btn-ghost, .kp-drag-handle, .kp-input, .kp-textarea, .kp-confirm-del, .kp-confirm-cancel {
          transition-duration: 0.01ms !important;
        }
        .kp-pop, .kp-pop[data-side="below"], .kp-btn-primary:active, .kp-btn-ghost:active, .kp-icon-btn:active {
          transform: none !important;
        }
      }
      @media (forced-colors: active) {
        .kp-pop { border: 1px solid ButtonBorder; }
        .kp-item[data-active="1"] { border: 1px solid Highlight; }
      }
    `;

    function getComposerEditor(composerBox) {
      if (!composerBox || !composerBox.isConnected) return null;
      return composerBox.querySelector('[contenteditable="true"], textarea');
    }

    function getEditorText(editor) {
      if (!editor) return '';
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        return String(editor.value || '').replace(/[\u200b\ufeff]/g, '');
      }
      return String(editor.innerText || editor.textContent || '').replace(/[\u200b\ufeff]/g, '');
    }

    function insertPresetIntoEditor(editor, presetContent) {
      const content = String(presetContent || '').replace(/\r\n?/g, '\n');
      if (!editor || !editor.isConnected || !content) return false;

      const existing = getEditorText(editor);
      const hasExisting = existing.trim().length > 0;
      if (hasExisting && existing.trim() === content.trim()) {
        try { editor.focus(); } catch {}
        return true;
      }
      const prefix = hasExisting ? (/\n\s*$/.test(existing) ? '\n' : '\n\n') : '';
      const textToInsert = prefix + content;

      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        editor.focus();
        const curVal = String(editor.value || '');
        const nextVal = hasExisting ? curVal + textToInsert : content;
        const proto = editor.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(editor, nextVal);
        else editor.value = nextVal;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        try {
          editor.setSelectionRange(nextVal.length, nextVal.length);
        } catch {}
        return true;
      }

      // 将光标定位到 Lexical / contenteditable 末尾，确保不覆盖既有草稿并便于直接微调
      try {
        editor.focus();
        const sel = window.getSelection && window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {}

      const beforeLen = getEditorText(editor).length;

      // 通道 1：Lexical 原生多行粘贴协议（ClipboardEvent('paste')），单次可撤销事务且完整保留分段换行
      try {
        if (typeof window.DataTransfer === 'function' && typeof window.ClipboardEvent === 'function') {
          const dt = new window.DataTransfer();
          dt.setData('text/plain', textToInsert);
          const ev = new window.ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          });
          editor.dispatchEvent(ev);
          if (ev.defaultPrevented || getEditorText(editor).length > beforeLen) {
            return true;
          }
        }
      } catch {}

      // 通道 2：浏览器原生 execCommand('insertText')（标准 contenteditable 多行无损写入）
      try {
        if (typeof document.execCommand === 'function') {
          const ok = document.execCommand('insertText', false, textToInsert);
          if (ok || getEditorText(editor).length > beforeLen) {
            return true;
          }
        }
      } catch {}

      // 通道 3：标准 InputEvent('beforeinput')
      try {
        if (typeof window.InputEvent === 'function') {
          const ev = new window.InputEvent('beforeinput', {
            inputType: 'insertText',
            data: textToInsert,
            bubbles: true,
            cancelable: true,
          });
          editor.dispatchEvent(ev);
          return Boolean(ev.defaultPrevented || getEditorText(editor).length > beforeLen);
        }
      } catch {}

      return false;
    }

    async function bridgeInvoke(action, payload) {
      const res = await window.__kupadeskDesktopBridge.invoke(action, payload || {});
      if (!res || res.ok === false) {
        throw new Error(res?.error || '操作失败');
      }
      return res.data;
    }

    const presetMetaCache = new WeakMap();

    function getPresetMeta(p) {
      if (!p || typeof p !== 'object') {
        return { preview: '', nameLower: '', contentLower: '', contentLen: 0 };
      }
      const cached = presetMetaCache.get(p);
      if (cached) return cached;
      const nameStr = String(p.name || '');
      const contentStr = String(p.content || '');
      const slice = contentStr.length > MAX_PREVIEW_CHARS * 2 ? contentStr.slice(0, MAX_PREVIEW_CHARS * 2) : contentStr;
      const normalized = slice.replace(/\s+/g, ' ').trim();
      const preview = normalized.length > MAX_PREVIEW_CHARS ? `${normalized.slice(0, MAX_PREVIEW_CHARS)}…` : normalized;
      const meta = {
        preview,
        nameLower: nameStr.toLowerCase(),
        contentLower: contentStr.toLowerCase(),
        contentLen: contentStr.length,
      };
      presetMetaCache.set(p, meta);
      return meta;
    }

    function buildPresetsSignature(list) {
      if (!Array.isArray(list) || list.length === 0) return '0';
      return list
        .map(
          (p) =>
            `${p.id || ''}:${p.updatedAt || 0}:${p.pinned ? 1 : 0}:${Number.isFinite(Number(p.sortOrder)) ? p.sortOrder : ''}:${String(p.name || '').length}:${String(p.content || '').length}`
        )
        .join('|');
    }

    async function loadPresets({ force = false } = {}) {
      const busyLoading = state.loadPhase === 'loading' || state.loadPhase === 'refreshing';
      if (state.destroyed || (busyLoading && !force)) return;
      const wasUnloaded = state.loadPhase === 'idle' || state.loadPhase === 'loading';
      const hadError = Boolean(state.loadError);
      const prevSig = buildPresetsSignature(state.presets);
      const prevHadSearch = state.presets.length >= 4;
      state.loadPhase = wasUnloaded ? 'loading' : 'refreshing';
      state.loadError = '';
      if (wasUnloaded || hadError) renderPopover();
      try {
        const data = await bridgeInvoke('promptPresets.list', {});
        if (state.destroyed) return;
        const nextPresets = Array.isArray(data?.presets) ? data.presets : [];
        state.presets = nextPresets;
        state.loadPhase = 'ready';
        if (wasUnloaded || hadError || buildPresetsSignature(nextPresets) !== prevSig) {
          const nextHasSearch = nextPresets.length >= 4;
          const canPatchList =
            state.mode === 'list' &&
            !wasUnloaded &&
            !hadError &&
            prevHadSearch === nextHasSearch &&
            Boolean(state.popoverRoot?.getElementById('kp-list-body'));
          if (canPatchList) {
            renderListBodyOnly();
            syncListChrome();
          } else {
            renderPopover();
          }
          if (state.popoverOpen) requestAnimationFrame(() => positionPopover());
        }
      } catch (err) {
        if (state.destroyed) return;
        state.loadError = formatErr(err, '读取本地预设失败，请重试');
        state.loadPhase = wasUnloaded ? 'idle' : 'ready';
        renderPopover();
      } finally {
        if (state.loadPhase === 'loading' || state.loadPhase === 'refreshing') {
          state.loadPhase = wasUnloaded ? 'idle' : 'ready';
        }
      }
    }

    function ensurePopoverMounted() {
      if (state.popoverHost && state.popoverHost.isConnected && state.popoverRoot) {
        return state.popoverRoot;
      }
      const host = document.createElement('div');
      host.id = POPOVER_HOST_ID;
      markOwnHost(host);
      host.dataset.theme = state.theme;
      host.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${POPOVER_Z};`;
      (document.body || document.documentElement).appendChild(host);
      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = POPOVER_CSS;
      const pop = document.createElement('section');
      pop.id = 'kp-pop';
      pop.className = 'kp-pop hidden';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', '快捷提示词预设');
      root.appendChild(style);
      root.appendChild(pop);
      state.popoverHost = host;
      state.popoverRoot = root;
      bindPopoverEvents(pop);
      return root;
    }

    function positionPopover() {
      if (!state.popoverRoot || !state.activeInst?.btn) return;
      const pop = state.popoverRoot.getElementById('kp-pop');
      if (!pop || pop.classList.contains('hidden')) return;
      const btnRect = state.activeInst.btn.getBoundingClientRect();
      const vw = Math.max(320, window.innerWidth || 1280);
      const vh = Math.max(260, window.innerHeight || 800);
      const popW = Math.min(400, vw - 20);

      let left = Math.round(btnRect.left);
      left = Math.max(10, Math.min(left, vw - popW - 10));
      pop.style.left = `${left}px`;

      const gap = 8;
      const edgePad = 12;
      const availAbove = Math.floor(btnRect.top - gap - edgePad);
      const availBelow = Math.floor(vh - btnRect.bottom - gap - edgePad);

      const originX = Math.max(18, Math.min(popW - 18, Math.round(btnRect.left + btnRect.width / 2 - left)));
      if (availAbove >= 200 || availAbove >= availBelow) {
        const maxH = Math.max(180, Math.min(560, availAbove));
        const bottom = Math.max(edgePad, Math.round(vh - btnRect.top + gap));
        pop.setAttribute('data-side', 'above');
        pop.style.transformOrigin = `${originX}px bottom`;
        pop.style.top = 'auto';
        pop.style.bottom = `${bottom}px`;
        pop.style.maxHeight = `${maxH}px`;
      } else {
        const maxH = Math.max(180, Math.min(560, availBelow));
        const top = Math.max(edgePad, Math.round(btnRect.bottom + gap));
        pop.setAttribute('data-side', 'below');
        pop.style.transformOrigin = `${originX}px top`;
        pop.style.bottom = 'auto';
        pop.style.top = `${top}px`;
        pop.style.maxHeight = `${maxH}px`;
      }
    }

    function clearDeleteConfirm() {
      clearTimeout(state.confirmDeleteTimer);
      state.confirmDeleteTimer = null;
      state.confirmDeleteId = '';
    }

    function clearDragIndicators(drag) {
      if (!drag) return;
      if (drag.indicatorEl) {
        drag.indicatorEl.classList.remove('drop-before', 'drop-after');
        drag.indicatorEl = null;
        drag.indicatorPos = '';
      }
    }

    function clearSiblingShifts(drag) {
      if (!drag || !Array.isArray(drag.shiftedEls)) return;
      for (const el of drag.shiftedEls) {
        try { el.style.transform = ''; } catch {}
      }
      drag.shiftedEls = [];
    }

    function cancelActiveDrag() {
      const drag = state.drag;
      if (!drag) return;
      state.drag = null;
      if (drag.autoScrollRaf) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(drag.autoScrollRaf);
        drag.autoScrollRaf = 0;
      }
      if (typeof drag.cleanupListeners === 'function') {
        try { drag.cleanupListeners(); } catch {}
      }
      clearDragIndicators(drag);
      clearSiblingShifts(drag);
      if (drag.ghostEl) {
        try { drag.ghostEl.remove(); } catch {}
        drag.ghostEl = null;
      }
      try { drag.draggedEl?.classList.remove('is-dragging'); } catch {}
      const pop = state.popoverRoot?.getElementById('kp-pop');
      try { pop?.classList.remove('is-dragging-list'); } catch {}
    }

    function applySiblingShifts(drag, otherEls) {
      if (!drag || prefersReducedMotion() || !drag.itemHeight) return;
      const shiftH = drag.itemHeight;
      const from = drag.fromIdx;
      const to = drag.insertAt;
      const nextShifted = [];
      for (let i = 0; i < otherEls.length; i++) {
        const el = otherEls[i];
        // otherEls 去掉了原位置 from：原下标 origIdx = i < from ? i : i + 1
        let dy = 0;
        if (to > from && i >= from && i < to) {
          dy = -shiftH;
        } else if (to < from && i >= to && i < from) {
          dy = shiftH;
        }
        if (dy !== 0) {
          el.style.transform = `translate3d(0, ${dy}px, 0)`;
          nextShifted.push(el);
        } else if (el.style.transform) {
          el.style.transform = '';
        }
      }
      drag.shiftedEls = nextShifted;
    }

    function updateDragGhostPos(drag, clientX, clientY) {
      if (!drag?.ghostEl) return;
      const gx = Math.round(drag.ghostBaseLeft + (clientX - drag.startX) * 0.22);
      const gy = Math.round(clientY - drag.grabOffsetY);
      drag.ghostEl.style.transform = `translate3d(${gx}px, ${gy}px, 0) scale(1.015)`;
    }

    function updateDragTarget(drag, clientY) {
      if (!drag || !drag.active) return;
      const body = state.popoverRoot?.getElementById('kp-list-body');
      if (!body) return;
      const itemEls = Array.from(body.querySelectorAll('.kp-item[data-kp-id]'));
      const otherEls = itemEls.filter((el) => el.getAttribute('data-kp-id') !== drag.id);
      if (otherEls.length === 0) {
        drag.insertAt = drag.fromIdx;
        clearDragIndicators(drag);
        clearSiblingShifts(drag);
        return;
      }
      let insertAt = otherEls.length;
      for (let i = 0; i < otherEls.length; i++) {
        const rect = otherEls[i].getBoundingClientRect();
        // 减去当前让位偏移以获取未偏移中线，避免反复抖动翻转
        let baseCenter = rect.top + rect.height / 2;
        if (drag.itemHeight && drag.insertAt !== drag.fromIdx) {
          if (drag.insertAt > drag.fromIdx && i >= drag.fromIdx && i < drag.insertAt) baseCenter += drag.itemHeight;
          else if (drag.insertAt < drag.fromIdx && i >= drag.insertAt && i < drag.fromIdx) baseCenter -= drag.itemHeight;
        }
        if (clientY < baseCenter) {
          insertAt = i;
          break;
        }
      }
      drag.insertAt = insertAt;
      applySiblingShifts(drag, otherEls);
      if (insertAt === drag.fromIdx) {
        clearDragIndicators(drag);
        return;
      }
      const nextEl = insertAt < otherEls.length ? otherEls[insertAt] : otherEls[otherEls.length - 1];
      const nextPos = insertAt < otherEls.length ? 'drop-before' : 'drop-after';
      if (drag.indicatorEl === nextEl && drag.indicatorPos === nextPos) return;
      clearDragIndicators(drag);
      if (nextEl) {
        nextEl.classList.add(nextPos);
        drag.indicatorEl = nextEl;
        drag.indicatorPos = nextPos;
      }
    }

    function stepDragAutoScroll(drag) {
      if (!state.drag || state.drag !== drag || !drag.active) {
        drag.autoScrollRaf = 0;
        return;
      }
      const body = state.popoverRoot?.getElementById('kp-list-body');
      if (!body) {
        drag.autoScrollRaf = 0;
        return;
      }
      const rect = body.getBoundingClientRect();
      const edge = 28;
      let delta = 0;
      if (drag.lastClientY < rect.top + edge && body.scrollTop > 0) {
        delta = -Math.max(3, Math.round(((rect.top + edge - drag.lastClientY) / edge) * 9));
      } else if (drag.lastClientY > rect.bottom - edge && body.scrollTop < body.scrollHeight - body.clientHeight) {
        delta = Math.max(3, Math.round(((drag.lastClientY - (rect.bottom - edge)) / edge) * 9));
      }
      if (delta !== 0) {
        body.scrollTop += delta;
        updateDragTarget(drag, drag.lastClientY);
        if (typeof requestAnimationFrame === 'function') {
          drag.autoScrollRaf = requestAnimationFrame(() => stepDragAutoScroll(drag));
          return;
        }
      }
      drag.autoScrollRaf = 0;
    }

    async function commitReorderPresets(prevPresets, payload, { pinChangedTo = null } = {}) {
      const seq = ++state.reorderSeq;
      try {
        const data = await bridgeInvoke('promptPresets.reorder', payload);
        if (state.destroyed || seq !== state.reorderSeq) return;
        if (Array.isArray(data?.presets)) {
          const prevSig = buildPresetsSignature(state.presets);
          state.presets = data.presets;
          if (state.popoverOpen && state.mode === 'list' && buildPresetsSignature(data.presets) !== prevSig) {
            renderListBodyOnly();
          }
        }
        if (pinChangedTo === true) toast('已置顶并保存顺序', 'info');
        else if (pinChangedTo === false) toast('已取消置顶并保存顺序', 'info');
      } catch (err) {
        if (state.destroyed || seq !== state.reorderSeq) return;
        state.presets = prevPresets;
        if (state.popoverOpen && state.mode === 'list') {
          renderListBodyOnly();
        }
        const msg = String(err?.message || '');
        if (/未知操作|promptPresets\.reorder/i.test(msg)) {
          toast('排序保存需重启一次 Antigravity 生效', 'warn');
        } else {
          toast(formatErr(err, '保存预设顺序失败'), 'error');
        }
      }
    }

    function startPresetDrag(e, handleEl) {
      if (state.destroyed || state.mode !== 'list' || state.loadPhase === 'saving') return;
      if (state.searchQuery.trim() || state.presets.length <= 1) return;
      if (typeof e.button === 'number' && e.button !== 0) return;
      const id = handleEl.getAttribute('data-kp-id') || '';
      const fromIdx = state.presets.findIndex((p) => p.id === id);
      if (fromIdx < 0) return;
      const itemEl = handleEl.closest('.kp-item[data-kp-id]');
      if (!itemEl) return;

      e.preventDefault();
      e.stopPropagation();
      clearDeleteConfirm();
      cancelActiveDrag();

      const itemRect = typeof itemEl.getBoundingClientRect === 'function' ? itemEl.getBoundingClientRect() : null;
      if (e.pointerId !== undefined && typeof handleEl.setPointerCapture === 'function') {
        try { handleEl.setPointerCapture(e.pointerId); } catch {}
      }

      const drag = {
        id,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        active: false,
        fromIdx,
        insertAt: fromIdx,
        draggedEl: itemEl,
        itemHeight: itemRect && itemRect.height > 0 ? Math.round(itemRect.height) : 0,
        ghostBaseLeft: itemRect ? Math.round(itemRect.left) : 0,
        grabOffsetY: itemRect ? Math.max(0, Math.round(e.clientY - itemRect.top)) : 16,
        ghostWidth: itemRect && itemRect.width > 0 ? Math.round(itemRect.width) : 0,
        ghostEl: null,
        shiftedEls: [],
        indicatorEl: null,
        indicatorPos: '',
        autoScrollRaf: 0,
        cleanupListeners: null,
      };

      const onMove = (ev) => {
        if (state.drag !== drag) return;
        if (drag.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId) return;
        drag.lastClientX = ev.clientX;
        drag.lastClientY = ev.clientY;
        if (!drag.active) {
          if (Math.hypot(ev.clientX - drag.startX, ev.clientY - drag.startY) < 4) return;
          drag.active = true;
          drag.draggedEl?.classList.add('is-dragging');
          state.popoverRoot?.getElementById('kp-pop')?.classList.add('is-dragging-list');
          if (drag.ghostWidth > 0 && state.popoverRoot && typeof drag.draggedEl?.cloneNode === 'function') {
            try {
              const ghost = drag.draggedEl.cloneNode(true);
              ghost.classList.remove('is-dragging', 'drop-before', 'drop-after');
              ghost.classList.add('kp-drag-ghost');
              ghost.removeAttribute('data-kp-id');
              ghost.style.width = `${drag.ghostWidth}px`;
              state.popoverRoot.appendChild(ghost);
              drag.ghostEl = ghost;
            } catch {}
          }
        }
        ev.preventDefault();
        updateDragGhostPos(drag, ev.clientX, ev.clientY);
        updateDragTarget(drag, ev.clientY);
        if (!drag.autoScrollRaf && typeof requestAnimationFrame === 'function') {
          drag.autoScrollRaf = requestAnimationFrame(() => stepDragAutoScroll(drag));
        }
      };

      const finish = (cancelled) => {
        if (state.drag !== drag) return;
        const wasActive = drag.active;
        const from = drag.fromIdx;
        const insertAt = drag.insertAt;
        const lastX = drag.lastClientX;
        const ghostRect = drag.ghostEl && typeof drag.ghostEl.getBoundingClientRect === 'function' ? drag.ghostEl.getBoundingClientRect() : null;
        const popEl = state.popoverRoot?.getElementById('kp-pop');
        const popRect = popEl && typeof popEl.getBoundingClientRect === 'function' ? popEl.getBoundingClientRect() : null;
        cancelActiveDrag();
        if (!wasActive) return;
        state.justDraggedUntil = Date.now() + 260;
        const draggedFarOut = Boolean(
          !cancelled &&
            popRect &&
            popRect.width > 0 &&
            (lastX < popRect.left - 80 || lastX > popRect.right + 80)
        );
        if (draggedFarOut) {
          toast('拖出列表范围，已取消排序', 'info');
          return;
        }
        if (cancelled || insertAt === from || insertAt < 0) return;

        const prevPresets = state.presets.slice();
        const nextPresets = prevPresets.slice();
        const [moved] = nextPresets.splice(from, 1);
        if (!moved) return;
        const boundedInsertAt = Math.max(0, Math.min(insertAt, nextPresets.length));
        const prevNeighbor = boundedInsertAt > 0 ? nextPresets[boundedInsertAt - 1] : null;
        const nextNeighbor = boundedInsertAt < nextPresets.length ? nextPresets[boundedInsertAt] : null;
        let targetPinned = Boolean(moved.pinned);
        if (nextNeighbor?.pinned) targetPinned = true;
        else if (prevNeighbor && !prevNeighbor.pinned) targetPinned = false;
        const pinChangedTo = targetPinned !== Boolean(moved.pinned) ? targetPinned : null;

        nextPresets.splice(boundedInsertAt, 0, { ...moved, pinned: targetPinned });
        const optimistic = nextPresets.map((p, idx) => ({ ...p, sortOrder: idx }));
        const orderedIds = optimistic.map((p) => p.id);
        state.presets = optimistic;
        renderListBodyOnly();
        if (ghostRect && state.popoverRoot) {
          const settledEl = state.popoverRoot.querySelector(`.kp-item[data-kp-id="${moved.id}"]`);
          if (settledEl) {
            window.__kupaRuntime?.motion?.flipMove?.(settledEl, ghostRect, { duration: 190 });
          }
        }
        void commitReorderPresets(
          prevPresets,
          {
            orderedIds,
            draggedId: moved.id,
            targetPinned,
          },
          { pinChangedTo }
        );
      };

      const onUp = (ev) => {
        if (drag.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId) return;
        finish(false);
      };
      const onCancel = () => finish(true);

      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onCancel, true);
      window.addEventListener('blur', onCancel);
      drag.cleanupListeners = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        window.removeEventListener('blur', onCancel);
      };
      state.drag = drag;
    }

    function isEditorDirty() {
      if (state.mode !== 'editor') return false;
      return (
        state.draftName !== state.origName ||
        state.draftContent !== state.origContent ||
        Boolean(state.draftPinned) !== Boolean(state.origPinned)
      );
    }

    function readSessionDraft() {
      try {
        const raw = window.sessionStorage?.getItem(DRAFT_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && (String(parsed.name || '').trim() || String(parsed.content || '').trim())) {
          return {
            editingId: String(parsed.editingId || ''),
            name: String(parsed.name || '').slice(0, MAX_NAME_CHARS),
            content: String(parsed.content || '').slice(0, MAX_CONTENT_CHARS),
            pinned: Boolean(parsed.pinned),
          };
        }
      } catch {}
      return null;
    }

    function saveSessionDraft() {
      try {
        if (!window.sessionStorage) return;
        if (state.mode !== 'editor' || !isEditorDirty()) {
          window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
          return;
        }
        window.sessionStorage.setItem(
          DRAFT_STORAGE_KEY,
          JSON.stringify({
            editingId: state.editingId,
            name: state.draftName,
            content: state.draftContent,
            pinned: state.draftPinned,
          })
        );
      } catch {}
    }

    function clearSessionDraft() {
      try {
        window.sessionStorage?.removeItem(DRAFT_STORAGE_KEY);
      } catch {}
    }

    function renderDiscardBarInPlace() {
      const slot = state.popoverRoot?.getElementById('kp-discard-slot');
      if (!slot) {
        renderPopover();
        return;
      }
      if (!state.discardConfirm) {
        slot.innerHTML = '';
        return;
      }
      slot.innerHTML = `
        <div class="kp-discard-bar" role="alert">
          <span>有未保存的草稿修改</span>
          <div class="kp-discard-actions">
            <button type="button" class="kp-confirm-cancel" data-kp-act="discard-cancel">继续编辑</button>
            <button type="button" class="kp-confirm-del" data-kp-act="discard-confirm">放弃修改</button>
          </div>
        </div>
      `;
      slot.querySelector('[data-kp-act="discard-cancel"]')?.focus?.();
    }

    function requestLeaveEditor(intent) {
      if (state.mode === 'editor' && isEditorDirty()) {
        state.discardConfirm = intent;
        renderDiscardBarInPlace();
        return false;
      }
      state.discardConfirm = '';
      clearSessionDraft();
      if (intent === 'close') {
        closePopover();
      } else {
        openListView();
      }
      return true;
    }

    function openEditorView(preset = null) {
      cancelActiveDrag();
      clearDeleteConfirm();
      state.mode = 'editor';
      state.discardConfirm = '';
      state.restoredDraftNotice = false;
      const targetId = preset ? String(preset.id || '') : '';
      state.editingId = targetId;
      state.origName = preset ? String(preset.name || '') : '';
      state.origContent = preset ? String(preset.content || '') : '';
      state.origPinned = preset ? Boolean(preset.pinned) : false;
      state.draftName = state.origName;
      state.draftContent = state.origContent;
      state.draftPinned = state.origPinned;

      const savedDraft = readSessionDraft();
      if (savedDraft && savedDraft.editingId === targetId) {
        if (savedDraft.name !== state.origName || savedDraft.content !== state.origContent) {
          state.draftName = savedDraft.name;
          state.draftContent = savedDraft.content;
          state.draftPinned = savedDraft.pinned;
          state.restoredDraftNotice = true;
        }
      }

      state.formError = '';
      renderPopover();
      requestAnimationFrame(() => {
        positionPopover();
        const nameEl = state.popoverRoot?.getElementById('kp-name-input');
        if (nameEl) nameEl.focus();
      });
    }

    function openListView() {
      cancelActiveDrag();
      clearDeleteConfirm();
      state.mode = 'list';
      state.discardConfirm = '';
      state.restoredDraftNotice = false;
      state.formError = '';
      renderPopover();
      requestAnimationFrame(() => {
        positionPopover();
        focusListInitial();
      });
    }

    function focusListInitial() {
      if (!state.popoverOpen || state.mode !== 'list' || !state.popoverRoot) return;
      const searchEl = state.popoverRoot.getElementById('kp-search-input');
      if (searchEl) {
        searchEl.focus?.({ preventScroll: true });
        return;
      }
      const firstItem = state.popoverRoot.querySelector('.kp-item[data-kp-id]');
      if (firstItem) {
        state.activeIdx = 0;
        firstItem.setAttribute('data-active', '1');
        firstItem.focus?.({ preventScroll: true });
      }
    }

    function applyPresetToActiveComposer(preset) {
      if (!preset || !preset.content) return;
      const composerBox = state.activeInst?.composerBox;
      const editor = getComposerEditor(composerBox) || document.querySelector('[data-testid="agent-input-box"] [contenteditable="true"], [data-testid="agent-input-box"] textarea');
      if (!editor) {
        toast('未找到当前对话输入框', 'warn');
        return;
      }
      const ok = insertPresetIntoEditor(editor, preset.content);
      closePopover({ restoreFocus: false });
      if (ok) {
        toast(`已填入「${preset.name}」，可微调后发送`, 'info');
        void bridgeInvoke('promptPresets.use', { id: preset.id })
          .then((data) => {
            if (!state.destroyed && Array.isArray(data?.presets)) {
              state.presets = data.presets;
            }
          })
          .catch(() => {});
      } else {
        toast('填入输入框失败，请点击输入框后重试', 'warn');
      }
    }

    async function handleSavePreset({ insertAfter = false } = {}) {
      if (state.loadPhase === 'saving') return;
      const nameInput = state.popoverRoot?.getElementById('kp-name-input');
      const contentInput = state.popoverRoot?.getElementById('kp-content-input');
      const name = String(nameInput ? nameInput.value : state.draftName).trim();
      const content = String(contentInput ? contentInput.value : state.draftContent);
      state.draftName = name;
      state.draftContent = content;

      if (!name) {
        state.formError = '请先给预设起个名字';
        renderPopover();
        state.popoverRoot?.getElementById('kp-name-input')?.focus();
        return;
      }
      if (!content.trim()) {
        state.formError = '请输入要保存的提示词内容';
        renderPopover();
        state.popoverRoot?.getElementById('kp-content-input')?.focus();
        return;
      }

      const prevPhase = state.loadPhase;
      state.loadPhase = 'saving';
      state.formError = '';
      renderPopover();
      try {
        const data = await bridgeInvoke('promptPresets.save', {
          id: state.editingId || undefined,
          name,
          content,
          pinned: state.draftPinned,
        });
        if (state.destroyed) return;
        state.presets = Array.isArray(data?.presets) ? data.presets : state.presets;
        state.loadPhase = 'ready';
        state.origName = name;
        state.origContent = content;
        state.origPinned = state.draftPinned;
        state.discardConfirm = '';
        state.restoredDraftNotice = false;
        clearSessionDraft();
        const savedPreset = data?.preset || { id: state.editingId, name, content };
        toast(state.editingId ? `已更新预设「${savedPreset.name}」` : `已保存预设「${savedPreset.name}」`, 'success');
        if (insertAfter) {
          applyPresetToActiveComposer(savedPreset);
        } else {
          openListView();
        }
      } catch (err) {
        if (state.destroyed) return;
        state.formError = formatErr(err, '保存失败，请重试');
        state.loadPhase = prevPhase === 'idle' ? 'idle' : 'ready';
        renderPopover();
      } finally {
        if (state.loadPhase === 'saving') {
          state.loadPhase = prevPhase === 'idle' ? 'idle' : 'ready';
        }
        if (state.popoverOpen && state.mode === 'editor') renderPopover();
      }
    }

    async function handleTogglePin(preset) {
      if (!preset) return;
      try {
        const data = await bridgeInvoke('promptPresets.save', {
          id: preset.id,
          name: preset.name,
          content: preset.content,
          pinned: !preset.pinned,
        });
        if (state.destroyed) return;
        if (Array.isArray(data?.presets)) state.presets = data.presets;
        if (state.mode === 'list' && state.popoverRoot?.getElementById('kp-list-body')) {
          renderListBodyOnly();
          syncListChrome();
        } else {
          renderPopover();
        }
      } catch (err) {
        toast(formatErr(err, '更新置顶状态失败'), 'error');
      }
    }

    async function handleDeletePreset(id) {
      if (!id) return;
      const origIdx = state.presets.findIndex((p) => p.id === id);
      const deletedPreset = origIdx >= 0 ? { ...state.presets[origIdx] } : null;
      const prevHadSearch = state.presets.length >= 4;
      clearDeleteConfirm();
      try {
        const data = await bridgeInvoke('promptPresets.delete', { id });
        if (state.destroyed) return;
        if (Array.isArray(data?.presets)) state.presets = data.presets;
        const nextHasSearch = state.presets.length >= 4;
        if (
          state.mode === 'list' &&
          state.presets.length > 0 &&
          prevHadSearch === nextHasSearch &&
          state.popoverRoot?.getElementById('kp-list-body')
        ) {
          renderListBodyOnly();
          syncListChrome();
        } else {
          renderPopover();
        }
        requestAnimationFrame(() => positionPopover());
        if (deletedPreset) {
          toast(`已删除预设「${deletedPreset.name}」`, 'info', {
            actionLabel: '撤销',
            holdMs: 6000,
            onAction: async () => {
              if (state.destroyed) return;
              try {
                const restored = await bridgeInvoke('promptPresets.save', {
                  name: deletedPreset.name,
                  content: deletedPreset.content,
                  pinned: Boolean(deletedPreset.pinned),
                });
                if (state.destroyed) return;
                let latestList = Array.isArray(restored?.presets) ? restored.presets : [];
                const restoredId = restored?.preset?.id;
                if (restoredId && latestList.length > 1) {
                  const without = latestList.filter((p) => p.id !== restoredId);
                  const targetIdx = Math.max(0, Math.min(origIdx, without.length));
                  const restoredItem = latestList.find((p) => p.id === restoredId);
                  if (restoredItem) {
                    without.splice(targetIdx, 0, restoredItem);
                    const reordered = await bridgeInvoke('promptPresets.reorder', {
                      orderedIds: without.map((p) => p.id),
                      draggedId: restoredId,
                      targetPinned: Boolean(deletedPreset.pinned),
                    });
                    if (Array.isArray(reordered?.presets)) latestList = reordered.presets;
                  }
                }
                if (latestList.length > 0) state.presets = latestList;
                if (state.popoverOpen && state.mode === 'list') {
                  renderPopover();
                  requestAnimationFrame(() => positionPopover());
                }
                toast(`已恢复预设「${deletedPreset.name}」`, 'success');
              } catch (undoErr) {
                toast(formatErr(undoErr, '恢复预设失败，请重试'), 'error');
              }
            },
          });
        } else {
          toast('已删除快捷预设', 'info');
        }
      } catch (err) {
        toast(formatErr(err, '删除预设失败'), 'error');
      }
    }

    function bindPopoverEvents(pop) {
      pop.addEventListener('pointerdown', (e) => {
        const handleEl =
          e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-kp-drag-handle]') : null;
        if (!handleEl || handleEl.classList.contains('disabled')) return;
        startPresetDrag(e, handleEl);
      });

      pop.addEventListener('click', (e) => {
        if (Date.now() < state.justDraggedUntil) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.target && typeof e.target.closest === 'function' && e.target.closest('[data-kp-drag-handle]')) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const actEl = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-kp-act]') : null;
        if (!actEl) return;
        const act = actEl.getAttribute('data-kp-act');
        const id = actEl.getAttribute('data-kp-id') || '';
        e.stopPropagation();

        if (act === 'close') {
          requestLeaveEditor('close');
        } else if (act === 'new') {
          openEditorView(null);
        } else if (act === 'back') {
          requestLeaveEditor('back');
        } else if (act === 'discard-cancel') {
          state.discardConfirm = '';
          renderDiscardBarInPlace();
          state.popoverRoot?.getElementById('kp-content-input')?.focus?.();
        } else if (act === 'discard-confirm') {
          const target = state.discardConfirm || 'back';
          state.discardConfirm = '';
          state.draftName = state.origName;
          state.draftContent = state.origContent;
          state.draftPinned = state.origPinned;
          clearSessionDraft();
          if (target === 'close') closePopover();
          else openListView();
        } else if (act === 'clear-restored-draft') {
          state.draftName = state.origName;
          state.draftContent = state.origContent;
          state.draftPinned = state.origPinned;
          state.restoredDraftNotice = false;
          clearSessionDraft();
          renderPopover();
          state.popoverRoot?.getElementById('kp-name-input')?.focus?.();
        } else if (act === 'retry-load') {
          void loadPresets({ force: true });
        } else if (act === 'import-draft') {
          const editor = getComposerEditor(state.activeInst?.composerBox);
          const draft = getEditorText(editor).trim();
          if (!draft) {
            toast('当前输入框为空', 'warn');
            return;
          }
          const ta = state.popoverRoot?.getElementById('kp-content-input');
          if (ta) {
            const cur = String(ta.value || '');
            const hasCur = cur.trim().length > 0;
            const sep = hasCur ? (/\n\s*$/.test(cur) ? '\n' : '\n\n') : '';
            const toInsert = (sep + draft).slice(0, Math.max(0, MAX_CONTENT_CHARS - (hasCur ? cur.length : 0)));
            ta.focus();
            try {
              ta.setSelectionRange(cur.length, cur.length);
            } catch {}
            let inserted = false;
            try {
              if (typeof document.execCommand === 'function' && toInsert) {
                const beforeLen = ta.value.length;
                inserted = Boolean(document.execCommand('insertText', false, toInsert)) && ta.value.length !== beforeLen;
              }
            } catch {}
            if (!inserted) {
              ta.value = hasCur ? (cur + sep + draft).slice(0, MAX_CONTENT_CHARS) : draft.slice(0, MAX_CONTENT_CHARS);
            }
            state.draftContent = String(ta.value || '').slice(0, MAX_CONTENT_CHARS);
            saveSessionDraft();
            const cnt = state.popoverRoot?.getElementById('kp-char-count');
            if (cnt) cnt.textContent = `${state.draftContent.length} / ${MAX_CONTENT_CHARS}`;
          } else {
            state.draftContent = draft.slice(0, MAX_CONTENT_CHARS);
            saveSessionDraft();
          }
        } else if (act === 'save') {
          void handleSavePreset({ insertAfter: false });
        } else if (act === 'save-insert') {
          void handleSavePreset({ insertAfter: true });
        } else if (act === 'insert') {
          const preset = state.presets.find((p) => p.id === id);
          if (preset) applyPresetToActiveComposer(preset);
        } else if (act === 'edit') {
          const preset = state.presets.find((p) => p.id === id);
          if (preset) openEditorView(preset);
        } else if (act === 'pin') {
          const preset = state.presets.find((p) => p.id === id);
          if (preset) void handleTogglePin(preset);
        } else if (act === 'delete-ask') {
          clearDeleteConfirm();
          state.confirmDeleteId = id;
          state.confirmDeleteTimer = setTimeout(() => {
            state.confirmDeleteId = '';
            if (state.popoverOpen && state.mode === 'list') renderListBodyOnly();
          }, 4000);
          renderListBodyOnly();
        } else if (act === 'delete-cancel') {
          clearDeleteConfirm();
          renderListBodyOnly();
        } else if (act === 'delete-confirm') {
          void handleDeletePreset(id);
        }
      });

      pop.addEventListener('input', (e) => {
        const target = e.target;
        if (!target) return;
        if (target.id === 'kp-search-input') {
          state.searchQuery = String(target.value || '');
          state.activeIdx = 0;
          renderListBodyOnly();
        } else if (target.id === 'kp-name-input') {
          state.draftName = String(target.value || '');
          saveSessionDraft();
        } else if (target.id === 'kp-content-input') {
          state.draftContent = String(target.value || '');
          saveSessionDraft();
          const cnt = state.popoverRoot?.getElementById('kp-char-count');
          if (cnt) cnt.textContent = `${state.draftContent.length} / ${MAX_CONTENT_CHARS}`;
        }
      });

      pop.addEventListener('keydown', (e) => {
        if (state.mode === 'editor' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          void handleSavePreset({ insertAfter: false });
          return;
        }
        if (state.mode !== 'list') return;

        const list = getFilteredPresets();
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !state.searchQuery.trim() && state.presets.length > 1) {
          const focusedItem = e.target && typeof e.target.closest === 'function' ? e.target.closest('.kp-item[data-kp-id]') : null;
          const focusId = focusedItem?.getAttribute('data-kp-id') || '';
          const curIdx = focusId ? state.presets.findIndex((p) => p.id === focusId) : state.activeIdx;
          const delta = e.key === 'ArrowUp' ? -1 : 1;
          const nextIdx = curIdx + delta;
          if (curIdx >= 0 && nextIdx >= 0 && nextIdx < state.presets.length) {
            e.preventDefault();
            e.stopPropagation();
            const prevPresets = state.presets.slice();
            const nextPresets = prevPresets.slice();
            const [moved] = nextPresets.splice(curIdx, 1);
            const prevNeighbor = nextIdx > 0 ? nextPresets[nextIdx - 1] : null;
            const nextNeighbor = nextIdx < nextPresets.length ? nextPresets[nextIdx] : null;
            let targetPinned = Boolean(moved.pinned);
            if (nextNeighbor?.pinned) targetPinned = true;
            else if (prevNeighbor && !prevNeighbor.pinned) targetPinned = false;
            const pinChangedTo = targetPinned !== Boolean(moved.pinned) ? targetPinned : null;
            nextPresets.splice(nextIdx, 0, { ...moved, pinned: targetPinned });
            state.presets = nextPresets.map((p, idx) => ({ ...p, sortOrder: idx }));
            state.activeIdx = nextIdx;
            renderListBodyOnly();
            const movedEl = state.popoverRoot?.querySelector(`.kp-item[data-kp-id="${CSS?.escape ? CSS.escape(moved.id) : moved.id}"]`);
            movedEl?.focus?.({ preventScroll: true });
            movedEl?.scrollIntoView?.({ block: 'nearest' });
            void commitReorderPresets(
              prevPresets,
              { orderedIds: state.presets.map((p) => p.id), draggedId: moved.id, targetPinned },
              { pinChangedTo }
            );
          }
          return;
        }

        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.key === 'ArrowDown' ? 1 : -1;
          let nextIdx = state.activeIdx < 0 ? (delta > 0 ? 0 : list.length - 1) : (state.activeIdx + delta + list.length) % list.length;
          state.activeIdx = nextIdx;
          const items = state.popoverRoot?.querySelectorAll('#kp-list-body .kp-item[data-kp-id]') || [];
          items.forEach((el, idx) => {
            const on = idx === nextIdx;
            el.setAttribute('data-active', on ? '1' : '0');
            if (on) el.scrollIntoView?.({ block: 'nearest' });
          });
          if (e.target && e.target.id !== 'kp-search-input' && items[nextIdx]) {
            items[nextIdx].focus?.({ preventScroll: true });
          }
          return;
        }

        if (e.key === 'Enter') {
          if (e.target && e.target.id === 'kp-search-input' && list.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            const pick = list[Math.max(0, Math.min(state.activeIdx, list.length - 1))] || list[0];
            if (pick) applyPresetToActiveComposer(pick);
            return;
          }
          const item = e.target && typeof e.target.closest === 'function' ? e.target.closest('.kp-item[data-kp-id]') : null;
          if (item && e.target === item) {
            e.preventDefault();
            e.stopPropagation();
            const preset = state.presets.find((p) => p.id === item.getAttribute('data-kp-id'));
            if (preset) applyPresetToActiveComposer(preset);
          }
          return;
        }

        if (e.key === ' ') {
          const item = e.target && typeof e.target.closest === 'function' ? e.target.closest('.kp-item[data-kp-id]') : null;
          if (item && e.target === item) {
            e.preventDefault();
            e.stopPropagation();
            const preset = state.presets.find((p) => p.id === item.getAttribute('data-kp-id'));
            if (preset) applyPresetToActiveComposer(preset);
          }
        }
      });
    }

    function getFilteredPresets() {
      const q = state.searchQuery.trim().toLowerCase();
      if (!q) return state.presets;
      return state.presets.filter((p) => {
        const meta = getPresetMeta(p);
        return meta.nameLower.includes(q) || meta.contentLower.includes(q);
      });
    }

    function renderPresetItemsHtml() {
      if (state.loadPhase === 'loading') {
        return `<div class="kp-empty"><div class="kp-empty-desc">正在读取本地预设…</div></div>`;
      }
      if (state.loadError) {
        return `<div class="kp-empty"><div class="kp-empty-title">读取失败</div><div class="kp-empty-desc">${esc(state.loadError)}</div><button type="button" class="kp-btn-primary" data-kp-act="retry-load">重新读取</button></div>`;
      }
      if (state.presets.length === 0) {
        return `
          <div class="kp-empty">
            <div class="kp-empty-title">还没有快捷提示词预设</div>
            <div class="kp-empty-desc">把常用长段提示词保存在本机，下次一键填入输入框微调后发送</div>
            <button type="button" class="kp-btn-primary" data-kp-act="new">+ 新建第一个预设</button>
          </div>
        `;
      }
      const list = getFilteredPresets();
      if (list.length === 0) {
        return `<div class="kp-empty"><div class="kp-empty-desc">没有匹配「${esc(state.searchQuery.trim())}」的预设</div></div>`;
      }
      const isSearching = Boolean(state.searchQuery.trim());
      const showDragHandle = state.presets.length > 1;
      if (state.activeIdx >= list.length) state.activeIdx = list.length - 1;
      return `<div class="kp-list">${list
        .map((p, idx) => {
          const meta = getPresetMeta(p);
          const confirming = state.confirmDeleteId === p.id;
          const isActive = idx === state.activeIdx;
          return `
            <div class="kp-item${showDragHandle ? ' has-drag' : ''}" role="button" tabindex="0" data-active="${isActive ? '1' : '0'}" data-kp-act="insert" data-kp-id="${esc(p.id)}" title="点击或按回车填入输入框微调">
              ${
                showDragHandle
                  ? `<span class="kp-drag-handle${isSearching ? ' disabled' : ''}" data-kp-drag-handle="1" data-kp-id="${esc(p.id)}" aria-label="${isSearching ? '清空搜索后可拖动排序' : '按住拖动或 Alt+方向键排序'}" title="${isSearching ? '清空搜索后可拖动排序' : '按住拖动或 Alt+方向键排序'}">
                      <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">
                        <circle cx="3" cy="3" r="1.15"/><circle cx="7" cy="3" r="1.15"/>
                        <circle cx="3" cy="7" r="1.15"/><circle cx="7" cy="7" r="1.15"/>
                        <circle cx="3" cy="11" r="1.15"/><circle cx="7" cy="11" r="1.15"/>
                      </svg>
                    </span>`
                  : ''
              }
              <div class="kp-item-main">
                <div class="kp-item-name-row">
                  ${p.pinned ? '<span class="kp-item-pin" title="已置顶">★</span>' : ''}
                  <span class="kp-item-name">${esc(p.name)}</span>
                  <span class="kp-item-chars">${meta.contentLen} 字</span>
                </div>
                <div class="kp-item-preview">${esc(meta.preview)}</div>
              </div>
              <div class="kp-item-actions${confirming ? ' confirming' : ''}">
                ${
                  confirming
                    ? `<button type="button" class="kp-confirm-cancel" data-kp-act="delete-cancel" data-kp-id="${esc(p.id)}">取消</button><button type="button" class="kp-confirm-del" data-kp-act="delete-confirm" data-kp-id="${esc(p.id)}">确认删除</button>`
                    : `
                      <button type="button" class="kp-icon-btn${p.pinned ? ' pinned' : ''}" data-kp-act="pin" data-kp-id="${esc(p.id)}" aria-label="${p.pinned ? '取消置顶' : '置顶'}" title="${p.pinned ? '取消置顶' : '置顶'}">
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 2.5h5l-.8 4 1.8 1.8V9.5H8.6v3.7l-.6.8-.6-.8V9.5H4.5V8.3l1.8-1.8z"/></svg>
                      </button>
                      <button type="button" class="kp-icon-btn" data-kp-act="edit" data-kp-id="${esc(p.id)}" aria-label="编辑" title="编辑">
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.4a1.5 1.5 0 0 1 2.1 2.1L5.8 12l-3.1.8.8-3.1 7.7-7.3z"/></svg>
                      </button>
                      <button type="button" class="kp-icon-btn danger" data-kp-act="delete-ask" data-kp-id="${esc(p.id)}" aria-label="删除" title="删除">
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5"/></svg>
                      </button>
                    `
                }
              </div>
            </div>
          `;
        })
        .join('')}</div>`;
    }

    function syncListChrome() {
      const countEl = state.popoverRoot?.querySelector('.kp-count');
      if (countEl) countEl.textContent = String(state.presets.length);
      const footHint = state.popoverRoot?.getElementById('kp-foot-hint');
      if (footHint) {
        footHint.textContent =
          state.presets.length > 1
            ? '点击填入微调 · 拖动左侧或 Alt+方向键排序'
            : '点击卡片填入输入框微调（不自动发送）';
      }
    }

    function renderListBodyOnly() {
      const body = state.popoverRoot?.getElementById('kp-list-body');
      if (!body) return;
      const prevTop = body.scrollTop || 0;
      body.innerHTML = renderPresetItemsHtml();
      body.scrollTop = prevTop;
    }

    function renderPopover() {
      cancelActiveDrag();
      if (!state.popoverRoot) return;
      const pop = state.popoverRoot.getElementById('kp-pop');
      if (!pop) return;
      if (state.popoverHost) state.popoverHost.dataset.theme = state.theme;

      if (state.mode === 'editor') {
        const composerDraft = getEditorText(getComposerEditor(state.activeInst?.composerBox)).trim();
        pop.innerHTML = `
          <div class="kp-head">
            <div class="kp-head-left">
              <button type="button" class="kp-icon-btn" data-kp-act="back" title="返回列表">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5 5.5 8 10 12.5"/></svg>
              </button>
              <span class="kp-title">${state.editingId ? '编辑提示词预设' : '新建提示词预设'}</span>
            </div>
            <div class="kp-head-actions">
              <button type="button" class="kp-icon-btn" data-kp-act="close" title="关闭 (Esc)">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"/></svg>
              </button>
            </div>
          </div>
          <div class="kp-body">
            <div class="kp-form">
              <div id="kp-discard-slot">${
                state.discardConfirm
                  ? `<div class="kp-discard-bar" role="alert"><span>有未保存的草稿修改</span><div class="kp-discard-actions"><button type="button" class="kp-confirm-cancel" data-kp-act="discard-cancel">继续编辑</button><button type="button" class="kp-confirm-del" data-kp-act="discard-confirm">放弃修改</button></div></div>`
                  : ''
              }</div>
              ${
                state.restoredDraftNotice
                  ? `<div class="kp-draft-notice"><span>已恢复上次未保存的草稿</span><button type="button" class="kp-link-btn" data-kp-act="clear-restored-draft">清空草稿</button></div>`
                  : ''
              }
              ${state.formError ? `<div class="kp-err" role="alert">${esc(state.formError)}</div>` : ''}
              <div class="kp-field">
                <div class="kp-label-row">
                  <span>预设名称</span>
                </div>
                <input type="text" id="kp-name-input" class="kp-input" maxlength="${MAX_NAME_CHARS}" placeholder="起个易记的名字，如：深度代码审查" value="${esc(state.draftName)}">
              </div>
              <div class="kp-field">
                <div class="kp-label-row">
                  <span>提示词内容（支持长段多行）</span>
                  ${composerDraft ? '<button type="button" class="kp-link-btn" data-kp-act="import-draft">从当前输入框导入</button>' : ''}
                </div>
                <textarea id="kp-content-input" class="kp-textarea" maxlength="${MAX_CONTENT_CHARS}" placeholder="输入完整提示词内容，下次可一键填入输入框微调后发送…">${esc(state.draftContent)}</textarea>
                <div class="kp-label-row">
                  <span>Ctrl+Enter 快捷保存</span>
                  <span id="kp-char-count">${state.draftContent.length} / ${MAX_CONTENT_CHARS}</span>
                </div>
              </div>
              <div class="kp-form-foot">
                <button type="button" class="kp-btn-ghost" data-kp-act="back">取消</button>
                <div class="kp-form-foot-right">
                  <button type="button" class="kp-btn-ghost" data-kp-act="save"${state.loadPhase === 'saving' ? ' disabled' : ''}>保存</button>
                  <button type="button" class="kp-btn-primary" data-kp-act="save-insert"${state.loadPhase === 'saving' ? ' disabled' : ''}>保存并填入</button>
                </div>
              </div>
            </div>
          </div>
        `;
        return;
      }

      const showSearch = state.presets.length >= 4;
      pop.innerHTML = `
        <div class="kp-head">
          <div class="kp-head-left">
            <span class="kp-title">快捷提示词预设</span>
            ${state.presets.length > 0 ? `<span class="kp-count">${state.presets.length}</span>` : ''}
          </div>
          <div class="kp-head-actions">
            <button type="button" class="kp-btn-primary" data-kp-act="new">+ 新建</button>
            <button type="button" class="kp-icon-btn" data-kp-act="close" title="关闭 (Esc)">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"/></svg>
            </button>
          </div>
        </div>
        ${
          showSearch
            ? `<div class="kp-search-wrap"><input type="search" id="kp-search-input" class="kp-input" placeholder="搜索名称或内容…" value="${esc(state.searchQuery)}"></div>`
            : ''
        }
        <div class="kp-body" id="kp-list-body">
          ${renderPresetItemsHtml()}
        </div>
        ${
          state.presets.length > 0
            ? `<div class="kp-foot"><span id="kp-foot-hint">${state.presets.length > 1 ? '点击填入微调 · 拖动左侧或 Alt+方向键排序' : '点击卡片填入输入框微调（不自动发送）'}</span><span>本地保存</span></div>`
            : ''
        }
      `;
    }

    function syncTriggerStates() {
      for (const inst of state.instances.values()) {
        inst.host.dataset.theme = state.theme;
        inst.btn.classList.toggle('open', Boolean(state.popoverOpen && state.activeInst === inst));
        inst.btn.setAttribute('aria-expanded', String(Boolean(state.popoverOpen && state.activeInst === inst)));
      }
    }

    function openPopoverForInstance(inst) {
      if (state.destroyed || !inst) return;
      state.theme = detectTheme();
      clearTimeout(state.hideTimer);
      clearDeleteConfirm();
      state.activeInst = inst;
      state.popoverOpen = true;
      state.mode = 'list';
      state.searchQuery = '';
      state.activeIdx = -1;
      state.discardConfirm = '';
      state.formError = '';

      window.dispatchEvent(new CustomEvent(POPOVER_OPEN_EVENT, { detail: { source: 'prompt-presets', trigger: 'click' } }));
      ensurePopoverMounted();
      renderPopover();
      const pop = state.popoverRoot.getElementById('kp-pop');
      pop.classList.remove('hidden');
      positionPopover();
      window.__kupaRuntime?.motion?.flushLayout?.(pop);
      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        pop.setAttribute('data-state', 'open');
        focusListInitial();
      } else {
        requestAnimationFrame(() => {
          if (!state.destroyed && state.popoverOpen) {
            positionPopover();
            pop.setAttribute('data-state', 'open');
            focusListInitial();
          }
        });
      }
      syncTriggerStates();
      void loadPresets({ force: true });
    }

    function closePopover({ restoreFocus = true, instant = false } = {}) {
      if (!state.popoverOpen) return;
      const prevBtn = restoreFocus ? state.activeInst?.btn : null;
      cancelActiveDrag();
      state.popoverOpen = false;
      state.discardConfirm = '';
      clearDeleteConfirm();
      syncTriggerStates();
      const pop = state.popoverRoot?.getElementById('kp-pop');
      if (!pop) return;
      pop.setAttribute('data-state', 'closed');
      clearTimeout(state.hideTimer);
      if (instant || prefersReducedMotion()) {
        pop.classList.add('hidden');
      } else {
        state.hideTimer = setTimeout(() => {
          if (!state.popoverOpen && pop) pop.classList.add('hidden');
        }, 185);
      }
      if (prevBtn && prevBtn.isConnected) {
        try {
          prevBtn.focus?.({ preventScroll: true });
        } catch {}
      }
    }

    function applyTriggerCompactWidth(inst, width) {
      if (!inst || !inst.btn) return;
      const w = Number(width) || 0;
      if (w <= 0) return;
      const nextCompact = w < 520;
      if (inst.isCompact !== nextCompact) {
        inst.isCompact = nextCompact;
        inst.btn.classList.toggle('compact', nextCompact);
      }
    }

    function fitTriggerCompact(inst, measuredWidth) {
      if (!inst || !inst.composerBox || !inst.btn) return;
      try {
        const w =
          typeof measuredWidth === 'number' && Number.isFinite(measuredWidth)
            ? measuredWidth
            : inst.composerBox.getBoundingClientRect().width;
        applyTriggerCompactWidth(inst, w);
      } catch {}
    }

    function createTriggerInstance(composerBox) {
      const host = document.createElement('span');
      host.setAttribute(TRIGGER_HOST_ATTR, '1');
      markOwnHost(host);
      host.dataset.theme = state.theme;
      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = TRIGGER_CSS;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kp-btn';
      btn.setAttribute('aria-label', '快捷提示词预设');
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      btn.title = '快捷提示词预设 · 保存长段提示词并一键填入微调';
      btn.innerHTML = `
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M4 2.5h8a1 1 0 0 1 1 1v10l-5-2.8-5 2.8v-10a1 1 0 0 1 1-1z"/>
          <path d="M6.2 5.8h3.6M6.2 8.2h2.6"/>
        </svg>
        <span class="kp-label">预设</span>
      `;
      root.appendChild(style);
      root.appendChild(btn);

      const inst = {
        host,
        root,
        btn,
        composerBox,
        ro: null,
        isCompact: false,
      };

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (state.popoverOpen && state.activeInst === inst) {
          if (state.mode === 'editor') requestLeaveEditor('close');
          else closePopover();
        } else {
          openPopoverForInstance(inst);
        }
      });

      if (typeof ResizeObserver === 'function' && composerBox) {
        inst.ro = new ResizeObserver((entries) => {
          const entry = entries && entries.length ? entries[entries.length - 1] : null;
          const width = entry && entry.contentRect ? entry.contentRect.width : undefined;
          if (typeof width === 'number' && Number.isFinite(width) && width > 0) {
            applyTriggerCompactWidth(inst, width);
          }
        });
        inst.ro.observe(composerBox);
      }
      return inst;
    }

    function disposeInstance(inst) {
      if (!inst) return;
      if (state.activeInst === inst) {
        closePopover();
        state.activeInst = null;
      }
      try { inst.ro?.disconnect(); } catch {}
      try { inst.host?.remove(); } catch {}
    }

    function findAnchorInComposer(composerBox) {
      if (!composerBox) return null;
      // 优先挂载在模型选择器右侧（避开右侧密集的速率/配额/圆环/模式控件区）
      let modelBtn = composerBox.querySelector('[data-testid="model-selector-trigger"]');
      if (!modelBtn) {
        for (const b of composerBox.querySelectorAll('button')) {
          if (!b || b.closest(`[${TRIGGER_HOST_ATTR}], [data-kupa-own="1"]`)) continue;
          const t = String(b.textContent || '').trim();
          if (t && t.length <= 64 && /gemini|claude|opus|sonnet|gpt|openai|orchestrator|编排器|\bo[134]\b/i.test(t)) {
            modelBtn = b;
            break;
          }
        }
      }
      if (modelBtn && modelBtn.parentElement) {
        let anchor = modelBtn;
        // 若按钮被单子节点包装器包裹（例如 Tooltip trigger），向上找到真实的 flex 工具栏子项
        for (let i = 0; i < 2; i++) {
          const p = anchor.parentElement;
          if (!p || p === composerBox) break;
          if (p.children.length === 1 && p.parentElement && p.parentElement !== composerBox) {
            anchor = p;
          } else {
            break;
          }
        }
        if (anchor.parentElement) {
          return { parent: anchor.parentElement, afterNode: anchor, beforeNode: null };
        }
      }

      const permBtn = composerBox.querySelector('[data-testid="permissions-selector-trigger"]');
      if (permBtn && permBtn.parentElement) {
        return { parent: permBtn.parentElement, afterNode: null, beforeNode: permBtn };
      }
      return null;
    }

    function scanAndMount() {
      if (!isFeatureEnabled() || state.destroyed) return;
      state.theme = detectTheme();

      const seenComposers = new Set();
      const needMeasure = [];
      const boxes = document.querySelectorAll('[data-testid="agent-input-box"]');
      // 阶段 1：统一完成 DOM 挂载写操作，绝不在循环内交错调用 getBoundingClientRect
      for (const box of boxes) {
        if (!box || !box.isConnected) continue;
        const anchor = findAnchorInComposer(box);
        if (!anchor || !anchor.parent) continue;
        seenComposers.add(box);

        let inst = state.instances.get(box);
        let isNew = false;
        if (!inst) {
          inst = createTriggerInstance(box);
          state.instances.set(box, inst);
          isNew = true;
        }
        if (anchor.afterNode) {
          if (inst.host.parentElement !== anchor.parent || inst.host.previousElementSibling !== anchor.afterNode) {
            anchor.parent.insertBefore(inst.host, anchor.afterNode.nextSibling);
          }
        } else if (anchor.beforeNode) {
          if (inst.host.parentElement !== anchor.parent || inst.host.nextElementSibling !== anchor.beforeNode) {
            anchor.parent.insertBefore(inst.host, anchor.beforeNode);
          }
        }
        if (isNew || !inst.ro) {
          needMeasure.push(inst);
        }
      }

      for (const [box, inst] of state.instances.entries()) {
        if (!seenComposers.has(box)) {
          disposeInstance(inst);
          state.instances.delete(box);
        }
      }
      syncTriggerStates();

      // 阶段 2：批量读宽后再批量写 compact 类名，彻底消除多栏读写交错回流
      if (needMeasure.length > 0) {
        const widths = needMeasure.map((inst) => {
          try {
            return inst.composerBox.getBoundingClientRect().width;
          } catch {
            return 0;
          }
        });
        for (let i = 0; i < needMeasure.length; i++) {
          applyTriggerCompactWidth(needMeasure[i], widths[i]);
        }
      }
    }

    function scheduleScan() {
      if (state.destroyed || state.scanTimer) return;
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        scanAndMount();
      }, 60);
    }

    const onDocPointerDown = (e) => {
      if (!state.popoverOpen || state.drag) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      if (state.popoverHost && path.includes(state.popoverHost)) return;
      if (state.activeInst?.host && path.includes(state.activeInst.host)) return;
      if (state.mode === 'editor') {
        requestLeaveEditor('close');
        return;
      }
      closePopover({ restoreFocus: false });
    };

    const onDocKeyDown = (e) => {
      if (!state.popoverOpen || e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (state.drag?.active) {
        cancelActiveDrag();
        return;
      }
      if (state.confirmDeleteId) {
        clearDeleteConfirm();
        renderListBodyOnly();
        return;
      }
      if (state.mode === 'editor') {
        if (state.discardConfirm) {
          state.discardConfirm = '';
          renderDiscardBarInPlace();
          return;
        }
        requestLeaveEditor('back');
      } else {
        closePopover();
      }
    };

    const onOtherPopoverOpen = (e) => {
      if (e?.detail?.trigger === 'hover') return;
      if (e?.detail?.source && e.detail.source !== 'prompt-presets' && state.popoverOpen) {
        if (state.mode === 'editor' && isEditorDirty()) {
          requestLeaveEditor('close');
          return;
        }
        closePopover({ restoreFocus: false, instant: true });
      }
    };

    const onWinResize = () => {
      if (state.destroyed || state.resizeRaf) return;
      const needCompactFallback = typeof ResizeObserver !== 'function' && state.instances.size > 0;
      if (!state.popoverOpen && !needCompactFallback) return;
      const run = () => {
        state.resizeRaf = 0;
        if (state.destroyed) return;
        if (needCompactFallback) {
          const insts = Array.from(state.instances.values());
          const widths = insts.map((inst) => {
            try {
              return inst.composerBox.getBoundingClientRect().width;
            } catch {
              return 0;
            }
          });
          for (let i = 0; i < insts.length; i++) {
            applyTriggerCompactWidth(insts[i], widths[i]);
          }
        }
        if (state.popoverOpen) positionPopover();
      };
      if (typeof requestAnimationFrame === 'function') {
        state.resizeRaf = requestAnimationFrame(run);
      } else {
        run();
      }
    };

    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown, true);
    window.addEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);
    window.addEventListener('resize', onWinResize);

    const PRESET_NOISE_TARGET_SEL =
      '[data-testid="agent-response"], [data-step-list="true"], [data-testid="planner-response-text"], [contenteditable="true"], pre, code, .monaco-editor, .xterm, [role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-kupa-own="1"]';

    function hasRelevantComposerNodes(records) {
      for (const r of records) {
        if (!r || r.type !== 'childList') continue;
        const targetEl = r.target && r.target.nodeType === 1 ? r.target : r.target?.parentElement;
        if (targetEl && targetEl.closest && targetEl.closest(PRESET_NOISE_TARGET_SEL)) {
          continue;
        }
        if (state.instances.size > 0 && r.removedNodes && r.removedNodes.length > 0) {
          for (const box of state.instances.keys()) {
            if (!box || !box.isConnected) return true;
          }
        }
        if (!r.addedNodes || r.addedNodes.length === 0) continue;
        for (const n of r.addedNodes) {
          if (!n || n.nodeType !== 1) continue;
          if (
            n.getAttribute &&
            (n.getAttribute(TRIGGER_HOST_ATTR) === '1' ||
              n.getAttribute('data-kupa-own') === '1' ||
              n.getAttribute('role') === 'tooltip' ||
              n.hasAttribute('data-radix-popper-content-wrapper') ||
              n.hasAttribute('data-floating-ui-portal'))
          ) {
            continue;
          }
          if (n.matches?.('[data-testid="agent-response"], [data-step-list="true"], [data-testid="planner-response-text"], pre, code')) {
            continue;
          }
          if (
            n.matches?.('[data-testid="agent-input-box"], [data-testid="model-selector-trigger"], [data-testid="permissions-selector-trigger"], [data-testid="conversation-view"]') ||
            n.querySelector?.('[data-testid="agent-input-box"], [data-testid="model-selector-trigger"], [data-testid="permissions-selector-trigger"]')
          ) {
            return true;
          }
        }
      }
      return false;
    }

    state.observer = new MutationObserver((records) => {
      if (state.destroyed || state.scanTimer) return;
      if (hasRelevantComposerNodes(records)) scheduleScan();
    });

    const attachObserver = () => {
      if (state.destroyed || state.observerAttached) return;
      const root = document.body || document.documentElement;
      if (!root) {
        state.rootWaitTimer = setTimeout(attachObserver, 50);
        return;
      }
      state.observerAttached = true;
      state.observer.observe(root, { childList: true, subtree: true });
      scanAndMount();
    };

    const onDomReady = () => attachObserver();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    }
    attachObserver();

    if (typeof window.__kupaOnFeaturesChange === 'function') {
      state.unsubFeatures = window.__kupaOnFeaturesChange((features) => {
        if (features && features.promptPresets === false && typeof window.__agPromptPresetsDestroy === 'function') {
          window.__agPromptPresetsDestroy();
        }
      });
    }

    window.__agPromptPresetsDestroy = () => {
      if (state.destroyed) return;
      state.destroyed = true;
      clearTimeout(state.scanTimer);
      clearTimeout(state.hideTimer);
      clearTimeout(state.rootWaitTimer);
      if (state.resizeRaf) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.resizeRaf);
        state.resizeRaf = 0;
      }
      cancelActiveDrag();
      clearDeleteConfirm();
      try { state.observer?.disconnect(); } catch {}
      document.removeEventListener('DOMContentLoaded', onDomReady);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('keydown', onDocKeyDown, true);
      window.removeEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);
      window.removeEventListener('resize', onWinResize);
      if (typeof state.unsubFeatures === 'function') {
        try { state.unsubFeatures(); } catch {}
      }
      for (const inst of state.instances.values()) disposeInstance(inst);
      state.instances.clear();
      try { state.popoverHost?.remove(); } catch {}
      state.popoverHost = null;
      state.popoverRoot = null;
      window.__agPromptPresetsInstalled = false;
      delete window.__agPromptPresetsDestroy;
    };
  } catch {}
})();

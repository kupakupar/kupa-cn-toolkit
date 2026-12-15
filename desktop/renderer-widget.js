/**
 * Kupa CN Toolkit — Lightweight Desktop Toast & Shared Host Bus (`desktop/renderer-widget.js`).
 *
 * Keeps a single shared Shadow DOM Toast host (`window.__kupadeskShowToast`) and
 * shared state/MutationObserver host (`window.__kupaDesktopHost`) for `renderer-thought-translate.js`,
 * without mounting any floating window or topbar trigger (the official left-sidebar MCP App workbench
 * is the sole control surface).
 */
(() => {
  'use strict';

  try {
    if (window.__kupadeskDesktopMounted) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__kupadeskDesktopMounted = true;

    const THEME_PROBE_ATTR = 'data-kd-theme-probe';
    const TOAST_HOST_ID = 'kupadesk-toast-host';
    const LOCALIZATION_SKIP_ATTR = 'data-ag-localization-skip';
    let destroyed = false;

    let lastComposerRef = null;
    let stateData = null;
    let stateLoadedOnce = false;
    let stateEtag = '';
    let pluginDisabled = false;
    let toastTimer = null;
    let toastBumpTimer = null;
    let syncScheduled = false;
    let pollInFlight = false;
    let pendingForceReload = false;
    let lastFetchAt = 0;
    let toastHost = null;
    let toastRoot = null;
    let currentTheme = 'dark';
    let themeProbeEl = null;
    let lastThemeDetectAt = 0;
    let toastActionHandler = null;
    let toastHoldMs = 2600;
    let toastHovered = false;

    const prefersReducedMotion = () =>
      window.__kupaRuntime?.prefersReducedMotion
        ? window.__kupaRuntime.prefersReducedMotion()
        : Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function markOwnHost(el) {
      if (!el || typeof el.setAttribute !== 'function') return el;
      if (window.__kupaRuntime?.markOwnHost) return window.__kupaRuntime.markOwnHost(el);
      el.setAttribute('data-kupa-own', '1');
      el.setAttribute(LOCALIZATION_SKIP_ATTR, 'true');
      return el;
    }

    function resolveColorToSrgb(cssColor) {
      if (window.__kupaRuntime?.resolveColorToSrgb) {
        return window.__kupaRuntime.resolveColorToSrgb(cssColor);
      }
      try {
        const str = String(cssColor || '').trim();
        if (!str) return null;
        const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
        if (rgbMatch) return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
      } catch (_e) {}
      return null;
    }

    function detectTheme({ force = false } = {}) {
      const now = Date.now();
      if (!force && now - lastThemeDetectAt < 500 && themeProbeEl && themeProbeEl.isConnected) {
        return;
      }
      lastThemeDetectAt = now;
      let nextTheme = currentTheme;
      if (window.__kupaRuntime?.theme?.get) {
        nextTheme = window.__kupaRuntime.theme.get({ force });
      } else {
        try {
          const htmlEl = document.documentElement;
          const explicit = String(htmlEl?.dataset?.theme || htmlEl?.getAttribute?.('data-color-mode') || '').toLowerCase();
          if (explicit === 'dark' || explicit === 'light') {
            nextTheme = explicit;
          } else if (htmlEl?.classList?.contains('dark')) {
            nextTheme = 'dark';
          } else if (htmlEl?.classList?.contains('light')) {
            nextTheme = 'light';
          } else {
            if (!themeProbeEl || !themeProbeEl.isConnected) {
              themeProbeEl = document.createElement('span');
              themeProbeEl.setAttribute(THEME_PROBE_ATTR, '1');
              markOwnHost(themeProbeEl);
              themeProbeEl.style.cssText =
                'position:fixed;width:0;height:0;opacity:0;pointer-events:none;visibility:hidden;color:var(--background, #18181b);';
              (htmlEl || document.body).appendChild(themeProbeEl);
            }
            const rgb = resolveColorToSrgb(getComputedStyle(themeProbeEl).color);
            if (rgb) {
              const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
              nextTheme = lum < 0.5 ? 'dark' : 'light';
            }
          }
        } catch (_e) {}
      }

      if (!force && nextTheme === currentTheme) return;
      currentTheme = nextTheme;
      if (toastHost && toastHost.dataset.theme !== currentTheme) {
        toastHost.dataset.theme = currentTheme;
      }
    }

    async function bridgeCall(action, payload) {
      const res = await window.__kupadeskDesktopBridge.invoke(action, payload || {});
      if (!res || res.ok === false) {
        const err = new Error(res?.error || '请求失败');
        err.offline = Boolean(res?.offline);
        err.disabled = Boolean(res?.disabled);
        err.code = res?.code || '';
        throw err;
      }
      return res.data;
    }

    const KUPA_SHARED_CSS = `${window.__kupaRuntime?.ui?.SHADOW_TOKENS_CSS || ''}${window.__kupaRuntime?.ui?.A11Y_PREFS_CSS || ''}`;
    const TOAST_CSS = `${KUPA_SHARED_CSS}
      :host { --kd-bg: var(--kupa-bg, #0c0d10); --kd-card: var(--kupa-card, #141519); --kd-fg: var(--kupa-fg, #f5f5f7); --kd-err: var(--kupa-err, #ff5e57); --kd-warn: var(--kupa-warn, #f0b429); --kd-ok: var(--kupa-ok, #5cc971); --kd-primary: var(--kupa-primary, #2997ff); font-family: var(--kupa-font, system-ui, sans-serif); }
      .toast { position: fixed; bottom: 16px; left: 50%; display: inline-flex; align-items: center; gap: 10px; max-width: min(92vw, 480px); padding: 7px 14px; border-radius: 999px; background: var(--kd-fg); color: var(--kd-bg); border: 1px solid transparent; font-size: 12px; line-height: 1.4; font-weight: 500; font-variant-numeric: tabular-nums; pointer-events: none; box-shadow: var(--kupa-shadow, 0 8px 24px rgba(0,0,0,0.22)); z-index: 2147483001; opacity: 0; transform: translate3d(-50%, 8px, 0) scale(0.98); transition: opacity var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1)), transform var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1)); }
      .toast.show { opacity: 1; pointer-events: auto; cursor: pointer; transform: translate3d(-50%, 0, 0) scale(1); transition: opacity var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)), transform var(--kupa-dur-enter, 190ms) var(--kupa-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)); }
      .toast.bump { animation: kdToastBump var(--kupa-dur-micro, 130ms) var(--kupa-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)); }
      @keyframes kdToastBump { 0% { transform: translate3d(-50%, 0, 0) scale(0.975); } 55% { transform: translate3d(-50%, 0, 0) scale(1.018); } 100% { transform: translate3d(-50%, 0, 0) scale(1); } }
      .toast.toast--error { background: color-mix(in srgb, var(--kd-err) 14%, var(--kd-card)); color: var(--kd-err); border-color: color-mix(in srgb, var(--kd-err) 36%, transparent); }
      .toast.toast--warn { background: color-mix(in srgb, var(--kd-warn) 14%, var(--kd-card)); color: var(--kd-warn); border-color: color-mix(in srgb, var(--kd-warn) 36%, transparent); }
      .toast.toast--success { background: color-mix(in srgb, var(--kd-ok) 14%, var(--kd-card)); color: var(--kd-ok); border-color: color-mix(in srgb, var(--kd-ok) 36%, transparent); }
      .toast-msg { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .toast-act { flex: none; min-height: 26px; padding: 0 10px; border-radius: 999px; border: 1px solid currentColor; background: transparent; color: inherit; font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; opacity: 0.94; transition: background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)), opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)), transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)); }
      .toast-act:hover { opacity: 1; background: color-mix(in srgb, currentColor 14%, transparent); }
      .toast-act:active { transform: scale(0.95); }
      .toast-act:focus-visible { outline: 2px solid var(--kd-primary); outline-offset: 2px; }
      .toast-act.hidden { display: none; }
      @media (prefers-reduced-motion: reduce) { .toast, .toast-act { transition-duration: 0.01ms !important; animation: none !important; transform: translate3d(-50%, 0, 0) !important; } .toast-act { transform: none !important; } }
      @media (forced-colors: active) { .toast { background: Canvas; color: CanvasText; border: 1px solid ButtonBorder; } }
    `;

    function scheduleToastHide(el, ms) {
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        if (toastHovered) return;
        el.classList.remove('show');
        toastActionHandler = null;
      }, ms);
    }

    function showToast(msg, variant = 'info', opts = {}) {
      if (destroyed) return;
      if (!toastHost || !toastHost.isConnected) {
        toastHost = document.createElement('div');
        toastHost.id = TOAST_HOST_ID;
        markOwnHost(toastHost);
        toastHost.dataset.theme = currentTheme;
        toastHost.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${window.__kupaRuntime?.Z_INDEX?.TOAST || 2147483000};`;
        (document.body || document.documentElement).appendChild(toastHost);
        toastRoot = toastHost.attachShadow({ mode: 'open' });
        const st = document.createElement('style');
        st.textContent = TOAST_CSS;
        const el = document.createElement('div');
        el.id = 'kd-toast';
        el.className = 'toast';
        const msgEl = document.createElement('span');
        msgEl.id = 'kd-toast-msg';
        msgEl.className = 'toast-msg';
        const actBtn = document.createElement('button');
        actBtn.id = 'kd-toast-act';
        actBtn.type = 'button';
        actBtn.className = 'toast-act hidden';
        el.appendChild(msgEl);
        el.appendChild(actBtn);
        el.addEventListener('pointerenter', () => {
          toastHovered = true;
          clearTimeout(toastTimer);
        });
        el.addEventListener('pointerleave', () => {
          toastHovered = false;
          if (el.classList.contains('show')) {
            scheduleToastHide(el, Math.min(toastHoldMs, 1800));
          }
        });
        el.addEventListener('click', (e) => {
          if (e.target === actBtn) return;
          toastHovered = false;
          clearTimeout(toastTimer);
          el.classList.remove('show');
          toastActionHandler = null;
        });
        actBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const fn = toastActionHandler;
          toastActionHandler = null;
          toastHovered = false;
          clearTimeout(toastTimer);
          el.classList.remove('show');
          if (typeof fn === 'function') {
            try {
              fn();
            } catch (_e) {}
          }
        });
        toastRoot.appendChild(st);
        toastRoot.appendChild(el);
      }
      const t = toastRoot?.getElementById('kd-toast');
      if (!t) return;
      const msgEl = toastRoot?.getElementById('kd-toast-msg');
      const actBtn = toastRoot?.getElementById('kd-toast-act');
      const text = String(msg ?? '');
      if (msgEl) msgEl.textContent = text;
      else t.textContent = text;

      const hasAction = Boolean(opts && typeof opts.actionLabel === 'string' && opts.actionLabel.trim() && typeof opts.onAction === 'function');
      toastActionHandler = hasAction ? opts.onAction : null;
      if (actBtn) {
        actBtn.textContent = hasAction ? opts.actionLabel.trim() : '';
        actBtn.classList.toggle('hidden', !hasAction);
      }

      const wasVisible = t.classList.contains('show');
      t.setAttribute('role', variant === 'error' ? 'alert' : 'status');
      t.setAttribute('aria-live', variant === 'error' ? 'assertive' : 'polite');
      t.classList.remove('toast--error', 'toast--warn', 'toast--success', 'bump');
      if (variant === 'error') t.classList.add('toast--error');
      else if (variant === 'warn') t.classList.add('toast--warn');
      else if (variant === 'success') t.classList.add('toast--success');
      t.classList.add('show');
      if (wasVisible && !prefersReducedMotion()) {
        void t.offsetWidth;
        t.classList.add('bump');
        clearTimeout(toastBumpTimer);
        toastBumpTimer = setTimeout(() => t.classList.remove('bump'), 150);
      }
      const baseHoldMs = hasAction ? 6000 : variant === 'error' ? 4200 : variant === 'warn' ? 3400 : 2600;
      toastHoldMs = Number.isFinite(Number(opts?.holdMs)) && Number(opts.holdMs) >= 1000 ? Number(opts.holdMs) : baseHoldMs;
      if (!wasVisible) toastHovered = false;
      if (!toastHovered) scheduleToastHide(t, toastHoldMs);
    }
    window.__kupadeskShowToast = showToast;

    async function loadState({ force = false } = {}) {
      if (destroyed || (pluginDisabled && !force)) return;
      if (pollInFlight) {
        if (force && stateLoadedOnce) pendingForceReload = true;
        return;
      }
      const now = Date.now();
      if (!force && !stateData && lastFetchAt > 0 && now - lastFetchAt < 2500) return;
      pollInFlight = true;
      lastFetchAt = now;
      try {
        const data = await bridgeCall('state', {
          etag: force ? '' : stateEtag,
          force: Boolean(force),
        });
        if (destroyed) return;
        pluginDisabled = false;
        stateLoadedOnce = true;
        if (!data.unchanged) {
          stateEtag = data.etag || '';
          window.__kupaThoughtTranslate?.syncServerPrefs(data);
          stateData = data;
          window.__kupaThoughtTranslate?.applyAutoTranslateState();
        }
      } catch (err) {
        if (destroyed) return;
        if (err.disabled) {
          pluginDisabled = true;
          window.__kupaThoughtTranslate?.applyAutoTranslateState();
        }
      } finally {
        pollInFlight = false;
        if (!destroyed && pendingForceReload) {
          pendingForceReload = false;
          void loadState({ force: true });
        }
      }
    }

    let syncRaf = 0;
    function syncUi() {
      if (destroyed) return;
      detectTheme();
      const curComposer = document.querySelector('[data-testid="agent-input-box"]') || null;
      if (curComposer !== lastComposerRef) {
        lastComposerRef = curComposer;
        stateEtag = '';
        if (curComposer && !pluginDisabled) {
          void loadState({ force: Boolean(stateLoadedOnce) });
        }
      } else if (!stateData && !pluginDisabled) {
        void loadState({ force: false });
      }
    }

    function scheduleSync() {
      if (destroyed || syncScheduled) return;
      syncScheduled = true;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        syncScheduled = false;
        syncUi();
      });
    }

    const OWN_FALLBACK_SEL = '[data-kupa-own="1"], [data-kd-thought-trans="1"], [data-kd-thought-ctrl="1"]';
    function isOwnNode(target) {
      if (!target) return false;
      if (themeProbeEl && (target === themeProbeEl || (themeProbeEl.contains && themeProbeEl.contains(target)))) return true;
      if (window.__kupaRuntime?.isOwnNode) return Boolean(window.__kupaRuntime.isOwnNode(target));
      if (target.getAttribute && (target.getAttribute('data-kupa-own') === '1' || target.getAttribute(THEME_PROBE_ATTR) === '1')) {
        return true;
      }
      if (target.closest && target.closest(OWN_FALLBACK_SEL)) return true;
      if (toastHost && (target === toastHost || toastHost.contains(target))) return true;
      return false;
    }

    const WIDGET_FLOATING_SEL = '[role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-slot="tooltip-content"], [data-slot="popover-content"]';
    const WIDGET_NOISE_SEL = `[data-testid="agent-response"], [contenteditable="true"], [data-lexical-editor="true"], .monaco-editor, ${WIDGET_FLOATING_SEL}`;

    function isWidgetFloatingNode(n) {
      if (!n || n.nodeType !== 1) return false;
      const role = n.getAttribute?.('role');
      return role === 'tooltip' || (role === 'dialog' && n.hasAttribute?.('data-side') && n.getAttribute?.('aria-modal') !== 'true') || Boolean(n.matches?.(WIDGET_FLOATING_SEL));
    }

    function isAllOwnOrFloating(list) {
      if (!list || list.length === 0) return true;
      for (let i = 0; i < list.length; i++) {
        if (!isOwnNode(list[i]) && !isWidgetFloatingNode(list[i])) return false;
      }
      return true;
    }

    const domObserver = new MutationObserver((records) => {
      if (destroyed) return;
      let needSync = false;
      for (const r of records) {
        if (needSync) break;
        if (r.type === 'characterData') continue;
        if (r.type === 'attributes') {
          const attr = r.attributeName;
          if (attr === 'aria-expanded') continue;
          const rawTarget = r.target && r.target.nodeType === 3 ? r.target.parentElement : r.target;
          if (!rawTarget) continue;
          if (attr === 'class' || attr === 'style') {
            if ((rawTarget === document.documentElement || rawTarget === document.body) && !isOwnNode(rawTarget)) {
              needSync = true;
            }
            continue;
          }
          if (isOwnNode(rawTarget) || rawTarget.closest?.(WIDGET_NOISE_SEL)) continue;
          needSync = true;
          continue;
        }
        const rawTarget = r.target && r.target.nodeType === 3 ? r.target.parentElement : r.target;
        if (!rawTarget || isOwnNode(rawTarget) || rawTarget.closest?.(WIDGET_NOISE_SEL)) continue;
        if (r.type === 'childList') {
          const changedLen = (r.addedNodes ? r.addedNodes.length : 0) + (r.removedNodes ? r.removedNodes.length : 0);
          if (changedLen > 0 && isAllOwnOrFloating(r.addedNodes) && isAllOwnOrFloating(r.removedNodes)) continue;
        }
        needSync = true;
      }
      if (needSync) scheduleSync();
      if (window.__kupaThoughtTranslate && typeof window.__kupaThoughtTranslate.onMutations === 'function') {
        try {
          window.__kupaThoughtTranslate.onMutations(records);
        } catch (_e) {}
      }
    });

    let cancelDomRootWait = null;
    let domObserverRoot = null;
    const thoughtObservedTargets = new Set();
    const startDomObserver = (targetRoot) => {
      if (destroyed || !targetRoot) return;
      domObserverRoot = targetRoot;
      domObserver.observe(targetRoot, {
        childList: true,
        subtree: true,
        characterData: false,
        attributes: true,
        attributeFilter: ['style', 'hidden', 'data-cascade-id', 'data-testid', 'aria-expanded', 'data-theme', 'data-color-mode'],
      });
    };
    const rebindDomObserver = () => {
      if (destroyed || !domObserverRoot) return;
      try {
        domObserver.disconnect();
        startDomObserver(domObserverRoot);
        for (const t of Array.from(thoughtObservedTargets)) {
          if (!t || t.isConnected === false) {
            thoughtObservedTargets.delete(t);
            continue;
          }
          try {
            domObserver.observe(t, { childList: true, subtree: true, characterData: true });
          } catch (_e) {}
        }
      } catch (_e) {}
    };
    const observeThoughtTarget = (target) => {
      if (destroyed || !target || thoughtObservedTargets.has(target)) return;
      thoughtObservedTargets.add(target);
      try {
        domObserver.observe(target, { childList: true, subtree: true, characterData: true });
      } catch (_e) {}
    };
    const unobserveThoughtTarget = (target) => {
      if (destroyed || thoughtObservedTargets.size === 0) return;
      let changed = Boolean(target && thoughtObservedTargets.delete(target));
      for (const t of Array.from(thoughtObservedTargets)) {
        if (!t || t.isConnected === false) {
          thoughtObservedTargets.delete(t);
          changed = true;
        }
      }
      if (changed) rebindDomObserver();
    };
    const resetThoughtTargets = () => {
      if (destroyed || thoughtObservedTargets.size === 0) return;
      thoughtObservedTargets.clear();
      rebindDomObserver();
    };

    if (document.documentElement) {
      startDomObserver(document.documentElement);
    } else if (window.__kupaRuntime?.waitForRoot) {
      cancelDomRootWait = window.__kupaRuntime.waitForRoot(startDomObserver);
    } else {
      document.addEventListener('DOMContentLoaded', () => startDomObserver(document.documentElement || document.body), { once: true });
    }

    let unsubTheme = null;
    if (window.__kupaRuntime?.theme && typeof window.__kupaRuntime.theme.subscribe === 'function') {
      unsubTheme = window.__kupaRuntime.theme.subscribe(() => {
        if (!destroyed) detectTheme();
      });
    }

    let unsubFeatures = null;
    if (typeof window.__kupaOnFeaturesChange === 'function') {
      unsubFeatures = window.__kupaOnFeaturesChange(() => {
        if (destroyed) return;
        void loadState({ force: true });
      });
    }

    const onVisibilityChange = () => {
      if (destroyed || document.hidden || pluginDisabled) return;
      if (!stateLoadedOnce || Date.now() - lastFetchAt >= 12000) void loadState({ force: false });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const pollInterval = setInterval(() => {
      if (destroyed || document.hidden) return;
      const now = Date.now();
      const interval = !stateLoadedOnce ? 2500 : 12000;
      if (!pluginDisabled && now - lastFetchAt >= interval) {
        void loadState({ force: false });
      }
    }, 2500);

    const bootUi = () => {
      if (!destroyed) syncUi();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bootUi, { once: true });
    } else {
      bootUi();
    }

    window.__kupaDesktopHost = Object.freeze({
      getStateData: () => stateData,
      isStateLoadedOnce: () => stateLoadedOnce,
      isPluginDisabled: () => pluginDisabled,
      getCurrentTheme: () => currentTheme,
      bridgeCall,
      reloadState: (opts) => loadState(opts),
      showToast,
      observeThoughtTarget,
      unobserveThoughtTarget,
      resetThoughtTargets,
      applyStateFromSetting: (res) => {
        if (destroyed) return;
        if (res && typeof res === 'object' && !res.unchanged) {
          lastFetchAt = Date.now();
          stateLoadedOnce = true;
          stateEtag = res.etag || stateEtag;
          stateData = res;
        }
      },
    });

    window.__kupadeskDesktopDestroy = () => {
      if (destroyed) return;
      destroyed = true;
      clearInterval(pollInterval);
      clearTimeout(toastTimer);
      clearTimeout(toastBumpTimer);
      toastActionHandler = null;
      toastHovered = false;
      if (typeof cancelAnimationFrame === 'function' && syncRaf) {
        try {
          cancelAnimationFrame(syncRaf);
        } catch (_e) {}
        syncRaf = 0;
      }
      if (cancelDomRootWait) {
        try {
          cancelDomRootWait();
        } catch (_e) {}
        cancelDomRootWait = null;
      }
      thoughtObservedTargets.clear();
      try {
        domObserver.disconnect();
      } catch (_e) {}
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('DOMContentLoaded', bootUi);
      if (typeof unsubTheme === 'function') {
        try {
          unsubTheme();
        } catch (_e) {}
        unsubTheme = null;
      }
      if (typeof unsubFeatures === 'function') {
        try {
          unsubFeatures();
        } catch (_e) {}
        unsubFeatures = null;
      }
      try {
        toastHost?.remove();
      } catch (_e) {}
      try {
        themeProbeEl?.remove();
      } catch (_e) {}
      toastHost = toastRoot = themeProbeEl = domObserverRoot = lastComposerRef = null;
      pendingForceReload = false;
      window.__kupadeskDesktopMounted = false;
      delete window.__kupaDesktopHost;
      delete window.__kupadeskShowToast;
      delete window.__kupadeskDesktopDestroy;
    };
  } catch (_err) {}
})();

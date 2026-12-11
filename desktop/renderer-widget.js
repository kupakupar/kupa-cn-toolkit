(() => {
  'use strict';

  try {
    if (window.__kupadeskDesktopMounted) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__kupadeskDesktopMounted = true;

    const TOPBAR_HOST_ATTR = 'data-kupadesk-topbar';
    const THEME_PROBE_ATTR = 'data-kd-theme-probe';
    const TOAST_HOST_ID = 'kupadesk-toast-host';
    const FLOAT_HOST_ID = 'kupadesk-float-host';
    const FLOAT_STORAGE_KEY = 'kd_float_win_v1';
    const LOCALIZATION_SKIP_ATTR = 'data-ag-localization-skip';
    let destroyed = false;

    const topbarInstances = new Map(); // toolbar -> { host, root }
    let fallbackTopbarHost = null;
    let fallbackTopbarRoot = null;
    let lastComposerRef = null;
    let stateData = null;
    let stateLoadedOnce = false;
    let stateEtag = '';
    let pluginDisabled = false;
    let toastTimer = null;
    let syncScheduled = false;
    let pollInFlight = false;
    let lastFetchAt = 0;
    let toastHost = null;
    let toastRoot = null;
    let currentTheme = 'dark';

    function loadFloatGeo() {
      const def = { width: 404, height: 608, left: null, top: null, dock: 'anchor', pinned: false, pinPrefV2: true, dockPrefV2: true, heightPrefV3: true };
      try {
        const raw = window.localStorage?.getItem(FLOAT_STORAGE_KEY);
        if (!raw) return def;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return def;
        const rawDock = ['anchor', 'right', 'left', 'float'].includes(parsed.dock) ? parsed.dock : 'anchor';
        const dock = parsed.dockPrefV2 === true ? rawDock : rawDock === 'right' ? 'anchor' : rawDock;
        const rawH = Number(parsed.height);
        const migratedH = Number.isFinite(rawH) ? (parsed.heightPrefV3 !== true && rawH === 580 ? def.height : rawH) : def.height;
        return {
          width: Number.isFinite(Number(parsed.width)) ? Number(parsed.width) : def.width,
          height: migratedH,
          left: Number.isFinite(Number(parsed.left)) ? Number(parsed.left) : null,
          top: Number.isFinite(Number(parsed.top)) ? Number(parsed.top) : null,
          dock,
          pinned: parsed.pinPrefV2 === true ? parsed.pinned === true : false,
          pinPrefV2: true,
          dockPrefV2: true,
          heightPrefV3: true,
        };
      } catch (_e) {
        return def;
      }
    }

    function saveFloatGeo() {
      try {
        window.localStorage?.setItem(FLOAT_STORAGE_KEY, JSON.stringify(floatGeo));
      } catch (_e) {}
    }

    let floatOpen = false;
    let floatDesiredOpen = false;
    let floatHost = null;
    let floatRoot = null;
    let floatPanelCtrl = null;
    let floatWindowCleanup = null;
    let floatAssetsCache = null;
    let floatAssetsPromise = null;
    let floatOpeningPromise = null;
    let floatLastAnchor = null;
    let floatAnchorRo = null;
    let floatAnchorRoTarget = null;
    let floatCloseTimer = null;
    let floatSnapTimer = null;
    let floatGeo = loadFloatGeo();
    let themeProbeEl = null;
    let lastThemeDetectAt = 0;
    const prefersReducedMotion = () =>
      window.__kupaRuntime?.prefersReducedMotion
        ? window.__kupaRuntime.prefersReducedMotion()
        : Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    function isTopbarWidgetEnabled() {
      if (pluginDisabled) return false;
      if (window.__kupaFeatures && typeof window.__kupaFeatures.topbarWidget === 'boolean') {
        return window.__kupaFeatures.topbarWidget;
      }
      if (stateData?.cnToolkit?.state?.enableTopbarWidget === true) return true;
      return false;
    }

    const FALLBACK_LOGO_DATA_URL = "data:image/png;base64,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";

    function getLogoDataUrl() {
      return String(window.__kupadeskLogoDataUrl || floatAssetsCache?.logoDataUrl || FALLBACK_LOGO_DATA_URL);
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
        if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
          const cv = document.createElement('canvas');
          if (cv && typeof cv.getContext === 'function') {
            cv.width = 1;
            cv.height = 1;
            const ctx = cv.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = str;
              ctx.fillRect(0, 0, 1, 1);
              const px = ctx.getImageData(0, 0, 1, 1).data;
              if (px && px[3] > 0) return [px[0] / 255, px[1] / 255, px[2] / 255];
            }
          }
        }
        const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
        if (rgbMatch) return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
        const colorFnMatch = str.match(/^color\(\s*(?:srgb|display-p3)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
        if (colorFnMatch) return [Number(colorFnMatch[1]), Number(colorFnMatch[2]), Number(colorFnMatch[3])];
        const oklchMatch = str.match(/^oklch\(\s*([\d.]+)(%?)/i);
        if (oklchMatch) {
          const l = oklchMatch[2] === '%' ? Number(oklchMatch[1]) / 100 : Number(oklchMatch[1]);
          return [l, l, l];
        }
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
      } else try {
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
          const c = getComputedStyle(themeProbeEl).color;
          const rgb = resolveColorToSrgb(c);
          if (rgb) {
            const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
            nextTheme = lum < 0.5 ? 'dark' : 'light';
          }
        }
      } catch (_e) {}

      if (!force && nextTheme === currentTheme) {
        return;
      }
      currentTheme = nextTheme;
      if (toastHost && toastHost.dataset.theme !== currentTheme) toastHost.dataset.theme = currentTheme;
      if (floatHost && floatHost.dataset.theme !== currentTheme) floatHost.dataset.theme = currentTheme;
      if (floatPanelCtrl && typeof floatPanelCtrl.setTheme === 'function') {
        floatPanelCtrl.setTheme(currentTheme);
      }
      if (fallbackTopbarHost && fallbackTopbarHost.dataset.theme !== currentTheme) {
        fallbackTopbarHost.dataset.theme = currentTheme;
      }
      for (const tInst of topbarInstances.values()) {
        if (tInst.host.dataset.theme !== currentTheme) tInst.host.dataset.theme = currentTheme;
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

    function isVisible(el) {
      if (!el || !el.isConnected) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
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

    let toastActionHandler = null;
    let toastHoldMs = 2600;
    let toastHovered = false;
    let toastBumpTimer = null;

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
              void fn();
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

    // ---------- 顶部工具栏直出入口 & 右侧贴边悬浮窗 ----------
    const TOPBAR_CSS = `${KUPA_SHARED_CSS}
      :host { --kd-card: var(--kupa-card, #141519); --kd-fg: var(--kupa-fg, #f5f5f7); --kd-border: var(--kupa-border, rgba(255,255,255,0.11)); --kd-primary: var(--kupa-primary, #2997ff); --kd-warn: var(--kupa-warn, #f0b429); display: inline-flex; align-items: center; -webkit-app-region: no-drag; app-region: no-drag; font-family: var(--kupa-font, system-ui, sans-serif); }
      .tb-btn { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 28px; min-width: 28px; height: 28px; min-height: 28px; padding: 0; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--kd-fg); font: inherit; line-height: 1; cursor: pointer; user-select: none; -webkit-app-region: no-drag; app-region: no-drag; transition: background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)), border-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)), transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)); }
      .tb-btn > * { pointer-events: none; }
      .tb-btn:hover { background: var(--kupa-hover, rgba(255,255,255,0.08)); border-color: var(--kd-border); }
      .tb-btn:hover .tb-logo { transform: scale(1.04); }
      .tb-btn:active { transform: scale(0.93); background: var(--kupa-press, rgba(255,255,255,0.13)); }
      .tb-btn.open { background: color-mix(in srgb, var(--kd-primary) 16%, var(--kd-card)); border-color: color-mix(in srgb, var(--kd-primary) 46%, transparent); }
      .tb-btn:focus-visible { outline: 2px solid var(--kd-primary); outline-offset: 2px; }
      .tb-btn[aria-busy="true"] { opacity: 0.72; cursor: progress; }
      .tb-btn.fallback { width: 30px; min-width: 30px; height: 30px; min-height: 30px; background: var(--kupa-glass, var(--kd-card)); border-color: var(--kd-border); backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6)); -webkit-backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6)); box-shadow: 0 4px 14px rgba(0,0,0,0.16); }
      .tb-logo { width: 20px; height: 20px; border-radius: 4px; object-fit: cover; flex: none; display: block; transition: transform var(--kupa-dur-micro, 130ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)); }
      .tb-logo.hidden, .tb-alert.hidden { display: none; }
      .tb-alert { position: absolute; top: 3px; right: 3px; width: 6px; height: 6px; border-radius: 50%; background: var(--kd-primary); box-shadow: 0 0 0 1.5px var(--kd-card); flex: none; }
      .tb-alert.warn { background: var(--kd-warn); }
      @media (prefers-reduced-motion: reduce) { .tb-btn, .tb-logo { transition-duration: 0.01ms !important; } .tb-btn:hover .tb-logo, .tb-btn:active { transform: none; } }
      @media (forced-colors: active) { .tb-btn.open { border: 1px solid Highlight; } }
    `;

    const FLOAT_CHROME_CSS = `
      :host { --kd-fw-shadow: 0 12px 32px rgba(15, 23, 42, 0.12), 0 1px 4px rgba(15, 23, 42, 0.06); }
      :host([data-theme="dark"]) { --kd-fw-shadow: 0 16px 44px rgba(0, 0, 0, 0.46), 0 2px 10px rgba(0, 0, 0, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.06); }
      .kd-fw-win {
        position: fixed;
        display: flex;
        flex-direction: column;
        border-radius: 12px;
        border: 1px solid var(--pi-card-border);
        background: var(--pi-bg);
        color: var(--pi-fg);
        box-shadow: var(--kd-fw-shadow);
        overflow: hidden;
        pointer-events: auto;
        font-family: var(--pi-font, system-ui, sans-serif);
        transform-origin: top right;
        opacity: 0;
        transform: translate3d(0, -6px, 0) scale(0.97);
        transition:
          opacity var(--dur-exit, 130ms) var(--ease-exit, cubic-bezier(0.4, 0, 1, 1)),
          transform var(--dur-exit, 130ms) var(--ease-exit, cubic-bezier(0.4, 0, 1, 1)),
          border-color var(--dur-micro, 130ms) var(--ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .kd-fw-win[data-dock="left"] { transform-origin: top left; }
      .kd-fw-win[data-dock="float"] { transform-origin: top center; }
      .kd-fw-win[data-state="open"] {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
        transition:
          opacity var(--dur-enter, 190ms) var(--ease-enter, cubic-bezier(0.22, 1, 0.36, 1)),
          transform var(--dur-base, 230ms) var(--ease-spring, cubic-bezier(0.22, 1, 0.36, 1)),
          border-color var(--dur-micro, 130ms) var(--ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .kd-fw-win[data-state="closing"] { pointer-events: none; opacity: 0; transform: translate3d(0, -6px, 0) scale(0.97); }
      .kd-fw-win[data-snap-preview="left"] { box-shadow: inset 2px 0 0 var(--pi-primary), var(--kd-fw-shadow); border-left-color: var(--pi-primary); }
      .kd-fw-win[data-snap-preview="right"] { box-shadow: inset -2px 0 0 var(--pi-primary), var(--kd-fw-shadow); border-right-color: var(--pi-primary); }
      .kd-fw-win.is-dragging { transition: none !important; will-change: transform; }
      .kd-fw-win.is-resizing { transition: none !important; }
      .kd-fw-win.is-snapping {
        transition-property: transform, opacity;
        transition-duration: var(--dur-base, 230ms), var(--dur-exit, 130ms);
        transition-timing-function: var(--ease-spring, cubic-bezier(0.22, 1, 0.36, 1)), var(--ease-exit, cubic-bezier(0.4, 0, 1, 1));
      }
      .kd-fw-win.hidden { display: none !important; }
      .kd-fw-chrome {
        height: 34px; flex: none; display: flex; align-items: center; justify-content: space-between;
        gap: 8px; padding: 0 8px 0 10px; border-bottom: 1px solid var(--pi-line);
        background: var(--pi-card); cursor: grab; user-select: none;
      }
      .kd-fw-chrome.dragging { cursor: grabbing; }
      .kd-fw-title { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; font-weight: 600; color: var(--pi-fg); }
      .kd-fw-grip { color: var(--pi-fg-muted); opacity: 0.65; flex: none; }
      .kd-fw-logo { width: 15px; height: 15px; border-radius: 3.5px; object-fit: cover; flex: none; display: block; }
      .kd-fw-actions { display: inline-flex; align-items: center; gap: 2px; flex: none; }
      .kd-fw-btn {
        width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px; background: transparent;
        color: var(--pi-fg-muted); display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
        transition: background-color var(--dur-micro, 130ms) var(--ease-micro, cubic-bezier(0.2, 0, 0, 1)), color var(--dur-micro, 130ms) var(--ease-micro, cubic-bezier(0.2, 0, 0, 1)), transform var(--dur-instant, 90ms) var(--ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .kd-fw-btn svg { transition: transform var(--dur-enter, 190ms) var(--ease-spring-bounce, cubic-bezier(0.34, 1.24, 0.64, 1)); }
      .kd-fw-btn:hover { background: var(--pi-hover); color: var(--pi-fg); }
      .kd-fw-btn:active { background: var(--pi-press); transform: scale(0.93); }
      .kd-fw-btn.on { color: var(--pi-primary); background: color-mix(in srgb, var(--pi-primary) 12%, transparent); }
      .kd-fw-btn:focus-visible { outline: 2px solid var(--pi-primary); outline-offset: 2px; }
      .kd-fw-win:focus { outline: none; }
      #kd-fw-pin-btn:not(.on) svg { transform: rotate(-18deg); }
      #kd-fw-pin-btn.on svg { transform: rotate(0deg); }
      .kd-fw-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; position: relative; background: var(--pi-bg); }
      .kd-fw-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
      .kd-fw-scroll::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
      .kd-fw-scroll::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--pi-fg) 20%, transparent); border-radius: 999px; }
      .kd-fw-scroll::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--pi-fg) 34%, transparent); }
      .kd-fw-scroll::-webkit-scrollbar-track { background: transparent; }
      .kd-panel-body { min-height: 100%; }
      .kd-fw-resizer { position: absolute; z-index: 40; touch-action: none; }
      .kd-fw-resizer-w { top: 34px; bottom: 10px; left: 0; width: 6px; cursor: ew-resize; }
      .kd-fw-resizer-e { top: 34px; bottom: 10px; right: 0; width: 6px; cursor: ew-resize; }
      .kd-fw-resizer-s { left: 10px; right: 10px; bottom: 0; height: 6px; cursor: ns-resize; }
      .kd-fw-resizer-sw { left: 0; bottom: 0; width: 12px; height: 12px; cursor: nesw-resize; }
      .kd-fw-resizer-se { right: 0; bottom: 0; width: 12px; height: 12px; cursor: nwse-resize; }
      @media (prefers-reduced-motion: reduce) {
        .kd-fw-win, .kd-fw-win.is-snapping, .kd-fw-btn, .kd-fw-btn svg { transition-duration: 0.01ms !important; }
        .kd-fw-btn:active { transform: none; }
      }
    `;

    function renderSingleTopbar(root, { fallback = false } = {}) {
      if (!root) return;
      const host = root.host;
      if (host && host.dataset.theme !== currentTheme) {
        host.dataset.theme = currentTheme;
      }
      const btn = root.getElementById('kd-tb-btn');
      if (!btn) return;
      const d = stateData;
      const nextCls = `tb-btn${floatOpen ? ' open' : ''}${fallback ? ' fallback' : ''}`;
      if (btn.className !== nextCls) btn.className = nextCls;
      const nextExp = String(floatOpen);
      if (btn.getAttribute('aria-expanded') !== nextExp) btn.setAttribute('aria-expanded', nextExp);
      const nextBusy = floatOpeningPromise ? 'true' : 'false';
      if (btn.getAttribute('aria-busy') !== nextBusy) btn.setAttribute('aria-busy', nextBusy);
      const rel = d?.release || null;
      const showRelUpdate = Boolean(rel && (rel.hasUpdate || rel.pendingRestart));
      const nextTitle = floatOpen
        ? '收起 Kupa CN Toolkit 快捷悬浮窗'
        : showRelUpdate
          ? rel.pendingRestart
            ? `Kupa CN Toolkit（已更新至 v${rel.installedVersion || rel.latestVersion || ''}，重启客户端生效）`
            : `Kupa CN Toolkit（发现新版本 v${rel.latestVersion || ''}，点击更新）`
          : '打开 Kupa CN Toolkit 快捷悬浮窗';
      if (btn.title !== nextTitle) btn.title = nextTitle;

      const logoEl = root.getElementById('kd-tb-logo');
      if (logoEl) {
        const logoUrl = getLogoDataUrl();
        if (logoUrl && logoEl.__kdLastLogoUrl !== logoUrl) {
          logoEl.__kdLastLogoUrl = logoUrl;
          logoEl.setAttribute('src', logoUrl);
          logoEl.src = logoUrl;
        }
        const shouldHide = !logoUrl;
        if (logoEl.classList.contains('hidden') !== shouldHide) {
          logoEl.classList.toggle('hidden', shouldHide);
        }
      }

      const alertEl = root.getElementById('kd-tb-alert');
      if (alertEl) {
        const nextAlertCls = showRelUpdate ? 'tb-alert' : 'tb-alert hidden';
        if (alertEl.className !== nextAlertCls) alertEl.className = nextAlertCls;
      }
    }

    function renderAllTopbars() {
      const enabled = isTopbarWidgetEnabled();
      const targetDisplay = enabled ? 'inline-flex' : 'none';
      if (fallbackTopbarHost) {
        if (fallbackTopbarHost.style.display !== targetDisplay) {
          fallbackTopbarHost.style.display = targetDisplay;
        }
        if (enabled) renderSingleTopbar(fallbackTopbarRoot, { fallback: true });
      }
      for (const tInst of topbarInstances.values()) {
        if (tInst.host.style.display !== targetDisplay) {
          tInst.host.style.display = targetDisplay;
        }
        if (enabled) renderSingleTopbar(tInst.root, { fallback: false });
      }
    }

    function placeTopbarHost(toolbar, host) {
      const moreBtn = toolbar.querySelector('[data-testid="titlebar-more-actions"]');
      if (moreBtn && moreBtn.parentElement) {
        if (host.parentElement !== moreBtn.parentElement || host.nextElementSibling !== moreBtn) {
          moreBtn.parentElement.insertBefore(host, moreBtn);
        }
        return;
      }
      const innerRow = toolbar.querySelector('div[style*="no-drag"], div.flex') || toolbar;
      if (host.parentElement !== innerRow) {
        innerRow.insertBefore(host, innerRow.firstChild || null);
      }
    }

    function createTopbarTriggerHost({ fallback = false } = {}) {
      const host = document.createElement('div');
      host.setAttribute(TOPBAR_HOST_ATTR, fallback ? 'fallback' : '1');
      markOwnHost(host);
      host.dataset.theme = currentTheme;
      host.style.cssText = fallback
        ? `position:fixed;top:38px;right:14px;z-index:${window.__kupaRuntime?.Z_INDEX?.TOPBAR_FALLBACK || 2147482500};height:28px;display:inline-flex;align-items:center;-webkit-app-region:no-drag;app-region:no-drag;pointer-events:auto;`
        : 'position:relative;z-index:2;height:28px;display:inline-flex;align-items:center;flex:none;margin-right:4px;-webkit-app-region:no-drag;app-region:no-drag;pointer-events:auto;';
      const root = host.attachShadow({ mode: 'open' });
      const st = document.createElement('style');
      st.textContent = TOPBAR_CSS;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'kd-tb-btn';
      btn.className = `tb-btn${fallback ? ' fallback' : ''}`;
      btn.setAttribute('aria-label', 'Kupa CN Toolkit');

      const logoUrl = getLogoDataUrl();
      const logoImg = document.createElement('img');
      logoImg.id = 'kd-tb-logo';
      logoImg.className = `tb-logo${logoUrl ? '' : ' hidden'}`;
      logoImg.width = 20;
      logoImg.height = 20;
      logoImg.alt = '';
      logoImg.setAttribute('aria-hidden', 'true');
      if (logoUrl) {
        logoImg.__kdLastLogoUrl = logoUrl;
        logoImg.setAttribute('src', logoUrl);
        logoImg.src = logoUrl;
      }

      const alertSpan = document.createElement('span');
      alertSpan.id = 'kd-tb-alert';
      alertSpan.className = 'tb-alert hidden';
      alertSpan.setAttribute('aria-hidden', 'true');

      btn.appendChild(logoImg);
      btn.appendChild(alertSpan);

      const stopOnly = (e) => {
        e.stopPropagation();
      };
      btn.addEventListener('pointerdown', stopOnly);
      btn.addEventListener('mousedown', stopOnly);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void toggleFloatingPanel({ anchorEl: host });
      });

      root.appendChild(st);
      root.appendChild(btn);
      return { host, root };
    }

    function syncTopbarTriggers() {
      if (destroyed) return;
      if (!isTopbarWidgetEnabled()) {
        if (fallbackTopbarHost && fallbackTopbarHost.style.display !== 'none') fallbackTopbarHost.style.display = 'none';
        for (const tInst of topbarInstances.values()) {
          if (tInst.host.style.display !== 'none') tInst.host.style.display = 'none';
        }
        return;
      }
      const toolbars = Array.from(document.querySelectorAll('[data-testid="pane-titlebar-toolbar"]')).filter((tb) =>
        isVisible(tb)
      );
      const tbSet = new Set(toolbars);

      for (const [tb, tInst] of topbarInstances.entries()) {
        if (!tbSet.has(tb) || !tb.isConnected) {
          tInst.host.remove();
          topbarInstances.delete(tb);
        }
      }

      for (const tb of toolbars) {
        let tInst = topbarInstances.get(tb);
        if (!tInst) {
          const created = createTopbarTriggerHost({ fallback: false });
          tInst = { host: created.host, root: created.root };
          topbarInstances.set(tb, tInst);
        }
        placeTopbarHost(tb, tInst.host);
      }

      if (toolbars.length > 0) {
        if (fallbackTopbarHost) {
          fallbackTopbarHost.remove();
          fallbackTopbarHost = null;
          fallbackTopbarRoot = null;
        }
      } else {
        if (!fallbackTopbarHost || !fallbackTopbarHost.isConnected) {
          const created = createTopbarTriggerHost({ fallback: true });
          fallbackTopbarHost = created.host;
          fallbackTopbarRoot = created.root;
          (document.body || document.documentElement).appendChild(fallbackTopbarHost);
        }
      }
      renderAllTopbars();
      syncFloatAnchorObserver();
    }

    let pendingForceReload = false;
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
          syncTopbarTriggers();
          window.__kupaThoughtTranslate?.applyAutoTranslateState();
        }
      } catch (err) {
        if (destroyed) return;
        if (err.disabled) {
          pluginDisabled = true;
          closeFloatingPanel();
          renderAllTopbars();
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

    function clampFloatGeo(anchorEl) {
      const vw = Math.max(240, window.innerWidth || 1280);
      const vh = Math.max(260, window.innerHeight || 800);
      const margin = vw < 380 ? 8 : 10;
      const maxW = Math.max(220, vw - margin * 2);
      const minW = Math.min(340, maxW);
      const w = Math.max(minW, Math.min(floatGeo.width || 404, Math.min(640, maxW)));
      const maxH = Math.max(240, vh - 46);
      const minH = Math.min(320, maxH);
      const h = Math.max(minH, Math.min(floatGeo.height || 608, maxH));

      const needAnchorRect = floatGeo.dock === 'anchor' || !Number.isFinite(floatGeo.top);
      const anchorRect =
        needAnchorRect && anchorEl && anchorEl.isConnected && typeof anchorEl.getBoundingClientRect === 'function'
          ? anchorEl.getBoundingClientRect()
          : null;
      const hasValidAnchor = Boolean(
        anchorRect &&
          Number.isFinite(anchorRect.right) &&
          Number.isFinite(anchorRect.bottom) &&
          anchorRect.width > 0 &&
          anchorRect.height > 0
      );

      let top = floatGeo.top;
      if (floatGeo.dock === 'anchor' && hasValidAnchor && anchorRect.bottom >= 24 && anchorRect.bottom <= vh - 160) {
        top = Math.round(anchorRect.bottom + 8);
      } else if (!Number.isFinite(top)) {
        top = hasValidAnchor && anchorRect.bottom >= 24 && anchorRect.bottom <= vh - 160 ? Math.round(anchorRect.bottom + 8) : 74;
      }
      top = Math.max(38, Math.min(Math.round(top), Math.max(38, vh - Math.min(h, 120))));
      const clampedH = Math.min(h, Math.max(minH, vh - top - 12));

      let left;
      const maxLeft = Math.max(margin, vw - w - margin);
      if (floatGeo.dock === 'anchor') {
        if (hasValidAnchor) {
          // 锚定到所点击标题栏 K 图标正下方并右缘对齐（分屏下不飞去整窗最右侧）
          left = Math.max(margin, Math.min(Math.round(anchorRect.right - w), maxLeft));
        } else {
          left = maxLeft;
        }
      } else if (floatGeo.dock === 'right') {
        left = maxLeft;
      } else if (floatGeo.dock === 'left') {
        left = margin;
      } else {
        const rawLeft = Number.isFinite(floatGeo.left) ? floatGeo.left : maxLeft;
        left = Math.max(margin, Math.min(Math.round(rawLeft), maxLeft));
      }

      floatGeo.width = Math.round(w);
      floatGeo.height = Math.round(clampedH);
      floatGeo.left = Math.round(left);
      floatGeo.top = Math.round(top);
    }

    function applyFloatGeo(anchorEl = floatLastAnchor, { animateFlip = false } = {}) {
      if (!floatRoot) return;
      const win = floatRoot.getElementById('kd-fw-win');
      const pinBtn = floatRoot.getElementById('kd-fw-pin-btn');
      if (!win) return;

      const prevLeft = floatGeo.left;
      const prevTop = floatGeo.top;
      clampFloatGeo(anchorEl);
      const setPx = (k, v) => { const s = `${v}px`; if (win.style[k] !== s) win.style[k] = s; };
      setPx('left', floatGeo.left);
      setPx('top', floatGeo.top);
      setPx('width', floatGeo.width);
      setPx('height', floatGeo.height);
      if (win.getAttribute('data-dock') !== floatGeo.dock) win.setAttribute('data-dock', floatGeo.dock);

      if (
        animateFlip &&
        !prefersReducedMotion() &&
        Number.isFinite(prevLeft) &&
        Number.isFinite(prevTop) &&
        (prevLeft !== floatGeo.left || prevTop !== floatGeo.top)
      ) {
        clearTimeout(floatSnapTimer);
        win.classList.remove('is-snapping');
        const dx = prevLeft - floatGeo.left;
        const dy = prevTop - floatGeo.top;
        win.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        void win.offsetWidth;
        win.classList.add('is-snapping');
        win.style.transform = '';
        floatSnapTimer = setTimeout(() => {
          win.classList.remove('is-snapping');
        }, 280);
      }

      if (pinBtn) {
        const pinned = Boolean(floatGeo.pinned);
        const pressedStr = String(pinned);
        const nextTitle = pinned ? '已固定（点击外部不自动收起）' : '未固定（点击外部自动收起）';
        if (pinBtn.classList.contains('on') !== pinned) pinBtn.classList.toggle('on', pinned);
        if (pinBtn.getAttribute('aria-pressed') !== pressedStr) pinBtn.setAttribute('aria-pressed', pressedStr);
        if (pinBtn.title !== nextTitle) pinBtn.title = nextTitle;
      }
    }

    function bindFloatingWindowEvents(root, win) {
      const chrome = root.getElementById('kd-fw-chrome');
      let dragState = null;
      let pendingFrame = null;
      let latestPointer = null;

      chrome.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
        e.preventDefault();
        // 中途抓起正在磁吸回弹的窗口：立刻打断回弹并保留当前渲染坐标，等待超过 4px 阈值再进入自由拖动（护住单击/双击复位）
        let grabbedMidSnap = false;
        if (win.classList.contains('is-snapping')) {
          grabbedMidSnap = true;
          clearTimeout(floatSnapTimer);
          const curRect = typeof win.getBoundingClientRect === 'function' ? win.getBoundingClientRect() : null;
          win.classList.remove('is-snapping');
          win.style.transform = '';
          if (curRect && Number.isFinite(curRect.left) && Number.isFinite(curRect.top)) {
            floatGeo.left = Math.round(curRect.left);
            floatGeo.top = Math.round(curRect.top);
            win.style.left = `${floatGeo.left}px`;
            win.style.top = `${floatGeo.top}px`;
          }
        }
        if (e.pointerId !== undefined && typeof chrome.setPointerCapture === 'function') {
          try { chrome.setPointerCapture(e.pointerId); } catch (_e) {}
        }
        dragState = {
          kind: 'drag',
          pointerId: e.pointerId,
          started: grabbedMidSnap,
          startX: e.clientX,
          startY: e.clientY,
          origLeft: floatGeo.left,
          origTop: floatGeo.top,
          curLeft: floatGeo.left,
          curTop: floatGeo.top,
          width: floatGeo.width,
          height: floatGeo.height,
        };
        chrome.classList.add('dragging');
        if (grabbedMidSnap) {
          floatGeo.dock = 'float';
          syncFloatAnchorObserver();
          win.classList.add('is-dragging');
        }
      });

      chrome.addEventListener('dblclick', (e) => {
        if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
        snapFloatingRight();
      });

      root.addEventListener('pointerdown', (e) => {
        const resizer = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-fw-resize]') : null;
        if (!resizer) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.pointerId !== undefined && typeof resizer.setPointerCapture === 'function') {
          try { resizer.setPointerCapture(e.pointerId); } catch (_e) {}
        }
        applyFloatGeo();
        syncFloatAnchorObserver();
        dragState = {
          kind: 'resize',
          pointerId: e.pointerId,
          started: true,
          edge: resizer.getAttribute('data-fw-resize'),
          startX: e.clientX,
          startY: e.clientY,
          origLeft: floatGeo.left,
          origTop: floatGeo.top,
          origW: floatGeo.width,
          origH: floatGeo.height,
        };
        win.classList.add('is-resizing');
      });

      const applyPendingMove = () => {
        pendingFrame = null;
        if (!dragState || !latestPointer) return;
        const vw = Math.max(360, window.innerWidth || 1280);
        const vh = Math.max(360, window.innerHeight || 800);
        const edgeMargin = vw < 520 ? 8 : 10;
        const dx = latestPointer.x - dragState.startX;
        const dy = latestPointer.y - dragState.startY;
        if (dragState.kind === 'drag') {
          if (!dragState.started) {
            if (Math.hypot(dx, dy) < 4) return;
            dragState.started = true;
            floatGeo.dock = 'float';
            syncFloatAnchorObserver();
            chrome.classList.add('dragging');
            win.classList.add('is-dragging');
          }
          const minLeft = edgeMargin;
          const maxLeft = Math.max(edgeMargin, vw - dragState.width - edgeMargin);
          const minTop = 38;
          const maxTop = Math.max(38, vh - 100);
          const rawLeft = Math.round(dragState.origLeft + dx);
          const rawTop = Math.round(dragState.origTop + dy);
          const clampedLeft = Math.max(minLeft, Math.min(rawLeft, maxLeft));
          const clampedTop = Math.max(minTop, Math.min(rawTop, maxTop));
          dragState.curLeft = clampedLeft;
          dragState.curTop = clampedTop;
          // 越界采用 Apple 橡皮筋阻尼，边界内 1:1 跟手
          const rb = window.__kupaRuntime?.motion?.rubberBand || (() => 0);
          const visualLeft = clampedLeft + rb(rawLeft - clampedLeft, 14);
          const visualTop = clampedTop + rb(rawTop - clampedTop, 12);
          const snapSide = clampedLeft <= 24 ? 'left' : vw - (clampedLeft + dragState.width) <= 24 ? 'right' : '';
          if (snapSide) win.setAttribute('data-snap-preview', snapSide);
          else win.removeAttribute('data-snap-preview');
          win.style.transform = `translate3d(${visualLeft - dragState.origLeft}px, ${visualTop - dragState.origTop}px, 0)`;
        } else {
          const edge = dragState.edge;
          let nextW = dragState.origW;
          let nextH = dragState.origH;
          let nextLeft = dragState.origLeft;
          if (edge.includes('w')) {
            const rawW = dragState.origW - dx;
            const maxW = Math.min(640, dragState.origLeft + dragState.origW - edgeMargin);
            nextW = Math.max(340, Math.min(Math.round(rawW), maxW));
            nextLeft = dragState.origLeft + (dragState.origW - nextW);
            if (floatGeo.dock === 'left' || floatGeo.dock === 'anchor') floatGeo.dock = 'float';
          } else if (edge.includes('e')) {
            const maxW = Math.min(640, vw - dragState.origLeft - edgeMargin);
            nextW = Math.max(340, Math.min(Math.round(dragState.origW + dx), maxW));
            if (floatGeo.dock === 'right' || floatGeo.dock === 'anchor') floatGeo.dock = 'float';
          }
          if (edge.includes('s')) {
            const maxH = Math.max(320, vh - dragState.origTop - 12);
            nextH = Math.max(320, Math.min(Math.round(dragState.origH + dy), maxH));
          }
          floatGeo.width = nextW;
          floatGeo.height = nextH;
          floatGeo.left = nextLeft;
          applyFloatGeo();
        }
      };

      const movePointer = (e) => {
        if (!dragState) return;
        if (dragState.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== dragState.pointerId) return;
        latestPointer = { x: e.clientX, y: e.clientY };
        if (typeof requestAnimationFrame === 'function') {
          if (!pendingFrame) pendingFrame = requestAnimationFrame(applyPendingMove);
        } else {
          applyPendingMove();
        }
      };
      window.addEventListener('pointermove', movePointer);

      const finishPointer = (e) => {
        if (!dragState) return;
        if (e && e.type !== 'blur' && dragState.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== dragState.pointerId) return;
        if (pendingFrame && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pendingFrame);
          pendingFrame = null;
          applyPendingMove();
        }
        const wasStarted = dragState.started;
        const kind = dragState.kind;
        const vw = Math.max(360, window.innerWidth || 1280);
        let didSnap = false;
        win.removeAttribute('data-snap-preview');
        chrome.classList.remove('dragging');
        if (kind === 'drag' && wasStarted) {
          const curRect = typeof win.getBoundingClientRect === 'function' ? win.getBoundingClientRect() : null;
          win.style.transform = '';
          floatGeo.left = dragState.curLeft;
          floatGeo.top = dragState.curTop;
          if (floatGeo.left <= 24) {
            floatGeo.dock = 'left';
            didSnap = true;
          } else if (vw - (floatGeo.left + floatGeo.width) <= 24) {
            floatGeo.dock = 'right';
            didSnap = true;
          } else {
            floatGeo.dock = 'float';
            // 越界阻尼释放后平滑回弹至安全区
            if (curRect && (Math.abs(Math.round(curRect.left) - floatGeo.left) > 1 || Math.abs(Math.round(curRect.top) - floatGeo.top) > 1)) {
              floatGeo.left = Math.round(curRect.left);
              floatGeo.top = Math.round(curRect.top);
              didSnap = true;
            }
          }
        }
        win.classList.remove('is-dragging', 'is-resizing');
        dragState = null;
        latestPointer = null;
        if (wasStarted) {
          applyFloatGeo(floatLastAnchor, { animateFlip: didSnap });
          syncFloatAnchorObserver();
          saveFloatGeo();
        }
      };
      window.addEventListener('pointerup', finishPointer);
      window.addEventListener('pointercancel', finishPointer);
      window.addEventListener('blur', finishPointer);

      win.addEventListener('click', (e) => {
        const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-fw-act]') : null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const act = btn.getAttribute('data-fw-act');
        if (act === 'close') {
          closeFloatingPanel();
        } else if (act === 'toggle-pin') {
          floatGeo.pinned = !floatGeo.pinned;
          applyFloatGeo();
          saveFloatGeo();
        } else if (act === 'snap-right') {
          snapFloatingRight();
        }
      });

      return () => {
        if (pendingFrame && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pendingFrame);
          pendingFrame = null;
        }
        dragState = null;
        latestPointer = null;
        chrome.classList.remove('dragging');
        win.classList.remove('is-dragging', 'is-resizing', 'is-snapping');
        win.removeAttribute('data-snap-preview');
        window.removeEventListener('pointermove', movePointer);
        window.removeEventListener('pointerup', finishPointer);
        window.removeEventListener('pointercancel', finishPointer);
        window.removeEventListener('blur', finishPointer);
      };
    }

    function snapFloatingRight() {
      floatGeo.dock = 'anchor';
      floatGeo.top = null;
      applyFloatGeo(floatLastAnchor, { animateFlip: true });
      syncFloatAnchorObserver();
      saveFloatGeo();
    }

    async function loadFloatPanelAssets() {
      if (destroyed) return null;
      if (floatAssetsCache) return floatAssetsCache;
      if (floatAssetsPromise) return floatAssetsPromise;
      floatAssetsPromise = bridgeCall('panel.assets', {})
        .then((res) => {
          if (destroyed) return null;
          floatAssetsCache = res;
          if (res?.logoDataUrl) renderAllTopbars();
          return res;
        })
        .finally(() => {
          floatAssetsPromise = null;
        });
      return floatAssetsPromise;
    }

    let floatPanelCtrlVersion = '';
    async function ensureFloatingWindow(initialView = 'main') {
      if (destroyed) return null;
      const latestCtrlVer = String(window.__kupadeskMountPanelVersion || '');
      if (floatHost && floatHost.isConnected && floatPanelCtrl && floatPanelCtrlVersion === latestCtrlVer) {
        return floatPanelCtrl;
      }
      if (floatPanelCtrlVersion !== latestCtrlVer) {
        floatAssetsCache = null;
      }
      const assets = await loadFloatPanelAssets();
      if (destroyed) return null;
      if (!assets || typeof assets.bodyHtml !== 'string' || typeof assets.css !== 'string') {
        throw new Error('面板静态资源缺失');
      }
      if (typeof window.__kupadeskMountPanel !== 'function') {
        throw new Error('面板控制器未就绪');
      }

      if (typeof floatWindowCleanup === 'function') {
        try { floatWindowCleanup(); } catch (_e) {}
        floatWindowCleanup = null;
      }
      if (floatPanelCtrl && typeof floatPanelCtrl.destroy === 'function') {
        try { floatPanelCtrl.destroy(); } catch (_e) {}
        floatPanelCtrl = null;
      }
      if (floatHost) {
        try { floatHost.remove(); } catch (_e) {}
      }

      floatHost = document.createElement('div');
      floatHost.id = FLOAT_HOST_ID;
      markOwnHost(floatHost);
      floatHost.dataset.theme = currentTheme;
      floatHost.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${window.__kupaRuntime?.Z_INDEX?.FLOAT_WINDOW || 2147482900};`;
      (document.body || document.documentElement).appendChild(floatHost);

      floatRoot = floatHost.attachShadow({ mode: 'open' });
      const panelStyle = document.createElement('style');
      panelStyle.textContent = assets.css;
      const chromeStyle = document.createElement('style');
      chromeStyle.textContent = FLOAT_CHROME_CSS;

      const win = document.createElement('section');
      win.id = 'kd-fw-win';
      win.className = 'kd-fw-win hidden';
      win.setAttribute('role', 'dialog');
      win.setAttribute('aria-label', 'Kupa CN Toolkit 控制面板');
      win.setAttribute('tabindex', '-1');
      const logoUrl = getLogoDataUrl();
      const fwLogoHtml = logoUrl
        ? `<img class="kd-fw-logo" id="kd-fw-logo" src="${esc(logoUrl)}" width="15" height="15" alt="" aria-hidden="true">`
        : '';
      win.innerHTML = `
        <div class="kd-fw-chrome" id="kd-fw-chrome" title="拖动移动位置 · 靠左右边自动吸附 · 双击复位到图标下方">
          <div class="kd-fw-title">
            <svg class="kd-fw-grip" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="4" r="1.2"/><circle cx="11" cy="4" r="1.2"/>
              <circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/>
              <circle cx="5" cy="12" r="1.2"/><circle cx="11" cy="12" r="1.2"/>
            </svg>
            ${fwLogoHtml}
            <span>Kupa CN Toolkit</span>
          </div>
          <div class="kd-fw-actions">
            <button type="button" class="kd-fw-btn" id="kd-fw-snap-btn" data-fw-act="snap-right" title="复位到图标下方">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="2.5" y="2.5" width="11" height="11" rx="2"/>
                <path d="M9.5 2.5v11"/>
              </svg>
            </button>
            <button type="button" class="kd-fw-btn" id="kd-fw-pin-btn" data-fw-act="toggle-pin" aria-pressed="false" title="未固定（点击外部自动收起）">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M5.5 2.5h5l-.8 4 1.8 1.8V9.5H8.6v3.7l-.6.8-.6-.8V9.5H4.5V8.3l1.8-1.8z"/>
              </svg>
            </button>
            <button type="button" class="kd-fw-btn" id="kd-fw-close-btn" data-fw-act="close" title="关闭悬浮窗 (Esc)">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
                <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="kd-fw-scroll" id="kd-fw-scroll">
          <div class="kd-panel-body kd-embedded" id="kd-fw-panel-body"></div>
        </div>
        <div class="kd-fw-resizer kd-fw-resizer-w" data-fw-resize="w" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-e" data-fw-resize="e" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-s" data-fw-resize="s" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-sw" data-fw-resize="sw" aria-hidden="true"></div>
        <div class="kd-fw-resizer kd-fw-resizer-se" data-fw-resize="se" aria-hidden="true"></div>
      `;

      const bodyEl = win.querySelector('#kd-fw-panel-body');
      const scrollEl = win.querySelector('#kd-fw-scroll');
      bodyEl.innerHTML = assets.bodyHtml;

      const toastEl = win.querySelector('#toast');
      if (toastEl) {
        win.appendChild(toastEl);
      }

      floatRoot.appendChild(panelStyle);
      floatRoot.appendChild(chromeStyle);
      floatRoot.appendChild(win);
      floatWindowCleanup = bindFloatingWindowEvents(floatRoot, win);

      const floatBridgeCall = async (action, payload) => {
        try {
          const res = await bridgeCall(action, payload);
          if (action === 'state') {
            lastFetchAt = Date.now();
          }
          return res;
        } catch (err) {
          if (err && err.disabled) {
            pluginDisabled = true;
            closeFloatingPanel();
            renderAllTopbars();
            window.__kupaThoughtTranslate?.applyAutoTranslateState();
          }
          throw err;
        }
      };

      const detectActiveConversationId = () => {
        const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
        try {
          const fromUrl = (window.location?.pathname || '') + ' ' + (window.location?.search || '') + ' ' + (window.location?.hash || '');
          const um = fromUrl.match(uuidRe);
          if (um) return um[0];
          const el = document.querySelector('[data-conversation-id], [data-cascade-id], [data-chat-id]');
          const attr = el?.getAttribute?.('data-conversation-id') || el?.getAttribute?.('data-cascade-id') || el?.getAttribute?.('data-chat-id') || '';
          const am = attr.match(uuidRe);
          if (am) return am[0];
        } catch {}
        return '';
      };

      floatPanelCtrl = window.__kupadeskMountPanel({
        root: floatRoot,
        themeEl: floatHost,
        scrollEl,
        embedded: true,
        initialTheme: currentTheme,
        invoke: floatBridgeCall,
        isVisible: () => floatOpen && !document.hidden,
        getConversationId: detectActiveConversationId,
        onStateUpdate: (nextData) => {
          if (destroyed || !nextData || nextData.unchanged) return;
          lastFetchAt = Date.now();
          stateLoadedOnce = true;
          stateEtag = nextData.etag || stateEtag;
          window.__kupaThoughtTranslate?.syncServerPrefs(nextData);
          stateData = nextData;
          renderAllTopbars();
          window.__kupaThoughtTranslate?.applyAutoTranslateState();
        },
      });
      floatPanelCtrlVersion = latestCtrlVer;
      return floatPanelCtrl;
    }

    let floatOpenStartedAt = 0;

    function closeFloatingPanel({ restoreFocus = true } = {}) {
      const hadFocusInside = Boolean(restoreFocus && floatHost && document.activeElement === floatHost);
      floatDesiredOpen = false;
      if (!floatOpen) return;
      floatOpen = false;
      clearTimeout(floatCloseTimer);
      if (floatPanelCtrl && typeof floatPanelCtrl.resetTransients === 'function') {
        floatPanelCtrl.resetTransients();
      }
      if (floatRoot) {
        const win = floatRoot.getElementById('kd-fw-win');
        if (win) {
          clearTimeout(floatSnapTimer);
          win.classList.remove('is-snapping', 'is-dragging', 'is-resizing');
          win.removeAttribute('data-snap-preview');
          win.style.transform = '';
          win.setAttribute('data-state', 'closing');
          if (prefersReducedMotion()) {
            win.classList.add('hidden');
            win.setAttribute('data-state', 'closed');
          } else {
            floatCloseTimer = setTimeout(() => {
              if (!floatOpen) {
                win.classList.add('hidden');
                win.setAttribute('data-state', 'closed');
              }
            }, 185);
          }
        }
      }
      renderAllTopbars();
      syncFloatAnchorObserver();
      if (hadFocusInside && floatLastAnchor && floatLastAnchor.isConnected) {
        try {
          floatLastAnchor.shadowRoot?.getElementById('kd-tb-btn')?.focus?.({ preventScroll: true });
        } catch (_e) {}
      }
    }

    async function openFloatingPanel({ anchorEl = null } = {}) {
      if (destroyed) return false;
      floatDesiredOpen = true;
      if (anchorEl) floatLastAnchor = anchorEl;
      if (floatOpeningPromise) return floatOpeningPromise;
      floatOpenStartedAt = Date.now();
      floatOpeningPromise = (async () => {
        try {
          renderAllTopbars();
          const hadCtrl = Boolean(
            floatHost && floatHost.isConnected && floatPanelCtrl && floatPanelCtrlVersion === String(window.__kupadeskMountPanelVersion || '')
          );
          const ctrl = await ensureFloatingWindow();
          if (destroyed || !ctrl || !floatDesiredOpen) {
            return false;
          }
          clearTimeout(floatCloseTimer);
          floatOpen = true;
          try {
            window.dispatchEvent(new CustomEvent('kupa-composer-popover-open', { detail: { source: 'float-window', trigger: 'click' } }));
          } catch (_e) {}
          const win = floatRoot?.getElementById('kd-fw-win');
          if (win) {
            win.classList.remove('hidden', 'is-snapping');
            applyFloatGeo(anchorEl || floatLastAnchor);
            window.__kupaRuntime?.motion?.flushLayout?.(win);
            if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
              win.setAttribute('data-state', 'open');
            } else {
              requestAnimationFrame(() => {
                if (!destroyed && floatOpen) win.setAttribute('data-state', 'open');
              });
            }
            try {
              win.focus?.({ preventScroll: true });
            } catch (_e) {}
          }
          renderAllTopbars();
          syncFloatAnchorObserver();
          if (hadCtrl && ctrl && typeof ctrl.reload === 'function') {
            void ctrl.reload(true);
          }
          return true;
        } catch (err) {
          floatDesiredOpen = false;
          if (!destroyed) {
            const msg = window.__kupaRuntime?.formatUserError?.(err, '打开快捷悬浮窗失败，请稍后重试') || err?.message || '打开快捷悬浮窗失败';
            showToast(msg, 'error');
          }
          return false;
        } finally {
          floatOpeningPromise = null;
          renderAllTopbars();
        }
      })();
      return floatOpeningPromise;
    }

    async function toggleFloatingPanel(opts = {}) {
      if (floatOpeningPromise) {
        // 首次加载面板资源的 220ms 内忽略防抖连点，避免误反转打开意图
        if (Date.now() - floatOpenStartedAt < 220) {
          return floatOpeningPromise;
        }
        floatDesiredOpen = !floatDesiredOpen;
        await floatOpeningPromise;
        if (!floatDesiredOpen && floatOpen) {
          closeFloatingPanel();
        } else if (floatDesiredOpen && !floatOpen) {
          await openFloatingPanel(opts);
        }
        return;
      }
      if (floatOpen) {
        if (opts.anchorEl && floatLastAnchor && opts.anchorEl !== floatLastAnchor) {
          floatLastAnchor = opts.anchorEl;
          applyFloatGeo(opts.anchorEl, { animateFlip: true });
          return;
        }
        closeFloatingPanel();
        return;
      }
      await openFloatingPanel(opts);
    }


    let syncRaf = 0;
    function syncUi() {
      if (destroyed) return;
      detectTheme();
      syncTopbarTriggers();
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
      if (floatOpen) applyFloatGeo();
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

    const OWN_FALLBACK_SEL = `[data-kupa-own="1"], [${TOPBAR_HOST_ATTR}], [data-kd-thought-trans="1"], [data-kd-thought-ctrl="1"], [data-kupa-prompt-ghost="1"]`;
    function isOwnNode(target) {
      if (!target) return false;
      if (themeProbeEl && (target === themeProbeEl || (themeProbeEl.contains && themeProbeEl.contains(target)))) return true;
      if (window.__kupaRuntime?.isOwnNode) return Boolean(window.__kupaRuntime.isOwnNode(target));
      if (target.getAttribute && (target.getAttribute('data-kupa-own') === '1' || target.getAttribute(THEME_PROBE_ATTR) === '1' || target.getAttribute(TOPBAR_HOST_ATTR))) {
        return true;
      }
      if (target.closest && target.closest(OWN_FALLBACK_SEL)) return true;
      if (toastHost && (target === toastHost || toastHost.contains(target))) return true;
      if (floatHost && (target === floatHost || floatHost.contains(target))) return true;
      if (fallbackTopbarHost && (target === fallbackTopbarHost || fallbackTopbarHost.contains(target))) return true;
      for (const tInst of topbarInstances.values()) {
        if (target === tInst.host || tInst.host.contains(target)) return true;
      }
      return false;
    }

    const WIDGET_FLOATING_SEL = '[role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-slot="tooltip-content"], [data-slot="popover-content"]';
    const WIDGET_NOISE_SEL = `[data-testid="agent-response"], [contenteditable="true"], [data-lexical-editor="true"], .monaco-editor, ${WIDGET_FLOATING_SEL}`;
    const WIDGET_TOPBAR_ATTR_SEL = '[data-testid="pane-titlebar-toolbar"], [data-testid="conversation-view"], [data-testid="conversation-header"], header';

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
            if (
              (rawTarget === document.documentElement || rawTarget === document.body || rawTarget.matches?.(WIDGET_TOPBAR_ATTR_SEL)) &&
              !isOwnNode(rawTarget)
            ) {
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
        try { window.__kupaThoughtTranslate.onMutations(records); } catch (_e) {}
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
          try { domObserver.observe(t, { childList: true, subtree: true, characterData: true }); } catch (_e) {}
        }
      } catch (_e) {}
    };
    const observeThoughtTarget = (target) => {
      if (destroyed || !target || thoughtObservedTargets.has(target)) return;
      thoughtObservedTargets.add(target);
      try { domObserver.observe(target, { childList: true, subtree: true, characterData: true }); } catch (_e) {}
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

    function isInsideInteractiveUi(e) {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      for (const n of path) {
        if (!n || n === window || n === document) continue;
        if (n.id === 'kd-fw-win' || n.id === FLOAT_HOST_ID) return true;
        if (n.getAttribute && n.getAttribute(TOPBAR_HOST_ATTR)) return true;
        if (n.classList && n.classList.contains('tb-btn')) return true;
      }
      return false;
    }

    function handleOutsideDismiss(e) {
      if (!floatOpen) return;
      if (isInsideInteractiveUi(e)) return;
      if (!floatGeo.pinned) {
        closeFloatingPanel();
      }
    }

    const onWindowBlur = () => {
      if (floatOpen && !floatGeo.pinned) {
        closeFloatingPanel();
      }
    };

    const onDocKeyDown = (e) => {
      if (e?.key === 'Escape' && floatOpen && !e.defaultPrevented) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        closeFloatingPanel();
      }
    };

    let resizeRaf = 0;
    let anchorGeoRaf = 0;
    const scheduleAnchorGeo = () => {
      if (destroyed || !floatOpen || floatGeo.dock !== 'anchor') return;
      if (typeof requestAnimationFrame !== 'function') { applyFloatGeo(); return; }
      if (anchorGeoRaf) return;
      anchorGeoRaf = requestAnimationFrame(() => {
        anchorGeoRaf = 0;
        if (!destroyed && floatOpen && floatGeo.dock === 'anchor') applyFloatGeo();
      });
    };
    const onWindowResize = () => {
      if (destroyed) return;
      if (typeof requestAnimationFrame === 'function') {
        if (resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          if (destroyed) return;
          syncTopbarTriggers();
          if (floatOpen) applyFloatGeo();
        });
      } else {
        syncTopbarTriggers();
        if (floatOpen) applyFloatGeo();
      }
    };

    window.addEventListener('pointerdown', handleOutsideDismiss, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('keydown', onDocKeyDown);
    window.addEventListener('resize', onWindowResize);

    function syncFloatAnchorObserver() {
      if (typeof ResizeObserver !== 'function') return;
      const nextTarget =
        floatOpen && floatGeo.dock === 'anchor' && floatLastAnchor && floatLastAnchor.isConnected
          ? floatLastAnchor.closest?.('[data-testid="conversation-view"], header') || floatLastAnchor.parentElement || floatLastAnchor
          : null;
      if (nextTarget === floatAnchorRoTarget) return;
      if (floatAnchorRo) {
        try { floatAnchorRo.disconnect(); } catch (_e) {}
        floatAnchorRo = null;
      }
      floatAnchorRoTarget = nextTarget;
      if (nextTarget) {
        floatAnchorRo = new ResizeObserver(scheduleAnchorGeo);
        try { floatAnchorRo.observe(nextTarget); } catch (_e) {}
      }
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
        syncTopbarTriggers();
        void loadState({ force: true });
      });
    }

    const onVisibilityChange = () => {
      if (destroyed || document.hidden || pluginDisabled || floatOpen) return;
      if (!stateLoadedOnce || Date.now() - lastFetchAt >= 12000) void loadState({ force: false });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const pollInterval = setInterval(() => {
      if (destroyed || document.hidden) return;
      // 悬浮窗打开且页面可见时由嵌入控制面板单通道轮询，杜绝稳态双轮询
      if (floatOpen) return;
      const now = Date.now();
      // 首次拉取成功前保持 2.5s 快速建连；稳态放宽至 12s，隐藏页完全暂停并由 visibilitychange 恢复
      const interval = !stateLoadedOnce ? 2500 : 12000;
      if (!pluginDisabled && now - lastFetchAt >= interval) {
        void loadState({ force: false });
      }
    }, 2500);

    let preloadTimer = null;
    const bootUi = () => {
      if (destroyed) return;
      syncUi();
      if (isTopbarWidgetEnabled()) {
        preloadTimer = setTimeout(() => {
          preloadTimer = null;
          if (!destroyed && !pluginDisabled && isTopbarWidgetEnabled()) void loadFloatPanelAssets().catch(() => {});
        }, 350);
      }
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
      isFloatOpen: () => floatOpen,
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
          renderAllTopbars();
        }
        if (floatOpen && floatPanelCtrl && typeof floatPanelCtrl.reload === 'function') {
          void floatPanelCtrl.reload(true);
        }
      },
    });

    window.__kupadeskDesktopDestroy = () => {
      if (destroyed) return;
      destroyed = true;
      clearInterval(pollInterval);
      clearTimeout(preloadTimer);
      clearTimeout(toastTimer);
      toastActionHandler = null;
      toastHovered = false;
      clearTimeout(floatCloseTimer);
      clearTimeout(floatSnapTimer);
      if (typeof cancelAnimationFrame === 'function') {
        if (resizeRaf) { try { cancelAnimationFrame(resizeRaf); } catch (_e) {} resizeRaf = 0; }
        if (anchorGeoRaf) { try { cancelAnimationFrame(anchorGeoRaf); } catch (_e) {} anchorGeoRaf = 0; }
        if (syncRaf) { try { cancelAnimationFrame(syncRaf); } catch (_e) {} syncRaf = 0; }
      }
      if (cancelDomRootWait) {
        try { cancelDomRootWait(); } catch (_e) {}
        cancelDomRootWait = null;
      }
      thoughtObservedTargets.clear();
      try { domObserver.disconnect(); } catch (_e) {}
      window.removeEventListener('pointerdown', handleOutsideDismiss, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('keydown', onDocKeyDown);
      window.removeEventListener('resize', onWindowResize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('DOMContentLoaded', bootUi);
      if (floatAnchorRo) {
        try { floatAnchorRo.disconnect(); } catch (_e) {}
        floatAnchorRo = null;
        floatAnchorRoTarget = null;
      }
      if (typeof unsubTheme === 'function') {
        try { unsubTheme(); } catch (_e) {}
        unsubTheme = null;
      }
      if (typeof unsubFeatures === 'function') {
        try { unsubFeatures(); } catch (_e) {}
        unsubFeatures = null;
      }
      if (floatPanelCtrl && typeof floatPanelCtrl.destroy === 'function') {
        try { floatPanelCtrl.destroy(); } catch (_e) {}
        floatPanelCtrl = null;
      }
      if (typeof floatWindowCleanup === 'function') {
        try { floatWindowCleanup(); } catch (_e) {}
        floatWindowCleanup = null;
      }
      try { floatHost?.remove(); } catch (_e) {}
      try { toastHost?.remove(); } catch (_e) {}
      try { fallbackTopbarHost?.remove(); } catch (_e) {}
      try { themeProbeEl?.remove(); } catch (_e) {}
      for (const tInst of topbarInstances.values()) {
        try { tInst.host?.remove(); } catch (_e) {}
      }
      topbarInstances.clear();
      floatHost = floatRoot = toastHost = toastRoot = fallbackTopbarHost = fallbackTopbarRoot = null;
      themeProbeEl = domObserverRoot = lastComposerRef = floatLastAnchor = null;
      floatOpen = false;
      floatDesiredOpen = false;
      pendingForceReload = false;
      window.__kupadeskDesktopMounted = false;
      delete window.__kupaDesktopHost;
      delete window.__kupadeskShowToast;
      delete window.__kupadeskDesktopDestroy;
    };
  } catch (_err) {}
})();

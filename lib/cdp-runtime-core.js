/**
 * Kupa CN Toolkit — Shared Browser Runtime Core (`lib/cdp-runtime-core.js`).
 *
 * Single Source of Truth for all CDP & Renderer modules:
 * - Unified CSS Color 4 (`display-p3` / `oklch` / `lab` / `hsl` / `rgb`) theme detection + shared subscriber.
 * - Canonical `Z_INDEX` layering hierarchy (eliminates `#ag-ctx-card-portal` 2147483647 covering Toast/ContextMenu).
 * - Canonical Kupa own-element marking (`data-kupa-own="1"` + `data-ag-localization-skip="true"`) so
 *   `localization_engine`'s `attachShadow` hook & DOM observers never scan our own Shadow DOMs.
 * - Shadow-DOM-crossing `isOwnNode`, safe `isVisible`, `esc`, `prefersReducedMotion`, `waitForRoot`, `destroyAll`.
 */
(() => {
  'use strict';

  try {
    const g = globalThis;
    if (typeof g.window === 'undefined' || typeof g.document === 'undefined') return;
    if (g.window.__kupaRuntime && g.window.__kupaRuntime.__version === '1.1') return;

    const OWN_ATTR = 'data-kupa-own';
    const SKIP_LOC_ATTR = 'data-ag-localization-skip';
    const THEME_PROBE_ATTR = 'data-kupa-theme-probe';

    const Z_INDEX = Object.freeze({
      TOPBAR_FALLBACK: 2147482500,
      FLOAT_WINDOW: 2147482900,
      POPOVER: 2147482960,
      TOAST: 2147483000,
      CONTEXT_MENU: 2147483500,
    });

    const OWN_HOST_SELECTOR = [
      `[${OWN_ATTR}="1"]`,
      '#kupadesk-float-host',
      '#kupadesk-toast-host',
      '[data-kupadesk-topbar]',
      '#kupa-quota-popover-host',
      '#ag-ctx-card-portal',
      '[data-kupa-quota-badge]',
      '[data-ag-ctx-role]',
      '[data-kupa-prompt-ghost="1"]',
      '[data-kd-thought-trans="1"]',
      '[data-kd-thought-ctrl="1"]',
      '[data-kd-thought-menu="1"]',
      '#__ag-file-reveal-menu-host',
      '[data-kupa-pf-bar="1"]',
    ].join(', ');

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c]));
    }

    function prefersReducedMotion() {
      try {
        return Boolean(
          typeof g.window.matchMedia === 'function' &&
          g.window.matchMedia('(prefers-reduced-motion: reduce)').matches
        );
      } catch (_e) {
        return false;
      }
    }

    function isStandaloneSidecarPage() {
      try {
        return Boolean(g.document.getElementById('card-desktop-mount') && !g.window.__kupadeskPanelEmbedded);
      } catch (_e) {
        return false;
      }
    }

    function markOwnHost(el) {
      if (!el || typeof el.setAttribute !== 'function') return el;
      el.setAttribute(OWN_ATTR, '1');
      el.setAttribute(SKIP_LOC_ATTR, 'true');
      return el;
    }

    function isOwnNode(node) {
      let cur = node;
      let hops = 0;
      while (cur && hops++ < 8) {
        try {
          const el = cur.nodeType === 1 ? cur : cur.parentElement;
          if (el && typeof el.closest === 'function' && el.closest(OWN_HOST_SELECTOR)) {
            return true;
          }
          const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
          if (root && root.host && root.host !== cur) {
            cur = root.host;
            continue;
          }
          if (cur.host && cur.host !== cur) {
            cur = cur.host;
            continue;
          }
        } catch (_e) {
          return false;
        }
        break;
      }
      return false;
    }

    function isVisible(el) {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      try {
        const st = g.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
        if (st.opacity !== '' && Number(st.opacity) === 0) return false;
        const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      } catch (_e) {
        return false;
      }
    }

    let colorCanvas = null;
    function resolveColorToSrgb(cssColor) {
      try {
        const str = String(cssColor || '').trim();
        if (!str || str === 'transparent' || str === 'rgba(0, 0, 0, 0)') return null;
        const doc = g.document;
        if (doc && typeof doc.createElement === 'function') {
          if (!colorCanvas) {
            colorCanvas = doc.createElement('canvas');
            colorCanvas.width = 1;
            colorCanvas.height = 1;
          }
          if (typeof colorCanvas.getContext === 'function') {
            const ctx = colorCanvas.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = 'rgba(0, 0, 0, 0)';
              ctx.fillStyle = str;
              ctx.fillRect(0, 0, 1, 1);
              const px = ctx.getImageData(0, 0, 1, 1).data;
              if (px && px[3] > 0) {
                return [px[0] / 255, px[1] / 255, px[2] / 255];
              }
            }
          }
        }
        const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?/i);
        if (rgbMatch) {
          const alpha = rgbMatch[4] === undefined ? 1 : (rgbMatch[5] === '%' ? Number(rgbMatch[4]) / 100 : Number(rgbMatch[4]));
          if (alpha === 0) return null;
          return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
        }
        const colorFnMatch = str.match(/^color\(\s*(?:srgb|display-p3)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?/i);
        if (colorFnMatch) {
          const alpha = colorFnMatch[4] === undefined ? 1 : (colorFnMatch[5] === '%' ? Number(colorFnMatch[4]) / 100 : Number(colorFnMatch[4]));
          if (alpha === 0) return null;
          return [Number(colorFnMatch[1]), Number(colorFnMatch[2]), Number(colorFnMatch[3])];
        }
        const oklchMatch = str.match(/^oklch\(\s*([\d.]+)(%?)[^/)]*(?:\/\s*([\d.]+)(%?))?/i);
        if (oklchMatch) {
          const alpha = oklchMatch[3] === undefined ? 1 : (oklchMatch[4] === '%' ? Number(oklchMatch[3]) / 100 : Number(oklchMatch[3]));
          if (alpha === 0) return null;
          const l = oklchMatch[2] === '%' ? Number(oklchMatch[1]) / 100 : Number(oklchMatch[1]);
          return [l, l, l];
        }
      } catch (_e) {}
      return null;
    }

    let cachedTheme = 'dark';
    let lastThemeDetectAt = 0;
    let themeProbeEl = null;
    const themeListeners = new Set();
    let themeObserver = null;
    let themeMediaQuery = null;
    let themeMediaListener = null;
    let cancelThemeRootWait = null;
    let observedThemeRoots = new WeakSet();

    function computeThemeNow() {
      try {
        const doc = g.document;
        const htmlEl = doc?.documentElement;
        const bodyEl = doc?.body;
        const explicit = String(
          htmlEl?.dataset?.theme ||
          bodyEl?.dataset?.theme ||
          htmlEl?.getAttribute?.('data-color-mode') ||
          ''
        ).toLowerCase();
        if (explicit === 'dark' || explicit === 'light') return explicit;
        if (bodyEl?.classList?.contains('light') || htmlEl?.classList?.contains('light')) return 'light';
        if (bodyEl?.classList?.contains('dark') || htmlEl?.classList?.contains('dark')) return 'dark';

        const probeHost = bodyEl || htmlEl;
        if (probeHost) {
          if (!themeProbeEl || !themeProbeEl.isConnected) {
            themeProbeEl = doc.createElement('span');
            themeProbeEl.setAttribute(THEME_PROBE_ATTR, '1');
            markOwnHost(themeProbeEl);
            themeProbeEl.style.cssText =
              'position:fixed;width:0;height:0;opacity:0;pointer-events:none;visibility:hidden;color:var(--background, transparent);';
            probeHost.appendChild(themeProbeEl);
          } else if (bodyEl && themeProbeEl.parentElement !== bodyEl) {
            bodyEl.appendChild(themeProbeEl);
          }
          const c = g.getComputedStyle(themeProbeEl).color;
          const rgb = resolveColorToSrgb(c);
          if (rgb) {
            return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 0.5 ? 'dark' : 'light';
          }
        }

        for (const el of [bodyEl, htmlEl].filter(Boolean)) {
          const bg = g.getComputedStyle(el).backgroundColor || '';
          const rgb = resolveColorToSrgb(bg);
          if (rgb) {
            return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 0.5 ? 'dark' : 'light';
          }
        }

        if (typeof g.window.matchMedia === 'function') {
          return g.window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
      } catch (_e) {}
      return 'dark';
    }

    function getTheme({ force = false } = {}) {
      const now = Date.now();
      if (!force && lastThemeDetectAt > 0 && now - lastThemeDetectAt < 500) {
        return cachedTheme;
      }
      lastThemeDetectAt = now;
      const next = computeThemeNow();
      if (next !== cachedTheme) {
        cachedTheme = next;
        for (const fn of Array.from(themeListeners)) {
          try {
            fn(cachedTheme);
          } catch (_e) {}
        }
      }
      return cachedTheme;
    }

    function waitForRoot(callback, { intervalMs = 30, maxTries = 200 } = {}) {
      let cancelled = false;
      let timer = null;
      let tries = 0;
      const onDomReady = () => {
        if (cancelled) return;
        attempt();
      };
      const cleanup = () => {
        cancelled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          g.document.removeEventListener('DOMContentLoaded', onDomReady);
        } catch (_e) {}
      };
      const attempt = () => {
        if (cancelled) return;
        const root = g.document.body || g.document.documentElement;
        if (root) {
          cleanup();
          try {
            callback(root);
          } catch (_e) {}
          return;
        }
        if (tries++ < maxTries) {
          timer = setTimeout(attempt, intervalMs);
        }
      };
      if (g.document.readyState === 'loading') {
        g.document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
      }
      attempt();
      return cleanup;
    }

    function stopThemeWatcher() {
      if (cancelThemeRootWait) {
        try { cancelThemeRootWait(); } catch (_e) {}
        cancelThemeRootWait = null;
      }
      if (themeObserver) {
        try { themeObserver.disconnect(); } catch (_e) {}
        themeObserver = null;
      }
      observedThemeRoots = new WeakSet();
      if (themeMediaQuery && themeMediaListener && typeof themeMediaQuery.removeEventListener === 'function') {
        try { themeMediaQuery.removeEventListener('change', themeMediaListener); } catch (_e) {}
      }
      themeMediaQuery = null;
      themeMediaListener = null;
    }

    function observeThemeTargets() {
      if (!themeObserver) return;
      const htmlEl = g.document.documentElement;
      const bodyEl = g.document.body;
      if (htmlEl && !observedThemeRoots.has(htmlEl)) {
        observedThemeRoots.add(htmlEl);
        themeObserver.observe(htmlEl, {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'data-color-mode', 'style'],
        });
      }
      if (bodyEl && !observedThemeRoots.has(bodyEl)) {
        observedThemeRoots.add(bodyEl);
        themeObserver.observe(bodyEl, {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'style'],
        });
      }
    }

    function ensureThemeWatcher() {
      if (themeObserver || typeof MutationObserver !== 'function') return;
      try {
        const trigger = () => {
          getTheme({ force: true });
        };
        themeObserver = new MutationObserver(trigger);
        observeThemeTargets();
        if (!g.document.body) {
          cancelThemeRootWait = waitForRoot(() => {
            cancelThemeRootWait = null;
            observeThemeTargets();
            getTheme({ force: true });
          });
        }
        if (typeof g.window.matchMedia === 'function') {
          themeMediaQuery = g.window.matchMedia('(prefers-color-scheme: dark)');
          themeMediaListener = trigger;
          if (typeof themeMediaQuery.addEventListener === 'function') {
            themeMediaQuery.addEventListener('change', themeMediaListener);
          }
        }
      } catch (_e) {}
    }

    function subscribeTheme(fn) {
      if (typeof fn !== 'function') return () => {};
      if (lastThemeDetectAt === 0) {
        cachedTheme = computeThemeNow();
        lastThemeDetectAt = Date.now();
      }
      themeListeners.add(fn);
      ensureThemeWatcher();
      return () => {
        themeListeners.delete(fn);
        if (themeListeners.size === 0) {
          stopThemeWatcher();
        }
      };
    }

    function destroyAll() {
      themeListeners.clear();
      stopThemeWatcher();
      if (themeProbeEl) {
        try { themeProbeEl.remove(); } catch (_e) {}
        themeProbeEl = null;
      }
      colorCanvas = null;
      lastThemeDetectAt = 0;
    }

    g.window.__kupaRuntime = Object.freeze({
      __version: '1.1',
      OWN_ATTR,
      SKIP_LOC_ATTR,
      OWN_HOST_SELECTOR,
      Z_INDEX,
      esc,
      prefersReducedMotion,
      isStandaloneSidecarPage,
      markOwnHost,
      isOwnNode,
      isVisible,
      resolveColorToSrgb,
      theme: Object.freeze({
        get: getTheme,
        subscribe: subscribeTheme,
      }),
      waitForRoot,
      destroyAll,
    });
  } catch (_e) {
    // 绝不因共享基座异常阻塞宿主渲染
  }
})();

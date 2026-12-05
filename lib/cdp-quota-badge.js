/**
 * Kupa CN Toolkit — Zero-app.asar Composer Micro Quota Badge (Antigravity 2.36 Native Design).
 *
 * - Mounts a single refined peripheral quota pill per composer (`🕒 5h  📅 周`), anchored
 *   strictly BEFORE `[data-ag-ctx-role="ring"]` when present (coordinated with `context_monitor.js`
 *   to the left of `[data-testid="permissions-selector-trigger"]` -> zero DOM ping-pong), or
 *   strictly BEFORE `[data-testid="permissions-selector-trigger"]` when context ring is off.
 * - Handles early CDP document injection safely (waits for `body`/`documentElement` via
 *   `rootWaitTimer` + `DOMContentLoaded` before attaching observers, cancelling cleanly on destroy).
 * - Matches active model family + sub-family (e.g. Flash vs Pro) without fabricating missing windows.
 * - Hovering or clicking opens an Antigravity 2.36 native `.surface-glass` popover with viewport
 *   clamping (above/below auto-placement), permanent close button preserving keyboard focus across
 *   30s updates, and mutual exclusion with the Context Window popover.
 * - Uses a dedicated lightweight MutationObserver ONLY on each composer's model trigger for
 *   characterData updates (zero CPU overhead during fast streaming replies).
 * - Zero-reload hot-toggle via `window.__kupaFeatures.quotaBadge` and clean `window.__agQuotaBadgeDestroy()`.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded) return;

    const BADGE_HOST_ATTR = 'data-kupa-quota-badge';
    const POPOVER_HOST_ID = 'kupa-quota-popover-host';
    const SKIP_LOC_ATTR = 'data-ag-localization-skip';
    const POPOVER_OPEN_EVENT = 'kupa-composer-popover-open';
    const FETCH_TTL_MS = 45_000;
    const EXPIRED_RETRY_COOLDOWN_MS = 15_000;
    const POLL_MS = 60_000;
    const TICK_MS = 30_000;
    const RING_R = 6.2;
    const RING_C = 2 * Math.PI * RING_R;

    function isBadgeEnabled() {
      if (window.__kupaFeatures && typeof window.__kupaFeatures.quotaBadge === 'boolean') {
        return window.__kupaFeatures.quotaBadge;
      }
      return true;
    }

    if (window.__agQuotaBadgeInstalled) {
      if (!isBadgeEnabled() && typeof window.__agQuotaBadgeDestroy === 'function') {
        window.__agQuotaBadgeDestroy();
      }
      return;
    }
    if (!isBadgeEnabled()) return;
    if (!window.__kupadeskDesktopBridge || typeof window.__kupadeskDesktopBridge.invoke !== 'function') return;
    window.__agQuotaBadgeInstalled = true;

    const state = {
      quota: null,
      fetchedAt: 0,
      expiredRetrySig: '',
      expiredRetryAt: 0,
      inFlight: null,
      instances: new Map(), // composerKeyEl -> { host, root, btn, pct5hEl, sepEl, wkWrapEl, pctWkEl, composerBox, toolbar, modelBtn, ro, modelMo }
      popoverHost: null,
      popoverRoot: null,
      popoverOpen: false,
      popoverPinned: false,
      activeAnchor: null,
      hoverTimer: null,
      closeTimer: null,
      hideTimer: null,
      scanTimer: null,
      rootWaitTimer: null,
      observerAttached: false,
      pollTimer: null,
      tickTimer: null,
      observer: null,
      unsubFeatures: null,
      theme: 'dark',
      destroyed: false,
    };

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

    function formatCountdown(resetTimeIso) {
      if (!resetTimeIso) return '';
      const targetMs = Date.parse(resetTimeIso);
      if (!Number.isFinite(targetMs)) return '';
      if (targetMs <= Date.now() - 60_000) return '';
      const diffSec = Math.max(0, Math.round((targetMs - Date.now()) / 1000));
      if (diffSec <= 45) return '即将重置';
      const totalMin = Math.ceil(diffSec / 60);
      const days = Math.floor(totalMin / 1440);
      const hours = Math.floor((totalMin % 1440) / 60);
      const mins = totalMin % 60;
      const dt = new Date(targetMs);
      const hhmm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
      if (days > 0) {
        const md = `${dt.getMonth() + 1}/${dt.getDate()}`;
        return hours > 0 ? `${days}天${hours}小时 (${md} ${hhmm}) 重置` : `${days}天 (${md} ${hhmm}) 重置`;
      }
      if (hours > 0) return mins > 0 ? `${hours}小时${mins}分 (${hhmm}) 重置` : `${hours}小时 (${hhmm}) 重置`;
      return `${mins}分钟 (${hhmm}) 重置`;
    }

    function findModelTriggerButton(composerBox) {
      if (!composerBox) return null;
      try {
        const direct = composerBox.querySelector('[data-testid="model-selector-trigger"]');
        if (direct) return direct;
        for (const b of composerBox.querySelectorAll('button')) {
          if (!b || b.closest(`[${BADGE_HOST_ATTR}], [data-ag-ctx-role]`)) continue;
          const t = String(b.textContent || '').trim();
          if (t && t.length <= 64 && /gemini|claude|opus|sonnet|gpt|openai|orchestrator|编排器|\bo[134]\b/i.test(t)) {
            return b;
          }
        }
      } catch {}
      return null;
    }

    function detectActiveModel(composerBox) {
      if (!composerBox) return { family: 'unknown', isFlash: false, raw: '' };
      try {
        const btn = findModelTriggerButton(composerBox);
        const t = String(btn?.textContent || '').trim();
        if (t) {
          const isFlash = /flash/i.test(t);
          if (/claude|opus|sonnet/i.test(t)) return { family: 'claude', isFlash: false, raw: t };
          if (/gpt|openai|\bo[134]\b/i.test(t)) return { family: 'gpt', isFlash: false, raw: t };
          if (/gemini|orchestrator|编排器/i.test(t)) return { family: 'gemini', isFlash, raw: t };
        }
      } catch {}
      return { family: 'unknown', isFlash: false, raw: '' };
    }

    function pickPoolForModel(pools, modelInfo) {
      if (!Array.isArray(pools) || pools.length === 0) return null;
      const family = modelInfo?.family || 'unknown';
      if (family === 'unknown') return pools[0];

      const familyMatches = pools.filter(
        (p) => (Array.isArray(p.families) && p.families.includes(family)) || String(p.name || '').toLowerCase().includes(family)
      );
      if (familyMatches.length === 0) return null; // 当前选中家族无对应配额池时绝不张冠李戴
      if (familyMatches.length === 1) return familyMatches[0];

      // 同家族被拆成多个子池（例如旧接口的 Gemini Flash 与 Gemini Pro）时按子系列精确匹配
      if (family === 'gemini') {
        const wantFlash = Boolean(modelInfo.isFlash);
        const subMatch = familyMatches.find((p) => /flash/i.test(`${p.name || ''} ${(p.sampleModels || []).join(' ')}`) === wantFlash);
        if (subMatch) return subMatch;
      }
      return familyMatches[0];
    }

    function getBucketStatus(bucket) {
      if (!bucket) return 'ok';
      if (bucket.status === 'critical' || bucket.status === 'warn' || bucket.status === 'ok') return bucket.status;
      const pct = Number(bucket.remainingPct ?? 100);
      return pct <= 15 ? 'critical' : pct <= 35 ? 'warn' : 'ok';
    }

    function getWorstStatus(a, b) {
      const rank = { ok: 0, warn: 1, critical: 2 };
      return (rank[a] || 0) >= (rank[b] || 0) ? a : b;
    }

    function isBucketExpired(b, now) {
      const ms = b?.resetTime ? Date.parse(b.resetTime) : NaN;
      return Number.isFinite(ms) && ms <= now;
    }

    function getExpiredSig(q, now) {
      const pools = Array.isArray(q?.pools) ? q.pools : [];
      const parts = [];
      for (const p of pools) {
        if (isBucketExpired(p, now)) parts.push(`${p.id}:p:${p.resetTime}`);
        if (isBucketExpired(p?.fiveHour, now)) parts.push(`${p.id}:5h:${p.fiveHour.resetTime}`);
        if (isBucketExpired(p?.weekly, now)) parts.push(`${p.id}:wk:${p.weekly.resetTime}`);
      }
      return parts.join('|');
    }

    function shouldRefetchForExpiry(q, now) {
      const sig = getExpiredSig(q, now);
      if (!sig) return false;
      return sig !== state.expiredRetrySig || now - state.expiredRetryAt >= EXPIRED_RETRY_COOLDOWN_MS;
    }

    async function fetchQuota({ force = false } = {}) {
      if (!isBadgeEnabled() || state.destroyed) return null;
      const now = Date.now();
      const expiryDue = shouldRefetchForExpiry(state.quota, now);
      if (!force && !expiryDue && state.quota && now - state.fetchedAt < FETCH_TTL_MS) {
        return state.quota;
      }
      if (state.inFlight) return state.inFlight;
      state.inFlight = (async () => {
        try {
          const res = await window.__kupadeskDesktopBridge.invoke('quota.status', { force: Boolean(force || expiryDue) });
          if (!state.destroyed && res && res.ok && res.data && typeof res.data === 'object') {
            const incomingPools = Array.isArray(res.data.pools) ? res.data.pools : [];
            // 若新响应为空但本地已有有效快照且服务端未明确声明清空，保留上次有效余量
            if (incomingPools.length > 0 || !state.quota || res.data.hasExplicitConfigList) {
              state.quota = res.data;
            }
            const doneNow = Date.now();
            state.fetchedAt = doneNow;
            const nextSig = getExpiredSig(state.quota, doneNow);
            state.expiredRetrySig = nextSig;
            state.expiredRetryAt = nextSig ? doneNow : 0;
            renderAllBadges();
            if (state.popoverOpen) renderPopoverContent();
          }
        } catch {
          // 静默兜底
        } finally {
          state.inFlight = null;
        }
        return state.quota;
      })();
      return state.inFlight;
    }

    const BADGE_CSS = `
      :host {
        --kq-fg: var(--foreground, #ffffff);
        --kq-fg-2: var(--secondary-foreground, #bcbdc6);
        --kq-muted: var(--muted-foreground, #8c8f9a);
        --kq-hover: var(--secondary, rgba(255, 255, 255, 0.075));
        --kq-active: rgba(255, 255, 255, 0.12);
        --kq-ok: var(--success, #6eb372);
        --kq-warn: var(--warning, #f3c949);
        --kq-crit: var(--error, #de5555);
        display: inline-flex;
        align-items: center;
        flex: 0 0 auto;
        min-width: 0;
        margin-right: 0;
        position: relative;
        font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      }
      :host([data-theme="light"]) {
        --kq-fg: var(--foreground, #111318);
        --kq-fg-2: var(--secondary-foreground, #4b505c);
        --kq-muted: var(--muted-foreground, #767b87);
        --kq-hover: rgba(15, 23, 42, 0.055);
        --kq-active: rgba(15, 23, 42, 0.095);
        --kq-ok: #2ea043;
        --kq-warn: #9a5b00;
        --kq-crit: #c62828;
      }
      :host([data-hidden="true"]),
      :host([data-compact="hidden"]) { display: none !important; }
      :host([data-compact="brief"][data-has-5h="true"]) .wk-wrap { display: none; }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        height: 28px;
        padding: 0 4px 0 5px;
        border: 0;
        border-radius: 9999px;
        background: transparent;
        color: var(--kq-fg-2);
        font: inherit;
        font-size: 12px;
        font-weight: 350;
        font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
        line-height: 16px;
        letter-spacing: normal;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
        transition:
          background-color 140ms cubic-bezier(0.2, 0, 0, 1),
          color 140ms cubic-bezier(0.2, 0, 0, 1),
          transform 90ms cubic-bezier(0.2, 0, 0, 1);
      }
      .pill:hover,
      .pill[aria-expanded="true"] {
        background: var(--kq-hover);
        color: var(--kq-fg);
      }
      .pill:active {
        background: var(--kq-active);
        transform: scale(0.96);
      }
      .pill:focus-visible {
        outline: 1.5px solid var(--primary, #2f71e3);
        outline-offset: 1px;
      }
      .h5-wrap,
      .wk-wrap {
        display: inline-flex;
        align-items: center;
        gap: 3px;
      }
      .h5-wrap[hidden],
      .wk-wrap[hidden] { display: none; }
      .q-icon {
        width: 14px;
        height: 14px;
        flex: none;
        display: block;
        color: currentColor;
        opacity: 0.84;
        transition: color 140ms ease, opacity 140ms ease;
      }
      .pill:hover .q-icon,
      .pill[aria-expanded="true"] .q-icon {
        opacity: 1;
      }
      .val {
        color: inherit;
        transition: color 160ms ease;
      }
      .val[hidden] { display: none; }
      .pct-5h,
      .pct-wk {
        color: inherit;
        font-size: 12px;
        font-weight: 350;
        font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
      }
      @media (prefers-reduced-motion: reduce) {
        .pill, .q-icon, .val { transition: none !important; }
      }
    `;

    const POPOVER_CSS = `
      :host {
        --kp-bg: var(--card, #131317);
        --kp-fg: var(--foreground, #ffffff);
        --kp-fg-2: var(--secondary-foreground, #bcbdc6);
        --kp-muted: var(--muted-foreground, #87888f);
        --kp-border: var(--glass-border, rgba(255, 255, 255, 0.085));
        --kp-divider: var(--border, rgba(255, 255, 255, 0.06));
        --kp-highlight: var(--glass-highlight, rgba(255, 255, 255, 0.085));
        --kp-hover: var(--secondary, rgba(255, 255, 255, 0.075));
        --kp-track: rgba(255, 255, 255, 0.10);
        --kp-ok: var(--success, #7aae66);
        --kp-warn: var(--warning, #f3c949);
        --kp-crit: var(--error, #de5555);
        --kp-shadow: var(--glass-shadow, 0 20px 44px -12px rgba(0, 0, 0, 0.48), 0 3px 10px -2px rgba(0, 0, 0, 0.30));
        font-family: var(--font-family, "Google Sans Flex", "Google Sans", system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
      }
      :host([data-theme="light"]) {
        --kp-bg: var(--card, #ffffff);
        --kp-fg: var(--foreground, #111318);
        --kp-fg-2: var(--secondary-foreground, #4b505c);
        --kp-muted: var(--muted-foreground, #767b87);
        --kp-border: var(--glass-border, rgba(15, 23, 42, 0.09));
        --kp-divider: var(--border, rgba(15, 23, 42, 0.07));
        --kp-highlight: rgba(255, 255, 255, 0.72);
        --kp-hover: rgba(15, 23, 42, 0.055);
        --kp-track: rgba(15, 23, 42, 0.09);
        --kp-ok: #2ea043;
        --kp-warn: #9a5b00;
        --kp-crit: #c62828;
        --kp-shadow: var(--glass-shadow, 0 12px 32px -12px rgba(16, 32, 80, 0.16), 0 2px 6px -2px rgba(16, 32, 80, 0.06));
      }
      * { box-sizing: border-box; }
      .card {
        position: fixed;
        z-index: ${POPOVER_Z};
        width: 286px;
        max-width: calc(100vw - 16px);
        max-height: calc(100vh - 24px);
        display: flex;
        flex-direction: column;
        padding: 12px 14px 13px;
        border-radius: 12px;
        background: var(--kp-bg);
        border: 1px solid var(--kp-border);
        box-shadow: inset 0 1px 0 var(--kp-highlight), var(--kp-shadow);
        backdrop-filter: blur(20px) saturate(1.6);
        -webkit-backdrop-filter: blur(20px) saturate(1.6);
        color: var(--kp-fg);
        opacity: 0;
        transform: translate3d(0, 4px, 0) scale(0.985);
        transform-origin: bottom right;
        pointer-events: none;
        transition:
          opacity 140ms cubic-bezier(0.4, 0, 1, 1),
          transform 140ms cubic-bezier(0.4, 0, 1, 1);
      }
      .card::after {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        bottom: -12px;
        height: 12px;
        background: transparent;
      }
      .card[data-side="below"] {
        transform-origin: top right;
        transform: translate3d(0, -4px, 0) scale(0.985);
      }
      .card[data-side="below"]::after {
        bottom: auto;
        top: -12px;
      }
      .card.open {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
        pointer-events: auto;
        transition:
          opacity 190ms cubic-bezier(0.22, 1, 0.36, 1),
          transform 190ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .card[hidden] { display: none; }
      .head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 10px;
        flex: none;
      }
      .title {
        font-size: 12px;
        font-weight: 500;
        color: var(--kp-muted);
        letter-spacing: 0.01em;
      }
      .head-right {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .plan {
        font-size: 10.5px;
        font-weight: 500;
        padding: 1px 7px;
        border-radius: 9999px;
        color: var(--kp-ok);
        background: color-mix(in srgb, var(--kp-ok) 13%, transparent);
      }
      .plan[hidden] { display: none; }
      .close-btn {
        appearance: none;
        border: 0;
        margin: 0;
        width: 20px;
        height: 20px;
        padding: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--kp-muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: background-color 140ms ease, color 140ms ease, transform 90ms ease;
      }
      .close-btn:hover { background: var(--kp-hover); color: var(--kp-fg); }
      .close-btn:active { transform: scale(0.92); }
      .close-btn[hidden] { display: none; }
      .groups {
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        min-height: 0;
        scrollbar-width: thin;
        scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
      }
      .groups::-webkit-scrollbar { width: 5px; }
      .groups::-webkit-scrollbar-track { background: transparent; }
      .groups::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.18); border-radius: 999px; }
      :host([data-theme="light"]) .groups::-webkit-scrollbar-thumb { background: rgba(15, 23, 42, 0.18); }
      .group {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .group + .group {
        margin-top: 11px;
        padding-top: 11px;
        border-top: 1px solid var(--kp-divider);
      }
      .group-head {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .cur-dot {
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: var(--kp-ok);
        flex: none;
      }
      .group-name {
        font-size: 12.5px;
        font-weight: 600;
        color: var(--kp-fg);
        line-height: 1.3;
      }
      .bucket-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .bucket-left {
        display: flex;
        flex-direction: column;
        gap: 1.5px;
        min-width: 0;
      }
      .bucket-label {
        font-size: 12px;
        font-weight: 450;
        color: var(--kp-fg-2);
        line-height: 1.35;
      }
      .bucket-reset {
        font-size: 11px;
        color: var(--kp-muted);
        line-height: 1.3;
        font-variant-numeric: tabular-nums;
      }
      .bucket-right {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        flex: none;
      }
      .bucket-pct {
        font-size: 12px;
        font-weight: 450;
        color: var(--kp-fg-2);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .bucket-pct.warn { color: var(--kp-warn); }
      .bucket-pct.critical { color: var(--kp-crit); }
      .ring-svg {
        width: 16px;
        height: 16px;
        display: block;
        flex: none;
      }
      .ring-track {
        fill: none;
        stroke: var(--kp-track);
        stroke-width: 1.8;
      }
      .ring-arc {
        fill: none;
        stroke: var(--kp-ok);
        stroke-width: 1.8;
        stroke-linecap: round;
        transition: stroke-dashoffset 280ms cubic-bezier(0.22, 1, 0.36, 1), stroke 180ms ease;
      }
      .ring-arc.warn { stroke: var(--kp-warn); }
      .ring-arc.critical { stroke: var(--kp-crit); }
      .empty {
        font-size: 12px;
        color: var(--kp-muted);
        padding: 4px 0;
      }
      @media (prefers-reduced-motion: reduce) {
        .card, .ring-arc { transition: none !important; }
      }
    `;

    function ensurePopover() {
      if (state.popoverHost && state.popoverHost.isConnected) return state.popoverRoot;
      const mountParent = document.body || document.documentElement;
      if (!mountParent) return null;
      const host = document.createElement('div');
      host.id = POPOVER_HOST_ID;
      const rt = getRuntime();
      if (rt?.markOwnHost) rt.markOwnHost(host);
      else {
        host.setAttribute('data-kupa-own', '1');
        host.setAttribute(SKIP_LOC_ATTR, 'true');
      }
      host.dataset.theme = state.theme;
      host.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${POPOVER_Z};`;
      const root = host.attachShadow({ mode: 'open' });
      mountParent.appendChild(host);
      const style = document.createElement('style');
      style.textContent = POPOVER_CSS;

      const card = document.createElement('div');
      card.id = 'kq-card';
      card.className = 'card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-label', '模型配额用量');
      card.hidden = true;

      // 保持顶栏与关闭按钮节点常驻，30s 刷新仅更新 #kq-body，不破坏键盘焦点
      const head = document.createElement('div');
      head.className = 'head';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'title';
      titleSpan.textContent = '配额用量';
      const headRight = document.createElement('span');
      headRight.className = 'head-right';
      const planSpan = document.createElement('span');
      planSpan.id = 'kq-plan';
      planSpan.className = 'plan';
      planSpan.hidden = true;
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.id = 'kq-close-btn';
      closeBtn.className = 'close-btn';
      closeBtn.setAttribute('aria-label', '关闭配额详情');
      closeBtn.hidden = true;
      closeBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closePopover();
      });
      headRight.appendChild(planSpan);
      headRight.appendChild(closeBtn);
      head.appendChild(titleSpan);
      head.appendChild(headRight);

      const body = document.createElement('div');
      body.id = 'kq-body';
      body.className = 'groups';

      card.appendChild(head);
      card.appendChild(body);

      card.addEventListener('pointerenter', () => clearTimeout(state.closeTimer));
      card.addEventListener('pointerleave', () => {
        if (!state.popoverPinned) scheduleClosePopover(180);
      });
      card.addEventListener('pointerdown', (e) => e.stopPropagation());
      card.addEventListener('click', (e) => e.stopPropagation());

      root.appendChild(style);
      root.appendChild(card);
      state.popoverHost = host;
      state.popoverRoot = root;
      return root;
    }

    function positionPopover(btn) {
      const card = state.popoverRoot?.getElementById('kq-card');
      if (!card || !btn || !btn.isConnected) return;
      const br = btn.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const cardW = card.offsetWidth || 286;
      const cardH = card.offsetHeight || 220;
      let left = br.right - cardW;
      if (left < 10) left = 10;
      if (left + cardW > vw - 10) left = Math.max(10, vw - cardW - 10);
      card.style.left = `${Math.round(left)}px`;

      const spaceAbove = br.top - 8;
      const spaceBelow = vh - br.bottom - 8;
      if (spaceAbove >= Math.min(cardH, 180) || spaceAbove >= spaceBelow) {
        const bottom = Math.max(10, vh - br.top + 8);
        card.style.top = 'auto';
        card.style.bottom = `${Math.round(bottom)}px`;
        card.dataset.side = 'above';
      } else {
        const top = Math.min(Math.max(10, vh - cardH - 10), br.bottom + 8);
        card.style.bottom = 'auto';
        card.style.top = `${Math.round(top)}px`;
        card.dataset.side = 'below';
      }
    }

    function renderRingSvg(pct, statusCls) {
      const frac = Math.max(0, Math.min(1, pct / 100));
      const dashOffset = (RING_C * (1 - frac)).toFixed(2);
      return `<svg class="ring-svg" viewBox="0 0 16 16" aria-hidden="true">
        <circle class="ring-track" cx="8" cy="8" r="${RING_R}" />
        <circle class="ring-arc ${statusCls}" cx="8" cy="8" r="${RING_R}" stroke-dasharray="${RING_C.toFixed(2)}" stroke-dashoffset="${dashOffset}" transform="rotate(-90 8 8)" />
      </svg>`;
    }

    function renderBucketRow(label, bucket) {
      if (!bucket) return '';
      const pct = Math.max(0, Math.min(100, Number(bucket.remainingPct ?? 0)));
      const statusCls = getBucketStatus(bucket);
      const reset = bucket.resetTime ? formatCountdown(bucket.resetTime) : '';
      return `<div class="bucket-row">
        <div class="bucket-left">
          <span class="bucket-label">${esc(label)}</span>
          ${reset ? `<span class="bucket-reset">${esc(reset)}</span>` : ''}
        </div>
        <div class="bucket-right">
          <span class="bucket-pct ${statusCls}">${pct}% 剩余</span>
          ${renderRingSvg(pct, statusCls)}
        </div>
      </div>`;
    }

    function renderPopoverContent() {
      const root = ensurePopover();
      if (!root) return;
      const planEl = root.getElementById('kq-plan');
      const closeBtn = root.getElementById('kq-close-btn');
      const bodyEl = root.getElementById('kq-body');
      if (!bodyEl) return;

      const q = state.quota;
      const pools = Array.isArray(q?.pools) ? q.pools : [];
      const tierRaw = String(q?.plan?.tierName || q?.plan?.name || '').trim();
      const planShort = /ultra/i.test(tierRaw) ? 'Ultra' : tierRaw;

      if (planEl) {
        planEl.textContent = planShort;
        planEl.hidden = !planShort;
      }
      if (closeBtn) {
        closeBtn.hidden = !state.popoverPinned;
      }

      if (pools.length === 0) {
        bodyEl.innerHTML = `<div class="empty">正在读取本地配额…</div>`;
        return;
      }

      const activeModel = state.activeAnchor ? detectActiveModel(state.activeAnchor.composerBox) : { family: 'unknown', isFlash: false };
      const activePool = pickPoolForModel(pools, activeModel);

      bodyEl.innerHTML = pools
        .map((p) => {
          const isCur = Boolean(activePool && p === activePool);
          // 绝不把周配额伪造成 5 小时配额：仅展示真实存在的周期
          const hasExplicitBuckets = Boolean(p.fiveHour || p.weekly);
          const fiveHour = p.fiveHour || (!hasExplicitBuckets ? { remainingPct: p.remainingPct, status: p.status, resetTime: p.resetTime } : null);
          const rows = [];
          if (p.weekly) rows.push(renderBucketRow('每周配额限制', p.weekly));
          if (fiveHour) rows.push(renderBucketRow('5 小时配额限制', fiveHour));
          return `<div class="group">
            <div class="group-head">${isCur ? '<span class="cur-dot"></span>' : ''}<span class="group-name">${esc(p.name)}</span></div>
            ${rows.join('')}
          </div>`;
        })
        .join('');
    }

    function openPopover(inst, { pin = false } = {}) {
      clearTimeout(state.hoverTimer);
      clearTimeout(state.closeTimer);
      clearTimeout(state.hideTimer);
      if (state.destroyed || !inst || !inst.host?.isConnected) return;
      state.activeAnchor = inst;
      state.popoverPinned = Boolean(pin);
      state.popoverOpen = true;
      state.theme = detectTheme();
      try {
        window.dispatchEvent(new CustomEvent(POPOVER_OPEN_EVENT, { detail: { source: 'quota' } }));
      } catch {}
      const root = ensurePopover();
      if (!root) return;
      state.popoverHost.dataset.theme = state.theme;
      renderPopoverContent();
      const card = root.getElementById('kq-card');
      if (card) {
        card.hidden = false;
        positionPopover(inst.btn);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (state.popoverOpen && !state.destroyed) card.classList.add('open');
          });
        } else {
          card.classList.add('open');
        }
      }
      inst.btn.setAttribute('aria-expanded', 'true');
      void fetchQuota({ force: shouldRefetchForExpiry(state.quota, Date.now()) || Date.now() - state.fetchedAt > 30_000 });
    }

    function closePopover() {
      clearTimeout(state.hoverTimer);
      clearTimeout(state.closeTimer);
      clearTimeout(state.hideTimer);
      state.popoverOpen = false;
      state.popoverPinned = false;
      const card = state.popoverRoot?.getElementById('kq-card');
      if (card) {
        card.classList.remove('open');
        if (prefersReducedMotion()) {
          card.hidden = true;
        } else {
          state.hideTimer = setTimeout(() => {
            if (!state.popoverOpen) card.hidden = true;
          }, 150);
        }
      }
      if (state.activeAnchor?.btn) {
        state.activeAnchor.btn.setAttribute('aria-expanded', 'false');
      }
      state.activeAnchor = null;
    }

    function scheduleClosePopover(delayMs = 180) {
      clearTimeout(state.closeTimer);
      state.closeTimer = setTimeout(() => {
        if (!state.popoverPinned) closePopover();
      }, delayMs);
    }

    function fitBadgeCompact(inst) {
      if (!inst || !inst.host || !inst.host.isConnected) return;
      const tb = inst.toolbar;
      const w = tb ? tb.clientWidth || 0 : 0;
      if (w > 0 && w < 250) {
        inst.host.dataset.compact = 'hidden';
      } else if (w > 0 && w < 430) {
        inst.host.dataset.compact = 'brief';
      } else {
        delete inst.host.dataset.compact;
      }
    }

    function attachModelObserver(inst, composerBox) {
      const nextBtn = findModelTriggerButton(composerBox);
      if (inst.modelBtn === nextBtn && inst.modelMo) return;
      if (inst.modelMo) {
        try { inst.modelMo.disconnect(); } catch {}
        inst.modelMo = null;
      }
      inst.modelBtn = nextBtn;
      if (nextBtn && typeof MutationObserver === 'function') {
        inst.modelMo = new MutationObserver(() => {
          if (state.destroyed) return;
          renderBadgeInstance(inst);
          if (state.popoverOpen && state.activeAnchor === inst) renderPopoverContent();
        });
        inst.modelMo.observe(nextBtn, { childList: true, subtree: true, characterData: true });
      }
    }

    function disposeInstance(inst) {
      if (!inst) return;
      if (state.activeAnchor === inst) {
        closePopover();
      }
      try { if (inst.ro) inst.ro.disconnect(); } catch {}
      try { if (inst.modelMo) inst.modelMo.disconnect(); } catch {}
      try { inst.host.remove(); } catch {}
    }

    function createBadgeInstance(composerBox, toolbar) {
      const host = document.createElement('div');
      host.setAttribute(BADGE_HOST_ATTR, '1');
      const rt = getRuntime();
      if (rt?.markOwnHost) rt.markOwnHost(host);
      else {
        host.setAttribute('data-kupa-own', '1');
        host.setAttribute(SKIP_LOC_ATTR, 'true');
      }
      host.dataset.theme = state.theme;
      host.dataset.hidden = 'true';

      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = BADGE_CSS;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill';
      btn.setAttribute('aria-label', '当前模型配额余量');
      btn.setAttribute('aria-expanded', 'false');

      // 5 小时配额：极简细线时钟图标 + 清晰主数值；每周配额：极简细线日历图标 + 柔和次数值
      const h5WrapEl = document.createElement('span');
      h5WrapEl.className = 'h5-wrap';
      const h5IconWrap = document.createElement('span');
      h5IconWrap.style.cssText = 'display:inline-flex;align-items:center;';
      h5IconWrap.innerHTML = `<svg class="q-icon q-icon-5h" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M8 4.9V8l2.2 1.3"/></svg>`;
      const pct5hEl = document.createElement('span');
      pct5hEl.className = 'val pct-5h';
      pct5hEl.textContent = '--';
      h5WrapEl.appendChild(h5IconWrap);
      h5WrapEl.appendChild(pct5hEl);

      const wkWrapEl = document.createElement('span');
      wkWrapEl.className = 'wk-wrap';
      wkWrapEl.hidden = true;
      const wkIconWrap = document.createElement('span');
      wkIconWrap.style.cssText = 'display:inline-flex;align-items:center;';
      wkIconWrap.innerHTML = `<svg class="q-icon q-icon-wk" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.4" y="3.3" width="11.2" height="10.1" rx="2"/><path d="M5.4 1.9v2.2M10.6 1.9v2.2M2.6 6.6h10.8"/></svg>`;
      const pctWkEl = document.createElement('span');
      pctWkEl.className = 'val pct-wk';
      pctWkEl.textContent = '--';
      wkWrapEl.appendChild(wkIconWrap);
      wkWrapEl.appendChild(pctWkEl);

      btn.appendChild(h5WrapEl);
      btn.appendChild(wkWrapEl);

      root.appendChild(style);
      root.appendChild(btn);

      const inst = {
        host,
        root,
        btn,
        h5WrapEl,
        pct5hEl,
        wkWrapEl,
        pctWkEl,
        composerBox,
        toolbar,
        modelBtn: null,
        ro: null,
        modelMo: null,
      };

      if (typeof ResizeObserver === 'function' && toolbar) {
        inst.ro = new ResizeObserver(() => fitBadgeCompact(inst));
        inst.ro.observe(toolbar);
      }
      attachModelObserver(inst, composerBox);

      btn.addEventListener('pointerenter', () => {
        clearTimeout(state.closeTimer);
        if (state.popoverPinned) return;
        clearTimeout(state.hoverTimer);
        state.hoverTimer = setTimeout(() => {
          if (!state.popoverPinned && !state.destroyed && inst.host.isConnected) {
            openPopover(inst, { pin: false });
          }
        }, 160);
      });
      btn.addEventListener('pointerleave', () => {
        clearTimeout(state.hoverTimer);
        if (!state.popoverPinned) scheduleClosePopover(180);
      });
      btn.addEventListener('pointerdown', (e) => e.stopPropagation());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearTimeout(state.hoverTimer);
        if (state.popoverOpen && state.popoverPinned && state.activeAnchor === inst) {
          closePopover();
        } else {
          openPopover(inst, { pin: true });
        }
      });

      return inst;
    }

    function renderBadgeInstance(inst) {
      inst.host.dataset.theme = state.theme;
      const pools = Array.isArray(state.quota?.pools) ? state.quota.pools : [];
      if (pools.length === 0) {
        inst.host.dataset.hidden = 'true';
        return;
      }
      const modelInfo = detectActiveModel(inst.composerBox);
      const pool = pickPoolForModel(pools, modelInfo);
      if (!pool) {
        inst.host.dataset.hidden = 'true';
        return;
      }
      const hasExplicitBuckets = Boolean(pool.fiveHour || pool.weekly);
      const fiveHour = pool.fiveHour || (!hasExplicitBuckets ? { remainingPct: pool.remainingPct, status: pool.status, resetTime: pool.resetTime } : null);
      const weekly = pool.weekly || null;
      if (!fiveHour && !weekly) {
        inst.host.dataset.hidden = 'true';
        return;
      }

      const st5h = fiveHour ? getBucketStatus(fiveHour) : 'ok';
      const stWk = weekly ? getBucketStatus(weekly) : 'ok';
      const worst = getWorstStatus(st5h, stWk);

      inst.host.dataset.hidden = 'false';
      inst.host.dataset.level = worst;
      inst.host.dataset.has5h = fiveHour ? 'true' : 'false';

      const titleParts = [];
      if (fiveHour && inst.pct5hEl) {
        const pct5h = Math.max(0, Math.min(100, Number(fiveHour.remainingPct ?? 0)));
        if (inst.h5WrapEl) inst.h5WrapEl.hidden = false;
        inst.pct5hEl.hidden = false;
        inst.pct5hEl.textContent = `${pct5h}%`;
        inst.pct5hEl.dataset.status = st5h;
        const reset5h = fiveHour.resetTime ? formatCountdown(fiveHour.resetTime) : '';
        titleParts.push(`${pool.name} · 5 小时剩余 ${pct5h}%${reset5h ? `（${reset5h}）` : ''}`);
      } else if (inst.pct5hEl) {
        if (inst.h5WrapEl) inst.h5WrapEl.hidden = true;
        inst.pct5hEl.hidden = true;
      }

      if (weekly && inst.wkWrapEl && inst.pctWkEl) {
        const pctWk = Math.max(0, Math.min(100, Number(weekly.remainingPct ?? 0)));
        inst.wkWrapEl.hidden = false;
        inst.pctWkEl.textContent = `${pctWk}%`;
        inst.pctWkEl.dataset.status = stWk;
        const resetWk = weekly.resetTime ? formatCountdown(weekly.resetTime) : '';
        titleParts.push(`${fiveHour ? '' : `${pool.name} · `}每周剩余 ${pctWk}%${resetWk ? `（${resetWk}）` : ''}`);
      } else if (inst.wkWrapEl) {
        inst.wkWrapEl.hidden = true;
      }

      inst.btn.title = titleParts.join(' | ');
      fitBadgeCompact(inst);
    }

    function renderAllBadges() {
      state.theme = detectTheme();
      if (state.popoverHost) state.popoverHost.dataset.theme = state.theme;
      for (const [key, inst] of state.instances.entries()) {
        if (!inst.host.isConnected || (inst.composerBox && !inst.composerBox.isConnected)) {
          disposeInstance(inst);
          state.instances.delete(key);
          continue;
        }
        renderBadgeInstance(inst);
      }
    }

    function findComposerBox(el) {
      const tagged = el?.closest?.('[data-testid="agent-input-box"]');
      if (tagged) return tagged;
      let cur = el?.parentElement;
      for (let i = 0; i < 6 && cur; i++) {
        if (cur.querySelector('[contenteditable="true"], textarea, [data-lexical-editor="true"]')) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return el?.parentElement?.parentElement || el?.parentElement || null;
    }

    function findToolbar(parent) {
      return parent?.closest?.('.agy-composer-footer, [data-agent-composer-root]') || parent?.parentElement || parent;
    }

    function scanAndMount() {
      if (!isBadgeEnabled() || state.destroyed) return;
      state.theme = detectTheme();

      // 按输入框去重，保证每个输入框仅挂载 1 枚徽标（优先紧贴上下文圆环左侧，否则贴权限按钮左侧）
      const anchorsByComposer = new Map();

      const rings = document.querySelectorAll('[data-ag-ctx-role="ring"]');
      for (const ring of rings) {
        if (!ring.parentElement || !ring.isConnected) continue;
        const composerBox = findComposerBox(ring.parentElement);
        const key = composerBox || ring.parentElement;
        if (!anchorsByComposer.has(key)) {
          anchorsByComposer.set(key, { key, composerBox, parent: ring.parentElement, beforeNode: ring, afterNode: null });
        }
      }
      const permBtns = document.querySelectorAll('[data-testid="permissions-selector-trigger"]');
      for (const pb of permBtns) {
        if (!pb.parentElement || !pb.isConnected) continue;
        const composerBox = findComposerBox(pb.parentElement);
        const key = composerBox || pb.parentElement;
        if (!anchorsByComposer.has(key)) {
          anchorsByComposer.set(key, { key, composerBox, parent: pb.parentElement, beforeNode: pb, afterNode: null });
        }
      }

      for (const { key, composerBox, parent, beforeNode, afterNode } of anchorsByComposer.values()) {
        const toolbar = findToolbar(parent);
        let inst = state.instances.get(key);
        if (!inst) {
          inst = createBadgeInstance(composerBox, toolbar);
          state.instances.set(key, inst);
        } else {
          inst.composerBox = composerBox;
          attachModelObserver(inst, composerBox);
          if (inst.toolbar !== toolbar) {
            inst.toolbar = toolbar;
            if (inst.ro) inst.ro.disconnect();
            if (typeof ResizeObserver === 'function' && toolbar) {
              inst.ro = new ResizeObserver(() => fitBadgeCompact(inst));
              inst.ro.observe(toolbar);
            }
          }
        }
        if (beforeNode) {
          if (inst.host.parentElement !== parent || inst.host.nextElementSibling !== beforeNode) {
            parent.insertBefore(inst.host, beforeNode);
          }
        } else if (afterNode) {
          if (inst.host.parentElement !== parent || inst.host.previousElementSibling !== afterNode) {
            parent.insertBefore(inst.host, afterNode.nextSibling);
          }
        }
        renderBadgeInstance(inst);
      }

      for (const [key, inst] of state.instances.entries()) {
        if (!anchorsByComposer.has(key)) {
          disposeInstance(inst);
          state.instances.delete(key);
        }
      }
    }

    const onDocPointerDown = (e) => {
      if (!state.popoverOpen) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      if (state.popoverHost && path.includes(state.popoverHost)) return;
      if (state.activeAnchor?.host && path.includes(state.activeAnchor.host)) return;
      closePopover();
    };
    const onDocKeydown = (e) => {
      if (e.key === 'Escape' && state.popoverOpen) closePopover();
    };
    const onOtherPopoverOpen = (e) => {
      if (e?.detail?.source && e.detail.source !== 'quota') {
        clearTimeout(state.hoverTimer);
        if (state.popoverOpen) closePopover();
      }
    };
    const onVisOrFocus = () => {
      if (!document.hidden) void fetchQuota({ force: shouldRefetchForExpiry(state.quota, Date.now()) });
    };
    const onWinResize = () => {
      for (const inst of state.instances.values()) fitBadgeCompact(inst);
      if (state.popoverOpen && state.activeAnchor?.btn) positionPopover(state.activeAnchor.btn);
    };

    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeydown, true);
    document.addEventListener('visibilitychange', onVisOrFocus);
    window.addEventListener('focus', onVisOrFocus);
    window.addEventListener('resize', onWinResize);
    window.addEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);

    // 仅监听结构性增删（绝不整页监听 characterData，零流式回复开销；模型切换由专用 modelMo 精准捕获）
    function hasNewComposerNodes(records) {
      for (const r of records) {
        if (!r || r.type !== 'childList' || !r.addedNodes || r.addedNodes.length === 0) continue;
        for (const n of r.addedNodes) {
          if (!n || n.nodeType !== 1) continue;
          if (
            n.matches?.('[data-testid="agent-input-box"], [data-testid="permissions-selector-trigger"], [data-ag-ctx-role="ring"], [data-testid="conversation-view"]') ||
            n.querySelector?.('[data-testid="agent-input-box"], [data-testid="permissions-selector-trigger"], [data-ag-ctx-role="ring"]')
          ) {
            return true;
          }
        }
      }
      return false;
    }

    state.observer = new MutationObserver((records) => {
      if (state.destroyed) return;
      const ignoreAll =
        Array.isArray(records) &&
        records.length > 0 &&
        records.every((r) => {
          const el = r?.target?.nodeType === 1 ? r.target : r?.target?.parentElement;
          if (!el || !el.closest) return false;
          if (el.closest(`[${BADGE_HOST_ATTR}], #${POPOVER_HOST_ID}, [data-kupa-own="1"], [data-kupa-prompt-ghost="1"]`)) return true;
          if (
            el.closest(
              '[data-testid="agent-response"], [data-step-list="true"], [contenteditable="true"], [data-lexical-editor="true"], pre, code, .monaco-editor, [role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal]'
            )
          ) {
            return true;
          }
          return false;
        });
      if (ignoreAll) return;
      // 切换对话新挂载输入栏时在首帧 Paint 前同步挂入配额微标，消除 240ms 后突然挤入造成的底栏按钮二次移位
      if (hasNewComposerNodes(records)) {
        if (state.scanTimer) {
          clearTimeout(state.scanTimer);
          state.scanTimer = null;
        }
        scanAndMount();
        return;
      }
      if (state.scanTimer) return;
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        scanAndMount();
      }, 240);
    });

    function attachObserverWhenReady() {
      if (state.destroyed || state.observerAttached) return;
      const rootTarget = document.body || document.documentElement;
      if (rootTarget) {
        state.observerAttached = true;
        state.observer.observe(rootTarget, { childList: true, subtree: true, characterData: false });
        scanAndMount();
        return;
      }
      state.rootWaitTimer = setTimeout(() => {
        state.rootWaitTimer = null;
        attachObserverWhenReady();
      }, 25);
    }

    const onDomReady = () => {
      if (state.destroyed) return;
      attachObserverWhenReady();
      scanAndMount();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    }
    attachObserverWhenReady();

    state.pollTimer = setInterval(() => {
      if (!document.hidden) {
        attachObserverWhenReady();
        void fetchQuota();
      }
    }, POLL_MS);
    state.tickTimer = setInterval(() => {
      if (document.hidden) return;
      if (shouldRefetchForExpiry(state.quota, Date.now())) {
        void fetchQuota({ force: true });
      } else {
        renderAllBadges();
        if (state.popoverOpen) renderPopoverContent();
      }
    }, TICK_MS);

    void fetchQuota({ force: true });

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      closePopover();
      if (state.scanTimer) { clearTimeout(state.scanTimer); state.scanTimer = null; }
      if (state.rootWaitTimer) { clearTimeout(state.rootWaitTimer); state.rootWaitTimer = null; }
      if (state.hideTimer) { clearTimeout(state.hideTimer); state.hideTimer = null; }
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
      if (state.observer) { state.observer.disconnect(); state.observer = null; }
      if (state.unsubFeatures) {
        try { state.unsubFeatures(); } catch {}
        state.unsubFeatures = null;
      }
      document.removeEventListener('DOMContentLoaded', onDomReady);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('keydown', onDocKeydown, true);
      document.removeEventListener('visibilitychange', onVisOrFocus);
      window.removeEventListener('focus', onVisOrFocus);
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);
      for (const inst of state.instances.values()) {
        disposeInstance(inst);
      }
      state.instances.clear();
      if (state.popoverHost) {
        try { state.popoverHost.remove(); } catch {}
        state.popoverHost = null;
        state.popoverRoot = null;
      }
      window.__agQuotaBadgeInstalled = false;
      delete window.__agQuotaBadgeDestroy;
    }

    window.__agQuotaBadgeDestroy = destroy;
    if (typeof window.__kupaOnFeaturesChange === 'function') {
      state.unsubFeatures = window.__kupaOnFeaturesChange((features) => {
        if (features && features.quotaBadge === false) {
          destroy();
        }
      });
    }
  } catch {
    // 绝不影响宿主渲染
  }
})();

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
    if (document.getElementById('card-desktop-mount')) return;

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
      fetchPhase: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
      fetchError: '',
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
      fitRaf: null,
      resizeRaf: null,
      pendingFitSet: new Set(),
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
          if (t && t.length <= 64 && /gemini|claude|opus|sonnet|gpt|openai|orchestrator|编排器|\b(?:helium|neon|carbon|hydrogen|argon|o[134])\b/i.test(t)) {
            return b;
          }
        }
      } catch {}
      return null;
    }

    function detectActiveModel(composerBox, cachedBtn = null) {
      if (!composerBox) return { family: 'unknown', isFlash: false, raw: '' };
      try {
        const btn = cachedBtn && cachedBtn.isConnected ? cachedBtn : findModelTriggerButton(composerBox);
        const t = String(btn?.textContent || '').trim();
        if (t) {
          const isFlash = /flash/i.test(t);
          if (/claude|opus|sonnet/i.test(t)) return { family: 'claude', isFlash: false, raw: t };
          if (/gpt|openai|\bo[134]\b/i.test(t)) return { family: 'gpt', isFlash: false, raw: t };
          if (/gemini|orchestrator|编排器|\b(?:helium|neon|carbon|hydrogen|argon)\b/i.test(t)) return { family: 'gemini', isFlash, raw: t };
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
      state.fetchPhase = 'loading';
      state.fetchError = '';
      const setRefreshBusy = (busy) => {
        const rb = state.popoverRoot?.getElementById('kq-refresh-btn');
        if (!rb) return;
        rb.classList.toggle('spinning', Boolean(busy));
        rb.setAttribute('aria-busy', busy ? 'true' : 'false');
      };
      setRefreshBusy(true);
      const startedAt = Date.now();
      if (state.popoverOpen && (!state.quota || !Array.isArray(state.quota.pools) || state.quota.pools.length === 0)) {
        renderPopoverContent();
      }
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
            state.fetchPhase = 'ready';
            state.fetchError = '';
            const nextSig = getExpiredSig(state.quota, doneNow);
            state.expiredRetrySig = nextSig;
            state.expiredRetryAt = nextSig ? doneNow : 0;
            renderAllBadges();
            if (state.popoverOpen) renderPopoverContent();
          } else if (!state.destroyed) {
            state.fetchPhase = 'error';
            state.fetchError =
              getRuntime()?.formatUserError?.(res?.error, '读取本地配额失败，请稍后重试') ||
              res?.error ||
              '读取本地配额失败';
            if (state.popoverOpen) renderPopoverContent();
          }
        } catch (err) {
          if (!state.destroyed) {
            state.fetchPhase = 'error';
            state.fetchError = getRuntime()?.formatUserError?.(err, '读取本地配额失败，请稍后重试') || '读取本地配额失败';
            if (state.popoverOpen) renderPopoverContent();
          }
        } finally {
          state.inFlight = null;
          const elapsed = Date.now() - startedAt;
          if (!prefersReducedMotion() && force && elapsed < 260) {
            setTimeout(() => { if (!state.destroyed && !state.inFlight) setRefreshBusy(false); }, 260 - elapsed);
          } else {
            setRefreshBusy(false);
          }
        }
        return state.quota;
      })();
      return state.inFlight;
    }

    const KUPA_SHARED_CSS = `${getRuntime()?.ui?.SHADOW_TOKENS_CSS || ''}${getRuntime()?.ui?.A11Y_PREFS_CSS || ''}`;

    const BADGE_CSS = `${KUPA_SHARED_CSS}
      :host {
        --kq-fg: var(--kupa-fg, var(--foreground, #f5f5f7));
        --kq-fg-2: var(--kupa-fg-2, var(--secondary-foreground, #c7c9d1));
        --kq-muted: var(--kupa-muted, var(--muted-foreground, #989aa4));
        --kq-hover: var(--kupa-hover, rgba(255, 255, 255, 0.08));
        --kq-active: var(--kupa-press, rgba(255, 255, 255, 0.13));
        display: inline-flex;
        align-items: center;
        flex: 0 0 auto;
        min-width: 0;
        margin-right: 0;
        position: relative;
        font-family: var(--kupa-font, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
      }
      :host([data-hidden="true"]),
      :host([data-compact="hidden"]) { display: none !important; }
      :host([data-compact="brief"][data-has-5h="true"]) .wk-wrap { display: none; }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        height: 28px;
        padding: 0 6px;
        border: 0;
        border-radius: 9999px;
        background: transparent;
        color: var(--kq-fg-2);
        font: inherit;
        font-size: 12px;
        font-weight: 400;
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
        outline: 2px solid var(--kupa-primary, #2997ff);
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
        transition: color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)), opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .pill:hover .q-icon,
      .pill[aria-expanded="true"] .q-icon {
        opacity: 1;
      }
      .val {
        color: inherit;
        transition: color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .val[hidden] { display: none; }
      .pct-5h,
      .pct-wk {
        color: inherit;
        font-size: 12px;
        font-weight: 400;
      }
      @media (prefers-reduced-motion: reduce) {
        .pill, .q-icon, .val { transition-duration: 0.01ms !important; }
        .pill:active { transform: none !important; }
      }
    `;

    const POPOVER_CSS = `${KUPA_SHARED_CSS}
      :host {
        --kp-bg: var(--kupa-glass, var(--card, #16181e));
        --kp-fg: var(--kupa-fg, var(--foreground, #f5f5f7));
        --kp-fg-2: var(--kupa-fg-2, var(--secondary-foreground, #c7c9d1));
        --kp-muted: var(--kupa-muted, var(--muted-foreground, #989aa4));
        --kp-border: var(--kupa-border, rgba(255, 255, 255, 0.11));
        --kp-divider: var(--kupa-divider, rgba(255, 255, 255, 0.08));
        --kp-highlight: var(--kupa-highlight, rgba(255, 255, 255, 0.08));
        --kp-hover: var(--kupa-hover, rgba(255, 255, 255, 0.08));
        --kp-track: rgba(255, 255, 255, 0.12);
        --kp-ok: var(--kupa-ok, var(--success, #5cc971));
        --kp-warn: var(--kupa-warn, var(--warning, #f0b429));
        --kp-crit: var(--kupa-err, var(--error, #ff5e57));
        --kp-shadow: var(--kupa-shadow, 0 12px 32px rgba(0, 0, 0, 0.44), 0 2px 6px rgba(0, 0, 0, 0.22));
        font-family: var(--kupa-font, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
      }
      :host([data-theme="light"]) {
        --kp-track: rgba(15, 23, 42, 0.10);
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
        backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
        -webkit-backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
        color: var(--kp-fg);
        opacity: 0;
        transform: translate3d(0, 4px, 0) scale(0.985);
        transform-origin: bottom right;
        pointer-events: none;
        transition:
          opacity var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1)),
          transform var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1));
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
          opacity var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)),
          transform var(--kupa-dur-enter, 190ms) var(--kupa-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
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
        font-size: 11px;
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
        width: 26px;
        height: 26px;
        padding: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--kp-muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition:
          background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
          transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .close-btn:hover { background: var(--kp-hover); color: var(--kp-fg); }
      .close-btn:active { transform: scale(0.92); }
      .close-btn.spinning svg { animation: kqSpin var(--kupa-dur-spin, 720ms) linear infinite; }
      @keyframes kqSpin { to { transform: rotate(360deg); } }
      @keyframes kqPulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
      .close-btn:focus-visible, .retry-btn:focus-visible { outline: 2px solid var(--kupa-primary, #2997ff); outline-offset: 2px; }
      .close-btn[hidden] { display: none; }
      .retry-btn {
        margin-top: 8px;
        padding: 3px 10px;
        border-radius: 6px;
        border: 1px solid var(--kp-border);
        background: transparent;
        color: var(--kp-fg);
        font: inherit;
        font-size: 11.5px;
        cursor: pointer;
      }
      .retry-btn:hover { background: var(--kp-hover); }
      .groups {
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        min-height: 0;
      }
      .groups::-webkit-scrollbar { width: 5px; }
      .groups::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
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
        transition: stroke-dashoffset var(--kupa-dur-data, 280ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)), stroke var(--kupa-dur-enter, 190ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
      }
      .ring-arc.warn { stroke: var(--kp-warn); }
      .ring-arc.critical { stroke: var(--kp-crit); }
      .empty {
        font-size: 12px;
        color: var(--kp-muted);
        padding: 4px 0;
      }
      @media (prefers-reduced-motion: reduce) {
        .card, .ring-arc, .close-btn { transition-duration: 0.01ms !important; }
        .card, .card[data-side="below"], .close-btn:active { transform: none !important; }
        .close-btn.spinning svg { animation: kqPulse 1.6s ease-in-out infinite !important; }
      }
      @media (forced-colors: active) {
        .card { border: 1px solid ButtonBorder; }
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
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.id = 'kq-refresh-btn';
      refreshBtn.className = 'close-btn';
      refreshBtn.setAttribute('aria-label', '刷新配额');
      refreshBtn.title = '立即刷新配额';
      refreshBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.8v2.6h-2.6"/></svg>`;
      refreshBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void fetchQuota({ force: true });
      });
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.id = 'kq-close-btn';
      closeBtn.className = 'close-btn';
      closeBtn.setAttribute('aria-label', '关闭配额详情');
      closeBtn.hidden = true;
      closeBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closePopover({ restoreFocus: true });
      });
      headRight.appendChild(planSpan);
      headRight.appendChild(refreshBtn);
      headRight.appendChild(closeBtn);
      head.appendChild(titleSpan);
      head.appendChild(headRight);

      const body = document.createElement('div');
      body.id = 'kq-body';
      body.className = 'groups';
      body.addEventListener('click', (e) => {
        const retryBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-kq-retry]') : null;
        if (retryBtn) {
          e.stopPropagation();
          void fetchQuota({ force: true });
        }
      });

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

    function renderBucketRow(rowKey, label, bucket) {
      if (!bucket) return '';
      const pct = Math.max(0, Math.min(100, Number(bucket.remainingPct ?? 0)));
      const statusCls = getBucketStatus(bucket);
      const reset = bucket.resetTime ? formatCountdown(bucket.resetTime) : '';
      return `<div class="bucket-row" data-kq-row="${esc(rowKey)}">
        <div class="bucket-left">
          <span class="bucket-label">${esc(label)}</span>
          <span class="bucket-reset"${reset ? '' : ' hidden'}>${esc(reset)}</span>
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
        if (state.fetchPhase === 'error') {
          bodyEl.innerHTML = `<div class="empty"><div>${esc(state.fetchError || '读取本地配额失败')}</div><button type="button" class="retry-btn" data-kq-retry="1">重新读取</button></div>`;
        } else if (state.fetchPhase === 'ready') {
          bodyEl.innerHTML = `<div class="empty"><div>当前账号暂无可展示的配额信息</div><button type="button" class="retry-btn" data-kq-retry="1">刷新</button></div>`;
        } else {
          bodyEl.innerHTML = `<div class="empty">正在读取本地配额…</div>`;
        }
        return;
      }

      const activeModel = state.activeAnchor
        ? detectActiveModel(state.activeAnchor.composerBox, state.activeAnchor.modelBtn)
        : { family: 'unknown', isFlash: false };
      const activePool = pickPoolForModel(pools, activeModel);

      const entries = pools.map((p, idx) => {
        const isCur = Boolean(activePool && p === activePool);
        const hasExplicitBuckets = Boolean(p.fiveHour || p.weekly);
        const fiveHour = p.fiveHour || (!hasExplicitBuckets ? { remainingPct: p.remainingPct, status: p.status, resetTime: p.resetTime } : null);
        const buckets = [];
        if (p.weekly) buckets.push({ key: `${p.id || idx}:wk`, label: '每周配额限制', bucket: p.weekly });
        if (fiveHour) buckets.push({ key: `${p.id || idx}:5h`, label: '5 小时配额限制', bucket: fiveHour });
        return { p, isCur, buckets };
      });
      const structSig = entries.map((e) => `${e.p.id || e.p.name}:${e.isCur ? 1 : 0}:${e.buckets.map((b) => b.key).join(',')}`).join('|');

      // 结构不变时就地修补 DOM 与 SVG stroke-dashoffset，复活进度环平滑过渡
      if (bodyEl.dataset.structSig === structSig) {
        for (const e of entries) {
          for (const b of e.buckets) {
            const rowEl = bodyEl.querySelector(`[data-kq-row="${CSS.escape ? CSS.escape(b.key) : b.key}"]`);
            if (!rowEl) continue;
            const pct = Math.max(0, Math.min(100, Number(b.bucket.remainingPct ?? 0)));
            const statusCls = getBucketStatus(b.bucket);
            const reset = b.bucket.resetTime ? formatCountdown(b.bucket.resetTime) : '';
            const resetEl = rowEl.querySelector('.bucket-reset');
            if (resetEl) {
              resetEl.textContent = reset;
              resetEl.hidden = !reset;
            }
            const pctEl = rowEl.querySelector('.bucket-pct');
            if (pctEl) {
              pctEl.className = `bucket-pct ${statusCls}`;
              pctEl.textContent = `${pct}% 剩余`;
            }
            const arcEl = rowEl.querySelector('.ring-arc');
            if (arcEl) {
              arcEl.setAttribute('class', `ring-arc ${statusCls}`);
              const frac = Math.max(0, Math.min(1, pct / 100));
              arcEl.setAttribute('stroke-dashoffset', (RING_C * (1 - frac)).toFixed(2));
            }
          }
        }
        return;
      }

      bodyEl.dataset.structSig = structSig;
      bodyEl.innerHTML = entries
        .map((e) => {
          const rows = e.buckets.map((b) => renderBucketRow(b.key, b.label, b.bucket));
          return `<div class="group">
            <div class="group-head">${e.isCur ? '<span class="cur-dot"></span>' : ''}<span class="group-name">${esc(e.p.name)}</span></div>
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
        window.dispatchEvent(new CustomEvent(POPOVER_OPEN_EVENT, { detail: { source: 'quota', trigger: pin ? 'click' : 'hover' } }));
      } catch {}
      const root = ensurePopover();
      if (!root) return;
      state.popoverHost.dataset.theme = state.theme;
      renderPopoverContent();
      const card = root.getElementById('kq-card');
      if (card) {
        card.setAttribute('data-pinned', pin ? '1' : '0');
        card.hidden = false;
        positionPopover(inst.btn);
        getRuntime()?.motion?.flushLayout?.(card);
        if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
          card.classList.add('open');
        } else {
          requestAnimationFrame(() => {
            if (state.popoverOpen && !state.destroyed) card.classList.add('open');
          });
        }
      }
      inst.btn.setAttribute('aria-expanded', 'true');
      void fetchQuota({ force: shouldRefetchForExpiry(state.quota, Date.now()) || Date.now() - state.fetchedAt > 30_000 });
    }

    function closePopover({ restoreFocus = false, instant = false } = {}) {
      clearTimeout(state.hoverTimer);
      clearTimeout(state.closeTimer);
      clearTimeout(state.hideTimer);
      const prevBtn = restoreFocus ? state.activeAnchor?.btn : null;
      state.popoverOpen = false;
      state.popoverPinned = false;
      const card = state.popoverRoot?.getElementById('kq-card');
      if (card) {
        card.setAttribute('data-pinned', '0');
        card.classList.remove('open');
        if (instant || prefersReducedMotion()) {
          card.hidden = true;
        } else {
          state.hideTimer = setTimeout(() => {
            if (!state.popoverOpen) card.hidden = true;
          }, 185);
        }
      }
      if (state.activeAnchor?.btn) {
        state.activeAnchor.btn.setAttribute('aria-expanded', 'false');
      }
      state.activeAnchor = null;
      if (prevBtn && prevBtn.isConnected) {
        try {
          prevBtn.focus?.({ preventScroll: true });
        } catch {}
      }
    }

    function scheduleClosePopover(delayMs = 180) {
      clearTimeout(state.closeTimer);
      state.closeTimer = setTimeout(() => {
        if (!state.popoverPinned) closePopover();
      }, delayMs);
    }

    function setDataAttr(el, key, val) {
      if (!el) return;
      if (el.dataset[key] !== val) el.dataset[key] = val;
    }

    function applyBadgeCompact(inst, w) {
      if (!inst || !inst.host || !inst.host.isConnected) return;
      const nextMode = w > 0 && w < 250 ? 'hidden' : w > 0 && w < 430 ? 'brief' : '';
      if (inst._compactMode === nextMode) return;
      inst._compactMode = nextMode;
      if (nextMode) {
        inst.host.dataset.compact = nextMode;
      } else {
        delete inst.host.dataset.compact;
      }
    }

    function flushPendingFits() {
      state.fitRaf = null;
      if (state.destroyed || state.pendingFitSet.size === 0) {
        state.pendingFitSet.clear();
        return;
      }
      // 读写分离：批量读取全部待测工具栏 clientWidth 后再统一写入 dataset.compact，彻底消除 Layout Thrashing
      const batch = [];
      for (const inst of state.pendingFitSet) {
        if (!inst || !inst.host || !inst.host.isConnected) continue;
        const tb = inst.toolbar;
        const w = tb ? tb.clientWidth || 0 : 0;
        batch.push([inst, w]);
      }
      state.pendingFitSet.clear();
      for (const [inst, w] of batch) {
        if (w > 0) inst._lastToolbarWidth = w;
        applyBadgeCompact(inst, w);
      }
    }

    function scheduleFitCompact(inst) {
      if (!inst || state.destroyed || !inst.host || !inst.host.isConnected) return;
      state.pendingFitSet.add(inst);
      if (typeof requestAnimationFrame === 'function') {
        if (state.fitRaf === null) {
          state.fitRaf = requestAnimationFrame(flushPendingFits);
        }
      }
    }

    function fitBadgeCompact(inst, knownWidth) {
      if (!inst || !inst.host || !inst.host.isConnected) return;
      if (typeof knownWidth === 'number' && knownWidth > 0) {
        inst._lastToolbarWidth = knownWidth;
        applyBadgeCompact(inst, knownWidth);
        return;
      }
      if (inst._lastToolbarWidth > 0) {
        applyBadgeCompact(inst, inst._lastToolbarWidth);
        return;
      }
      scheduleFitCompact(inst);
      if (typeof requestAnimationFrame !== 'function') {
        flushPendingFits();
      }
    }

    function observeToolbarWidth(inst, toolbar) {
      if (typeof ResizeObserver !== 'function' || !toolbar) return null;
      const ro = new ResizeObserver((entries) => {
        if (state.destroyed) return;
        const entry = entries && entries[0];
        const w = entry?.contentRect?.width ?? entry?.borderBoxSize?.[0]?.inlineSize ?? 0;
        if (w > 0) {
          inst._lastToolbarWidth = w;
          applyBadgeCompact(inst, w);
        } else {
          scheduleFitCompact(inst);
        }
      });
      ro.observe(toolbar);
      return ro;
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
      state.pendingFitSet.delete(inst);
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
        _compactMode: '',
        _lastToolbarWidth: 0,
        _renderSig: '',
      };

      inst.ro = observeToolbarWidth(inst, toolbar);
      attachModelObserver(inst, composerBox);

      btn.addEventListener('pointerenter', () => {
        clearTimeout(state.closeTimer);
        if (state.popoverPinned) return;
        if (getRuntime()?.isAnyKupaOverlayOpen?.({ pinnedOnly: true })) return;
        clearTimeout(state.hoverTimer);
        state.hoverTimer = setTimeout(() => {
          if (
            !state.popoverPinned &&
            !state.destroyed &&
            inst.host.isConnected &&
            !getRuntime()?.isAnyKupaOverlayOpen?.({ pinnedOnly: true })
          ) {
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

    function renderBadgeInstance(inst, { skipFit = false } = {}) {
      setDataAttr(inst.host, 'theme', state.theme);
      const pools = Array.isArray(state.quota?.pools) ? state.quota.pools : [];
      if (pools.length === 0) {
        if (inst._renderSig !== `empty:${state.theme}`) {
          inst._renderSig = `empty:${state.theme}`;
          setDataAttr(inst.host, 'hidden', 'true');
        }
        return;
      }
      const modelInfo = detectActiveModel(inst.composerBox, inst.modelBtn);
      const pool = pickPoolForModel(pools, modelInfo);
      if (!pool) {
        const sig = `nopool:${state.theme}:${modelInfo.raw}`;
        if (inst._renderSig !== sig) {
          inst._renderSig = sig;
          setDataAttr(inst.host, 'hidden', 'true');
        }
        return;
      }
      const hasExplicitBuckets = Boolean(pool.fiveHour || pool.weekly);
      const fiveHour = pool.fiveHour || (!hasExplicitBuckets ? { remainingPct: pool.remainingPct, status: pool.status, resetTime: pool.resetTime } : null);
      const weekly = pool.weekly || null;
      if (!fiveHour && !weekly) {
        const sig = `nobucket:${state.theme}:${pool.id || pool.name}`;
        if (inst._renderSig !== sig) {
          inst._renderSig = sig;
          setDataAttr(inst.host, 'hidden', 'true');
        }
        return;
      }

      const st5h = fiveHour ? getBucketStatus(fiveHour) : 'ok';
      const stWk = weekly ? getBucketStatus(weekly) : 'ok';
      const worst = getWorstStatus(st5h, stWk);
      const pct5h = fiveHour ? Math.max(0, Math.min(100, Number(fiveHour.remainingPct ?? 0))) : -1;
      const pctWk = weekly ? Math.max(0, Math.min(100, Number(weekly.remainingPct ?? 0))) : -1;
      const reset5h = fiveHour && fiveHour.resetTime ? formatCountdown(fiveHour.resetTime) : '';
      const resetWk = weekly && weekly.resetTime ? formatCountdown(weekly.resetTime) : '';
      const titleParts = [];
      if (fiveHour) {
        titleParts.push(`${pool.name} · 5 小时剩余 ${pct5h}%${reset5h ? `（${reset5h}）` : ''}`);
      }
      if (weekly) {
        titleParts.push(`${fiveHour ? '' : `${pool.name} · `}每周剩余 ${pctWk}%${resetWk ? `（${resetWk}）` : ''}`);
      }
      const nextTitle = titleParts.join(' | ');
      const nextSig = `${state.theme}|${worst}|${pct5h}:${st5h}|${pctWk}:${stWk}|${nextTitle}`;
      if (inst._renderSig !== nextSig) {
        inst._renderSig = nextSig;
        setDataAttr(inst.host, 'hidden', 'false');
        setDataAttr(inst.host, 'level', worst);
        setDataAttr(inst.host, 'has5h', fiveHour ? 'true' : 'false');

        if (fiveHour && inst.pct5hEl) {
          if (inst.h5WrapEl && inst.h5WrapEl.hidden) inst.h5WrapEl.hidden = false;
          if (inst.pct5hEl.hidden) inst.pct5hEl.hidden = false;
          const t5 = `${pct5h}%`;
          if (inst.pct5hEl.textContent !== t5) inst.pct5hEl.textContent = t5;
          setDataAttr(inst.pct5hEl, 'status', st5h);
        } else if (inst.pct5hEl) {
          if (inst.h5WrapEl && !inst.h5WrapEl.hidden) inst.h5WrapEl.hidden = true;
          if (!inst.pct5hEl.hidden) inst.pct5hEl.hidden = true;
        }

        if (weekly && inst.wkWrapEl && inst.pctWkEl) {
          if (inst.wkWrapEl.hidden) inst.wkWrapEl.hidden = false;
          const tw = `${pctWk}%`;
          if (inst.pctWkEl.textContent !== tw) inst.pctWkEl.textContent = tw;
          setDataAttr(inst.pctWkEl, 'status', stWk);
        } else if (inst.wkWrapEl && !inst.wkWrapEl.hidden) {
          inst.wkWrapEl.hidden = true;
        }

        if (inst.btn.title !== nextTitle) inst.btn.title = nextTitle;
      }

      if (!skipFit) {
        fitBadgeCompact(inst);
      }
    }

    function renderAllBadges() {
      state.theme = detectTheme();
      if (state.popoverHost) setDataAttr(state.popoverHost, 'theme', state.theme);
      const rendered = [];
      for (const [key, inst] of state.instances.entries()) {
        if (!inst.host.isConnected || (inst.composerBox && !inst.composerBox.isConnected)) {
          disposeInstance(inst);
          state.instances.delete(key);
          continue;
        }
        renderBadgeInstance(inst, { skipFit: true });
        rendered.push(inst);
      }
      for (const inst of rendered) {
        if (inst._lastToolbarWidth > 0) applyBadgeCompact(inst, inst._lastToolbarWidth);
        else scheduleFitCompact(inst);
      }
      if (typeof requestAnimationFrame !== 'function' && state.pendingFitSet.size > 0) {
        flushPendingFits();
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

      // 单次整页查询并按输入框去重，保证每个输入框仅挂载 1 枚徽标（优先紧贴上下文圆环左侧，否则贴权限按钮左侧）
      const anchorsByComposer = new Map();
      const candidates = document.querySelectorAll('[data-ag-ctx-role="ring"], [data-testid="permissions-selector-trigger"]');
      for (const el of candidates) {
        if (!el || !el.parentElement || !el.isConnected) continue;
        const isRing = el.getAttribute?.('data-ag-ctx-role') === 'ring';
        const composerBox = findComposerBox(el.parentElement);
        const key = composerBox || el.parentElement;
        const existing = anchorsByComposer.get(key);
        if (!existing || (isRing && !existing.isRing)) {
          anchorsByComposer.set(key, { key, isRing, composerBox, parent: el.parentElement, beforeNode: el, afterNode: null });
        }
      }

      const activeInsts = [];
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
            inst._lastToolbarWidth = 0;
            if (inst.ro) inst.ro.disconnect();
            inst.ro = observeToolbarWidth(inst, toolbar);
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
        renderBadgeInstance(inst, { skipFit: true });
        activeInsts.push(inst);
      }

      for (const [key, inst] of state.instances.entries()) {
        if (!anchorsByComposer.has(key)) {
          disposeInstance(inst);
          state.instances.delete(key);
        }
      }

      // 读写分离：写完所有实例后再批量检查紧凑态（已有 ResizeObserver 宽度零回流；未测过的合批测量）
      for (const inst of activeInsts) {
        if (inst._lastToolbarWidth > 0) applyBadgeCompact(inst, inst._lastToolbarWidth);
        else scheduleFitCompact(inst);
      }
      if (typeof requestAnimationFrame !== 'function' && state.pendingFitSet.size > 0) {
        flushPendingFits();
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
      if (e.key === 'Escape' && state.popoverOpen) {
        e.preventDefault?.();
        e.stopPropagation?.();
        closePopover({ restoreFocus: true });
      }
    };
    const onOtherPopoverOpen = (e) => {
      if (e?.detail?.source && e.detail.source !== 'quota') {
        if (e.detail.trigger === 'hover' && state.popoverPinned) return;
        clearTimeout(state.hoverTimer);
        if (state.popoverOpen) closePopover({ instant: true });
      }
    };
    const onWinBlur = () => {
      clearTimeout(state.hoverTimer);
      if (state.popoverOpen && !state.popoverPinned) closePopover();
    };
    const onVisOrFocus = () => {
      if (!document.hidden) void fetchQuota({ force: shouldRefetchForExpiry(state.quota, Date.now()) });
    };
    const runWinResize = () => {
      state.resizeRaf = null;
      if (state.destroyed) return;
      for (const inst of state.instances.values()) {
        if (!inst.ro) scheduleFitCompact(inst);
      }
      if (typeof requestAnimationFrame !== 'function' && state.pendingFitSet.size > 0) {
        flushPendingFits();
      }
      if (state.popoverOpen && state.activeAnchor?.btn) positionPopover(state.activeAnchor.btn);
    };
    const onWinResize = () => {
      if (state.destroyed) return;
      if (typeof requestAnimationFrame === 'function') {
        if (state.resizeRaf === null) {
          state.resizeRaf = requestAnimationFrame(runWinResize);
        }
      } else {
        runWinResize();
      }
    };

    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeydown, true);
    document.addEventListener('visibilitychange', onVisOrFocus);
    window.addEventListener('focus', onVisOrFocus);
    window.addEventListener('blur', onWinBlur);
    window.addEventListener('resize', onWinResize);
    window.addEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);

    const OWN_IGNORE_SEL = `[${BADGE_HOST_ATTR}], #${POPOVER_HOST_ID}, [data-kupa-own="1"], [data-kupa-prompt-ghost="1"]`;
    const NOISE_IGNORE_SEL =
      '[data-testid="agent-response"], [data-step-list="true"], [contenteditable="true"], [data-lexical-editor="true"], pre, code, .monaco-editor, [role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal]';
    const COMPOSER_DIRECT_SEL =
      '[data-testid="agent-input-box"], [data-testid="permissions-selector-trigger"], [data-ag-ctx-role="ring"], [data-testid="conversation-view"]';
    const COMPOSER_SUB_SEL =
      '[data-testid="agent-input-box"], [data-testid="permissions-selector-trigger"], [data-ag-ctx-role="ring"]';

    function isNoiseOrOwnNode(n) {
      if (!n || n.nodeType !== 1) return true;
      return Boolean(n.matches?.(OWN_IGNORE_SEL) || n.matches?.(NOISE_IGNORE_SEL));
    }

    function isIgnoredMutationTarget(r) {
      const el = r?.target?.nodeType === 1 ? r.target : r?.target?.parentElement;
      if (!el || !el.closest) return false;
      return Boolean(el.closest(OWN_IGNORE_SEL) || el.closest(NOISE_IGNORE_SEL));
    }

    // 仅监听结构性增删（绝不整页监听 characterData，零流式回复开销；模型切换由专用 modelMo 精准捕获）
    function inspectRelevantMutations(records) {
      let hasNonNoiseChange = false;
      let hasComposerMount = false;
      for (const r of records) {
        if (!r || r.type !== 'childList') {
          hasNonNoiseChange = true;
          continue;
        }
        const added = r.addedNodes;
        if (added && added.length > 0) {
          for (const n of added) {
            if (!n || n.nodeType !== 1) continue;
            // 剪枝：跳过追加的消息气泡/步骤列表/自有浮层，彻底杜绝在大消息子树上跑 querySelector DFS
            if (isNoiseOrOwnNode(n)) continue;
            hasNonNoiseChange = true;
            if (n.matches?.(COMPOSER_DIRECT_SEL) || n.querySelector?.(COMPOSER_SUB_SEL)) {
              hasComposerMount = true;
              return { hasNonNoiseChange: true, hasComposerMount: true };
            }
          }
        }
        const removed = r.removedNodes;
        if (!hasNonNoiseChange && removed && removed.length > 0) {
          for (const n of removed) {
            if (!n || n.nodeType !== 1) continue;
            if (!isNoiseOrOwnNode(n)) {
              hasNonNoiseChange = true;
              break;
            }
          }
        }
      }
      return { hasNonNoiseChange, hasComposerMount };
    }

    state.observer = new MutationObserver((records) => {
      if (state.destroyed) return;
      if (Array.isArray(records) && records.length > 0) {
        const relevant = [];
        for (const r of records) {
          if (!isIgnoredMutationTarget(r)) relevant.push(r);
        }
        if (relevant.length === 0) return;
        const { hasNonNoiseChange, hasComposerMount } = inspectRelevantMutations(relevant);
        if (!hasNonNoiseChange) return;
        // 切换对话新挂载输入栏时在首帧 Paint 前同步挂入配额微标，消除 240ms 后突然挤入造成的底栏按钮二次移位
        if (hasComposerMount) {
          if (state.scanTimer) {
            clearTimeout(state.scanTimer);
            state.scanTimer = null;
          }
          scanAndMount();
          return;
        }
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
      if (state.fitRaf !== null && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(state.fitRaf); } catch {}
      }
      state.fitRaf = null;
      if (state.resizeRaf !== null && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(state.resizeRaf); } catch {}
      }
      state.resizeRaf = null;
      state.pendingFitSet.clear();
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
      window.removeEventListener('blur', onWinBlur);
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
        } else if (!state.destroyed && !state.quota && !state.inFlight) {
          void fetchQuota({ force: true });
        }
      });
    }
  } catch {
    // 绝不影响宿主渲染
  }
})();

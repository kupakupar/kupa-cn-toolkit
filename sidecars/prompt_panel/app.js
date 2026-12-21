(() => {
  const PANEL_CTRL_VERSION = '2.9.1';
  if (
    typeof window !== 'undefined' &&
    window.__kupadeskPanelEmbedded &&
    typeof window.__kupadeskMountPanel === 'function' &&
    window.__kupadeskMountPanelVersion === PANEL_CTRL_VERSION
  ) {
    return;
  }

  const POLL_MS = 2500;
  const CONFIRM_ARM_MS = 350;
  const USAGE_FRESH_MS = 60_000;
  const BRAIN_SCAN_FRESH_MS = 8 * 60_000;
  const SPINNER_HTML = '<span class="btn-spinner" aria-hidden="true"></span>';

  function mountKupaDeskPanel(opts = {}) {
    const root = opts.root || document;
    const themeEl = opts.themeEl || document.documentElement;
    const embedded = Boolean(opts.embedded);
    const invokeFn = typeof opts.invoke === 'function' ? opts.invoke : null;
    const onStateUpdate = typeof opts.onStateUpdate === 'function' ? opts.onStateUpdate : null;
    const isVisibleFn = typeof opts.isVisible === 'function' ? opts.isVisible : () => !document.hidden;
    const getConversationIdFn = typeof opts.getConversationId === 'function' ? opts.getConversationId : null;

    const $ = (id) =>
      typeof root.getElementById === 'function'
        ? root.getElementById(id)
        : root.querySelector(`[id="${id}"]`);

    const TAB_ORDER = ['features', 'tools', 'maint'];

    const ui = {
      data: null,
      etag: '',
      activeTab: 'features', // 'features' | 'tools' | 'maint'
      lastTabDir: '', // '' | 'left' | 'right'（首屏无方向位移，避免与 .app.ready 叠加）
      activeMcpKpi: 'translate', // 'desktop' | 'translate' | 'usage' | 'sync'
      toastTimer: null,
      toastBumpTimer: null,
      toastShakeTimer: null,
      revealRafId: 0,
      confirmFocusRafId: 0,
      scrollFocusRafId: 0,
      cnNeedsReload: false,
      activeConfirm: '',
      confirmOpenerEl: null,
      confirmBrainToken: '',
      confirmArmTimer: null,
      confirmArmed: true,
      pendingTranslateConfirm: '', // '' | 'removeLocalMt' | 'clearCustomKey'
      pendingSyncConfirm: null, // { kind, snapshotId, label } | null
      releasePhase: 'idle', // 'idle' | 'checking' | 'applying'
      dismissedReleaseVersion: '',
      connFailStreak: 0,
      usageData: null,
      usageLoadedAt: 0,
      usageRefreshing: false,
      usageError: '',
      usageFailStreak: 0,
      usageNextRetryAt: 0,
      brainData: null,
      brainLoadedAt: 0,
      brainScanning: false,
      brainError: '',
      exportingMd: false,
      lastExportedFile: null,
      activeConversationId: '',
      selectedExportConvId: '',
      titlePhase: 'idle', // 'idle' | 'scanning' | 'translating' | 'justDone'
      titleProgressText: '',
      titleDoneTimer: null,
      openDrawer: '', // '' | 'translate' | 'titleEngine' | 'syncSnapshots'
      previewTranslateEngine: '', // '' | 'google' | 'local' | 'agy' | 'custom'
      previewLocalMtProfile: '', // '' | 'hymt3' | 'bergamot'
      previewSyncBackend: '', // '' | 'local' | 'gdrive'
      translateAgyModels: null,
      translateAgyLoadedAt: 0,
      translateAgyLoading: false,
      translateAgyError: '',
      customModels: [],
      translateOp: 'idle', // 'idle' | 'fetchingCustom' | 'savingCustom' | 'testingCustom' | 'testingAgy' | 'testingLocal' | 'removingLocal'
      localStartingDownload: false,
      localPollTimer: null,
      localPollFailStreak: 0,
      localStatusMsg: '',
      syncBusy: false,
      syncActiveOp: '',
      syncSnapshotsPhase: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
      syncSnapshotsError: '',
      syncSnapshots: [],
      syncDirHints: null,
      syncDirHintsLoaded: false,
      syncFormDirty: false,
      syncHydratedSig: '',
      syncStatusMsg: '',
      customFormDirty: false,
      customHydratedSig: '',
      customStatusMsg: '',
      agyStatusMsg: '',
      refreshing: false,
      busyAction: '',
      revealedOnce: false,
    };
    const pendingCnKeys = new Set();
    let toastHoverPaused = false;
    let toastHoldMs = 2600;

    const isConfirmOpen = (key) => ui.activeConfirm === key;
    const isMcpGlobal = Boolean(typeof document !== 'undefined' && document.documentElement?.dataset?.mcpGlobal === '1');
    let destroyed = false;
    let stateEpoch = 0;
    let stateLoadSeq = 0;
    let stateLoadPending = null;
    let localMtPollInFlight = false;
    let colorProbeCanvas = null;
    let colorProbeCtx = null;

    function setHtmlIfChanged(el, key, html) {
      if (!el) return;
      if (el.dataset) {
        if (el.dataset.renderKey === key) return;
        el.dataset.renderKey = key;
      }
      el.innerHTML = html;
    }

    function beginStateMutation() {
      stateLoadPending = null;
      stateLoadSeq += 1;
      return ++stateEpoch;
    }

    function commitStateSnapshot(res, expectedEpoch = null) {
      if (!res || typeof res !== 'object' || res.unchanged) return false;
      if (expectedEpoch !== null && expectedEpoch !== stateEpoch) {
        return false;
      }
      if (expectedEpoch === null) {
        stateEpoch += 1;
      }
      stateLoadSeq += 1;
      stateLoadPending = null;
      if (res.etag) ui.etag = res.etag;
      ui.data = res;
      return true;
    }

    function resolveCssColorToSrgb(cssColor) {
      if (typeof window !== 'undefined' && window.__kupaRuntime?.resolveColorToSrgb) {
        return window.__kupaRuntime.resolveColorToSrgb(cssColor);
      }
      try {
        const str = String(cssColor || '').trim();
        if (!str) return null;
        // 优先走零分配正则快路径（Chromium getComputedStyle 常规色均直接归一化为 rgb()/rgba()）
        const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
        if (rgbMatch) return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
        const colorFnMatch = str.match(/^color\(\s*(?:srgb|display-p3)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
        if (colorFnMatch) return [Number(colorFnMatch[1]), Number(colorFnMatch[2]), Number(colorFnMatch[3])];
        const oklchMatch = str.match(/^oklch\(\s*([\d.]+)(%?)/i);
        if (oklchMatch) {
          const l = oklchMatch[2] === '%' ? Number(oklchMatch[1]) / 100 : Number(oklchMatch[1]);
          return [l, l, l];
        }
        if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
          if (!colorProbeCanvas) {
            const cv = document.createElement('canvas');
            if (cv && typeof cv.getContext === 'function') {
              cv.width = 1;
              cv.height = 1;
              colorProbeCanvas = cv;
              colorProbeCtx = cv.getContext('2d', { willReadFrequently: true });
            }
          }
          if (colorProbeCtx) {
            colorProbeCtx.clearRect(0, 0, 1, 1);
            colorProbeCtx.fillStyle = str;
            colorProbeCtx.fillRect(0, 0, 1, 1);
            const px = colorProbeCtx.getImageData(0, 0, 1, 1).data;
            if (px && px[3] > 0) return [px[0] / 255, px[1] / 255, px[2] / 255];
          }
        }
      } catch (_e) {}
      return null;
    }

    let themeObserver = null;
    let themeRafId = 0;
    function syncScheme() {
      if (destroyed || embedded) return;
      const htmlEl = document.documentElement;
      const explicit = String(htmlEl.getAttribute('data-color-mode') || '').toLowerCase();
      if (explicit === 'dark' || explicit === 'light') {
        if (themeEl.dataset.theme !== explicit) themeEl.dataset.theme = explicit;
        return;
      }
      if (htmlEl.classList.contains('dark')) {
        if (themeEl.dataset.theme !== 'dark') themeEl.dataset.theme = 'dark';
        return;
      }
      if (htmlEl.classList.contains('light')) {
        if (themeEl.dataset.theme !== 'light') themeEl.dataset.theme = 'light';
        return;
      }
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
      htmlEl.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      const rgb = resolveCssColorToSrgb(c);
      if (!rgb) return;
      const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
      const theme = lum < 0.5 ? 'dark' : 'light';
      if (themeEl.dataset.theme !== theme) {
        themeEl.dataset.theme = theme;
      }
    }
    function scheduleSyncScheme() {
      if (destroyed || embedded) return;
      if (typeof requestAnimationFrame === 'function') {
        if (themeRafId) return;
        themeRafId = requestAnimationFrame(() => {
          themeRafId = 0;
          syncScheme();
        });
      } else {
        syncScheme();
      }
    }
    if (embedded) {
      if (opts.initialTheme) themeEl.dataset.theme = opts.initialTheme;
    } else {
      syncScheme();
      themeObserver = new MutationObserver(scheduleSyncScheme);
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style', 'class', 'data-color-mode'],
      });
    }

    const esc = (s) =>
      String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c]));

    function setCollapse(el, open, returnFocusEl = null) {
      if (!el) return;
      const isOpen = Boolean(open);
      if (!isOpen) {
        try {
          const active = (root && root.activeElement) || document.activeElement;
          if (active && el.contains(active)) {
            if (returnFocusEl && typeof returnFocusEl.focus === 'function') {
              returnFocusEl.focus();
            } else if (typeof active.blur === 'function') {
              active.blur();
            }
          }
        } catch (_e) {}
      }
      el.classList.toggle('open', isOpen);
      el.setAttribute('aria-hidden', String(!isOpen));
      el.inert = !isOpen;
    }

    for (const cw of Array.from(root.querySelectorAll('.collapse-wrap'))) {
      if (!cw.classList.contains('open')) {
        cw.inert = true;
        cw.setAttribute('aria-hidden', 'true');
      }
    }

    function formatUserError(err, fallback = '操作失败，请稍后重试') {
      const raw = String((err && err.message) || err || '').trim();
      if (!raw) return fallback;
      if (/AbortError|timed?\s*out|-32001|超时/i.test(raw)) return '请求响应超时，请稍后重试';
      if (/ECONNREFUSED|Failed to fetch|NetworkError|fetch failed/i.test(raw)) return '无法连接到后台服务，请稍后重试或重新打开面板';
      if (/未知操作:\s*sync\.action/.test(raw)) return '后台服务尚未重载，请重启一次 Antigravity 后重试';
      if (/HTTP\s*404\b/i.test(raw)) return '未找到对应更新文件，请稍后再试';
      if (/HTTP\s*429\b|限流/i.test(raw)) return '免费在线翻译暂时较忙，请稍后重试或切换离线模型';
      if (/HTTP\s*5\d\d\b/i.test(raw)) return '服务暂时不可用，请稍后重试';
      return raw
        .replace(/Sidecar\s*后端|后端\s*Sidecar|Sidecar/gi, '后台服务')
        .replace(/\bPull-First\b/gi, '首次先拉取保护')
        .replace(/\bappDataFolder\b/gi, '插件专用隐藏空间')
        .replace(/\bsecrets\.enc\b/gi, '加密密钥库')
        .replace(/\bconfig\.json\b/gi, '客户端设置文件')
        .replace(/\bCDP\s*桥接/gi, '桌面通信');
    }

    const switchErrorTimers = new WeakMap();
    const activeSwitchTimers = new Set();

    function prefersReducedMotion() {
      try {
        return Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch {
        return false;
      }
    }

    function hideToastNow() {
      const el = $('toast');
      if (!el) return;
      clearTimeout(ui.toastTimer);
      clearTimeout(ui.toastBumpTimer);
      clearTimeout(ui.toastShakeTimer);
      el.classList.remove('show', 'bump', 'shake');
      el.setAttribute('aria-hidden', 'true');
    }

    function scheduleToastHide(delayMs) {
      clearTimeout(ui.toastTimer);
      ui.toastTimer = setTimeout(() => {
        if (destroyed || toastHoverPaused) return;
        hideToastNow();
      }, delayMs);
    }

    const toastElInit = $('toast');
    if (toastElInit) {
      toastElInit.addEventListener('mouseenter', () => {
        toastHoverPaused = true;
        clearTimeout(ui.toastTimer);
      });
      toastElInit.addEventListener('mouseleave', () => {
        toastHoverPaused = false;
        if (toastElInit.classList.contains('show')) {
          scheduleToastHide(Math.min(1800, toastHoldMs));
        }
      });
      toastElInit.addEventListener('click', () => hideToastNow());
    }

    function toast(msg, variant = 'info') {
      if (destroyed) return;
      const el = $('toast');
      if (!el) return;
      const cleanMsg = String(msg || '').replace(/^\s*✓\s*/, '').trim();
      if (!cleanMsg) return;
      const wasVisible = el.classList.contains('show');
      el.textContent = cleanMsg;
      el.setAttribute('role', variant === 'error' ? 'alert' : 'status');
      el.setAttribute('aria-live', variant === 'error' ? 'assertive' : 'polite');
      el.classList.remove('toast--error', 'toast--warn', 'toast--success', 'bump', 'shake');
      if (variant === 'error') el.classList.add('toast--error');
      else if (variant === 'warn') el.classList.add('toast--warn');
      else if (variant === 'success') el.classList.add('toast--success');
      el.setAttribute('aria-hidden', 'false');
      el.classList.add('show');
      if (variant === 'error') {
        clearTimeout(ui.toastShakeTimer);
        if (wasVisible) {
          void el.offsetWidth;
          el.classList.add('shake');
          ui.toastShakeTimer = setTimeout(() => {
            if (!destroyed) el.classList.remove('shake');
          }, 260);
        } else if (!prefersReducedMotion()) {
          // 首次出错等上浮入场落位后触发轻抖，避免吃掉入场位移
          ui.toastShakeTimer = setTimeout(() => {
            if (destroyed || !el.classList.contains('show') || !el.classList.contains('toast--error')) return;
            void el.offsetWidth;
            el.classList.add('shake');
            ui.toastShakeTimer = setTimeout(() => {
              if (!destroyed) el.classList.remove('shake');
            }, 260);
          }, 190);
        }
      } else if (wasVisible || variant === 'success') {
        void el.offsetWidth;
        el.classList.add('bump');
        clearTimeout(ui.toastBumpTimer);
        ui.toastBumpTimer = setTimeout(() => {
          if (!destroyed) el.classList.remove('bump');
        }, 160);
      }
      const isLong = cleanMsg.length > 24;
      toastHoldMs = variant === 'error' ? (isLong ? 5200 : 4000) : variant === 'warn' ? (isLong ? 4800 : 3400) : isLong ? 4500 : 2600;
      if (!toastHoverPaused) scheduleToastHide(toastHoldMs);
    }

    function pulseSwitchError(inputEl) {
      if (destroyed) return;
      const sw = inputEl?.closest?.('.switch');
      if (!sw) return;
      const prevTimer = switchErrorTimers.get(sw);
      if (prevTimer) {
        clearTimeout(prevTimer);
        activeSwitchTimers.delete(prevTimer);
      }
      sw.classList.remove('error-shake');
      void sw.offsetWidth;
      sw.classList.add('error-shake');
      const holdMs = prefersReducedMotion() ? 700 : 280;
      const tid = setTimeout(() => {
        activeSwitchTimers.delete(tid);
        if (switchErrorTimers.get(sw) === tid) switchErrorTimers.delete(sw);
        if (!destroyed) sw.classList.remove('error-shake');
      }, holdMs);
      switchErrorTimers.set(sw, tid);
      activeSwitchTimers.add(tid);
    }

    function armConfirmProtection() {
      if (destroyed) return;
      ui.confirmArmed = false;
      clearTimeout(ui.confirmArmTimer);
      ui.confirmArmTimer = setTimeout(() => {
        if (destroyed) return;
        ui.confirmArmed = true;
        if (ui.data) {
          renderToolsTab();
          renderClientView();
        }
      }, CONFIRM_ARM_MS);
    }

    const POST_BRIDGE_MAP = {
      '/api/cn/settings': 'cn.settings',
      '/api/cn/scan-history-titles': 'cn.scanHistoryTitles',
      '/api/cn/translate-history-titles': 'cn.translateHistoryTitles',
      '/api/translate/models': 'translate.models',
      '/api/translate/local': 'translate.local',
      '/api/translate/test': 'translate.test',
      '/api/cdp/configure-shortcuts': 'cdp.configureShortcuts',
      '/api/cdp/restore-shortcuts': 'cdp.restoreShortcuts',
      '/api/cdp/restart': 'cdp.restart',
      '/api/cdp/reinject': 'cdp.reinject',
      '/api/brain/clean': 'brain.clean',
      '/api/export/markdown': 'export.markdown',
      '/api/file/reveal': 'file.reveal',
      '/api/release/check': 'release.check',
      '/api/release/apply': 'release.apply',
      '/api/sync/action': 'sync.action',
    };

    function resolveHttpTimeoutMs(path) {
      if (/\/api\/(?:release\/apply|sync\/action|translate\/local|cn\/translate-history-titles|export\/markdown)/.test(path)) {
        return 60_000;
      }
      return 25_000;
    }

    async function fetchWithTimeout(path, init) {
      const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), resolveHttpTimeoutMs(path)) : null;
      try {
        return await f(path, ctrl ? { ...init, signal: ctrl.signal } : init);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw new Error('请求响应超时，请稍后重试');
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function apiGet(path) {
      if (invokeFn) {
        const qIdx = path.indexOf('?');
        const pathname = qIdx >= 0 ? path.slice(0, qIdx) : path;
        const qs = new URLSearchParams(qIdx >= 0 ? path.slice(qIdx + 1) : '');
        if (pathname === '/api/state') {
          return invokeFn('state', {
            etag: qs.get('etag') || '',
            force: qs.get('force') === '1',
            refreshEnv: qs.get('refreshEnv') === '1',
          });
        }
        if (pathname === '/api/cn/status') return invokeFn('cn.status', {});
        if (pathname === '/api/cdp/status') return invokeFn('cdp.status', {});
        if (pathname === '/api/usage/stats') return invokeFn('usage.stats', { force: qs.get('force') === '1' });
        if (pathname === '/api/brain/scan') return invokeFn('brain.scan', {});
        throw new Error(`未知接口: ${pathname}`);
      }
      const res = await fetchWithTimeout(path, { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    async function apiPost(path, body) {
      if (invokeFn) {
        const qIdx = path.indexOf('?');
        const pathname = qIdx >= 0 ? path.slice(0, qIdx) : path;
        const mapped = POST_BRIDGE_MAP[pathname];
        if (!mapped) throw new Error(`未知接口: ${pathname}`);
        return invokeFn(mapped, body || {});
      }
      const res = await fetchWithTimeout(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function formatTokensCompact(n) {
      const v = Number(n || 0);
      if (!Number.isFinite(v) || v <= 0) return '0';
      if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
      if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
      if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
      return String(Math.round(v));
    }

    function formatBytesCompact(bytes) {
      const b = Number(bytes || 0);
      if (!Number.isFinite(b) || b <= 0) return '0 MB';
      if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
      if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
      if (b >= 1024) return `${Math.round(b / 1024)} KB`;
      return `${b} B`;
    }

    async function loadUsageStats({ force = false, silent = true, skipRender = false, throwOnError = false } = {}) {
      if (destroyed) return;
      if (ui.usageRefreshing && !force) return;
      if (!force && ui.usageNextRetryAt > Date.now()) return;
      ui.usageRefreshing = true;
      if (!skipRender && ui.data) renderToolsTab();
      try {
        const res = await apiGet(`/api/usage/stats${force ? '?force=1' : ''}`);
        if (destroyed) return;
        if (res && typeof res === 'object') {
          ui.usageData = res;
          ui.usageLoadedAt = Date.now();
          ui.usageError = '';
          ui.usageFailStreak = 0;
          ui.usageNextRetryAt = 0;
          if (!silent) toast('用量统计已刷新', 'success');
        } else {
          ui.usageError = '用量数据格式异常，请点击右上角重试';
          ui.usageFailStreak = Math.min(ui.usageFailStreak + 1, 4);
          ui.usageNextRetryAt = Date.now() + Math.min(USAGE_FRESH_MS, 15_000 * 2 ** (ui.usageFailStreak - 1));
        }
      } catch (err) {
        if (destroyed) return;
        ui.usageError = formatUserError(err, '统计用量失败，请点击右上角重试');
        ui.usageFailStreak = Math.min(ui.usageFailStreak + 1, 4);
        ui.usageNextRetryAt = Date.now() + Math.min(USAGE_FRESH_MS, 15_000 * 2 ** (ui.usageFailStreak - 1));
        if (!silent) toast(`刷新用量失败：${ui.usageError}`, 'error');
        if (throwOnError) throw err;
      } finally {
        ui.usageRefreshing = false;
        if (!destroyed && ui.data) renderToolsTab();
      }
    }

    async function loadBrainScan({ skipRender = false, silent = true } = {}) {
      if (destroyed || ui.brainScanning) return;
      if (isConfirmOpen('cleanBrain')) {
        resetConfirms();
      } else if (ui.confirmBrainToken) {
        ui.confirmBrainToken = '';
      }
      ui.brainScanning = true;
      ui.brainError = '';
      if (!skipRender && ui.data) renderToolsTab();
      try {
        const res = await apiGet('/api/brain/scan');
        if (destroyed) return;
        if (res && typeof res === 'object') {
          ui.brainData = res;
          ui.brainLoadedAt = Date.now();
          ui.brainError = '';
        } else {
          ui.brainError = '未能读取脑区缓存状态，请点击「重扫」重试';
        }
      } catch (err) {
        if (destroyed) return;
        ui.brainError = formatUserError(err, '扫描脑区缓存失败，请点击「重扫」重试');
        if (!silent) toast(`扫描失败：${ui.brainError}`, 'error');
      } finally {
        ui.brainScanning = false;
        if (!destroyed && ui.data) renderToolsTab();
      }
    }

    function normalizeTabName(raw) {
      if (raw === 'tools') return 'tools';
      if (raw === 'maint') return 'maint';
      return 'features';
    }

    function setActiveTab(nextTab, { focusTab = false, mcpKpi = '' } = {}) {
      if (destroyed) return;
      const target = normalizeTabName(nextTab);
      if (mcpKpi) {
        ui.activeMcpKpi = mcpKpi;
      } else if (ui.activeTab !== target) {
        ui.activeMcpKpi = target === 'features' ? 'translate' : target === 'tools' ? 'usage' : 'desktop';
      }
      if (ui.activeTab !== target) {
        const prevIdx = TAB_ORDER.indexOf(ui.activeTab);
        const nextIdx = TAB_ORDER.indexOf(target);
        ui.lastTabDir = nextIdx >= prevIdx ? 'right' : 'left';
        ui.activeTab = target;
        resetConfirms();
        const scrollTarget = opts.scrollEl || (typeof document !== 'undefined' ? document.scrollingElement || document.documentElement : null);
        if (scrollTarget && typeof scrollTarget.scrollTo === 'function') {
          scrollTarget.scrollTo({ top: 0, behavior: 'auto' });
        }
      }
      const now = Date.now();
      if (target === 'tools') {
        if ((!ui.usageData || now - ui.usageLoadedAt > USAGE_FRESH_MS) && now >= ui.usageNextRetryAt) {
          void loadUsageStats({ skipRender: true });
        }
        if (!ui.brainData || now - ui.brainLoadedAt > BRAIN_SCAN_FRESH_MS) {
          void loadBrainScan({ skipRender: true });
        }
      }
      renderHeader();
      renderTabs();
      if (ui.data) {
        renderClientView();
        renderToolsTab();
      }
      if (focusTab) {
        $(`tab-btn-${target}`)?.focus();
      }
    }

    function renderTabs() {
      if (destroyed) return;
      const seg = $('panel-tab-seg');
      if (seg) {
        seg.dataset.active = ui.activeTab;
        for (const key of TAB_ORDER) {
          const btn = $(`tab-btn-${key}`);
          if (!btn) continue;
          const active = ui.activeTab === key;
          btn.classList.toggle('on', active);
          btn.setAttribute('aria-selected', String(active));
          btn.setAttribute('tabindex', active ? '0' : '-1');
        }
      }
      for (const key of TAB_ORDER) {
        const pane = $(`pane-${key}`);
        if (!pane) continue;
        const active = ui.activeTab === key;
        pane.classList.toggle('hidden', !active);
        pane.classList.toggle('active', active);
        if (active && ui.lastTabDir) {
          if (typeof pane.setAttribute === 'function') pane.setAttribute('data-tab-dir', ui.lastTabDir);
          else if (pane.dataset) pane.dataset.tabDir = ui.lastTabDir;
        } else if (typeof pane.removeAttribute === 'function') {
          pane.removeAttribute('data-tab-dir');
        } else if (pane.dataset) {
          delete pane.dataset.tabDir;
        }
      }
      renderMcpGlobalOverview();
    }

    function renderHeader() {
      if (destroyed || !ui.data) return;
      const d = ui.data;
      const cdp = d.cdp || {};
      const cn = d.cnToolkit || {};
      const ds = d.desktop;

      const dot = $('status-dot');
      const pill = $('status-pill');
      dot.className = 'status-dot';
      pill.className = 'status-pill status-pill-btn';

      const hasInjectError = Boolean(
        cdp.connected && (Number(cdp.failedCount || 0) > 0 || (Number(cdp.attachedCount || 0) === 0 && cdp.lastError))
      );

      if (cdp.connected && !hasInjectError) {
        dot.classList.add('active');
        pill.classList.add('active');
        pill.textContent = '已开启';
      } else if (hasInjectError) {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '加载异常';
      } else {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '需重启';
      }

      const cliVer = ds?.clientVersion || cn.clientVersion || '';
      const dictVer = cn.bundledCnVersion || '2.42.0';
      const toolVer = d.pluginVersion || PANEL_CTRL_VERSION;
      const metaEl = $('client-meta');
      const verTag = cliVer ? `Antigravity v${cliVer}` : 'Antigravity';
      const showMeta = Boolean(!cdp.connected || hasInjectError);
      metaEl.classList.toggle('hidden', !showMeta);
      metaEl.textContent = hasInjectError
        ? `${verTag} · 增强加载异常，可切至「维护」重新同步`
        : `${verTag} · 重启一次即可启用免改包增强`;
      metaEl.title = `${verTag} · 工具箱 v${toolVer} · 词库 v${dictVer}${cdp.port ? ` · 端口 :${cdp.port}` : ''}`;

      const refreshBtn = $('refresh-status-btn');
      if (refreshBtn) {
        refreshBtn.classList.toggle('spinning', ui.refreshing);
        refreshBtn.disabled = ui.refreshing;
      }
      renderMcpGlobalOverview();
    }

    function renderMcpGlobalOverview() {
      if (!isMcpGlobal || destroyed) return;
      const d = ui.data || {};
      const cdp = d.cdp || {};
      const cn = d.cnToolkit || {};
      const st = cn.state || {};
      const ds = d.desktop || {};
      const sync = d.sync || {};
      const localMt = d.localMt || {};

      const cliVer = ds.clientVersion || cn.clientVersion || '';
      const dictVer = cn.bundledCnVersion || '2.42.0';
      const toolVer = d.pluginVersion || PANEL_CTRL_VERSION;
      const brandSub = $('mcp-brand-sub');
      if (brandSub) {
        brandSub.textContent = `${cliVer ? `Antigravity v${cliVer}` : 'Antigravity'} 免改 App 中文增强与效率工作台 · 工具箱 v${toolVer}`;
      }

      const quickRefreshBtn = $('mcp-quick-refresh-btn');
      if (quickRefreshBtn) {
        quickRefreshBtn.disabled = Boolean(ui.refreshing || ui.usageRefreshing);
        quickRefreshBtn.textContent = ui.refreshing || ui.usageRefreshing ? '刷新中…' : '刷新状态';
      }

      const hasInjectError = Boolean(
        cdp.connected && (Number(cdp.failedCount || 0) > 0 || (Number(cdp.attachedCount || 0) === 0 && cdp.lastError))
      );
      const kDeskVal = $('mcp-kpi-desktop-val');
      const kDeskSub = $('mcp-kpi-desktop-sub');
      if (kDeskVal && kDeskSub) {
        kDeskVal.className = 'mcp-kpi-val tabular-nums';
        if (cdp.connected && !hasInjectError) {
          kDeskVal.classList.add('is-ok');
          kDeskVal.textContent = '已开启';
          const winCount = Number(cdp.attachedCount || 0);
          kDeskSub.textContent = `${winCount > 0 ? `${winCount} 个窗口生效` : '免改原文件运行'} · 词库 v${dictVer}`;
          kDeskSub.title = cdp.port ? `实时通信端口 :${cdp.port}` : '';
        } else if (hasInjectError) {
          kDeskVal.classList.add('is-warn');
          kDeskVal.textContent = '加载异常';
          kDeskSub.textContent = '点击前往维护页重新同步模块';
        } else {
          kDeskVal.classList.add('is-warn');
          kDeskVal.textContent = '需重启开启';
          kDeskSub.textContent = '点击前往开启桌面实时增强';
        }
      }

      const kTrVal = $('mcp-kpi-translate-val');
      const kTrSub = $('mcp-kpi-translate-sub');
      if (kTrVal && kTrSub) {
        kTrVal.className = 'mcp-kpi-val';
        const eng = st.translateEngine || 'google';
        const activeProfile = getActiveLocalMtProfile(st);
        const activeProfileSt = getLocalMtProfileStatus(localMt, activeProfile);
        const profileMeta = getLocalMtProfileMeta(activeProfile);
        const engNames = {
          local: activeProfile === 'hymt3' ? '混元 Hy-MT3 1.8B' : 'Bergamot v2.2',
          google: '免费在线翻译',
          free: '免费在线翻译',
          agy: '官方 agy CLI',
          custom: '自定义 API',
        };
        kTrVal.textContent = engNames[eng] || '免费在线翻译';
        if (eng === 'local') {
          kTrSub.textContent = activeProfileSt.ready
            ? activeProfileSt.backend === 'ollama'
              ? '本机 Ollama 复用 · 离线免限额'
              : `${activeProfile === 'hymt3' ? `${activeProfileSt.backend || '本地'} 加速` : '56 MB 轻量'} · 离线免限额`
            : activeProfileSt.downloading
              ? `${profileMeta.shortName} 下载中 ${activeProfileSt.progressPct || 0}%`
              : `点击展开下载 ${profileMeta.shortName}`;
        } else if (eng === 'agy') {
          kTrSub.textContent = `模型：${st.translateModel && st.translateModel !== 'auto' ? st.translateModel : '自动推荐'}`;
        } else if (eng === 'custom') {
          kTrSub.textContent = st.customTranslateModel ? `模型：${st.customTranslateModel}` : '点击配置自定义 API';
        } else {
          kTrSub.textContent = '点击展开切换离线模型或自备接口';
        }
      }

      const kUseVal = $('mcp-kpi-usage-val');
      const kUseSub = $('mcp-kpi-usage-sub');
      const u = ui.usageData;
      if (kUseVal && kUseSub) {
        kUseVal.className = 'mcp-kpi-val tabular-nums';
        if (u) {
          const rawHit = u.last7d?.requests > 0 ? u.last7d?.cacheHitRate : u.total?.cacheHitRate;
          const hitRate = Number.isFinite(Number(rawHit)) ? Number(rawHit) : 0;
          const reqN = Number(u.today?.requests || 0);
          kUseVal.textContent = formatTokensCompact(u.today?.totalTokens);
          kUseSub.textContent = `${reqN > 0 ? `${reqN} 次调用 · ` : ''}缓存命中 ${hitRate.toFixed(1)}% · 7天 ${formatTokensCompact(u.last7d?.totalTokens)}`;
        } else if (ui.usageError) {
          kUseVal.classList.add('is-warn');
          kUseVal.textContent = '读取失败';
          kUseSub.textContent = '点击前往工具页重试统计';
        } else {
          kUseVal.textContent = ui.usageRefreshing ? '统计中…' : '--';
          kUseSub.textContent = '本机 12 周用量与缓存节省';
        }
      }

      const kSyncVal = $('mcp-kpi-sync-val');
      const kSyncSub = $('mcp-kpi-sync-sub');
      if (kSyncVal && kSyncSub) {
        kSyncVal.className = 'mcp-kpi-val tabular-nums';
        const bName = sync.backend === 'gdrive' ? 'Google Drive' : '本地云盘';
        const rName = sync.role === 'secondary' ? '副机' : '主机';
        const e2ee = sync.hasPassphrase ? ' · 已加密' : '';
        if (!sync.enabled) {
          kSyncVal.textContent = '未开启';
          kSyncSub.textContent = '点击配置跨机云同步';
        } else if (sync.lastError) {
          kSyncVal.classList.add('is-err');
          kSyncVal.textContent = '同步异常';
          kSyncSub.textContent = formatUserError(sync.lastError, '同步异常，点击查看详情');
        } else if (sync.pendingCold?.hasPending) {
          kSyncVal.classList.add('is-warn');
          kSyncVal.textContent = '待重启应用';
          kSyncSub.textContent = `v${sync.pendingCold.sourceRevision || 0} 变更已就绪 · 点击前往应用`;
        } else if (sync.lastRevision > 0) {
          kSyncVal.classList.add('is-ok');
          kSyncVal.textContent = `已同步 · v${sync.lastRevision}`;
          kSyncSub.textContent = `${bName} · ${rName}${e2ee}`;
        } else {
          kSyncVal.classList.add('is-accent');
          kSyncVal.textContent = '待首次同步';
          kSyncSub.textContent = `${bName} · ${rName}${e2ee}`;
        }
      }

      const setKpiCurrent = (id, active) => {
        const el = $(id);
        if (!el) return;
        el.classList.toggle('is-current', active);
        if (active) el.setAttribute('aria-current', 'page');
        else el.removeAttribute('aria-current');
      };
      setKpiCurrent('mcp-kpi-translate', ui.activeTab === 'features' && ui.activeMcpKpi === 'translate');
      setKpiCurrent('mcp-kpi-usage', ui.activeTab === 'tools' && ui.activeMcpKpi === 'usage');
      setKpiCurrent('mcp-kpi-desktop', ui.activeTab === 'maint' && ui.activeMcpKpi !== 'sync');
      setKpiCurrent('mcp-kpi-sync', ui.activeTab === 'maint' && ui.activeMcpKpi === 'sync');
    }

    function renderToolsTab() {
      if (destroyed) return;
      const u = ui.usageData;
      const b = ui.brainData;

      // 导出 Markdown（同步下拉最近对话列表）
      const exportSel = $('export-conv-select');
      if (exportSel) {
        const convList = Array.isArray(ui.data?.recentConversations) ? ui.data.recentConversations : [];
        const activeId = String(ui.activeConversationId || (getConversationIdFn ? getConversationIdFn() : '') || '').trim();
        const activeConv = activeId ? convList.find((c) => c.id === activeId) : null;
        const autoTarget = activeConv || convList[0] || null;
        const autoLabel = autoTarget
          ? `自动（${activeConv ? '当前' : '最近'}：${String(autoTarget.title || autoTarget.id.slice(0, 8)).slice(0, 14)}）`
          : '自动（当前/最近）';
        const sig = `${autoLabel}|${convList.map((c) => `${c.id}:${c.title}`).join('|')}`;
        if (exportSel.dataset.renderKey !== sig) {
          exportSel.dataset.renderKey = sig;
          const prevVal = ui.selectedExportConvId || exportSel.value || '';
          exportSel.innerHTML = '';
          const autoOpt = document.createElement('option');
          autoOpt.value = '';
          autoOpt.textContent = autoLabel;
          exportSel.appendChild(autoOpt);
          for (const c of convList) {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.title || c.id.slice(0, 8);
            exportSel.appendChild(opt);
          }
          if (prevVal && convList.some((c) => c.id === prevVal)) {
            exportSel.value = prevVal;
          } else {
            exportSel.value = '';
            ui.selectedExportConvId = '';
          }
        }
        exportSel.disabled = Boolean(ui.exportingMd || ui.busyAction);
      }
      const exportBtn = $('export-md-btn');
      if (exportBtn) {
        exportBtn.disabled = Boolean(ui.exportingMd || ui.busyAction);
        setHtmlIfChanged(
          exportBtn,
          ui.exportingMd ? 'exporting' : 'idle',
          ui.exportingMd ? `${SPINNER_HTML}<span>导出中…</span>` : '导出 .md'
        );
      }
      const expWrap = $('export-result-wrap');
      const expText = $('export-result-text');
      if (expWrap && expText) {
        if (ui.lastExportedFile) {
          const titlePrefix = ui.lastExportedFile.title ? `「${ui.lastExportedFile.title}」` : '';
          expText.textContent = `已导出${titlePrefix} ${ui.lastExportedFile.fileName}（${ui.lastExportedFile.turnCount} 条消息）`;
        }
        setCollapse(expWrap, Boolean(ui.lastExportedFile));
      }

      // 脑区缓存瘦身
      const reclaimBadge = $('brain-reclaim-badge');
      const catList = $('brain-cat-list');
      const cleanBtn = $('brain-clean-btn');
      const rescanBtn = $('brain-rescan-btn');
      if (rescanBtn) rescanBtn.disabled = Boolean(ui.brainScanning || ui.busyAction);

      if (catList && cleanBtn) {
        if (ui.brainScanning && !b) {
          if (reclaimBadge) reclaimBadge.classList.add('hidden');
          setHtmlIfChanged(catList, 'empty', '');
          catList.classList.add('hidden');
          cleanBtn.disabled = true;
          setHtmlIfChanged(cleanBtn, 'scanning', `${SPINNER_HTML}<span>正在扫描可释放空间…</span>`);
        } else if (b) {
          const reclaim = Number(b.reclaimableBytes || 0);
          if (reclaimBadge) {
            reclaimBadge.classList.toggle('hidden', reclaim < 1024 * 1024);
            if (reclaim >= 1024 * 1024) {
              reclaimBadge.className = 'inline-badge warn tabular-nums';
              reclaimBadge.textContent = `可省 ${formatBytesCompact(reclaim)}`;
            }
          }
          const cats = Array.isArray(b.categories) ? b.categories.filter((c) => c.bytes > 0) : [];
          if (cats.length > 0) {
            catList.classList.remove('hidden');
            const catKey = cats.map((c) => `${c.id || c.label}:${c.bytes}`).join('|');
            setHtmlIfChanged(
              catList,
              catKey,
              cats
                .map(
                  (c) =>
                    `<span class="brain-cat-pill">${esc(c.label)} <strong class="tabular-nums">${esc(formatBytesCompact(c.bytes))}</strong></span>`
                )
                .join('')
            );
          } else {
            setHtmlIfChanged(catList, 'empty', '');
            catList.classList.add('hidden');
          }
          const busyClean = ui.busyAction === 'cleanBrain';
          cleanBtn.disabled = Boolean(busyClean || ui.busyAction || reclaim < 1024);
          const cleanKey = busyClean ? 'cleaning' : reclaim >= 1024 ? `reclaim:${reclaim}` : 'clean';
          setHtmlIfChanged(
            cleanBtn,
            cleanKey,
            busyClean
              ? `${SPINNER_HTML}<span>正在安全清理…</span>`
              : reclaim >= 1024
                ? `清理可回收缓存（${formatBytesCompact(reclaim)}）`
                : '脑区很干净，暂无可回收缓存'
          );
          const confText = $('brain-clean-confirm-text');
          if (confText && reclaim >= 1024) {
            confText.textContent = `将清理 ${b.cleanableConversationCount || 0} 个历史会话的临时缓存（约 ${formatBytesCompact(reclaim)}），近 24 小时活跃会话、完整对话日志、Markdown 产物与上传附件均严格保留。`;
          }
        } else if (ui.brainError) {
          if (reclaimBadge) reclaimBadge.classList.add('hidden');
          setHtmlIfChanged(catList, 'empty', '');
          catList.classList.add('hidden');
          const subEl = $('brain-clean-sub');
          if (subEl) subEl.textContent = `扫描失败：${ui.brainError}`;
          cleanBtn.disabled = false;
          setHtmlIfChanged(cleanBtn, 'retry-scan', '重新扫描可释放空间');
        } else {
          if (reclaimBadge) reclaimBadge.classList.add('hidden');
          setHtmlIfChanged(catList, 'empty', '');
          catList.classList.add('hidden');
          const subEl = $('brain-clean-sub');
          if (subEl) subEl.textContent = '保留近 24 小时会话、对话日志与产物';
          cleanBtn.disabled = false;
          setHtmlIfChanged(cleanBtn, 'scan', '扫描可释放空间');
        }
        if (b) {
          const subEl = $('brain-clean-sub');
          if (subEl) subEl.textContent = ui.brainError ? `重扫失败：${ui.brainError}` : '保留近 24 小时会话、对话日志与产物';
        }
      }
      const tokenMatches = Boolean(ui.confirmBrainToken && ui.confirmBrainToken === (b?.scanToken || ''));
      setCollapse($('brain-clean-confirm-wrap'), ui.activeTab === 'tools' && isConfirmOpen('cleanBrain') && tokenMatches && !ui.brainScanning, cleanBtn);
      const confirmCleanBtn = $('brain-clean-confirm-btn');
      if (confirmCleanBtn) {
        confirmCleanBtn.disabled = Boolean(ui.busyAction || ui.brainScanning || !ui.confirmArmed || !tokenMatches);
      }

      // 本机 12 周用量热力图与缓存节省
      const usageRefreshBtn = $('usage-refresh-btn');
      if (usageRefreshBtn) {
        usageRefreshBtn.classList.toggle('spinning', ui.usageRefreshing);
        usageRefreshBtn.disabled = ui.usageRefreshing;
      }

      const rawDrop = u?.recentCacheDrop || null;
      const todayHit = Number.isFinite(Number(u?.today?.cacheHitRate)) ? Number(u.today.cacheHitRate) : 100;
      const dropTs = rawDrop?.at ? Date.parse(rawDrop.at) : NaN;
      const dropFresh = Number.isFinite(dropTs) && Date.now() - dropTs <= 30 * 60 * 1000;
      const drop = rawDrop && todayHit < 70 && dropFresh ? rawDrop : null;
      const dropWrap = $('cache-drop-wrap');
      const dropText = $('cache-drop-text');
      if (dropWrap && dropText) {
        if (drop) {
          dropText.textContent = `近 30 分钟连续出现缓存命中骤降（${drop.prevPct}% → ${drop.currPct}%）`;
        }
        setCollapse(dropWrap, Boolean(drop));
      }

      const hmEl = $('usage-heatmap');
      if (u) {
        const rawHit = u.last7d?.requests > 0 ? u.last7d?.cacheHitRate : u.total?.cacheHitRate;
        const hitRate = Number.isFinite(Number(rawHit)) ? Number(rawHit) : 0;
        const hitBadge = $('usage-hit-badge');
        if (hitBadge) {
          hitBadge.classList.toggle('hidden', !u.total?.requests);
          hitBadge.textContent = `缓存命中 ${hitRate.toFixed(1)}%`;
        }
        const todayEl = $('usage-today-val');
        const todaySubEl = $('usage-today-sub');
        const d7El = $('usage-7d-val');
        const d7SubEl = $('usage-7d-sub');
        const cacheEl = $('usage-cache-val');
        const cacheSubEl = $('usage-cache-sub');

        if (todayEl) todayEl.textContent = formatTokensCompact(u.today?.totalTokens);
        if (todaySubEl) todaySubEl.textContent = `${u.today?.requests || 0} 次调用`;
        if (d7El) d7El.textContent = formatTokensCompact(u.last7d?.totalTokens);
        if (d7SubEl) d7SubEl.textContent = `活跃 ${u.last7d?.activeDays || 0} 天`;
        if (cacheEl) cacheEl.textContent = formatTokensCompact(u.total?.cacheReadTokens);
        if (cacheSubEl) cacheSubEl.textContent = `命中 ${hitRate.toFixed(1)}%`;

        const hmMeta = $('heatmap-meta');
        if (hmMeta) {
          hmMeta.textContent = ui.usageError
            ? `刷新失败：${ui.usageError}（展示上次统计）`
            : `本机累计 ${formatTokensCompact(u.total?.totalTokens)} Token · ${u.trackedConversations || 0} 个会话`;
        }

        if (hmEl && Array.isArray(u.heatmap)) {
          const hmKey = `${u.updatedAt || ''}:${u.heatmap.length}`;
          if (hmEl.dataset.hmKey !== hmKey) {
            hmEl.dataset.hmKey = hmKey;
            hmEl.innerHTML = u.heatmap
              .map((c) => {
                const cls = `hm-cell lv-${c.level}${c.future ? ' future' : ''}`;
                const tip = c.future
                  ? c.date
                  : `${c.date}：${formatTokensCompact(c.totalTokens)} Token（${c.requests} 次调用）`;
                return c.future
                  ? `<span class="${cls}" title="${esc(tip)}" aria-hidden="true"></span>`
                  : `<span class="${cls}" title="${esc(tip)}" tabindex="0" role="img" aria-label="${esc(tip)}"></span>`;
              })
              .join('');
          }
        }
      } else if (ui.usageError && !ui.usageRefreshing) {
        const hmMeta = $('heatmap-meta');
        if (hmMeta) hmMeta.textContent = `统计失败：${ui.usageError}（点击右上角刷新重试）`;
        if (hmEl && hmEl.dataset.hmKey !== 'error') {
          hmEl.dataset.hmKey = 'error';
          hmEl.innerHTML = '<span class="hm-cell lv-0"></span>'.repeat(84);
        }
      } else if (hmEl && hmEl.dataset.hmKey !== 'skeleton') {
        const hmMeta = $('heatmap-meta');
        if (hmMeta) hmMeta.textContent = '正在统计本机 Token 消耗与缓存命中…';
        hmEl.dataset.hmKey = 'skeleton';
        hmEl.innerHTML = '<span class="hm-cell skel-cell"></span>'.repeat(84);
      }
      renderMcpGlobalOverview();
    }

    function formatChangelogSummary(raw) {
      const text = String(raw || '').trim();
      if (!text) return '';
      return text
        .split(/\r?\n+/)
        .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, '').trim())
        .filter(Boolean)
        .join(' · ');
    }

    function renderReleaseBanner() {
      if (destroyed) return;
      const d = ui.data;
      const rel = d?.release || null;
      const wrap = $('release-banner-wrap');
      const banner = $('release-banner');
      const badge = $('release-badge');
      const verText = $('release-ver-text');
      const actionBtn = $('release-action-btn');
      const dismissBtn = $('release-dismiss-btn');
      const changelogEl = $('release-changelog');
      const restartConfirmWrap = $('release-restart-confirm-wrap');
      const confirmRestartBtn = $('release-confirm-restart-btn');
      const checkBtn = $('release-check-btn');

      const checking = Boolean(ui.releasePhase === 'checking' || rel?.checking);
      const applying = Boolean(ui.releasePhase === 'applying' || rel?.applying);
      if (checkBtn) {
        checkBtn.disabled = Boolean(checking || applying || ui.busyAction);
        setHtmlIfChanged(checkBtn, checking ? 'checking' : 'idle', checking ? `${SPINNER_HTML}<span>检查中…</span>` : '检查更新');
      }

      const pendingRestart = Boolean(rel?.pendingRestart);
      const hasUpdate = Boolean(rel?.hasUpdate && !pendingRestart);
      const dismissed = Boolean(hasUpdate && ui.dismissedReleaseVersion && ui.dismissedReleaseVersion === rel?.latestVersion);
      const showBanner = Boolean(pendingRestart || (hasUpdate && !dismissed));

      if (wrap) setCollapse(wrap, showBanner);
      if (!showBanner) {
        if (restartConfirmWrap) setCollapse(restartConfirmWrap, false);
        return;
      }

      if (banner) banner.classList.toggle('ready', pendingRestart);
      if (pendingRestart) {
        const nextVer = rel.installedVersion || rel.latestVersion || d.pluginVersion || PANEL_CTRL_VERSION;
        if (badge) {
          badge.className = 'inline-badge ok';
          badge.textContent = '已更新';
        }
        if (verText) {
          verText.textContent = `v${nextVer} · 重启客户端生效`;
          verText.title = `新版本 v${nextVer} 已安装，重启 Antigravity 即可完整加载`;
        }
        if (actionBtn) {
          const busyRestart = ui.busyAction === 'restart';
          actionBtn.disabled = Boolean(ui.busyAction);
          setHtmlIfChanged(
            actionBtn,
            busyRestart ? 'restarting' : 'restart',
            busyRestart ? `${SPINNER_HTML}<span>重启中…</span>` : '立即重启生效'
          );
        }
        if (dismissBtn) dismissBtn.classList.add('hidden');
        if (changelogEl) changelogEl.classList.add('hidden');
        if (restartConfirmWrap) setCollapse(restartConfirmWrap, isConfirmOpen('releaseRestart'), actionBtn);
        if (confirmRestartBtn) confirmRestartBtn.disabled = Boolean(ui.busyAction || !ui.confirmArmed);
      } else {
        const nextVer = rel.latestVersion || '';
        if (badge) {
          badge.className = 'inline-badge accent';
          badge.textContent = '发现新版本';
        }
        if (verText) {
          verText.textContent = nextVer ? `v${nextVer}` : '有可用更新';
          verText.title = rel.size > 0 ? `v${nextVer}（约 ${formatBytesCompact(rel.size)}）` : `v${nextVer}`;
        }
        if (actionBtn) {
          actionBtn.disabled = Boolean(applying || ui.busyAction);
          setHtmlIfChanged(
            actionBtn,
            applying ? 'applying' : 'apply',
            applying ? `${SPINNER_HTML}<span>更新中…</span>` : '一键更新'
          );
        }
        if (dismissBtn) dismissBtn.classList.toggle('hidden', applying);
        const summary = formatChangelogSummary(rel.changelog);
        if (changelogEl) {
          changelogEl.classList.toggle('hidden', !summary);
          changelogEl.textContent = summary;
          changelogEl.title = rel.changelog || summary;
        }
        if (restartConfirmWrap) setCollapse(restartConfirmWrap, false);
      }
    }

    function renderClientView() {
      if (destroyed || !ui.data) return;
      renderReleaseBanner();
      setCollapse($('conn-lost-wrap'), ui.connFailStreak >= 3);
      const d = ui.data;
      const cdp = d.cdp || {};
      const shortcuts = d.shortcuts || {};
      const cn = d.cnToolkit || {};
      const ds = d.desktop;
      const st = cn.state || {};

      const cdpConnected = Boolean(cdp.connected);
      const attachedCount = Number(cdp.attachedCount || 0);
      const scConfigured = Boolean(shortcuts.anyConfigured);
      const isMac = shortcuts.platform === 'darwin' || cn.platform === 'darwin';
      const ruleOk = Boolean(cn.hasCnLanguageRule);
      const cliVer = ds?.clientVersion || cn.clientVersion || '';

      // 维护卡 1：桌面实时增强状态
      const dsBadge = $('desktop-mount-badge');
      const dsSub = $('desktop-mount-sub');
      const dsHint = $('desktop-mount-hint');
      dsBadge.className = 'inline-badge';

      const hasInjectError = Boolean(
        cdpConnected && (Number(cdp.failedCount || 0) > 0 || (attachedCount === 0 && cdp.lastError))
      );

      if (cdpConnected && !hasInjectError) {
        dsBadge.classList.add('ok');
        dsBadge.textContent = '已开启';
        const winPart = attachedCount > 0 ? `${attachedCount} 个窗口生效 · ` : '';
        dsSub.textContent = `${winPart}免改原文件，更新不丢失`;
      } else if (hasInjectError) {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '加载异常';
        dsSub.textContent = cdp.lastError || '部分模块加载失败，请点击下方「重新同步模块」';
      } else {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '未开启';
        dsSub.textContent = '重启一次即可开启免改包中文增强与底栏监控';
      }

      // 全局未开启/异常引导条（健康态完全折叠为 0px）
      const showSetup = !cdpConnected;
      setCollapse($('cdp-setup-wrap'), showSetup);
      if (showSetup) {
        $('cdp-alert-title').textContent = '桌面实时增强未开启';
        $('cdp-alert-badge').textContent = '需重启';
        $('cdp-mac-cmd-row').classList.toggle('hidden', !isMac);
        dsHint.textContent = isMac
          ? '点击「重启客户端并开启」立即生效，或复制下方终端命令启动。'
          : '点击「重启并开启增强」自动配置防覆盖快捷方式并重启一次。';
        const primaryBtn = $('cdp-primary-btn');
        const busyRestart = ui.busyAction === 'restart';
        setHtmlIfChanged(
          primaryBtn,
          busyRestart ? 'restarting' : isMac ? 'mac' : 'win',
          busyRestart
            ? `${SPINNER_HTML}<span>正在安排重启…</span>`
            : isMac
              ? '重启客户端并开启'
              : '重启并开启增强'
        );
        primaryBtn.disabled = Boolean(ui.busyAction);
      }

      setCollapse($('cdp-restart-confirm-wrap'), showSetup && isConfirmOpen('mainRestart'), $('cdp-primary-btn'));
      $('cdp-confirm-restart-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      $('cdp-preset-hint').classList.toggle('hidden', cdpConnected);
      for (const el of Array.from(root.querySelectorAll('[data-cdp-dep="1"]'))) {
        el.classList.toggle('cdp-dimmed', !cdpConnected);
      }
      $('cdp-enable-cn').checked = st.enableCn !== false;
      $('cdp-enable-ctx').checked = st.enableContextMonitor !== false;
      $('cdp-enable-quota-badge').checked = st.enableQuotaBadge !== false;
      $('cdp-enable-process-fold').checked = st.enableProcessFold !== false;
      $('cdp-enable-reveal').checked = st.enableFileReveal !== false;

      setCollapse($('cdp-cn-reload-wrap'), Boolean(cdpConnected && ui.cnNeedsReload && st.enableCn === false));
      const cnReloadBtn = $('cdp-cn-reload-btn');
      cnReloadBtn.disabled = Boolean(ui.busyAction);
      setHtmlIfChanged(
        cnReloadBtn,
        ui.busyAction === 'reload' ? 'reloading' : 'idle',
        ui.busyAction === 'reload' ? `${SPINNER_HTML}<span>刷新中…</span>` : '立即刷新窗口'
      );

      const syncBtn = $('cdp-sync-btn');
      syncBtn.disabled = Boolean(!cdpConnected || ui.busyAction);
      syncBtn.title = cdpConnected ? '重新下发全部增强模块到当前窗口' : '开启桌面实时增强后可用';
      setHtmlIfChanged(
        syncBtn,
        ui.busyAction === 'sync' ? 'syncing' : 'idle',
        ui.busyAction === 'sync' ? `${SPINNER_HTML}<span>同步中…</span>` : '重新同步模块'
      );

      const reloadBtn = $('cdp-reload-pages-btn');
      reloadBtn.disabled = Boolean(!cdpConnected || ui.busyAction);
      reloadBtn.title = cdpConnected ? '刷新已挂载的 Antigravity 界面窗口' : '开启桌面实时增强后可用';
      setHtmlIfChanged(
        reloadBtn,
        ui.busyAction === 'reload' ? 'reloading' : 'idle',
        ui.busyAction === 'reload' ? `${SPINNER_HTML}<span>刷新中…</span>` : '刷新界面窗口'
      );

      const isMaintTab = ui.activeTab === 'maint';
      const advRestartBtn = $('cdp-restart-only-btn');
      advRestartBtn.disabled = Boolean(ui.busyAction);
      setCollapse($('cdp-adv-restart-confirm-wrap'), isMaintTab && isConfirmOpen('advRestart'), advRestartBtn);
      $('cdp-adv-confirm-restart-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      const showRestoreSc = Boolean(scConfigured && shortcuts.supported !== false);
      $('maint-secondary-links').classList.toggle('hidden', !showRestoreSc);
      const restoreScBtn = $('cdp-restore-shortcuts-btn');
      restoreScBtn.disabled = Boolean(ui.busyAction);
      setCollapse($('restore-shortcuts-confirm-wrap'), Boolean(showRestoreSc && isMaintTab && isConfirmOpen('restoreShortcuts')), restoreScBtn);
      $('restore-shortcuts-confirm-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);
      renderSyncCard(d.sync || null);

      const rel = d.release || null;
      const toolVer = d.pluginVersion || PANEL_CTRL_VERSION;
      const dictVer = cn.bundledCnVersion || '2.42.0';
      const relSuffix = rel?.pendingRestart
        ? `已更新 v${rel.installedVersion}（待重启）`
        : rel?.hasUpdate
          ? `可升级 v${rel.latestVersion}`
          : rel?.lastError
            ? '更新检查失败'
            : rel?.checkedAt > 0
              ? '已是最新'
              : '';

      $('info-client-ver').textContent = cliVer ? `Antigravity v${cliVer}` : 'Antigravity';
      $('info-plugin-ver').textContent = relSuffix ? `v${toolVer} · ${relSuffix}` : `v${toolVer}`;
      $('info-plugin-ver').title = rel?.lastError ? formatUserError(rel.lastError) : '';
      $('info-dict-ver').textContent = `v${dictVer}`;
      const chParts = [];
      if (cdpConnected) chParts.push('实时增强已连接');
      else chParts.push('未开启');
      if (scConfigured) chParts.push('快捷方式已护航');
      $('info-runtime-ch').textContent = chParts.join(' · ');
      $('info-runtime-ch').title = cdpConnected && cdp.port ? `本机通信端口 :${cdp.port}` : '';

      const diagParts = [
        cliVer ? `Antigravity v${cliVer}` : 'Antigravity',
        `工具箱 v${toolVer}`,
        `词库 v${dictVer}`,
      ];
      if (cdpConnected && cdp.port) diagParts.push(`端口 :${cdp.port}`);
      if (scConfigured) diagParts.push('快捷方式已护航');
      if (relSuffix) diagParts.push(relSuffix);
      $('cdp-diag-line').textContent = diagParts.join(' · ');

      // 卡片 2：日常功能开关
      $('cn-auto-title').checked = st.autoChineseTitle !== false;
      const titleStats = d.cnTitleStats || {};
      const pendingTitleCount = Number(titleStats.pendingEnglishCount || 0);
      const titleBusy = Boolean(ui.titlePhase === 'translating' || titleStats.translating);

      const showHistoryBanner = Boolean(titleBusy || ui.titlePhase === 'justDone' || pendingTitleCount > 0);
      setCollapse($('cn-title-history-wrap'), showHistoryBanner);
      const quietMeta = $('cn-title-quiet-meta');
      quietMeta.classList.toggle('hidden', showHistoryBanner || !titleStats.metaReady);
      const rescanLink = $('cn-rescan-titles-link');
      rescanLink.disabled = ui.titlePhase === 'scanning' || titleBusy;
      rescanLink.textContent = ui.titlePhase === 'scanning' ? '检查中…' : '重检';

      const titleInfoEl = $('cn-title-history-info');
      const titleBtnEl = $('cn-translate-history-btn');
      const titleCancelBtn = $('cn-cancel-history-btn');
      if (titleCancelBtn) titleCancelBtn.classList.toggle('hidden', !titleBusy);
      if (titleBusy) {
        titleInfoEl.textContent = ui.titleProgressText || '正在将英文历史标题译为中文…';
        setHtmlIfChanged(titleBtnEl, 'translating', `${SPINNER_HTML}<span>翻译中…</span>`);
        titleBtnEl.disabled = true;
      } else if (ui.titlePhase === 'justDone') {
        titleInfoEl.textContent = '历史英文标题已全部译为中文';
        setHtmlIfChanged(titleBtnEl, 'done', '已完成');
        titleBtnEl.disabled = true;
      } else if (pendingTitleCount > 0) {
        titleInfoEl.textContent = `发现 ${pendingTitleCount} 条英文历史标题`;
        setHtmlIfChanged(titleBtnEl, `pending:${pendingTitleCount}`, `全部译为中文 (${pendingTitleCount})`);
        titleBtnEl.disabled = false;
      }

      $('cn-lang-rule').checked = ruleOk;
      $('cn-prompt-presets').checked = st.enablePromptPresets !== false;
      $('cn-auto-translate-thinking').checked = st.autoTranslateThinking !== false;
      renderTranslateControls(st);
    }

    function getLocalMtProfileMeta(profile) {
      if (profile === 'bergamot') {
        return {
          id: 'bergamot',
          name: 'Bergamot v2.2',
          shortName: 'Bergamot',
          sizeLabel: '56 MB',
          idleHint: '极轻版离线 NMT（约 56 MB，纯应急，更新插件后保留）',
        };
      }
      return {
        id: 'hymt3',
        name: '混元 Hy-MT3 1.8B',
        shortName: 'Hy-MT3 1.8B',
        sizeLabel: '1.28 GB',
        idleHint: '腾讯第三代专用翻译模型（约 1.28 GB，支持 GPU/Ollama 加速与空闲自动卸载）',
      };
    }

    function getActiveLocalMtProfile(st) {
      const raw = String(st?.localMtProfile || '').trim().toLowerCase();
      if (raw === 'hymt3' || raw === 'bergamot') return raw;
      return st?.translateEngine === 'local' ? 'bergamot' : 'hymt3';
    }

    function getViewingLocalMtProfile(st) {
      if (ui.previewLocalMtProfile === 'hymt3' || ui.previewLocalMtProfile === 'bergamot') {
        return ui.previewLocalMtProfile;
      }
      return getActiveLocalMtProfile(st);
    }

    function getLocalMtProfileStatus(localMt, profile) {
      if (!localMt || typeof localMt !== 'object') {
        return { ready: false, downloading: false, progressPct: 0, error: '', workerRunning: false, backend: '', phase: '' };
      }
      const nested = localMt.profiles && localMt.profiles[profile];
      if (nested && typeof nested === 'object') return nested;
      if (!localMt.activeProfile || localMt.activeProfile === profile) return localMt;
      return { ready: false, downloading: false, progressPct: 0, error: '', workerRunning: false, backend: '', phase: '' };
    }

    function formatEngineShortLabel(engine, model, customModel, localProfile = 'hymt3') {
      if (engine === 'local') {
        return localProfile === 'bergamot' ? '离线模型（Bergamot v2.2）' : '离线模型（混元 Hy-MT3 1.8B）';
      }
      if (engine === 'agy') {
        const m = String(model || 'auto').trim();
        return m && m !== 'auto' ? `官方 agy（${m}）` : '官方 agy（自动推荐）';
      }
      if (engine === 'custom') {
        const cm = String(customModel || '').trim();
        return cm ? `自定义 API（${cm}）` : '自定义 API（待配置）';
      }
      return '免费在线翻译';
    }

    function formatEngineCompactLabel(engine, model, customModel, localProfile = 'hymt3') {
      if (engine === 'local') return localProfile === 'bergamot' ? 'Bergamot v2.2' : 'Hy-MT3 1.8B';
      if (engine === 'agy') {
        const m = String(model || 'auto').trim();
        return m && m !== 'auto' ? m : '官方 agy';
      }
      if (engine === 'custom') {
        const cm = String(customModel || '').trim();
        return cm || '自定义 API';
      }
      return '免费在线';
    }

    function renderAgyModelSelect(sel, curVal, list) {
      if (!sel) return;
      const optItems = [{ id: 'auto', label: '自动推荐（真实低消耗模型）' }, ...list];
      if (curVal !== 'auto' && !optItems.some((m) => m.id === curVal)) {
        const suffix = Array.isArray(ui.translateAgyModels) ? '（已下线，将自动回退）' : '';
        optItems.push({ id: curVal, label: `${curVal}${suffix}` });
      }
      const renderKey = optItems.map((m) => `${m.id}:${m.label}`).join('|');
      setHtmlIfChanged(
        sel,
        renderKey,
        optItems.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')
      );
      if (sel.value !== curVal) sel.value = curVal;
    }

    function renderTranslateControls(st) {
      const eng =
        st.translateEngine === 'local' || st.translateEngine === 'agy' || st.translateEngine === 'custom'
          ? st.translateEngine
          : 'google';
      const agyModel = typeof st.translateModel === 'string' && st.translateModel.trim() ? st.translateModel.trim() : 'auto';
      const titleEng =
        st.titleTranslateEngine === 'google' ||
        st.titleTranslateEngine === 'local' ||
        st.titleTranslateEngine === 'agy' ||
        st.titleTranslateEngine === 'custom'
          ? st.titleTranslateEngine
          : 'inherit';
      const titleAgyModel =
        typeof st.titleTranslateModel === 'string' && st.titleTranslateModel.trim() ? st.titleTranslateModel.trim() : 'auto';
      const customUrl = typeof st.customTranslateBaseUrl === 'string' ? st.customTranslateBaseUrl.trim() : '';
      const customModel = typeof st.customTranslateModel === 'string' ? st.customTranslateModel.trim() : '';
      const hasCustomKey = Boolean(st.customTranslateHasApiKey);
      const customKeyMask = typeof st.customTranslateApiKeyMask === 'string' ? st.customTranslateApiKeyMask : '';
      const localMt = ui.data?.localMt || null;

      const activeLocalProfile = getActiveLocalMtProfile(st);
      const viewLocalProfile = getViewingLocalMtProfile(st);
      const viewLocalMeta = getLocalMtProfileMeta(viewLocalProfile);
      const viewLocalSt = getLocalMtProfileStatus(localMt, viewLocalProfile);

      // 思考译中摘要 & 展开区（预览分段与已生效引擎解耦，避免点看未就绪项破坏当前可用翻译）
      $('cn-translate-engine-summary').textContent = `当前：${formatEngineShortLabel(eng, agyModel, customModel, activeLocalProfile)}`;
      const translateOpen = ui.openDrawer === 'translate';
      const cfgToggle = $('cn-translate-config-toggle');
      cfgToggle.setAttribute('aria-expanded', translateOpen ? 'true' : 'false');
      cfgToggle.textContent = translateOpen ? '收起设置' : '调整引擎';
      setCollapse($('cn-translate-opts-wrap'), translateOpen, $('cn-translate-config-toggle'));

      const viewEng = ui.previewTranslateEngine || eng;
      const seg = $('cn-translate-engine-seg');
      if (seg) seg.dataset.active = viewEng;
      for (const [id, key] of [
        ['cn-eng-btn-google', 'google'],
        ['cn-eng-btn-local', 'local'],
        ['cn-eng-btn-agy', 'agy'],
        ['cn-eng-btn-custom', 'custom'],
      ]) {
        const btn = $(id);
        if (!btn) continue;
        const on = viewEng === key;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
        btn.setAttribute('tabindex', on ? '0' : '-1');
      }
      const lmReady = Boolean(viewLocalSt?.ready);
      const lmDownloading = Boolean(viewLocalSt?.downloading || ui.localStartingDownload);
      const anyLocalDownloading = Boolean(
        ui.localStartingDownload ||
        localMt?.downloading ||
        localMt?.profiles?.hymt3?.downloading ||
        localMt?.profiles?.bergamot?.downloading
      );
      const isPreviewOnly = Boolean(
        (ui.previewTranslateEngine && ui.previewTranslateEngine !== eng) ||
        (viewEng === 'local' && ui.previewLocalMtProfile && ui.previewLocalMtProfile !== activeLocalProfile)
      );
      $('cn-translate-engine-hint').textContent = isPreviewOnly
        ? viewEng === 'local'
          ? `预览 ${viewLocalMeta.shortName}：下载完成后自动切换，当前仍由原引擎翻译`
          : '预览配置：点击「保存配置」后正式切换，当前仍由原引擎翻译'
        : viewEng === 'google'
          ? lmReady
            ? `免费接口高峰期可能限额，建议切换已就绪的 ${viewLocalMeta.shortName}`
            : '免费接口高峰期可能限额，推荐混元 Hy-MT3 1.8B（高质离线无限额）'
          : viewEng === 'local'
            ? viewLocalProfile === 'hymt3'
              ? '腾讯混元第三代 1.8B 专用翻译模型，支持 GPU / Ollama 加速与自动卸载'
              : '纯本机极轻 NMT（56 MB），免密钥无限额，如需高准确度可切至 Hy-MT3 1.8B'
            : viewEng === 'agy'
              ? '使用官方 agy 实时校验可用模型'
              : '支持本机 Ollama 与兼容 OpenAI 接口';

      $('cn-translate-local-panel').classList.toggle('hidden', viewEng !== 'local');
      $('cn-translate-agy-panel').classList.toggle('hidden', viewEng !== 'agy');
      $('cn-translate-custom-panel').classList.toggle('hidden', viewEng !== 'custom');

      // 本地离线模型档位与状态区
      const lmProfSel = $('cn-local-mt-profile');
      if (lmProfSel) {
        if (lmProfSel.value !== viewLocalProfile) lmProfSel.value = viewLocalProfile;
        lmProfSel.disabled = anyLocalDownloading || ui.translateOp === 'removingLocal';
      }
      const lmPct = Math.max(0, Math.min(100, Number(viewLocalSt?.progressPct || 0)));
      const lmBadge = $('cn-local-mt-badge');
      lmBadge.textContent = lmDownloading
        ? `下载中 ${lmPct}%`
        : lmReady
          ? viewLocalSt?.backend === 'ollama'
            ? '已就绪 · Ollama'
            : viewLocalProfile === 'hymt3'
              ? `已就绪 · ${viewLocalSt?.backend || viewLocalMeta.sizeLabel}`
              : '已就绪 · 56 MB'
          : '未下载';
      const lmProgWrap = $('cn-local-mt-progress-wrap');
      lmProgWrap.classList.toggle('hidden', !lmDownloading);
      lmProgWrap.setAttribute('aria-valuenow', String(lmPct));
      const lmFill = $('cn-local-mt-progress-fill');
      const lmIndet = Boolean(lmDownloading && lmPct <= 0);
      lmFill.classList.toggle('is-indeterminate', lmIndet);
      const progVal = String(lmPct / 100);
      if (typeof lmFill.style.setProperty === 'function') lmFill.style.setProperty('--progress', progVal);
      else lmFill.style['--progress'] = progVal;
      const lmDlBtn = $('cn-local-mt-download-btn');
      lmDlBtn.classList.toggle('hidden', lmReady && !lmDownloading);
      lmDlBtn.disabled = lmDownloading;
      lmDlBtn.textContent = lmDownloading
        ? `下载中 ${lmPct}%…`
        : `下载 ${viewLocalMeta.shortName} (${viewLocalMeta.sizeLabel})`;
      const lmCancelBtn = $('cn-local-mt-cancel-btn');
      lmCancelBtn.classList.toggle('hidden', !lmDownloading);
      const lmTestBtn = $('cn-local-mt-test-btn');
      lmTestBtn.classList.toggle('hidden', !lmReady || lmDownloading);
      const translateOpBusy = ui.translateOp !== 'idle';
      lmTestBtn.disabled = translateOpBusy;
      lmTestBtn.textContent = ui.translateOp === 'testingLocal' ? '测试中…' : '测试翻译';
      const lmRmBtn = $('cn-local-mt-remove-btn');
      const canRemoveFiles = Boolean(lmReady && !lmDownloading && viewLocalSt?.backend !== 'ollama');
      lmRmBtn.classList.toggle('hidden', !canRemoveFiles);
      lmRmBtn.disabled = translateOpBusy;
      lmRmBtn.textContent = ui.translateOp === 'removingLocal' ? '删除中…' : '删除模型';
      const lmStatusEl = $('cn-translate-local-status');
      if (ui.localStatusMsg) {
        lmStatusEl.textContent = ui.localStatusMsg;
      } else if (lmDownloading) {
        if (viewLocalProfile === 'hymt3') {
          const phaseLabel = viewLocalSt?.phase === 'runtime' ? 'llama.cpp 推理运行时' : '混元 Hy-MT3 1.8B 权重';
          lmStatusEl.textContent = `正在下载 ${phaseLabel}并校验 SHA-256：${lmPct}%（支持镜像自动回退）`;
        } else {
          lmStatusEl.textContent = `正在下载 Bergamot 离线小模型并校验完整性：${lmPct}%`;
        }
      } else if (viewLocalSt?.error) {
        lmStatusEl.textContent = `异常：${formatUserError(viewLocalSt.error)}`;
      } else if (lmReady) {
        if (viewLocalSt?.backend === 'ollama') {
          lmStatusEl.textContent = `已就绪 · 自动复用本机 Ollama 模型（${viewLocalSt.ollamaModel || 'Hy-MT3'}），零额外占盘`;
        } else if (viewLocalProfile === 'hymt3') {
          lmStatusEl.textContent = viewLocalSt?.workerRunning
            ? `已就绪 · Hy-MT3 1.8B 运行中（${viewLocalSt.backend || '本地'}，空闲 5 分钟自动卸载）`
            : `已就绪 · 首次翻译约 1 秒按需拉起（${viewLocalSt.backend || '本地'}，空闲 5 分钟释放显存/内存）`;
        } else {
          lmStatusEl.textContent = viewLocalSt?.workerRunning
            ? '已就绪 · Bergamot 离线引擎运行中（空闲 5 分钟自动释放内存）'
            : '已就绪 · 首次翻译约 0.2 秒热启，无限额免密钥';
        }
      } else {
        lmStatusEl.textContent = viewLocalMeta.idleHint;
      }
      if (anyLocalDownloading && !ui.localPollTimer) {
        startLocalMtPolling();
      } else if (!anyLocalDownloading && ui.localPollTimer) {
        stopLocalMtPolling();
      }

      const agyList = Array.isArray(ui.translateAgyModels) ? ui.translateAgyModels : [];
      renderAgyModelSelect($('cn-translate-agy-model'), agyModel, agyList);
      $('cn-translate-agy-refresh').disabled = ui.translateAgyLoading;
      $('cn-translate-agy-refresh').textContent = ui.translateAgyLoading ? '刷新中…' : '刷新模型';
      $('cn-translate-agy-test').disabled = translateOpBusy;
      $('cn-translate-agy-test').textContent = ui.translateOp === 'testingAgy' ? '测试中…' : '测试翻译';

      const agyStatusEl = $('cn-translate-agy-status');
      if (ui.agyStatusMsg) {
        agyStatusEl.textContent = ui.agyStatusMsg;
      } else if (ui.translateAgyError) {
        agyStatusEl.textContent = ui.translateAgyError;
      } else if (Array.isArray(ui.translateAgyModels)) {
        const staleWarn =
          agyModel !== 'auto' && !agyList.some((m) => m.id === agyModel)
            ? `（当前所选 ${agyModel} 已不在列表，将自动回退可用模型）`
            : '';
        agyStatusEl.textContent = `已校验 ${agyList.length} 个可用模型${staleWarn}`;
      } else {
        agyStatusEl.textContent = '实时校验本机可用模型，避免调用已下线模型';
      }

      // 自定义 API 表单（用户正在编辑时不覆盖草稿）
      const sig = `${customUrl}|${customModel}`;
      const urlInput = $('cn-custom-base-url');
      const modelInput = $('cn-custom-model-input');
      const activeEl = root.activeElement || document.activeElement;
      if (!ui.customFormDirty && ui.customHydratedSig !== sig) {
        if (activeEl !== urlInput) urlInput.value = customUrl;
        if (activeEl !== modelInput) modelInput.value = customModel;
        ui.customHydratedSig = sig;
      }
      const keyBadge = $('cn-custom-key-badge');
      const keyClear = $('cn-custom-key-clear');
      keyBadge.classList.toggle('hidden', !hasCustomKey);
      keyClear.classList.toggle('hidden', !hasCustomKey);
      if (hasCustomKey) {
        keyBadge.textContent = `已保存 ${customKeyMask || '••••'}`;
      }

      const customSel = $('cn-custom-model-select');
      const customModels = Array.isArray(ui.customModels) ? ui.customModels : [];
      customSel.classList.toggle('hidden', customModels.length === 0);
      if (customModels.length > 0) {
        const renderKey = customModels.map((m) => `${m.id}:${m.label}`).join('|');
        setHtmlIfChanged(
          customSel,
          renderKey,
          customModels.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')
        );
        const curDraftModel = String(modelInput.value || '').trim();
        if (curDraftModel && customModels.some((m) => m.id === curDraftModel) && customSel.value !== curDraftModel) {
          customSel.value = curDraftModel;
        }
      }

      $('cn-custom-fetch-models').disabled = translateOpBusy;
      $('cn-custom-fetch-models').textContent = ui.translateOp === 'fetchingCustom' ? '拉取中…' : '拉取模型';
      $('cn-custom-save-btn').disabled = translateOpBusy;
      $('cn-custom-save-btn').textContent = ui.translateOp === 'savingCustom' ? '保存中…' : '保存配置';
      $('cn-custom-test-btn').disabled = translateOpBusy;
      $('cn-custom-test-btn').textContent = ui.translateOp === 'testingCustom' ? '测试中…' : '保存并测试';
      $('cn-translate-custom-status').textContent =
        ui.customStatusMsg ||
        (customUrl && customModel
          ? `当前已保存：${customModel}（${customUrl}）`
          : '先填接口地址并点击「拉取模型」，选定模型后再保存');

      const trConfirmOpen = Boolean(translateOpen && isConfirmOpen('translateDanger') && ui.pendingTranslateConfirm);
      setCollapse($('translate-danger-confirm-wrap'), trConfirmOpen, ui.confirmOpenerEl);
      if (trConfirmOpen) {
        const isRmModel = ui.pendingTranslateConfirm === 'removeLocalMt';
        const otherProfile = viewLocalProfile === 'hymt3' ? 'bergamot' : 'hymt3';
        const otherReady = Boolean(getLocalMtProfileStatus(localMt, otherProfile)?.ready);
        const willFallback = isRmModel && (eng === 'local' || titleEng === 'local') && viewLocalProfile === activeLocalProfile && !otherReady;
        $('translate-danger-confirm-text').textContent = isRmModel
          ? willFallback
            ? `将删除约 ${viewLocalMeta.sizeLabel} 的 ${viewLocalMeta.name} 离线文件，当前翻译引擎会自动切回「免费在线翻译」。`
            : `将删除约 ${viewLocalMeta.sizeLabel} 的 ${viewLocalMeta.name} 离线文件，之后需要时可重新下载。`
          : '将永久移除已保存的自定义 API 密钥（已隐藏无法找回），之后如需使用需要重新填写。';
        $('translate-danger-confirm-btn').textContent = isRmModel ? '确认删除模型' : '确认移除密钥';
        $('translate-danger-confirm-btn').disabled = Boolean(translateOpBusy || !ui.confirmArmed);
      }

      // 对话标题引擎摘要 & 展开区
      const titleTagEl = $('cn-title-engine-tag');
      if (titleEng === 'inherit') {
        titleTagEl.textContent = formatEngineCompactLabel(eng, agyModel, customModel, activeLocalProfile);
        titleTagEl.title = `跟随思考译中：${formatEngineShortLabel(eng, agyModel, customModel, activeLocalProfile)}`;
      } else {
        titleTagEl.textContent = formatEngineCompactLabel(titleEng, titleAgyModel, customModel, activeLocalProfile);
        titleTagEl.title = `标题独立引擎：${formatEngineShortLabel(titleEng, titleAgyModel, customModel, activeLocalProfile)}`;
      }
      const titleEngineOpen = ui.openDrawer === 'titleEngine';
      const titleToggle = $('cn-title-engine-toggle');
      titleToggle.setAttribute('aria-expanded', titleEngineOpen ? 'true' : 'false');
      titleToggle.textContent = titleEngineOpen ? '收起' : '调整';
      setCollapse($('cn-title-engine-wrap'), titleEngineOpen, titleToggle);

      const titleEngSel = $('cn-title-engine-select');
      if (titleEngSel && titleEngSel.value !== titleEng) titleEngSel.value = titleEng;
      $('cn-title-agy-model-row').classList.toggle('hidden', titleEng !== 'agy');
      renderAgyModelSelect($('cn-title-agy-model-select'), titleAgyModel, agyList);
      const activeProfSt = getLocalMtProfileStatus(localMt, activeLocalProfile);
      const activeProfMeta = getLocalMtProfileMeta(activeLocalProfile);
      $('cn-title-engine-note').textContent =
        titleEng === 'inherit'
          ? `当前跟随思考译中：${formatEngineShortLabel(eng, agyModel, customModel, activeLocalProfile)}`
          : titleEng === 'local'
            ? activeProfSt?.ready
              ? `使用 ${activeProfMeta.name}（免密钥、无限额、本地离线译名）`
              : `尚未下载 ${activeProfMeta.name}，请在下方点击「下载」`
            : titleEng === 'agy'
              ? '走官方 agy 实时校验模型，后台自动将英文标题译为中文'
              : titleEng === 'custom'
                ? customUrl && customModel
                  ? `复用下方自定义 API：${customModel}`
                  : '尚未配置自定义 API，请在下方「调整引擎 → 自定义 API」完成保存'
                : '使用免费在线翻译（批量补译较多时可能触发限额）';

      if ((translateOpen && viewEng === 'agy') || (titleEngineOpen && titleEng === 'agy')) {
        void loadTranslateAgyModels();
      }
    }

    function renderSyncCard(sync) {
      const s = sync || { enabled: false, backend: 'local', role: 'primary', pendingCold: { hasPending: false } };
      const enabled = Boolean(s.enabled);
      const backend = s.backend === 'gdrive' ? 'gdrive' : 'local';
      const viewBackend = ui.previewSyncBackend || backend;
      const role = s.role === 'secondary' ? 'secondary' : 'primary';
      const pendingCold = s.pendingCold || {};
      const busySync = Boolean(ui.syncBusy || s.syncing);

      const syncToggle = $('sync-enabled-toggle');
      syncToggle.checked = enabled;
      syncToggle.disabled = busySync;
      setCollapse($('sync-body-wrap'), enabled);
      if (enabled && !ui.syncDirHintsLoaded) {
        ui.syncDirHintsLoaded = true;
        void loadCloudSyncDirHints();
      }

      const badge = $('sync-status-badge');
      badge.className = 'inline-badge';
      if (!enabled) {
        badge.textContent = '未开启';
      } else if (busySync) {
        badge.classList.add('accent');
        badge.textContent = '同步中';
      } else if (s.lastError) {
        badge.classList.add('err');
        badge.textContent = '异常';
      } else if (pendingCold.hasPending) {
        badge.classList.add('warn');
        badge.textContent = '待重启应用';
      } else if (s.pendingDirty) {
        badge.classList.add('accent');
        badge.textContent = '待收尾推送';
      } else if (s.lastRevision > 0) {
        badge.classList.add('ok');
        badge.textContent = `已同步 · v${s.lastRevision}`;
      } else if (s.configured) {
        badge.classList.add('accent');
        badge.textContent = '待首次同步';
      } else {
        badge.classList.add('warn');
        badge.textContent = '待配置';
      }

      const subEl = $('sync-card-sub');
      if (!enabled) {
        subEl.textContent = '零私有云 · 本地云盘或 Google Drive 隐藏空间';
      } else {
        const bName = backend === 'gdrive' ? 'Google Drive' : '本地云盘';
        const rName = role === 'secondary' ? '副机' : '主机';
        const verPart = s.lastRevision > 0 ? `v${s.lastRevision}` : '未初始化';
        subEl.textContent = `${bName} · ${rName} · ${verPart}`;
      }

      const bSeg = $('sync-backend-seg');
      bSeg.dataset.active = viewBackend;
      const bLocalBtn = $('sync-backend-local-btn');
      const bGdriveBtn = $('sync-backend-gdrive-btn');
      bLocalBtn.classList.toggle('on', viewBackend === 'local');
      bLocalBtn.setAttribute('aria-checked', viewBackend === 'local' ? 'true' : 'false');
      bLocalBtn.setAttribute('tabindex', viewBackend === 'local' ? '0' : '-1');
      bLocalBtn.disabled = busySync;
      bGdriveBtn.classList.toggle('on', viewBackend === 'gdrive');
      bGdriveBtn.setAttribute('aria-checked', viewBackend === 'gdrive' ? 'true' : 'false');
      bGdriveBtn.setAttribute('tabindex', viewBackend === 'gdrive' ? '0' : '-1');
      bGdriveBtn.disabled = busySync;

      const rSeg = $('sync-role-seg');
      rSeg.dataset.active = role;
      const rPrimBtn = $('sync-role-primary-btn');
      const rSecBtn = $('sync-role-secondary-btn');
      rPrimBtn.classList.toggle('on', role === 'primary');
      rPrimBtn.setAttribute('aria-checked', role === 'primary' ? 'true' : 'false');
      rPrimBtn.setAttribute('tabindex', role === 'primary' ? '0' : '-1');
      rPrimBtn.disabled = busySync;
      rSecBtn.classList.toggle('on', role === 'secondary');
      rSecBtn.setAttribute('aria-checked', role === 'secondary' ? 'true' : 'false');
      rSecBtn.setAttribute('tabindex', role === 'secondary' ? '0' : '-1');
      rSecBtn.disabled = busySync;

      $('sync-local-box').classList.toggle('hidden', viewBackend !== 'local');
      $('sync-gdrive-box').classList.toggle('hidden', viewBackend !== 'gdrive');

      const chipsEl = $('sync-dir-chips');
      const hints = Array.isArray(ui.syncDirHints) ? ui.syncDirHints : [];
      chipsEl.classList.toggle('hidden', hints.length === 0);
      if (hints.length > 0) {
        const chipKey = hints.map((h) => `${h.id}:${h.path}`).join('|');
        setHtmlIfChanged(
          chipsEl,
          chipKey,
          hints
            .map(
              (h) =>
                `<button type="button" class="mini-chip" data-sync-dir-hint="${esc(h.path)}" title="${esc(h.path)}">${esc(h.label)}</button>`
            )
            .join('')
        );
      }

      const activeEl = root.activeElement || document.activeElement;
      const localDirInput = $('sync-local-dir-input');
      const gdriveIdInput = $('sync-gdrive-client-id');
      const hydSig = `${s.localDir || ''}|${s.gdriveClientId || ''}`;
      if (!ui.syncFormDirty && ui.syncHydratedSig !== hydSig) {
        if (activeEl !== localDirInput) localDirInput.value = s.localDir || '';
        if (activeEl !== gdriveIdInput) gdriveIdInput.value = s.gdriveClientId || '';
        ui.syncHydratedSig = hydSig;
      }
      $('sync-local-save-btn').disabled = busySync;

      const gdAuth = Boolean(s.gdriveAuthorized);
      const gdPending = Boolean(s.oauthPending);
      $('sync-gdrive-auth-btn').disabled = busySync;
      $('sync-gdrive-auth-btn').textContent = gdPending ? '等待浏览器授权…' : gdAuth ? '重新授权' : '登录 Google Drive';
      $('sync-gdrive-open-url-btn').classList.toggle('hidden', !gdPending || !s.oauthAuthUrl);
      $('sync-gdrive-cancel-btn').classList.toggle('hidden', !gdPending);
      $('sync-gdrive-logout-btn').classList.toggle('hidden', !gdAuth);
      $('sync-gdrive-status-line').textContent = gdAuth
        ? '已授权 Google Drive 专用隐藏空间（凭据仅加密存在本机）'
        : gdPending
          ? '已在浏览器打开授权页，完成后将自动更新状态；如需放弃可点「取消授权」'
          : '仅存放在 Google Drive 专用隐藏空间，不会出现在你的网盘文件列表里';

      const hasPwd = Boolean(s.hasPassphrase);
      $('sync-e2ee-badge').textContent = hasPwd ? '已加密保护' : '未设置';
      $('sync-passphrase-clear-btn').classList.toggle('hidden', !hasPwd);
      $('sync-passphrase-save-btn').disabled = busySync;

      const opDisabled = Boolean(busySync || !s.configured);
      const pushBtn = $('sync-push-btn');
      const pullBtn = $('sync-pull-btn');
      pushBtn.className = role === 'secondary' ? 'secondary-btn sm' : 'primary-btn sm';
      pullBtn.className = role === 'secondary' ? 'primary-btn sm' : 'secondary-btn sm';
      pushBtn.disabled = opDisabled;
      pullBtn.disabled = opDisabled;
      setHtmlIfChanged(
        pushBtn,
        ui.syncActiveOp === 'push' ? 'pushing' : 'idle',
        ui.syncActiveOp === 'push' ? `${SPINNER_HTML}<span>推送中…</span>` : '立即推送'
      );
      setHtmlIfChanged(
        pullBtn,
        ui.syncActiveOp === 'pull' ? 'pulling' : 'idle',
        ui.syncActiveOp === 'pull' ? `${SPINNER_HTML}<span>拉取中…</span>` : '立即拉取'
      );

      const snapshotsOpen = ui.openDrawer === 'syncSnapshots';
      const snapToggle = $('sync-snapshots-toggle-btn');
      snapToggle.disabled = opDisabled;
      snapToggle.setAttribute('aria-expanded', snapshotsOpen ? 'true' : 'false');
      snapToggle.textContent = snapshotsOpen ? '收起快照' : '快照回滚';

      const pendingBlobCount = Number(pendingCold.pendingPluginBlobsCount || 0);
      const hasColdFileOrCfg = Boolean(pendingCold.hasColdConfig || pendingCold.lockedFileCount > 0 || pendingBlobCount > 0);
      const missingMpCount = (pendingCold.missingMarketplace || []).length;
      const showCold = Boolean(enabled && pendingCold.hasPending);
      setCollapse($('sync-pending-cold-wrap'), showCold);
      if (showCold) {
        const parts = [];
        if (pendingCold.hasColdConfig) parts.push('客户端设置白名单');
        if (pendingCold.lockedFileCount > 0) parts.push(`${pendingCold.lockedFileCount} 个占用中文件`);
        if (pendingBlobCount > 0) parts.push(`${pendingBlobCount} 个原生插件待更新`);
        if (missingMpCount > 0) parts.push(`${missingMpCount} 个市场插件待补装`);
        $('sync-pending-cold-text').textContent = `待重启应用（v${pendingCold.sourceRevision}）：${parts.join('、') || '配置更新'}`;
        $('sync-cold-restart-confirm-text').textContent = missingMpCount > 0
          ? `将平滑关闭 Antigravity，重启时自动备份并合并客户端设置与插件，并补装 ${missingMpCount} 个官方市场插件；有未保存内容不会强制关闭。`
          : '将平滑关闭 Antigravity，重启时自动备份并合并客户端设置与插件文件；有未保存内容不会强制关闭。';
      }
      const coldBtnBusy = Boolean(busySync || ui.busyAction);
      const restartApplyBtn = $('sync-restart-apply-btn');
      restartApplyBtn.classList.toggle('hidden', !hasColdFileOrCfg);
      restartApplyBtn.disabled = coldBtnBusy;
      const applyColdBtn = $('sync-apply-cold-btn');
      applyColdBtn.textContent = hasColdFileOrCfg ? '立即覆盖写入' : '立即补装插件';
      applyColdBtn.disabled = coldBtnBusy;
      $('sync-dismiss-cold-btn').disabled = coldBtnBusy;
      const coldConfirmOpen = Boolean(showCold && hasColdFileOrCfg && ui.activeTab === 'maint' && isConfirmOpen('syncColdRestart'));
      setCollapse($('sync-cold-restart-confirm-wrap'), coldConfirmOpen, restartApplyBtn);
      $('sync-cold-restart-confirm-btn').disabled = Boolean(coldBtnBusy || !ui.confirmArmed);

      const syncDangerOpen = Boolean(enabled && ui.activeTab === 'maint' && isConfirmOpen('syncDanger') && ui.pendingSyncConfirm);
      setCollapse($('sync-danger-confirm-wrap'), syncDangerOpen, ui.confirmOpenerEl);
      if (syncDangerOpen) {
        const cfg = describeSyncDangerConfirm(ui.pendingSyncConfirm);
        $('sync-danger-confirm-text').textContent = cfg.text;
        $('sync-danger-confirm-btn').textContent = cfg.confirmLabel;
        $('sync-danger-confirm-btn').disabled = Boolean(coldBtnBusy || !ui.confirmArmed);
      }

      setCollapse($('sync-snapshots-wrap'), Boolean(enabled && snapshotsOpen), $('sync-snapshots-toggle-btn'));
      const snapListEl = $('sync-snapshots-list');
      if (snapshotsOpen) {
        if (ui.syncSnapshotsPhase === 'loading') {
          setHtmlIfChanged(snapListEl, 'loading', '<div class="diag-line">正在读取云端历史快照…</div>');
        } else if (ui.syncSnapshotsPhase === 'error') {
          const errKey = `err:${ui.syncSnapshotsError}`;
          setHtmlIfChanged(
            snapListEl,
            errKey,
            `<div class="sync-snap-item"><span class="sync-snap-meta">读取失败：${esc(ui.syncSnapshotsError || '请重试')}</span><button type="button" class="secondary-btn xs" data-sync-snapshots-retry="1">重试</button></div>`
          );
        } else {
          const list = Array.isArray(ui.syncSnapshots) ? ui.syncSnapshots : [];
          const renderKey = list.map((x) => `${x.snapshotId}:${x.revision}`).join('|') || 'empty';
          if (list.length === 0) {
            setHtmlIfChanged(snapListEl, renderKey, '<div class="diag-line">云端暂无历史快照</div>');
          } else {
            setHtmlIfChanged(
              snapListEl,
              renderKey,
              list
                .map((snap) => {
                  const when = snap.createdAt ? String(snap.createdAt).replace('T', ' ').slice(0, 16) : '';
                  const label = `v${snap.revision} · ${snap.deviceName || '设备'} · ${when}`;
                  return `<div class="sync-snap-item"><span class="sync-snap-meta" title="${esc(label)}">${esc(label)}</span><button type="button" class="secondary-btn xs" data-sync-rollback="${esc(snap.snapshotId)}" data-sync-rollback-label="${esc(label)}">回滚</button></div>`;
                })
                .join('')
            );
          }
        }
      }

      const lr = pendingCold.lastResult || null;
      let coldReceiptMsg = '';
      if (lr && lr.appliedAt) {
        const lrMs = Date.parse(lr.appliedAt) || 0;
        if (lr.ok === false) {
          coldReceiptMsg = `上次重启应用失败：${formatUserError(lr.error, '请重试')}`;
        } else if (!s.lastSyncAt || lrMs >= s.lastSyncAt - 5000) {
          const bits = [];
          const cfgCount = (lr.changedSettings?.length || 0) + (lr.changedPluginFlags?.length || 0);
          if (cfgCount > 0) bits.push(`合并 ${cfgCount} 项配置`);
          if ((lr.appliedFiles?.length || 0) > 0) bits.push(`写入 ${lr.appliedFiles.length} 个占用文件`);
          if ((lr.appliedBinaryPlugins?.length || 0) > 0) bits.push(`更新 ${lr.appliedBinaryPlugins.length} 个原生插件`);
          if ((lr.installedPlugins?.length || 0) > 0) bits.push(`补装 ${lr.installedPlugins.length} 个插件`);
          if ((lr.failedPlugins?.length || 0) > 0) {
            const firstFail = lr.failedPlugins[0];
            bits.push(`${lr.failedPlugins.length} 个插件未装（${firstFail?.id || ''}）`);
          }
          coldReceiptMsg = `已应用 v${lr.sourceRevision || s.lastRevision}（${bits.join('、') || '配置已就绪'}）`;
        }
      }

      const binaryList = Array.isArray(s.binaryPlugins) ? s.binaryPlugins : [];
      const binaryNote =
        binaryList.length > 0
          ? ` · 含 ${binaryList.length} 个原生插件（${binaryList.map((x) => (x.runtimeHint ? `${x.id}·${x.runtimeHint}` : x.id)).join('、')}）`
          : '';
      const skippedList = Array.isArray(s.skippedPlugins) ? s.skippedPlugins : [];
      const skippedNote =
        skippedList.length > 0
          ? ` · 已跳过 ${skippedList.length} 个外部路径插件（${skippedList.map((x) => x.id).join('、')}）`
          : '';
      const previewNote =
        ui.previewSyncBackend && ui.previewSyncBackend !== backend
          ? `预览「${ui.previewSyncBackend === 'gdrive' ? 'Google Drive' : '本地云盘目录'}」配置：完成保存或登录后才会切换，不影响当前同步。`
          : '';

      $('sync-diag-line').textContent =
        previewNote ||
        ui.syncStatusMsg ||
        (s.lastError ? formatUserError(s.lastError) : '') ||
        (s.pendingDirty
          ? '检测到本地变更，将在 15 秒后自动推送（关闭客户端时也会自动收尾）'
          : coldReceiptMsg
            ? `${coldReceiptMsg}${binaryNote}${skippedNote}`
            : s.lastSyncAt > 0
              ? `上次同步：${new Date(s.lastSyncAt).toLocaleString()} · 退出自动收尾 · 保留 20 代快照${binaryNote}${skippedNote}`
              : '开启后自动同步规则、技能、提示词预设与自研插件，零额外额度消耗');
    }

    function describeSyncDangerConfirm(info) {
      const kind = info?.kind || '';
      if (kind === 'syncForcePush') {
        return {
          text: '当前设备角色为「副机」，强制推送将用本机内容覆盖云端最新版本，请确认本机配置是最新的。',
          confirmLabel: '确认覆盖推送',
        };
      }
      if (kind === 'syncRollback') {
        return {
          text: `将把本机规则、技能、提示词预设与同步配置恢复至「${info?.label || '该历史版本'}」，覆盖当前本地修改。`,
          confirmLabel: '确认回滚',
        };
      }
      if (kind === 'syncDirectApplyCold') {
        return {
          text: '客户端正在运行中，立即覆盖写入可能与正在打开的设置产生冲突（推荐优先使用「重启并应用」）。确认仍要直接写入？',
          confirmLabel: '立即覆盖写入',
        };
      }
      if (kind === 'syncDismissCold') {
        return {
          text: '将放弃本次已下载但未应用的设置与插件变更，稍后如需恢复请重新点击「立即拉取」。',
          confirmLabel: '确认放弃暂存',
        };
      }
      if (kind === 'syncLogoutGdrive') {
        return {
          text: '将解除 Google Drive 授权并清除本机保存的登录凭据，之后需要重新授权才能同步。',
          confirmLabel: '确认解除授权',
        };
      }
      return {
        text: '将移除本机保存的加密同步主密码，后续同步将不再解密或上传敏感密钥。',
        confirmLabel: '确认移除密码',
      };
    }

    async function loadCloudSyncDirHints() {
      try {
        const res = await apiPost('/api/sync/action', { op: 'detectDirs' });
        if (destroyed) return;
        const dirs = Array.isArray(res?.syncResult?.dirs) ? res.syncResult.dirs : [];
        ui.syncDirHints = dirs;
        if (ui.data) renderSyncCard(ui.data.sync || null);
      } catch {
        ui.syncDirHints = [];
      }
    }

    const LONG_SYNC_OP_LABELS = {
      push: '正在打包并推送快照与原生插件包',
      pull: '正在从云端拉取快照与原生插件包',
      rollback: '正在回滚历史快照',
      installMarketplace: '正在补装官方市场插件',
    };

    async function runSyncAction(payload, okToast = '') {
      if (ui.syncBusy) return null;
      const op = String(payload?.op || '');
      ui.syncBusy = true;
      ui.syncActiveOp = op;
      ui.syncStatusMsg = '';
      if (op === 'snapshots') {
        ui.syncSnapshotsPhase = 'loading';
        ui.syncSnapshotsError = '';
      }
      if (ui.data) renderSyncCard(ui.data.sync || null);
      const token = beginStateMutation();
      try {
        const isLongOp = Object.prototype.hasOwnProperty.call(LONG_SYNC_OP_LABELS, op);
        const reqPayload = isLongOp ? { ...payload, async: true } : payload;
        let res = await apiPost('/api/sync/action', reqPayload);
        if (destroyed) return null;

        if (res?.syncResult?.async && res?.syncResult?.job?.id) {
          const jobId = res.syncResult.job.id;
          const baseLabel = LONG_SYNC_OP_LABELS[op] || '正在执行云同步';
          const startedAt = Number(res.syncResult.job.startedAt || Date.now());
          const deadline = Date.now() + 10 * 60 * 1000;
          let consecutiveErrors = 0;

          while (!destroyed) {
            const job = res?.syncResult?.job;
            if (job?.status === 'done') {
              res = {
                ...res,
                syncResult: { ok: true, result: job.result, sync: res?.syncResult?.sync || res?.sync },
              };
              ui.syncStatusMsg = '';
              break;
            }
            if (job?.status === 'error') {
              throw new Error(job.error || '云同步操作失败');
            }
            if (!job) {
              throw new Error('云同步后台任务状态丢失，请刷新后重试');
            }
            if (Date.now() > deadline) {
              throw new Error('云同步等待超时（已超过 10 分钟），请检查网络连接后重试');
            }
            const elapsedSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
            ui.syncStatusMsg =
              elapsedSec >= 3 ? `${baseLabel}…（已用 ${elapsedSec} 秒）` : `${baseLabel}…`;
            if (ui.data) renderSyncCard(res?.sync || ui.data.sync || null);
            await new Promise((r) => setTimeout(r, 1000));
            if (destroyed) return null;
            try {
              res = await apiPost('/api/sync/action', { op: 'jobStatus', jobId });
              consecutiveErrors = 0;
            } catch (pollErr) {
              consecutiveErrors += 1;
              if (consecutiveErrors >= 3) throw pollErr;
            }
          }
          if (destroyed) return null;
        }

        if (token === stateEpoch) {
          ui.data = res;
          if (res.etag) ui.etag = res.etag;
        }
        const sr = res?.syncResult || {};
        if (op === 'snapshots') {
          ui.syncSnapshots = Array.isArray(sr.snapshots) ? sr.snapshots : [];
          ui.syncSnapshotsPhase = 'ready';
          ui.syncSnapshotsError = '';
        } else if (Array.isArray(sr.snapshots)) {
          ui.syncSnapshots = sr.snapshots;
        }
        if (okToast) toast(okToast, 'success');
        renderClientView();
        return res;
      } catch (err) {
        if (!destroyed) {
          const cleanErr = formatUserError(err, '云同步操作失败，请稍后重试');
          if (op === 'snapshots') {
            ui.syncSnapshotsPhase = 'error';
            ui.syncSnapshotsError = cleanErr;
          } else {
            ui.syncStatusMsg = cleanErr;
            toast(cleanErr, 'error');
          }
          if (ui.data) renderSyncCard(ui.data.sync || null);
        }
        return null;
      } finally {
        ui.syncBusy = false;
        ui.syncActiveOp = '';
        if (!destroyed && ui.data) renderSyncCard(ui.data.sync || null);
      }
    }

    function stopLocalMtPolling() {
      if (ui.localPollTimer) {
        clearInterval(ui.localPollTimer);
        ui.localPollTimer = null;
      }
    }

    function startLocalMtPolling() {
      if (ui.localPollTimer || destroyed) return;
      ui.localPollFailStreak = 0;
      ui.localPollTimer = setInterval(async () => {
        if (destroyed) {
          stopLocalMtPolling();
          return;
        }
        if (localMtPollInFlight) return;
        localMtPollInFlight = true;
        try {
          const curSt = ui.data?.cnToolkit?.state || {};
          const targetProfile = getViewingLocalMtProfile(curSt);
          const meta = getLocalMtProfileMeta(targetProfile);
          const st = await apiPost('/api/translate/local', { op: 'status', profile: targetProfile });
          if (destroyed) return;
          ui.localPollFailStreak = 0;
          if (ui.data) ui.data.localMt = st;
          const profSt = getLocalMtProfileStatus(st, targetProfile);
          if (!profSt?.downloading) {
            stopLocalMtPolling();
            if (profSt?.ready) {
              ui.localStatusMsg = `${meta.name} 已下载并校验完成`;
              if (ui.previewTranslateEngine === 'local' || ui.previewLocalMtProfile === targetProfile) {
                ui.previewTranslateEngine = '';
                ui.previewLocalMtProfile = '';
                void saveCnSetting(
                  { translateEngine: 'local', localMtProfile: targetProfile },
                  `${meta.name} 已就绪并自动启用`
                );
              } else {
                toast(`${meta.name} 已就绪`, 'success');
              }
            } else if (profSt?.error) {
              const cleanErr = formatUserError(profSt.error, '下载失败，请稍后重试');
              ui.localStatusMsg = `下载失败：${cleanErr}`;
              toast(`${meta.shortName} 下载失败：${cleanErr}`, 'error');
            }
          }
          if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
        } catch {
          ui.localPollFailStreak += 1;
          if (ui.localPollFailStreak >= 3) {
            stopLocalMtPolling();
            ui.localStatusMsg = '进度获取中断，请刷新状态确认是否下载完成';
            if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
          }
        } finally {
          localMtPollInFlight = false;
        }
      }, 650);
    }

    async function startLocalMtDownload() {
      if (destroyed || ui.localStartingDownload) return;
      const curSt = ui.data?.cnToolkit?.state || {};
      const targetProfile = getViewingLocalMtProfile(curSt);
      const meta = getLocalMtProfileMeta(targetProfile);
      ui.localStartingDownload = true;
      ui.localStatusMsg = `正在准备下载 ${meta.name}（约 ${meta.sizeLabel}）…`;
      if (ui.data) renderTranslateControls(curSt);
      try {
        const st = await apiPost('/api/translate/local', { op: 'download', profile: targetProfile, background: true });
        if (destroyed) return;
        if (ui.data) ui.data.localMt = st;
        const profSt = getLocalMtProfileStatus(st, targetProfile);
        if (profSt?.ready) {
          ui.localStatusMsg = `${meta.name} 已就绪`;
          if (ui.previewTranslateEngine === 'local' || ui.previewLocalMtProfile === targetProfile) {
            ui.previewTranslateEngine = '';
            ui.previewLocalMtProfile = '';
            void saveCnSetting(
              { translateEngine: 'local', localMtProfile: targetProfile },
              `${meta.name} 已就绪并自动启用`
            );
          } else {
            toast(`${meta.name} 已就绪`, 'success');
          }
        } else {
          ui.localStatusMsg = '';
          startLocalMtPolling();
        }
      } catch (err) {
        if (destroyed) return;
        const cleanErr = formatUserError(err, '下载失败，请检查网络后重试');
        ui.localStatusMsg = `下载失败：${cleanErr}`;
        toast(`${meta.shortName} 下载失败：${cleanErr}`, 'error');
      } finally {
        ui.localStartingDownload = false;
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function cancelLocalMtDownloadAction() {
      if (destroyed) return;
      stopLocalMtPolling();
      const targetProfile = getViewingLocalMtProfile(ui.data?.cnToolkit?.state || {});
      const meta = getLocalMtProfileMeta(targetProfile);
      try {
        const st = await apiPost('/api/translate/local', { op: 'cancel', profile: targetProfile });
        if (destroyed) return;
        if (ui.data) ui.data.localMt = st;
        ui.localStatusMsg = `已取消 ${meta.name} 下载`;
        toast(`已取消 ${meta.shortName} 下载`, 'info');
      } catch (err) {
        if (destroyed) return;
        toast(`取消下载失败：${formatUserError(err)}`, 'error');
      } finally {
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function testLocalMtTranslate() {
      if (destroyed || ui.translateOp !== 'idle') return;
      const targetProfile = getViewingLocalMtProfile(ui.data?.cnToolkit?.state || {});
      const meta = getLocalMtProfileMeta(targetProfile);
      ui.translateOp = 'testingLocal';
      ui.localStatusMsg = `正在使用 ${meta.shortName} 离线翻译测试…`;
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const res = await apiPost('/api/translate/test', { engine: 'local', localMtProfile: targetProfile });
        if (destroyed) return;
        ui.localStatusMsg = `✓ ${res.modelLabel || meta.shortName} 正常（${res.latencyMs || 0}ms）：${res.translated || 'OK'}`;
        toast(`${meta.shortName} 测试通过：${res.translated || 'OK'}`, 'success');
      } catch (err) {
        if (destroyed) return;
        ui.localStatusMsg = `测试失败：${err.message}`;
        toast(`${meta.shortName} 测试失败：${err.message}`, 'error');
      } finally {
        if (ui.translateOp === 'testingLocal') ui.translateOp = 'idle';
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function removeLocalMtFiles() {
      if (destroyed || ui.translateOp !== 'idle') return;
      const curSt = ui.data?.cnToolkit?.state || {};
      const targetProfile = getViewingLocalMtProfile(curSt);
      const otherProfile = targetProfile === 'hymt3' ? 'bergamot' : 'hymt3';
      const meta = getLocalMtProfileMeta(targetProfile);
      ui.translateOp = 'removingLocal';
      ui.localStatusMsg = `正在删除 ${meta.name} 离线文件…`;
      if (ui.data) renderTranslateControls(curSt);
      try {
        const st = await apiPost('/api/translate/local', { op: 'remove', profile: targetProfile });
        if (destroyed) return;
        if (ui.data) ui.data.localMt = st;
        const otherReady = Boolean(getLocalMtProfileStatus(st, otherProfile)?.ready);
        const activeProf = getActiveLocalMtProfile(curSt);
        const fallbackPatch = {};
        if (targetProfile === activeProf && (curSt.translateEngine === 'local' || curSt.titleTranslateEngine === 'local')) {
          if (otherReady) {
            fallbackPatch.localMtProfile = otherProfile;
          } else {
            if (curSt.translateEngine === 'local') fallbackPatch.translateEngine = 'google';
            if (curSt.titleTranslateEngine === 'local') fallbackPatch.titleTranslateEngine = 'inherit';
          }
        }
        if (Object.keys(fallbackPatch).length > 0) {
          await saveCnSetting(fallbackPatch, '');
          const fbMsg = fallbackPatch.localMtProfile
            ? `已删除 ${meta.shortName}，自动切至已就绪的 ${getLocalMtProfileMeta(otherProfile).shortName}`
            : `已删除 ${meta.shortName}，翻译引擎已自动切回免费在线`;
          ui.localStatusMsg = fbMsg;
          toast(fbMsg, 'info');
        } else {
          ui.localStatusMsg = `已删除 ${meta.name}，释放约 ${meta.sizeLabel} 磁盘空间`;
          toast(`已删除 ${meta.shortName}`, 'info');
        }
      } catch (err) {
        if (destroyed) return;
        const cleanErr = formatUserError(err, '删除失败，请稍后重试');
        ui.localStatusMsg = `删除失败：${cleanErr}`;
        toast(`删除模型失败：${cleanErr}`, 'error');
      } finally {
        if (ui.translateOp === 'removingLocal') ui.translateOp = 'idle';
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function loadTranslateAgyModels({ force = false } = {}) {
      if (destroyed || ui.translateAgyLoading) return;
      if (!force && ui.translateAgyModels && Date.now() - ui.translateAgyLoadedAt < 5 * 60_000) return;
      ui.translateAgyLoading = true;
      ui.translateAgyError = '';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const res = await apiPost('/api/translate/models', { engine: 'agy', force });
        if (destroyed) return;
        ui.translateAgyModels = Array.isArray(res?.models) ? res.models : [];
        ui.translateAgyLoadedAt = Date.now();
        ui.translateAgyError = res?.error || (!res?.available ? '未检测到官方 agy CLI' : '');
      } catch (err) {
        if (destroyed) return;
        ui.translateAgyError = `拉取 agy 模型失败：${err.message}`;
      } finally {
        ui.translateAgyLoading = false;
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function fetchCustomTranslateModels() {
      if (destroyed || ui.translateOp !== 'idle') return;
      const baseUrl = String($('cn-custom-base-url').value || '').trim();
      const apiKey = String($('cn-custom-api-key').value || '').trim();
      if (!baseUrl) {
        toast('请先填写自定义 API 接口地址（或点击上方预设）', 'warn');
        $('cn-custom-base-url').focus();
        return;
      }
      ui.translateOp = 'fetchingCustom';
      ui.customStatusMsg = '正在拉取真实可用模型列表…';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const res = await apiPost('/api/translate/models', { engine: 'custom', baseUrl, apiKey });
        if (destroyed) return;
        const models = Array.isArray(res?.models) ? res.models : [];
        ui.customModels = models;
        if (models.length > 0) {
          const modelInput = $('cn-custom-model-input');
          const cur = String(modelInput.value || '').trim();
          if (!cur || !models.some((m) => m.id === cur)) {
            modelInput.value = models[0].id;
            ui.customFormDirty = true;
          }
          ui.customStatusMsg = `✓ 已拉取 ${models.length} 个真实可用模型（${res.source === 'ollama' ? 'Ollama' : 'OpenAI 兼容'}）`;
          toast(`已拉取 ${models.length} 个可用模型`, 'success');
        } else {
          ui.customStatusMsg = `未能拉取模型：${res?.error || '接口返回空列表'}`;
          toast(ui.customStatusMsg, 'warn');
        }
      } catch (err) {
        if (destroyed) return;
        ui.customStatusMsg = `拉取模型失败：${err.message}`;
        toast(ui.customStatusMsg, 'error');
      } finally {
        if (ui.translateOp === 'fetchingCustom') ui.translateOp = 'idle';
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function saveCustomTranslateSettings({ runTest = false } = {}) {
      if (destroyed || ui.translateOp !== 'idle') return;
      const baseUrl = String($('cn-custom-base-url').value || '').trim();
      const apiKey = String($('cn-custom-api-key').value || '').trim();
      const customModel = String($('cn-custom-model-input').value || '').trim();
      if (!baseUrl) {
        toast('请先填写接口地址', 'warn');
        $('cn-custom-base-url').focus();
        return;
      }
      if (!customModel) {
        toast('请先点击「拉取模型」并选择可用模型', 'warn');
        $('cn-custom-model-input')?.focus();
        return;
      }
      const nextOp = runTest ? 'testingCustom' : 'savingCustom';
      ui.translateOp = nextOp;
      ui.customStatusMsg = runTest ? '正在保存并测试连通…' : '正在保存配置…';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const patch = {
          translateEngine: 'custom',
          customTranslateBaseUrl: baseUrl,
          customTranslateModel: customModel,
        };
        if (apiKey) patch.customTranslateApiKey = apiKey;
        const ok = await saveCnSetting(patch, runTest ? '' : `已保存自定义 API 模型：${customModel}`);
        if (!ok || destroyed) return;
        ui.previewTranslateEngine = '';
        $('cn-custom-api-key').value = '';
        ui.customFormDirty = false;
        ui.customHydratedSig = `${baseUrl}|${customModel}`;
        if (!runTest) {
          ui.customStatusMsg = `已保存：${customModel}`;
          return;
        }
        const testRes = await apiPost('/api/translate/test', { engine: 'custom' });
        if (destroyed) return;
        ui.customStatusMsg = `连通正常（${testRes.latencyMs || 0}ms）：${testRes.translated || 'OK'}`;
        toast(`自定义 API 测试通过：${testRes.translated || 'OK'}`, 'success');
      } catch (err) {
        if (destroyed) return;
        const cleanErr = formatUserError(err, '测试失败，请检查接口地址与密钥');
        ui.customStatusMsg = `测试失败：${cleanErr}`;
        toast(`自定义 API 测试失败：${cleanErr}`, 'error');
      } finally {
        if (ui.translateOp === nextOp) ui.translateOp = 'idle';
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function testAgyTranslateConfig() {
      if (destroyed || ui.translateOp !== 'idle') return;
      const model = String($('cn-translate-agy-model').value || 'auto').trim() || 'auto';
      ui.translateOp = 'testingAgy';
      ui.agyStatusMsg = '正在通过官方 agy CLI 测试翻译（首次启动约 3~5 秒）…';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const res = await apiPost('/api/translate/test', { engine: 'agy', model, force: false });
        if (destroyed) return;
        const fb = res?.fallbackFrom ? `（原 ${res.fallbackFrom} 已下线，自动回退）` : '';
        ui.agyStatusMsg = `✓ ${res.modelLabel || res.modelId}（${res.latencyMs || 0}ms）${fb}：${res.translated || 'OK'}`;
        toast(`官方 agy 翻译测试通过`, 'success');
      } catch (err) {
        if (destroyed) return;
        ui.agyStatusMsg = `测试失败：${err.message}`;
        toast(`官方 agy 测试失败：${err.message}`, 'error');
      } finally {
        if (ui.translateOp === 'testingAgy') ui.translateOp = 'idle';
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    function renderAll() {
      if (destroyed || !ui.data) return;
      $('loading').classList.add('hidden');
      const appEl = $('app');
      appEl.classList.remove('hidden');
      if (!ui.revealedOnce) {
        ui.revealedOnce = true;
        if (typeof requestAnimationFrame === 'function' && !prefersReducedMotion()) {
          if (ui.revealRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ui.revealRafId);
          ui.revealRafId = requestAnimationFrame(() => {
            ui.revealRafId = 0;
            if (!destroyed) appEl.classList.add('ready');
          });
        } else {
          appEl.classList.add('ready');
        }
      } else {
        appEl.classList.add('ready');
      }
      renderHeader();
      renderTabs();
      renderClientView();
      renderToolsTab();
      if (onStateUpdate && !destroyed) {
        try {
          onStateUpdate(ui.data);
        } catch (_e) {}
      }
    }

    function showInitialLoadFailure(errMsg) {
      const loadEl = $('loading');
      if (!loadEl) return;
      loadEl.setAttribute('aria-busy', 'false');
      loadEl.classList.add('loading-failed');
      const cap = loadEl.querySelector('.loading-caption');
      if (cap) cap.textContent = `连接失败：${errMsg}`;
      $('loading-retry-btn')?.classList.remove('hidden');
    }

    function clearInitialLoadFailure() {
      const loadEl = $('loading');
      if (!loadEl) return;
      loadEl.setAttribute('aria-busy', 'true');
      loadEl.classList.remove('loading-failed');
      const cap = loadEl.querySelector('.loading-caption');
      if (cap) cap.textContent = '正在检查桌面环境…';
      $('loading-retry-btn')?.classList.add('hidden');
    }

    $('loading-retry-btn')?.addEventListener('click', () => {
      clearInitialLoadFailure();
      void loadState({ force: true });
    });

    $('conn-retry-btn')?.addEventListener('click', async () => {
      try {
        await loadState({ force: true, refreshEnv: true, throwOnError: true });
        if (!destroyed) toast('已重新连接到后台服务', 'success');
      } catch (err) {
        if (!destroyed) toast(`重连失败：${formatUserError(err)}`, 'error');
      }
    });

    async function loadState({ force = false, refreshEnv = false, throwOnError = false } = {}) {
      if (destroyed) return;
      if (stateLoadPending && !force && !refreshEnv) return stateLoadPending;
      const baseMutEpoch = stateEpoch;
      const myLoadSeq = ++stateLoadSeq;
      const run = (async () => {
        try {
          const qs = new URLSearchParams();
          if (!force && !refreshEnv && ui.etag) qs.set('etag', ui.etag);
          if (force) qs.set('force', '1');
          if (refreshEnv) qs.set('refreshEnv', '1');
          const res = await apiGet(`/api/state?${qs.toString()}`);
          if (destroyed || myLoadSeq !== stateLoadSeq || baseMutEpoch !== stateEpoch) return;
          const hadConnWarn = ui.connFailStreak >= 3;
          ui.connFailStreak = 0;
          if (res.unchanged) {
            if (hadConnWarn && ui.data) renderClientView();
            return;
          }
          ui.etag = res.etag || '';
          ui.data = res;
          renderAll();
        } catch (err) {
          if (!destroyed && myLoadSeq === stateLoadSeq) {
            const cleanErr = formatUserError(err, '后台服务暂未响应');
            if (!ui.data) {
              showInitialLoadFailure(cleanErr);
            } else {
              ui.connFailStreak = Math.min(ui.connFailStreak + 1, 10);
              if (ui.connFailStreak === 3) renderClientView();
            }
          }
          if (throwOnError) throw err;
        } finally {
          if (stateLoadPending === run) {
            stateLoadPending = null;
          }
        }
      })();
      stateLoadPending = run;
      return run;
    }

    $('status-pill')?.addEventListener('click', () => {
      setActiveTab('maint');
    });

    $('panel-tab-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-panel-tab]');
      if (!btn) return;
      setActiveTab(btn.dataset.panelTab);
    });
    $('panel-tab-seg')?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const curIdx = Math.max(0, TAB_ORDER.indexOf(ui.activeTab));
        if (e.key === 'Home') setActiveTab(TAB_ORDER[0], { focusTab: true });
        else if (e.key === 'End') setActiveTab(TAB_ORDER[TAB_ORDER.length - 1], { focusTab: true });
        else if (e.key === 'ArrowRight') setActiveTab(TAB_ORDER[(curIdx + 1) % TAB_ORDER.length], { focusTab: true });
        else setActiveTab(TAB_ORDER[(curIdx - 1 + TAB_ORDER.length) % TAB_ORDER.length], { focusTab: true });
      }
    });

    $('usage-refresh-btn')?.addEventListener('click', () => {
      void loadUsageStats({ force: true, silent: false });
    });

    $('refresh-status-btn').addEventListener('click', async () => {
      if (destroyed || ui.refreshing) return;
      ui.refreshing = true;
      renderHeader();
      try {
        await loadState({ force: true, refreshEnv: true, throwOnError: true });
        if (!destroyed) toast('状态已更新', 'success');
      } catch (err) {
        if (!destroyed) toast(`刷新失败：${err.message}`, 'error');
      } finally {
        ui.refreshing = false;
        if (!destroyed && ui.data) renderHeader();
      }
    });

    async function saveCnSetting(patch, msg, inputEl = null) {
      if (destroyed) return false;
      const keys = Object.keys(patch || {});
      if (keys.some((k) => pendingCnKeys.has(k))) return false;
      for (const k of keys) pendingCnKeys.add(k);
      if (inputEl) inputEl.disabled = true;
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cn/settings', patch);
        if (destroyed) return false;
        const committed = commitStateSnapshot(res, mutEpoch);
        if (Object.prototype.hasOwnProperty.call(patch, 'enableCn')) {
          ui.cnNeedsReload = Boolean(res.needsReload);
        }
        if (committed) {
          renderAll();
        } else {
          void loadState({ force: true });
        }
        if (res.syncWarning) {
          toast(res.syncWarning, 'warn');
        } else if (res.needsReload) {
          toast('已关闭中文汉化，点击「立即刷新窗口」还原英文', 'warn');
        } else if (msg) {
          toast(msg, 'success');
        }
        return true;
      } catch (err) {
        if (destroyed) return false;
        if (ui.data) renderClientView();
        pulseSwitchError(inputEl);
        toast(`保存失败：${formatUserError(err)}`, 'error');
        void loadState({ force: true });
        return false;
      } finally {
        for (const k of keys) pendingCnKeys.delete(k);
        if (inputEl && !destroyed) inputEl.disabled = false;
      }
    }

    const CONFIRM_CANCEL_BTN_MAP = {
      mainRestart: 'cdp-cancel-restart-btn',
      advRestart: 'cdp-adv-cancel-restart-btn',
      releaseRestart: 'release-cancel-restart-btn',
      cleanBrain: 'brain-clean-cancel-btn',
      syncColdRestart: 'sync-cold-restart-cancel-btn',
      restoreShortcuts: 'restore-shortcuts-cancel-btn',
      translateDanger: 'translate-danger-cancel-btn',
      syncDanger: 'sync-danger-cancel-btn',
    };

    function resetConfirms(keepKey = '', { openerEl = null, restoreFocus = false } = {}) {
      const prevOpener = ui.confirmOpenerEl;
      ui.activeConfirm = keepKey || '';
      ui.confirmOpenerEl = keepKey ? openerEl || (root.activeElement || document.activeElement) : null;
      if (keepKey !== 'cleanBrain') ui.confirmBrainToken = '';
      if (keepKey !== 'translateDanger') ui.pendingTranslateConfirm = '';
      if (keepKey !== 'syncDanger') ui.pendingSyncConfirm = null;
      if (keepKey) {
        armConfirmProtection();
        const cancelId = CONFIRM_CANCEL_BTN_MAP[keepKey];
        if (cancelId && typeof requestAnimationFrame === 'function') {
          if (ui.confirmFocusRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ui.confirmFocusRafId);
          ui.confirmFocusRafId = requestAnimationFrame(() => {
            ui.confirmFocusRafId = 0;
            if (!destroyed && ui.activeConfirm === keepKey) {
              try { $(cancelId)?.focus?.({ preventScroll: true }); } catch {}
            }
          });
        }
      } else {
        clearTimeout(ui.confirmArmTimer);
        ui.confirmArmed = true;
        if (restoreFocus && prevOpener && typeof prevOpener.focus === 'function') {
          try { prevOpener.focus({ preventScroll: true }); } catch {}
        }
      }
    }

    function bindRadioGroupKeys(groupEl) {
      if (!groupEl) return;
      groupEl.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
        const radios = Array.from(groupEl.querySelectorAll('[role="radio"]:not(:disabled)'));
        if (radios.length < 2) return;
        e.preventDefault();
        const curIdx = Math.max(0, radios.indexOf(e.target.closest('[role="radio"]')));
        let nextIdx = curIdx;
        if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = radios.length - 1;
        else if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % radios.length;
        else nextIdx = (curIdx - 1 + radios.length) % radios.length;
        radios[nextIdx].focus();
        radios[nextIdx].click();
      });
    }
    bindRadioGroupKeys($('cn-translate-engine-seg'));
    bindRadioGroupKeys($('sync-backend-seg'));
    bindRadioGroupKeys($('sync-role-seg'));

    const DRAWER_TOGGLE_BTN_MAP = {
      translate: 'cn-translate-config-toggle',
      titleEngine: 'cn-title-engine-toggle',
      syncSnapshots: 'sync-snapshots-toggle-btn',
    };
    const rootKeydownHandler = (e) => {
      if (destroyed || e.key !== 'Escape') return;
      if (ui.activeConfirm) {
        e.preventDefault();
        e.stopPropagation();
        resetConfirms('', { restoreFocus: true });
        if (ui.data) {
          renderToolsTab();
          renderClientView();
        }
        return;
      }
      if (ui.openDrawer) {
        e.preventDefault();
        e.stopPropagation();
        const prevDrawer = ui.openDrawer;
        ui.openDrawer = '';
        ui.previewTranslateEngine = '';
        if (ui.data) renderClientView();
        const toggleId = DRAWER_TOGGLE_BTN_MAP[prevDrawer];
        if (toggleId) {
          try { $(toggleId)?.focus?.({ preventScroll: true }); } catch {}
        }
      }
    };
    if (typeof root.addEventListener === 'function') root.addEventListener('keydown', rootKeydownHandler);

    // ---------- 版本更新横幅事件 ----------
    $('release-check-btn').addEventListener('click', async () => {
      if (ui.releasePhase !== 'idle' || ui.busyAction) return;
      ui.releasePhase = 'checking';
      renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/release/check', { force: true });
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        const rel = res?.release || ui.data?.release || null;
        if (rel?.lastError) {
          toast(`检查更新失败：${rel.lastError}`, 'error');
        } else if (rel?.pendingRestart) {
          toast(`已更新至 v${rel.installedVersion || rel.latestVersion}，重启客户端即可生效`, 'success');
        } else if (rel?.hasUpdate) {
          ui.dismissedReleaseVersion = '';
          toast(`发现新版本 v${rel.latestVersion}，可点击顶部「一键更新」`, 'info');
        } else {
          toast(`当前已是最新版本 v${rel?.installedVersion || ui.data?.pluginVersion || PANEL_CTRL_VERSION}`, 'success');
        }
      } catch (err) {
        toast(`检查更新失败：${err.message}`, 'error');
      } finally {
        if (ui.releasePhase === 'checking') ui.releasePhase = 'idle';
        if (ui.data) renderAll();
      }
    });

    $('release-dismiss-btn').addEventListener('click', () => {
      const latest = ui.data?.release?.latestVersion || '';
      if (latest) ui.dismissedReleaseVersion = latest;
      if (isConfirmOpen('releaseRestart')) resetConfirms();
      renderClientView();
    });

    $('release-action-btn').addEventListener('click', async () => {
      const rel = ui.data?.release || null;
      if (!rel) return;
      if (rel.pendingRestart) {
        if (isConfirmOpen('releaseRestart')) resetConfirms();
        else resetConfirms('releaseRestart');
        renderClientView();
        return;
      }
      if (ui.releasePhase !== 'idle' || ui.busyAction) return;
      ui.releasePhase = 'applying';
      ui.busyAction = 'releaseApply';
      renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        let res = await apiPost('/api/release/apply', { async: true });
        if (destroyed) return;
        let ar = res?.applyResult || null;
        if (res?.async && res?.job?.id) {
          const jobId = res.job.id;
          const deadline = Date.now() + 5 * 60 * 1000;
          let pollErrs = 0;
          while (!destroyed) {
            const job = res?.job;
            if (job?.status === 'done') {
              ar = job.result || {};
              break;
            }
            if (job?.status === 'error') {
              throw new Error(job.error || '自动更新失败');
            }
            if (!job || Date.now() > deadline) {
              throw new Error('更新安装等待超时，请稍后刷新确认版本');
            }
            await new Promise((r) => setTimeout(r, 1000));
            if (destroyed) return;
            try {
              res = await apiPost('/api/release/apply', { op: 'status', jobId });
              pollErrs = 0;
            } catch (pollErr) {
              pollErrs += 1;
              if (pollErrs >= 3) throw pollErr;
            }
          }
          if (destroyed) return;
        }
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        ui.dismissedReleaseVersion = '';
        ar = ar || {};
        if (ar.alreadyLatest) {
          toast(`当前已是最新版本 v${ar.version || ui.data?.pluginVersion || PANEL_CTRL_VERSION}`, 'success');
        } else {
          const ver = ar.version || ui.data?.release?.installedVersion || rel.latestVersion || '';
          toast(`已更新至 v${ver}，重启客户端即可生效`, 'success');
        }
      } catch (err) {
        toast(`自动更新失败：${formatUserError(err)}`, 'error');
      } finally {
        if (ui.releasePhase === 'applying') ui.releasePhase = 'idle';
        ui.busyAction = '';
        if (ui.data) renderAll();
      }
    });

    $('release-cancel-restart-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('release-action-btn')?.focus();
    });

    $('release-confirm-restart-btn').addEventListener('click', () => void executeCdpRestart('releaseRestart'));

    // ---------- 维护与引导事件 ----------
    $('cdp-copy-mac-btn').addEventListener('click', async () => {
      const cmd = 'open -a Antigravity --args --remote-debugging-port=0';
      try {
        await navigator.clipboard.writeText(cmd);
        toast('已复制启动命令', 'success');
      } catch {
        toast('复制失败，请手动选中命令复制', 'error');
      }
    });

    $('cdp-primary-btn').addEventListener('click', () => {
      if (isConfirmOpen('mainRestart')) resetConfirms();
      else resetConfirms('mainRestart');
      renderClientView();
    });

    $('cdp-cancel-restart-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('cdp-primary-btn')?.focus();
    });

    async function executeCdpRestart(expectedKind) {
      const isArmedOpen =
        (expectedKind === 'mainRestart' && isConfirmOpen('mainRestart')) ||
        (expectedKind === 'advRestart' && ui.activeTab === 'maint' && isConfirmOpen('advRestart')) ||
        (expectedKind === 'releaseRestart' && isConfirmOpen('releaseRestart'));
      if (ui.busyAction || !ui.confirmArmed || !isArmedOpen) return;
      ui.busyAction = 'restart';
      renderClientView();
      try {
        const res = await apiPost('/api/cdp/restart', { configureShortcuts: true });
        resetConfirms();
        toast(res?.message || '即将重启 Antigravity 并自动开启增强', 'success');
      } catch (err) {
        toast(`重启失败：${err.message}`, 'error');
      } finally {
        ui.busyAction = '';
        renderClientView();
      }
    }

    $('cdp-confirm-restart-btn').addEventListener('click', () => void executeCdpRestart('mainRestart'));

    $('cdp-restart-only-btn').addEventListener('click', () => {
      if (isConfirmOpen('advRestart')) resetConfirms();
      else resetConfirms('advRestart');
      renderClientView();
    });
    $('cdp-adv-cancel-restart-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('cdp-restart-only-btn')?.focus();
    });
    $('cdp-adv-confirm-restart-btn').addEventListener('click', () => void executeCdpRestart('advRestart'));

    $('cdp-sync-btn').addEventListener('click', async () => {
      if (ui.busyAction) return;
      ui.busyAction = 'sync';
      renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cdp/reinject', { reloadPages: false });
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        toast('已重新同步增强模块', 'success');
      } catch (err) {
        toast(`同步失败：${err.message}`, 'error');
      } finally {
        ui.busyAction = '';
        renderAll();
      }
    });

    async function executeReloadPages() {
      if (ui.busyAction) return;
      ui.busyAction = 'reload';
      renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cdp/reinject', { reloadPages: true });
        ui.cnNeedsReload = false;
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        toast('已刷新界面窗口', 'success');
      } catch (err) {
        toast(`刷新窗口失败：${err.message}`, 'error');
      } finally {
        ui.busyAction = '';
        renderAll();
      }
    }

    $('cdp-reload-pages-btn').addEventListener('click', () => void executeReloadPages());
    $('cdp-cn-reload-btn').addEventListener('click', () => void executeReloadPages());

    $('cdp-restore-shortcuts-btn').addEventListener('click', () => {
      if (ui.busyAction) return;
      if (isConfirmOpen('restoreShortcuts')) resetConfirms();
      else resetConfirms('restoreShortcuts', { openerEl: $('cdp-restore-shortcuts-btn') });
      renderClientView();
    });
    $('restore-shortcuts-cancel-btn').addEventListener('click', () => {
      resetConfirms('', { restoreFocus: true });
      renderClientView();
    });
    $('restore-shortcuts-confirm-btn').addEventListener('click', async () => {
      if (ui.busyAction || !ui.confirmArmed || !isConfirmOpen('restoreShortcuts')) return;
      resetConfirms();
      ui.busyAction = 'restoreShortcuts';
      renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cdp/restore-shortcuts', {});
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        toast('已恢复默认快捷方式', 'success');
      } catch (err) {
        toast(`恢复快捷方式失败：${formatUserError(err)}`, 'error');
      } finally {
        ui.busyAction = '';
        renderAll();
      }
    });

    $('cdp-enable-cn').addEventListener('change', (e) =>
      saveCnSetting({ enableCn: e.target.checked }, e.target.checked ? '已开启界面中文汉化' : '', e.target)
    );
    $('cdp-enable-ctx').addEventListener('change', (e) =>
      saveCnSetting(
        { enableContextMonitor: e.target.checked },
        e.target.checked ? '已开启上下文与生成速率' : '已关闭上下文与生成速率',
        e.target
      )
    );
    $('cdp-enable-quota-badge').addEventListener('change', (e) =>
      saveCnSetting(
        { enableQuotaBadge: e.target.checked },
        e.target.checked ? '已开启底栏配额微徽标' : '已隐藏底栏配额微徽标',
        e.target
      )
    );
    $('cdp-enable-process-fold').addEventListener('change', (e) =>
      saveCnSetting(
        { enableProcessFold: e.target.checked },
        e.target.checked ? '已开启执行过程自动收纳' : '已关闭执行过程自动收纳',
        e.target
      )
    );
    $('cdp-enable-reveal').addEventListener('change', (e) =>
      saveCnSetting(
        { enableFileReveal: e.target.checked },
        e.target.checked ? '已开启文件右键定位与复制' : '已关闭文件右键定位与复制',
        e.target
      )
    );

    // ---------- 卡片 2 事件 ----------
    $('cn-auto-title').addEventListener('change', (e) => {
      const checked = e.target.checked;
      if (!checked && ui.openDrawer === 'titleEngine') ui.openDrawer = '';
      if (!checked && !$('cn-auto-translate-thinking')?.checked && ui.openDrawer === 'translate') {
        ui.openDrawer = '';
        ui.previewTranslateEngine = '';
      }
      void saveCnSetting(
        { autoChineseTitle: checked },
        checked ? '已开启对话标题自动转中文' : '已关闭对话标题自动转中文',
        e.target
      );
    });

    async function runHistoryTitleRescanOnly() {
      if (ui.titlePhase === 'translating' || ui.titlePhase === 'scanning') return;
      clearTimeout(ui.titleDoneTimer);
      ui.titlePhase = 'scanning';
      if (ui.data) renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cn/scan-history-titles', {});
        if (res && typeof res === 'object' && 'cnToolkit' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        const pending = Number(res?.scanResult?.pendingEnglishCount ?? res?.cnTitleStats?.pendingEnglishCount ?? 0);
        if (pending > 0) toast(`发现 ${pending} 条待译英文历史标题，可点击「全部译为中文」`, 'info');
        else toast('✓ 所有历史标题均已为中文', 'success');
      } catch (err) {
        toast(`检查历史标题失败：${err.message}`, 'error');
      } finally {
        if (ui.titlePhase === 'scanning') ui.titlePhase = 'idle';
        if (ui.data) renderAll();
      }
    }

    async function runHistoryTitleTranslate() {
      if (ui.titlePhase === 'translating' || ui.titlePhase === 'scanning') return;
      clearTimeout(ui.titleDoneTimer);
      ui.titlePhase = 'translating';
      ui.titleProgressText = '正在启动历史标题批量翻译…';
      if (ui.data) renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        let res = await apiPost('/api/cn/translate-history-titles', { async: true });
        if (destroyed) return;
        let hr = res?.historyTitleResult || null;
        if (res?.async && res?.job?.id) {
          const jobId = res.job.id;
          const deadline = Date.now() + 8 * 60 * 1000;
          let pollErrs = 0;
          while (!destroyed) {
            const job = res?.job;
            if (job?.status === 'done') {
              hr = job.result || {};
              break;
            }
            if (job?.status === 'error') {
              throw new Error(job.error || '历史标题翻译失败');
            }
            if (!job || Date.now() > deadline) {
              throw new Error('历史标题翻译等待超时，请稍后重试');
            }
            const tot = Number(job.total || 0);
            const proc = Number(job.processed || 0);
            ui.titleProgressText =
              tot > 0 ? `正在将英文历史标题译为中文（${proc}/${tot}）…` : '正在扫描并翻译英文历史标题…';
            if (ui.data) renderClientView();
            await new Promise((r) => setTimeout(r, 900));
            if (destroyed) return;
            try {
              res = await apiPost('/api/cn/translate-history-titles', { op: 'status', jobId });
              pollErrs = 0;
            } catch (e) {
              pollErrs += 1;
              if (pollErrs >= 3) throw e;
            }
          }
          if (destroyed) return;
        }
        if (res && typeof res === 'object' && 'cnToolkit' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        hr = hr || {};
        if (hr.busy) {
          toast(hr.message || '历史标题翻译正在进行中', 'warn');
        } else if (hr.canceled) {
          toast(`已停止翻译（已完成 ${hr.translated || 0} 条）`, 'info');
        } else if (hr.total === 0) {
          toast('所有历史标题均已为中文', 'success');
        } else {
          const parts = [`已将 ${hr.translated || 0} 条历史标题译为中文`];
          if (hr.skipped > 0) parts.push(`${hr.skipped} 条无需翻译`);
          if (hr.failed > 0) parts.push(`${hr.failed} 条写回失败`);
          toast(parts.join('，'), hr.failed > 0 ? 'warn' : 'success');
          if ((hr.remaining || 0) === 0 && (hr.translated || 0) > 0) {
            ui.titlePhase = 'justDone';
            clearTimeout(ui.titleDoneTimer);
            ui.titleDoneTimer = setTimeout(() => {
              if (destroyed) return;
              if (ui.titlePhase === 'justDone') ui.titlePhase = 'idle';
              if (ui.data) renderClientView();
            }, 950);
          }
        }
      } catch (err) {
        toast(`历史标题翻译失败：${err.message}`, 'error');
      } finally {
        if (ui.titlePhase === 'translating') ui.titlePhase = 'idle';
        ui.titleProgressText = '';
        if (ui.data) renderAll();
      }
    }

    $('cn-translate-history-btn').addEventListener('click', () => void runHistoryTitleTranslate());
    $('cn-cancel-history-btn').addEventListener('click', async () => {
      try {
        await apiPost('/api/cn/translate-history-titles', { op: 'cancel' });
        ui.titleProgressText = '正在停止历史标题翻译…';
        if (ui.data) renderClientView();
      } catch (err) {
        toast(`停止失败：${formatUserError(err)}`, 'error');
      }
    });
    $('cn-rescan-titles-link').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void runHistoryTitleRescanOnly();
    });

    $('cn-lang-rule').addEventListener('change', (e) =>
      saveCnSetting(
        { cnLanguageRule: e.target.checked },
        e.target.checked ? '已开启强制简体中文回复' : '已关闭强制简体中文回复',
        e.target
      )
    );
    $('cn-prompt-presets').addEventListener('change', (e) =>
      saveCnSetting(
        { enablePromptPresets: e.target.checked },
        e.target.checked ? '已开启快捷提示词预设' : '已关闭快捷提示词预设',
        e.target
      )
    );
    $('cn-auto-translate-thinking').addEventListener('change', (e) => {
      const checked = e.target.checked;
      if (!checked && !$('cn-auto-title')?.checked && ui.openDrawer === 'translate') {
        ui.openDrawer = '';
        ui.previewTranslateEngine = '';
      }
      void saveCnSetting(
        { autoTranslateThinking: checked },
        checked ? '已开启思考过程展开自动译中' : '已关闭思考过程展开自动译中',
        e.target
      );
    });

    // 思考译中与对话标题引擎自定义事件
    $('cn-translate-config-toggle').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ui.openDrawer = ui.openDrawer === 'translate' ? '' : 'translate';
      if (ui.openDrawer !== 'translate') {
        ui.previewTranslateEngine = '';
        if (isConfirmOpen('translateDanger')) resetConfirms();
      }
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
    });
    for (const [id, eng, label] of [
      ['cn-eng-btn-google', 'google', '免费在线翻译'],
      ['cn-eng-btn-local', 'local', '本地离线小模型'],
      ['cn-eng-btn-agy', 'agy', '官方 agy CLI'],
      ['cn-eng-btn-custom', 'custom', '自定义 API'],
    ]) {
      $(id).addEventListener('click', () => {
        ui.agyStatusMsg = '';
        ui.customStatusMsg = '';
        ui.localStatusMsg = '';
        if (isConfirmOpen('translateDanger')) resetConfirms();
        const st = ui.data?.cnToolkit?.state || {};
        if (eng === 'local') {
          const targetProf = getViewingLocalMtProfile(st);
          const profSt = getLocalMtProfileStatus(ui.data?.localMt, targetProf);
          if (!profSt?.ready) {
            ui.previewTranslateEngine = 'local';
            if (ui.data) renderTranslateControls(st);
            return;
          }
          ui.previewTranslateEngine = '';
          ui.previewLocalMtProfile = '';
          void saveCnSetting(
            { translateEngine: 'local', localMtProfile: targetProf },
            `已切换翻译引擎：${getLocalMtProfileMeta(targetProf).name}`
          );
          return;
        }
        if (eng === 'custom' && (!st.customTranslateBaseUrl || !st.customTranslateModel)) {
          ui.previewTranslateEngine = 'custom';
          if (ui.data) renderTranslateControls(st);
          return;
        }
        ui.previewTranslateEngine = '';
        ui.previewLocalMtProfile = '';
        if (eng === 'agy') void loadTranslateAgyModels();
        void saveCnSetting({ translateEngine: eng }, `已切换翻译引擎：${label}`);
      });
    }
    $('cn-local-mt-profile').addEventListener('change', () => {
      const nextProf = $('cn-local-mt-profile').value === 'bergamot' ? 'bergamot' : 'hymt3';
      ui.localStatusMsg = '';
      if (isConfirmOpen('translateDanger')) resetConfirms();
      const st = ui.data?.cnToolkit?.state || {};
      const profSt = getLocalMtProfileStatus(ui.data?.localMt, nextProf);
      if (profSt?.ready) {
        ui.previewLocalMtProfile = '';
        const patch = { localMtProfile: nextProf };
        if (ui.previewTranslateEngine === 'local') {
          ui.previewTranslateEngine = '';
          patch.translateEngine = 'local';
        }
        void saveCnSetting(patch, `已切换本地离线模型：${getLocalMtProfileMeta(nextProf).name}`);
      } else {
        ui.previewLocalMtProfile = nextProf;
        if (ui.data) renderTranslateControls(st);
      }
    });
    $('cn-local-mt-download-btn').addEventListener('click', () => void startLocalMtDownload());
    $('cn-local-mt-cancel-btn').addEventListener('click', () => void cancelLocalMtDownloadAction());
    $('cn-local-mt-test-btn').addEventListener('click', () => void testLocalMtTranslate());
    $('cn-local-mt-remove-btn').addEventListener('click', () => {
      if (ui.translateOp !== 'idle') return;
      ui.pendingTranslateConfirm = 'removeLocalMt';
      resetConfirms('translateDanger', { openerEl: $('cn-local-mt-remove-btn') });
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
    });
    $('translate-danger-cancel-btn').addEventListener('click', () => {
      resetConfirms('', { restoreFocus: true });
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
    });
    $('translate-danger-confirm-btn').addEventListener('click', async () => {
      if (!ui.confirmArmed || !isConfirmOpen('translateDanger')) return;
      const action = ui.pendingTranslateConfirm;
      resetConfirms();
      if (action === 'removeLocalMt') {
        await removeLocalMtFiles();
      } else if (action === 'clearCustomKey') {
        $('cn-custom-api-key').value = '';
        ui.customStatusMsg = '';
        await saveCnSetting({ clearCustomTranslateApiKey: true }, '已移除已保存的自定义 API 密钥');
      }
    });

    // 云同步卡片交互
    $('sync-enabled-toggle').addEventListener('change', async (e) => {
      const next = e.target.checked;
      const res = await runSyncAction({ op: 'configure', enabled: next }, next ? '已开启跨机云同步' : '已关闭跨机云同步');
      if (!res && !destroyed) {
        pulseSwitchError(e.target);
        if (ui.data) renderSyncCard(ui.data.sync || null);
      }
    });
    $('sync-backend-local-btn').addEventListener('click', () => {
      if (ui.syncBusy) return;
      const curBackend = ui.data?.sync?.backend === 'gdrive' ? 'gdrive' : 'local';
      ui.previewSyncBackend = curBackend === 'local' ? '' : 'local';
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    $('sync-backend-gdrive-btn').addEventListener('click', () => {
      if (ui.syncBusy) return;
      const curBackend = ui.data?.sync?.backend === 'gdrive' ? 'gdrive' : 'local';
      ui.previewSyncBackend = curBackend === 'gdrive' ? '' : 'gdrive';
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    $('sync-dir-chips').addEventListener('click', (e) => {
      const chip = e.target?.closest?.('[data-sync-dir-hint]');
      if (!chip) return;
      const val = chip.getAttribute('data-sync-dir-hint') || '';
      if (!val) return;
      $('sync-local-dir-input').value = val;
      ui.syncFormDirty = true;
      $('sync-local-dir-input').focus();
    });
    $('sync-role-primary-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', role: 'primary' }, '已设为同步主机（自动推送）');
    });
    $('sync-role-secondary-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', role: 'secondary' }, '已设为同步副机（自动拉取）');
    });
    $('sync-local-dir-input').addEventListener('input', () => { ui.syncFormDirty = true; });
    $('sync-gdrive-client-id').addEventListener('input', () => { ui.syncFormDirty = true; });
    const saveLocalSyncDir = async () => {
      const localDir = String($('sync-local-dir-input').value || '').trim();
      if (!localDir) {
        toast('请先填写云盘同步目录路径', 'warn');
        $('sync-local-dir-input')?.focus();
        return;
      }
      const probe = await runSyncAction({ op: 'probeLocalDir', localDir });
      if (!probe?.syncResult?.probeResult?.ok) return;
      const rev = Number(probe.syncResult.probeResult.revision || 0);
      const res = await runSyncAction({ op: 'configure', backend: 'local', localDir });
      if (res) {
        ui.syncFormDirty = false;
        ui.previewSyncBackend = '';
        ui.syncHydratedSig = `${localDir}|${ui.data?.sync?.gdriveClientId || ''}`;
        toast(
          rev > 0 ? `同步目录已保存；检测到云端已有 v${rev} 快照，建议先点击「立即拉取」` : '本地云盘同步目录已保存且可读写',
          'success'
        );
      }
    };
    $('sync-local-save-btn').addEventListener('click', () => void saveLocalSyncDir());
    $('sync-local-dir-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void saveLocalSyncDir();
      }
    });
    $('sync-gdrive-auth-btn').addEventListener('click', async () => {
      const clientId = String($('sync-gdrive-client-id').value || '').trim();
      const clientSecret = String($('sync-gdrive-client-secret').value || '').trim();
      if (!clientId) {
        toast('请先填写 Google 应用客户端 ID', 'warn');
        $('sync-gdrive-client-id')?.focus();
        return;
      }
      const res = await runSyncAction({ op: 'gdriveLogin', clientId, clientSecret });
      if (res?.syncResult?.authUrl) {
        ui.syncFormDirty = false;
        ui.previewSyncBackend = '';
        $('sync-gdrive-client-secret').value = '';
        toast(res.syncResult.browserOpened ? '已打开浏览器，请完成 Google 授权' : '请点击「重新打开授权页」完成登录', 'info');
      }
    });
    $('sync-gdrive-open-url-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'openAuthUrl' }, '已重新打开 Google 授权页');
    });
    $('sync-gdrive-cancel-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'cancelAuth' }, '已取消 Google Drive 授权');
    });
    $('sync-gdrive-logout-btn').addEventListener('click', () => {
      ui.pendingSyncConfirm = { kind: 'syncLogoutGdrive' };
      resetConfirms('syncDanger', { openerEl: $('sync-gdrive-logout-btn') });
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    const saveSyncPassphrase = async () => {
      const passphrase = String($('sync-passphrase-input').value || '');
      if (passphrase.length < 6) {
        toast('加密同步主密码至少需要 6 个字符', 'warn');
        $('sync-passphrase-input')?.focus();
        return;
      }
      const res = await runSyncAction({ op: 'configure', passphrase }, '已保存加密同步主密码（仅本机加密存储）');
      if (res) $('sync-passphrase-input').value = '';
    };
    $('sync-passphrase-save-btn').addEventListener('click', () => void saveSyncPassphrase());
    $('sync-passphrase-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void saveSyncPassphrase();
      }
    });
    $('sync-passphrase-clear-btn').addEventListener('click', () => {
      ui.pendingSyncConfirm = { kind: 'syncClearPassphrase' };
      resetConfirms('syncDanger', { openerEl: $('sync-passphrase-clear-btn') });
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    const executeSyncPush = async (forceAsSecondary = false) => {
      const res = await runSyncAction({ op: 'push', forceAsSecondary });
      if (res?.syncResult?.result) {
        const r = res.syncResult.result;
        const binPart = r.binaryPluginCount > 0 ? ` + ${r.binaryPluginCount} 个原生插件` : '';
        toast(r.skipped ? `已是最新 (v${r.revision})，无需重复推送` : `推送成功：v${r.revision}（${r.fileCount} 个文件${binPart}）`, 'success');
      }
    };
    $('sync-push-btn').addEventListener('click', () => {
      const isSecondary = ui.data?.sync?.role === 'secondary';
      if (isSecondary) {
        ui.pendingSyncConfirm = { kind: 'syncForcePush' };
        resetConfirms('syncDanger', { openerEl: $('sync-push-btn') });
        if (ui.data) renderSyncCard(ui.data.sync || null);
        return;
      }
      void executeSyncPush(false);
    });
    $('sync-pull-btn').addEventListener('click', async () => {
      const res = await runSyncAction({ op: 'pull', force: true });
      if (res?.syncResult?.result) {
        const r = res.syncResult.result;
        if (r.empty) toast('云端暂无快照，已完成首次绑定（可推送主机基准）', 'info');
        else if (r.skipped) toast(`本机已是最新 (v${r.revision})`, 'success');
        else {
          const binOk = r.appliedBinaryPlugins?.length ? `、原生插件 ${r.appliedBinaryPlugins.length} 个` : '';
          const extra = r.secretsVaultLocked ? '（含加密密钥，请填主密码后重拉）' : r.stagedPending ? '（部分配置待重启应用）' : '';
          toast(`已拉取 v${r.revision}（已生效 ${r.appliedHot?.length || 0} 项${binOk}）${extra}`, 'success');
        }
      }
    });
    $('sync-snapshots-toggle-btn').addEventListener('click', async () => {
      ui.openDrawer = ui.openDrawer === 'syncSnapshots' ? '' : 'syncSnapshots';
      if (ui.openDrawer === 'syncSnapshots') {
        await runSyncAction({ op: 'snapshots' });
      } else if (ui.data) {
        renderSyncCard(ui.data.sync || null);
      }
    });
    $('sync-snapshots-list').addEventListener('click', (e) => {
      const retryBtn = e.target?.closest?.('[data-sync-snapshots-retry]');
      if (retryBtn) {
        void runSyncAction({ op: 'snapshots' });
        return;
      }
      const btn = e.target?.closest?.('[data-sync-rollback]');
      if (!btn) return;
      const snapshotId = btn.getAttribute('data-sync-rollback');
      const label = btn.getAttribute('data-sync-rollback-label') || snapshotId;
      if (!snapshotId) return;
      ui.pendingSyncConfirm = { kind: 'syncRollback', snapshotId, label };
      resetConfirms('syncDanger', { openerEl: btn });
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    $('sync-danger-cancel-btn').addEventListener('click', () => {
      resetConfirms('', { restoreFocus: true });
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    $('sync-danger-confirm-btn').addEventListener('click', async () => {
      if (ui.syncBusy || ui.busyAction || !ui.confirmArmed || !isConfirmOpen('syncDanger') || !ui.pendingSyncConfirm) return;
      const info = ui.pendingSyncConfirm;
      resetConfirms();
      if (info.kind === 'syncForcePush') {
        await executeSyncPush(true);
      } else if (info.kind === 'syncRollback') {
        await runSyncAction({ op: 'rollback', snapshotId: info.snapshotId }, `已回滚至 ${info.label}`);
      } else if (info.kind === 'syncDirectApplyCold') {
        const res = await runSyncAction({ op: 'applyCold' }, '已备份客户端设置并写入变更');
        if (res?.syncResult?.result?.missingMarketplace?.length > 0) {
          toast(`尚有 ${res.syncResult.result.missingMarketplace.length} 个官方插件可点击「立即补装插件」补齐`, 'info');
        }
      } else if (info.kind === 'syncDismissCold') {
        await runSyncAction({ op: 'dismissPending' }, '已放弃本次待应用变更');
      } else if (info.kind === 'syncLogoutGdrive') {
        await runSyncAction({ op: 'gdriveLogout' }, '已解除 Google Drive 授权');
      } else if (info.kind === 'syncClearPassphrase') {
        await runSyncAction({ op: 'configure', clearPassphrase: true }, '已移除加密同步主密码');
      }
    });
    $('sync-restart-apply-btn').addEventListener('click', () => {
      if (isConfirmOpen('syncColdRestart')) resetConfirms();
      else resetConfirms('syncColdRestart', { openerEl: $('sync-restart-apply-btn') });
      renderClientView();
    });
    $('sync-cold-restart-cancel-btn').addEventListener('click', () => {
      resetConfirms('', { restoreFocus: true });
      renderClientView();
    });
    $('sync-cold-restart-confirm-btn').addEventListener('click', async () => {
      if (ui.syncBusy || ui.busyAction || !ui.confirmArmed || ui.activeTab !== 'maint' || !isConfirmOpen('syncColdRestart')) {
        return;
      }
      const res = await runSyncAction({ op: 'restartApplyCold', installMarketplace: true });
      if (res?.syncResult?.ok) {
        resetConfirms();
        renderClientView();
        toast(res.syncResult?.restartResult?.message || '已安排重启并应用同步变更，请稍候…', 'success');
      }
    });
    $('sync-apply-cold-btn').addEventListener('click', async () => {
      const p = ui.data?.sync?.pendingCold || {};
      const onlyMp = !p.hasColdConfig && !(p.lockedFileCount > 0) && !(p.pendingPluginBlobsCount > 0) && (p.missingMarketplace || []).length > 0;
      if (onlyMp) {
        const res = await runSyncAction({ op: 'installMarketplace' });
        const pi = res?.syncResult?.result?.pluginInstall;
        if (pi) {
          const okN = pi.installed?.length || 0;
          const failN = pi.failed?.length || 0;
          toast(
            failN > 0
              ? `已补装 ${okN} 个官方插件，${failN} 个失败（可在插件市场手动安装）`
              : `已成功补装 ${okN} 个官方市场插件`,
            failN > 0 ? 'warn' : 'success'
          );
        }
        return;
      }
      ui.pendingSyncConfirm = { kind: 'syncDirectApplyCold' };
      resetConfirms('syncDanger', { openerEl: $('sync-apply-cold-btn') });
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    $('sync-dismiss-cold-btn').addEventListener('click', () => {
      ui.pendingSyncConfirm = { kind: 'syncDismissCold' };
      resetConfirms('syncDanger', { openerEl: $('sync-dismiss-cold-btn') });
      if (ui.data) renderSyncCard(ui.data.sync || null);
    });
    $('cn-translate-agy-refresh').addEventListener('click', () => {
      ui.agyStatusMsg = '';
      void loadTranslateAgyModels({ force: true });
    });
    $('cn-translate-agy-model').addEventListener('change', (e) => {
      const val = String(e.target.value || 'auto').trim() || 'auto';
      ui.agyStatusMsg = '';
      void saveCnSetting({ translateModel: val }, `已切换 agy 翻译模型：${val === 'auto' ? '自动推荐' : val}`);
    });
    $('cn-translate-agy-test').addEventListener('click', () => void testAgyTranslateConfig());

    const applyCustomPreset = (url, hint, autoFetch) => {
      $('cn-custom-base-url').value = url;
      $('cn-custom-model-input').value = '';
      ui.customModels = [];
      ui.customFormDirty = true;
      ui.customStatusMsg = hint;
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      if (autoFetch) {
        void fetchCustomTranslateModels();
      } else {
        const hasKey = Boolean(ui.data?.cnToolkit?.state?.customTranslateHasApiKey) || Boolean($('cn-custom-api-key').value.trim());
        if (hasKey) void fetchCustomTranslateModels();
        else $('cn-custom-api-key').focus();
      }
    };
    $('cn-custom-preset-ollama').addEventListener('click', () =>
      applyCustomPreset('http://127.0.0.1:11434/v1', '已填入本机 Ollama 地址，正在拉取本地模型…', true)
    );
    $('cn-custom-preset-deepseek').addEventListener('click', () =>
      applyCustomPreset('https://api.deepseek.com/v1', '已填入 DeepSeek 地址，请填 API Key 后点击「拉取模型」', false)
    );
    $('cn-custom-preset-gemini').addEventListener('click', () =>
      applyCustomPreset('https://generativelanguage.googleapis.com/v1beta/openai', '已填入 Gemini OpenAI 兼容地址，请填 API Key 后点击「拉取模型」', false)
    );
    $('cn-custom-base-url').addEventListener('input', () => {
      ui.customFormDirty = true;
    });
    $('cn-custom-model-input').addEventListener('input', () => {
      ui.customFormDirty = true;
    });
    $('cn-custom-api-key').addEventListener('input', () => {
      ui.customFormDirty = true;
    });
    $('cn-custom-model-select').addEventListener('change', (e) => {
      $('cn-custom-model-input').value = String(e.target.value || '').trim();
      ui.customFormDirty = true;
    });
    $('cn-custom-fetch-models').addEventListener('click', () => void fetchCustomTranslateModels());
    $('cn-custom-save-btn').addEventListener('click', () => void saveCustomTranslateSettings({ runTest: false }));
    $('cn-custom-test-btn').addEventListener('click', () => void saveCustomTranslateSettings({ runTest: true }));
    for (const inputId of ['cn-custom-base-url', 'cn-custom-api-key', 'cn-custom-model-input']) {
      $(inputId).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void saveCustomTranslateSettings({ runTest: false });
        }
      });
    }
    $('cn-custom-key-clear').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ui.pendingTranslateConfirm = 'clearCustomKey';
      resetConfirms('translateDanger', { openerEl: $('cn-custom-key-clear') });
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
    });

    $('cn-title-engine-toggle').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ui.openDrawer = ui.openDrawer === 'titleEngine' ? '' : 'titleEngine';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
    });
    $('cn-title-engine-select').addEventListener('change', (e) => {
      const val = String(e.target.value || 'inherit').trim() || 'inherit';
      const labels = {
        inherit: '跟随思考引擎',
        google: '免费在线翻译',
        local: '本地离线小模型',
        agy: '官方 agy CLI',
        custom: '自定义 API',
      };
      const st = ui.data?.cnToolkit?.state || {};
      const activeProf = getActiveLocalMtProfile(st);
      if (val === 'local' && !getLocalMtProfileStatus(ui.data?.localMt, activeProf)?.ready) {
        ui.previewTranslateEngine = 'local';
        ui.openDrawer = 'translate';
        if (ui.data) renderTranslateControls(st);
        toast(`请先在下方下载 ${getLocalMtProfileMeta(activeProf).shortName}，完成后再启用`, 'info');
        return;
      }
      if (val === 'custom' && (!st.customTranslateBaseUrl || !st.customTranslateModel)) {
        ui.previewTranslateEngine = 'custom';
        ui.openDrawer = 'translate';
        if (ui.data) renderTranslateControls(st);
        toast('请先在下方完成自定义 API 配置并保存', 'info');
        return;
      }
      if (val === 'agy') void loadTranslateAgyModels();
      void saveCnSetting({ titleTranslateEngine: val }, `已切换对话标题引擎：${labels[val] || val}`);
    });
    $('cn-title-agy-model-select').addEventListener('change', (e) => {
      const val = String(e.target.value || 'auto').trim() || 'auto';
      void saveCnSetting({ titleTranslateModel: val }, `已切换对话标题 agy 模型：${val === 'auto' ? '自动推荐' : val}`);
    });

    // ---------- 分页 2：工具事件 ----------
    $('export-conv-select')?.addEventListener('change', (e) => {
      ui.selectedExportConvId = String(e.target.value || '').trim();
    });
    $('export-md-btn').addEventListener('click', async () => {
      if (ui.exportingMd || ui.busyAction) return;
      ui.exportingMd = true;
      renderToolsTab();
      try {
        const pickedId = String(ui.selectedExportConvId || $('export-conv-select')?.value || '').trim();
        const currentConvId =
          pickedId || String(ui.activeConversationId || (getConversationIdFn ? getConversationIdFn() : '') || '').trim();
        const res = await apiPost('/api/export/markdown', currentConvId ? { conversationId: currentConvId } : {});
        ui.lastExportedFile = res;
        toast(`已导出至下载目录：${res.fileName}`, 'success');
      } catch (err) {
        ui.lastExportedFile = null;
        toast(`导出失败：${formatUserError(err)}`, 'error');
      } finally {
        ui.exportingMd = false;
        renderToolsTab();
      }
    });

    $('export-reveal-btn').addEventListener('click', async () => {
      const fp = ui.lastExportedFile?.filePath;
      if (!fp) return;
      try {
        await apiPost('/api/file/reveal', { fileUri: fp });
      } catch (err) {
        toast(`打开位置失败：${err.message}`, 'error');
      }
    });

    $('brain-rescan-btn').addEventListener('click', () => {
      if (isConfirmOpen('cleanBrain')) resetConfirms();
      void loadBrainScan({ silent: false });
    });

    $('brain-clean-btn').addEventListener('click', () => {
      if (!ui.brainData || Date.now() - ui.brainLoadedAt > BRAIN_SCAN_FRESH_MS) {
        toast('扫描预览已过期，正在重新扫描…', 'info');
        void loadBrainScan();
        return;
      }
      if (Number(ui.brainData.reclaimableBytes || 0) < 1024) return;
      if (isConfirmOpen('cleanBrain')) {
        resetConfirms();
      } else {
        ui.confirmBrainToken = String(ui.brainData.scanToken || '');
        resetConfirms('cleanBrain');
      }
      renderToolsTab();
    });

    $('brain-clean-cancel-btn').addEventListener('click', () => {
      resetConfirms();
      renderToolsTab();
      $('brain-clean-btn')?.focus();
    });

    $('brain-clean-confirm-btn').addEventListener('click', async () => {
      const lockedToken = ui.confirmBrainToken;
      if (
        ui.busyAction ||
        ui.brainScanning ||
        !ui.confirmArmed ||
        ui.activeTab !== 'tools' ||
        !isConfirmOpen('cleanBrain') ||
        !lockedToken ||
        lockedToken !== (ui.brainData?.scanToken || '')
      ) {
        return;
      }
      ui.busyAction = 'cleanBrain';
      renderToolsTab();
      try {
        const res = await apiPost('/api/brain/clean', {
          scanToken: lockedToken,
        });
        resetConfirms();
        if (res?.scanAfter) {
          ui.brainData = res.scanAfter;
          ui.brainLoadedAt = Date.now();
        }
        const parts = [`已安全释放 ${formatBytesCompact(res?.freedBytes || 0)}`];
        if (res?.skippedChanged > 0) parts.push(`已跳过 ${res.skippedChanged} 项近期变动`);
        if (res?.failedCount > 0) parts.push(`${res.failedCount} 项未能删除`);
        toast(parts.join('，'), res?.failedCount > 0 ? 'warn' : 'success');
        if (!res?.scanAfter) await loadBrainScan();
      } catch (err) {
        toast(`清理失败：${err.message}`, 'error');
      } finally {
        ui.busyAction = '';
        renderToolsTab();
      }
    });

    function scrollCardIntoViewAfterFrame(cardId) {
      if (ui.scrollFocusRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(ui.scrollFocusRafId);
        ui.scrollFocusRafId = 0;
      }
      const run = () => {
        ui.scrollFocusRafId = 0;
        if (destroyed) return;
        try {
          $(cardId)?.scrollIntoView?.({
            block: 'nearest',
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          });
        } catch {}
      };
      if (typeof requestAnimationFrame === 'function') ui.scrollFocusRafId = requestAnimationFrame(run);
      else run();
    }

    // 全屏 MCP App 总览快捷卡片与刷新按钮事件
    $('mcp-kpi-desktop')?.addEventListener('click', () => {
      setActiveTab('maint', { mcpKpi: 'desktop' });
      if (!ui.data?.cdp?.connected) {
        try { $('cdp-primary-btn')?.focus?.(); } catch {}
      }
    });
    $('mcp-kpi-translate')?.addEventListener('click', () => {
      setActiveTab('features', { mcpKpi: 'translate' });
      ui.openDrawer = 'translate';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      scrollCardIntoViewAfterFrame('card-group-translate');
    });
    $('mcp-kpi-usage')?.addEventListener('click', () => setActiveTab('tools', { mcpKpi: 'usage' }));
    $('mcp-kpi-sync')?.addEventListener('click', () => {
      setActiveTab('maint', { mcpKpi: 'sync' });
      scrollCardIntoViewAfterFrame('card-cloud-sync');
    });
    $('mcp-quick-refresh-btn')?.addEventListener('click', async () => {
      if (ui.refreshing || ui.usageRefreshing) return;
      ui.refreshing = true;
      renderMcpGlobalOverview();
      try {
        const [stRes, usRes] = await Promise.allSettled([
          loadState({ force: true, refreshEnv: true, throwOnError: true }),
          loadUsageStats({ force: true, throwOnError: true }),
        ]);
        if (stRes.status === 'rejected') {
          toast(`刷新状态失败：${formatUserError(stRes.reason, '后台暂不可达')}`, 'error');
        } else if (usRes.status === 'rejected') {
          toast(`状态已刷新，用量统计获取失败：${formatUserError(usRes.reason)}`, 'warn');
        } else {
          toast('状态与本机用量已刷新', 'success');
        }
      } finally {
        ui.refreshing = false;
        renderMcpGlobalOverview();
      }
    });

    function hydrateState(snapshot) {
      if (destroyed || !snapshot || typeof snapshot !== 'object') return;
      ui.connFailStreak = 0;
      ui.etag = snapshot.etag || '';
      ui.data = snapshot;
      renderAll();
    }

    // ---------- 生命周期与控制器 ----------
    if (opts.initialState && typeof opts.initialState === 'object') {
      hydrateState(opts.initialState);
    } else {
      void loadState({ force: true });
    }
    if (isMcpGlobal) void loadUsageStats();

    const pollTimer = setInterval(() => {
      if (destroyed || !isVisibleFn()) return;
      void loadState();
      const now = Date.now();
      if ((ui.activeTab === 'tools' || isMcpGlobal) && now - ui.usageLoadedAt > USAGE_FRESH_MS && now >= ui.usageNextRetryAt) {
        void loadUsageStats();
      }
    }, POLL_MS);

    function resetTransients() {
      if (destroyed) return;
      const hadConfirm = Boolean(ui.activeConfirm || ui.confirmBrainToken || !ui.confirmArmed);
      if (hadConfirm) resetConfirms();
      if (hadConfirm && ui.data) {
        renderToolsTab();
        renderClientView();
      }
    }

    const visHandler = () => {
      if (destroyed) return;
      if (!isVisibleFn()) {
        resetTransients();
      } else {
        void loadState({ force: true });
        if ((ui.activeTab === 'tools' || isMcpGlobal) && Date.now() >= ui.usageNextRetryAt) void loadUsageStats();
      }
    };
    const focusHandler = () => {
      if (destroyed) return;
      if (isVisibleFn()) void loadState();
    };
    document.addEventListener('visibilitychange', visHandler);
    window.addEventListener('focus', focusHandler);

    return {
      switchView(view) {
        if (destroyed) return;
        if (view === 'features' || view === 'settings' || view === 'tools' || view === 'maint') {
          setActiveTab(view);
        }
      },
      setConversationId(id) {
        ui.activeConversationId = typeof id === 'string' ? id.trim() : '';
      },
      setTheme(theme) {
        if (!destroyed && theme && themeEl) themeEl.dataset.theme = theme;
      },
      hydrateState,
      reload(force = true, refreshEnv = false) {
        if (destroyed) return;
        if ((ui.activeTab === 'tools' || isMcpGlobal) && (force || Date.now() >= ui.usageNextRetryAt)) {
          void loadUsageStats({ force });
        }
        return loadState({ force, refreshEnv });
      },
      resetTransients,
      destroy() {
        if (destroyed) return;
        destroyed = true;
        clearInterval(pollTimer);
        clearTimeout(ui.toastTimer);
        clearTimeout(ui.toastBumpTimer);
        clearTimeout(ui.toastShakeTimer);
        clearTimeout(ui.confirmArmTimer);
        clearTimeout(ui.titleDoneTimer);
        for (const tid of activeSwitchTimers) clearTimeout(tid);
        activeSwitchTimers.clear();
        if (typeof cancelAnimationFrame === 'function') {
          for (const raf of [ui.revealRafId, ui.confirmFocusRafId, ui.scrollFocusRafId, themeRafId]) {
            if (raf) {
              try { cancelAnimationFrame(raf); } catch (_e) {}
            }
          }
          ui.revealRafId = 0;
          ui.confirmFocusRafId = 0;
          ui.scrollFocusRafId = 0;
          themeRafId = 0;
        }
        stopLocalMtPolling();
        if (themeObserver) themeObserver.disconnect();
        colorProbeCanvas = null;
        colorProbeCtx = null;
        document.removeEventListener('visibilitychange', visHandler);
        window.removeEventListener('focus', focusHandler);
        if (typeof root.removeEventListener === 'function') root.removeEventListener('keydown', rootKeydownHandler);
      },
    };
  }

  window.__kupadeskMountPanel = mountKupaDeskPanel;
  window.__kupadeskMountPanelVersion = PANEL_CTRL_VERSION;
  if (!window.__kupadeskPanelEmbedded && typeof document !== 'undefined' && document.getElementById('card-desktop-mount')) {
    mountKupaDeskPanel({ root: document, themeEl: document.documentElement, embedded: false });
  }
})();

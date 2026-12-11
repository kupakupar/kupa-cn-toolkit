(() => {
  const PANEL_CTRL_VERSION = '2.6.0';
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
      toastTimer: null,
      toastBumpTimer: null,
      cnNeedsReload: false,
      activeConfirm: '', // '' | 'mainRestart' | 'advRestart' | 'releaseRestart' | 'cleanBrain' | 'syncColdRestart'
      confirmBrainToken: '',
      confirmArmTimer: null,
      confirmArmed: true,
      releasePhase: 'idle', // 'idle' | 'checking' | 'applying'
      dismissedReleaseVersion: '',
      usageData: null,
      usageLoadedAt: 0,
      usageRefreshing: false,
      usageFailStreak: 0,
      usageNextRetryAt: 0,
      brainData: null,
      brainLoadedAt: 0,
      brainScanning: false,
      exportingMd: false,
      lastExportedFile: null,
      activeConversationId: '',
      selectedExportConvId: '',
      titlePhase: 'idle', // 'idle' | 'scanning' | 'translating' | 'justDone'
      titleProgressText: '',
      titleDoneTimer: null,
      predictModels: null,
      predictModelsLoadedAt: 0,
      predictModelsLoading: false,
      openDrawer: '', // '' | 'translate' | 'titleEngine' | 'syncSnapshots'
      translateAgyModels: null,
      translateAgyLoadedAt: 0,
      translateAgyLoading: false,
      translateAgyError: '',
      customModels: [],
      translateOp: 'idle', // 'idle' | 'fetchingCustom' | 'testingCustom' | 'testingAgy' | 'testingLocal' | 'removingLocal'
      localPollTimer: null,
      localStatusMsg: '',
      syncBusy: false,
      syncSnapshots: [],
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

    function toast(msg, variant = 'info') {
      if (destroyed) return;
      const el = $('toast');
      if (!el) return;
      const wasVisible = el.classList.contains('show');
      el.textContent = msg;
      el.classList.remove('toast--error', 'toast--warn', 'toast--success', 'bump');
      if (variant === 'error') el.classList.add('toast--error');
      else if (variant === 'warn') el.classList.add('toast--warn');
      else if (variant === 'success') el.classList.add('toast--success');
      el.setAttribute('aria-hidden', 'false');
      el.classList.add('show');
      if (wasVisible && variant !== 'error') {
        void el.offsetWidth;
        el.classList.add('bump');
        clearTimeout(ui.toastBumpTimer);
        ui.toastBumpTimer = setTimeout(() => {
          if (!destroyed) el.classList.remove('bump');
        }, 180);
      }
      clearTimeout(ui.toastTimer);
      const holdMs = variant === 'error' ? 3600 : variant === 'warn' ? 3000 : 2400;
      ui.toastTimer = setTimeout(() => {
        if (destroyed) return;
        el.classList.remove('show', 'bump');
        el.setAttribute('aria-hidden', 'true');
      }, holdMs);
    }

    function pulseSwitchError(inputEl) {
      if (destroyed) return;
      const sw = inputEl?.closest?.('.switch');
      if (!sw) return;
      sw.classList.remove('error-shake');
      void sw.offsetWidth;
      sw.classList.add('error-shake');
      setTimeout(() => {
        if (!destroyed) sw.classList.remove('error-shake');
      }, 300);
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
        if (pathname === '/api/prompt/predict-models') return invokeFn('prompt.predictModels', { force: qs.get('force') === '1' });
        throw new Error(`未知接口: ${pathname}`);
      }
      const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const res = await f(path, { method: 'GET' });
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
      const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const res = await f(path, {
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
          ui.usageFailStreak = 0;
          ui.usageNextRetryAt = 0;
          if (!silent) toast('用量统计已刷新', 'success');
        } else {
          ui.usageFailStreak = Math.min(ui.usageFailStreak + 1, 4);
          ui.usageNextRetryAt = Date.now() + Math.min(USAGE_FRESH_MS, 15_000 * 2 ** (ui.usageFailStreak - 1));
        }
      } catch (err) {
        if (destroyed) return;
        ui.usageFailStreak = Math.min(ui.usageFailStreak + 1, 4);
        ui.usageNextRetryAt = Date.now() + Math.min(USAGE_FRESH_MS, 15_000 * 2 ** (ui.usageFailStreak - 1));
        if (!silent) toast(`刷新用量失败：${err.message}`, 'error');
        if (throwOnError) throw err;
      } finally {
        ui.usageRefreshing = false;
        if (!destroyed && ui.data) renderToolsTab();
      }
    }

    async function loadBrainScan({ skipRender = false } = {}) {
      if (destroyed || ui.brainScanning) return;
      // 任何重扫立即撤销已打开的旧清理确认，防止确认清单 A 却提交清单 B（P1-1）
      if (isConfirmOpen('cleanBrain')) {
        resetConfirms();
      } else if (ui.confirmBrainToken) {
        ui.confirmBrainToken = '';
      }
      ui.brainScanning = true;
      if (!skipRender && ui.data) renderToolsTab();
      try {
        const res = await apiGet('/api/brain/scan');
        if (destroyed) return;
        if (res && typeof res === 'object') {
          ui.brainData = res;
          ui.brainLoadedAt = Date.now();
        }
      } catch {
        // 静默兜底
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

    function setActiveTab(nextTab, { focusTab = false } = {}) {
      if (destroyed) return;
      const target = normalizeTabName(nextTab);
      if (ui.activeTab !== target) {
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
      const dictVer = cn.bundledCnVersion || '2.39.0';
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
      const dictVer = cn.bundledCnVersion || '2.39.0';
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
          kDeskSub.textContent = `${cdp.port ? `CDP :${cdp.port}` : 'CDP 已连'} · ${winCount > 0 ? `${winCount} 个窗口生效` : '免改原文件'} · 词库 v${dictVer}`;
        } else if (hasInjectError) {
          kDeskVal.classList.add('is-warn');
          kDeskVal.textContent = '加载异常';
          kDeskSub.textContent = '点击前往维护页重新同步模块';
        } else {
          kDeskVal.classList.add('is-warn');
          kDeskVal.textContent = '待重启启用';
          kDeskSub.textContent = '点击前往维护页一键开启增强';
        }
      }

      const kTrVal = $('mcp-kpi-translate-val');
      const kTrSub = $('mcp-kpi-translate-sub');
      if (kTrVal && kTrSub) {
        kTrVal.className = 'mcp-kpi-val';
        const eng = st.translateEngine || 'google';
        const engNames = {
          local: '本地离线小模型',
          google: '免费在线翻译',
          free: '免费在线翻译',
          agy: '官方 agy CLI',
          custom: '自定义 API',
        };
        kTrVal.textContent = engNames[eng] || '免费在线翻译';
        if (eng === 'local') {
          kTrSub.textContent = localMt.ready
            ? 'Bergamot v2.2 就绪 · 零限流零外连'
            : localMt.downloading
              ? `离线模型下载中 ${localMt.progressPct || 0}%`
              : '点击下方展开按需下载离线模型';
        } else if (eng === 'agy') {
          kTrSub.textContent = `模型：${st.translateModel && st.translateModel !== 'auto' ? st.translateModel : '自动低消耗'}`;
        } else if (eng === 'custom') {
          kTrSub.textContent = st.customTranslateModel ? `模型：${st.customTranslateModel}` : '已接自定义 OpenAI / Ollama';
        } else {
          kTrSub.textContent = '思考展开与侧边栏标题自动译中';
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
        } else {
          kUseVal.textContent = ui.usageRefreshing ? '统计中…' : '--';
          kUseSub.textContent = '本机 12 周 Token 与 Prompt Cache';
        }
      }

      const kSyncVal = $('mcp-kpi-sync-val');
      const kSyncSub = $('mcp-kpi-sync-sub');
      if (kSyncVal && kSyncSub) {
        kSyncVal.className = 'mcp-kpi-val tabular-nums';
        const bName = sync.backend === 'gdrive' ? 'Google Drive' : '本地云盘';
        const rName = sync.role === 'secondary' ? '副机' : '主机';
        const e2ee = sync.hasPassphrase ? ' · E2EE' : '';
        if (!sync.enabled) {
          kSyncVal.textContent = '未开启';
          kSyncSub.textContent = '点击前往维护页配置跨机云同步';
        } else if (sync.lastError) {
          kSyncVal.classList.add('is-err');
          kSyncVal.textContent = '同步异常';
          kSyncSub.textContent = sync.lastError;
        } else if (sync.pendingCold?.hasPending) {
          kSyncVal.classList.add('is-warn');
          kSyncVal.textContent = '待冷态应用';
          kSyncSub.textContent = `v${sync.pendingCold.sourceRevision || 0} 暂存就绪 · 点击前往重启应用`;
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

      $('mcp-kpi-translate')?.classList.toggle('is-current', ui.activeTab === 'features');
      $('mcp-kpi-usage')?.classList.toggle('is-current', ui.activeTab === 'tools');
      $('mcp-kpi-desktop')?.classList.toggle('is-current', ui.activeTab === 'maint');
      $('mcp-kpi-sync')?.classList.toggle('is-current', ui.activeTab === 'maint');
    }

    function renderToolsTab() {
      if (destroyed) return;
      const u = ui.usageData;
      const b = ui.brainData;

      // 导出 Markdown（同步下拉最近对话列表）
      const exportSel = $('export-conv-select');
      if (exportSel) {
        const convList = Array.isArray(ui.data?.recentConversations) ? ui.data.recentConversations : [];
        const sig = convList.map((c) => `${c.id}:${c.title}`).join('|');
        if (exportSel.dataset.renderKey !== sig) {
          exportSel.dataset.renderKey = sig;
          const prevVal = ui.selectedExportConvId || exportSel.value || '';
          exportSel.innerHTML = '';
          const autoOpt = document.createElement('option');
          autoOpt.value = '';
          autoOpt.textContent = '自动（当前/最近）';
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
        } else {
          if (reclaimBadge) reclaimBadge.classList.add('hidden');
          setHtmlIfChanged(catList, 'empty', '');
          catList.classList.add('hidden');
          cleanBtn.disabled = false;
          setHtmlIfChanged(cleanBtn, 'scan', '扫描可释放空间');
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
          dropText.textContent = `近 30 分钟连续出现缓存掉命（${drop.prevPct}% → ${drop.currPct}%）`;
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
          hmMeta.textContent = `本机累计 ${formatTokensCompact(u.total?.totalTokens)} Token · ${u.trackedConversations || 0} 个会话`;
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
                return `<span class="${cls}" title="${esc(tip)}"></span>`;
              })
              .join('');
          }
        }
      } else if (hmEl && hmEl.dataset.hmKey !== 'skeleton') {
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
      $('cdp-enable-topbar').checked = st.enableTopbarWidget === true;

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
      renderSyncCard(d.sync || null);

      const rel = d.release || null;
      const toolVer = d.pluginVersion || PANEL_CTRL_VERSION;
      const dictVer = cn.bundledCnVersion || '2.39.0';
      const relSuffix = rel?.pendingRestart
        ? `已更新 v${rel.installedVersion}（待重启）`
        : rel?.hasUpdate
          ? `可升级 v${rel.latestVersion}`
          : rel?.checkedAt > 0 && !rel?.lastError
            ? '已是最新'
            : '';

      $('info-client-ver').textContent = cliVer ? `Antigravity v${cliVer}` : 'Antigravity';
      $('info-plugin-ver').textContent = relSuffix ? `v${toolVer} · ${relSuffix}` : `v${toolVer}`;
      $('info-dict-ver').textContent = `v${dictVer}`;
      const chParts = [];
      if (cdpConnected && cdp.port) chParts.push(`CDP :${cdp.port}`);
      else chParts.push('未连接');
      if (scConfigured) chParts.push('快捷方式已护航');
      $('info-runtime-ch').textContent = chParts.join(' · ');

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
      if (titleBusy) {
        titleInfoEl.textContent = ui.titleProgressText || '正在将英文历史标题译为中文…';
        setHtmlIfChanged(titleBtnEl, 'translating', `${SPINNER_HTML}<span>翻译中…</span>`);
        titleBtnEl.disabled = true;
      } else if (ui.titlePhase === 'justDone') {
        titleInfoEl.textContent = '✓ 历史英文标题已全部译为中文';
        setHtmlIfChanged(titleBtnEl, 'done', '已完成');
        titleBtnEl.disabled = true;
      } else if (pendingTitleCount > 0) {
        titleInfoEl.textContent = `发现 ${pendingTitleCount} 条英文历史标题`;
        setHtmlIfChanged(titleBtnEl, `pending:${pendingTitleCount}`, `全部译为中文 (${pendingTitleCount})`);
        titleBtnEl.disabled = false;
      }

      $('cn-lang-rule').checked = ruleOk;
      $('cn-prompt-presets').checked = st.enablePromptPresets !== false;
      const predictOn = st.enablePromptPredict === true;
      $('cn-prompt-predict').checked = predictOn;
      setCollapse($('cn-prompt-predict-opts-wrap'), predictOn);
      renderPromptPredictControls(st, ui.data?.promptPredict || null);
      if (predictOn) void loadPredictModels();
      $('cn-auto-translate-thinking').checked = st.autoTranslateThinking !== false;
      renderTranslateControls(st);
    }

    function formatEngineShortLabel(engine, model, customModel) {
      if (engine === 'local') return '本地离线小模型';
      if (engine === 'agy') {
        const m = String(model || 'auto').trim();
        return m && m !== 'auto' ? `官方 agy（${m}）` : '官方 agy（自动选模）';
      }
      if (engine === 'custom') {
        const cm = String(customModel || '').trim();
        return cm ? `自备 API（${cm}）` : '自备 API（待配置）';
      }
      return '免费在线翻译';
    }

    function formatEngineCompactLabel(engine, model, customModel) {
      if (engine === 'local') return '离线小模型';
      if (engine === 'agy') {
        const m = String(model || 'auto').trim();
        return m && m !== 'auto' ? m : '官方 agy';
      }
      if (engine === 'custom') {
        const cm = String(customModel || '').trim();
        return cm || '自备 API';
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

      // 思考译中摘要 & 展开区
      $('cn-translate-engine-summary').textContent = `当前：${formatEngineShortLabel(eng, agyModel, customModel)}`;
      const translateOpen = ui.openDrawer === 'translate';
      const cfgToggle = $('cn-translate-config-toggle');
      cfgToggle.setAttribute('aria-expanded', translateOpen ? 'true' : 'false');
      cfgToggle.textContent = translateOpen ? '收起设置' : '调整引擎';
      setCollapse($('cn-translate-opts-wrap'), translateOpen);

      const seg = $('cn-translate-engine-seg');
      if (seg) seg.dataset.active = eng;
      for (const [id, key] of [
        ['cn-eng-btn-google', 'google'],
        ['cn-eng-btn-local', 'local'],
        ['cn-eng-btn-agy', 'agy'],
        ['cn-eng-btn-custom', 'custom'],
      ]) {
        const btn = $(id);
        if (!btn) continue;
        const on = eng === key;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      const lmReady = Boolean(localMt?.ready);
      const lmDownloading = Boolean(localMt?.downloading);
      $('cn-translate-engine-hint').textContent =
        eng === 'google'
          ? lmReady
            ? '免费接口易撞 429，建议切已就绪的「小模型」零限流'
            : '免费接口易撞 429，推荐切换「小模型」（56 MB 离线无上限）'
          : eng === 'local'
            ? '纯本地 WASM 离线翻译，免 Key、零限流、零风控'
            : eng === 'agy'
              ? '使用官方 agy CLI，严格校验真实可用模型'
              : '支持本机 Ollama 与任意 OpenAI 兼容接口';

      $('cn-translate-local-panel').classList.toggle('hidden', eng !== 'local');
      $('cn-translate-agy-panel').classList.toggle('hidden', eng !== 'agy');
      $('cn-translate-custom-panel').classList.toggle('hidden', eng !== 'custom');

      // 本地离线小模型状态区
      const lmPct = Math.max(0, Math.min(100, Number(localMt?.progressPct || 0)));
      const lmBadge = $('cn-local-mt-badge');
      lmBadge.textContent = lmDownloading ? `下载中 ${lmPct}%` : lmReady ? '已就绪 · 56 MB' : '未下载';
      const lmProgWrap = $('cn-local-mt-progress-wrap');
      lmProgWrap.classList.toggle('hidden', !lmDownloading);
      lmProgWrap.setAttribute('aria-valuenow', String(lmPct));
      $('cn-local-mt-progress-fill').style.width = `${lmPct}%`;
      const lmDlBtn = $('cn-local-mt-download-btn');
      lmDlBtn.classList.toggle('hidden', lmReady && !lmDownloading);
      lmDlBtn.disabled = lmDownloading;
      lmDlBtn.textContent = lmDownloading ? `下载中 ${lmPct}%…` : '下载小模型 (56 MB)';
      const lmTestBtn = $('cn-local-mt-test-btn');
      lmTestBtn.classList.toggle('hidden', !lmReady || lmDownloading);
      const translateOpBusy = ui.translateOp !== 'idle';
      lmTestBtn.disabled = translateOpBusy;
      lmTestBtn.textContent = ui.translateOp === 'testingLocal' ? '测试中…' : '测试';
      const lmRmBtn = $('cn-local-mt-remove-btn');
      lmRmBtn.classList.toggle('hidden', !lmReady || lmDownloading);
      lmRmBtn.disabled = translateOpBusy;
      lmRmBtn.textContent = ui.translateOp === 'removingLocal' ? '清理中…' : '清理';
      const lmStatusEl = $('cn-translate-local-status');
      if (ui.localStatusMsg) {
        lmStatusEl.textContent = ui.localStatusMsg;
      } else if (lmDownloading) {
        const curFile = localMt?.currentFile ? `（${localMt.currentFile}）` : '';
        lmStatusEl.textContent = `正在从 Mozilla 官方 CDN 下载并校验 SHA-256：${lmPct}% ${curFile}`;
      } else if (localMt?.error) {
        lmStatusEl.textContent = `异常：${localMt.error}`;
      } else if (lmReady) {
        lmStatusEl.textContent = localMt?.workerRunning
          ? '已就绪 · 独立 WASM 线程热运行中（空闲 5 分钟自动释放内存）'
          : '已就绪 · 首次翻译约 0.2 秒热启，零限流免 Key';
      } else {
        lmStatusEl.textContent = '按需下载 Mozilla 官方 en→zh-Hans v2.2 量化模型（约 56 MB，升级保留）';
      }
      if (lmDownloading && !ui.localPollTimer) {
        startLocalMtPolling();
      } else if (!lmDownloading && ui.localPollTimer) {
        stopLocalMtPolling();
      }

      const agyList = Array.isArray(ui.translateAgyModels) ? ui.translateAgyModels : [];
      renderAgyModelSelect($('cn-translate-agy-model'), agyModel, agyList);
      $('cn-translate-agy-refresh').disabled = ui.translateAgyLoading;
      $('cn-translate-agy-refresh').textContent = ui.translateAgyLoading ? '刷新中…' : '刷新模型';
      $('cn-translate-agy-test').disabled = translateOpBusy;
      $('cn-translate-agy-test').textContent = ui.translateOp === 'testingAgy' ? '测试中…' : '测试';

      const agyStatusEl = $('cn-translate-agy-status');
      if (ui.agyStatusMsg) {
        agyStatusEl.textContent = ui.agyStatusMsg;
      } else if (ui.translateAgyError) {
        agyStatusEl.textContent = ui.translateAgyError;
      } else if (Array.isArray(ui.translateAgyModels)) {
        const staleWarn =
          agyModel !== 'auto' && !agyList.some((m) => m.id === agyModel)
            ? `（当前所选 ${agyModel} 已不在列表，将自动回退真实模型）`
            : '';
        agyStatusEl.textContent = `已校验 ${agyList.length} 个真实可用 agy 模型${staleWarn}`;
      } else {
        agyStatusEl.textContent = '实时校验 agy models，绝不调用不存在的模型';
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
      $('cn-custom-test-btn').disabled = translateOpBusy;
      $('cn-custom-test-btn').textContent = ui.translateOp === 'testingCustom' ? '测试中…' : '保存并测试';
      $('cn-translate-custom-status').textContent =
        ui.customStatusMsg ||
        (customUrl && customModel
          ? `当前已保存：${customModel}（${customUrl}）`
          : '先填接口地址并点击「拉取模型」，确认真实可用模型后再保存');

      // 对话标题引擎摘要 & 展开区
      const titleTagEl = $('cn-title-engine-tag');
      if (titleEng === 'inherit') {
        titleTagEl.textContent = formatEngineCompactLabel(eng, agyModel, customModel);
        titleTagEl.title = `跟随思考译中：${formatEngineShortLabel(eng, agyModel, customModel)}`;
      } else {
        titleTagEl.textContent = formatEngineCompactLabel(titleEng, titleAgyModel, customModel);
        titleTagEl.title = `标题独立引擎：${formatEngineShortLabel(titleEng, titleAgyModel, customModel)}`;
      }
      const titleEngineOpen = ui.openDrawer === 'titleEngine';
      const titleToggle = $('cn-title-engine-toggle');
      titleToggle.setAttribute('aria-expanded', titleEngineOpen ? 'true' : 'false');
      titleToggle.textContent = titleEngineOpen ? '收起' : '调整';
      setCollapse($('cn-title-engine-wrap'), titleEngineOpen);

      const titleEngSel = $('cn-title-engine-select');
      if (titleEngSel && titleEngSel.value !== titleEng) titleEngSel.value = titleEng;
      $('cn-title-agy-model-row').classList.toggle('hidden', titleEng !== 'agy');
      renderAgyModelSelect($('cn-title-agy-model-select'), titleAgyModel, agyList);
      $('cn-title-engine-note').textContent =
        titleEng === 'inherit'
          ? `当前跟随思考译中：${formatEngineShortLabel(eng, agyModel, customModel)}`
          : titleEng === 'local'
            ? lmReady
              ? '使用本地离线小模型（免 Key、无上限、毫秒级译名）'
              : '尚未下载本地离线小模型，请先在下方「调整引擎 → 小模型」下载（56 MB）'
            : titleEng === 'agy'
              ? '走官方 agy CLI 实时校验模型；常驻 Sidecar 自动译中标题'
              : titleEng === 'custom'
                ? customUrl && customModel
                  ? `复用下方自定义 API：${customModel}`
                  : '尚未配置自定义 API，请在下方「思考过程展开自动译中 → 调整引擎」中配置并拉取模型'
                : '使用免费在线翻译（高频批量补译时可能触发 429 限流）';

      if ((translateOpen && eng === 'agy') || (titleEngineOpen && titleEng === 'agy')) {
        void loadTranslateAgyModels();
      }
    }

    function renderSyncCard(sync) {
      const s = sync || { enabled: false, backend: 'local', role: 'primary', pendingCold: { hasPending: false } };
      const enabled = Boolean(s.enabled);
      const backend = s.backend === 'gdrive' ? 'gdrive' : 'local';
      const role = s.role === 'secondary' ? 'secondary' : 'primary';
      const pendingCold = s.pendingCold || {};

      $('sync-enabled-toggle').checked = enabled;
      setCollapse($('sync-body-wrap'), enabled);

      const badge = $('sync-status-badge');
      badge.className = 'inline-badge';
      if (!enabled) {
        badge.textContent = '未开启';
      } else if (ui.syncBusy || s.syncing) {
        badge.classList.add('accent');
        badge.textContent = '同步中';
      } else if (s.lastError) {
        badge.classList.add('err');
        badge.textContent = '异常';
      } else if (pendingCold.hasPending) {
        badge.classList.add('warn');
        badge.textContent = '待冷态应用';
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
        subEl.textContent = '零私有云 · 本地云盘或 Google Drive 隐藏目录';
      } else {
        const bName = backend === 'gdrive' ? 'Google Drive' : '本地云盘';
        const rName = role === 'secondary' ? '副机' : '主机';
        const verPart = s.lastRevision > 0 ? `v${s.lastRevision}` : '未初始化';
        subEl.textContent = `${bName} · ${rName} · ${verPart}`;
      }

      const bSeg = $('sync-backend-seg');
      bSeg.dataset.active = backend;
      $('sync-backend-local-btn').classList.toggle('on', backend === 'local');
      $('sync-backend-local-btn').setAttribute('aria-checked', backend === 'local' ? 'true' : 'false');
      $('sync-backend-gdrive-btn').classList.toggle('on', backend === 'gdrive');
      $('sync-backend-gdrive-btn').setAttribute('aria-checked', backend === 'gdrive' ? 'true' : 'false');

      const rSeg = $('sync-role-seg');
      rSeg.dataset.active = role;
      $('sync-role-primary-btn').classList.toggle('on', role === 'primary');
      $('sync-role-primary-btn').setAttribute('aria-checked', role === 'primary' ? 'true' : 'false');
      $('sync-role-secondary-btn').classList.toggle('on', role === 'secondary');
      $('sync-role-secondary-btn').setAttribute('aria-checked', role === 'secondary' ? 'true' : 'false');

      $('sync-local-box').classList.toggle('hidden', backend !== 'local');
      $('sync-gdrive-box').classList.toggle('hidden', backend !== 'gdrive');

      const hydSig = `${s.localDir || ''}|${s.gdriveClientId || ''}`;
      if (!ui.syncFormDirty && ui.syncHydratedSig !== hydSig) {
        $('sync-local-dir-input').value = s.localDir || '';
        $('sync-gdrive-client-id').value = s.gdriveClientId || '';
        ui.syncHydratedSig = hydSig;
      }

      const gdAuth = Boolean(s.gdriveAuthorized);
      const gdPending = Boolean(s.oauthPending);
      $('sync-gdrive-auth-btn').disabled = ui.syncBusy;
      $('sync-gdrive-auth-btn').textContent = gdPending ? '等待浏览器授权…' : gdAuth ? '重新授权' : '登录 Google Drive';
      $('sync-gdrive-open-url-btn').classList.toggle('hidden', !gdPending || !s.oauthAuthUrl);
      $('sync-gdrive-logout-btn').classList.toggle('hidden', !gdAuth);
      $('sync-gdrive-status-line').textContent = gdAuth
        ? '✓ 已授权 Google Drive 隐藏 appDataFolder（凭据经本机加密存储）'
        : gdPending
          ? '已在浏览器打开授权页，完成后状态将自动刷新'
          : '仅申请非敏感 drive.appdata 权限，不污染云盘根目录';

      const hasPwd = Boolean(s.hasPassphrase);
      $('sync-e2ee-badge').textContent = hasPwd ? '已加密保护' : '未设置';
      $('sync-passphrase-clear-btn').classList.toggle('hidden', !hasPwd);
      $('sync-passphrase-save-btn').disabled = ui.syncBusy;

      const opDisabled = Boolean(ui.syncBusy || s.syncing || !s.configured);
      $('sync-push-btn').disabled = opDisabled;
      $('sync-pull-btn').disabled = opDisabled;
      $('sync-snapshots-toggle-btn').disabled = opDisabled;
      const snapshotsOpen = ui.openDrawer === 'syncSnapshots';
      $('sync-snapshots-toggle-btn').textContent = snapshotsOpen ? '收起快照' : '快照回滚';

      const pendingBlobCount = Number(pendingCold.pendingPluginBlobsCount || 0);
      const hasColdFileOrCfg = Boolean(pendingCold.hasColdConfig || pendingCold.lockedFileCount > 0 || pendingBlobCount > 0);
      const missingMpCount = (pendingCold.missingMarketplace || []).length;
      const showCold = Boolean(enabled && pendingCold.hasPending);
      setCollapse($('sync-pending-cold-wrap'), showCold);
      if (showCold) {
        const parts = [];
        if (pendingCold.hasColdConfig) parts.push('config.json 白名单');
        if (pendingCold.lockedFileCount > 0) parts.push(`${pendingCold.lockedFileCount} 个锁定文件`);
        if (pendingBlobCount > 0) parts.push(`${pendingBlobCount} 个二进制插件待更新`);
        if (missingMpCount > 0) parts.push(`${missingMpCount} 个市场插件待装`);
        $('sync-pending-cold-text').textContent = `暂存待应用（v${pendingCold.sourceRevision}）：${parts.join('、') || '配置更新'}`;
        $('sync-cold-restart-confirm-text').textContent = missingMpCount > 0
          ? `将平滑关闭 Antigravity，在冷态备份并合并 config.json / 锁定文件 / 二进制插件并自动补装 ${missingMpCount} 个官方市场插件后重启；若有未保存提示不会强杀。`
          : '将平滑关闭 Antigravity，在冷态备份并合并 config.json、锁定文件与二进制插件后自动重启；若有未保存提示不会强杀。';
      }
      const coldBtnBusy = Boolean(ui.syncBusy || ui.busyAction || s.syncing);
      const restartApplyBtn = $('sync-restart-apply-btn');
      restartApplyBtn.classList.toggle('hidden', !hasColdFileOrCfg);
      restartApplyBtn.disabled = coldBtnBusy;
      const applyColdBtn = $('sync-apply-cold-btn');
      applyColdBtn.textContent = hasColdFileOrCfg ? '直接写入' : '立即补装插件';
      applyColdBtn.disabled = coldBtnBusy;
      $('sync-dismiss-cold-btn').disabled = coldBtnBusy;
      const coldConfirmOpen = Boolean(showCold && hasColdFileOrCfg && ui.activeTab === 'maint' && isConfirmOpen('syncColdRestart'));
      setCollapse($('sync-cold-restart-confirm-wrap'), coldConfirmOpen, restartApplyBtn);
      $('sync-cold-restart-confirm-btn').disabled = Boolean(coldBtnBusy || !ui.confirmArmed);

      setCollapse($('sync-snapshots-wrap'), Boolean(enabled && snapshotsOpen));
      const snapListEl = $('sync-snapshots-list');
      if (snapshotsOpen) {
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
                return `<div class="sync-snap-item"><span class="sync-snap-meta" title="${esc(snap.snapshotId)}">${esc(label)}</span><button type="button" class="secondary-btn xs" data-sync-rollback="${esc(snap.snapshotId)}">回滚</button></div>`;
              })
              .join('')
          );
        }
      }

      const lr = pendingCold.lastResult || null;
      let coldReceiptMsg = '';
      if (lr && lr.appliedAt) {
        const lrMs = Date.parse(lr.appliedAt) || 0;
        if (lr.ok === false) {
          coldReceiptMsg = `上次冷态应用失败：${lr.error || '未知错误'}`;
        } else if (!s.lastSyncAt || lrMs >= s.lastSyncAt - 5000) {
          const bits = [];
          const cfgCount = (lr.changedSettings?.length || 0) + (lr.changedPluginFlags?.length || 0);
          if (cfgCount > 0) bits.push(`合并 ${cfgCount} 项配置`);
          if ((lr.appliedFiles?.length || 0) > 0) bits.push(`写入 ${lr.appliedFiles.length} 个锁定文件`);
          if ((lr.appliedBinaryPlugins?.length || 0) > 0) bits.push(`更新 ${lr.appliedBinaryPlugins.length} 个二进制插件`);
          if ((lr.installedPlugins?.length || 0) > 0) bits.push(`补装 ${lr.installedPlugins.length} 个插件`);
          if ((lr.failedPlugins?.length || 0) > 0) {
            const firstFail = lr.failedPlugins[0];
            bits.push(`${lr.failedPlugins.length} 个插件未装（${firstFail?.id || ''}${firstFail?.error ? `: ${firstFail.error}` : ''}）`);
          }
          coldReceiptMsg = `✓ 已冷态应用 v${lr.sourceRevision || s.lastRevision}（${bits.join('、') || '配置已就绪'}）`;
        }
      }

      const binaryList = Array.isArray(s.binaryPlugins) ? s.binaryPlugins : [];
      const binaryNote =
        binaryList.length > 0
          ? ` · 含 ${binaryList.length} 个原生插件包（${binaryList.map((x) => (x.runtimeHint ? `${x.id}·${x.runtimeHint}` : x.id)).join('、')}）`
          : '';
      const skippedList = Array.isArray(s.skippedPlugins) ? s.skippedPlugins : [];
      const skippedNote =
        skippedList.length > 0
          ? ` · 已跳过 ${skippedList.length} 个外部路径插件（${skippedList.map((x) => x.id).join('、')}）`
          : '';

      $('sync-diag-line').textContent =
        ui.syncStatusMsg ||
        s.lastError ||
        (s.pendingDirty
          ? '检测到本地变更，将在 15 秒后防抖推送（关闭客户端时也会自动收尾推送）'
          : coldReceiptMsg
            ? `${coldReceiptMsg}${binaryNote}${skippedNote}`
            : s.lastSyncAt > 0
              ? `上次同步：${new Date(s.lastSyncAt).toLocaleString()} · 退出自动收尾 · 保留 20 代快照${binaryNote}${skippedNote}`
              : '开启后自动同步规则、技能、预设与全部自研插件（含原生二进制分包），零模型 Token 消耗');
    }

    const LONG_SYNC_OP_LABELS = {
      push: '正在打包并推送快照与原生插件包',
      pull: '正在从云端拉取快照与原生插件包',
      rollback: '正在回滚历史快照',
      installMarketplace: '正在补装官方市场插件',
    };

    async function runSyncAction(payload, okToast = '') {
      if (ui.syncBusy) return null;
      ui.syncBusy = true;
      ui.syncStatusMsg = '';
      if (ui.data) renderSyncCard(ui.data.sync || null);
      const token = beginStateMutation();
      try {
        const op = String(payload?.op || '');
        const isLongOp = Object.prototype.hasOwnProperty.call(LONG_SYNC_OP_LABELS, op);
        const reqPayload = isLongOp ? { ...payload, async: true } : payload;
        let res = await apiPost('/api/sync/action', reqPayload);
        if (destroyed) return null;

        // 规避 MCP Host 60s 单次 RPC 硬超时 (-32001)：长耗时大包上传/下载改用后台任务 + 秒级轮询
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
        if (Array.isArray(sr.snapshots)) ui.syncSnapshots = sr.snapshots;
        if (okToast) toast(okToast, 'success');
        renderClientView();
        return res;
      } catch (err) {
        if (!destroyed) {
          const rawMsg = err?.message || '云同步操作失败';
          ui.syncStatusMsg = /未知操作:\s*sync\.action/.test(rawMsg)
            ? '后端 Sidecar 尚未重载，请重启一次 Antigravity 生效'
            : rawMsg;
          toast(ui.syncStatusMsg, 'error');
          if (ui.data) renderSyncCard(ui.data.sync || null);
        }
        return null;
      } finally {
        ui.syncBusy = false;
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
      ui.localPollTimer = setInterval(async () => {
        if (destroyed) {
          stopLocalMtPolling();
          return;
        }
        if (localMtPollInFlight) return;
        localMtPollInFlight = true;
        try {
          const st = await apiPost('/api/translate/local', { op: 'status' });
          if (destroyed) return;
          if (ui.data) ui.data.localMt = st;
          if (!st?.downloading) {
            stopLocalMtPolling();
            if (st?.ready) {
              ui.localStatusMsg = '✓ 离线小模型下载并校验完成，可立即使用';
              toast('本地离线小模型已就绪', 'success');
            } else if (st?.error) {
              ui.localStatusMsg = `下载失败：${st.error}`;
              toast(`下载失败：${st.error}`, 'error');
            }
          }
          if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
        } catch {
          stopLocalMtPolling();
        } finally {
          localMtPollInFlight = false;
        }
      }, 650);
    }

    async function startLocalMtDownload() {
      if (destroyed) return;
      ui.localStatusMsg = '';
      try {
        const st = await apiPost('/api/translate/local', { op: 'download', background: true });
        if (destroyed) return;
        if (ui.data) ui.data.localMt = st;
        if (st?.ready) {
          ui.localStatusMsg = '✓ 本地离线小模型已就绪';
          toast('本地离线小模型已就绪', 'success');
        } else {
          startLocalMtPolling();
        }
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      } catch (err) {
        if (destroyed) return;
        ui.localStatusMsg = `下载失败：${err.message}`;
        toast(`离线小模型下载失败：${err.message}`, 'error');
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function testLocalMtTranslate() {
      if (destroyed || ui.translateOp !== 'idle') return;
      ui.translateOp = 'testingLocal';
      ui.localStatusMsg = '正在离线翻译测试…';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const res = await apiPost('/api/translate/test', { engine: 'local' });
        if (destroyed) return;
        ui.localStatusMsg = `✓ 离线翻译正常（${res.latencyMs || 0}ms）：${res.translated || 'OK'}`;
        toast(`本地小模型测试通过：${res.translated || 'OK'}`, 'success');
      } catch (err) {
        if (destroyed) return;
        ui.localStatusMsg = `测试失败：${err.message}`;
        toast(`本地小模型测试失败：${err.message}`, 'error');
      } finally {
        if (ui.translateOp === 'testingLocal') ui.translateOp = 'idle';
        if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      }
    }

    async function removeLocalMtFiles() {
      if (destroyed || ui.translateOp !== 'idle') return;
      ui.translateOp = 'removingLocal';
      ui.localStatusMsg = '正在清理本地模型文件…';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const st = await apiPost('/api/translate/local', { op: 'remove' });
        if (destroyed) return;
        if (ui.data) ui.data.localMt = st;
        ui.localStatusMsg = '已清理本地离线小模型，释放约 56 MB 磁盘空间';
        toast('已清理本地离线小模型', 'info');
      } catch (err) {
        if (destroyed) return;
        ui.localStatusMsg = `清理失败：${err.message}`;
        toast(`清理失败：${err.message}`, 'error');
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
        toast('请先点击「拉取模型」并选择真实可用模型', 'warn');
        return;
      }
      ui.translateOp = 'testingCustom';
      ui.customStatusMsg = runTest ? '正在保存并测试连通…' : '正在保存配置…';
      if (ui.data) renderTranslateControls(ui.data?.cnToolkit?.state || {});
      try {
        const patch = {
          translateEngine: 'custom',
          customTranslateBaseUrl: baseUrl,
          customTranslateModel: customModel,
        };
        if (apiKey) patch.customTranslateApiKey = apiKey;
        const ok = await saveCnSetting(patch, runTest ? '' : `已保存自定义翻译模型：${customModel}`);
        if (!ok || destroyed) return;
        $('cn-custom-api-key').value = '';
        ui.customFormDirty = false;
        ui.customHydratedSig = `${baseUrl}|${customModel}`;
        if (!runTest) {
          ui.customStatusMsg = `✓ 已保存：${customModel}`;
          return;
        }
        const testRes = await apiPost('/api/translate/test', { engine: 'custom' });
        if (destroyed) return;
        ui.customStatusMsg = `✓ 连通正常（${testRes.latencyMs || 0}ms）：${testRes.translated || 'OK'}`;
        toast(`自定义翻译测试通过：${testRes.translated || 'OK'}`, 'success');
      } catch (err) {
        if (destroyed) return;
        ui.customStatusMsg = `测试失败：${err.message}`;
        toast(`自定义翻译测试失败：${err.message}`, 'error');
      } finally {
        if (ui.translateOp === 'testingCustom') ui.translateOp = 'idle';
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

    function renderPromptPredictControls(st, pp) {
      const sel = $('cn-prompt-predict-model');
      const statusEl = $('cn-prompt-predict-status');
      const curModel = typeof st?.promptPredictModel === 'string' && st.promptPredictModel.trim() ? st.promptPredictModel.trim() : 'auto';
      const list = Array.isArray(ui.predictModels) ? ui.predictModels : [];
      if (sel) {
        const optItems = [{ id: 'auto', label: '自动推荐（低消耗）' }, ...list];
        if (curModel !== 'auto' && !optItems.some((m) => m.id === curModel)) {
          optItems.push({ id: curModel, label: curModel });
        }
        const renderKey = optItems.map((m) => `${m.id}:${m.label}`).join('|');
        setHtmlIfChanged(
          sel,
          renderKey,
          optItems.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')
        );
        if (sel.value !== curModel) sel.value = curModel;
      }
      if (statusEl) {
        if (!pp || st?.enablePromptPredict !== true) {
          statusEl.textContent = '走官方 agy CLI 常驻流，关闭开关即停止后台进程';
        } else if (!pp.available) {
          statusEl.textContent = '未检测到官方 agy CLI（请安装 agy 或设置环境变量 AGY_BIN）';
        } else if (pp.lastError) {
          statusEl.textContent = `异常：${pp.lastError}`;
        } else if (pp.warmed) {
          const modelLabel = pp.activeModel || curModel;
          statusEl.textContent = `已就绪 · ${modelLabel}${pp.cacheSize > 0 ? `（已缓存 ${pp.cacheSize} 条）` : ''}`;
        } else if (pp.running || pp.starting) {
          statusEl.textContent = `后台 agy 预热中…（${pp.activeModel || '自动选模'}）`;
        } else {
          statusEl.textContent = '待命 · 回复结束后将通过官方 agy CLI 生成下一句建议';
        }
      }
    }

    async function loadPredictModels({ force = false } = {}) {
      if (destroyed || ui.predictModelsLoading) return;
      if (!force && ui.predictModels && Date.now() - ui.predictModelsLoadedAt < 5 * 60_000) return;
      ui.predictModelsLoading = true;
      try {
        const res = await apiGet(`/api/prompt/predict-models${force ? '?force=1' : ''}`);
        if (destroyed) return;
        if (Array.isArray(res?.models)) {
          ui.predictModels = res.models;
          ui.predictModelsLoadedAt = Date.now();
          if (ui.data) renderPromptPredictControls(ui.data?.cnToolkit?.state || {}, ui.data?.promptPredict || null);
        }
      } catch (_e) {
        // 静默兜底保留默认选项
      } finally {
        ui.predictModelsLoading = false;
      }
    }

    function renderAll() {
      if (destroyed || !ui.data) return;
      $('loading').classList.add('hidden');
      const appEl = $('app');
      appEl.classList.remove('hidden');
      if (!ui.revealedOnce) {
        ui.revealedOnce = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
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

    async function loadState({ force = false, refreshEnv = false, throwOnError = false } = {}) {
      if (destroyed) return;
      if (stateLoadPending && !force && !refreshEnv) return stateLoadPending;
      // 读操作只推进 stateLoadSeq，绝不推进写纪元 stateEpoch（避免 2.5s 轮询吞掉耗时写操作的权威快照）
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
          if (res.unchanged) return;
          ui.etag = res.etag || '';
          ui.data = res;
          renderAll();
        } catch (err) {
          if (!destroyed && myLoadSeq === stateLoadSeq && !ui.data) {
            $('loading').querySelector('.loading-caption').textContent = `加载失败：${err.message}`;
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
        toast(`保存失败：${err.message}`, 'error');
        void loadState({ force: true });
        return false;
      }
    }

    function resetConfirms(keepKey = '') {
      ui.activeConfirm = keepKey || '';
      if (keepKey !== 'cleanBrain') {
        ui.confirmBrainToken = '';
      }
      if (keepKey) {
        armConfirmProtection();
      } else {
        clearTimeout(ui.confirmArmTimer);
        ui.confirmArmed = true;
      }
    }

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
        const res = await apiPost('/api/release/apply', {});
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        ui.dismissedReleaseVersion = '';
        const ar = res?.applyResult || {};
        if (ar.alreadyLatest) {
          toast(`当前已是最新版本 v${ar.version || ui.data?.pluginVersion || PANEL_CTRL_VERSION}`, 'success');
        } else {
          const ver = ar.version || ui.data?.release?.installedVersion || rel.latestVersion || '';
          toast(`已更新至 v${ver}，重启客户端即可生效`, 'success');
        }
      } catch (err) {
        toast(`自动更新失败：${err.message}`, 'error');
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

    $('cdp-restore-shortcuts-btn').addEventListener('click', async () => {
      if (ui.busyAction) return;
      ui.busyAction = 'restoreShortcuts';
      renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cdp/restore-shortcuts', {});
        if (res && typeof res === 'object' && 'cdp' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        toast('已恢复默认快捷方式', 'success');
      } catch (err) {
        toast(`恢复快捷方式失败：${err.message}`, 'error');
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
        e.target.checked ? '已开启上下文占用与生成速率' : '已关闭上下文占用与生成速率',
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
    $('cdp-enable-topbar').addEventListener('change', (e) =>
      saveCnSetting(
        { enableTopbarWidget: e.target.checked },
        e.target.checked ? '已开启标题栏快捷入口' : '已隐藏标题栏快捷入口，仍可通过官方侧边面板打开',
        e.target
      )
    );

    // ---------- 卡片 2 事件 ----------
    $('cn-auto-title').addEventListener('change', (e) =>
      saveCnSetting(
        { autoChineseTitle: e.target.checked },
        e.target.checked ? '已开启对话标题自动转中文' : '已关闭对话标题自动转中文',
        e.target
      )
    );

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
        } else if (hr.total === 0) {
          toast('✓ 所有历史标题均已为中文', 'success');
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
    $('cn-prompt-predict').addEventListener('change', (e) => {
      const checked = e.target.checked;
      setCollapse($('cn-prompt-predict-opts-wrap'), checked);
      if (checked) void loadPredictModels();
      void saveCnSetting(
        { enablePromptPredict: checked },
        checked ? '已开启输入框下一句预知（官方 agy CLI）' : '已关闭输入框下一句预知并停止后台进程',
        e.target
      );
    });
    $('cn-prompt-predict-model').addEventListener('change', (e) => {
      const val = String(e.target.value || 'auto').trim() || 'auto';
      void saveCnSetting({ promptPredictModel: val }, `已切换预知模型：${val === 'auto' ? '自动推荐' : val}`);
    });
    $('cn-auto-translate-thinking').addEventListener('change', (e) =>
      saveCnSetting(
        { autoTranslateThinking: e.target.checked },
        e.target.checked ? '已开启思考过程展开自动译中' : '已关闭思考过程展开自动译中',
        e.target
      )
    );

    // 思考译中与对话标题引擎自定义事件
    $('cn-translate-config-toggle').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ui.openDrawer = ui.openDrawer === 'translate' ? '' : 'translate';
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
        if (eng === 'agy') void loadTranslateAgyModels();
        void saveCnSetting({ translateEngine: eng }, `已切换翻译引擎：${label}`);
      });
    }
    $('cn-local-mt-download-btn').addEventListener('click', () => void startLocalMtDownload());
    $('cn-local-mt-test-btn').addEventListener('click', () => void testLocalMtTranslate());
    $('cn-local-mt-remove-btn').addEventListener('click', () => void removeLocalMtFiles());

    // 云同步卡片交互
    $('sync-enabled-toggle').addEventListener('change', (e) => {
      const next = e.target.checked;
      void runSyncAction({ op: 'configure', enabled: next }, next ? '已开启跨机云同步' : '已关闭跨机云同步');
    });
    $('sync-backend-local-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', backend: 'local' }, '已切换同步后端：本地云盘目录');
    });
    $('sync-backend-gdrive-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', backend: 'gdrive' }, '已切换同步后端：Google Drive');
    });
    $('sync-role-primary-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', role: 'primary' }, '已设为同步主机（自动推送）');
    });
    $('sync-role-secondary-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', role: 'secondary' }, '已设为同步副机（自动拉取）');
    });
    $('sync-local-dir-input').addEventListener('input', () => { ui.syncFormDirty = true; });
    $('sync-gdrive-client-id').addEventListener('input', () => { ui.syncFormDirty = true; });
    $('sync-local-save-btn').addEventListener('click', async () => {
      const localDir = String($('sync-local-dir-input').value || '').trim();
      if (!localDir) {
        toast('请先填写云盘同步目录路径', 'warn');
        return;
      }
      ui.syncFormDirty = false;
      const res = await runSyncAction({ op: 'configure', backend: 'local', localDir });
      if (res) {
        await runSyncAction({ op: 'test' }, '本地同步目录连通正常');
      }
    });
    $('sync-gdrive-auth-btn').addEventListener('click', async () => {
      const clientId = String($('sync-gdrive-client-id').value || '').trim();
      const clientSecret = String($('sync-gdrive-client-secret').value || '').trim();
      if (!clientId) {
        toast('请先填写 GCP Desktop OAuth Client ID', 'warn');
        return;
      }
      ui.syncFormDirty = false;
      const res = await runSyncAction({ op: 'gdriveLogin', clientId, clientSecret });
      if (res?.syncResult?.authUrl) {
        $('sync-gdrive-client-secret').value = '';
        toast(res.syncResult.browserOpened ? '已打开浏览器，请完成 Google 授权' : '请点击「重新打开授权页」完成登录', 'info');
      }
    });
    $('sync-gdrive-open-url-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'openAuthUrl' }, '已重新打开 Google 授权页');
    });
    $('sync-gdrive-logout-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'gdriveLogout' }, '已退出 Google Drive 登录');
    });
    $('sync-passphrase-save-btn').addEventListener('click', async () => {
      const passphrase = String($('sync-passphrase-input').value || '');
      if (passphrase.length < 6) {
        toast('同步加密主密码至少需要 6 个字符', 'warn');
        return;
      }
      const res = await runSyncAction({ op: 'configure', passphrase }, '已设置端到端加密主密码（本机加密存储）');
      if (res) $('sync-passphrase-input').value = '';
    });
    $('sync-passphrase-clear-btn').addEventListener('click', () => {
      void runSyncAction({ op: 'configure', clearPassphrase: true }, '已清除端到端加密主密码');
    });
    $('sync-push-btn').addEventListener('click', async () => {
      const isSecondary = ui.data?.sync?.role === 'secondary';
      const res = await runSyncAction({ op: 'push', forceAsSecondary: isSecondary });
      if (res?.syncResult?.result) {
        const r = res.syncResult.result;
        const binPart = r.binaryPluginCount > 0 ? ` + ${r.binaryPluginCount} 个原生插件包` : '';
        toast(r.skipped ? `已是最新 (v${r.revision})，无需重复推送` : `推送成功：v${r.revision}（${r.fileCount} 个文件${binPart}）`, 'success');
      }
    });
    $('sync-pull-btn').addEventListener('click', async () => {
      const res = await runSyncAction({ op: 'pull', force: true });
      if (res?.syncResult?.result) {
        const r = res.syncResult.result;
        if (r.empty) toast('云端暂无快照，已完成首次绑定（可推送主机基准）', 'info');
        else if (r.skipped) toast(`本机已是最新 (v${r.revision})`, 'success');
        else {
          const binOk = r.appliedBinaryPlugins?.length ? `、原生插件 ${r.appliedBinaryPlugins.length} 个` : '';
          const extra = r.secretsVaultLocked ? '（含加密密钥，请填主密码后重拉）' : r.stagedPending ? '（冷配置/锁定插件已暂存待应用）' : '';
          toast(`已拉取 v${r.revision}（热应用 ${r.appliedHot?.length || 0} 项${binOk}）${extra}`, 'success');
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
      const btn = e.target?.closest?.('[data-sync-rollback]');
      if (!btn) return;
      const snapshotId = btn.getAttribute('data-sync-rollback');
      if (!snapshotId) return;
      void runSyncAction({ op: 'rollback', snapshotId }, `已回滚至快照 ${snapshotId}`);
    });
    $('sync-restart-apply-btn').addEventListener('click', () => {
      if (isConfirmOpen('syncColdRestart')) resetConfirms();
      else resetConfirms('syncColdRestart');
      renderClientView();
    });
    $('sync-cold-restart-cancel-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('sync-restart-apply-btn')?.focus();
    });
    $('sync-cold-restart-confirm-btn').addEventListener('click', async () => {
      if (ui.syncBusy || ui.busyAction || !ui.confirmArmed || ui.activeTab !== 'maint' || !isConfirmOpen('syncColdRestart')) {
        return;
      }
      const res = await runSyncAction({ op: 'restartApplyCold', installMarketplace: true });
      if (res?.syncResult?.ok) {
        resetConfirms();
        renderClientView();
        toast(res.syncResult?.restartResult?.message || '已调度冷态应用重启，请稍候…', 'success');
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
      const res = await runSyncAction({ op: 'applyCold' }, '已备份 config.json 并应用暂存变更');
      if (res?.syncResult?.result?.missingMarketplace?.length > 0) {
        toast(`尚有 ${res.syncResult.result.missingMarketplace.length} 个官方插件可点击「立即补装插件」补齐`, 'info');
      }
    });
    $('sync-dismiss-cold-btn').addEventListener('click', () => {
      resetConfirms();
      void runSyncAction({ op: 'dismissPending' }, '已忽略本次冷态暂存提醒');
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
    $('cn-custom-key-clear').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      $('cn-custom-api-key').value = '';
      ui.customStatusMsg = '';
      void saveCnSetting({ clearCustomTranslateApiKey: true }, '已清除已保存的自定义 API Key');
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
      if (val === 'agy') void loadTranslateAgyModels();
      if (val === 'local' && !ui.data?.localMt?.ready) {
        ui.openDrawer = 'translate';
      }
      if (val === 'custom') {
        const st = ui.data?.cnToolkit?.state || {};
        if (!st.customTranslateBaseUrl || !st.customTranslateModel) {
          ui.openDrawer = 'translate';
        }
      }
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
        toast(`导出失败：${err.message}`, 'error');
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
      void loadBrainScan();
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

    // 全屏 MCP App 总览快捷卡片与刷新按钮事件
    $('mcp-kpi-desktop')?.addEventListener('click', () => setActiveTab('maint'));
    $('mcp-kpi-translate')?.addEventListener('click', () => setActiveTab('features'));
    $('mcp-kpi-usage')?.addEventListener('click', () => setActiveTab('tools'));
    $('mcp-kpi-sync')?.addEventListener('click', () => setActiveTab('maint'));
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
          toast(`刷新状态失败：${stRes.reason?.message || '后端不可达'}`, 'error');
        } else if (usRes.status === 'rejected') {
          toast(`状态已刷新，用量统计获取失败：${usRes.reason?.message || ''}`, 'warn');
        } else {
          toast('状态与本机用量已刷新', 'success');
        }
      } finally {
        ui.refreshing = false;
        renderMcpGlobalOverview();
      }
    });

    // ---------- 生命周期与控制器 ----------
    void loadState({ force: true });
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
        clearTimeout(ui.confirmArmTimer);
        clearTimeout(ui.titleDoneTimer);
        stopLocalMtPolling();
        if (themeRafId && typeof cancelAnimationFrame === 'function') {
          try { cancelAnimationFrame(themeRafId); } catch (_e) {}
          themeRafId = 0;
        }
        if (themeObserver) themeObserver.disconnect();
        colorProbeCanvas = null;
        colorProbeCtx = null;
        document.removeEventListener('visibilitychange', visHandler);
        window.removeEventListener('focus', focusHandler);
      },
    };
  }

  window.__kupadeskMountPanel = mountKupaDeskPanel;
  window.__kupadeskMountPanelVersion = PANEL_CTRL_VERSION;
  if (!window.__kupadeskPanelEmbedded && typeof document !== 'undefined' && document.getElementById('card-desktop-mount')) {
    mountKupaDeskPanel({ root: document, themeEl: document.documentElement, embedded: false });
  }
})();

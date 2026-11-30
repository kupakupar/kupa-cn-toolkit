(() => {
  const PANEL_CTRL_VERSION = '2.3.7';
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
  const CHECK_SVG = '<svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke-width="2"/></svg>';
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

    const ui = {
      data: null,
      etag: '',
      activeTab: 'settings', // 'settings' | 'tools'
      toastTimer: null,
      toastBumpTimer: null,
      maintOpen: false,
      thoughtConfigOpen: false,
      cnNeedsReload: false,
      activeConfirm: '', // '' | 'mainRestart' | 'advRestart' | 'releaseRestart' | 'restore' | 'cleanBrain'
      confirmBrainToken: '',
      confirmArmTimer: null,
      confirmArmed: true,
      checkingRelease: false,
      applyingRelease: false,
      dismissedReleaseVersion: '',
      usageData: null,
      usageLoadedAt: 0,
      brainData: null,
      brainLoadedAt: 0,
      brainScanning: false,
      exportingMd: false,
      lastExportedFile: null,
      activeConversationId: '',
      thoughtModels: null,
      thoughtModelDropdownOpen: false,
      focusedModelIndex: -1,
      translatingHistoryTitles: false,
      titleJustDone: false,
      titleDoneTimer: null,
      rescanningTitles: false,
      refreshing: false,
      busyAction: '',
      revealedOnce: false,
    };

    const isConfirmOpen = (key) => ui.activeConfirm === key;
    let stateEpoch = 0;
    let stateLoadPending = null;

    function beginStateMutation() {
      stateLoadPending = null;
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

    let themeObserver = null;
    function syncScheme() {
      if (embedded) return;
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
    if (embedded) {
      if (opts.initialTheme) themeEl.dataset.theme = opts.initialTheme;
    } else {
      syncScheme();
      themeObserver = new MutationObserver(syncScheme);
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
        ui.toastBumpTimer = setTimeout(() => el.classList.remove('bump'), 180);
      }
      clearTimeout(ui.toastTimer);
      const holdMs = variant === 'error' ? 3600 : variant === 'warn' ? 3000 : 2400;
      ui.toastTimer = setTimeout(() => {
        el.classList.remove('show', 'bump');
        el.setAttribute('aria-hidden', 'true');
      }, holdMs);
    }

    function pulseSwitchError(inputEl) {
      const sw = inputEl?.closest?.('.switch');
      if (!sw) return;
      sw.classList.remove('error-shake');
      void sw.offsetWidth;
      sw.classList.add('error-shake');
      setTimeout(() => sw.classList.remove('error-shake'), 300);
    }

    function armConfirmProtection() {
      ui.confirmArmed = false;
      clearTimeout(ui.confirmArmTimer);
      ui.confirmArmTimer = setTimeout(() => {
        ui.confirmArmed = true;
        if (ui.data) {
          renderToolsTab();
          renderClientView();
        }
      }, CONFIRM_ARM_MS);
    }

    const POST_BRIDGE_MAP = {
      '/api/cn/settings': 'cn.settings',
      '/api/cn/action': 'cn.action',
      '/api/cn/scan-history-titles': 'cn.scanHistoryTitles',
      '/api/cn/translate-history-titles': 'cn.translateHistoryTitles',
      '/api/cdp/configure-shortcuts': 'cdp.configureShortcuts',
      '/api/cdp/restore-shortcuts': 'cdp.restoreShortcuts',
      '/api/cdp/restart': 'cdp.restart',
      '/api/cdp/reinject': 'cdp.reinject',
      '/api/brain/clean': 'brain.clean',
      '/api/export/markdown': 'export.markdown',
      '/api/file/reveal': 'file.reveal',
      '/api/release/check': 'release.check',
      '/api/release/apply': 'release.apply',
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
          });
        }
        if (pathname === '/api/cn/models') return invokeFn('cn.models', {});
        if (pathname === '/api/cn/status') return invokeFn('cn.status', {});
        if (pathname === '/api/cdp/status') return invokeFn('cdp.status', {});
        if (pathname === '/api/usage/stats') return invokeFn('usage.stats', { force: qs.get('force') === '1' });
        if (pathname === '/api/brain/scan') return invokeFn('brain.scan', {});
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

    async function loadThoughtModels() {
      try {
        const res = await apiGet('/api/cn/models');
        if (Array.isArray(res?.models) && res.models.length > 0) {
          ui.thoughtModels = res.models;
          if (ui.data) renderClientView();
        }
      } catch {
        // 忽略拉取失败
      }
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

    function playLocalPreviewChime() {
      if (typeof window.__agTaskNotifyTestChime === 'function') {
        try {
          if (window.__agTaskNotifyTestChime('done')) return true;
        } catch {}
      }
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return false;
        const ctx = new AudioCtx();
        const now = ctx.currentTime + 0.015;
        const notes = [
          { freq: 1046.5, start: 0, dur: 0.2, peak: 0.11 },
          { freq: 1318.51, start: 0.12, dur: 0.34, peak: 0.13 },
        ];
        for (const n of notes) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(n.freq, now + n.start);
          gain.gain.setValueAtTime(0.0001, now + n.start);
          gain.gain.exponentialRampToValueAtTime(n.peak, now + n.start + 0.018);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + n.start);
          osc.stop(now + n.start + n.dur + 0.02);
        }
        setTimeout(() => {
          try {
            ctx.close();
          } catch {}
        }, 700);
        return true;
      } catch {
        return false;
      }
    }

    async function loadUsageStats({ force = false } = {}) {
      try {
        const res = await apiGet(`/api/usage/stats${force ? '?force=1' : ''}`);
        if (res && typeof res === 'object') {
          ui.usageData = res;
          ui.usageLoadedAt = Date.now();
          if (ui.data) renderToolsTab();
        }
      } catch {
        // 静默兜底
      }
    }

    async function loadBrainScan() {
      if (ui.brainScanning) return;
      // 任何重扫立即撤销已打开的旧清理确认，防止确认清单 A 却提交清单 B（P1-1）
      if (isConfirmOpen('cleanBrain')) {
        resetConfirms();
      } else if (ui.confirmBrainToken) {
        ui.confirmBrainToken = '';
      }
      ui.brainScanning = true;
      if (ui.data) renderToolsTab();
      try {
        const res = await apiGet('/api/brain/scan');
        if (res && typeof res === 'object') {
          ui.brainData = res;
          ui.brainLoadedAt = Date.now();
        }
      } catch {
        // 静默兜底
      } finally {
        ui.brainScanning = false;
        if (ui.data) renderToolsTab();
      }
    }

    function setActiveTab(nextTab, { focusTab = false } = {}) {
      const target = nextTab === 'tools' ? 'tools' : 'settings';
      if (ui.activeTab !== target) {
        ui.activeTab = target;
        resetConfirms();
        closeOpenDropdowns({ restoreFocus: false });
        if (opts.scrollEl && typeof opts.scrollEl.scrollTo === 'function') {
          opts.scrollEl.scrollTo({ top: 0, behavior: 'auto' });
        }
      }
      const now = Date.now();
      if (target === 'tools') {
        if (!ui.usageData || now - ui.usageLoadedAt > USAGE_FRESH_MS) void loadUsageStats();
        if (!ui.brainData || now - ui.brainLoadedAt > BRAIN_SCAN_FRESH_MS) void loadBrainScan();
      }
      renderHeader();
      renderTabs();
      if (ui.data) {
        renderClientView();
        renderToolsTab();
      }
      if (focusTab) {
        $(target === 'tools' ? 'tab-btn-tools' : 'tab-btn-settings')?.focus();
      }
    }

    function renderTabs() {
      const seg = $('panel-tab-seg');
      const isTools = ui.activeTab === 'tools';
      if (seg) {
        seg.dataset.active = ui.activeTab;
        const btnS = $('tab-btn-settings');
        const btnT = $('tab-btn-tools');
        if (btnS) {
          btnS.classList.toggle('on', !isTools);
          btnS.setAttribute('aria-selected', String(!isTools));
          btnS.setAttribute('tabindex', isTools ? '-1' : '0');
        }
        if (btnT) {
          btnT.classList.toggle('on', isTools);
          btnT.setAttribute('aria-selected', String(isTools));
          btnT.setAttribute('tabindex', isTools ? '0' : '-1');
        }
      }
      const paneS = $('pane-settings');
      const paneT = $('pane-tools');
      if (paneS) {
        paneS.classList.toggle('hidden', isTools);
        paneS.classList.toggle('active', !isTools);
      }
      if (paneT) {
        paneT.classList.toggle('hidden', !isTools);
        paneT.classList.toggle('active', isTools);
      }
    }

    function renderHeader() {
      const d = ui.data;
      const cdp = d.cdp || {};
      const cn = d.cnToolkit || {};
      const ds = d.desktop;
      const legacyPatched = Boolean(cn.legacyAsarPatched || cn.hasCn || cn.hasFileReveal || cn.hasKupadeskDesktop);

      const dot = $('status-dot');
      const pill = $('status-pill');
      dot.className = 'status-dot';
      pill.className = 'status-pill';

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
      } else if (legacyPatched) {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '旧版补丁';
      } else {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '需重启';
      }

      const cliVer = ds?.clientVersion || cn.clientVersion || '';
      const dictVer = cn.bundledCnVersion || '2.36.0';
      const toolVer = d.pluginVersion || PANEL_CTRL_VERSION;
      const metaEl = $('client-meta');
      const verTag = cliVer ? `Antigravity v${cliVer}` : 'Antigravity';
      const showMeta = Boolean(!cdp.connected || hasInjectError);
      metaEl.classList.toggle('hidden', !showMeta);
      metaEl.textContent = hasInjectError
        ? `${verTag} · 增强加载异常，可点「重新同步模块」重试`
        : `${verTag} · 重启一次即可启用免改包增强`;
      metaEl.title = `${verTag} · 工具箱 v${toolVer} · 词库 v${dictVer}${cdp.port ? ` · 端口 :${cdp.port}` : ''}`;

      const refreshBtn = $('refresh-status-btn');
      const hideRefresh = Boolean(cdp.connected && !hasInjectError && !ui.maintOpen && ui.activeTab !== 'tools' && !ui.refreshing);
      refreshBtn.classList.toggle('hidden', hideRefresh);
      refreshBtn.classList.toggle('spinning', ui.refreshing);
      refreshBtn.disabled = ui.refreshing;
    }

    function renderToolsTab() {
      const u = ui.usageData;
      const b = ui.brainData;

      // 导出 Markdown
      const exportBtn = $('export-md-btn');
      if (exportBtn) {
        exportBtn.disabled = Boolean(ui.exportingMd || ui.busyAction);
        exportBtn.innerHTML = ui.exportingMd ? `${SPINNER_HTML}<span>导出中…</span>` : '导出 .md';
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
          catList.innerHTML = '';
          cleanBtn.disabled = true;
          cleanBtn.innerHTML = `${SPINNER_HTML}<span>正在扫描可释放空间…</span>`;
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
          catList.innerHTML = cats.length
            ? cats
                .map(
                  (c) =>
                    `<span class="brain-cat-pill">${esc(c.label)} <strong class="tabular-nums">${esc(formatBytesCompact(c.bytes))}</strong></span>`
                )
                .join('')
            : '<span class="brain-cat-pill">脑区很干净，暂无可回收临时缓存</span>';
          const busyClean = ui.busyAction === 'cleanBrain';
          cleanBtn.disabled = Boolean(busyClean || ui.busyAction || reclaim < 1024);
          cleanBtn.innerHTML = busyClean
            ? `${SPINNER_HTML}<span>正在安全清理…</span>`
            : reclaim >= 1024
              ? `清理可回收缓存（${formatBytesCompact(reclaim)}）`
              : '暂无可回收缓存';
          const confText = $('brain-clean-confirm-text');
          if (confText && reclaim >= 1024) {
            confText.textContent = `将清理 ${b.cleanableConversationCount || 0} 个历史会话的临时缓存（约 ${formatBytesCompact(reclaim)}），近 24 小时活跃会话、完整对话日志、Markdown 产物与上传附件均严格保留。`;
          }
        } else {
          if (reclaimBadge) reclaimBadge.classList.add('hidden');
          catList.innerHTML = '';
          cleanBtn.disabled = false;
          cleanBtn.textContent = '扫描可释放空间';
        }
      }
      const tokenMatches = Boolean(ui.confirmBrainToken && ui.confirmBrainToken === (b?.scanToken || ''));
      setCollapse($('brain-clean-confirm-wrap'), ui.activeTab === 'tools' && isConfirmOpen('cleanBrain') && tokenMatches && !ui.brainScanning, cleanBtn);
      const confirmCleanBtn = $('brain-clean-confirm-btn');
      if (confirmCleanBtn) {
        confirmCleanBtn.disabled = Boolean(ui.busyAction || ui.brainScanning || !ui.confirmArmed || !tokenMatches);
      }

      // 本机 12 周用量热力图与缓存节省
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

        const hmEl = $('usage-heatmap');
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
      }
    }

    function buildModelGroups(thoughtModelId) {
      const rawAccountModels = Array.isArray(ui.thoughtModels)
        ? ui.thoughtModels.filter(
            (m) =>
              m &&
              m.group === 'account' &&
              m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH' &&
              m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE'
          )
        : [];
      const groups = [
        {
          title: '推荐极速',
          items: [
            { id: 'auto', label: '自动优先极速 (2.5 Flash)', badge: '默认' },
            { id: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite', badge: '超极速' },
          ],
        },
        ...(rawAccountModels.length
          ? [
              {
                title: '账号可用模型',
                items: rawAccountModels.map((m) => ({ id: m.id, label: m.label || m.id })),
              },
            ]
          : []),
        {
          title: '对话跟随',
          items: [{ id: 'current', label: '跟随当前对话模型' }],
        },
      ];
      const flat = groups.flatMap((gr) => gr.items);
      if (!flat.some((o) => o.id === thoughtModelId) && /^MODEL_/.test(thoughtModelId)) {
        groups.push({ title: '已保存模型', items: [{ id: thoughtModelId, label: thoughtModelId }] });
      }
      return groups;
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

      const checking = Boolean(ui.checkingRelease || rel?.checking);
      const applying = Boolean(ui.applyingRelease || rel?.applying);
      if (checkBtn) {
        checkBtn.disabled = Boolean(checking || applying || ui.busyAction);
        checkBtn.innerHTML = checking ? `${SPINNER_HTML}<span>检查中…</span>` : '检查更新';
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
          actionBtn.innerHTML = busyRestart ? `${SPINNER_HTML}<span>重启中…</span>` : '立即重启生效';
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
          actionBtn.innerHTML = applying ? `${SPINNER_HTML}<span>更新中…</span>` : '一键更新';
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
      const legacyPatched = Boolean(cn.legacyAsarPatched || cn.hasCn || cn.hasFileReveal || cn.hasKupadeskDesktop);
      const ruleOk = Boolean(cn.hasCnLanguageRule);
      const cliVer = ds?.clientVersion || cn.clientVersion || '';

      // 卡片 1：桌面实时增强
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
        dsSub.textContent = legacyPatched
          ? '已开启（检测到旧版补丁残留，可在维护中一键清理）'
          : `${winPart}免改原文件，更新不丢失`;
      } else if (hasInjectError) {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '加载异常';
        dsSub.textContent = cdp.lastError || '部分模块加载失败，请展开维护点击「重新同步模块」';
      } else {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '未开启';
        dsSub.textContent = '重启一次即可开启免改包中文增强与底栏监控';
      }

      const showSetup = !cdpConnected;
      setCollapse($('cdp-setup-wrap'), showSetup);
      if (showSetup) {
        $('cdp-mac-cmd-row').classList.toggle('hidden', !isMac);
        dsHint.textContent = isMac
          ? '点击「重启客户端并开启」立即生效，或复制下方终端命令启动。'
          : '点击「重启并开启增强」会自动配置防覆盖快捷方式并重启一次。';
        const primaryBtn = $('cdp-primary-btn');
        const busyRestart = ui.busyAction === 'restart';
        primaryBtn.innerHTML = busyRestart
          ? `${SPINNER_HTML}<span>正在安排重启…</span>`
          : isMac
            ? '重启客户端并开启'
            : '重启并开启增强';
        primaryBtn.disabled = Boolean(ui.busyAction);
      }

      setCollapse($('cdp-restart-confirm-wrap'), showSetup && isConfirmOpen('mainRestart'), $('cdp-primary-btn'));
      $('cdp-confirm-restart-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      const maintToggle = $('cdp-maint-toggle');
      maintToggle.setAttribute('aria-expanded', String(ui.maintOpen));
      $('cdp-maint-toggle-text').textContent = legacyPatched ? '模块与清理' : '模块与维护';
      setCollapse($('cdp-maint-wrap'), ui.maintOpen, maintToggle);

      $('cdp-preset-hint').classList.toggle('hidden', cdpConnected);
      $('cdp-module-list').classList.toggle('dimmed', !cdpConnected);
      $('cdp-enable-cn').checked = st.enableCn !== false;
      $('cdp-enable-ctx').checked = st.enableContextMonitor !== false;
      $('cdp-enable-quota-badge').checked = st.enableQuotaBadge !== false;
      $('cdp-enable-process-fold').checked = st.enableProcessFold !== false;
      $('cdp-enable-reveal').checked = st.enableFileReveal !== false;
      $('cdp-enable-topbar').checked = st.enableTopbarWidget !== false;

      setCollapse($('cdp-cn-reload-wrap'), Boolean(cdpConnected && ui.cnNeedsReload && st.enableCn === false));
      const cnReloadBtn = $('cdp-cn-reload-btn');
      cnReloadBtn.disabled = Boolean(ui.busyAction);
      cnReloadBtn.innerHTML = ui.busyAction === 'reload' ? `${SPINNER_HTML}<span>刷新中…</span>` : '立即刷新窗口';

      const syncBtn = $('cdp-sync-btn');
      syncBtn.classList.toggle('hidden', !cdpConnected);
      syncBtn.disabled = Boolean(ui.busyAction);
      syncBtn.innerHTML = ui.busyAction === 'sync' ? `${SPINNER_HTML}<span>同步中…</span>` : '重新同步模块';

      const reloadBtn = $('cdp-reload-pages-btn');
      reloadBtn.classList.toggle('hidden', !cdpConnected);
      reloadBtn.disabled = Boolean(ui.busyAction);
      reloadBtn.innerHTML = ui.busyAction === 'reload' ? `${SPINNER_HTML}<span>刷新中…</span>` : '刷新界面窗口';

      const advRestartBtn = $('cdp-restart-only-btn');
      advRestartBtn.disabled = Boolean(ui.busyAction);
      setCollapse($('cdp-adv-restart-confirm-wrap'), ui.maintOpen && isConfirmOpen('advRestart'), advRestartBtn);
      $('cdp-adv-confirm-restart-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      const restoreScBtn = $('cdp-restore-shortcuts-btn');
      restoreScBtn.classList.toggle('hidden', !scConfigured || shortcuts.supported === false);
      restoreScBtn.disabled = Boolean(ui.busyAction);

      const showLegacyRow = Boolean(legacyPatched || cn.hasBackup);
      $('legacy-asar-row').classList.toggle('hidden', !showLegacyRow);
      const canRestoreAsar = Boolean(!cn.detectError && cn.writable !== false && showLegacyRow);
      $('cn-restore-official-btn').disabled = !canRestoreAsar || Boolean(ui.busyAction);
      setCollapse($('cn-restore-confirm-wrap'), ui.maintOpen && showLegacyRow && isConfirmOpen('restore'), $('cn-restore-official-btn'));
      $('cn-confirm-restore-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      const rel = d.release || null;
      const diagParts = [
        cliVer ? `Antigravity v${cliVer}` : 'Antigravity',
        `工具箱 v${d.pluginVersion || PANEL_CTRL_VERSION}`,
        `词库 v${cn.bundledCnVersion || '2.36.0'}`,
      ];
      if (cdpConnected && cdp.port) diagParts.push(`端口 :${cdp.port}`);
      if (scConfigured) diagParts.push('快捷方式已护航');
      if (rel?.pendingRestart) diagParts.push(`已更新 v${rel.installedVersion}（待重启）`);
      else if (rel?.hasUpdate) diagParts.push(`可升级 v${rel.latestVersion}`);
      else if (rel?.checkedAt > 0 && !rel?.lastError) diagParts.push('已是最新');
      $('cdp-diag-line').textContent = diagParts.join(' · ');

      // 卡片 2：日常功能开关
      $('cn-auto-title').checked = st.autoChineseTitle !== false;
      const titleStats = d.cnTitleStats || {};
      const pendingTitleCount = Number(titleStats.pendingEnglishCount || 0);
      const titleBusy = Boolean(ui.translatingHistoryTitles || titleStats.translating);

      const showHistoryBanner = Boolean(titleBusy || ui.titleJustDone || pendingTitleCount > 0);
      setCollapse($('cn-title-history-wrap'), showHistoryBanner);
      const quietMeta = $('cn-title-quiet-meta');
      quietMeta.classList.toggle('hidden', showHistoryBanner || !titleStats.metaReady);
      const rescanLink = $('cn-rescan-titles-link');
      rescanLink.disabled = ui.rescanningTitles;
      rescanLink.textContent = ui.rescanningTitles ? '检查中…' : '重新检查';

      const titleInfoEl = $('cn-title-history-info');
      const titleBtnEl = $('cn-translate-history-btn');
      if (titleBusy) {
        titleInfoEl.textContent = '正在将英文历史标题译为中文…';
        titleBtnEl.innerHTML = `${SPINNER_HTML}<span>翻译中…</span>`;
        titleBtnEl.disabled = true;
      } else if (ui.titleJustDone) {
        titleInfoEl.textContent = '✓ 历史英文标题已全部译为中文';
        titleBtnEl.textContent = '已完成';
        titleBtnEl.disabled = true;
      } else if (pendingTitleCount > 0) {
        titleInfoEl.textContent = `发现 ${pendingTitleCount} 条英文历史标题`;
        titleBtnEl.textContent = `全部译为中文 (${pendingTitleCount})`;
        titleBtnEl.disabled = false;
      }

      $('cn-lang-rule').checked = ruleOk;
      $('cn-clean-reply-rule').checked = Boolean(cn.hasCleanReplyRule && st.cleanReplyRule !== false);
      const isWin = (cn.platform || shortcuts.platform || 'win32') === 'win32';
      $('cn-pwsh-guard-row').classList.toggle('hidden', !isWin);
      const guardOk = Boolean(cn.hasPwshGuardRule && st.pwshCommandGuard !== false);
      $('cn-pwsh-guard').checked = guardOk;
      $('cn-prompt-predict').checked = st.enablePromptPredict !== false;
      $('cn-task-notify').checked = st.enableTaskNotify !== false;
      $('cn-fast-mcp-rule').checked = Boolean(cn.hasFastMcpRule && st.fastMcpRule !== false);

      // 思考过程展开自动译中（详情默认收起为简洁单行摘要，点「调整引擎」才展开）
      const thoughtEnabled = st.autoTranslateThinking !== false;
      const thoughtEngine = st.thoughtTranslateEngine === 'google' ? 'google' : 'model';
      const thoughtModelId =
        st.thoughtTranslateModelId || (st.thoughtTranslateModel === 'current' ? 'current' : 'auto');
      if (!thoughtEnabled) {
        ui.thoughtConfigOpen = false;
        ui.thoughtModelDropdownOpen = false;
      } else if (thoughtEngine !== 'model') {
        ui.thoughtModelDropdownOpen = false;
      }

      const modelGroups = buildModelGroups(thoughtModelId);
      const flatModels = modelGroups.flatMap((gr) => gr.items);
      const activeModelOpt = flatModels.find((o) => o.id === thoughtModelId) || modelGroups[0].items[0];

      $('cn-auto-translate-thinking').checked = thoughtEnabled;
      const summaryEl = $('cn-thought-summary-text');
      const configMeta = $('cn-thought-config-meta');
      const configToggle = $('cn-thought-config-toggle');
      if (summaryEl) {
        summaryEl.textContent = thoughtEnabled
          ? thoughtEngine === 'google'
            ? '免费在线翻译（不耗额度）'
            : `AI 模型 · ${activeModelOpt.label.replace(/\s*\([^)]+\)/, '')}`
          : '展开即译、收起即停';
      }
      if (configMeta) configMeta.classList.toggle('hidden', !thoughtEnabled);
      if (configToggle) {
        configToggle.setAttribute('aria-expanded', String(ui.thoughtConfigOpen));
        configToggle.textContent = ui.thoughtConfigOpen ? '收起' : '调整引擎';
      }

      setCollapse($('cn-thought-opts-wrap'), thoughtEnabled && ui.thoughtConfigOpen, configToggle);
      setCollapse($('cn-thought-model-wrap'), thoughtEngine === 'model');

      const segEl = $('cn-thought-engine-seg');
      segEl.dataset.active = thoughtEngine;
      for (const btn of segEl.querySelectorAll('[data-thought-engine]')) {
        const on = btn.dataset.thoughtEngine === thoughtEngine;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', String(on));
      }

      $('cn-thought-model-label').textContent = activeModelOpt.label;
      $('cn-thought-model-trigger').setAttribute('aria-expanded', String(ui.thoughtModelDropdownOpen));

      const modelPanelWrap = $('cn-thought-model-panel-wrap');
      const modelPanel = $('cn-thought-model-panel');
      setCollapse(modelPanelWrap, ui.thoughtConfigOpen && ui.thoughtModelDropdownOpen);
      if (ui.thoughtConfigOpen && ui.thoughtModelDropdownOpen) {
        const panelKey = `${modelGroups.map((gr) => `${gr.title}:${gr.items.map((it) => it.id).join(',')}`).join('|')}@${thoughtModelId}`;
        if (modelPanel.dataset.panelKey !== panelKey) {
          modelPanel.dataset.panelKey = panelKey;
          modelPanel.innerHTML = modelGroups
            .map((gr) => {
              const rows = gr.items
                .map((it) => {
                  const on = it.id === thoughtModelId;
                  return `<button type="button" class="model-select-item${on ? ' on' : ''}" role="option" aria-selected="${on}" data-pick-thought-model="${esc(it.id)}" data-pick-label="${esc(it.label)}"><span class="model-select-item-main"><span class="model-select-item-text">${esc(it.label)}</span>${it.badge ? `<span class="model-select-badge">${esc(it.badge)}</span>` : ''}</span>${on ? `<span class="model-select-check">${CHECK_SVG}</span>` : ''}</button>`;
                })
                .join('');
              return `<div class="model-select-group">${esc(gr.title)}</div>${rows}`;
            })
            .join('');
        }
        syncModelFocusHighlight();
      }
    }

    function syncModelFocusHighlight() {
      const panel = $('cn-thought-model-panel');
      if (!panel) return;
      const items = Array.from(panel.querySelectorAll('[data-pick-thought-model]'));
      items.forEach((btn, idx) => {
        btn.classList.toggle('focused', idx === ui.focusedModelIndex);
      });
      if (ui.focusedModelIndex >= 0 && items[ui.focusedModelIndex]) {
        try {
          items[ui.focusedModelIndex].scrollIntoView({ block: 'nearest' });
        } catch (_e) {}
      }
    }

    function renderAll() {
      if (!ui.data) return;
      $('loading').classList.add('hidden');
      const appEl = $('app');
      appEl.classList.remove('hidden');
      if (!ui.revealedOnce) {
        ui.revealedOnce = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => appEl.classList.add('ready'));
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
      if (onStateUpdate) {
        try {
          onStateUpdate(ui.data);
        } catch (_e) {}
      }
    }

    async function loadState({ force = false } = {}) {
      if (stateLoadPending && !force) return stateLoadPending;
      const reqEpoch = ++stateEpoch;
      const run = (async () => {
        try {
          const qs = new URLSearchParams();
          if (!force && ui.etag) qs.set('etag', ui.etag);
          if (force) qs.set('force', '1');
          const res = await apiGet(`/api/state?${qs.toString()}`);
          if (reqEpoch !== stateEpoch) return;
          if (res.unchanged) return;
          ui.etag = res.etag || '';
          ui.data = res;
          renderAll();
        } catch (err) {
          if (reqEpoch === stateEpoch && !ui.data) {
            $('loading').querySelector('.loading-caption').textContent = `加载失败：${err.message}`;
          }
        } finally {
          if (stateLoadPending === run) {
            stateLoadPending = null;
          }
        }
      })();
      stateLoadPending = run;
      return run;
    }

    function closeOpenDropdowns({ restoreFocus = false } = {}) {
      let closed = false;
      if (ui.thoughtModelDropdownOpen) {
        ui.thoughtModelDropdownOpen = false;
        ui.focusedModelIndex = -1;
        closed = true;
        if (ui.data) renderClientView();
        if (restoreFocus) $('cn-thought-model-trigger')?.focus();
      }
      return closed;
    }

    const docClickHandler = (e) => {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      if (ui.thoughtModelDropdownOpen && !path.includes($('cn-thought-model-row'))) {
        closeOpenDropdowns({ restoreFocus: false });
      }
    };
    document.addEventListener('click', docClickHandler, true);

    const docFocusInHandler = (e) => {
      if (!ui.thoughtModelDropdownOpen) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      if (!path.includes($('cn-thought-model-row'))) {
        closeOpenDropdowns({ restoreFocus: false });
      }
    };
    document.addEventListener('focusin', docFocusInHandler, true);

    const docKeydownHandler = (e) => {
      if (!ui.thoughtModelDropdownOpen) return;
      const modelRow = $('cn-thought-model-row');
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeOpenDropdowns({ restoreFocus: true });
        return;
      }
      // 仅当焦点位于模型下拉组件内时响应方向键与 Enter，避免误拦截其他控件按键
      if (!modelRow || !path.includes(modelRow)) return;
      const panel = $('cn-thought-model-panel');
      const items = panel ? Array.from(panel.querySelectorAll('[data-pick-thought-model]')) : [];
      if (e.key === 'ArrowDown' && items.length > 0) {
        e.preventDefault();
        ui.focusedModelIndex = (ui.focusedModelIndex + 1 + items.length) % items.length;
        syncModelFocusHighlight();
      } else if (e.key === 'ArrowUp' && items.length > 0) {
        e.preventDefault();
        ui.focusedModelIndex = (ui.focusedModelIndex - 1 + items.length) % items.length;
        syncModelFocusHighlight();
      } else if (e.key === 'Enter' && ui.focusedModelIndex >= 0 && items[ui.focusedModelIndex]) {
        e.preventDefault();
        items[ui.focusedModelIndex].click();
      }
    };
    document.addEventListener('keydown', docKeydownHandler, true);

    $('panel-tab-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-panel-tab]');
      if (!btn) return;
      setActiveTab(btn.dataset.panelTab);
    });
    $('panel-tab-seg')?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        if (e.key === 'Home') setActiveTab('settings', { focusTab: true });
        else if (e.key === 'End') setActiveTab('tools', { focusTab: true });
        else setActiveTab(ui.activeTab === 'settings' ? 'tools' : 'settings', { focusTab: true });
      }
    });

    $('refresh-status-btn').addEventListener('click', async () => {
      if (ui.refreshing) return;
      ui.refreshing = true;
      renderHeader();
      try {
        const tasks = [loadState({ force: true }), loadThoughtModels()];
        if (ui.activeTab === 'tools') {
          tasks.push(loadUsageStats({ force: true }), loadBrainScan());
        }
        await Promise.all(tasks);
        toast('状态已更新', 'success');
      } catch (err) {
        toast(`刷新失败：${err.message}`, 'error');
      } finally {
        ui.refreshing = false;
        if (ui.data) renderHeader();
      }
    });

    async function saveCnSetting(patch, msg, inputEl = null) {
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cn/settings', patch);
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
      } catch (err) {
        if (ui.data) renderClientView();
        pulseSwitchError(inputEl);
        toast(`保存失败：${err.message}`, 'error');
        void loadState({ force: true });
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
      if (ui.checkingRelease || ui.applyingRelease || ui.busyAction) return;
      ui.checkingRelease = true;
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
        ui.checkingRelease = false;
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
      if (ui.applyingRelease || ui.busyAction) return;
      ui.applyingRelease = true;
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
        ui.applyingRelease = false;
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

    // ---------- 卡片 1 事件 ----------
    $('cdp-maint-toggle').addEventListener('click', () => {
      ui.maintOpen = !ui.maintOpen;
      if (!ui.maintOpen && (isConfirmOpen('advRestart') || isConfirmOpen('restore'))) {
        resetConfirms();
      }
      renderHeader();
      renderClientView();
    });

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
        (expectedKind === 'advRestart' && ui.maintOpen && isConfirmOpen('advRestart')) ||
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

    $('cn-restore-official-btn').addEventListener('click', () => {
      if (isConfirmOpen('restore')) resetConfirms();
      else resetConfirms('restore');
      renderClientView();
    });
    $('cn-cancel-restore-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('cn-restore-official-btn')?.focus();
    });
    $('cn-confirm-restore-btn').addEventListener('click', async () => {
      if (ui.busyAction || !ui.confirmArmed || !ui.maintOpen || !isConfirmOpen('restore')) return;
      ui.busyAction = 'restoreAsar';
      renderClientView();
      try {
        const res = await apiPost('/api/cn/action', { action: 'restore-official' });
        resetConfirms();
        toast(res?.message || '已安排清理旧版补丁并重启客户端', 'success');
      } catch (err) {
        toast(`清理失败：${err.message}`, 'error');
      } finally {
        ui.busyAction = '';
        renderClientView();
      }
    });

    // ---------- 卡片 2 事件 ----------
    $('cn-auto-title').addEventListener('change', (e) =>
      saveCnSetting(
        { autoChineseTitle: e.target.checked },
        e.target.checked ? '已开启对话标题自动转中文' : '已关闭对话标题自动转中文',
        e.target
      )
    );

    async function runHistoryTitleRescanOnly() {
      if (ui.translatingHistoryTitles || ui.rescanningTitles) return;
      ui.rescanningTitles = true;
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
        ui.rescanningTitles = false;
        if (ui.data) renderAll();
      }
    }

    async function runHistoryTitleTranslate() {
      if (ui.translatingHistoryTitles || ui.rescanningTitles) return;
      ui.translatingHistoryTitles = true;
      if (ui.data) renderClientView();
      const mutEpoch = beginStateMutation();
      try {
        const res = await apiPost('/api/cn/translate-history-titles', {});
        if (res && typeof res === 'object' && 'cnToolkit' in res) commitStateSnapshot(res, mutEpoch);
        else if (res?.etag && mutEpoch === stateEpoch) ui.etag = res.etag;
        const hr = res?.historyTitleResult || {};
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
            ui.titleJustDone = true;
            clearTimeout(ui.titleDoneTimer);
            ui.titleDoneTimer = setTimeout(() => {
              ui.titleJustDone = false;
              if (ui.data) renderClientView();
            }, 950);
          }
        }
      } catch (err) {
        toast(`历史标题翻译失败：${err.message}`, 'error');
      } finally {
        ui.translatingHistoryTitles = false;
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
    $('cn-clean-reply-rule').addEventListener('change', (e) =>
      saveCnSetting(
        { cleanReplyRule: e.target.checked },
        e.target.checked ? '已开启简洁排版防刷屏规则' : '已关闭简洁排版防刷屏规则',
        e.target
      )
    );
    $('cn-pwsh-guard').addEventListener('change', (e) =>
      saveCnSetting(
        { pwshCommandGuard: e.target.checked },
        e.target.checked ? '已开启 Windows 终端防卡死' : '已关闭 Windows 终端防卡死',
        e.target
      )
    );
    $('cn-prompt-predict').addEventListener('change', (e) =>
      saveCnSetting(
        { enablePromptPredict: e.target.checked },
        e.target.checked ? '已开启下一句提示词预知' : '已关闭下一句提示词预知',
        e.target
      )
    );
    $('cn-task-notify').addEventListener('change', (e) =>
      saveCnSetting(
        { enableTaskNotify: e.target.checked },
        e.target.checked ? '已开启长任务与等待确认提醒' : '已关闭长任务提醒',
        e.target
      )
    );
    $('task-notify-test-btn').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ok = playLocalPreviewChime();
      toast(ok ? '已播放任务完成提示音' : '当前环境不支持音频播放', ok ? 'success' : 'warn');
    });
    $('cn-fast-mcp-rule').addEventListener('change', (e) =>
      saveCnSetting(
        { fastMcpRule: e.target.checked },
        e.target.checked ? '已开启本地 MCP 复合加速省额度规则' : '已关闭本地 MCP 复合加速规则',
        e.target
      )
    );
    $('cn-auto-translate-thinking').addEventListener('change', (e) =>
      saveCnSetting(
        { autoTranslateThinking: e.target.checked },
        e.target.checked ? '已开启思考过程展开自动译中' : '已关闭思考过程展开自动译中',
        e.target
      )
    );
    $('cn-thought-config-toggle').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ui.thoughtConfigOpen = !ui.thoughtConfigOpen;
      if (!ui.thoughtConfigOpen) ui.thoughtModelDropdownOpen = false;
      else if (!ui.thoughtModels) void loadThoughtModels();
      if (ui.data) renderClientView();
    });
    $('cn-thought-engine-seg').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-thought-engine]');
      if (!btn) return;
      const nextEngine = btn.dataset.thoughtEngine === 'google' ? 'google' : 'model';
      const curEngine = ui.data?.cnToolkit?.state?.thoughtTranslateEngine === 'google' ? 'google' : 'model';
      if (nextEngine === curEngine) return;
      saveCnSetting(
        { thoughtTranslateEngine: nextEngine },
        nextEngine === 'model' ? '已切换为 AI 模型翻译' : '已切换为免费在线翻译（不消耗额度）'
      );
    });
    $('cn-thought-model-trigger').addEventListener('click', () => {
      ui.thoughtModelDropdownOpen = !ui.thoughtModelDropdownOpen;
      ui.focusedModelIndex = -1;
      if (ui.thoughtModelDropdownOpen && !ui.thoughtModels) void loadThoughtModels();
      if (ui.data) renderClientView();
    });
    $('cn-thought-model-panel').addEventListener('click', (e) => {
      const item = e.target.closest('[data-pick-thought-model]');
      if (!item) return;
      const nextId = String(item.dataset.pickThoughtModel || 'auto').trim();
      const label = item.dataset.pickLabel || nextId;
      ui.thoughtModelDropdownOpen = false;
      ui.focusedModelIndex = -1;
      const curId = ui.data?.cnToolkit?.state?.thoughtTranslateModelId || 'auto';
      if (nextId === curId) {
        if (ui.data) renderClientView();
        return;
      }
      saveCnSetting({ thoughtTranslateModelId: nextId }, `思考翻译模型已切换为：${label}`);
    });

    // ---------- 分页 2：工具事件 ----------
    $('export-md-btn').addEventListener('click', async () => {
      if (ui.exportingMd || ui.busyAction) return;
      ui.exportingMd = true;
      renderToolsTab();
      try {
        const currentConvId = String(ui.activeConversationId || (getConversationIdFn ? getConversationIdFn() : '') || '').trim();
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

    // ---------- 生命周期与控制器 ----------
    void loadState({ force: true });
    void loadThoughtModels();

    const pollTimer = setInterval(() => {
      if (!isVisibleFn()) return;
      void loadState();
      if (ui.activeTab === 'tools' && Date.now() - ui.usageLoadedAt > USAGE_FRESH_MS) {
        void loadUsageStats();
      }
    }, POLL_MS);

    function resetTransients() {
      resetConfirms();
      closeOpenDropdowns({ restoreFocus: false });
      if (ui.data) {
        renderToolsTab();
        renderClientView();
      }
    }

    const visHandler = () => {
      if (!isVisibleFn()) {
        resetTransients();
      } else {
        void loadState({ force: true });
        if (ui.activeTab === 'tools') void loadUsageStats();
      }
    };
    const focusHandler = () => {
      if (isVisibleFn()) void loadState();
    };
    document.addEventListener('visibilitychange', visHandler);
    window.addEventListener('focus', focusHandler);

    return {
      switchView(view) {
        if (view === 'tools' || view === 'settings') setActiveTab(view);
      },
      setConversationId(id) {
        ui.activeConversationId = typeof id === 'string' ? id.trim() : '';
      },
      setTheme(theme) {
        if (theme && themeEl) themeEl.dataset.theme = theme;
      },
      reload(force = true) {
        if (ui.activeTab === 'tools') void loadUsageStats({ force });
        return loadState({ force });
      },
      resetTransients,
      closeOpenDropdowns: () => closeOpenDropdowns({ restoreFocus: true }),
      destroy() {
        clearInterval(pollTimer);
        clearTimeout(ui.toastTimer);
        clearTimeout(ui.toastBumpTimer);
        clearTimeout(ui.confirmArmTimer);
        clearTimeout(ui.titleDoneTimer);
        if (themeObserver) themeObserver.disconnect();
        document.removeEventListener('click', docClickHandler, true);
        document.removeEventListener('focusin', docFocusInHandler, true);
        document.removeEventListener('keydown', docKeydownHandler, true);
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

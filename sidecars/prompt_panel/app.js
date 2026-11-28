(() => {
  if (typeof window !== 'undefined' && window.__kupadeskPanelEmbedded && typeof window.__kupadeskMountPanel === 'function') {
    return;
  }

  const POLL_MS = 2500;
  const CONFIRM_ARM_MS = 350;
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
      toastTimer: null,
      toastBumpTimer: null,
      maintOpen: false,
      cnNeedsReload: false,
      confirmMainRestart: false,
      confirmAdvRestart: false,
      confirmRestoreOfficial: false,
      confirmCleanBrain: false,
      confirmArmTimer: null,
      confirmArmed: true,
      usageDrawerOpen: false,
      quotaData: null,
      usageData: null,
      brainData: null,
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

    // ---------- 主题亮度自动适配 ----------
    const prefersReducedMotion = () =>
      Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function resolveCssColorToSrgb(cssColor) {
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

    // 初始收起态折叠区立即标记 inert，彻底杜绝键盘 Tab 落入未展开的危险确认按钮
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
          renderQuotaUsageCard();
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
        if (pathname === '/api/desktop/status') return invokeFn('desktop.status', {});
        if (pathname === '/api/quota/status') return invokeFn('quota.status', { force: qs.get('force') === '1' });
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
        if (pathname === '/api/desktop/action') {
          const act = body?.action === 'uninstall' ? 'desktop.uninstall' : 'desktop.install';
          return invokeFn(act, body || {});
        }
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
        // 忽略拉取失败，保留默认选项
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

    function formatResetCountdownClient(resetTimeIso) {
      if (!resetTimeIso) return '';
      const targetMs = Date.parse(resetTimeIso);
      if (!Number.isFinite(targetMs)) return '';
      const diffSec = Math.max(0, Math.round((targetMs - Date.now()) / 1000));
      if (diffSec <= 45) return '即将重置';
      const totalMin = Math.ceil(diffSec / 60);
      const days = Math.floor(totalMin / 1440);
      const hours = Math.floor((totalMin % 1440) / 60);
      const mins = totalMin % 60;
      if (days > 0) return hours > 0 ? `${days}天${hours}小时后重置` : `${days}天后重置`;
      if (hours > 0) return mins > 0 ? `${hours}小时${mins}分后重置` : `${hours}小时后重置`;
      return `${mins}分钟后重置`;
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

    async function loadQuotaStatus({ force = false } = {}) {
      try {
        const res = await apiGet(`/api/quota/status${force ? '?force=1' : ''}`);
        if (res && typeof res === 'object') {
          ui.quotaData = res;
          if (ui.data) renderQuotaUsageCard();
        }
      } catch {
        // 静默兜底
      }
    }

    async function loadUsageStats({ force = false } = {}) {
      try {
        const res = await apiGet(`/api/usage/stats${force ? '?force=1' : ''}`);
        if (res && typeof res === 'object') {
          ui.usageData = res;
          if (ui.data) renderQuotaUsageCard();
        }
      } catch {
        // 静默兜底
      }
    }

    async function loadBrainScan() {
      if (ui.brainScanning) return;
      ui.brainScanning = true;
      if (ui.data) renderQuotaUsageCard();
      try {
        const res = await apiGet('/api/brain/scan');
        if (res && typeof res === 'object') {
          ui.brainData = res;
        }
      } catch {
        // 静默兜底
      } finally {
        ui.brainScanning = false;
        if (ui.data) renderQuotaUsageCard();
      }
    }

    function renderQuotaUsageCard() {
      const q = ui.quotaData;
      const u = ui.usageData;
      const b = ui.brainData;

      const planBadge = $('quota-plan-badge');
      const planName = String(q?.plan?.name || '').trim();
      if (planBadge) {
        planBadge.classList.toggle('hidden', !planName);
        if (planName) {
          planBadge.className = 'inline-badge ok';
          planBadge.textContent = planName;
        }
      }

      const poolList = $('quota-pool-list');
      if (poolList) {
        const pools = Array.isArray(q?.pools) ? q.pools : [];
        if (!q) {
          poolList.innerHTML = '<div class="quota-empty">正在读取本地模型配额…</div>';
        } else if (pools.length === 0) {
          poolList.innerHTML = `<div class="quota-empty">${esc(q.error || '连接语言服务后将自动显示模型配额与重置倒计时')}</div>`;
        } else {
          poolList.innerHTML = pools
            .map((p) => {
              const pct = Math.max(0, Math.min(100, Number(p.remainingPct ?? 0)));
              const frac = (pct / 100).toFixed(4);
              const statusCls = p.status === 'critical' ? 'critical' : p.status === 'warn' ? 'warn' : 'ok';
              const resetText = p.resetTime ? formatResetCountdownClient(p.resetTime) || p.resetText || '' : '';
              const tip =
                Array.isArray(p.sampleModels) && p.sampleModels.length
                  ? `${p.sampleModels.join(' · ')}（共 ${p.modelCount || p.sampleModels.length} 个模型共享配额）`
                  : `${p.name}（共 ${p.modelCount || 1} 个模型）`;
              return `<div class="quota-pool-item" title="${esc(tip)}">
                <div class="quota-pool-top">
                  <span class="quota-pool-name-wrap">
                    <span class="quota-pool-name">${esc(p.name)}</span>
                    ${p.modelCount > 1 ? `<span class="quota-pool-count">${p.modelCount} 模型</span>` : ''}
                  </span>
                  <span class="quota-pool-right tabular-nums">
                    ${resetText ? `<span class="quota-reset" data-quota-reset="${esc(p.resetTime || '')}">${esc(resetText)}</span>` : ''}
                    <span class="quota-pct ${statusCls}">${pct}%</span>
                  </span>
                </div>
                <div class="quota-bar-track"><span class="quota-bar-fill ${statusCls}" style="--pct:${frac}"></span></div>
              </div>`;
            })
            .join('');
        }
      }

      // 缓存掉命告警（仅在近 24 小时真实发生过中途骤降时出现）
      const drop = u?.recentCacheDrop || null;
      const dropWrap = $('cache-drop-wrap');
      const dropText = $('cache-drop-text');
      if (dropWrap && dropText) {
        if (drop) {
          dropText.textContent = `检测到会话中途缓存命中骤降（${drop.prevPct}% → ${drop.currPct}%），尽量避免中途切模型或改写前文`;
        }
        setCollapse(dropWrap, Boolean(drop));
      }

      // 快捷操作按钮状态
      const exportBtn = $('export-md-btn');
      if (exportBtn) {
        exportBtn.disabled = Boolean(ui.exportingMd || ui.busyAction);
        exportBtn.innerHTML = ui.exportingMd ? `${SPINNER_HTML}<span>导出中…</span>` : '导出当前对话 .md';
      }

      const brainQuickBtn = $('brain-quick-btn');
      if (brainQuickBtn) {
        const reclaim = Number(b?.reclaimableBytes || 0);
        brainQuickBtn.textContent =
          reclaim >= 1024 * 1024 ? `脑区瘦身 · 可省 ${formatBytesCompact(reclaim)}` : '脑区临时缓存瘦身';
      }

      const expWrap = $('export-result-wrap');
      const expText = $('export-result-text');
      if (expWrap && expText) {
        if (ui.lastExportedFile) {
          expText.textContent = `已导出 ${ui.lastExportedFile.fileName}（${ui.lastExportedFile.turnCount} 条消息）`;
        }
        setCollapse(expWrap, Boolean(ui.lastExportedFile));
      }

      // 抽屉开关与内容
      const drawerToggle = $('usage-drawer-toggle');
      if (drawerToggle) {
        drawerToggle.setAttribute('aria-expanded', String(ui.usageDrawerOpen));
      }
      setCollapse($('usage-drawer-wrap'), ui.usageDrawerOpen, drawerToggle);

      if (u) {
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
        const rawHit = u.last7d?.requests > 0 ? u.last7d?.cacheHitRate : u.total?.cacheHitRate;
        const hitRate = Number.isFinite(Number(rawHit)) ? Number(rawHit) : 0;
        if (cacheEl) cacheEl.textContent = `${hitRate.toFixed(1)}%`;
        if (cacheSubEl) cacheSubEl.textContent = `省 ${formatTokensCompact(u.total?.cacheReadTokens)}`;

        const hmMeta = $('heatmap-meta');
        if (hmMeta) {
          hmMeta.textContent = `累计 ${formatTokensCompact(u.total?.totalTokens)} · ${u.trackedConversations || 0} 会话`;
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

      // 脑区缓存明细与安全确认条
      const catList = $('brain-cat-list');
      const cleanBtn = $('brain-clean-btn');
      const rescanBtn = $('brain-rescan-btn');
      if (rescanBtn) rescanBtn.disabled = Boolean(ui.brainScanning || ui.busyAction);
      if (catList && cleanBtn) {
        if (ui.brainScanning && !b) {
          catList.innerHTML = '';
          cleanBtn.disabled = true;
          cleanBtn.innerHTML = `${SPINNER_HTML}<span>正在扫描可释放空间…</span>`;
        } else if (b) {
          const cats = Array.isArray(b.categories) ? b.categories.filter((c) => c.bytes > 0) : [];
          catList.innerHTML = cats.length
            ? cats
                .map((c) => `<span class="brain-cat-pill">${esc(c.label)} <strong class="tabular-nums">${esc(formatBytesCompact(c.bytes))}</strong></span>`)
                .join('')
            : '<span class="brain-cat-pill">脑区很干净，暂无可回收临时缓存</span>';
          const reclaim = Number(b.reclaimableBytes || 0);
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
          catList.innerHTML = '';
          cleanBtn.disabled = false;
          cleanBtn.textContent = '扫描可释放空间';
        }
      }
      setCollapse($('brain-clean-confirm-wrap'), ui.usageDrawerOpen && ui.confirmCleanBrain, cleanBtn);
      const confirmCleanBtn = $('brain-clean-confirm-btn');
      if (confirmCleanBtn) {
        confirmCleanBtn.disabled = Boolean(ui.busyAction || !ui.confirmArmed);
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
        pill.textContent = '增强已开启';
      } else if (hasInjectError) {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '部分未生效';
      } else if (legacyPatched) {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '旧版补丁';
      } else {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '需重启开启';
      }

      const cliVer = ds?.clientVersion || cn.clientVersion || '';
      const dictVer = cn.bundledCnVersion || '2.35.2';
      const toolVer = d.pluginVersion || '2.0.0';
      const metaEl = $('client-meta');
      const verTag = cliVer ? `Antigravity v${cliVer}` : 'Antigravity';
      metaEl.textContent = hasInjectError
        ? `${verTag} · 增强加载异常，可点「重新同步模块」重试`
        : cdp.connected
          ? `${verTag} · 一切就绪`
          : `${verTag} · 重启一次即可启用增强`;
      metaEl.title = `${verTag} · 工具箱 v${toolVer} · 词库 v${dictVer}${cdp.port ? ` · 端口 :${cdp.port}` : ''}`;

      // 平时自动轮询已足够，仅在未连接、异常或展开维护时显示手动刷新按钮，减少顶栏视觉噪声
      const refreshBtn = $('refresh-status-btn');
      refreshBtn.classList.toggle('hidden', Boolean(cdp.connected && !hasInjectError && !ui.maintOpen && !ui.refreshing));
      refreshBtn.classList.toggle('spinning', ui.refreshing);
      refreshBtn.disabled = ui.refreshing;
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

    function renderClientView() {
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

      // ---------- 卡片 1：桌面实时增强（正常态极简收敛，未开启态一步直达） ----------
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
        const winPart = attachedCount > 0 ? `${attachedCount} 个窗口生效中，` : '';
        dsSub.textContent = legacyPatched
          ? `实时增强已开启（检测到旧版补丁残留，可在维护中一键清理）`
          : `不改动原文件运行（${winPart}软件更新不丢失）`;
      } else if (hasInjectError) {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '加载异常';
        dsSub.textContent = cdp.lastError || '部分增强模块未能正常加载，请展开「模块与维护」后点击「重新同步模块」';
      } else {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '未开启';
        dsSub.textContent = '开启后即可使用中文界面、上下文监控、文件右键定位与思考译中';
      }

      // 正常态隐藏引导和主操作区，将 80% 视觉焦点留给日常开关
      const showSetup = !cdpConnected;
      setCollapse($('cdp-setup-wrap'), showSetup);
      if (showSetup) {
        $('cdp-mac-cmd-row').classList.toggle('hidden', !isMac);
        if (isMac) {
          dsHint.textContent = '点击「重启客户端」立即开启，或复制下方终端命令手动启动。';
        } else {
          dsHint.textContent = '点击「重启并开启增强」会自动配置快捷方式并重启一次，之后每次打开都会自动生效。';
        }
        const primaryBtn = $('cdp-primary-btn');
        const busyRestart = ui.busyAction === 'restart';
        primaryBtn.innerHTML = busyRestart
          ? `${SPINNER_HTML}<span>正在安排重启…</span>`
          : isMac
            ? '重启客户端并开启'
            : '重启并开启增强';
        primaryBtn.disabled = Boolean(ui.busyAction);
      }

      setCollapse($('cdp-restart-confirm-wrap'), showSetup && ui.confirmMainRestart, $('cdp-primary-btn'));
      const mainConfirmBtn = $('cdp-confirm-restart-btn');
      mainConfirmBtn.disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      // 折叠区状态与文案
      const maintToggle = $('cdp-maint-toggle');
      maintToggle.setAttribute('aria-expanded', String(ui.maintOpen));
      $('cdp-maint-toggle-text').textContent = legacyPatched ? '模块与清理' : '模块与维护';
      setCollapse($('cdp-maint-wrap'), ui.maintOpen, maintToggle);

      // 4 个注入模块开关
      $('cdp-preset-hint').classList.toggle('hidden', cdpConnected);
      $('cdp-module-list').classList.toggle('dimmed', !cdpConnected);
      $('cdp-enable-cn').checked = st.enableCn !== false;
      $('cdp-enable-ctx').checked = st.enableContextMonitor !== false;
      $('cdp-enable-reveal').checked = st.enableFileReveal !== false;
      $('cdp-enable-topbar').checked = st.enableTopbarWidget !== false;

      // 关闭中文汉化时的就地 1-click 刷新条
      setCollapse($('cdp-cn-reload-wrap'), Boolean(cdpConnected && ui.cnNeedsReload && st.enableCn === false));
      const cnReloadBtn = $('cdp-cn-reload-btn');
      cnReloadBtn.disabled = Boolean(ui.busyAction);
      cnReloadBtn.innerHTML =
        ui.busyAction === 'reload' ? `${SPINNER_HTML}<span>刷新中…</span>` : '立即刷新窗口';

      // 高级操作：此刻没用的按钮彻底隐藏，而非摆灰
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
      setCollapse($('cdp-adv-restart-confirm-wrap'), ui.maintOpen && ui.confirmAdvRestart, advRestartBtn);
      $('cdp-adv-confirm-restart-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      const restoreScBtn = $('cdp-restore-shortcuts-btn');
      restoreScBtn.classList.toggle('hidden', !scConfigured || shortcuts.supported === false);
      restoreScBtn.disabled = Boolean(ui.busyAction);

      const showLegacyRow = Boolean(legacyPatched || cn.hasBackup);
      $('legacy-asar-row').classList.toggle('hidden', !showLegacyRow);
      const canRestoreAsar = Boolean(!cn.detectError && cn.writable !== false && showLegacyRow);
      $('cn-restore-official-btn').disabled = !canRestoreAsar || Boolean(ui.busyAction);
      setCollapse($('cn-restore-confirm-wrap'), ui.maintOpen && showLegacyRow && ui.confirmRestoreOfficial, $('cn-restore-official-btn'));
      $('cn-confirm-restore-btn').disabled = Boolean(ui.busyAction || !ui.confirmArmed);

      // 极淡的 1 行诊断信息（完全收敛在折叠区最底部）
      const diagParts = [
        cliVer ? `Antigravity v${cliVer}` : 'Antigravity',
        `工具箱 v${d.pluginVersion || '2.0.0'}`,
        `词库 v${cn.bundledCnVersion || '2.35.2'}`,
      ];
      if (cdpConnected && cdp.port) diagParts.push(`本地端口 :${cdp.port}`);
      if (cdpConnected) diagParts.push(`${attachedCount} 个窗口`);
      if (scConfigured) diagParts.push('快捷方式已护航');
      $('cdp-diag-line').textContent = diagParts.join(' · ');

      // ---------- 卡片 2：翻译与辅助规则 ----------
      $('cn-auto-title').checked = st.autoChineseTitle !== false;
      const titleStats = d.cnTitleStats || {};
      const pendingTitleCount = Number(titleStats.pendingEnglishCount || 0);
      const titleBusy = Boolean(ui.translatingHistoryTitles || titleStats.translating);

      // 无待译历史标题时隐藏独立色块，只在描述行末尾留极轻文字链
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
      const isWin = (cn.platform || shortcuts.platform || 'win32') === 'win32';
      $('cn-pwsh-guard-row').classList.toggle('hidden', !isWin);
      const guardOk = Boolean(cn.hasPwshGuardRule && st.pwshCommandGuard !== false);
      $('cn-pwsh-guard').checked = guardOk;
      $('cn-prompt-predict').checked = st.enablePromptPredict !== false;
      const taskNotifyEl = $('cn-task-notify');
      if (taskNotifyEl) taskNotifyEl.checked = st.enableTaskNotify !== false;
      const fastMcpEl = $('cn-fast-mcp-rule');
      if (fastMcpEl) fastMcpEl.checked = Boolean(cn.hasFastMcpRule && st.fastMcpRule !== false);

      const thoughtEnabled = st.autoTranslateThinking !== false;
      const thoughtEngine = st.thoughtTranslateEngine === 'google' ? 'google' : 'model';
      const thoughtModelId =
        st.thoughtTranslateModelId ||
        (st.thoughtTranslateModel === 'current' ? 'current' : 'auto');
      if (!thoughtEnabled || thoughtEngine !== 'model') {
        ui.thoughtModelDropdownOpen = false;
      }

      $('cn-auto-translate-thinking').checked = thoughtEnabled;
      setCollapse($('cn-thought-opts-wrap'), thoughtEnabled);
      setCollapse($('cn-thought-model-wrap'), thoughtEngine === 'model');

      const segEl = $('cn-thought-engine-seg');
      segEl.dataset.active = thoughtEngine;
      for (const btn of segEl.querySelectorAll('[data-thought-engine]')) {
        const on = btn.dataset.thoughtEngine === thoughtEngine;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', String(on));
      }

      const modelGroups = buildModelGroups(thoughtModelId);
      const flatModels = modelGroups.flatMap((gr) => gr.items);
      const activeModelOpt = flatModels.find((o) => o.id === thoughtModelId) || modelGroups[0].items[0];
      $('cn-thought-model-label').textContent = activeModelOpt.label;
      $('cn-thought-model-trigger').setAttribute('aria-expanded', String(ui.thoughtModelDropdownOpen));

      const modelPanelWrap = $('cn-thought-model-panel-wrap');
      const modelPanel = $('cn-thought-model-panel');
      setCollapse(modelPanelWrap, ui.thoughtModelDropdownOpen);
      if (ui.thoughtModelDropdownOpen) {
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
      renderQuotaUsageCard();
      renderClientView();
      if (onStateUpdate) {
        try {
          onStateUpdate(ui.data);
        } catch (_e) {}
      }
    }

    async function loadState({ force = false } = {}) {
      try {
        const qs = new URLSearchParams();
        if (!force && ui.etag) qs.set('etag', ui.etag);
        if (force) qs.set('force', '1');
        const res = await apiGet(`/api/state?${qs.toString()}`);
        if (res.unchanged) return;
        ui.etag = res.etag || '';
        ui.data = res;
        renderAll();
      } catch (err) {
        if (!ui.data) {
          $('loading').querySelector('.loading-caption').textContent = `加载失败：${err.message}`;
        }
      }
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

    const docKeydownHandler = (e) => {
      if (!ui.thoughtModelDropdownOpen) return;
      const panel = $('cn-thought-model-panel');
      const items = panel ? Array.from(panel.querySelectorAll('[data-pick-thought-model]')) : [];
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeOpenDropdowns({ restoreFocus: true });
      } else if (e.key === 'ArrowDown' && items.length > 0) {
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

    $('refresh-status-btn').addEventListener('click', async () => {
      if (ui.refreshing) return;
      ui.refreshing = true;
      renderHeader();
      try {
        await Promise.all([
          loadState({ force: true }),
          loadThoughtModels(),
          loadQuotaStatus({ force: true }),
          loadUsageStats({ force: true }),
        ]);
        toast('状态与配额已更新', 'success');
      } catch (err) {
        toast(`刷新失败：${err.message}`, 'error');
      } finally {
        ui.refreshing = false;
        if (ui.data) renderHeader();
      }
    });

    async function saveCnSetting(patch, msg, inputEl = null) {
      try {
        const res = await apiPost('/api/cn/settings', patch);
        ui.etag = res.etag || '';
        ui.data = res;
        if (Object.prototype.hasOwnProperty.call(patch, 'enableCn')) {
          ui.cnNeedsReload = Boolean(res.needsReload);
        }
        renderAll();
        if (res.syncWarning) {
          toast(res.syncWarning, 'warn');
        } else if (res.needsReload) {
          toast('已关闭中文汉化，点击「立即刷新窗口」还原英文', 'warn');
        } else if (msg) {
          toast(msg, 'success');
        }
      } catch (err) {
        pulseSwitchError(inputEl);
        toast(`保存失败：${err.message}`, 'error');
        void loadState({ force: true });
      }
    }

    function resetConfirms(keepKey = '') {
      ui.confirmMainRestart = keepKey === 'mainRestart';
      ui.confirmAdvRestart = keepKey === 'advRestart';
      ui.confirmRestoreOfficial = keepKey === 'restore';
      ui.confirmCleanBrain = keepKey === 'cleanBrain';
      if (keepKey) {
        armConfirmProtection();
      } else {
        clearTimeout(ui.confirmArmTimer);
        ui.confirmArmed = true;
      }
    }

    // ---------- 卡片 1 事件 ----------
    $('cdp-maint-toggle').addEventListener('click', () => {
      ui.maintOpen = !ui.maintOpen;
      if (!ui.maintOpen) {
        ui.confirmAdvRestart = false;
        ui.confirmRestoreOfficial = false;
      }
      renderHeader();
      renderQuotaUsageCard();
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
      if (ui.confirmMainRestart) {
        resetConfirms();
      } else {
        resetConfirms('mainRestart');
      }
      renderClientView();
    });

    $('cdp-cancel-restart-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('cdp-primary-btn')?.focus();
    });

    async function executeCdpRestart(expectedKind) {
      const isArmedOpen =
        (expectedKind === 'mainRestart' && ui.confirmMainRestart) ||
        (expectedKind === 'advRestart' && ui.maintOpen && ui.confirmAdvRestart);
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
      if (ui.confirmAdvRestart) {
        resetConfirms();
      } else {
        resetConfirms('advRestart');
      }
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
      try {
        const res = await apiPost('/api/cdp/reinject', { reloadPages: false });
        if (res?.etag) ui.etag = res.etag;
        if (res && typeof res === 'object' && 'cdp' in res) ui.data = res;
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
      try {
        const res = await apiPost('/api/cdp/reinject', { reloadPages: true });
        ui.cnNeedsReload = false;
        if (res?.etag) ui.etag = res.etag;
        if (res && typeof res === 'object' && 'cdp' in res) ui.data = res;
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
      try {
        const res = await apiPost('/api/cdp/restore-shortcuts', {});
        if (res?.etag) ui.etag = res.etag;
        if (res && typeof res === 'object' && 'cdp' in res) ui.data = res;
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
      if (ui.confirmRestoreOfficial) {
        resetConfirms();
      } else {
        resetConfirms('restore');
      }
      renderClientView();
    });
    $('cn-cancel-restore-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
      $('cn-restore-official-btn')?.focus();
    });
    $('cn-confirm-restore-btn').addEventListener('click', async () => {
      if (ui.busyAction || !ui.confirmArmed || !ui.maintOpen || !ui.confirmRestoreOfficial) return;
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
      try {
        const res = await apiPost('/api/cn/scan-history-titles', {});
        if (res?.etag) ui.etag = res.etag;
        if (res && typeof res === 'object' && 'cnToolkit' in res) {
          ui.data = res;
        }
        const pending = Number(res?.scanResult?.pendingEnglishCount ?? res?.cnTitleStats?.pendingEnglishCount ?? 0);
        if (pending > 0) {
          toast(`发现 ${pending} 条待译英文历史标题，可点击「全部译为中文」`, 'info');
        } else {
          toast('✓ 所有历史标题均已为中文', 'success');
        }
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
      try {
        const res = await apiPost('/api/cn/translate-history-titles', {});
        if (res?.etag) ui.etag = res.etag;
        if (res && typeof res === 'object' && 'cnToolkit' in res) {
          ui.data = res;
        }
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
    $('cn-pwsh-guard').addEventListener('change', (e) =>
      saveCnSetting(
        { pwshCommandGuard: e.target.checked },
        e.target.checked ? '已开启 Windows 终端安全防卡死' : '已关闭 Windows 终端安全防卡死',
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
    $('cn-task-notify')?.addEventListener('change', (e) =>
      saveCnSetting(
        { enableTaskNotify: e.target.checked },
        e.target.checked ? '已开启长任务完成与等待确认提醒' : '已关闭长任务提醒',
        e.target
      )
    );
    $('task-notify-test-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ok = playLocalPreviewChime();
      toast(ok ? '已播放任务完成提示音' : '当前环境不支持音频播放', ok ? 'success' : 'warn');
    });
    $('cn-fast-mcp-rule')?.addEventListener('change', (e) =>
      saveCnSetting(
        { fastMcpRule: e.target.checked },
        e.target.checked ? '已开启本地 MCP 复合加速省额度规则' : '已关闭本地 MCP 复合加速规则',
        e.target
      )
    );

    // ---------- 配额、用量热力图、导出 Markdown 与脑区瘦身事件 ----------
    $('usage-drawer-toggle')?.addEventListener('click', () => {
      ui.usageDrawerOpen = !ui.usageDrawerOpen;
      if (!ui.usageDrawerOpen) {
        ui.confirmCleanBrain = false;
      } else {
        if (!ui.usageData) void loadUsageStats();
        if (!ui.brainData) void loadBrainScan();
      }
      renderQuotaUsageCard();
    });

    $('brain-quick-btn')?.addEventListener('click', () => {
      ui.usageDrawerOpen = true;
      if (!ui.usageData) void loadUsageStats();
      void loadBrainScan();
      renderQuotaUsageCard();
    });

    $('brain-rescan-btn')?.addEventListener('click', () => {
      ui.confirmCleanBrain = false;
      void loadBrainScan();
    });

    $('brain-clean-btn')?.addEventListener('click', () => {
      if (!ui.brainData) {
        void loadBrainScan();
        return;
      }
      if (Number(ui.brainData.reclaimableBytes || 0) < 1024) return;
      if (ui.confirmCleanBrain) {
        resetConfirms();
      } else {
        resetConfirms('cleanBrain');
      }
      renderQuotaUsageCard();
    });

    $('brain-clean-cancel-btn')?.addEventListener('click', () => {
      resetConfirms();
      renderQuotaUsageCard();
      $('brain-clean-btn')?.focus();
    });

    $('brain-clean-confirm-btn')?.addEventListener('click', async () => {
      if (ui.busyAction || !ui.confirmArmed || !ui.usageDrawerOpen || !ui.confirmCleanBrain) return;
      ui.busyAction = 'cleanBrain';
      renderQuotaUsageCard();
      try {
        const res = await apiPost('/api/brain/clean', {
          scanToken: ui.brainData?.scanToken || '',
        });
        resetConfirms();
        if (res?.scanAfter) {
          ui.brainData = res.scanAfter;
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
        renderQuotaUsageCard();
      }
    });

    $('export-md-btn')?.addEventListener('click', async () => {
      if (ui.exportingMd || ui.busyAction) return;
      ui.exportingMd = true;
      renderQuotaUsageCard();
      try {
        const currentConvId = String(ui.activeConversationId || (getConversationIdFn ? getConversationIdFn() : '') || '').trim();
        const res = await apiPost('/api/export/markdown', currentConvId ? { conversationId: currentConvId } : {});
        ui.lastExportedFile = res;
        toast(`已导出至下载目录：${res.fileName}`, 'success');
      } catch (err) {
        toast(`导出失败：${err.message}`, 'error');
      } finally {
        ui.exportingMd = false;
        renderQuotaUsageCard();
      }
    });

    $('export-reveal-btn')?.addEventListener('click', async () => {
      const fp = ui.lastExportedFile?.filePath;
      if (!fp) return;
      try {
        await apiPost('/api/file/reveal', { fileUri: fp });
      } catch (err) {
        toast(`打开位置失败：${err.message}`, 'error');
      }
    });
    $('cn-auto-translate-thinking').addEventListener('change', (e) =>
      saveCnSetting(
        { autoTranslateThinking: e.target.checked },
        e.target.checked ? '已开启思考过程展开自动译中' : '已关闭思考过程展开自动译中',
        e.target
      )
    );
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
      if (ui.thoughtModelDropdownOpen && !ui.thoughtModels) {
        void loadThoughtModels();
      }
      if (ui.data) renderClientView();
      if (ui.thoughtModelDropdownOpen) {
        const wrapEl = $('cn-thought-model-panel-wrap');
        const reduced = prefersReducedMotion();
        let scrolled = false;
        const scrollOnceIfNeeded = () => {
          if (scrolled || !ui.thoughtModelDropdownOpen) return;
          scrolled = true;
          try {
            const panelEl = $('cn-thought-model-panel');
            if (!panelEl) return;
            const scroller = opts.scrollEl || document.scrollingElement || document.documentElement;
            const panelRect = panelEl.getBoundingClientRect();
            const containerBottom = opts.scrollEl
              ? opts.scrollEl.getBoundingClientRect().bottom
              : window.innerHeight || document.documentElement.clientHeight || 580;
            const overflowBottom = panelRect.bottom - (containerBottom - 10);
            if (overflowBottom > 2 && scroller && typeof scroller.scrollTo === 'function') {
              scroller.scrollTo({
                top: scroller.scrollTop + overflowBottom,
                behavior: reduced ? 'auto' : 'smooth',
              });
            }
          } catch (_e) {}
        };
        if (reduced || !wrapEl || typeof wrapEl.addEventListener !== 'function') {
          setTimeout(scrollOnceIfNeeded, 20);
        } else {
          const onEnd = (ev) => {
            if (ev.target !== wrapEl) return;
            wrapEl.removeEventListener?.('transitionend', onEnd);
            scrollOnceIfNeeded();
          };
          wrapEl.addEventListener('transitionend', onEnd);
          setTimeout(() => {
            wrapEl.removeEventListener?.('transitionend', onEnd);
            scrollOnceIfNeeded();
          }, 260);
        }
      }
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

    // ---------- 生命周期、轮询与外部控制器 ----------
    void loadState({ force: true });
    void loadThoughtModels();
    void loadQuotaStatus();
    void loadUsageStats();

    const pollTimer = setInterval(() => {
      if (isVisibleFn()) void loadState();
    }, POLL_MS);

    const quotaTickTimer = setInterval(() => {
      if (!isVisibleFn()) return;
      for (const el of Array.from(root.querySelectorAll('[data-quota-reset]'))) {
        const iso = el.getAttribute('data-quota-reset');
        if (iso) {
          const next = formatResetCountdownClient(iso);
          if (next) el.textContent = next;
        }
      }
    }, 30_000);

    const quotaRefreshTimer = setInterval(() => {
      if (isVisibleFn()) {
        void loadQuotaStatus();
        if (ui.usageDrawerOpen) void loadUsageStats();
      }
    }, 60_000);

    function resetTransients() {
      resetConfirms();
      closeOpenDropdowns({ restoreFocus: false });
      if (ui.data) {
        renderQuotaUsageCard();
        renderClientView();
      }
    }

    const visHandler = () => {
      if (!isVisibleFn()) {
        resetTransients();
      } else {
        void loadState({ force: true });
      }
    };
    const focusHandler = () => {
      if (isVisibleFn()) void loadState();
    };
    document.addEventListener('visibilitychange', visHandler);
    window.addEventListener('focus', focusHandler);

    return {
      switchView() {},
      setConversationId(id) {
        ui.activeConversationId = typeof id === 'string' ? id.trim() : '';
      },
      setTheme(theme) {
        if (theme && themeEl) themeEl.dataset.theme = theme;
      },
      reload(force = true) {
        return loadState({ force });
      },
      resetTransients,
      closeOpenDropdowns: () => closeOpenDropdowns({ restoreFocus: true }),
      destroy() {
        clearInterval(pollTimer);
        clearInterval(quotaTickTimer);
        clearInterval(quotaRefreshTimer);
        clearTimeout(ui.toastTimer);
        clearTimeout(ui.toastBumpTimer);
        clearTimeout(ui.confirmArmTimer);
        clearTimeout(ui.titleDoneTimer);
        if (themeObserver) themeObserver.disconnect();
        document.removeEventListener('click', docClickHandler, true);
        document.removeEventListener('keydown', docKeydownHandler, true);
        document.removeEventListener('visibilitychange', visHandler);
        window.removeEventListener('focus', focusHandler);
      },
    };
  }

  window.__kupadeskMountPanel = mountKupaDeskPanel;
  if (!window.__kupadeskPanelEmbedded && typeof document !== 'undefined' && document.getElementById('card-desktop-mount')) {
    mountKupaDeskPanel({ root: document, themeEl: document.documentElement, embedded: false });
  }
})();

(() => {
  if (typeof window !== 'undefined' && window.__kupadeskPanelEmbedded && typeof window.__kupadeskMountPanel === 'function') {
    return;
  }

  const POLL_MS = 2500;
  const CHECK_SVG = '<svg class="icon" width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke-width="2"/></svg>';

  function mountKupaDeskPanel(opts = {}) {
    const root = opts.root || document;
    const themeEl = opts.themeEl || document.documentElement;
    const embedded = Boolean(opts.embedded);
    const invokeFn = typeof opts.invoke === 'function' ? opts.invoke : null;
    const onStateUpdate = typeof opts.onStateUpdate === 'function' ? opts.onStateUpdate : null;
    const isVisibleFn = typeof opts.isVisible === 'function' ? opts.isVisible : () => !document.hidden;

    const $ = (id) =>
      typeof root.getElementById === 'function'
        ? root.getElementById(id)
        : root.querySelector(`[id="${id}"]`);

    const ui = {
      data: null,
      etag: '',
      toastTimer: null,
      confirmDesktopInstall: false,
      confirmDesktopUninstall: false,
      confirmCnInstallAll: false,
      confirmRestoreOfficial: false,
      thoughtModels: null,
      thoughtModelDropdownOpen: false,
      translatingHistoryTitles: false,
      refreshing: false,
    };

    // ---------- 主题亮度自动适配（独立模式同步宿主 CSS 变量，嵌入模式由外部控制器同步） ----------
    let themeObserver = null;
    function syncScheme() {
      if (embedded) return;
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
      document.documentElement.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      const nums = (c.match(/[\d.]+/g) || []).map(Number);
      if (nums.length < 3) return;
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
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
        attributeFilter: ['style'],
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

    function toast(msg) {
      const el = $('toast');
      if (!el) return;
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(ui.toastTimer);
      ui.toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
    }

    const POST_BRIDGE_MAP = {
      '/api/cn/settings': 'cn.settings',
      '/api/cn/action': 'cn.action',
      '/api/cn/translate-history-titles': 'cn.translateHistoryTitles',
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
        if (pathname === '/api/desktop/status') return invokeFn('desktop.status', {});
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
        // 忽略拉取失败，使用默认选项
      }
    }

    function renderHeader() {
      const d = ui.data;
      const ds = d.desktop;
      const cn = d.cnToolkit || {};
      const cnOk = Boolean(cn.hasCn);
      const revOk = Boolean(cn.hasFileReveal);
      const kdOk = Boolean(ds ? ds.installed : cn.hasKupadeskDesktop);
      const allOk = cnOk && revOk && kdOk;

      const dot = $('status-dot');
      const pill = $('status-pill');
      dot.className = 'status-dot';
      pill.className = 'status-pill';

      if (ds?.detectError || cn.detectError) {
        pill.textContent = '异常';
      } else if (cn.updateCovered) {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '待恢复';
      } else if (allOk) {
        dot.classList.add('active');
        pill.classList.add('active');
        pill.textContent = '全套生效';
      } else if (!ds && !cn.clientVersion) {
        pill.textContent = '检测中';
      } else {
        dot.classList.add('warning');
        pill.classList.add('warning');
        pill.textContent = '部分未装';
      }

      const cliVer = ds?.clientVersion || cn.clientVersion || 'unknown';
      const dictVer = cn.bundledCnVersion || '2.35.2';
      const toolVer = d.pluginVersion || '1.0.0';
      $('client-meta').textContent = `Antigravity v${cliVer} · 汉化词库 v${dictVer} · 工具箱 v${toolVer}`;
    }

    function renderClientView() {
      const d = ui.data;
      const ds = d.desktop;
      const cn = d.cnToolkit || {};
      const dsBadge = $('desktop-mount-badge');
      const dsSub = $('desktop-mount-sub');
      const dsHint = $('desktop-mount-hint');
      const cnOk = Boolean(cn.hasCn);
      const revOk = Boolean(cn.hasFileReveal);
      const kdOk = Boolean(ds ? ds.installed : cn.hasKupadeskDesktop);
      const ruleOk = Boolean(cn.hasCnLanguageRule);
      const allOk = cnOk && revOk && kdOk;
      const cliVer = ds?.clientVersion || cn.clientVersion || 'unknown';

      const tiles = [
        { name: '中文汉化与监控', on: cnOk, warn: Boolean(cn.updateCovered && !cnOk), onText: '已就绪', offText: '未安装' },
        { name: '右键打开位置', on: revOk, warn: Boolean(cn.updateCovered && !revOk), onText: '已就绪', offText: '未安装' },
        { name: '顶部悬浮控制窗', on: kdOk, warn: Boolean(cn.updateCovered && !kdOk), onText: '已挂载', offText: '未挂载' },
        { name: '简体中文回复规则', on: ruleOk, warn: false, onText: '已开启', offText: '未开启' },
      ];
      $('cn-status-grid').innerHTML = tiles
        .map((t) => {
          const cls = t.warn ? 'warn' : t.on ? 'ok' : '';
          const stateText = t.warn ? '待恢复' : t.on ? t.onText : t.offText;
          return `
            <div class="status-tile ${cls}">
              <span class="tile-dot" aria-hidden="true"></span>
              <div class="tile-body">
                <span class="tile-name">${t.name}</span>
                <span class="tile-state">${stateText}</span>
              </div>
            </div>`;
        })
        .join('');

      dsBadge.className = 'inline-badge';
      if (!ds && !cn.clientVersion) {
        dsBadge.textContent = '检测中';
        dsSub.textContent = '正在检测本地 Antigravity 客户端状态…';
        dsHint.textContent = '';
        dsHint.classList.add('hidden');
      } else if (ds?.detectError || cn.detectError) {
        dsBadge.classList.add('err');
        dsBadge.textContent = '异常';
        dsSub.textContent = `客户端 v${cliVer}`;
        dsHint.textContent = ds?.detectError || cn.detectError;
        dsHint.classList.remove('hidden');
      } else if (cn.updateCovered) {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '待恢复';
        dsSub.textContent = `客户端 v${cliVer} · 检测到客户端更新，部分增强需重新启用`;
        dsHint.textContent = '点击下方「一键全套安装 / 升级恢复」可同步恢复中文汉化、右键菜单与顶部控制窗（约 3 秒后自动重启生效）。';
        dsHint.classList.remove('hidden');
      } else if (allOk) {
        dsBadge.classList.add('ok');
        dsBadge.textContent = '全套生效';
        dsSub.textContent = `客户端 v${cliVer} · 汉化 / 右键 / 悬浮窗均已就绪`;
        dsHint.textContent = '';
        dsHint.classList.add('hidden');
      } else {
        dsBadge.classList.add('warn');
        dsBadge.textContent = '部分未装';
        dsSub.textContent = `客户端 v${cliVer} · 汉化${cnOk ? '√' : '×'} 右键${revOk ? '√' : '×'} 悬浮窗${kdOk ? '√' : '×'}`;
        dsHint.textContent = '点击下方「一键全套安装 / 升级恢复」启用全部客户端增强，确认后自动重启生效。';
        dsHint.classList.remove('hidden');
      }

      const thoughtEnabled = cn.state?.autoTranslateThinking !== false;
      const thoughtEngine = cn.state?.thoughtTranslateEngine === 'google' ? 'google' : 'model';
      const thoughtModelId =
        cn.state?.thoughtTranslateModelId ||
        (cn.state?.thoughtTranslateModel === 'current' ? 'current' : 'auto');
      if (!thoughtEnabled || thoughtEngine !== 'model') {
        ui.thoughtModelDropdownOpen = false;
      }

      $('cn-auto-title').checked = cn.state?.autoChineseTitle !== false;
      const titleStats = d.cnTitleStats || {};
      const pendingTitleCount = Number(titleStats.pendingEnglishCount || 0);
      const titleBusy = Boolean(ui.translatingHistoryTitles || titleStats.translating);
      const titleInfoEl = $('cn-title-history-info');
      const titleBtnEl = $('cn-translate-history-btn');
      if (titleBusy) {
        titleInfoEl.textContent = '正在使用当前引擎批量翻译历史标题...';
        titleBtnEl.textContent = '翻译中...';
        titleBtnEl.disabled = true;
      } else if (!titleStats.metaReady) {
        titleInfoEl.textContent = '等待连接会话列表，或直接点击扫描历史标题';
        titleBtnEl.textContent = '一键翻历史标题';
        titleBtnEl.disabled = false;
      } else if (pendingTitleCount > 0) {
        titleInfoEl.textContent = `检测到 ${pendingTitleCount} 条历史英文标题可译为中文`;
        titleBtnEl.textContent = `一键翻历史标题 (${pendingTitleCount})`;
        titleBtnEl.disabled = false;
      } else {
        titleInfoEl.textContent = '当前侧边栏历史标题均已为中文';
        titleBtnEl.textContent = '重新扫描历史标题';
        titleBtnEl.disabled = false;
      }

      $('cn-lang-rule').checked = ruleOk;
      const guardOk = Boolean(cn.hasPwshGuardRule && cn.state?.pwshCommandGuard !== false);
      $('cn-pwsh-guard').checked = guardOk;
      $('cn-auto-translate-thinking').checked = thoughtEnabled;
      $('cn-thought-opts').classList.toggle('hidden', !thoughtEnabled);
      $('cn-thought-model-row').classList.toggle('hidden', thoughtEngine !== 'model');
      for (const btn of $('cn-thought-engine-seg').querySelectorAll('[data-thought-engine]')) {
        const on = btn.dataset.thoughtEngine === thoughtEngine;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', String(on));
      }

      const rawAccountModels = Array.isArray(ui.thoughtModels)
        ? ui.thoughtModels.filter(
            (m) =>
              m &&
              m.group === 'account' &&
              m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH' &&
              m.id !== 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE'
          )
        : [];
      const modelGroups = [
        {
          title: '推荐极速',
          items: [
            { id: 'auto', label: '自动极速 (Gemini 2.5 Flash)', badge: '默认' },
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
      const flatModels = modelGroups.flatMap((gr) => gr.items);
      if (!flatModels.some((o) => o.id === thoughtModelId) && /^MODEL_/.test(thoughtModelId)) {
        modelGroups.push({ title: '已保存模型', items: [{ id: thoughtModelId, label: thoughtModelId }] });
      }
      const activeModelOpt = modelGroups.flatMap((gr) => gr.items).find((o) => o.id === thoughtModelId) || modelGroups[0].items[0];
      $('cn-thought-model-label').textContent = activeModelOpt.label;
      $('cn-thought-model-trigger').setAttribute('aria-expanded', String(ui.thoughtModelDropdownOpen));
      const modelPanel = $('cn-thought-model-panel');
      modelPanel.classList.toggle('hidden', !ui.thoughtModelDropdownOpen);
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
      }

      const canWrite = Boolean(cn && !cn.detectError && cn.writable !== false && (!ds || (!ds.detectError && ds.writable !== false)));
      $('cn-install-all-btn').classList.toggle('hidden', ui.confirmCnInstallAll);
      $('cn-install-all-btn').disabled = !canWrite;
      $('cn-confirm-all-btn').classList.toggle('hidden', !ui.confirmCnInstallAll);
      $('cn-cancel-all-btn').classList.toggle('hidden', !ui.confirmCnInstallAll);

      $('desktop-install-btn').classList.toggle('hidden', ui.confirmDesktopInstall);
      $('desktop-install-btn').disabled = !canWrite;
      $('desktop-install-btn').textContent = kdOk ? '重装顶部入口' : '安装顶部入口';
      $('desktop-confirm-install-btn').classList.toggle('hidden', !ui.confirmDesktopInstall);
      $('desktop-cancel-install-btn').classList.toggle('hidden', !ui.confirmDesktopInstall);

      const canUninstall = Boolean(kdOk && canWrite);
      $('desktop-uninstall-btn').classList.toggle('hidden', !canUninstall || ui.confirmDesktopUninstall);
      $('desktop-confirm-uninstall-btn').classList.toggle('hidden', !canUninstall || !ui.confirmDesktopUninstall);
      $('desktop-cancel-uninstall-btn').classList.toggle('hidden', !canUninstall || !ui.confirmDesktopUninstall);

      const canRestore = Boolean(canWrite && (cn.hasBackup || cnOk || revOk || kdOk));
      $('cn-restore-official-btn').classList.toggle('hidden', ui.confirmRestoreOfficial);
      $('cn-restore-official-btn').disabled = !canRestore;
      $('cn-confirm-restore-btn').classList.toggle('hidden', !ui.confirmRestoreOfficial);
      $('cn-cancel-restore-btn').classList.toggle('hidden', !ui.confirmRestoreOfficial);
    }

    function renderAll() {
      if (!ui.data) return;
      $('loading').classList.add('hidden');
      $('app').classList.remove('hidden');
      renderHeader();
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

    function closeOpenDropdowns() {
      let closed = false;
      if (ui.thoughtModelDropdownOpen) {
        ui.thoughtModelDropdownOpen = false;
        closed = true;
        if (ui.data) renderClientView();
      }
      return closed;
    }

    // 捕获阶段监听外部点击，即使外层控件调用 stopPropagation() 也能可靠收起模型下拉框
    const docClickHandler = (e) => {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      if (ui.thoughtModelDropdownOpen && !path.includes($('cn-thought-model-row'))) {
        ui.thoughtModelDropdownOpen = false;
        if (ui.data) renderClientView();
      }
    };
    document.addEventListener('click', docClickHandler, true);

    const docKeydownHandler = (e) => {
      if (embedded) return;
      if (e.key === 'Escape' && ui.thoughtModelDropdownOpen) {
        ui.thoughtModelDropdownOpen = false;
        if (ui.data) renderClientView();
        $('cn-thought-model-trigger')?.focus();
      }
    };
    document.addEventListener('keydown', docKeydownHandler);

    $('refresh-status-btn').addEventListener('click', async () => {
      if (ui.refreshing) return;
      ui.refreshing = true;
      try {
        await Promise.all([loadState({ force: true }), loadThoughtModels()]);
        toast('状态已刷新');
      } finally {
        ui.refreshing = false;
      }
    });

    async function saveCnSetting(patch, msg) {
      try {
        const res = await apiPost('/api/cn/settings', patch);
        ui.etag = res.etag || '';
        ui.data = res;
        renderAll();
        if (msg) toast(msg);
      } catch (err) {
        toast(`保存失败：${err.message}`);
        void loadState({ force: true });
      }
    }

    $('cn-auto-title').addEventListener('change', (e) =>
      saveCnSetting({ autoChineseTitle: e.target.checked }, e.target.checked ? '已开启侧边栏标题自动译中' : '已关闭侧边栏标题自动译中')
    );

    $('cn-translate-history-btn').addEventListener('click', async () => {
      if (ui.translatingHistoryTitles) return;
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
          toast(hr.message || '历史标题翻译正在进行中');
        } else if (hr.total === 0) {
          toast(hr.message || '当前所有历史会话标题均已为中文');
        } else {
          const parts = [`已将 ${hr.translated || 0} 条历史标题译为中文`];
          if (hr.skipped > 0) parts.push(`${hr.skipped} 条无需或暂未译出`);
          if (hr.failed > 0) parts.push(`${hr.failed} 条写回失败`);
          toast(parts.join('，'));
        }
      } catch (err) {
        toast(`历史标题翻译失败：${err.message}`);
      } finally {
        ui.translatingHistoryTitles = false;
        if (ui.data) renderAll();
      }
    });

    $('cn-lang-rule').addEventListener('change', (e) =>
      saveCnSetting({ cnLanguageRule: e.target.checked }, e.target.checked ? '已开启全局简体中文回复与工具摘要规则' : '已关闭全局简体中文回复与工具摘要规则')
    );
    $('cn-pwsh-guard').addEventListener('change', (e) =>
      saveCnSetting(
        { pwshCommandGuard: e.target.checked },
        e.target.checked ? '已开启 Windows 命令行避坑与超时防卡死' : '已关闭 Windows 命令行避坑与超时防卡死'
      )
    );
    $('cn-auto-translate-thinking').addEventListener('change', (e) =>
      saveCnSetting(
        { autoTranslateThinking: e.target.checked },
        e.target.checked ? '已开启思考内容展开自动译中' : '已关闭思考内容展开自动译中'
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
        nextEngine === 'model' ? '已切换为 Antigravity 内置模型翻译' : '已切换为免费网页翻译（0 消耗）'
      );
    });
    $('cn-thought-model-trigger').addEventListener('click', () => {
      ui.thoughtModelDropdownOpen = !ui.thoughtModelDropdownOpen;
      if (ui.thoughtModelDropdownOpen && !ui.thoughtModels) {
        void loadThoughtModels();
      }
      if (ui.data) renderClientView();
    });
    $('cn-thought-model-panel').addEventListener('click', (e) => {
      const item = e.target.closest('[data-pick-thought-model]');
      if (!item) return;
      const nextId = String(item.dataset.pickThoughtModel || 'auto').trim();
      const label = item.dataset.pickLabel || nextId;
      ui.thoughtModelDropdownOpen = false;
      const curId = ui.data?.cnToolkit?.state?.thoughtTranslateModelId || 'auto';
      if (nextId === curId) {
        if (ui.data) renderClientView();
        return;
      }
      saveCnSetting({ thoughtTranslateModelId: nextId }, `思考翻译模型已切换为：${label}`);
    });

    function resetConfirms(keepKey = '') {
      ui.confirmCnInstallAll = keepKey === 'all';
      ui.confirmDesktopInstall = keepKey === 'desktopInstall';
      ui.confirmDesktopUninstall = keepKey === 'desktopUninstall';
      ui.confirmRestoreOfficial = keepKey === 'restore';
    }

    $('cn-install-all-btn').addEventListener('click', () => {
      resetConfirms('all');
      renderClientView();
    });
    $('cn-cancel-all-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
    });
    $('cn-confirm-all-btn').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/cn/action', { action: 'install-all' });
        resetConfirms();
        renderClientView();
        toast(res?.message || '已调度全套安装并重启');
      } catch (err) {
        toast(`调度失败：${err.message}`);
      }
    });

    $('desktop-install-btn').addEventListener('click', () => {
      resetConfirms('desktopInstall');
      renderClientView();
    });
    $('desktop-cancel-install-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
    });
    $('desktop-confirm-install-btn').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/desktop/action', { action: 'install' });
        resetConfirms();
        renderClientView();
        toast(res?.message || '已调度挂载并重启客户端');
      } catch (err) {
        toast(`挂载失败：${err.message}`);
      }
    });

    $('desktop-uninstall-btn').addEventListener('click', () => {
      resetConfirms('desktopUninstall');
      renderClientView();
    });
    $('desktop-cancel-uninstall-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
    });
    $('desktop-confirm-uninstall-btn').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/desktop/action', { action: 'uninstall' });
        resetConfirms();
        renderClientView();
        toast(res?.message || '已调度移除并重启客户端');
      } catch (err) {
        toast(`移除失败：${err.message}`);
      }
    });

    $('cn-restore-official-btn').addEventListener('click', () => {
      resetConfirms('restore');
      renderClientView();
    });
    $('cn-cancel-restore-btn').addEventListener('click', () => {
      resetConfirms();
      renderClientView();
    });
    $('cn-confirm-restore-btn').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/cn/action', { action: 'restore-official' });
        resetConfirms();
        renderClientView();
        toast(res?.message || '已调度还原官方英文并重启客户端');
      } catch (err) {
        toast(`还原失败：${err.message}`);
      }
    });

    // ---------- 生命周期、轮询与外部控制器 ----------
    void loadState({ force: true });
    void loadThoughtModels();

    const pollTimer = setInterval(() => {
      if (isVisibleFn()) void loadState();
    }, POLL_MS);

    const visHandler = () => {
      if (isVisibleFn()) void loadState({ force: true });
    };
    const focusHandler = () => {
      if (isVisibleFn()) void loadState();
    };
    document.addEventListener('visibilitychange', visHandler);
    window.addEventListener('focus', focusHandler);

    return {
      switchView() {},
      setConversationId() {},
      setTheme(theme) {
        if (theme && themeEl) themeEl.dataset.theme = theme;
      },
      reload(force = true) {
        return loadState({ force });
      },
      closeOpenDropdowns,
      destroy() {
        clearInterval(pollTimer);
        clearTimeout(ui.toastTimer);
        if (themeObserver) themeObserver.disconnect();
        document.removeEventListener('click', docClickHandler, true);
        document.removeEventListener('keydown', docKeydownHandler);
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

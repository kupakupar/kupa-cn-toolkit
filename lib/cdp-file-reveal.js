'__AG_FILE_REVEAL_PLUGIN_START__';
(() => {
  try {
    const g = globalThis;
    const FILE_REVEAL_VERSION = '2.3.2';
    if (g.__agFileRevealPluginInstalled && g.__agFileRevealPluginVersion === FILE_REVEAL_VERSION) return;
    if (typeof g.__agFileRevealDestroy === 'function') {
      try {
        g.__agFileRevealDestroy();
      } catch (_e) {}
    }
    if (typeof g.window === 'undefined' || typeof g.document === 'undefined') return;

    let isTopFrame = false;
    try {
      isTopFrame = Boolean(g.window.top && g.window.self && g.window.top === g.window.self);
    } catch (_e) {
      isTopFrame = false;
    }
    if (!isTopFrame) return;

    const loc = g.location;
    if (!loc || loc.protocol === 'plugin:') return;

    // 避免在独立 Sidecar 面板页内误触发
    if (g.document.getElementById('card-desktop-mount') && !g.__kupadeskPanelEmbedded) return;

    g.__agFileRevealPluginInstalled = true;
    g.__agFileRevealPluginVersion = FILE_REVEAL_VERSION;

    const ITEM_REVEAL_ID = '__ag-file-reveal-in-explorer';
    const ITEM_COPY_PATH_ID = '__ag-file-reveal-copy-path';
    const ITEM_COPY_SEL_ID = '__ag-file-reveal-copy-selection';
    const ITEM_SEP_ID = '__ag-file-reveal-separator';
    const FALLBACK_MENU_HOST_ID = '__ag-file-reveal-menu-host';

    function isFeatureEnabled() {
      const features = g.__kupaFeatures || g.window?.__kupaFeatures;
      return !features || features.fileReveal !== false;
    }

    function detectHostTheme() {
      const rt = g.window?.__kupaRuntime;
      if (rt?.theme && typeof rt.theme.get === 'function') {
        return rt.theme.get({ force: true });
      }
      try {
        const root = g.document?.documentElement;
        const body = g.document?.body;
        const attrTheme = String(
          root?.dataset?.theme || body?.dataset?.theme || root?.getAttribute?.('data-color-mode') || ''
        ).toLowerCase();
        if (attrTheme === 'dark' || attrTheme === 'light') return attrTheme;
        if (body?.classList?.contains('light') || root?.classList?.contains('light')) return 'light';
        if (body?.classList?.contains('dark') || root?.classList?.contains('dark')) return 'dark';
        if (typeof g.window.matchMedia === 'function') {
          return g.window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
      } catch (_e) {}
      return 'dark';
    }

    function notifyUser(msg, variant = 'info') {
      try {
        if (typeof g.__kupadeskShowToast === 'function') {
          g.__kupadeskShowToast(msg, variant);
        }
      } catch (_e) {}
    }

    function getRevealLabel() {
      const ua =
        g.navigator && typeof g.navigator.userAgent === 'string'
          ? g.navigator.userAgent.toLowerCase()
          : '';
      if (ua.includes('mac')) return '在 Finder 中打开存放位置';
      if (ua.includes('linux')) return '在文件管理器中打开存放位置';
      return '打开存放位置';
    }

    function normalizeFileUri(raw) {
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      if (!/^file:\/\//i.test(trimmed)) return null;
      // 兼容 VS Code / Antigravity 对 Windows 盘符的双/三斜杠及冒号编码形式（file://c%3A/...、file:///c%3A/...、file://C:/...）
      const normalizedDrive = trimmed.replace(/^file:\/\/\/?([A-Za-z])(?::|%3[aA])(?=\/|$)/i, 'file:///$1:');
      try {
        const parsed = new URL(normalizedDrive);
        if (parsed.protocol !== 'file:') return null;
        parsed.hash = '';
        parsed.search = '';
        return parsed.toString();
      } catch (_e) {
        return normalizedDrive.split('#')[0].split('?')[0];
      }
    }

    function fileUriToDisplayPath(fileUri) {
      try {
        const parsed = new URL(fileUri);
        if (parsed.protocol !== 'file:') return fileUri;
        const decodedPath = decodeURIComponent(parsed.pathname || '');
        if (parsed.host && parsed.host.toLowerCase() !== 'localhost') {
          return '\\\\' + parsed.host + decodedPath.replace(/\//g, '\\');
        }
        if (/^\/[A-Za-z]:(?:\/|$)/.test(decodedPath)) {
          return decodedPath[1].toUpperCase() + decodedPath.slice(2).replace(/\//g, '\\');
        }
        return decodedPath || fileUri;
      } catch (_e) {
        return fileUri;
      }
    }

    function extractTargetFileUri(event) {
      if (!event) return null;
      if (typeof event.composedPath === 'function') {
        const nodes = event.composedPath();
        for (const node of nodes) {
          if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') continue;
          const dataUri = normalizeFileUri(node.getAttribute('data-uri'));
          if (dataUri) return dataUri;
          if (node.tagName === 'A') {
            const href = normalizeFileUri(node.getAttribute('href'));
            if (href) return href;
          }
        }
        return null;
      }
      const target = event.target;
      const el = target && target.nodeType === 1 ? target : target && target.parentElement;
      if (!el || typeof el.closest !== 'function') return null;
      const pill = el.closest('[data-uri], a[href^="file://"], a[href^="FILE://"]');
      if (!pill) return null;
      return normalizeFileUri(pill.getAttribute('data-uri') || pill.getAttribute('href'));
    }

    function legacyTextareaCopy(text) {
      try {
        const doc = g.document;
        const host = doc.body || doc.documentElement;
        if (!host) return false;
        const ta = doc.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
        host.appendChild(ta);
        try {
          ta.focus({ preventScroll: true });
        } catch (_e) {
          ta.focus();
        }
        ta.select();
        let ok = false;
        try {
          ok = Boolean(doc.execCommand('copy'));
        } catch (_e) {}
        ta.remove();
        return ok;
      } catch (_e) {
        return false;
      }
    }

    function copyText(text, successMsg = '已复制完整路径') {
      if (!text || !g.document) return;
      try {
        if (g.navigator && g.navigator.clipboard && typeof g.navigator.clipboard.writeText === 'function') {
          void g.navigator.clipboard
            .writeText(text)
            .then(() => notifyUser(successMsg, 'success'))
            .catch(() => {
              const ok = legacyTextareaCopy(text);
              notifyUser(ok ? successMsg : '复制失败，请检查剪贴板权限', ok ? 'success' : 'error');
            });
          return;
        }
      } catch (_e) {}
      const ok = legacyTextareaCopy(text);
      notifyUser(ok ? successMsg : '复制失败，请检查剪贴板权限', ok ? 'success' : 'error');
    }

    function hasExistingRevealItem(items) {
      if (!Array.isArray(items)) return false;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (
          /^(?:Show in File Explorer|Show in Finder|Show in File Manager|Reveal in Finder|Reveal in File Explorer|在文件资源管理器中显示|在 Finder 中显示|在文件管理器中显示|打开存放位置|在 Finder 中打开存放位置|在文件管理器中打开存放位置)$/i.test(
            label
          )
        ) {
          return true;
        }
        if (/reveal|file-explorer|file-manager|show-in-folder/i.test(id)) {
          return true;
        }
        if (Array.isArray(item.submenu) && hasExistingRevealItem(item.submenu)) return true;
        if (Array.isArray(item.items) && hasExistingRevealItem(item.items)) return true;
      }
      return false;
    }

    function hasExistingCopyPathItem(items) {
      if (!Array.isArray(items)) return false;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (/^(?:Copy Path|Copy Full Path|Copy File Path|复制路径|复制完整路径|复制文件路径)$/i.test(label)) {
          return true;
        }
        if (id === ITEM_COPY_PATH_ID || /copy[-_]?full[-_]?path|copy[-_]?file[-_]?path/i.test(id)) {
          return true;
        }
        if (Array.isArray(item.submenu) && hasExistingCopyPathItem(item.submenu)) return true;
        if (Array.isArray(item.items) && hasExistingCopyPathItem(item.items)) return true;
      }
      return false;
    }

    async function revealFileUri(fileUri) {
      try {
        if (g.window.electronNative && typeof g.window.electronNative.revealInFilePicker === 'function') {
          const nativeRes = await g.window.electronNative.revealInFilePicker(fileUri);
          if (nativeRes !== false) return true;
        }
      } catch (_e) {
        // 降级到 Sidecar 原生文件定位桥接
      }
      try {
        if (g.window.__kupadeskDesktopBridge && typeof g.window.__kupadeskDesktopBridge.invoke === 'function') {
          const res = await g.window.__kupadeskDesktopBridge.invoke('file.reveal', { fileUri });
          if (res && res.ok !== false) return true;
          const errMsg = g.window?.__kupaRuntime?.formatUserError?.(res?.error, '未能打开文件存放位置') || res?.error || '未能打开文件存放位置';
          notifyUser(errMsg, 'error');
          return false;
        }
      } catch (_e) {}
      notifyUser('未能打开文件存放位置', 'error');
      return false;
    }

    function getSelectedText() {
      try {
        return String(g.window.getSelection?.()?.toString?.() || '').trim();
      } catch (_e) {
        return '';
      }
    }

    function buildFileMenuItems(selectedText = '') {
      const items = [
        { id: ITEM_REVEAL_ID, label: getRevealLabel(), type: 'normal' },
        { id: ITEM_COPY_PATH_ID, label: '复制完整路径', type: 'normal' },
      ];
      if (selectedText) {
        items.push({ id: ITEM_SEP_ID, type: 'separator' });
        items.push({ id: ITEM_COPY_SEL_ID, label: '复制选中文本', type: 'normal' });
      }
      return items;
    }

    function handleMenuSelection(selectedId, fileUri, selectedText = '') {
      if (selectedId === ITEM_REVEAL_ID) {
        void revealFileUri(fileUri);
        return true;
      }
      if (selectedId === ITEM_COPY_PATH_ID) {
        copyText(fileUriToDisplayPath(fileUri), '已复制完整路径');
        return true;
      }
      if (selectedId === ITEM_COPY_SEL_ID && selectedText) {
        copyText(selectedText, '已复制选中文本');
        return true;
      }
      return false;
    }

    let closeFallbackMenu = null;
    function showFallbackShadowMenu(x, y, items) {
      return new Promise((resolve) => {
        if (typeof closeFallbackMenu === 'function') {
          closeFallbackMenu(null, { replace: true });
        }
        const doc = g.document;
        const container = doc.body || doc.documentElement;
        if (!container) {
          resolve(null);
          return;
        }

        const theme = detectHostTheme();
        const menuZ = g.window?.__kupaRuntime?.Z_INDEX?.CONTEXT_MENU || 2147483500;
        const host = doc.createElement('div');
        host.id = FALLBACK_MENU_HOST_ID;
        host.dataset.theme = theme;
        if (g.window?.__kupaRuntime?.markOwnHost) {
          g.window.__kupaRuntime.markOwnHost(host);
        } else {
          host.setAttribute('data-kupa-own', '1');
          host.setAttribute('data-ag-localization-skip', 'true');
        }
        host.style.cssText = `position:fixed;inset:0;z-index:${menuZ};pointer-events:none;`;
        const root = host.attachShadow({ mode: 'open' });
        const style = doc.createElement('style');
        const sharedCss = `${g.window?.__kupaRuntime?.ui?.SHADOW_TOKENS_CSS || ''}${g.window?.__kupaRuntime?.ui?.A11Y_PREFS_CSS || ''}`;
        style.textContent = `${sharedCss}
          :host {
            --fr-bg: var(--kupa-glass, color-mix(in srgb, var(--card, #16181e) 86%, transparent));
            --fr-fg: var(--kupa-fg, var(--foreground, #f5f5f7));
            --fr-border: var(--kupa-border, rgba(255, 255, 255, 0.11));
            --fr-highlight: var(--kupa-highlight, rgba(255, 255, 255, 0.08));
            --fr-shadow: var(--kupa-shadow, 0 12px 32px rgba(0, 0, 0, 0.42), 0 1px 4px rgba(0, 0, 0, 0.2));
            --fr-hover: var(--kupa-hover, rgba(255, 255, 255, 0.08));
          }
          .menu {
            position: fixed;
            min-width: 176px;
            padding: 4px;
            border-radius: 10px;
            border: 1px solid var(--fr-border);
            background: var(--fr-bg);
            backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
            -webkit-backdrop-filter: var(--kupa-glass-blur, blur(18px) saturate(1.6));
            color: var(--fr-fg);
            box-shadow: inset 0 1px 0 var(--fr-highlight), var(--fr-shadow);
            pointer-events: auto;
            font-family: var(--kupa-font, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
            font-size: 12px;
            line-height: 1.35;
            transform-origin: top left;
            opacity: 0;
            transform: translate3d(0, -4px, 0) scale(0.97);
            transition:
              opacity var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1)),
              transform var(--kupa-dur-exit, 130ms) var(--kupa-ease-exit, cubic-bezier(0.4, 0, 1, 1));
          }
          .menu[data-origin-y="bottom"] {
            transform: translate3d(0, 4px, 0) scale(0.97);
          }
          .menu.open {
            opacity: 1;
            transform: translate3d(0, 0, 0) scale(1);
            transition:
              opacity var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)),
              transform var(--kupa-dur-enter, 190ms) var(--kupa-ease-spring, cubic-bezier(0.22, 1, 0.36, 1));
          }
          .menu.closing {
            pointer-events: none;
            opacity: 0;
            transform: translate3d(0, -4px, 0) scale(0.97);
          }
          .menu.closing[data-origin-y="bottom"] {
            transform: translate3d(0, 4px, 0) scale(0.97);
          }
          .item {
            display: flex;
            align-items: center;
            width: 100%;
            height: 28px;
            padding: 0 10px;
            border: 0;
            border-radius: 6px;
            background: transparent;
            color: inherit;
            text-align: left;
            font: inherit;
            cursor: pointer;
            transition:
              background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
              transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
          }
          .item:hover { background: var(--fr-hover); }
          .item:focus-visible { outline: 2px solid var(--kupa-primary, #2997ff); outline-offset: -2px; background: var(--fr-hover); }
          .item:active { transform: scale(0.975); }
          .sep {
            height: 1px;
            margin: 4px 6px;
            background: var(--kupa-divider, var(--fr-border));
          }
          @media (prefers-reduced-motion: reduce) {
            .menu, .item { transition-duration: 0.01ms !important; }
            .menu, .menu[data-origin-y="bottom"], .menu.closing, .item:active { transform: none !important; }
          }
          @media (forced-colors: active) {
            .menu { border: 1px solid ButtonBorder; }
          }
        `;
        const prevFocus = doc.activeElement;
        const menu = doc.createElement('div');
        menu.className = 'menu';
        menu.setAttribute('role', 'menu');
        const vw = Math.max(300, g.window.innerWidth || 1024);
        const vh = Math.max(200, g.window.innerHeight || 768);
        menu.style.visibility = 'hidden';
        menu.style.left = '0px';
        menu.style.top = '0px';

        const prefersReduced = () => {
          const rt = g.window?.__kupaRuntime;
          return rt?.prefersReducedMotion
            ? rt.prefersReducedMotion()
            : Boolean(g.window?.matchMedia && g.window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        };

        let settled = false;
        const finish = (selectedId, { replace = false } = {}) => {
          if (settled) return;
          settled = true;
          if (closeFallbackMenu === finish) closeFallbackMenu = null;
          g.window.removeEventListener('pointerdown', onOutside, true);
          g.window.removeEventListener('keydown', onKeydown, true);
          g.window.removeEventListener('blur', onBlur);
          g.window.removeEventListener('wheel', onBlur, true);
          g.window.removeEventListener('scroll', onBlur, true);
          g.window.removeEventListener('resize', onBlur);
          // 关闭即清空 ID，杜绝快速连续右键时新旧节点同 ID 冲突
          host.removeAttribute('id');
          menu.classList.remove('open');
          menu.classList.add('closing');
          if (replace || prefersReduced()) {
            try { host.remove(); } catch (_e) {}
          } else {
            setTimeout(() => {
              try { host.remove(); } catch (_e) {}
            }, 180);
          }
          if (!replace && selectedId === null && prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') {
            try {
              prevFocus.focus({ preventScroll: true });
            } catch (_e) {}
          }
          resolve(selectedId);
        };
        closeFallbackMenu = finish;

        const btnEls = [];
        const focusMenuItem = (idx) => {
          if (!btnEls.length) return;
          const next = ((idx % btnEls.length) + btnEls.length) % btnEls.length;
          try {
            btnEls[next].focus?.({ preventScroll: true });
          } catch (_e) {}
        };

        const onOutside = (ev) => {
          const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
          if (!path.includes(menu)) finish(null);
        };
        const onKeydown = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            finish(null);
            return;
          }
          if (!btnEls.length) return;
          const curIdx = btnEls.indexOf(root.activeElement);
          if (ev.key === 'ArrowDown' || (ev.key === 'Tab' && !ev.shiftKey)) {
            ev.preventDefault();
            ev.stopPropagation();
            focusMenuItem(curIdx < 0 ? 0 : curIdx + 1);
          } else if (ev.key === 'ArrowUp' || (ev.key === 'Tab' && ev.shiftKey)) {
            ev.preventDefault();
            ev.stopPropagation();
            focusMenuItem(curIdx < 0 ? btnEls.length - 1 : curIdx - 1);
          } else if (ev.key === 'Home') {
            ev.preventDefault();
            ev.stopPropagation();
            focusMenuItem(0);
          } else if (ev.key === 'End') {
            ev.preventDefault();
            ev.stopPropagation();
            focusMenuItem(btnEls.length - 1);
          }
        };
        const onBlur = () => finish(null);

        for (const it of items) {
          if (it.type === 'separator') {
            const sep = doc.createElement('div');
            sep.className = 'sep';
            menu.appendChild(sep);
            continue;
          }
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'item';
          btn.setAttribute('role', 'menuitem');
          btn.textContent = it.label || it.id;
          btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            finish(it.id);
          });
          btnEls.push(btn);
          menu.appendChild(btn);
        }

        root.appendChild(style);
        root.appendChild(menu);
        container.appendChild(host);

        const mr = typeof menu.getBoundingClientRect === 'function' ? menu.getBoundingClientRect() : null;
        const mw = Math.max(172, Math.ceil(menu.offsetWidth || (mr && mr.width > 0 ? mr.width : 196)));
        const mh = Math.max(40, Math.ceil(menu.offsetHeight || (mr && mr.height > 0 ? mr.height : 96)));
        const rawX = Number(x) || 12;
        const rawY = Number(y) || 12;
        const left = Math.max(8, Math.min(rawX, vw - mw - 8));
        const top = Math.max(8, Math.min(rawY, vh - mh - 8));
        const originX = rawX > left + mw * 0.5 ? 'right' : 'left';
        const originY = rawY > top + mh * 0.5 ? 'bottom' : 'top';
        menu.setAttribute('data-origin-y', originY);
        menu.style.transformOrigin = `${originY} ${originX}`;
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        menu.style.visibility = '';
        g.window?.__kupaRuntime?.motion?.flushLayout?.(menu);

        if (prefersReduced() || typeof g.requestAnimationFrame !== 'function') {
          menu.classList.add('open');
          focusMenuItem(0);
        } else {
          g.requestAnimationFrame(() => {
            if (!settled) {
              menu.classList.add('open');
              focusMenuItem(0);
            }
          });
        }

        g.window.addEventListener('pointerdown', onOutside, true);
        g.window.addEventListener('keydown', onKeydown, true);
        g.window.addEventListener('blur', onBlur);
        g.window.addEventListener('wheel', onBlur, true);
        g.window.addEventListener('scroll', onBlur, true);
        g.window.addEventListener('resize', onBlur);
      });
    }

    async function showNativeOrFallbackMenu(event, menuItems) {
      const translated =
        typeof g.__agTranslateContextMenuItems === 'function'
          ? g.__agTranslateContextMenuItems(menuItems)
          : menuItems;
      try {
        if (g.window.electronNative && typeof g.window.electronNative.showContextMenu === 'function') {
          return await g.window.electronNative.showContextMenu(translated);
        }
      } catch (_e) {
        // 降级到内置 Shadow DOM 菜单
      }
      return showFallbackShadowMenu(event.clientX, event.clientY, translated);
    }

    let activeRightClick = null;

    function scheduleRightClickExpiry(ctx) {
      setTimeout(() => {
        if (activeRightClick === ctx) {
          activeRightClick = null;
        }
      }, 60);
    }

    g.__agFileRevealWrapContextMenu = async function (items, invokeMenu) {
      if (!isFeatureEnabled()) {
        return invokeMenu(items);
      }
      const ctx = activeRightClick;
      if (!ctx || !ctx.fileUri) {
        return invokeMenu(items);
      }
      ctx.handledByApp = true;
      activeRightClick = null;

      if (!Array.isArray(items) || items.length === 0) {
        return invokeMenu(items);
      }

      const hasReveal = hasExistingRevealItem(items);
      const hasCopy = hasExistingCopyPathItem(items);
      if (hasReveal && hasCopy) {
        return invokeMenu(items);
      }

      const prepend = [];
      if (!hasReveal) prepend.push({ id: ITEM_REVEAL_ID, label: getRevealLabel(), type: 'normal' });
      if (!hasCopy) prepend.push({ id: ITEM_COPY_PATH_ID, label: '复制完整路径', type: 'normal' });
      prepend.push({ id: ITEM_SEP_ID, type: 'separator' });

      const augmented = [...prepend, ...items];
      const selectedId = await invokeMenu(augmented);
      if (handleMenuSelection(selectedId, ctx.fileUri)) {
        return null;
      }
      return selectedId;
    };

    // 若宿主暴露的 electronNative.showContextMenu 可配置/可写，则直接接入原生菜单扩展点合并「打开存放位置」与「复制完整路径」
    let showContextMenuWrapped = false;
    let wrappedElectronNative = null;
    let origShowContextMenu = null;
    let origShowContextMenuDesc = null;
    try {
      const en = g.window.electronNative;
      if (en && typeof en.showContextMenu === 'function') {
        if (en.__kupaShowContextMenuWrapped) {
          showContextMenuWrapped = true;
          wrappedElectronNative = en;
          origShowContextMenu = en.__kupaOrigShowContextMenu || null;
          origShowContextMenuDesc = en.__kupaOrigShowContextMenuDesc || null;
        } else {
          const rawOrig = en.showContextMenu;
          const origShow = rawOrig.bind(en);
          const desc = Object.getOwnPropertyDescriptor(en, 'showContextMenu');
          if (!desc || desc.writable || desc.configurable) {
            const wrappedShow = function (items, ...rest) {
              if (typeof g.__agFileRevealWrapContextMenu === 'function') {
                return g.__agFileRevealWrapContextMenu(items, (nextItems) => origShow(nextItems, ...rest));
              }
              return origShow(items, ...rest);
            };
            Object.defineProperty(en, 'showContextMenu', {
              value: wrappedShow,
              writable: true,
              configurable: true,
            });
            en.__kupaShowContextMenuWrapped = true;
            en.__kupaOrigShowContextMenu = rawOrig;
            en.__kupaOrigShowContextMenuDesc = desc || null;
            wrappedElectronNative = en;
            origShowContextMenu = rawOrig;
            origShowContextMenuDesc = desc || null;
            showContextMenuWrapped = true;
          }
        }
      }
    } catch (_e) {
      // contextBridge 冻结对象时直接在捕获阶段拦截文件链接右键，避免被宿主全局菜单吞掉
      showContextMenuWrapped = false;
    }

    const onContextMenuCapture = (event) => {
      if (!isFeatureEnabled()) {
        activeRightClick = null;
        return;
      }
      const fileUri = extractTargetFileUri(event);
      if (!fileUri) {
        activeRightClick = null;
        return;
      }
      // 当 electronNative 被 contextBridge 冻结无法合并宿主菜单时，直接在捕获阶段接管文件胶囊/链接右键，
      // 防止宿主全局 onContextMenu 先行 preventDefault() 导致菜单完全无法弹出。
      if (!showContextMenuWrapped) {
        activeRightClick = null;
        event.preventDefault();
        if (typeof event.stopImmediatePropagation === 'function') {
          event.stopImmediatePropagation();
        } else if (typeof event.stopPropagation === 'function') {
          event.stopPropagation();
        }
        const selectedText = getSelectedText();
        const menuItems = buildFileMenuItems(selectedText);
        void showNativeOrFallbackMenu(event, menuItems).then((selectedId) => {
          handleMenuSelection(selectedId, fileUri, selectedText);
        });
        return;
      }
      const ctx = { fileUri, handledByApp: false };
      activeRightClick = ctx;
      scheduleRightClickExpiry(ctx);
    };

    const onContextMenuBubble = async (event) => {
      if (!isFeatureEnabled()) return;
      const ctx = activeRightClick;
      if (!ctx || !ctx.fileUri || ctx.handledByApp || event.defaultPrevented) {
        return;
      }
      ctx.handledByApp = true;
      activeRightClick = null;
      event.preventDefault();
      event.stopPropagation();

      const selectedText = getSelectedText();
      const menuItems = buildFileMenuItems(selectedText);
      const selectedId = await showNativeOrFallbackMenu(event, menuItems);
      handleMenuSelection(selectedId, ctx.fileUri, selectedText);
    };

    g.window.addEventListener('contextmenu', onContextMenuCapture, true);
    g.window.addEventListener('contextmenu', onContextMenuBubble, false);

    g.__agFileRevealDestroy = function () {
      try {
        g.window.removeEventListener('contextmenu', onContextMenuCapture, true);
        g.window.removeEventListener('contextmenu', onContextMenuBubble, false);
      } catch (_e) {}
      if (typeof closeFallbackMenu === 'function') {
        try {
          closeFallbackMenu(null);
        } catch (_e) {}
      }
      try {
        const en = wrappedElectronNative || g.window?.electronNative;
        if (en && en.__kupaShowContextMenuWrapped) {
          const restoreFn = origShowContextMenu || en.__kupaOrigShowContextMenu;
          const restoreDesc = origShowContextMenuDesc || en.__kupaOrigShowContextMenuDesc;
          if (restoreDesc) {
            Object.defineProperty(en, 'showContextMenu', restoreDesc);
          } else {
            delete en.showContextMenu;
            if (typeof en.showContextMenu !== 'function' && typeof restoreFn === 'function') {
              Object.defineProperty(en, 'showContextMenu', {
                value: restoreFn,
                writable: true,
                configurable: true,
              });
            }
          }
          delete en.__kupaShowContextMenuWrapped;
          delete en.__kupaOrigShowContextMenu;
          delete en.__kupaOrigShowContextMenuDesc;
        }
      } catch (_e) {}
      wrappedElectronNative = null;
      origShowContextMenu = null;
      origShowContextMenuDesc = null;
      activeRightClick = null;
      try {
        delete g.__agFileRevealWrapContextMenu;
      } catch (_e) {
        g.__agFileRevealWrapContextMenu = undefined;
      }
      g.__agFileRevealPluginInstalled = false;
      g.__agFileRevealPluginVersion = '';
      try {
        delete g.__agFileRevealDestroy;
      } catch (_e) {
        g.__agFileRevealDestroy = undefined;
      }
    };
  } catch (_err) {}
})();
'__AG_FILE_REVEAL_PLUGIN_END__';

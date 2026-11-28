'__AG_FILE_REVEAL_PLUGIN_START__';
(() => {
  try {
    const g = globalThis;
    if (g.__agFileRevealPluginInstalled) return;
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

    const ITEM_REVEAL_ID = '__ag-file-reveal-in-explorer';
    const ITEM_COPY_PATH_ID = '__ag-file-reveal-copy-path';
    const ITEM_SEP_ID = '__ag-file-reveal-separator';
    const FALLBACK_MENU_HOST_ID = '__ag-file-reveal-menu-host';

    function isFeatureEnabled() {
      return !g.__kupaFeatures || g.__kupaFeatures.fileReveal !== false;
    }

    function resolveColorToSrgb(cssColor) {
      try {
        const str = String(cssColor || '').trim();
        if (!str) return null;
        // 优先用 1x1 Offscreen/DOM Canvas 借浏览器原生 CSS Color 4 管线转到 sRGB，兼容 display-p3 / oklch / lab / hsl
        const doc = g.document;
        if (doc && typeof doc.createElement === 'function') {
          const cv = doc.createElement('canvas');
          if (cv && typeof cv.getContext === 'function') {
            cv.width = 1;
            cv.height = 1;
            const ctx = cv.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = str;
              ctx.fillRect(0, 0, 1, 1);
              const px = ctx.getImageData(0, 0, 1, 1).data;
              if (px && px[3] > 0) {
                return [px[0] / 255, px[1] / 255, px[2] / 255];
              }
            }
          }
        }
        const rgbMatch = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
        if (rgbMatch) {
          return [Number(rgbMatch[1]) / 255, Number(rgbMatch[2]) / 255, Number(rgbMatch[3]) / 255];
        }
        const srgbColorMatch = str.match(/^color\(\s*(?:srgb|display-p3)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
        if (srgbColorMatch) {
          return [Number(srgbColorMatch[1]), Number(srgbColorMatch[2]), Number(srgbColorMatch[3])];
        }
        const oklchMatch = str.match(/^oklch\(\s*([\d.]+)(%?)/i);
        if (oklchMatch) {
          const l = oklchMatch[2] === '%' ? Number(oklchMatch[1]) / 100 : Number(oklchMatch[1]);
          return [l, l, l];
        }
      } catch (_e) {}
      return null;
    }

    function detectHostTheme() {
      try {
        const doc = g.document;
        const root = doc && doc.documentElement;
        const attrTheme = String(root?.dataset?.theme || root?.getAttribute?.('data-color-mode') || '').toLowerCase();
        if (attrTheme === 'dark' || attrTheme === 'light') return attrTheme;
        if (root?.classList?.contains('dark')) return 'dark';
        if (root?.classList?.contains('light')) return 'light';
        const probe = doc.createElement('span');
        probe.setAttribute('data-ag-localization-skip', 'true');
        probe.style.cssText = 'position:fixed;width:0;height:0;opacity:0;pointer-events:none;color:var(--background, #18181b);';
        (root || doc.body).appendChild(probe);
        const c = g.getComputedStyle(probe).color;
        probe.remove();
        const rgb = resolveColorToSrgb(c);
        if (rgb) {
          return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 0.5 ? 'dark' : 'light';
        }
        const scheme = root ? String(g.getComputedStyle(root).colorScheme || '').toLowerCase() : '';
        if (scheme.includes('light') && !scheme.includes('dark')) return 'light';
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
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'file:') return null;
        parsed.hash = '';
        parsed.search = '';
        return parsed.toString();
      } catch (_e) {
        return trimmed.split('#')[0].split('?')[0];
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
          return decodedPath.slice(1).replace(/\//g, '\\');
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

    function copyText(text) {
      if (!text || !g.document) return;
      try {
        if (g.navigator && g.navigator.clipboard && typeof g.navigator.clipboard.writeText === 'function') {
          void g.navigator.clipboard
            .writeText(text)
            .then(() => notifyUser('已复制完整路径', 'success'))
            .catch(() => {
              const ok = legacyTextareaCopy(text);
              notifyUser(ok ? '已复制完整路径' : '复制失败，请检查剪贴板权限', ok ? 'success' : 'error');
            });
          return;
        }
      } catch (_e) {}
      const ok = legacyTextareaCopy(text);
      notifyUser(ok ? '已复制完整路径' : '复制失败，请检查剪贴板权限', ok ? 'success' : 'error');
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
          await g.window.electronNative.revealInFilePicker(fileUri);
          return true;
        }
      } catch (_e) {
        // 降级到 Sidecar 原生文件定位桥接
      }
      try {
        if (g.window.__kupadeskDesktopBridge && typeof g.window.__kupadeskDesktopBridge.invoke === 'function') {
          const res = await g.window.__kupadeskDesktopBridge.invoke('file.reveal', { fileUri });
          if (res && res.ok !== false) return true;
          notifyUser(res?.error || '未能打开文件存放位置', 'error');
          return false;
        }
      } catch (_e) {}
      notifyUser('未能打开文件存放位置', 'error');
      return false;
    }

    function handleMenuSelection(selectedId, fileUri) {
      if (selectedId === ITEM_REVEAL_ID) {
        void revealFileUri(fileUri);
        return true;
      }
      if (selectedId === ITEM_COPY_PATH_ID) {
        copyText(fileUriToDisplayPath(fileUri));
        return true;
      }
      return false;
    }

    let closeFallbackMenu = null;
    function showFallbackShadowMenu(x, y, items) {
      return new Promise((resolve) => {
        if (typeof closeFallbackMenu === 'function') {
          closeFallbackMenu(null);
        }
        const doc = g.document;
        const container = doc.body || doc.documentElement;
        if (!container) {
          resolve(null);
          return;
        }

        const theme = detectHostTheme();
        const host = doc.createElement('div');
        host.id = FALLBACK_MENU_HOST_ID;
        host.dataset.theme = theme;
        host.setAttribute('data-ag-localization-skip', 'true');
        host.style.cssText = 'position:fixed;inset:0;z-index:2147483500;pointer-events:none;';
        const root = host.attachShadow({ mode: 'open' });
        const style = doc.createElement('style');
        style.textContent = `
          :host {
            --fr-bg: color-mix(in srgb, var(--card, #222327) 88%, transparent);
            --fr-fg: var(--foreground, #f4f4f5);
            --fr-border: rgba(255, 255, 255, 0.13);
            --fr-shadow: 0 12px 32px rgba(0, 0, 0, 0.42), 0 1px 4px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.06);
            --fr-hover: rgba(255, 255, 255, 0.09);
          }
          :host([data-theme="light"]) {
            --fr-bg: color-mix(in srgb, var(--card, #ffffff) 92%, transparent);
            --fr-fg: var(--foreground, #1d1f21);
            --fr-border: rgba(15, 23, 42, 0.10);
            --fr-shadow: 0 10px 28px rgba(0, 0, 0, 0.10), 0 1px 4px rgba(0, 0, 0, 0.06);
            --fr-hover: rgba(15, 23, 42, 0.06);
          }
          .menu {
            position: fixed;
            min-width: 172px;
            padding: 5px;
            border-radius: 10px;
            border: 1px solid var(--fr-border);
            background: var(--fr-bg);
            backdrop-filter: blur(14px);
            -webkit-backdrop-filter: blur(14px);
            color: var(--fr-fg);
            box-shadow: var(--fr-shadow);
            pointer-events: auto;
            font-family: var(--font-family, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif);
            font-size: 12px;
            transform-origin: top left;
            opacity: 0;
            transform: translate3d(0, -4px, 0) scale(0.97);
            transition: opacity 160ms cubic-bezier(0.22, 1, 0.36, 1), transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
          }
          .menu.open {
            opacity: 1;
            transform: translate3d(0, 0, 0) scale(1);
          }
          .menu.closing {
            pointer-events: none;
            opacity: 0;
            transform: scale(0.985);
            transition: opacity 120ms cubic-bezier(0.4, 0, 1, 1), transform 120ms cubic-bezier(0.4, 0, 1, 1);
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
            transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
          }
          .item:hover { background: var(--fr-hover); }
          .item:active { transform: scale(0.975); }
          .sep {
            height: 1px;
            margin: 4px 6px;
            background: var(--fr-border);
          }
          @media (prefers-reduced-motion: reduce) {
            .menu, .item { transition-duration: 0.01ms !important; }
          }
        `;
        const menu = doc.createElement('div');
        menu.className = 'menu';
        menu.setAttribute('role', 'menu');
        const vw = Math.max(300, g.window.innerWidth || 1024);
        const vh = Math.max(200, g.window.innerHeight || 768);
        const left = Math.max(8, Math.min(Number(x) || 12, vw - 196));
        const top = Math.max(8, Math.min(Number(y) || 12, vh - 96));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;

        let settled = false;
        const finish = (selectedId) => {
          if (settled) return;
          settled = true;
          closeFallbackMenu = null;
          g.window.removeEventListener('pointerdown', onOutside, true);
          g.window.removeEventListener('keydown', onKeydown, true);
          g.window.removeEventListener('blur', onBlur);
          menu.classList.remove('open');
          menu.classList.add('closing');
          setTimeout(() => {
            try {
              host.remove();
            } catch (_e) {}
          }, 130);
          resolve(selectedId);
        };
        closeFallbackMenu = finish;

        const onOutside = (ev) => {
          const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
          if (!path.includes(menu)) finish(null);
        };
        const onKeydown = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            finish(null);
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
          menu.appendChild(btn);
        }

        root.appendChild(style);
        root.appendChild(menu);
        container.appendChild(host);

        if (typeof g.requestAnimationFrame === 'function') {
          g.requestAnimationFrame(() => menu.classList.add('open'));
        } else {
          menu.classList.add('open');
        }

        g.window.addEventListener('pointerdown', onOutside, true);
        g.window.addEventListener('keydown', onKeydown, true);
        g.window.addEventListener('blur', onBlur);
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
      if (!hasReveal) prepend.push({ id: ITEM_REVEAL_ID, label: getRevealLabel() });
      if (!hasCopy) prepend.push({ id: ITEM_COPY_PATH_ID, label: '复制完整路径' });
      prepend.push({ id: ITEM_SEP_ID, type: 'separator' });

      const augmented = [...prepend, ...items];
      const selectedId = await invokeMenu(augmented);
      if (handleMenuSelection(selectedId, ctx.fileUri)) {
        return null;
      }
      return selectedId;
    };

    // 若宿主暴露的 electronNative.showContextMenu 可配置/可写，则直接接入原生菜单扩展点合并「打开存放位置」与「复制完整路径」
    try {
      const en = g.window.electronNative;
      if (en && typeof en.showContextMenu === 'function' && !en.__kupaShowContextMenuWrapped) {
        const origShow = en.showContextMenu.bind(en);
        const desc = Object.getOwnPropertyDescriptor(en, 'showContextMenu');
        if (!desc || desc.writable || desc.configurable) {
          const wrappedShow = function (items, ...rest) {
            return g.__agFileRevealWrapContextMenu(items, (nextItems) => origShow(nextItems, ...rest));
          };
          Object.defineProperty(en, 'showContextMenu', {
            value: wrappedShow,
            writable: true,
            configurable: true,
          });
          en.__kupaShowContextMenuWrapped = true;
        }
      }
    } catch (_e) {
      // contextBridge 冻结对象时静默降级至 contextmenu 事件捕获
    }

    g.window.addEventListener(
      'contextmenu',
      (event) => {
        if (!isFeatureEnabled()) {
          activeRightClick = null;
          return;
        }
        const fileUri = extractTargetFileUri(event);
        if (!fileUri) {
          activeRightClick = null;
          return;
        }
        const ctx = { fileUri, handledByApp: false };
        activeRightClick = ctx;
        scheduleRightClickExpiry(ctx);
      },
      true
    );

    g.window.addEventListener(
      'contextmenu',
      async (event) => {
        if (!isFeatureEnabled()) return;
        const ctx = activeRightClick;
        if (!ctx || !ctx.fileUri || ctx.handledByApp || event.defaultPrevented) {
          return;
        }
        ctx.handledByApp = true;
        activeRightClick = null;
        event.preventDefault();
        event.stopPropagation();

        const menuItems = [
          { id: ITEM_REVEAL_ID, label: getRevealLabel() },
          { id: ITEM_COPY_PATH_ID, label: '复制完整路径' },
        ];
        const selectedId = await showNativeOrFallbackMenu(event, menuItems);
        handleMenuSelection(selectedId, ctx.fileUri);
      },
      false
    );
  } catch (_err) {}
})();
'__AG_FILE_REVEAL_PLUGIN_END__';

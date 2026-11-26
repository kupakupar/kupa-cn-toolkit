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

        // Remote SSH windows expose no local revealInFilePicker handler; skip there.
        if (typeof process !== 'undefined' && Array.isArray(process.argv)) {
            if (process.argv.some((arg) => typeof arg === 'string' && arg.startsWith('--agy-backend=ssh'))) {
                return;
            }
        }

        g.__agFileRevealPluginInstalled = true;

        const ITEM_REVEAL_ID = '__ag-file-reveal-in-explorer';
        const ITEM_COPY_PATH_ID = '__ag-file-reveal-copy-path';
        const ITEM_SEP_ID = '__ag-file-reveal-separator';

        function getRevealLabel() {
            const ua = (g.navigator && typeof g.navigator.userAgent === 'string')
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
                // Strip line-range fragments (#L10-L20) and query strings before shell reveal.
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
                if (!host) return;
                const ta = doc.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.top = '0';
                ta.style.left = '0';
                ta.style.width = '1px';
                ta.style.height = '1px';
                ta.style.opacity = '0';
                host.appendChild(ta);
                try { ta.focus({ preventScroll: true }); } catch (_e) { ta.focus(); }
                ta.select();
                try { doc.execCommand('copy'); } catch (_e) {}
                ta.remove();
            } catch (_e) {}
        }

        function copyText(text) {
            if (!text || !g.document) return;
            try {
                if (g.navigator && g.navigator.clipboard && typeof g.navigator.clipboard.writeText === 'function') {
                    void g.navigator.clipboard.writeText(text).catch(() => {
                        legacyTextareaCopy(text);
                    });
                    return;
                }
            } catch (_e) {}
            legacyTextareaCopy(text);
        }

        function hasExistingRevealItem(items) {
            if (!Array.isArray(items)) return false;
            for (const item of items) {
                if (!item || typeof item !== 'object') continue;
                const label = typeof item.label === 'string' ? item.label.trim() : '';
                const id = typeof item.id === 'string' ? item.id.trim() : '';
                if (/^(?:Show in File Explorer|Show in Finder|Show in File Manager|Reveal in Finder|Reveal in File Explorer|在文件资源管理器中显示|在 Finder 中显示|在文件管理器中显示|打开存放位置|在 Finder 中打开存放位置|在文件管理器中打开存放位置)$/i.test(label)) {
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

        function revealFileUri(fileUri) {
            try {
                return electron_1.ipcRenderer.invoke('shell:reveal-in-file-picker', fileUri);
            } catch (_e) {
                return Promise.resolve();
            }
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

        let activeRightClick = null;

        function scheduleRightClickExpiry(ctx) {
            setTimeout(() => {
                if (activeRightClick === ctx) {
                    activeRightClick = null;
                }
            }, 50);
        }

        g.__agFileRevealWrapContextMenu = async function (items, invokeMenu) {
            const ctx = activeRightClick;
            if (!ctx || !ctx.fileUri) {
                return invokeMenu(items);
            }
            ctx.handledByApp = true;
            activeRightClick = null;

            if (!Array.isArray(items) || items.length === 0 || hasExistingRevealItem(items)) {
                return invokeMenu(items);
            }

            const augmented = [
                { id: ITEM_REVEAL_ID, label: getRevealLabel() },
                { id: ITEM_COPY_PATH_ID, label: '复制完整路径' },
                { id: ITEM_SEP_ID, type: 'separator' },
                ...items
            ];
            const selectedId = await invokeMenu(augmented);
            if (handleMenuSelection(selectedId, ctx.fileUri)) {
                return null;
            }
            return selectedId;
        };

        g.window.addEventListener('contextmenu', (event) => {
            const fileUri = extractTargetFileUri(event);
            if (!fileUri) {
                activeRightClick = null;
                return;
            }
            const ctx = { fileUri, handledByApp: false };
            activeRightClick = ctx;
            scheduleRightClickExpiry(ctx);
        }, true);

        g.window.addEventListener('contextmenu', async (event) => {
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
                { id: ITEM_COPY_PATH_ID, label: '复制完整路径' }
            ];
            const translated = typeof g.__agTranslateContextMenuItems === 'function'
                ? g.__agTranslateContextMenuItems(menuItems)
                : menuItems;
            const selectedId = await electron_1.ipcRenderer.invoke('window:show-context-menu', translated);
            handleMenuSelection(selectedId, ctx.fileUri);
        }, false);
    } catch (_err) {}
})();
'__AG_FILE_REVEAL_PLUGIN_END__';

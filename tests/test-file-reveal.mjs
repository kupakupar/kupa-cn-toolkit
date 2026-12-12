import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SCRIPT = readFileSync((__H_ROOT + '/lib/cdp-file-reveal.js'), 'utf8');

function createMockEnv({ frozenElectron = true, revealNativeFail = false, selectedText = '' } = {}) {
  const listeners = { capture: [], bubble: [] };
  const menuCalls = [];
  const revealNativeCalls = [];
  const bridgeCalls = [];
  const copiedTexts = [];
  const toasts = [];
  let nextMenuChoice = null;

  const electronNative = {
    async showContextMenu(items) {
      menuCalls.push(items);
      return nextMenuChoice;
    },
    async revealInFilePicker(uri) {
      revealNativeCalls.push(uri);
      if (revealNativeFail) throw new Error('native failed');
      return true;
    },
  };
  if (frozenElectron) {
    Object.freeze(electronNative);
  }

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    electronNative,
    __kupaFeatures: { fileReveal: true },
    __kupadeskShowToast: (msg, variant) => toasts.push({ msg, variant }),
    __kupadeskDesktopBridge: {
      async invoke(action, payload) {
        bridgeCalls.push({ action, payload });
        return { ok: true, data: { ok: true } };
      },
    },
    getSelection: () => ({ toString: () => selectedText }),
    addEventListener(type, fn, capture) {
      if (type !== 'contextmenu') return;
      (capture ? listeners.capture : listeners.bubble).push(fn);
    },
    removeEventListener(type, fn, capture) {
      if (type !== 'contextmenu') return;
      const arr = capture ? listeners.capture : listeners.bubble;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  win.top = win;
  win.self = win;

  const sandbox = {
    window: win,
    document: {
      getElementById: () => null,
      documentElement: { dataset: { theme: 'dark' }, classList: { contains: () => false } },
      body: {},
    },
    location: { protocol: 'https:', href: 'https://127.0.0.1:3396/c/test' },
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      clipboard: {
        async writeText(txt) {
          copiedTexts.push(txt);
        },
      },
    },
    URL,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SCRIPT, sandbox);

  function dispatchContextMenu(pathNodes, { hostWouldPrevent = true } = {}) {
    let defaultPrevented = false;
    let stoppedImmediate = false;
    let hostCalled = false;
    const ev = {
      clientX: 300,
      clientY: 400,
      target: pathNodes[0],
      composedPath: () => pathNodes,
      get defaultPrevented() { return defaultPrevented; },
      preventDefault() { defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() { stoppedImmediate = true; },
    };
    for (const fn of [...listeners.capture]) {
      fn(ev);
      if (stoppedImmediate) break;
    }
    if (!stoppedImmediate && hostWouldPrevent) {
      hostCalled = true;
      ev.preventDefault();
    }
    if (!stoppedImmediate) {
      for (const fn of [...listeners.bubble]) {
        fn(ev);
      }
    }
    return { defaultPrevented, stoppedImmediate, hostCalled };
  }

  return {
    sandbox,
    win,
    listeners,
    menuCalls,
    revealNativeCalls,
    bridgeCalls,
    copiedTexts,
    toasts,
    setNextChoice: (id) => { nextMenuChoice = id; },
    dispatchContextMenu,
  };
}

function makeFileBtn(uri) {
  return {
    nodeType: 1,
    tagName: 'BUTTON',
    getAttribute: (k) => (k === 'data-uri' ? uri : null),
  };
}

// Test 1: Frozen contextBridge electronNative + encoded file:///c%3A/ + reveal
{
  const env = createMockEnv({ frozenElectron: true });
  env.setNextChoice('__ag-file-reveal-in-explorer');
  const span = { nodeType: 1, tagName: 'SPAN', getAttribute: () => null };
  const btn = makeFileBtn('file:///c%3A/Users/kupakupa/.gemini/config/plugins/prompt-injector/plugin.json#L4');
  const res = env.dispatchContextMenu([span, btn], { hostWouldPrevent: true });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(res.defaultPrevented, true, '应在捕获阶段阻止默认行为');
  assert.equal(res.stoppedImmediate, true, '应在捕获阶段阻断宿主全局右键菜单');
  assert.equal(res.hostCalled, false, '宿主全局右键不应抢占文件胶囊右键');
  assert.equal(env.menuCalls.length, 1);
  assert.deepEqual(
    Array.from(env.menuCalls[0], (it) => ({ id: it.id, label: it.label, type: it.type })),
    [
      { id: '__ag-file-reveal-in-explorer', label: '打开存放位置', type: 'normal' },
      { id: '__ag-file-reveal-copy-path', label: '复制完整路径', type: 'normal' },
    ]
  );
  assert.equal(
    env.revealNativeCalls[0],
    'file:///c:/Users/kupakupa/.gemini/config/plugins/prompt-injector/plugin.json',
    '应对 file:///c%3A/ 进行盘符规范化并去除 #L4'
  );
  console.log('Test 1 (冻结 contextBridge 捕获拦截 + 盘符解码 + 打开存放位置) PASSED');
}

// Test 2: Native reveal failure falls back to Sidecar file.reveal bridge
{
  const env = createMockEnv({ frozenElectron: true, revealNativeFail: true });
  env.setNextChoice('__ag-file-reveal-in-explorer');
  const btn = makeFileBtn('file:///c%3A/Users/kupakupa/test.txt');
  env.dispatchContextMenu([btn]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.revealNativeCalls.length, 1);
  assert.equal(env.bridgeCalls.length, 1);
  assert.equal(env.bridgeCalls[0].action, 'file.reveal');
  assert.equal(env.bridgeCalls[0].payload.fileUri, 'file:///c:/Users/kupakupa/test.txt');
  console.log('Test 2 (原生定位失败平滑降级到 Sidecar file.reveal) PASSED');
}

// Test 3: Copy full path formats Windows drive uppercase + optional selection item
{
  const env = createMockEnv({ frozenElectron: true, selectedText: 'plugin.json' });
  env.setNextChoice('__ag-file-reveal-copy-path');
  const btn = makeFileBtn('file:///c%3A/Users/kupakupa/demo/plugin.json');
  env.dispatchContextMenu([btn]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.menuCalls[0].length, 4, '存在选中文本时应附带分隔线与复制选中文本');
  assert.equal(env.copiedTexts[0], 'C:\\Users\\kupakupa\\demo\\plugin.json');

  env.setNextChoice('__ag-file-reveal-copy-selection');
  env.dispatchContextMenu([btn]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.copiedTexts[1], 'plugin.json');
  console.log('Test 3 (复制完整路径规范化盘符大写 + 选中文本菜单项) PASSED');
}

// Test 4: Non-file target & feature-disabled pass through to host cleanly
{
  const env = createMockEnv({ frozenElectron: true });
  const plainDiv = { nodeType: 1, tagName: 'DIV', getAttribute: () => null };
  const r1 = env.dispatchContextMenu([plainDiv], { hostWouldPrevent: true });
  assert.equal(r1.hostCalled, true, '普通元素右键应完全交给宿主处理');
  assert.equal(env.menuCalls.length, 0);

  env.win.__kupaFeatures.fileReveal = false;
  const btn = makeFileBtn('file:///c%3A/Users/kupakupa/a.txt');
  const r2 = env.dispatchContextMenu([btn], { hostWouldPrevent: true });
  assert.equal(r2.hostCalled, true, '关闭功能开关后不应拦截右键');
  assert.equal(env.menuCalls.length, 0);
  console.log('Test 4 (非文件元素与关闭开关透明放行) PASSED');
}

// Test 5: Clean destroy & zero duplicate listeners on re-inject
{
  const env = createMockEnv({ frozenElectron: true });
  assert.equal(env.listeners.capture.length, 1);
  assert.equal(typeof env.sandbox.__agFileRevealDestroy, 'function');
  env.sandbox.__agFileRevealDestroy();
  assert.equal(env.listeners.capture.length, 0);
  assert.equal(env.listeners.bubble.length, 0);
  assert.equal(env.sandbox.__agFileRevealPluginInstalled, false);

  vm.runInNewContext(SCRIPT, env.sandbox);
  assert.equal(env.listeners.capture.length, 1);
  console.log('Test 5 (__agFileRevealDestroy 零残留热卸载与重注入) PASSED');
}

// Test 6: Writable electronNative.showContextMenu proxy is cleanly restored on destroy
{
  const env = createMockEnv({ frozenElectron: false });
  const wrappedFn = env.win.electronNative.showContextMenu;
  assert.equal(env.win.electronNative.__kupaShowContextMenuWrapped, true, '可写 electronNative 应安装合并包装器');
  const origFn = env.win.electronNative.__kupaOrigShowContextMenu;
  assert.equal(typeof origFn, 'function');
  assert.notEqual(wrappedFn, origFn);

  // 右键命中文件链接后宿主阻止默认行为并调用 showContextMenu，应自动合并「打开存放位置」与「复制完整路径」
  env.setNextChoice('__ag-file-reveal-copy-path');
  const btn = makeFileBtn('file:///c%3A/Users/kupakupa/demo/a.js');
  env.dispatchContextMenu([btn], { hostWouldPrevent: true });
  await env.win.electronNative.showContextMenu([{ id: 'copy', label: 'Copy', type: 'normal' }]);
  assert.equal(env.menuCalls.length, 1);
  assert.equal(env.menuCalls[0][0].id, '__ag-file-reveal-in-explorer');
  assert.equal(env.menuCalls[0][1].id, '__ag-file-reveal-copy-path');
  assert.equal(env.copiedTexts[0], 'C:\\Users\\kupakupa\\demo\\a.js');

  // 热卸载必须完整还原原始 showContextMenu 引用并清理全局残留钩子
  env.sandbox.__agFileRevealDestroy();
  assert.equal(env.win.electronNative.showContextMenu, origFn, '卸载后必须严格还原原始 showContextMenu 函数引用');
  assert.equal(env.win.electronNative.__kupaShowContextMenuWrapped, undefined);
  assert.equal(env.win.electronNative.__kupaOrigShowContextMenu, undefined);
  assert.equal(env.sandbox.__agFileRevealWrapContextMenu, undefined);
  assert.equal(env.sandbox.__agFileRevealDestroy, undefined);

  // 再次重注入并卸载依然能干净工作和还原
  vm.runInNewContext(SCRIPT, env.sandbox);
  assert.equal(env.win.electronNative.__kupaShowContextMenuWrapped, true);
  assert.notEqual(env.win.electronNative.showContextMenu, origFn);
  env.sandbox.__agFileRevealDestroy();
  assert.equal(env.win.electronNative.showContextMenu, origFn);
  console.log('Test 6 (可写 electronNative.showContextMenu 代理卸载严格还原无闭包残留) PASSED');
}

// Test 7 (v2.7.1 回归): 兼容 Windows 双斜杠盘符 URI (file://c%3A/... 与 file://C:/...) 且不误伤 UNC 网络路径
{
  const env = createMockEnv({ frozenElectron: true });
  env.setNextChoice('__ag-file-reveal-copy-path');
  const btn = makeFileBtn('file://c%3A/Users/kupakupa/demo/two-slash.txt#L12');
  env.dispatchContextMenu([btn], { hostWouldPrevent: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.copiedTexts[0], 'C:\\Users\\kupakupa\\demo\\two-slash.txt', '双斜杠编码盘符 file://c%3A/ 应规范化为本地盘符路径');

  env.setNextChoice('__ag-file-reveal-in-explorer');
  env.dispatchContextMenu([btn], { hostWouldPrevent: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.revealNativeCalls[0], 'file:///c:/Users/kupakupa/demo/two-slash.txt', '双斜杠编码盘符应规范化为标准 file:///c:/ URI');

  if (process.platform === 'win32') {
    const pathMod = await import('node:path');
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const { revealFileInExplorer } = req(pathMod.join(__H_ROOT, 'lib', 'cdp-launcher.cjs'));
    const pluginJsonAbs = pathMod.join(__H_ROOT, 'plugin.json');
    const drive = pluginJsonAbs[0].toLowerCase();
    const rest = pluginJsonAbs.slice(2).replace(/\\/g, '/');
    const twoSlashEncoded = `file://${drive}%3A${rest}`;
    let spawnedArgs = null;
    const res = revealFileInExplorer(twoSlashEncoded, {
      spawnFn: (_cmd, args) => {
        spawnedArgs = args;
        return { unref() {} };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(pathMod.resolve(res.path).toLowerCase(), pathMod.resolve(pluginJsonAbs).toLowerCase());
    assert.ok(Array.isArray(spawnedArgs) && spawnedArgs[0].toLowerCase().includes('plugin.json'));

    assert.throws(
      () => revealFileInExplorer('file://nonexistent-unc-host/share/demo.txt', { spawnFn: () => ({ unref() {} }) }),
      /\\\\nonexistent-unc-host\\share\\demo\.txt/i,
      'UNC 网络共享路径不应被双斜杠盘符正则误改'
    );
  }
  console.log('Test 7 (v2.7.1 双斜杠 Windows 盘符 URI 前后端统一规范化与 UNC 保护回归) PASSED');
}

console.log('ALL FILE REVEAL TESTS PASSED');

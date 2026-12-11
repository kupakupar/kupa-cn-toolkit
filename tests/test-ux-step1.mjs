import { PLUGIN_ROOT as __H_ROOT } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_ROOT = __H_ROOT;
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const require = createRequire(import.meta.url);

const TEST_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-ux-step1-data-'));
process.env.PROMPT_INJECTOR_DATA_DIR = TEST_DATA_ROOT;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  } catch {}
});

const { createSyncEngine, detectCloudSyncDirHints } = await import(`file:///${PLUGIN_ROOT}/lib/sync-engine.mjs`);
const { createSyncCoordinator } = await import(`file:///${PLUGIN_ROOT}/sidecars/prompt_panel/sync-coordinator.mjs`);
const { createSidecarController } = await import(`file:///${PLUGIN_ROOT}/sidecars/prompt_panel/controller.mjs`);
const { createTitleCoordinator } = await import(`file:///${PLUGIN_ROOT}/sidecars/prompt_panel/title-coordinator.mjs`);
const { cancelLocalMtDownload } = require(path.join(PLUGIN_ROOT, 'lib/local-mt.cjs'));
const llmTranslation = require(path.join(PLUGIN_ROOT, 'lib/llm-translation.cjs'));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1. 后端取消接口、目录只读探测与异步更新状态路由验证
// ---------------------------------------------------------------------------
await test('后端只读目录探测（probeLocalDir / detectCloudSyncDirHints）不破坏同步状态并校验可写性', async () => {
  const probeDir = path.join(TEST_DATA_ROOT, 'cloud-probe-test');
  fs.mkdirSync(probeDir, { recursive: true });
  const engine = createSyncEngine({ dataDir: path.join(TEST_DATA_ROOT, 'sync-state') });

  const res = await engine.probeLocalDir(probeDir);
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'local');
  assert.equal(res.revision, 0);
  assert.equal(engine.getStatus().localDir, '', '只读探测目录不得覆盖或修改现有同步配置');

  await assert.rejects(() => engine.probeLocalDir(''), /请先填写云盘同步目录路径/);

  const hints = detectCloudSyncDirHints();
  assert.ok(Array.isArray(hints), 'detectCloudSyncDirHints 应返回数组');
  for (const h of hints) {
    assert.ok(typeof h.label === 'string' && h.label.length > 0);
    assert.ok(typeof h.path === 'string' && h.path.length > 0);
  }
});

await test('后端取消接口（小模型下载、标题翻译、GDrive 授权）与控制器路由安全幂等', async () => {
  const mtCancel = cancelLocalMtDownload();
  assert.equal(mtCancel.canceled, false);
  assert.equal(mtCancel.downloading, false);

  const engine = createSyncEngine({ dataDir: path.join(TEST_DATA_ROOT, 'sync-state-2') });
  const gCancel = engine.cancelGdriveLogin();
  assert.equal(gCancel.canceled, false);

  const titleCoord = createTitleCoordinator({
    cnCore: { readState: () => ({}), updateSettings: () => ({}) },
    cdpInjector: null,
    getState: () => ({}),
  });
  const tCancel = titleCoord.cancelHistoryTitleTranslateJob();
  assert.equal(tCancel.ok, true);
  assert.equal(tCancel.canceling, false);

  const syncCoordinator = createSyncCoordinator({ dataDir: path.join(TEST_DATA_ROOT, 'sync-coord') });
  const fakeSelfUpdater = {
    getSnapshot: () => ({ hasUpdate: true, latestVersion: '9.9.9', currentVersion: '2.6.0' }),
    applyUpdate: async () => {
      await sleep(35);
      return { ok: true, installedVersion: '9.9.9', pendingRestart: true };
    },
  };
  const ctrl = createSidecarController({
    pluginRoot: PLUGIN_ROOT,
    llmTranslation,
    syncCoordinator,
    titleCoordinator: titleCoord,
    selfUpdater: fakeSelfUpdater,
  });
  const relStatus = await ctrl.handlePanelAction('release.apply', { op: 'status', jobId: 'non-existent-job' });
  assert.equal(relStatus.job, null, '未知更新任务应返回 job: null 而不崩溃');

  const startedRel = await ctrl.handlePanelAction('release.apply', { async: true });
  assert.equal(startedRel.async, true);
  assert.ok(startedRel.job?.id, '异步更新应返回 job.id');
  await sleep(70);
  const finishedRel = await ctrl.handlePanelAction('release.apply', { op: 'status', jobId: startedRel.job.id });
  assert.equal(finishedRel.job?.status, 'done', '轮询更新任务应收敛至 done');
  assert.equal(finishedRel.job?.result?.installedVersion, '9.9.9');

  const localCancel = await ctrl.handlePanelAction('translate.local', { op: 'cancel' });
  assert.equal(localCancel.downloading, false);
  assert.equal(localCancel.canceled, false);

  const dirHints = await ctrl.handlePanelAction('sync.action', { op: 'detectDirs' });
  assert.equal(dirHints.syncResult.ok, true);
  assert.ok(Array.isArray(dirHints.syncResult.dirs));

  const probeDir = path.join(TEST_DATA_ROOT, 'ctrl-probe');
  fs.mkdirSync(probeDir, { recursive: true });
  const probed = await ctrl.handlePanelAction('sync.action', { op: 'probeLocalDir', localDir: probeDir });
  assert.equal(probed.syncResult.ok, true);
  assert.equal(probed.syncResult.probeResult.ok, true);
  assert.equal(probed.syncResult.probeResult.revision, 0);
});

// ---------------------------------------------------------------------------
// 2. 真实无头 Chromium E2E：主面板与 6 个桌面组件交互契约实测
// ---------------------------------------------------------------------------
async function withHeadlessEdge(fn) {
  assert.ok(fs.existsSync(EDGE_PATH), `未找到 Edge 浏览器: ${EDGE_PATH}`);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-ux-edge-'));
  const proc = spawn(
    EDGE_PATH,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,820',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let ws = null;
  try {
    let port = 0;
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(portFile)) {
        port = Number(fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0]);
        if (port > 0) break;
      }
      await sleep(100);
    }
    assert.ok(port > 0, 'Edge CDP 启动失败');

    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    assert.ok(pageTarget, '未找到 CDP 页面目标');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let msgId = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(`Browser exception: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      }
      return r.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });

    await fn({ send, evalJs });
  } finally {
    try { ws?.close(); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    await sleep(120);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

await test('真实 Chromium：主面板加载失败重试恢复、预览不误写配置、副机推送防误触与 Esc 分层收起', async () => {
  const panelHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
  const panelCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
  const panelJs = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');

  const bodyMatch = panelHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  assert.ok(bodyMatch, 'index.html 应包含 body');

  await withHeadlessEdge(async ({ send, evalJs }) => {
    const docHtml = `<!DOCTYPE html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><style>${panelCss}</style></head><body>${bodyMatch[1]}</body></html>`;
    const frameTree = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', { frameId: frameTree.frameTree.frame.id, html: docHtml });
    await evalJs(panelJs);

    const res = await evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const calls = [];
      let stateAttempts = 0;

      const sampleState = {
        pluginVersion: '2.6.0',
        installedVersion: '2.39.0',
        dictVersion: '2.39.0',
        cdp: { active: true, port: 4829, windowCount: 1, shortcutReady: true },
        cn: {
          enabled: true,
          autoTitle: true,
          autoTranslateThought: true,
          translateEngine: 'google',
          titleTranslateEngine: 'google',
          forceZhRule: true,
          contextMonitor: true,
          quotaBadge: true,
          processFold: true,
          promptPresets: true,
          promptPredict: false,
          fileReveal: true,
          topbarWidget: false,
          customApi: { url: '', model: '', hasKey: false },
        },
        localMt: { ready: false, downloading: false, progress: null },
        sync: {
          enabled: true,
          configured: true,
          backend: 'gdrive',
          role: 'secondary',
          localDir: '',
          gdrive: { authorized: true, clientId: 'test-client', hasClientSecret: false },
          hasPassphrase: true,
          lastSyncAt: Date.now(),
          lastRev: 41,
          status: 'idle',
        },
        release: { hasUpdate: false, pendingRestart: false, latestVersion: '2.6.0' },
        conversations: [{ id: 'c1', title: '测试对话一' }],
      };

      const invoke = async (action, payload) => {
        calls.push({ action, payload });
        if (action === 'state') {
          stateAttempts++;
          if (stateAttempts === 1) throw new Error('CDP 桥接请求超时');
          return sampleState;
        }
        if (action === 'translate.local') return { ok: true, ready: false, downloading: false };
        if (action === 'sync.action' && payload?.op === 'detectDirs') return { syncResult: { ok: true, dirs: [] } };
        if (action === 'sync.action' && payload?.op === 'status') return { sync: sampleState.sync, syncResult: { ok: true } };
        if (action === 'sync.action' && payload?.op === 'snapshots') return { syncResult: { ok: true, snapshots: [] } };
        return { ok: true };
      };

      const ctrl = window.__kupadeskMountPanel({
        root: document,
        themeEl: document.documentElement,
        scrollEl: document.scrollingElement,
        embedded: true,
        initialTheme: 'dark',
        invoke,
      });

      await sleep(160);
      const retryBtn = document.getElementById('loading-retry-btn');
      const loadingDesc = document.getElementById('loading-desc')?.textContent || '';
      const firstFailedAndShowsRetry = Boolean(retryBtn && !retryBtn.classList.contains('hidden'));
      const errorDejargoned = !/CDP|Sidecar|AbortError/i.test(loadingDesc);

      // 点击重试恢复加载
      retryBtn.click();
      await sleep(180);
      const appVisibleAfterRetry = !document.getElementById('app').classList.contains('hidden');

      // 切到「功能」展开翻译抽屉，点「离线模型」（未就绪）仅预览，不发 cn.settings
      document.getElementById('cn-translate-config-toggle').click();
      await sleep(40);
      const callsBeforePreview = calls.length;
      document.getElementById('cn-eng-btn-local').click();
      await sleep(80);
      const emittedSettingsOnUnreadyLocal = calls.slice(callsBeforePreview).some((c) => c.action === 'cn.settings');

      // 切到「维护」验证副机默认主按钮在「立即拉取」，点「立即推送」弹出二次确认而非直接推送
      document.getElementById('tab-btn-maint').click();
      await sleep(60);
      const pullIsPrimary = document.getElementById('sync-pull-btn').classList.contains('primary-btn');
      const pushIsPrimary = document.getElementById('sync-push-btn').classList.contains('primary-btn');

      // 切换同步后端预览「本地云盘目录」不发 configure
      const callsBeforeSyncPreview = calls.length;
      document.getElementById('sync-backend-local-btn').click();
      await sleep(80);
      const emittedConfigureOnBackendPreview = calls.slice(callsBeforeSyncPreview).some((c) => c.action === 'sync.action' && c.payload?.op === 'configure');

      // 切回 gdrive 视图并点击「立即推送」验证 350ms 延迟解锁内联确认
      document.getElementById('sync-backend-gdrive-btn').click();
      await sleep(40);
      const callsBeforePushClick = calls.length;
      document.getElementById('sync-push-btn').click();
      await sleep(40);
      const confirmWrap = document.getElementById('sync-danger-confirm-wrap');
      const confirmOkBtn = document.getElementById('sync-danger-confirm-btn');
      const confirmVisible = Boolean(confirmWrap && confirmWrap.classList.contains('open'));
      const armedDisabledImmediately = Boolean(confirmOkBtn && confirmOkBtn.disabled);
      const pushedImmediately = calls.slice(callsBeforePushClick).some((c) => c.action === 'sync.action' && c.payload?.op === 'push');

      await sleep(380);
      const armedEnabledAfterCooldown = Boolean(confirmOkBtn && !confirmOkBtn.disabled);

      // Esc 优先关闭内联确认条
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(40);
      const confirmClosedByEsc = Boolean(confirmWrap && !confirmWrap.classList.contains('open'));

      ctrl.destroy();
      return {
        firstFailedAndShowsRetry,
        errorDejargoned,
        appVisibleAfterRetry,
        emittedSettingsOnUnreadyLocal,
        pullIsPrimary,
        pushIsPrimary,
        emittedConfigureOnBackendPreview,
        confirmVisible,
        armedDisabledImmediately,
        pushedImmediately,
        armedEnabledAfterCooldown,
        confirmClosedByEsc,
      };
    })()`);

    assert.equal(res.firstFailedAndShowsRetry, true, '首载失败应展示可点击的「重试连接」按钮');
    assert.equal(res.errorDejargoned, true, '加载失败文案不应暴露 CDP/Sidecar/AbortError 等技术黑话');
    assert.equal(res.appVisibleAfterRetry, true, '点击重试后应成功恢复进入主界面');
    assert.equal(res.emittedSettingsOnUnreadyLocal, false, '切换到未就绪的离线小模型仅预览，绝不静默提交 cn.settings');
    assert.equal(res.pullIsPrimary, true, '副机角色应将主强调样式切至「立即拉取」');
    assert.equal(res.pushIsPrimary, false, '副机角色「立即推送」不应作为主按钮');
    assert.equal(res.emittedConfigureOnBackendPreview, false, '切换同步后端预览绝不立即触发 configure 覆盖本地同步配置');
    assert.equal(res.confirmVisible, true, '副机点击立即推送必须先弹出内联二次确认');
    assert.equal(res.pushedImmediately, false, '二次确认前绝不能发出 push 请求');
    assert.equal(res.armedDisabledImmediately, true, '危险确认按钮在 350ms 冷却期内应保持禁用防连点误触');
    assert.equal(res.armedEnabledAfterCooldown, true, '350ms 冷却结束后确认按钮应正常可点击');
    assert.equal(res.confirmClosedByEsc, true, '按 Esc 应先收起危险确认条');
  });
});

await test('真实 Chromium：弹窗互斥（悬停不抢点击）、预设草稿防丢与 6 秒撤销、右键防裁切、预知 IME 冷却、上下文断连保快照', async () => {
  const runtimeSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-runtime-core.js'), 'utf8');
  const widgetSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'desktop/renderer-widget.js'), 'utf8');
  const presetsSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-prompt-presets.js'), 'utf8');
  const quotaSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-quota-badge.js'), 'utf8');
  const revealSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-file-reveal.js'), 'utf8');
  const predictSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/cdp-prompt-predict.js'), 'utf8');
  const { RENDERER_INJECT_SOURCE: ctxSrc } = require(path.join(PLUGIN_ROOT, 'vendor/antigravity-desktop-cn/context_monitor.js'));

  await withHeadlessEdge(async ({ send, evalJs }) => {
    const hostHtml = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head><meta charset="utf-8"><style>
  body { margin:0; height:100vh; display:flex; flex-direction:column; justify-content:flex-end; background:#16171a; color:#f4f4f5; padding:24px; box-sizing:border-box; }
  .conv { display:flex; flex-direction:column; gap:12px; }
  .composer-box { width:620px; padding:12px; border:1px solid rgba(255,255,255,0.12); border-radius:12px; background:#1f2024; }
  .editor-wrap { position:relative; }
  .editor { min-height:36px; outline:none; white-space:pre-wrap; }
  .footer { display:flex; align-items:center; justify-content:space-between; margin-top:8px; }
  .footer-left, .footer-right { display:flex; align-items:center; gap:6px; }
  .btn { height:24px; padding:0 8px; }
</style></head>
<body>
  <a id="test-file-link" href="file:///E:/Gemini/kupa-cn-toolkit/README.md">README.md</a>
  <div class="conv" data-testid="conversation-view" data-cascade-id="11111111-2222-3333-4444-555555555555">
    <div data-testid="user-message-content">帮我检查一下登录流程</div>
    <div data-testid="agent-response">
      <h6>已完成</h6>
      <div data-step-list="true"><div data-testid="planner-response-text">已完成登录流程检查，没有发现阻塞问题。</div></div>
    </div>
    <fieldset></fieldset>
    <div class="composer-box" data-testid="agent-input-box">
      <div class="editor-wrap">
        <textarea id="mock-ta" class="editor" placeholder="Ask anything..."></textarea>
      </div>
      <div class="footer agy-composer-footer">
        <div class="footer-left">
          <button type="button" class="btn" data-testid="model-selector-trigger">Gemini 3 Pro</button>
        </div>
        <div class="footer-right">
          <button type="button" class="btn" data-testid="permissions-selector-trigger">自动</button>
        </div>
      </div>
    </div>
  </div>
</body></html>`;

    const frameTree = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', { frameId: frameTree.frameTree.frame.id, html: hostHtml });

    // 注入真实内存后端桥接（无 mock 业务逻辑，模拟真实 presets CRUD + quota + ctx + predict 响应）
    await evalJs(`(() => {
      window.__kupaFeatures = {
        promptPresets: true,
        quotaBadge: true,
        fileReveal: true,
        promptPredict: true,
        topbarWidget: false,
      };
      let nextId = 10;
      let presets = [
        { id: 'p1', name: '第一条预设', content: '内容一', pinned: false, sortOrder: 0, updatedAt: 1 },
        { id: 'p2', name: '第二条预设', content: '内容二', pinned: false, sortOrder: 1, updatedAt: 2 },
        { id: 'p3', name: '第三条预设', content: '内容三', pinned: false, sortOrder: 2, updatedAt: 3 },
      ];
      window.__testCtxMode = 'ready';
      window.__agCtxBridge = {
        async getMetrics(conversationId) {
          if (window.__testCtxMode === 'offline') {
            return { status: 'offline', running: false, conversationId, context: null, cache: null, speed: null, breakdown: null };
          }
          return {
            status: 'ready',
            running: false,
            conversationId,
            context: { usedTokens: 45000, maxTokens: 100000, remainingTokens: 55000, usedFraction: 0.45, model: 'Gemini 3 Pro' },
            cache: { latest: { hitRate: 0.9, cachedTokens: 9000, promptTokens: 10000 }, session: { hitRate: 0.85, cachedTokens: 30000, promptTokens: 35000, requests: 4 } },
            speed: null,
            breakdown: null,
          };
        },
      };
      window.__kupadeskDesktopBridge = {
        async invoke(action, payload = {}) {
          if (action === 'promptPresets.list') return { ok: true, data: { presets: presets.slice() } };
          if (action === 'promptPresets.save') {
            const id = payload.id || ('p' + (nextId++));
            const idx = presets.findIndex((p) => p.id === id);
            const item = { id, name: payload.name, content: payload.content, pinned: Boolean(payload.pinned), sortOrder: idx >= 0 ? idx : presets.length, updatedAt: Date.now() };
            if (idx >= 0) presets[idx] = item;
            else presets.push(item);
            return { ok: true, data: { preset: item, presets: presets.slice() } };
          }
          if (action === 'promptPresets.delete') {
            presets = presets.filter((p) => p.id !== payload.id).map((p, i) => ({ ...p, sortOrder: i }));
            return { ok: true, data: { presets: presets.slice() } };
          }
          if (action === 'promptPresets.reorder') {
            const byId = new Map(presets.map((p) => [p.id, p]));
            const next = [];
            for (const id of payload.orderedIds || []) {
              const found = byId.get(id);
              if (found) {
                next.push(id === payload.draggedId && typeof payload.targetPinned === 'boolean' ? { ...found, pinned: payload.targetPinned } : found);
              }
            }
            presets = next.map((p, i) => ({ ...p, sortOrder: i }));
            return { ok: true, data: { presets: presets.slice() } };
          }
          if (action === 'quota.status') {
            return {
              ok: true,
              data: {
                plan: { tierName: 'Pro' },
                pools: [{ id: 'gemini', name: 'Gemini 3 Pro', families: ['gemini'], fiveHour: { remainingPct: 82, status: 'ok', resetTime: new Date(Date.now() + 3600000).toISOString() } }],
              },
            };
          }
          if (action === 'prompt.predict') {
            return { ok: true, data: { suggestion: '继续补充单测验证边界条件', completed: true } };
          }
          return { ok: true, data: {} };
        },
      };
    })()`);

    // 依次注入 7 个真实脚本
    await evalJs(runtimeSrc);
    await evalJs(widgetSrc);
    await evalJs(ctxSrc);
    await evalJs(quotaSrc);
    await evalJs(presetsSrc);
    await evalJs(revealSrc);
    await evalJs(predictSrc);

    const out = await evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      await sleep(320);

      // A. 验证弹窗互斥 + 预设编辑器草稿防丢
      const presetTrigger = document.querySelector('[data-kupa-presets-trigger="1"]').shadowRoot.querySelector('.kp-btn');
      presetTrigger.click();
      await sleep(160);
      const presetSr = document.getElementById('kupa-presets-popover-host').shadowRoot;
      presetSr.querySelector('[data-kp-act="new"]').click();
      await sleep(80);
      const nameInput = presetSr.getElementById('kp-name-input');
      nameInput.value = '未保存的重要长草稿';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));

      // 尝试悬停配额与上下文圆环（被动 hover 绝不能抢走正在编辑的预设草稿！）
      const quotaBtn = document.querySelector('[data-kupa-quota-badge="1"]').shadowRoot.querySelector('.pill');
      const ctxBtn = document.querySelector('[data-ag-ctx-role="ring"]').shadowRoot.getElementById('ctx-trigger');
      quotaBtn.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
      ctxBtn.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
      await sleep(260);
      const overlayDetectedPinned = window.__kupaRuntime.isAnyKupaOverlayOpen({ pinnedOnly: true });
      const editorSurvivedHover = presetSr.getElementById('kp-pop').getAttribute('data-state') === 'open' && Boolean(presetSr.getElementById('kp-name-input'));
      const quotaRemainedClosed = !document.getElementById('kupa-quota-popover-host')?.shadowRoot?.getElementById('kq-card')?.classList?.contains('open');

      // 脏草稿点击外部应弹出放弃确认条而非直接清空关闭
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await sleep(60);
      const discardBarShown = Boolean(presetSr.querySelector('.kp-discard-bar'));
      const draftPreservedAfterOutsideClick = presetSr.getElementById('kp-name-input')?.value === '未保存的重要长草稿';

      // 点「放弃修改」回到列表并测试删除 + 6 秒撤销恢复原顺序
      presetSr.querySelector('[data-kp-act="discard-confirm"]').click();
      await sleep(100);
      presetTrigger.click();
      await sleep(160);
      presetSr.querySelector('[data-kp-act="delete-ask"][data-kp-id="p2"]').click();
      await sleep(40);
      presetSr.querySelector('[data-kp-act="delete-confirm"][data-kp-id="p2"]').click();
      await sleep(120);
      const namesAfterDelete = Array.from(presetSr.querySelectorAll('.kp-item-name')).map((el) => el.textContent);

      // 点击全局 Toast 撤销按钮，验证 p2 恢复回原来的第 2 位（索引 1）
      const toastActBtn = document.getElementById('kupadesk-toast-host')?.shadowRoot?.getElementById('kd-toast-act');
      const undoToastVisible = Boolean(toastActBtn && !toastActBtn.classList.contains('hidden') && toastActBtn.textContent === '撤销');
      toastActBtn.click();
      await sleep(180);
      const namesAfterUndo = Array.from(presetSr.querySelectorAll('.kp-item-name')).map((el) => el.textContent);

      // 关闭预设弹窗
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(80);

      // B. 验证文件右键 Shadow 菜单边缘实测防裁切 + 键盘导航 + Esc 焦点还原
      const link = document.getElementById('test-file-link');
      link.focus();
      link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: window.innerWidth - 4, clientY: window.innerHeight - 4 }));
      await sleep(80);
      const menuHost = document.getElementById('__ag-file-reveal-menu-host');
      const menuEl = menuHost?.shadowRoot?.querySelector('.menu');
      const menuRect = menuEl ? menuEl.getBoundingClientRect() : null;
      const menuClampedInsideViewport = Boolean(
        menuRect &&
        menuRect.left >= 8 &&
        menuRect.top >= 8 &&
        menuRect.right <= window.innerWidth - 6 &&
        menuRect.bottom <= window.innerHeight - 6
      );
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      await sleep(20);
      const secondMenuItemFocused = menuHost?.shadowRoot?.activeElement?.textContent === '复制完整路径';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(160);
      const menuClosedByEsc = !document.getElementById('__ag-file-reveal-menu-host');
      const focusRestoredToLink = document.activeElement === link;

      // C. 验证输入预知 IME focusout 清理 + compositionend 60ms 冷却防误触发
      const ta = document.getElementById('mock-ta');
      ta.focus();
      // 模拟上一轮刚完成以触发预测
      const conv = document.querySelector('[data-testid="conversation-view"]');
      const cancelBtn = document.createElement('button');
      cancelBtn.setAttribute('data-testid', 'input-cancel-button');
      conv.appendChild(cancelBtn);
      await sleep(60);
      cancelBtn.remove();
      await sleep(620);
      const ghostShown = document.querySelector('[data-kupa-prompt-ghost="1"]')?.getAttribute('data-state') === 'visible';
      // 触发 compositionstart -> compositionend 后立刻按 Tab（在 60ms 冷却期内不应误填）
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      const blockedTabDuringImeCooldown = ta.value === '';
      await sleep(90);
      // 冷却结束后按 Tab 应正常填入
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      const acceptedTabAfterCooldown = ta.value === '继续补充单测验证边界条件';

      // D. 验证上下文监测瞬态离线保留有效快照（不洗成 --）
      const ringHost = document.querySelector('[data-ag-ctx-role="ring"]');
      const pctBeforeOffline = ringHost.shadowRoot.getElementById('mini-pct').textContent;
      window.__testCtxMode = 'offline';
      // 打开上下文卡片并点手动刷新触发一次离线返回
      ctxBtn.click();
      await sleep(80);
      const cardSr = document.getElementById('ag-ctx-card-portal').shadowRoot;
      cardSr.getElementById('card-refresh-btn').click();
      await sleep(160);
      const pctAfterOffline = ringHost.shadowRoot.getElementById('mini-pct').textContent;
      const badgeAfterOffline = cardSr.getElementById('card-badge').textContent;

      return {
        overlayDetectedPinned,
        editorSurvivedHover,
        quotaRemainedClosed,
        discardBarShown,
        draftPreservedAfterOutsideClick,
        namesAfterDelete,
        undoToastVisible,
        namesAfterUndo,
        menuClampedInsideViewport,
        secondMenuItemFocused,
        menuClosedByEsc,
        focusRestoredToLink,
        ghostShown,
        blockedTabDuringImeCooldown,
        acceptedTabAfterCooldown,
        pctBeforeOffline,
        pctAfterOffline,
        badgeAfterOffline,
      };
    })()`);

    assert.equal(out.overlayDetectedPinned, true, '预设弹窗打开时全局浮层检测应识别为有显式浮层');
    assert.equal(out.editorSurvivedHover, true, '鼠标划过配额/上下文徽标绝不能关闭正在编辑的预设草稿');
    assert.equal(out.quotaRemainedClosed, true, '有显式浮层打开时被动 hover 配额徽标不应弹出抢焦');
    assert.equal(out.discardBarShown, true, '编辑态有脏草稿时点击外部应弹出放弃确认条');
    assert.equal(out.draftPreservedAfterOutsideClick, true, '未点放弃修改前草稿内容必须完整保留');
    assert.deepEqual(out.namesAfterDelete, ['第一条预设', '第三条预设'], '删除第二条后列表应即时更新');
    assert.equal(out.undoToastVisible, true, '删除预设后应展示带「撤销」按钮的全局 Toast');
    assert.deepEqual(out.namesAfterUndo, ['第一条预设', '第二条预设', '第三条预设'], '点击撤销后应恢复回原始固定位置');
    assert.equal(out.menuClampedInsideViewport, true, '右下角右键菜单应按实测宽高严格收在视口内');
    assert.equal(out.secondMenuItemFocused, true, '菜单内按 ArrowDown 应切换焦点到下一项');
    assert.equal(out.menuClosedByEsc, true, '按 Esc 应关闭右键菜单');
    assert.equal(out.focusRestoredToLink, true, 'Esc 关闭右键菜单后应将焦点还回原链接');
    assert.equal(out.ghostShown, true, '回复结束后应展示输入框下一句预知幽灵建议');
    assert.equal(out.blockedTabDuringImeCooldown, true, '输入法刚上屏 60ms 内按 Tab 应忽略防误填');
    assert.equal(out.acceptedTabAfterCooldown, true, '冷却结束后按 Tab 应正常填入建议文本');
    assert.equal(out.pctBeforeOffline, '45%', '初始应显示真实采样占用 45%');
    assert.equal(out.pctAfterOffline, '45%', '瞬态离线后应保留上次有效占用 45% 而非洗成 --');
    assert.equal(out.badgeAfterOffline, '连接中断', '瞬态离线后状态徽章应提示连接中断');
  });
});

console.log(`ALL UX STEP 1 TESTS PASSED (${passed}/${passed})`);

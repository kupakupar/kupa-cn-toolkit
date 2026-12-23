import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const PLUGIN_ROOT = __H_ROOT;
const locEngine = require(path.join(PLUGIN_ROOT, 'vendor', 'antigravity-desktop-cn', 'localization_engine.js'));
const { createCdpBundleBuilder } = await import(`file:///${PLUGIN_ROOT.replace(/\\/g, '/')}/lib/cdp-injector.mjs`);

// 1. Validate generated JS syntax & dictionary integrity
const dictEn = locEngine.loadDictionary('english');
assert.equal(dictEn['Leaving Soon'], '即将下线');
assert.equal(dictEn['Load older messages'], '加载较早消息');
assert.equal(dictEn['Waiting for subagent'], '正在等待子智能体');
assert.equal(dictEn['Not started'], '未开始');
assert.equal(dictEn['Swarm'], '蜂群');
assert.equal(dictEn['Orchestrator'], '编排器');
assert.equal(dictEn['Starter Quota'], '入门配额');
assert.equal(dictEn['Upgrade to AI Ultra'], '升级到 AI Ultra');
assert.equal(dictEn['Set up in chat'], '在对话中设置');
assert.equal(dictEn['Add & apply'], '添加并应用');
assert.equal(dictEn['Copy thread link'], '复制话题链接');
assert.equal(dictEn['Enable notifications for agent'], '启用智能体系统通知');
assert.equal(dictEn['Enable sounds for agent'], '启用智能体提示音');
assert.equal(dictEn['Sign in'], '登录');
assert.equal(dictEn['Review in Hub'], '在 Hub 中查看');
assert.equal(dictEn['Stop Server'], '停止服务器');
assert.equal(dictEn['Take Over'], '接管');

const locJs = locEngine.generateJs('english');
new vm.Script(locJs, { filename: 'localization_236.js' });
const locJsHidden = locEngine.generateJs('hidden');
new vm.Script(locJsHidden, { filename: 'localization_236_hidden.js' });

const builder = createCdpBundleBuilder({ pluginRoot: PLUGIN_ROOT });
const bundle = builder.buildBundle({ enableCn: true });
new vm.Script(bundle.source, { filename: 'cdp_bundle_236.js' });
assert.ok(bundle.source.includes('__agCnLocalizationDestroy'), 'CDP bundle 应包含清理钩子');
console.log('PASS [1] 词典完整性与生成脚本语法编译校验');

// 2. Real Headless Edge DOM verification
const edgeCandidates = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const browserExe = edgeCandidates.find((p) => fs.existsSync(p));
assert.ok(browserExe, '未找到 Edge/Chrome 可执行文件');

const testHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Antigravity 2.36 CN Test</title></head>
<body>
  <div data-testid="model-selector-panel">
    <div class="row">
      <span>Gemini 4 Argon</span>
      <span data-testid="effort">Medium</span>
      <div class="bg-secondary rounded-full"><span id="tag-leaving">Leaving Soon</span></div>
      <div id="tip-argon" class="max-w-[200px]">The original Gemini 4 model for advanced workflows. Leaving on Nov 30.</div>
    </div>
    <div class="row">
      <span>Gemini 3.8 Flash</span>
      <div id="tip-flash" class="max-w-[200px]">Use Hydrogen for better quality with lower quota usage. Leaving on Nov 30.</div>
    </div>
    <div class="row">
      <div id="tip-future-1" class="max-w-[200px]">Use Hydrogen for better quality with lower quota usage. Leaving on Dec 15.</div>
      <div id="tip-future-2" class="max-w-[200px]">The original Gemini 5 model for advanced workflows. Leaving on Jan 5, 2027.</div>
      <div id="tip-future-3" class="max-w-[200px]">Legacy-X will be removed from Antigravity on March 1, 2027.</div>
      <div id="tip-future-4" class="max-w-[200px]">For speed and efficiency in execution tasks. Leaving on Feb 28.</div>
      <div id="tip-offload" class="max-w-[200px]">Offloads routine steps to a faster executor. Same quality, fewer tokens used.</div>
    </div>
  </div>

  <button id="btn-model-trigger" data-testid="model-selector-trigger" aria-label="Select model, current: Gemini 4 Neon Extra High">Gemini 4 Neon Extra High</button>
  <button id="btn-perm-trigger" aria-label="Agent permissions preset selector, current: Turbo">Turbo</button>
  <button id="btn-perm-disabled" aria-label="Agent permissions preset: Turbo, Permissions cannot be changed while the agent is running">Turbo</button>
  <div role="tooltip" id="tip-perm-running"><span>Permissions cannot be changed while the agent is running</span></div>
  <div id="dyn-perm-override">This project overrides your global permission settings.</div>
  <div id="dyn-needing-input">3 needing your input</div>
  <div id="dyn-quota-reached">Your quota for this model has been reached.</div>
  <div id="dyn-caught-up">You're all caught up</div>
  <button id="btn-approve-run">Approve &amp; run</button>
  <div id="dyn-unfold-lines">Unfold lines 10-45</div>
  <div id="dyn-save-proj-err">Failed to save project settings: network timeout</div>
  <button id="btn-perm-item" aria-label="Agent permissions preset: Default, Ask before sensitive operations.">Default</button>

  <button id="btn-load-older" data-testid="load-older-messages-button" aria-label="Load older messages, showing 180 of 1271">Load older messages</button>
  <div id="older-loading">Loading older messages\u2026</div>
  <div id="older-err">Couldn't load older messages · Retry</div>
  <div id="older-empty">No messages in last 40 steps · Load more</div>

  <div id="wait-sub">Waiting for subagent</div>
  <div id="wait-bg">Waiting for 2 background tasks</div>
  <div id="wait-timer">Waiting for 3 timers</div>
  <div id="wait-approve">Waiting for approval to run: npm test</div>
  <div id="wait-input">Waiting for your input (confirm)</div>

  <div data-testid="step-plan">
    <ol id="plan-ol" aria-label="Plan, 2 of 4 steps done">
      <li data-testid="step-plan-item"><span id="step-not-started">Not started</span></li>
    </ol>
  </div>
  <button id="plan-chip" data-testid="step-plan-chip" aria-label="2/4 steps · 1 failed. Hide plan">2/4 steps · 1 failed</button>

  <span id="tip-new-conv">Opens the New Conversation screen for this project</span>
  <span id="tip-edit-title">Edits the conversation title</span>
  <div id="attr-pinned" aria-label="Pinned Actions"></div>
  <button id="attr-more" aria-label="More options for Gemini"></button>
  <div id="attr-turn" aria-label="Turn 3 of 22"></div>
  <div id="attr-proj" aria-label="Project: Gemini"></div>
  <div id="tab-swarm" title="Swarm">Swarm</div>
  <button id="btn-close-swarm" aria-label="Close Swarm"></button>
  <div id="refs-more">Showing first 12 references</div>
  <div id="browser-latest">Showing latest 5 browser steps</div>
  <div id="open-sub">Open Subagent: Codebase Researcher</div>

  <!-- Antigravity 2.37 static + dynamic UI strings -->
  <div id="v237-starter">Starter Quota</div>
  <div id="v237-pro">Higher limits on AI Pro</div>
  <div id="v237-setup">Set up remote automation in chat</div>
  <button id="v237-add-apply">Add &amp; apply</button>
  <button id="v237-copy-thread">Copy thread link</button>
  <div id="v237-sandbox-sse">Server-Sent Events are not supported in sandbox preview</div>
  <div data-testid="thinking-collapsible-trigger"><span id="v237-thinking-ellipsis">Thinking for 5s\u2026</span></div>
  <div data-testid="thinking-collapsible-trigger"><span id="v237-thinking-plain">Thinking\u2026</span></div>
  <button id="v237-react" aria-label="React with 👍">React with 👍</button>
  <span id="v237-others">3 others</span>
  <span id="v237-people">5 people</span>
  <button id="v237-edit-chat">Edit Daily Digest in chat</button>
  <button id="v237-apply-theme">Add &amp; apply Ocean Theme</button>
  <button id="v237-retry-signin">Retry loading sign-in for GitHub</button>
  <div id="v237-fetch-title">Couldn't fetch the Google Doc's title. The link was kept as-is.</div>
  <div id="v237-timeout-title">Timed out fetching the file's title.</div>
  <div id="v237-no-access-title">You don't have access to this page, so its title couldn't be added.</div>

  <!-- Protected content zones MUST NOT be corrupted -->
  <div data-testid="user-input-step">
    <p id="safe-user-1">Use Hydrogen for better quality with lower quota usage. Leaving on Dec 15.</p>
    <span id="safe-user-2">Swarm</span>
    <span id="safe-user-3">Waiting for subagent</span>
  </div>
  <div class="prose">
    <p id="safe-prose-1">Project: Demo</p>
    <p id="safe-prose-2">Turn 1 of 2</p>
    <p id="safe-prose-3">Swarm</p>
    <code id="safe-code-1">Not started</code>
  </div>
  <div role="tree"><div role="treeitem" id="safe-tree-1">Swarm</div></div>

  <!-- Antigravity 2.36 DOM context menu & submenus -->
  <div id="root"></div>
  <div role="menu" id="ctx-menu-main">
    <div role="menuitem"><span id="cm-rename">Rename</span></div>
    <div role="menuitem"><span id="cm-pin">Pin</span></div>
    <div role="menuitem"><span id="cm-unread">Mark Unread</span></div>
    <div role="menuitem"><span id="cm-copy">Copy</span></div>
    <div role="menuitem"><span id="cm-fork">Fork</span></div>
    <div role="menuitem"><span id="cm-split">Split</span></div>
    <div role="menuitem"><span id="cm-archive">Archive</span></div>
    <div role="menuitem"><span id="cm-delete">Delete</span></div>
    <div role="menuitem"><span id="cm-delete-perm">Delete Permanently</span></div>
    <div role="menuitem"><span id="cm-resolve">Resolve</span></div>
    <div role="menuitem"><span id="cm-return-inbox">Return to Inbox</span></div>
    <div role="menuitem"><span id="cm-view-debug">View Debug</span></div>
    <div role="menuitem"><span id="cm-split-right">Split Right</span></div>
    <div role="menuitem"><span id="cm-split-down">Split Down</span></div>
    <div role="menuitem"><span id="cm-replace-new">Replace with New</span></div>
    <div role="menuitem"><span id="cm-remove-split">Remove from Split</span></div>
    <div role="menuitem"><span id="cm-conv-id">Conversation ID</span></div>
    <div role="menuitem"><span id="cm-fork-cur">Fork in Current Workspace</span></div>
    <div role="menuitem"><span id="cm-sort-by">Sort By</span></div>
    <div role="menuitemradio"><span id="cm-last-updated">Last Updated</span></div>
    <div role="menuitemcheckbox"><span id="cm-telemetry">Telemetry</span></div>
    <div role="menuitem"><span id="cm-quote-sel">Quote Selection</span></div>
    <div role="menuitem"><span id="cm-side-q">Side Question Selection</span></div>
    <div role="menuitem"><span id="cm-copy-msg">Copy Message</span></div>
    <div role="menuitem"><span id="cm-undo-here">Undo to Here</span></div>
    <div role="menuitem"><span id="cm-close-others">Close Other Tabs</span></div>
    <div role="menuitem"><span id="cm-side-default">Open in Side Panel (Default)</span></div>
    <div role="menuitem"><span id="cm-pin-ws">Pin Entire Workspace</span></div>
    <div role="menuitem"><span id="cm-unpin-proj">Unpin Project</span></div>
    <div role="menuitem"><span id="cm-move-group">Move to Group: Backend</span></div>
    <div role="menuitem" data-testid="conversation-group-new"><span id="cm-new-group">New Group</span></div>
    <div role="menuitemcheckbox" data-testid="conversation-group-Archive"><span id="cm-custom-group">Archive</span></div>
  </div>

  <!-- Antigravity 2.38.0 原生上下文与配额指示器 + 新增功能文案验证 -->
  <button id="v238-native-indicator" data-testid="context-usage-indicator" aria-label="Context window 74% full">74%</button>
  <div id="v238-ctx-panel" data-testid="context-usage-panel">
    <div id="v238-ctx-title">Context Window</div>
    <span id="v238-ctx-pct">74% used</span>
    <span id="v238-ctx-tokens">377.9K of 512K tokens</span>
    <dt id="v238-ctx-inst">Instructions and tools</dt>
    <dt id="v238-ctx-free">Free</dt>
    <p id="v238-ctx-compact">Compacted since the last response; counts update after the next one.</p>
  </div>
  <span id="v238-outside-free">Free</span>
  <div id="v238-banked-title">Banked Resets</div>
  <span id="v238-banked-avail">3 available</span>
  <div id="v238-banked-confirm">Use 1 banked reset?</div>
  <div id="v238-chrome-import">Import cookies from Chrome (Default)</div>
  <div id="v238-hide-seasonal">Hide Seasonal Touches</div>
  <div id="v238-hide-identity">Hide name and email</div>
  <div id="v238-computer-app">Computer app access</div>
  <div id="v238-api-restart">Changes take effect after restarting Antigravity.</div>
</body>
</html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(testHtml);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const httpPort = server.address().port;

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-cn236-'));
const edgeProc = spawn(
  browserExe,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `http://127.0.0.1:${httpPort}/`,
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);

let cdpUrl = '';
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Edge 启动超时')), 15000);
  edgeProc.stderr.on('data', (chunk) => {
    const m = chunk.toString('utf8').match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) {
      clearTimeout(timer);
      cdpUrl = m[1];
      resolve();
    }
  });
  edgeProc.on('exit', (code) => {
    clearTimeout(timer);
    reject(new Error(`Edge 提前退出: ${code}`));
  });
});

const dbgPort = new URL(cdpUrl).port;
const targets = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
const page = targets.find((t) => t.type === 'page' && t.url.includes(`:${httpPort}`));
assert.ok(page, '未找到测试页面 target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 1;
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = seq++;
  const onMsg = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id === id) {
      ws.removeEventListener('message', onMsg);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    }
  };
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id, method, params }));
});

try {
  // Wait for test HTML DOM ready
  for (let i = 0; i < 60; i++) {
    const r = await send('Runtime.evaluate', { expression: "Boolean(document.getElementById('tag-leaving')) && document.readyState === 'complete'", returnByValue: true });
    if (r.result?.value === true) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // Setup mock #root React Fiber with mutable contextMenuSystem + normal & nativeOnly DK wrappers
  await send('Runtime.evaluate', {
    expression: `(() => {
      const cms = { enabled: true, useNativeMenu: true };
      const reg = { get(k) { return k === 'contextMenuSystem' ? cms : null; } };
      function MockContextMenuWrapper() { return 'contextMenuSystem useNativeMenu'; }
      const state = { cms, reg, normalDispatchCalls: 0, nativeOnlyDispatchCalls: 0 };
      const makeHooks = (counterKey) => ({
        memoizedState: false,
        queue: { dispatch() {} },
        next: {
          memoizedState: false,
          queue: { dispatch() {} },
          next: {
            memoizedState: [],
            queue: { dispatch() { state[counterKey] += 1; } },
            next: null,
          },
        },
      });
      const nativeOnlyFiber = {
        type: MockContextMenuWrapper,
        memoizedProps: { nativeOnly: true },
        memoizedState: makeHooks('nativeOnlyDispatchCalls'),
        child: null,
        sibling: null,
      };
      const normalFiber = {
        type: MockContextMenuWrapper,
        memoizedProps: {},
        memoizedState: makeHooks('normalDispatchCalls'),
        child: null,
        sibling: nativeOnlyFiber,
      };
      const providerFiber = {
        type: {},
        memoizedProps: { value: reg },
        child: normalFiber,
        sibling: null,
      };
      document.getElementById('root')['__reactContainer$test'] = providerFiber;
      window.__mockCmsState = state;
    })()`,
    returnByValue: true,
  });

  // Inject localization script directly
  const inj = await send('Runtime.evaluate', { expression: locJs, returnByValue: true });
  assert.equal(inj.exceptionDetails, undefined, '注入脚本不应抛错');

  const check = await send('Runtime.evaluate', {
    expression: `(() => ({
      tagLeaving: document.getElementById('tag-leaving').textContent,
      tipArgon: document.getElementById('tip-argon').textContent,
      tipFlash: document.getElementById('tip-flash').textContent,
      tipFuture1: document.getElementById('tip-future-1').textContent,
      tipFuture2: document.getElementById('tip-future-2').textContent,
      tipFuture3: document.getElementById('tip-future-3').textContent,
      tipFuture4: document.getElementById('tip-future-4').textContent,
      tipOffload: document.getElementById('tip-offload').textContent,
      btnModelAria: document.getElementById('btn-model-trigger').getAttribute('aria-label'),
      btnPermAria: document.getElementById('btn-perm-trigger').getAttribute('aria-label'),
      btnPermDisabledAria: document.getElementById('btn-perm-disabled').getAttribute('aria-label'),
      tipPermRunning: document.getElementById('tip-perm-running').textContent,
      dynPermOverride: document.getElementById('dyn-perm-override').textContent,
      dynNeedingInput: document.getElementById('dyn-needing-input').textContent,
      dynQuotaReached: document.getElementById('dyn-quota-reached').textContent,
      dynCaughtUp: document.getElementById('dyn-caught-up').textContent,
      btnApproveRun: document.getElementById('btn-approve-run').textContent,
      dynUnfoldLines: document.getElementById('dyn-unfold-lines').textContent,
      dynSaveProjErr: document.getElementById('dyn-save-proj-err').textContent,
      btnPermItemAria: document.getElementById('btn-perm-item').getAttribute('aria-label'),
      btnLoadOlderText: document.getElementById('btn-load-older').textContent,
      btnLoadOlderAria: document.getElementById('btn-load-older').getAttribute('aria-label'),
      olderLoading: document.getElementById('older-loading').textContent,
      olderErr: document.getElementById('older-err').textContent,
      olderEmpty: document.getElementById('older-empty').textContent,
      waitSub: document.getElementById('wait-sub').textContent,
      waitBg: document.getElementById('wait-bg').textContent,
      waitTimer: document.getElementById('wait-timer').textContent,
      waitApprove: document.getElementById('wait-approve').textContent,
      waitInput: document.getElementById('wait-input').textContent,
      planOlAria: document.getElementById('plan-ol').getAttribute('aria-label'),
      stepNotStarted: document.getElementById('step-not-started').textContent,
      planChipAria: document.getElementById('plan-chip').getAttribute('aria-label'),
      tipNewConv: document.getElementById('tip-new-conv').textContent,
      tipEditTitle: document.getElementById('tip-edit-title').textContent,
      attrPinned: document.getElementById('attr-pinned').getAttribute('aria-label'),
      attrMore: document.getElementById('attr-more').getAttribute('aria-label'),
      attrTurn: document.getElementById('attr-turn').getAttribute('aria-label'),
      attrProj: document.getElementById('attr-proj').getAttribute('aria-label'),
      tabSwarmText: document.getElementById('tab-swarm').textContent,
      tabSwarmTitle: document.getElementById('tab-swarm').getAttribute('title'),
      closeSwarmAria: document.getElementById('btn-close-swarm').getAttribute('aria-label'),
      refsMore: document.getElementById('refs-more').textContent,
      browserLatest: document.getElementById('browser-latest').textContent,
      openSub: document.getElementById('open-sub').textContent,
      v237Starter: document.getElementById('v237-starter').textContent,
      v237Pro: document.getElementById('v237-pro').textContent,
      v237Setup: document.getElementById('v237-setup').textContent,
      v237AddApply: document.getElementById('v237-add-apply').textContent,
      v237CopyThread: document.getElementById('v237-copy-thread').textContent,
      v237SandboxSse: document.getElementById('v237-sandbox-sse').textContent,
      v237ThinkingEllipsis: document.getElementById('v237-thinking-ellipsis').textContent,
      v237ThinkingPlain: document.getElementById('v237-thinking-plain').textContent,
      v237React: document.getElementById('v237-react').textContent,
      v237ReactAria: document.getElementById('v237-react').getAttribute('aria-label'),
      v237Others: document.getElementById('v237-others').textContent,
      v237People: document.getElementById('v237-people').textContent,
      v237EditChat: document.getElementById('v237-edit-chat').textContent,
      v237ApplyTheme: document.getElementById('v237-apply-theme').textContent,
      v237RetrySignin: document.getElementById('v237-retry-signin').textContent,
      v237FetchTitle: document.getElementById('v237-fetch-title').textContent,
      v237TimeoutTitle: document.getElementById('v237-timeout-title').textContent,
      v237NoAccessTitle: document.getElementById('v237-no-access-title').textContent,
      safeUser1: document.getElementById('safe-user-1').textContent,
      safeUser2: document.getElementById('safe-user-2').textContent,
      safeUser3: document.getElementById('safe-user-3').textContent,
      safeProse1: document.getElementById('safe-prose-1').textContent,
      safeProse2: document.getElementById('safe-prose-2').textContent,
      safeProse3: document.getElementById('safe-prose-3').textContent,
      safeCode1: document.getElementById('safe-code-1').textContent,
      safeTree1: document.getElementById('safe-tree-1').textContent,
      hasDestroy: typeof window.__agCnLocalizationDestroy === 'function',
      cmRename: document.getElementById('cm-rename').textContent,
      cmPin: document.getElementById('cm-pin').textContent,
      cmUnread: document.getElementById('cm-unread').textContent,
      cmCopy: document.getElementById('cm-copy').textContent,
      cmFork: document.getElementById('cm-fork').textContent,
      cmSplit: document.getElementById('cm-split').textContent,
      cmArchive: document.getElementById('cm-archive').textContent,
      cmDelete: document.getElementById('cm-delete').textContent,
      cmDeletePerm: document.getElementById('cm-delete-perm').textContent,
      cmResolve: document.getElementById('cm-resolve').textContent,
      cmReturnInbox: document.getElementById('cm-return-inbox').textContent,
      cmViewDebug: document.getElementById('cm-view-debug').textContent,
      cmSplitRight: document.getElementById('cm-split-right').textContent,
      cmSplitDown: document.getElementById('cm-split-down').textContent,
      cmReplaceNew: document.getElementById('cm-replace-new').textContent,
      cmRemoveSplit: document.getElementById('cm-remove-split').textContent,
      cmConvId: document.getElementById('cm-conv-id').textContent,
      cmForkCur: document.getElementById('cm-fork-cur').textContent,
      cmSortBy: document.getElementById('cm-sort-by').textContent,
      cmLastUpdated: document.getElementById('cm-last-updated').textContent,
      cmTelemetry: document.getElementById('cm-telemetry').textContent,
      cmQuoteSel: document.getElementById('cm-quote-sel').textContent,
      cmSideQ: document.getElementById('cm-side-q').textContent,
      cmCopyMsg: document.getElementById('cm-copy-msg').textContent,
      cmUndoHere: document.getElementById('cm-undo-here').textContent,
      cmCloseOthers: document.getElementById('cm-close-others').textContent,
      cmSideDefault: document.getElementById('cm-side-default').textContent,
      cmPinWs: document.getElementById('cm-pin-ws').textContent,
      cmUnpinProj: document.getElementById('cm-unpin-proj').textContent,
      cmMoveGroup: document.getElementById('cm-move-group').textContent,
      cmNewGroup: document.getElementById('cm-new-group').textContent,
      cmCustomGroup: document.getElementById('cm-custom-group').textContent,
      cmsUseNativeAfterInject: window.__mockCmsState.cms.useNativeMenu,
      cmsRegGetAfterInject: window.__mockCmsState.reg.get('contextMenuSystem').useNativeMenu,
      normalDispatchAfterInject: window.__mockCmsState.normalDispatchCalls,
      nativeOnlyDispatchAfterInject: window.__mockCmsState.nativeOnlyDispatchCalls,
      v238IndicatorAria: document.getElementById('v238-native-indicator').getAttribute('aria-label'),
      v238CtxTitle: document.getElementById('v238-ctx-title').textContent,
      v238CtxPct: document.getElementById('v238-ctx-pct').textContent,
      v238CtxTokens: document.getElementById('v238-ctx-tokens').textContent,
      v238CtxInst: document.getElementById('v238-ctx-inst').textContent,
      v238CtxFree: document.getElementById('v238-ctx-free').textContent,
      v238CtxCompact: document.getElementById('v238-ctx-compact').textContent,
      v238OutsideFree: document.getElementById('v238-outside-free').textContent,
      v238BankedTitle: document.getElementById('v238-banked-title').textContent,
      v238BankedAvail: document.getElementById('v238-banked-avail').textContent,
      v238BankedConfirm: document.getElementById('v238-banked-confirm').textContent,
      v238ChromeImport: document.getElementById('v238-chrome-import').textContent,
      v238HideSeasonal: document.getElementById('v238-hide-seasonal').textContent,
      v238HideIdentity: document.getElementById('v238-hide-identity').textContent,
      v238ComputerApp: document.getElementById('v238-computer-app').textContent,
      v238ApiRestart: document.getElementById('v238-api-restart').textContent,
    }))()`,
    returnByValue: true,
  });

  const v = check.result?.value;
  if (!v) {
    throw new Error('Runtime.evaluate 异常: ' + JSON.stringify(check));
  }
  assert.equal(v.tagLeaving, '即将下线');
  assert.equal(v.tipArgon, '适用于进阶工作流的初代 Gemini 4 模型，将于 11 月 30 日下线.');
  assert.equal(v.tipFlash, '建议改用 Hydrogen，效果更佳且配额消耗更低，将于 11 月 30 日下线.');
  assert.equal(v.tipFuture1, '建议改用 Hydrogen，效果更佳且配额消耗更低，将于 12 月 15 日下线.');
  assert.equal(v.tipFuture2, '适用于进阶工作流的初代 Gemini 5 模型，将于 2027 年 1 月 5 日下线.');
  assert.equal(v.tipFuture3, 'Legacy-X 将于 2027 年 3 月 1 日从 Antigravity 下线移除.');
  assert.equal(v.tipFuture4, '面向高速高效的执行类任务，将于 2 月 28 日下线.');
  assert.equal(v.tipOffload, '将常规步骤交由更快的执行模型处理. 同等质量，Token 消耗更少.');
  assert.equal(v.btnModelAria, '选择模型，当前：Gemini 4 Neon 超高');
  assert.equal(v.btnPermAria, '智能体权限预设选择器，当前：极速');
  assert.equal(v.btnPermDisabledAria, '智能体权限预设：极速，智能体运行期间无法更改权限');
  assert.equal(v.tipPermRunning, '智能体运行期间无法更改权限');
  assert.equal(v.dynPermOverride, '此项目覆盖了您的全局权限设置.');
  assert.equal(v.dynNeedingInput, '3 项等待您的输入');
  assert.equal(v.dynQuotaReached, '您在此模型上的配额已用尽。');
  assert.equal(v.dynCaughtUp, '已全部处理完毕');
  assert.equal(v.btnApproveRun, '批准并运行');
  assert.equal(v.dynUnfoldLines, '展开第 10-45 行');
  assert.equal(v.dynSaveProjErr, '保存项目设置失败：network timeout');
  assert.equal(v.btnPermItemAria, '智能体权限预设：默认，执行敏感操作前询问.');
  assert.equal(v.btnLoadOlderText, '加载较早消息');
  assert.equal(v.btnLoadOlderAria, '加载较早消息，当前显示 180 / 1271');
  assert.equal(v.olderLoading, '正在加载较早消息...');
  assert.equal(v.olderErr, '无法加载较早消息 · 重试');
  assert.equal(v.olderEmpty, '最近 40 步暂无消息 · 加载更多');
  assert.equal(v.waitSub, '正在等待子智能体');
  assert.equal(v.waitBg, '正在等待 2 个后台任务');
  assert.equal(v.waitTimer, '正在等待 3 个计时器');
  assert.equal(v.waitApprove, '等待批准运行：npm test');
  assert.equal(v.waitInput, '正在等待您的输入 (confirm)');
  assert.equal(v.planOlAria, '计划：已完成 2 / 4 步');
  assert.equal(v.stepNotStarted, '未开始');
  assert.equal(v.planChipAria, '2/4 个步骤 · 1 个失败。收起计划');
  assert.equal(v.tipNewConv, '打开此项目的新建会话界面');
  assert.equal(v.tipEditTitle, '编辑会话标题');
  assert.equal(v.attrPinned, '已置顶操作');
  assert.equal(v.attrMore, 'Gemini 的更多选项');
  assert.equal(v.attrTurn, '第 3 / 22 轮');
  assert.equal(v.attrProj, '项目：Gemini');
  assert.equal(v.tabSwarmText, '蜂群');
  assert.equal(v.tabSwarmTitle, '蜂群');
  assert.equal(v.closeSwarmAria, '关闭蜂群');
  assert.equal(v.refsMore, '当前显示前 12 条引用');
  assert.equal(v.browserLatest, '当前显示最近 5 步浏览器操作');
  assert.equal(v.openSub, '打开子智能体：Codebase Researcher');

  // Antigravity 2.37 static + dynamic + Thinking ellipsis assertions
  assert.equal(v.v237Starter, '入门配额');
  assert.equal(v.v237Pro, '升级 AI Pro 获得更高额度');
  assert.equal(v.v237Setup, '在对话中设置远程自动化');
  assert.equal(v.v237AddApply, '添加并应用');
  assert.equal(v.v237CopyThread, '复制话题链接');
  assert.equal(v.v237SandboxSse, '沙箱预览不支持 Server-Sent Events');
  assert.equal(v.v237ThinkingEllipsis, '已思考 5 秒…');
  assert.equal(v.v237ThinkingPlain, '思考中...');
  assert.equal(v.v237React, '添加 👍 回应');
  assert.equal(v.v237ReactAria, '添加 👍 回应');
  assert.equal(v.v237Others, '另外 3 人');
  assert.equal(v.v237People, '5 人');
  assert.equal(v.v237EditChat, '在对话中编辑 Daily Digest');
  assert.equal(v.v237ApplyTheme, '添加并应用 Ocean Theme');
  assert.equal(v.v237RetrySignin, '重试加载 GitHub 登录');
  assert.equal(v.v237FetchTitle, '无法获取此 Google 文档的标题，已保留原链接。');

  // Antigravity 2.38.0 static + dynamic + scoped context panel assertions
  assert.equal(v.v238IndicatorAria, '上下文窗口已用 74%');
  assert.equal(v.v238CtxTitle, '上下文窗口');
  assert.equal(v.v238CtxPct, '已用 74%');
  assert.equal(v.v238CtxTokens, '377.9K / 512K tokens');
  assert.equal(v.v238CtxInst, '指令与工具');
  assert.equal(v.v238CtxFree, '可用空间');
  assert.equal(v.v238CtxCompact, '自上次回复后已压缩；计数将在下一次回复后更新。');
  assert.equal(v.v238OutsideFree, 'Free', '上下文面板外的独立 Free 不得误译为可用空间');
  assert.equal(v.v238BankedTitle, '储备重置');
  assert.equal(v.v238BankedAvail, '可用 3 次');
  assert.equal(v.v238BankedConfirm, '使用 1 次储备重置？');
  assert.equal(v.v238ChromeImport, '从 Chrome 导入 Cookie (Default)');
  assert.equal(v.v238HideSeasonal, '隐藏节日彩蛋');
  assert.equal(v.v238HideIdentity, '隐藏姓名与邮箱');
  assert.equal(v.v238ComputerApp, '桌面应用访问权限');
  assert.equal(v.v238ApiRestart, '更改将在重启 Antigravity 后生效。');
  assert.equal(v.v237TimeoutTitle, '获取此文件的标题超时。');
  assert.equal(v.v237NoAccessTitle, '您没有访问此页面的权限，因此无法添加其标题。');

  // Safety checks: zero corruption of user input / prose / code / file tree
  assert.equal(v.safeUser1, 'Use Hydrogen for better quality with lower quota usage. Leaving on Dec 15.');
  assert.equal(v.safeUser2, 'Swarm');
  assert.equal(v.safeUser3, 'Waiting for subagent');
  assert.equal(v.safeProse1, 'Project: Demo');
  assert.equal(v.safeProse2, 'Turn 1 of 2');
  assert.equal(v.safeProse3, 'Swarm');
  assert.equal(v.safeCode1, 'Not started');
  assert.equal(v.safeTree1, 'Swarm');
  assert.equal(v.hasDestroy, true);
  console.log('PASS [2] 2.36 全部模型标签/动态下线提示/状态栏/无障碍属性精准汉化且零误伤保护区');

  // Context menu DOM translations + custom group protection + DOM override verification
  assert.equal(v.cmRename, '重命名');
  assert.equal(v.cmPin, '置顶');
  assert.equal(v.cmUnread, '标为未读');
  assert.equal(v.cmCopy, '复制');
  assert.equal(v.cmFork, '分叉对话');
  assert.equal(v.cmSplit, '分屏');
  assert.equal(v.cmArchive, '归档');
  assert.equal(v.cmDelete, '删除');
  assert.equal(v.cmDeletePerm, '永久删除');
  assert.equal(v.cmResolve, '标记已处理');
  assert.equal(v.cmReturnInbox, '放回收件箱');
  assert.equal(v.cmViewDebug, '查看调试信息');
  assert.equal(v.cmSplitRight, '向右分屏');
  assert.equal(v.cmSplitDown, '向下分屏');
  assert.equal(v.cmReplaceNew, '替换为新对话');
  assert.equal(v.cmRemoveSplit, '移出分屏');
  assert.equal(v.cmConvId, '对话 ID');
  assert.equal(v.cmForkCur, '在当前工作区中分叉');
  assert.equal(v.cmSortBy, '排序方式');
  assert.equal(v.cmLastUpdated, '最近更新');
  assert.equal(v.cmTelemetry, '遥测数据');
  assert.equal(v.cmQuoteSel, '引用选中内容');
  assert.equal(v.cmSideQ, '侧边追问选中内容');
  assert.equal(v.cmCopyMsg, '复制消息');
  assert.equal(v.cmUndoHere, '撤回至此处');
  assert.equal(v.cmCloseOthers, '关闭其他标签页');
  assert.equal(v.cmSideDefault, '在侧边栏打开（默认）');
  assert.equal(v.cmPinWs, '置顶整个工作区');
  assert.equal(v.cmUnpinProj, '取消置顶项目');
  assert.equal(v.cmMoveGroup, '移动到分组: Backend');
  assert.equal(v.cmNewGroup, '新建分组');
  assert.equal(v.cmCustomGroup, 'Archive', '用户自定义分组名不得被汉化覆盖');
  assert.equal(v.cmsUseNativeAfterInject, false, '注入后应切换 contextMenuSystem.useNativeMenu 为 false');
  assert.equal(v.cmsRegGetAfterInject, false, 'reg.get("contextMenuSystem").useNativeMenu 应返回 false');
  assert.equal(v.normalDispatchAfterInject, 1, '已挂载的普通右键容器应触发一次无副作用重渲染');
  assert.equal(v.nativeOnlyDispatchAfterInject, 0, 'nativeOnly 容器严禁触发重渲染以免拦截划词右键');
  console.log('PASS [3] 全量右键菜单 DOM 汉化、自定义分组保护与免改 asar DOM 菜单切换校验');

  // 3b. v2.3.14 P0/P1 regression: 4-level thought-header cache invalidation, prose list Copy / details summary, right-side SVG tool group BFS
  const v2314Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      // (a) 4-level nested thought header + delayed text mutation in thought body (P0-1)
      const thOuter = document.createElement('div');
      thOuter.id = 'v2314-th-outer';
      const thHeadWrap = document.createElement('div');
      const thInner = document.createElement('div');
      const thBtn = document.createElement('button');
      const thSpan = document.createElement('span');
      thSpan.textContent = 'Pending';
      thBtn.appendChild(thSpan);
      thInner.appendChild(thBtn);
      const thSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      thHeadWrap.appendChild(thInner);
      thHeadWrap.appendChild(thSvg);
      const thBody = document.createElement('div');
      const thBodySpan = document.createElement('span');
      thBodySpan.id = 'v2314-th-body-span';
      thBodySpan.textContent = 'Initial thought';
      thBody.appendChild(thBodySpan);
      thOuter.appendChild(thHeadWrap);
      thOuter.appendChild(thBody);
      document.body.appendChild(thOuter);
      await new Promise((r) => setTimeout(r, 40));
      // Now header turns into Thought for 5s and body mutates to "Settings" (must NOT be mis-translated to "设置")
      thSpan.firstChild.nodeValue = 'Thought for 5s';
      await new Promise((r) => setTimeout(r, 40));
      thBodySpan.firstChild.nodeValue = 'Settings';
      await new Promise((r) => setTimeout(r, 40));

      // (b) planner-response-text with nested <ul><li> code Copy button and <details><summary> (P1-1)
      const proseBox = document.createElement('div');
      proseBox.setAttribute('data-testid', 'planner-response-text');
      proseBox.className = 'prose';
      proseBox.innerHTML = '<ul><li><div class="code-wrap"><button id="v2314-li-copy" type="button">Copy</button><pre><code>Settings</code></pre></div></li></ul><details><summary id="v2314-det-sum">Show more</summary><p id="v2314-det-p">Settings</p></details>';
      document.body.appendChild(proseBox);
      await new Promise((r) => setTimeout(r, 40));

      // (c) Tool group header with 3 right-side 7-path SVGs + left tool-group-collapsible (P1-2)
      const tgWrap = document.createElement('div');
      const tgHead = document.createElement('div');
      const leftDiv = document.createElement('div');
      const tgBtn = document.createElement('button');
      tgBtn.setAttribute('data-testid', 'tool-group-collapsible');
      tgBtn.textContent = 'Searched 2 files';
      leftDiv.appendChild(tgBtn);
      tgHead.appendChild(leftDiv);
      for (let s = 0; s < 3; s++) {
        const sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        for (let p = 0; p < 7; p++) sv.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
        tgHead.appendChild(sv);
      }
      const tgBody = document.createElement('div');
      const tgStatus = document.createElement('span');
      tgStatus.id = 'v2314-tg-status';
      tgStatus.textContent = 'Reading app.js';
      tgBody.appendChild(tgStatus);
      tgWrap.appendChild(tgHead);
      tgWrap.appendChild(tgBody);
      document.body.appendChild(tgWrap);
      await new Promise((r) => setTimeout(r, 40));

      const out = {
        thoughtHeader: thSpan.textContent,
        thoughtBodySpan: thBodySpan.textContent,
        liCopyBtn: document.getElementById('v2314-li-copy').textContent,
        detailsSummary: document.getElementById('v2314-det-sum').textContent,
        detailsProseP: document.getElementById('v2314-det-p').textContent,
        toolGroupSibling: tgStatus.textContent,
      };
      thOuter.remove();
      proseBox.remove();
      tgWrap.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v14 = v2314Check.result.value;
  assert.equal(v14.thoughtHeader, '思考了 5 秒', '4 层嵌套思考标题应正确汉化');
  assert.equal(v14.thoughtBodySpan, 'Settings', 'P0-1: 4 层思考标题下动态吐字 Settings 绝不可因缓存脏读被误译为 设置');
  assert.equal(v14.liCopyBtn, '复制', 'P1-1: planner-response-text 列表内代码块 Copy 按钮必须正常汉化');
  assert.equal(v14.detailsSummary, '显示更多', 'P1-1: planner-response-text 内 <details><summary> 控件必须正常汉化');
  assert.equal(v14.detailsProseP, 'Settings', 'P1-1: planner-response-text 段落正文绝不可被误汉化');
  assert.equal(v14.toolGroupSibling, '正在读取 app.js', 'P1-2: 右侧多路径 SVG 不得饿死工具组头 BFS 识别');
  console.log('PASS [3b] v2.3.14 思考区缓存防脏读 + 正文列表按钮/<summary> + 多 SVG 工具组 BFS 回归');

  // 3c. v2.3.18 侧栏 now / 概览 · now / Unicode 省略号 / 设置页多文本节点 <p> / 设置页全量新增静态与动态模板回归
  const v2318Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      const host = document.createElement('div');
      host.id = 'v2318-regression-host';
      host.innerHTML = [
        '<div data-testid="conversation-list-sidebar"><div data-cascade-id="c-1"><span>新对话</span><span id="v2318-sb-now" data-screenshot-volatile="true" class="text-sm text-foreground opacity-60 min-w-4 shrink-0 text-right tabular-nums">now</span></div></div>',
        '<div data-testid="overview-panel"><span aria-hidden="true">\u00b7</span><span id="v2318-ov-now" class="shrink-0">now</span></div>',
        '<div class="prose"><p id="v2318-prose-now">now</p><p id="v2318-prose-import">Import</p></div>',
        '<span id="v2318-saving">Saving\u2026</span>',
        '<span id="v2318-cookies">Loading cookies\u2026</span>',
        '<span id="v2318-transcribing">Transcribing audio\u2026</span>',
        '<div id="v2318-settings" class="agy-card">',
          '<span id="v2318-send-after">Send after the current tool call.</span>',
          '<span id="v2318-ctrl-send">Ctrl+Enter Sends immediately</span>',
          '<span id="v2318-allowed-domains">Allowed Domains</span>',
          '<span id="v2318-sites-cookies">Sites with cookies</span>',
          '<span id="v2318-env-vars">Environment variables</span>',
          '<span id="v2318-net-secrets">Network secrets</span>',
          '<span id="v2318-pre-tool">Pre Tool Use</span>',
          '<span id="v2318-api-ending">Saved Gemini API key ending in 9x2A</span>',
          '<span id="v2318-version">Version 2.38.0</span>',
          '<span id="v2318-composer-ph">Ask anything, @ to mention</span>',
          '<button id="v2318-btn-import">Import</button>',
          '<button id="v2318-btn-trust">Trust</button>',
        '</div>',
      ].join('');

      // 真实 React 拆分的多文本节点 <p> 与计数容器
      const pNoMatch = document.createElement('p');
      pNoMatch.id = 'v2318-p-nomatch';
      pNoMatch.setAttribute('data-testid', 'settings-search-empty');
      pNoMatch.appendChild(document.createTextNode('No settings match \u201c'));
      pNoMatch.appendChild(document.createTextNode('proxy'));
      pNoMatch.appendChild(document.createTextNode('\u201d'));
      host.appendChild(pNoMatch);

      const pProseSplit = document.createElement('p');
      pProseSplit.id = 'v2318-prose-split';
      pProseSplit.appendChild(document.createTextNode('No settings match \u201c'));
      pProseSplit.appendChild(document.createTextNode('keep'));
      pProseSplit.appendChild(document.createTextNode('\u201d'));
      host.querySelector('.prose').appendChild(pProseSplit);

      const pPlugins = document.createElement('p');
      pPlugins.id = 'v2318-p-plugins';
      pPlugins.appendChild(document.createTextNode('Plugins are packaged collections of skills and MCPs to help the Agent in '));
      pPlugins.appendChild(document.createTextNode('Antigravity'));
      pPlugins.appendChild(document.createTextNode(' work with Google developer products. You can always change your choices in Settings.'));
      host.appendChild(pPlugins);

      const pDeleteAll = document.createElement('p');
      pDeleteAll.id = 'v2318-p-deleteall';
      pDeleteAll.appendChild(document.createTextNode('This permanently deletes all of your '));
      pDeleteAll.appendChild(document.createTextNode('Antigravity'));
      pDeleteAll.appendChild(document.createTextNode(' conversations, projects, scheduled tasks, connected plugins and settings, and stops any running '));
      pDeleteAll.appendChild(document.createTextNode('agents'));
      pDeleteAll.appendChild(document.createTextNode(". It can't be undone. Data in the desktop app and your Google account are not affected, and you can keep using "));
      pDeleteAll.appendChild(document.createTextNode('Antigravity'));
      pDeleteAll.appendChild(document.createTextNode(' afterwards.'));
      host.appendChild(pDeleteAll);

      const spanSubmitted = document.createElement('span');
      spanSubmitted.id = 'v2318-show-submitted';
      spanSubmitted.appendChild(document.createTextNode('Show submitted ('));
      spanSubmitted.appendChild(document.createTextNode('4'));
      spanSubmitted.appendChild(document.createTextNode(')'));
      host.appendChild(spanSubmitted);

      const spanNonAdmin = document.createElement('span');
      spanNonAdmin.id = 'v2318-hide-nonadmin';
      spanNonAdmin.appendChild(document.createTextNode('Hide non-admin ('));
      spanNonAdmin.appendChild(document.createTextNode('2'));
      spanNonAdmin.appendChild(document.createTextNode(')'));
      host.appendChild(spanNonAdmin);

      const spanHandler = document.createElement('span');
      spanHandler.id = 'v2318-handler';
      spanHandler.appendChild(document.createTextNode('Handler #'));
      spanHandler.appendChild(document.createTextNode('3'));
      host.appendChild(spanHandler);

      document.body.appendChild(host);
      await new Promise((r) => setTimeout(r, 60));

      const out = {
        sbNow: document.getElementById('v2318-sb-now').textContent,
        ovNow: document.getElementById('v2318-ov-now').textContent,
        proseNow: document.getElementById('v2318-prose-now').textContent,
        proseImport: document.getElementById('v2318-prose-import').textContent,
        proseSplit: document.getElementById('v2318-prose-split').textContent,
        saving: document.getElementById('v2318-saving').textContent,
        cookies: document.getElementById('v2318-cookies').textContent,
        transcribing: document.getElementById('v2318-transcribing').textContent,
        sendAfter: document.getElementById('v2318-send-after').textContent,
        ctrlSend: document.getElementById('v2318-ctrl-send').textContent,
        allowedDomains: document.getElementById('v2318-allowed-domains').textContent,
        sitesCookies: document.getElementById('v2318-sites-cookies').textContent,
        envVars: document.getElementById('v2318-env-vars').textContent,
        netSecrets: document.getElementById('v2318-net-secrets').textContent,
        preTool: document.getElementById('v2318-pre-tool').textContent,
        apiEnding: document.getElementById('v2318-api-ending').textContent,
        version: document.getElementById('v2318-version').textContent,
        composerPh: document.getElementById('v2318-composer-ph').textContent,
        btnImport: document.getElementById('v2318-btn-import').textContent,
        btnTrust: document.getElementById('v2318-btn-trust').textContent,
        pNoMatch: document.getElementById('v2318-p-nomatch').textContent,
        pPlugins: document.getElementById('v2318-p-plugins').textContent,
        pDeleteAll: document.getElementById('v2318-p-deleteall').textContent,
        showSubmitted: document.getElementById('v2318-show-submitted').textContent,
        hideNonAdmin: document.getElementById('v2318-hide-nonadmin').textContent,
        handler: document.getElementById('v2318-handler').textContent,
      };
      host.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v18 = v2318Check.result.value;
  assert.equal(v18.sbNow, '刚刚', '侧边栏新对话完成后显示的 volatile now 必须汉化为 刚刚');
  assert.equal(v18.ovNow, '刚刚', '概览页 · 相邻的 now 必须汉化为 刚刚');
  assert.equal(v18.proseNow, 'now', '正文 prose 内的 now 绝不可被误译');
  assert.equal(v18.proseImport, 'Import', '正文 prose 内的 Import 绝不可被误译');
  assert.equal(v18.proseSplit, 'No settings match \u201ckeep\u201d', '正文 prose 内的多文本节点 <p> 绝不可被误译');
  assert.equal(v18.saving, '正在保存...');
  assert.equal(v18.cookies, '正在加载 Cookie...');
  assert.equal(v18.transcribing, '正在转写音频...');
  assert.equal(v18.sendAfter, '在当前工具调用完成后立即发送。');
  assert.equal(v18.ctrlSend, 'Ctrl+Enter 立即发送');
  assert.equal(v18.allowedDomains, '允许的域名');
  assert.equal(v18.sitesCookies, '含 Cookie 的网站');
  assert.equal(v18.envVars, '环境变量');
  assert.equal(v18.netSecrets, '网络密钥');
  assert.equal(v18.preTool, '工具调用前 (Pre Tool Use)');
  assert.equal(v18.apiEnding, '已保存尾号为 9x2A 的 Gemini API 密钥');
  assert.equal(v18.version, '版本 2.38.0');
  assert.equal(v18.composerPh, '提问任何问题，使用 @ 提及');
  assert.equal(v18.btnImport, '导入');
  assert.equal(v18.btnTrust, '信任');
  assert.equal(v18.pNoMatch, '没有匹配“proxy”的设置');
  assert.equal(v18.pPlugins, '插件是打包的技能与 MCP 集合，用于帮助 Antigravity 中的智能体使用 Google 开发者产品. 您随时可以在设置中更改选择.');
  assert.ok(v18.pDeleteAll.includes('这将永久删除您的所有 Antigravity 会话'), `清空数据多文本段落应汉化，实际: ${v18.pDeleteAll}`);
  assert.equal(v18.showSubmitted, '显示已提交 (4)');
  assert.equal(v18.hideNonAdmin, '隐藏非管理员 (2)');
  assert.equal(v18.handler, '处理程序 #3');
  console.log('PASS [3c] v2.3.18 侧栏 now + Unicode 省略号 + 设置页多文本节点 <p> 与全量新增词条回归');

  // 3d. v2.3.20 新版 2.39.0 词条与 Settings Search 中文搜索联想回归
  const v20Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      const box = document.createElement('div');
      box.id = 'v20-check-box';
      box.innerHTML = [
        '<span id="v20-fork">Fork conversation</span>',
        '<span id="v20-pin">Pinned conversations</span>',
        '<span id="v20-limit">5-hour rolling limit</span>',
        '<span id="v20-key">Personal Gemini API Key</span>',
        '<input id="v20-ss-input" type="text" data-testid="settings-search-input" placeholder="Search settings" />',
      ].join('');
      document.body.appendChild(box);
      await new Promise((r) => setTimeout(r, 80));

      const input = document.getElementById('v20-ss-input');
      let firedInputCount = 0;
      input.addEventListener('input', () => { firedInputCount++; });
      input.focus();
      input.value = '配额';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));

      const pop = document.getElementById('kupa-settings-cn-suggest-pop');
      const popOpen = Boolean(pop && pop.classList.contains('open'));
      const firstText = pop?.querySelector('[data-kupa-ss-idx="0"]')?.textContent || '';

      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
      const appliedVal = input.value;
      const closedAfterEnter = Boolean(!pop || !pop.classList.contains('open'));

      const out = {
        fork: document.getElementById('v20-fork').textContent,
        pin: document.getElementById('v20-pin').textContent,
        limit: document.getElementById('v20-limit').textContent,
        key: document.getElementById('v20-key').textContent,
        popOpen,
        firstText,
        appliedVal,
        closedAfterEnter,
        firedInputCount,
      };
      box.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v20 = v20Check.result.value;
  assert.equal(v20.fork, '派生对话');
  assert.equal(v20.pin, '置顶对话');
  assert.equal(v20.limit, '5 小时滚动限额');
  assert.equal(v20.key, '个人 Gemini API 密钥');
  assert.equal(v20.popOpen, true, '设置搜索框输入中文必须弹出中文联想浮层');
  assert.ok(v20.firstText.includes('模型配额与用量') && v20.firstText.includes('quota'), `首条联想应匹配配额 -> quota，实际: ${v20.firstText}`);
  assert.equal(v20.appliedVal, 'quota', '回车应将匹配英文检索词写入设置搜索框');
  assert.equal(v20.closedAfterEnter, true, '选中联想词后浮层必须关闭');
  assert.ok(v20.firedInputCount >= 2, '回填英文检索词必须触发原生 input 事件驱动 React 筛选');
  console.log('PASS [3d] v2.3.20 2.39.0 词条与 Settings Search 中文搜索联想回归');

  // 3e. v2.7.1 Antigravity 2.40.0 新增词条（浏览器标签静音、回到顶部、侧栏内联插件、SSH 与新合作伙伴插件）回归
  const v240Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      const box = document.createElement('div');
      box.id = 'v240-check-box';
      box.innerHTML = [
        '<span id="v240-mute">Mute Tab</span>',
        '<span id="v240-unmute">Unmute Tab</span>',
        '<span id="v240-top">Scroll to top</span>',
        '<span id="v240-collapse">Collapse plugins</span>',
        '<span id="v240-ssh">Could not stop the SSH server</span>',
        '<p id="v240-whenever">Build and manage Whenever workflow automations from Antigravity: write and save workflows, turn them on, and read the results of past runs.</p>',
        '<p id="v240-appsec">Real-time SAST guardrails, supply chain package risk enrichment, and secrets/SCA scanning of agent file edits, powered by Palo Alto Networks Cortex AppSec.</p>',
      ].join('');
      document.body.appendChild(box);
      await new Promise((r) => setTimeout(r, 80));
      const out = {
        mute: document.getElementById('v240-mute').textContent,
        unmute: document.getElementById('v240-unmute').textContent,
        top: document.getElementById('v240-top').textContent,
        collapse: document.getElementById('v240-collapse').textContent,
        ssh: document.getElementById('v240-ssh').textContent,
        whenever: document.getElementById('v240-whenever').textContent,
        appsec: document.getElementById('v240-appsec').textContent,
      };
      box.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v240 = v240Check.result.value;
  assert.equal(v240.mute, '静音标签页');
  assert.equal(v240.unmute, '取消静音标签页');
  assert.equal(v240.top, '回到顶部');
  assert.equal(v240.collapse, '收起插件');
  assert.equal(v240.ssh, '无法停止 SSH 服务端');
  assert.ok(v240.whenever.includes('Whenever') && v240.whenever.includes('工作流自动化'), `Whenever 简介应汉化: ${v240.whenever}`);
  assert.ok(v240.appsec.includes('Cortex AppSec') && v240.appsec.includes('实时 SAST 安全护栏'), `Cortex AppSec 简介应汉化: ${v240.appsec}`);
  console.log('PASS [3e] v2.7.1 Antigravity 2.40.0 新增词条与合作伙伴插件汉化回归');

  // 3f. v2.8.0 Antigravity 2.41.0 新增词条（本地文件定位、刷新套餐/配额、Google Drive、企业白名单、新合作伙伴插件）回归
  const v241Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      const box = document.createElement('div');
      box.id = 'v241-check-box';
      box.innerHTML = [
        '<span id="v241-reveal">Reveal</span>',
        '<span id="v241-reveal-exp">Reveal in Explorer</span>',
        '<span id="v241-reveal-fm">Reveal in File Manager</span>',
        '<span id="v241-refresh-pq">Refresh plan and quota</span>',
        '<span id="v241-gdrive">Continue with Google Drive</span>',
        '<span id="v241-upload-lim">File upload limit exceeded</span>',
        '<span id="v241-org-ok">Approved by organization</span>',
        '<span id="v241-org-blk">Blocked by organization</span>',
        '<span id="v241-open-br">Open Browser</span>',
        '<span id="v241-open-sp">Open side panel</span>',
        '<p id="v241-firecrawl">Search and access more data. Search the web, scrape any page into clean Markdown or structured data, and interact with live pages through hosted Firecrawl MCP.</p>',
        '<p id="v241-obsidian">Work with local Obsidian vaults using the Obsidian CLI and skills for Markdown, Bases, Canvas, Sync and Publish, web extraction, and templates.</p>',
        '<p id="v241-bird">Bird is the communications infrastructure AI agents operate: email, SMS, and WhatsApp Business, with a delivery timestamp or the exact failure reason.</p>',
        '<p id="v241-solve">Search patent publications and non-patent literature, check patent status, and look up patent law and standards with Solve Intelligence.</p>',
      ].join('');
      document.body.appendChild(box);
      await new Promise((r) => setTimeout(r, 80));
      const out = {
        reveal: document.getElementById('v241-reveal').textContent,
        revealExp: document.getElementById('v241-reveal-exp').textContent,
        revealFm: document.getElementById('v241-reveal-fm').textContent,
        refreshPq: document.getElementById('v241-refresh-pq').textContent,
        gdrive: document.getElementById('v241-gdrive').textContent,
        uploadLim: document.getElementById('v241-upload-lim').textContent,
        orgOk: document.getElementById('v241-org-ok').textContent,
        orgBlk: document.getElementById('v241-org-blk').textContent,
        openBr: document.getElementById('v241-open-br').textContent,
        openSp: document.getElementById('v241-open-sp').textContent,
        firecrawl: document.getElementById('v241-firecrawl').textContent,
        obsidian: document.getElementById('v241-obsidian').textContent,
        bird: document.getElementById('v241-bird').textContent,
        solve: document.getElementById('v241-solve').textContent,
      };
      box.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v241 = v241Check.result.value;
  assert.equal(v241.reveal, '打开所在位置');
  assert.equal(v241.revealExp, '在资源管理器中显示');
  assert.equal(v241.revealFm, '在文件管理器中显示');
  assert.equal(v241.refreshPq, '刷新套餐与配额');
  assert.equal(v241.gdrive, '通过 Google Drive 继续');
  assert.equal(v241.uploadLim, '超出文件上传限制');
  assert.equal(v241.orgOk, '组织已批准');
  assert.equal(v241.orgBlk, '已被组织拦截');
  assert.equal(v241.openBr, '打开浏览器');
  assert.equal(v241.openSp, '打开侧边面板');
  assert.ok(v241.firecrawl.includes('Firecrawl MCP') && v241.firecrawl.includes('搜索并获取更多网页数据'), `Firecrawl 简介应汉化: ${v241.firecrawl}`);
  assert.ok(v241.obsidian.includes('Obsidian') && v241.obsidian.includes('知识库'), `Obsidian 简介应汉化: ${v241.obsidian}`);
  assert.ok(v241.bird.includes('Bird') && v241.bird.includes('通信基础设施'), `Bird 简介应汉化: ${v241.bird}`);
  assert.ok(v241.solve.includes('Solve Intelligence') && v241.solve.includes('专利公开文献'), `Solve Intelligence 简介应汉化: ${v241.solve}`);
  console.log('PASS [3f] v2.8.0 Antigravity 2.41.0 新增词条与 4 个合作伙伴插件汉化回归');

  // 3g. v2.8.1 Antigravity 2.42.0 新增词条（分区设置、待审核插件、MCP参数展开、图片缩放、自动化卡片、语音听写、20条市场插件）与设置搜索新分区回归
  const v242Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      const box = document.createElement('div');
      box.id = 'v242-check-box';
      box.innerHTML = [
        '<span id="v242-prefs">Preferences</span>',
        '<span id="v242-review">Needs review</span>',
        '<span id="v242-args">Show tool arguments</span>',
        '<span id="v242-zoomin">Zoom in</span>',
        '<span id="v242-zoomrst">Reset zoom</span>',
        '<span id="v242-tz">Timezone</span>',
        '<span id="v242-dir">Text direction</span>',
        '<span id="v242-upload">Approve upload</span>',
        '<span id="v242-voice">Voice dictation</span>',
        '<span id="v242-relaunch">Inactive — Relaunch to apply</span>',
        '<p id="v242-algolia">Search current public developer documentation for libraries, frameworks, SDKs, and APIs, and get relevant excerpts with source links.</p>',
        '<p id="v242-tripo">Generate and edit 3D models from text or images, including texturing, segmentation, rigging and animation, for games, apps and 3D printing with the Tripo API.</p>',
        '<p id="v242-gemini-api">Build applications and shell workflows with the Gemini Interactions API, Decisions API, Live API, Genie 4 interactive worlds, and Gemini API CLI, including text, image, video, speech, and music generation, managed agents, and real-time multimodal streaming.</p>',
        '<p id="v242-kling">Create and edit images with Kling Image 4.0, generate Kling 4.0 and Flash videos with supported HDR settings, reuse Elements, and track tasks.</p>',
        '<input id="v242-settings-search" data-testid="settings-search-input" aria-label="Search settings" type="text" />',
      ].join('');
      document.body.appendChild(box);
      await new Promise((r) => setTimeout(r, 80));

      const sInput = document.getElementById('v242-settings-search');
      sInput.focus();
      sInput.value = '语音';
      sInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const pop = document.getElementById('kupa-settings-cn-suggest-pop');
      const voiceSuggest = pop ? pop.textContent : '';

      sInput.value = '权限';
      sInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const permSuggest = pop ? pop.textContent : '';

      const out = {
        prefs: document.getElementById('v242-prefs').textContent,
        review: document.getElementById('v242-review').textContent,
        args: document.getElementById('v242-args').textContent,
        zoomin: document.getElementById('v242-zoomin').textContent,
        zoomrst: document.getElementById('v242-zoomrst').textContent,
        tz: document.getElementById('v242-tz').textContent,
        dir: document.getElementById('v242-dir').textContent,
        upload: document.getElementById('v242-upload').textContent,
        voice: document.getElementById('v242-voice').textContent,
        relaunch: document.getElementById('v242-relaunch').textContent,
        algolia: document.getElementById('v242-algolia').textContent,
        tripo: document.getElementById('v242-tripo').textContent,
        geminiApi: document.getElementById('v242-gemini-api').textContent,
        kling: document.getElementById('v242-kling').textContent,
        voiceSuggest,
        permSuggest,
      };
      box.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v242 = v242Check.result.value;
  assert.equal(v242.prefs, '偏好设置');
  assert.equal(v242.review, '待审核');
  assert.equal(v242.args, '显示工具参数');
  assert.equal(v242.zoomin, '放大');
  assert.equal(v242.zoomrst, '重置缩放');
  assert.equal(v242.tz, '时区');
  assert.equal(v242.dir, '文本方向');
  assert.equal(v242.upload, '批准上传');
  assert.equal(v242.voice, '语音听写');
  assert.equal(v242.relaunch, '未生效 — 重新启动以应用');
  assert.ok(v242.algolia.includes('公开开发者文档'), `Algolia 简介应汉化: ${v242.algolia}`);
  assert.ok(v242.tripo.includes('3D 模型') && v242.tripo.includes('Tripo API'), `Tripo 3D 简介应汉化: ${v242.tripo}`);
  assert.ok(v242.geminiApi.includes('Genie 4 交互式世界') && v242.geminiApi.includes('音乐生成'), `Gemini API 新简介应汉化: ${v242.geminiApi}`);
  assert.ok(v242.kling.includes('Kling Image 4.0') && v242.kling.includes('追踪任务进度'), `Kling AI 简介应汉化: ${v242.kling}`);
  assert.ok(v242.voiceSuggest.includes('偏好设置 › 语音'), `2.42.0 设置搜索应展示 偏好设置 › 语音: ${v242.voiceSuggest}`);
  assert.ok(v242.permSuggest.includes('智能体 › 权限'), `2.42.0 设置搜索应展示 智能体 › 权限: ${v242.permSuggest}`);
  console.log('PASS [3g] v2.8.1 Antigravity 2.42.0 新增词条、20 条市场插件与设置搜索分区回归');

  // 3h. v2.9.2 Antigravity 2.43.0 适配：Usage 上下文消歧（设置=用量 vs 插件文档=使用方法）、新增词条与 41 条市场插件简介、设置搜索 Models/Usage 拆分回归
  const v243Check = await send('Runtime.evaluate', {
    expression: `(async () => {
      const box = document.createElement('div');
      box.id = 'v243-check-box';
      box.innerHTML = [
        '<nav><button id="v243-settings-usage">Usage</button></nav>',
        '<div class="prose"><h2 id="v243-readme-usage">Usage</h2></div>',
        '<span id="v243-trust">Workspace Trust</span>',
        '<span id="v243-restricted">Restricted Mode</span>',
        '<span id="v243-wrap">Word Wrap</span>',
        '<span id="v243-wall">Home wallpaper</span>',
        '<span id="v243-shelf">Robotics &amp; Hardware Engineering</span>',
        '<p id="v243-cad">3D mechanical &amp; electrical CAD, PCB layout, FEA, CFD, thermal, and circuit simulation with an interactive 3D STEP/STL/GLB viewer. Build parametric parts and assemblies, run real physics solvers, and automate DFM checks.</p>',
        '<p id="v243-zapier">Automate workflows across 10,000+ apps. Run one-off actions or build automations for YouTube, Instagram, Gmail, Facebook Pages, LinkedIn, Slack, Pinterest.</p>',
        '<input id="v243-settings-search" data-testid="settings-search-input" aria-label="Search settings" type="text" />',
      ].join('');
      document.body.appendChild(box);
      await new Promise((r) => setTimeout(r, 80));

      const sInput = document.getElementById('v243-settings-search');
      sInput.focus();
      sInput.value = '用量';
      sInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const pop = document.getElementById('kupa-settings-cn-suggest-pop');
      const usageSuggest = pop ? pop.textContent : '';

      sInput.value = '编排器';
      sInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const modelsSuggest = pop ? pop.textContent : '';

      sInput.value = '信任';
      sInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const trustSuggest = pop ? pop.textContent : '';

      const out = {
        settingsUsage: document.getElementById('v243-settings-usage').textContent,
        readmeUsage: document.getElementById('v243-readme-usage').textContent,
        trust: document.getElementById('v243-trust').textContent,
        restricted: document.getElementById('v243-restricted').textContent,
        wrap: document.getElementById('v243-wrap').textContent,
        wall: document.getElementById('v243-wall').textContent,
        shelf: document.getElementById('v243-shelf').textContent,
        cad: document.getElementById('v243-cad').textContent,
        zapier: document.getElementById('v243-zapier').textContent,
        usageSuggest,
        modelsSuggest,
        trustSuggest,
      };
      box.remove();
      return out;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const v243 = v243Check.result.value;
  assert.equal(v243.settingsUsage, '用量', `设置侧栏 Usage 应译为 用量: ${v243.settingsUsage}`);
  assert.equal(v243.readmeUsage, '使用方法', `插件 Markdown 标题 Usage 应保留 使用方法: ${v243.readmeUsage}`);
  assert.equal(v243.trust, '工作区信任');
  assert.equal(v243.restricted, '受限模式');
  assert.equal(v243.wrap, '自动换行');
  assert.equal(v243.wall, '主页壁纸');
  assert.equal(v243.shelf, '机器人与硬件工程');
  assert.ok(v243.cad.includes('交互式 3D') && v243.cad.includes('DFM'), `CAD and Simulation 简介应汉化: ${v243.cad}`);
  assert.ok(v243.zapier.includes('10,000') && v243.zapier.includes('自动化工作流'), `Zapier 简介应汉化: ${v243.zapier}`);
  assert.ok(v243.usageSuggest.includes('智能体 › 用量'), `2.43.0 设置搜索应展示 智能体 › 用量: ${v243.usageSuggest}`);
  assert.ok(v243.modelsSuggest.includes('智能体 › 模型'), `2.43.0 设置搜索应展示 智能体 › 模型: ${v243.modelsSuggest}`);
  assert.ok(v243.trustSuggest.includes('工作区信任'), `2.43.0 设置搜索应包含工作区信任: ${v243.trustSuggest}`);
  console.log('PASS [3h] v2.9.2 Antigravity 2.43.0 Usage 消歧、新增词条、市场插件简介与设置拆分回归');

  // 4. Test __agCnLocalizationDestroy lifecycle & clean re-mount without duplicate observers
  await send('Runtime.evaluate', {
    expression: `(() => {
      window.__agCnLocalizationDestroy();
      const el = document.createElement('div');
      el.id = 'dyn-after-destroy';
      el.textContent = 'Leaving Soon';
      document.body.appendChild(el);
    })()`,
    returnByValue: true,
  });
  await new Promise((r) => setTimeout(r, 80));
  const afterDestroy = await send('Runtime.evaluate', {
    expression: `({
      text: document.getElementById('dyn-after-destroy').textContent,
      cmsUseNative: window.__mockCmsState.cms.useNativeMenu,
      cmsRegGet: window.__mockCmsState.reg.get('contextMenuSystem').useNativeMenu,
      normalDispatch: window.__mockCmsState.normalDispatchCalls,
      nativeOnlyDispatch: window.__mockCmsState.nativeOnlyDispatchCalls,
    })`,
    returnByValue: true,
  });
  assert.equal(afterDestroy.result.value.text, 'Leaving Soon', '销毁后 observer 必须已断开，不再修改新节点');
  assert.equal(afterDestroy.result.value.cmsUseNative, true, '销毁后必须恢复 useNativeMenu 为原值 true');
  assert.equal(afterDestroy.result.value.cmsRegGet, true, '销毁后 reg.get 必须恢复原始方法');
  assert.equal(afterDestroy.result.value.normalDispatch, 2, '销毁后应刷新右键容器恢复原生菜单');
  assert.equal(afterDestroy.result.value.nativeOnlyDispatch, 0, '销毁后同样不得触发 nativeOnly 容器');

  // Re-inject & verify fresh translation works
  await send('Runtime.evaluate', { expression: locJs, returnByValue: true });
  await new Promise((r) => setTimeout(r, 80));
  const afterReinject = await send('Runtime.evaluate', {
    expression: `(() => {
      const el2 = document.createElement('div');
      el2.id = 'dyn-after-reinject';
      el2.textContent = 'Waiting for subagents';
      document.body.appendChild(el2);
      return {
        text: document.getElementById('dyn-after-destroy').textContent,
        cmsUseNative: window.__mockCmsState.cms.useNativeMenu,
      };
    })()`,
    returnByValue: true,
  });
  assert.equal(afterReinject.result.value.text, '即将下线');
  assert.equal(afterReinject.result.value.cmsUseNative, false, '重新注入后应再次切回 DOM 汉化右键菜单');
  await new Promise((r) => setTimeout(r, 80));
  const afterReinjectMut = await send('Runtime.evaluate', {
    expression: `document.getElementById('dyn-after-reinject').textContent`,
    returnByValue: true,
  });
  assert.equal(afterReinjectMut.result.value, '正在等待子智能体');
  console.log('PASS [4] __agCnLocalizationDestroy 完整还原原生菜单与无泄漏热重载校验');

  // 5. Prototype-level Doa interception test: survive Mendel async flag reload creating a brand-new FeatureRegistry instance!
  const protoCheck = await send('Runtime.evaluate', {
    expression: `(() => {
      window.__agCnLocalizationDestroy();
      class MockDoa {
        constructor(useNative) {
          this._useNative = useNative;
          this.getCache = new Map();
        }
        get(k) {
          if (this.getCache.has(k)) return this.getCache.get(k);
          const v = k === 'contextMenuSystem' ? { enabled: true, useNativeMenu: this._useNative } : null;
          this.getCache.set(k, v);
          return v;
        }
      }
      function MockFeatureProviderHost() { return 'customFlagOverrides onDidChange'; }
      let providerBumps = 0;
      const hostFiber = {
        type: MockFeatureProviderHost,
        memoizedState: {
          memoizedState: 0,
          queue: { dispatch(fn) { providerBumps += 1; this._last = typeof fn === 'function' ? fn(0) : fn; } },
          next: null,
        },
      };
      const initialReg = new MockDoa(false); // 启动初期 Mendel flags 未就绪
      const providerFiber = {
        type: {},
        return: hostFiber,
        memoizedProps: { value: initialReg },
        child: null,
        sibling: null,
      };
      document.getElementById('root')['__reactContainer$test'] = providerFiber;
      window.__mockDoaCtx = { MockDoa, providerFiber, getBumps: () => providerBumps };
      return true;
    })()`,
    returnByValue: true,
  });
  assert.equal(protoCheck.result.value, true);

  await send('Runtime.evaluate', { expression: locJs, returnByValue: true });
  const afterMendelReload = await send('Runtime.evaluate', {
    expression: `(() => {
      const { MockDoa, getBumps } = window.__mockDoaCtx;
      // 模拟 300ms 后 Mendel flags 到达，Foa.Provider 重新构造全新 new Doa(useNative=true)
      const freshRegAfterMendel = new MockDoa(true);
      const cms1 = freshRegAfterMendel.get('contextMenuSystem');
      const cms2 = freshRegAfterMendel.get('contextMenuSystem');
      const bumpsOnInject = getBumps();
      window.__agCnLocalizationDestroy();
      const freshRegAfterDestroy = new MockDoa(true);
      const cmsAfterDestroy = freshRegAfterDestroy.get('contextMenuSystem');
      const bumpsAfterDestroy = getBumps();
      return {
        useNativeAfterMendel: cms1.useNativeMenu,
        enabledAfterMendel: cms1.enabled,
        referentiallyStable: cms1 === cms2,
        bumpsOnInject,
        useNativeAfterDestroy: cmsAfterDestroy.useNativeMenu,
        bumpsAfterDestroy,
      };
    })()`,
    returnByValue: true,
  });
  const pc = afterMendelReload.result.value;
  assert.equal(pc.useNativeAfterMendel, false, 'Mendel 异步重载新建 Doa 实例后必须仍强制 useNativeMenu=false');
  assert.equal(pc.enabledAfterMendel, true, '必须保留 contextMenuSystem.enabled=true');
  assert.equal(pc.referentiallyStable, true, '同一对象重复调用 get("contextMenuSystem") 必须保持引用稳定');
  assert.equal(pc.bumpsOnInject, 1, '注入时应触发一次 FeatureProvider 刷新以覆盖全树组件');
  assert.equal(pc.useNativeAfterDestroy, true, '销毁后新建 Doa 实例必须恢复原生 useNativeMenu=true');
  assert.equal(pc.bumpsAfterDestroy, 2, '销毁时应再次触发 FeatureProvider 刷新还原全树组件');
  console.log('PASS [5] Doa 原型级拦截免疫 Mendel 异步重建实例与无损还原校验');

  // Test 6: context_monitor.js 开启时自动隐藏 2.38.0 原生重复上下文圆环，卸载时立刻无损恢复
  const ctxMod = require(path.join(PLUGIN_ROOT, 'vendor', 'antigravity-desktop-cn', 'context_monitor.js'));
  const ctxInject = await send('Runtime.evaluate', {
    expression: `(() => {
      const btn = document.getElementById('v238-native-indicator');
      const beforeDisplay = getComputedStyle(btn).display;
      window.__agCtxBridge = { getMetrics: async () => ({ status: 'idle' }) };
      window.__kupadeskDesktopBridge = { invoke: async () => ({ ok: true, data: {} }) };
      ${ctxMod.RENDERER_INJECT_SOURCE}
      const whileMountedDisplay = getComputedStyle(btn).display;
      const hasHideStyle = Boolean(document.getElementById('ag-ctx-hide-native-indicator'));
      window.__agCtxMonitorDestroy();
      const afterDestroyDisplay = getComputedStyle(btn).display;
      const hideStyleAfterDestroy = Boolean(document.getElementById('ag-ctx-hide-native-indicator'));
      return { beforeDisplay, whileMountedDisplay, hasHideStyle, afterDestroyDisplay, hideStyleAfterDestroy };
    })()`,
    returnByValue: true,
  });
  const cm = ctxInject.result?.value;
  assert.ok(cm, 'context_monitor 隐藏测试执行异常: ' + JSON.stringify(ctxInject));
  assert.notEqual(cm.beforeDisplay, 'none', '注入前原生圆环应可见');
  assert.equal(cm.hasHideStyle, true, '注入后应挂载专属隐藏样式');
  assert.equal(cm.whileMountedDisplay, 'none', '开启我们上下文监控时必须隐藏重复的官方原生圆环');
  assert.equal(cm.hideStyleAfterDestroy, false, '热卸载后必须移除隐藏样式');
  assert.notEqual(cm.afterDestroyDisplay, 'none', '热卸载后官方原生圆环必须立刻无损恢复可见');
  console.log('PASS [6] context_monitor.js 自动隐藏 2.38.0 官方重复圆环与热卸载无损恢复校验');

  // Test 7: v2.3.16 P0-9 / P0-10 / P1 / P2 性能与生命周期回归（无界 textContent 零穿透、动态工具组缓存刷新、attachShadow 二次包裹销毁防复活、plugin:// 蜂群探测缓存）
  await send('Runtime.evaluate', { expression: locJs, returnByValue: true });
  const perfRegCheck = await send('Runtime.evaluate', {
    expression: `(async () => {
      // (a) P0-10: 大容器上挂载 textContent 读取探针，验证高频短词/数字/双语按钮/History/now/?help/and/plugin 绝不触发大容器无界 textContent
      const bigHost = document.createElement('div');
      bigHost.id = 'perf-big-host';
      for (let i = 0; i < 300; i++) {
        const p = document.createElement('p');
        p.textContent = 'Long conversation payload paragraph number ' + i + ' with filler words.';
        bigHost.appendChild(p);
      }
      let bigHostTextReads = 0;
      const origDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
      Object.defineProperty(bigHost, 'textContent', {
        configurable: true,
        get() { bigHostTextReads += 1; return origDesc.get.call(this); },
        set(v) { return origDesc.set.call(this, v); }
      });
      document.body.appendChild(bigHost);
      await new Promise((r) => setTimeout(r, 40));

      bigHostTextReads = 0;
      const triggerBox = document.createElement('div');
      triggerBox.innerHTML = [
        '<button id="p10-bi">设置 (Ctrl+,)</button>',
        '<span id="p10-num">12</span>',
        '<span id="p10-files">files</span>',
        '<button id="p10-hist"><svg></svg><span>History</span></button>',
        '<span id="p10-now" class="text-xs">now</span>',
        '<span id="p10-q">?help</span>',
        '<span id="p10-plugin">plugin</span>',
        '<span id="p10-and-a">Foo</span><span>and</span><span id="p10-and-b">Bar</span>',
      ].join('');
      bigHost.appendChild(triggerBox);
      await new Promise((r) => setTimeout(r, 60));
      const readsAfterTriggers = bigHostTextReads;

      // (a2) 验证有界容器内合法文案仍准确汉化（Terms of Service and Privacy Policy + 问卷双语选项）
      const smallChecks = document.createElement('div');
      smallChecks.innerHTML = [
        '<div id="p10-legal"><a>Terms of Service</a> and <a>Google Privacy Policy</a></div>',
        '<div id="p10-qcard"><span>1 of 2</span><button id="p10-qopt">仅当前项目 (Current project)</button><button>Skip</button><button>Continue</button></div>',
      ].join('');
      document.body.appendChild(smallChecks);
      await new Promise((r) => setTimeout(r, 60));
      const legalText = smallChecks.querySelector('#p10-legal').textContent;
      const qOptText = smallChecks.querySelector('#p10-qopt').textContent;

      // (b) P0-9: 工具组头动态插入后 domMutationEpoch 刷新缓存，活动标题与步骤仍精准汉化
      const dynTgWrap = document.createElement('div');
      const dynTgHead = document.createElement('div');
      const dynTgBody = document.createElement('div');
      const dynTgStep = document.createElement('span');
      dynTgStep.textContent = 'Reading perf.js';
      dynTgBody.appendChild(dynTgStep);
      dynTgWrap.appendChild(dynTgHead);
      dynTgWrap.appendChild(dynTgBody);
      document.body.appendChild(dynTgWrap);
      await new Promise((r) => setTimeout(r, 40));
      const tgBtn = document.createElement('button');
      tgBtn.setAttribute('data-testid', 'tool-group-collapsible');
      tgBtn.textContent = 'Explored 2 files, ran 1 command';
      dynTgHead.appendChild(tgBtn);
      dynTgStep.firstChild.nodeValue = 'Editing perf.js';
      await new Promise((r) => setTimeout(r, 60));
      const dynTgHeadText = tgBtn.textContent;
      const dynTgStepText = dynTgStep.textContent;

      // (c) P2: Element.prototype.attachShadow 被外层二次包裹后执行 __agCnLocalizationDestroy()，新 ShadowRoot 绝不可复活旧 observer
      const prevAttach = Element.prototype.attachShadow;
      const outerWrapper = function() { return prevAttach.apply(this, arguments); };
      Element.prototype.attachShadow = outerWrapper;
      window.__agCnLocalizationDestroy();
      const shadowHost = document.createElement('div');
      document.body.appendChild(shadowHost);
      const sr = shadowHost.attachShadow({ mode: 'open' });
      const srDiv = document.createElement('div');
      srDiv.textContent = 'Leaving Soon';
      sr.appendChild(srDiv);
      await new Promise((r) => setTimeout(r, 60));
      const shadowTextAfterDestroy = srDiv.textContent;
      // 还原外层测试包装
      if (Element.prototype.attachShadow === outerWrapper) {
        Element.prototype.attachShadow = prevAttach;
      }

      bigHost.remove();
      smallChecks.remove();
      dynTgWrap.remove();
      shadowHost.remove();
      return { readsAfterTriggers, legalText, qOptText, dynTgHeadText, dynTgStepText, shadowTextAfterDestroy };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  const pr = perfRegCheck.result?.value;
  assert.ok(pr, '性能回归测试执行异常: ' + JSON.stringify(perfRegCheck));
  assert.equal(pr.readsAfterTriggers, 0, 'P0-10: 高频触发词绝不可穿透到大容器执行无界 textContent 读取');
  assert.equal(pr.legalText.replace(/\s+/g, ' ').trim(), '服务条款 及 Google 隐私政策', 'P0-10: 有界容器内 Terms of Service and Google Privacy Policy 应正常汉化');
  assert.equal(pr.qOptText, '仅当前项目', 'P0-10: 有界问卷卡片内双语选项应正常剥离英文后缀');
  assert.equal(pr.dynTgHeadText, '已浏览 2 个文件，已执行 1 条命令', 'P0-9: 工具组标题应准确汉化');
  assert.equal(pr.dynTgStepText, '正在编辑 perf.js', 'P0-9: 动态新增工具组头后必须刷新上下文缓存并准确汉化步骤');
  assert.equal(pr.shadowTextAfterDestroy, 'Leaving Soon', 'P2: attachShadow 被二次包裹后销毁绝不可复活旧 MutationObserver');

  // (d) P1/P2 VM 回归：验证冷启动零运行期动态 new RegExp 编译、属性回声零重扫、plugin:// 非蜂群文档 getElementById 缓存生效
  const vmPerfCheck = (() => {
    let getElByIdCalls = 0;
    let dynRegExpCalls = 0;
    let initDone = false;
    const OrigRE = RegExp;
    function CountingRE(a, b) {
      if (initDone) dynRegExpCalls += 1;
      return new OrigRE(a, b);
    }
    CountingRE.prototype = OrigRE.prototype;
    const NodeC = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 };
    const makeEl = (tag, attrs = {}) => {
      const el = {
        nodeType: 1, tagName: tag.toUpperCase(), childNodes: [], children: [],
        parentNode: null, parentElement: null, className: attrs.class || '', id: attrs.id || '',
        _attrs: new Map(Object.entries(attrs)),
        classList: { contains: () => false, add: () => {} },
        hasAttributes() { return this._attrs.size > 0; },
        getAttribute(k) { return k === 'class' ? (this.className || null) : k === 'id' ? (this.id || null) : (this._attrs.has(k) ? this._attrs.get(k) : null); },
        hasAttribute(k) { return this._attrs.has(k); },
        setAttribute(k, v) { this._attrs.set(k, String(v)); },
        appendChild(c) {
          c.parentNode = this; c.parentElement = this; this.childNodes.push(c);
          if (c.nodeType === 1) this.children.push(c);
          return c;
        },
        get firstChild() { return this.childNodes[0] || null; },
        get firstElementChild() { return this.children[0] || null; },
        get lastElementChild() { return this.children[this.children.length - 1] || null; },
        get previousElementSibling() { return null; },
        get nextElementSibling() { return null; },
        get previousSibling() { return null; },
        get nextSibling() { return null; },
        getRootNode() { return doc; },
        matches() { return false; },
        closest() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
      };
      return el;
    };
    const body = makeEl('body');
    const wrap = makeEl('div', { class: 'list' });
    body.appendChild(wrap);
    for (let i = 0; i < 60; i++) {
      const btn = makeEl('button', { 'aria-label': 'Settings', title: 'Close' });
      btn.appendChild({ nodeType: 3, nodeValue: 'Unmatched English item #' + i, parentNode: null, parentElement: null, childNodes: [], getRootNode: () => doc });
      wrap.appendChild(btn);
    }
    let obsCb = null;
    const doc = {
      body, documentElement: makeEl('html'), readyState: 'complete',
      getElementById() { getElByIdCalls += 1; return null; },
      addEventListener() {}, removeEventListener() {},
    };
    const sb = {
      Node: NodeC, document: doc,
      window: { addEventListener() {}, removeEventListener() {} },
      location: { protocol: 'plugin:', hostname: '' },
      Element: { prototype: { attachShadow: () => ({}) } },
      MutationObserver: class { constructor(cb) { obsCb = cb; } observe() {} disconnect() {} },
      setTimeout: () => 1, clearTimeout: () => {},
      RegExp: CountingRE, console,
    };
    sb.globalThis = sb;
    vm.runInNewContext(locJs, sb);
    initDone = true;
    // 模拟 60 个按钮属性变更回声与新增未匹配节点
    const extra = makeEl('div');
    for (let i = 0; i < 20; i++) {
      const b = makeEl('button', { 'aria-label': 'Settings', title: 'Close' });
      b.appendChild({ nodeType: 3, nodeValue: 'Custom label ' + i, parentNode: null, parentElement: null, childNodes: [], getRootNode: () => doc });
      extra.appendChild(b);
    }
    wrap.appendChild(extra);
    obsCb([{ type: 'childList', addedNodes: [extra], removedNodes: [] }]);
    obsCb(extra.children.map((b) => ({ type: 'attributes', target: b, attributeName: 'aria-label' })));
    return { getElByIdCalls, dynRegExpCalls, sampleAria: extra.children[0].getAttribute('aria-label') };
  })();
  assert.equal(vmPerfCheck.sampleAria, '设置', 'P1: 属性 O(1) 词典前置仍应准确翻译');
  assert.equal(vmPerfCheck.dynRegExpCalls, 0, 'P1: 热路径运行期严禁再动态编译 new RegExp');
  assert.ok(vmPerfCheck.getElByIdCalls <= 12, `P2: plugin:// 非蜂群文档 isSwarmBoardDocument 应命中缓存，实际 getElementById=${vmPerfCheck.getElByIdCalls}`);
  console.log('PASS [7] v2.3.16 P0-9/P0-10/P1/P2 性能与热重载回归校验');
} finally {
  ws.close();
  edgeProc.kill();
  server.close();
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}

console.log('ALL 7/7 2.38 CN LOCALIZATION & NATIVE INDICATOR TESTS PASSED');

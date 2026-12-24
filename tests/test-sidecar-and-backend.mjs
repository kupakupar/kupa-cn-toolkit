import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT, toFileUrl } from './_helpers.mjs';

const { createSidecarController } = await import(toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/controller.mjs')));
const { createLoopbackBridgeServer, readBridgeInfo } = await import(
  toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/bridge-server.mjs'))
);
const { createTitleCoordinator } = await import(
  toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/title-coordinator.mjs'))
);
const { probeTcpEndpoint } = await import(toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/ls-watchdog.mjs')));
const quotaUsage = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/quota-usage.mjs')));
const quotaParser = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/quota-parser.mjs')));
const usageAggregator = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/usage-aggregator.mjs')));
const brainCleaner = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/brain-cleaner.mjs')));
const convExporter = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/conversation-exporter.mjs')));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-backend-test-'));

try {
  // =========================================================================
  // Part 1: Sidecar Controller (ETag, cn.settings -> CDP sync, brain.clean token guard)
  // =========================================================================
  {
    let curState = {
      enableFileReveal: true,
      enablePromptPresets: true,
      autoTranslateThinking: true,
    };
    let reinjectCalls = 0;

    const fakeCnCore = {
      readState: () => ({ ...curState }),
      inspectEnvironment: () => ({ state: { ...curState }, platform: process.platform }),
      updateSettings: (patch) => {
        curState = { ...curState, ...patch };
        return { state: { ...curState }, platform: process.platform };
      },
    };

    const fakeCdp = {
      getStatus: () => ({ mode: 'cdp', connected: true, port: 9222, attachedCount: 1 }),
      reinjectAll: async () => {
        reinjectCalls++;
        return { ok: true };
      },
      invalidateBundleCache: () => {},
    };

    const ctrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cnCore: fakeCnCore,
      getCdpInjector: () => fakeCdp,
      getLsConfigFn: () => ({ addr: '', csrf: '' }),
    });

    // State ETag caching
    const s1 = await ctrl.handlePanelAction('state', {});
    assert.ok(s1.etag, '首次 state 必须生成有效 etag');
    assert.equal(s1.cnToolkit.state.enableFileReveal, true);

    const s2 = await ctrl.handlePanelAction('state', { etag: s1.etag });
    assert.deepEqual(s2, { unchanged: true, etag: s1.etag }, 'ETag 命中时应返回 unchanged: true');

    // cn.settings turning off enableFileReveal (v3.0.0 全部剩余 CDP 模块均可热同步卸载，无需重载)
    const saved = await ctrl.handlePanelAction('cn.settings', {
      enableFileReveal: false,
    });
    assert.equal(saved.needsReload, false, 'v3.0.0 关闭文件右键定位应热卸载且 needsReload: false');
    assert.equal(reinjectCalls, 1, 'CDP 关键设置变更必须触发 reinjectAll');
    assert.notEqual(saved.etag, s1.etag, '状态变更后 etag 必须变化');

    // Retired actions must reject with unknown_action
    for (const retiredAct of ['cn.action', 'cn.models', 'desktop.install', 'desktop.uninstall', 'thought.translateModel']) {
      await assert.rejects(
        () => ctrl.handlePanelAction(retiredAct, {}),
        (err) => err.code === 'unknown_action' && err.httpStatus === 400,
        `已退役操作 ${retiredAct} 必须拒绝`
      );
    }

    // brain.clean live run without scanToken must reject
    await assert.rejects(
      () => ctrl.handlePanelAction('brain.clean', { dryRun: false, scanToken: '' }),
      (err) => err.code === 'brain_clean_failed' && /预览令牌/.test(err.message),
      '非 dryRun 脑区清理缺少 scanToken 必须被拒绝'
    );

    // unknown action error contract
    await assert.rejects(
      () => ctrl.handlePanelAction('nonexistent.action', {}),
      (err) => err.code === 'unknown_action' && err.httpStatus === 400
    );
    console.log('Part 1 (Sidecar Controller 状态/同步/安全守卫) 通过 ✓');
  }

  // =========================================================================
  // Part 2: Loopback Bridge Server (auth, 404, 413 declared & chunked, valid UTF-8 chunk split)
  // =========================================================================
  {
    const dataDir = path.join(tmpRoot, 'bridge-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const bridge = createLoopbackBridgeServer({
      getDataDirFn: () => dataDir,
      maxBodyBytes: 128,
      onAction: async (action, data) => ({ echoedAction: action, text: data?.text || '' }),
    });
    const { port, secret } = await bridge.start();

    try {
      const persisted = readBridgeInfo(dataDir);
      assert.equal(persisted?.port, port, '应持久化 runtime-bridge.json 端口');
      assert.equal(persisted?.secret, secret, '应持久化 runtime-bridge.json 密钥');

      const sendReq = ({ method = 'POST', urlPath = '/bridge', headers = {}, chunks = [] }) =>
        new Promise((resolveReq, rejectReq) => {
          const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
            const bufs = [];
            res.on('data', (c) => bufs.push(c));
            res.on('end', () => resolveReq({ status: res.statusCode, body: Buffer.concat(bufs).toString('utf8') }));
          });
          req.on('error', rejectReq);
          for (const ch of chunks) req.write(ch);
          req.end();
        });

      const r404 = await sendReq({ method: 'GET', urlPath: '/nope' });
      assert.equal(r404.status, 404);

      const r401 = await sendReq({ headers: { 'x-hook-secret': 'wrong-secret' }, chunks: ['{}'] });
      assert.equal(r401.status, 401);

      const bigBody = Buffer.from(JSON.stringify({ action: 'echo', data: { text: 'x'.repeat(200) } }), 'utf8');
      const r413Declared = await sendReq({
        headers: { 'x-hook-secret': secret, 'content-length': String(bigBody.length) },
        chunks: [bigBody],
      });
      assert.equal(r413Declared.status, 413);
      assert.ok(r413Declared.body.includes('payload_too_large'));

      const r413Stream = await sendReq({
        headers: { 'x-hook-secret': secret, 'transfer-encoding': 'chunked' },
        chunks: [Buffer.alloc(80, 0x61), Buffer.alloc(80, 0x62)],
      }).catch((err) => ({ status: 413, body: err.code || '' }));
      assert.equal(r413Stream.status, 413);

      const cnPayload = Buffer.from(JSON.stringify({ action: 'echo', data: { text: '你好架构治理' } }), 'utf8');
      const mid = cnPayload.indexOf(0xe4) + 1;
      const r200 = await sendReq({
        headers: { 'x-hook-secret': secret, 'content-length': String(cnPayload.length) },
        chunks: [cnPayload.subarray(0, mid), cnPayload.subarray(mid)],
      });
      assert.equal(r200.status, 200);
      const parsed = JSON.parse(r200.body);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.text, '你好架构治理', '跨 chunk 切割的 UTF-8 中文必须完整无乱码解析');

      assert.equal(await probeTcpEndpoint('127.0.0.1', port, 1000), true);
    } finally {
      bridge.stop();
    }
    assert.equal(readBridgeInfo(dataDir), null, 'stop() 后必须清理当前进程的 runtime-bridge.json');
    console.log('Part 2 (Loopback Bridge 鉴权、413 与 UTF-8 分片) 通过 ✓');
  }

  // =========================================================================
  // Part 3: Decomposed Module Facade Parity & Title Coordinator
  // =========================================================================
  {
    assert.equal(quotaUsage.parseQuotaPools, quotaParser.parseQuotaPools);
    assert.equal(quotaUsage.parseQuotaSummary, quotaParser.parseQuotaSummary);
    assert.equal(quotaUsage.formatResetCountdown, quotaParser.formatResetCountdown);
    assert.equal(quotaUsage.buildUsageSummary, usageAggregator.buildUsageSummary);
    assert.equal(quotaUsage.detectCacheDrops, usageAggregator.detectCacheDrops);
    assert.equal(quotaUsage.aggregateConversationUsage, usageAggregator.aggregateConversationUsage);
    assert.equal(quotaUsage.parseTranscriptJsonlUsage, usageAggregator.parseTranscriptJsonlUsage);
    assert.equal(typeof brainCleaner.scanBrainCacheAsync, 'function');
    assert.equal(typeof brainCleaner.cleanBrainCacheAsync, 'function');
    assert.equal(typeof convExporter.exportConversationToFile, 'function');

    const tc = createTitleCoordinator({
      getLsConfigFn: () => ({ addr: '127.0.0.1:42000', csrf: 'tok' }),
      getCnStateFn: () => ({ autoChineseTitle: true }),
      callRpcFn: async (_addr, _csrf, method) => {
        if (method === 'GetAllCascadeTrajectories') {
          return {
            trajectorySummaries: {
              '11111111-1111-1111-1111-111111111111': {
                summary: 'Refactor backend modules',
                status: 'RUNNING',
                lastModifiedTime: new Date().toISOString(),
              },
            },
          };
        }
        return { conversations: [] };
      },
    });
    await tc.refreshTrajectoryMeta();
    assert.equal(tc.getStats().metaReady, true);
    assert.equal(tc.getStats().pendingEnglishCount, 1);
    assert.equal(tc.getRunningSet().has('11111111-1111-1111-1111-111111111111'), true);

    // 120-day ledger pruning must persist and NOT resurrect pruned snapshots from disk
    const ledgerDataDir = path.join(tmpRoot, 'quota-prune');
    const brainPruneDir = path.join(tmpRoot, 'brain-prune');
    fs.mkdirSync(ledgerDataDir, { recursive: true });
    fs.mkdirSync(path.join(brainPruneDir, '22222222-2222-2222-2222-222222222222', '.system_generated', 'logs'), { recursive: true });
    const todayIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(ledgerDataDir, 'usage-stats.json'),
      JSON.stringify({
        version: 1,
        updatedAt: '2020-01-01T00:00:00.000Z',
        convSnapshots: {
          'old-conv-2020': {
            source: 'ls',
            requests: 1,
            syncedAt: Date.parse('2020-01-01T00:00:00Z'),
            daily: { '2020-01-01': { inputTokens: 100, outputTokens: 20, thinkingTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1, cacheDrops: 0 } },
            cacheDrops: [],
          },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(brainPruneDir, '22222222-2222-2222-2222-222222222222', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 500, output_tokens: 100, created_at: todayIso }) + '\n',
      'utf8'
    );
    const qSvc = quotaUsage.createQuotaUsageService({
      getLsConfigFn: () => ({ addr: '', csrf: '' }),
      getDataDirFn: () => ledgerDataDir,
      getBrainDirFn: () => brainPruneDir,
    });
    await qSvc.getUsageStats({ force: true });
    const savedLedger = JSON.parse(fs.readFileSync(path.join(ledgerDataDir, 'usage-stats.json'), 'utf8'));
    assert.equal(Boolean(savedLedger.convSnapshots['old-conv-2020']), false, '超过 120 天的旧账本记录落盘后不得从磁盘原地复活');
    assert.equal(Boolean(savedLedger.convSnapshots['22222222-2222-2222-2222-222222222222']), true);

    // brain-cleaner minAgeHours null / "" must NOT drop to 1h (must preserve 24h default)
    const recentScanNull = await brainCleaner.scanBrainCacheAsync({ brainDir: brainPruneDir, minAgeHours: null, force: true });
    assert.equal(recentScanNull.minAgeHours, 24, 'minAgeHours 为 null 时必须回落为默认 24 小时');
    const recentScanEmpty = await brainCleaner.scanBrainCacheAsync({ brainDir: brainPruneDir, minAgeHours: '', force: true });
    assert.equal(recentScanEmpty.minAgeHours, 24, 'minAgeHours 为空串时必须回落为默认 24 小时');
    // v2.3.14 P0-6 回归：buildStateResponse 优先使用非阻塞 inspectShortcutsAsync 且在 TTL 内复用缓存不重复调用
    let syncShortcutCalls = 0;
    let asyncShortcutCalls = 0;
    const asyncShortcutCtrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cdpLauncher: {
        inspectShortcuts: () => {
          syncShortcutCalls++;
          return { supported: true, anyConfigured: true, shortcuts: [] };
        },
        inspectShortcutsAsync: async () => {
          asyncShortcutCalls++;
          return { supported: true, anyConfigured: true, shortcuts: [{ id: 'desktop-official', exists: true, hasCdpFlag: true }] };
        },
      },
    });
    const st1 = await asyncShortcutCtrl.buildStateResponse('');
    const st2 = await asyncShortcutCtrl.buildStateResponse('');
    assert.equal(syncShortcutCalls, 0, '存在 inspectShortcutsAsync 时 buildStateResponse 不得回退同步阻塞调用');
    assert.equal(asyncShortcutCalls, 1, 'TTL 有效期内重复心跳轮询必须复用快捷方式缓存');
    assert.equal(st1.shortcuts.anyConfigured, true);
    assert.equal(st2.shortcuts.anyConfigured, true);

    console.log('Part 3 (门面一致、TitleCoordinator、120天账本裁剪与安全窗口) 通过 ✓');
  }

  // =========================================================================
  // Part 4: Performance Regression Guards (force vs refreshEnv, async shortcuts/brain, title fast-screen, app.js guards)
  // =========================================================================
  {
    // 4a. controller.mjs: force granularity, async shortcut backfill, single-flight async brain scan
    let inspectEnvCalls = 0;
    let readStateCalls = 0;
    let curState = { enableFileReveal: true };
    let inspectScAsyncCalls = 0;
    let syncCfgCalls = 0;
    let asyncCfgCalls = 0;
    let syncRestoreCalls = 0;
    let asyncRestoreCalls = 0;
    let syncRestartCalls = 0;
    let asyncRestartCalls = 0;
    let brainScanCalls = 0;
    let brainCleanCalls = 0;

    const perfCtrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cnCore: {
        readState: () => {
          readStateCalls++;
          return { ...curState };
        },
        inspectEnvironment: () => {
          inspectEnvCalls++;
          return { state: { ...curState }, hasCn: true, platform: process.platform };
        },
      },
      cdpLauncher: {
        inspectShortcuts: () => {
          throw new Error('不应调用同步 inspectShortcuts');
        },
        inspectShortcutsAsync: async () => {
          inspectScAsyncCalls++;
          return { supported: true, exeExists: true, officialConfigured: false, dedicatedConfigured: false, anyConfigured: false, shortcuts: [] };
        },
        configureShortcuts: () => {
          syncCfgCalls++;
          return { ok: true };
        },
        configureShortcutsAsync: async () => {
          asyncCfgCalls++;
          return {
            ok: true,
            status: { supported: true, exeExists: true, officialConfigured: true, dedicatedConfigured: true, anyConfigured: true, shortcuts: [] },
          };
        },
        restoreShortcuts: () => {
          syncRestoreCalls++;
          return { ok: true };
        },
        restoreShortcutsAsync: async () => {
          asyncRestoreCalls++;
          return {
            ok: true,
            status: { supported: true, exeExists: true, officialConfigured: false, dedicatedConfigured: false, anyConfigured: false, shortcuts: [] },
          };
        },
        restartInCdpMode: () => {
          syncRestartCalls++;
          return { ok: true };
        },
        restartInCdpModeAsync: async (opts) => {
          asyncRestartCalls++;
          return {
            ok: true,
            dryRun: Boolean(opts?.dryRun),
            shortcutResult: opts?.dryRun
              ? null
              : { status: { supported: true, exeExists: true, officialConfigured: true, dedicatedConfigured: true, anyConfigured: true, shortcuts: [] } },
          };
        },
      },
      scanBrainCacheFn: async ({ minAgeHours }) => {
        brainScanCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, minAgeHours, reclaimableBytes: 4096, scanToken: 'tok-async' };
      },
      cleanBrainCacheFn: async ({ scanToken }) => {
        brainCleanCalls++;
        return { ok: true, freedBytes: 4096, scanToken };
      },
      getLsConfigFn: () => ({ addr: '', csrf: '' }),
    });

    const p1 = await perfCtrl.handlePanelAction('state', {});
    assert.equal(inspectEnvCalls, 1);
    assert.equal(inspectScAsyncCalls, 1);

    // Steady-state ETag hit must NOT re-probe env or shortcuts
    const pHit = await perfCtrl.handlePanelAction('state', { etag: p1.etag });
    assert.deepEqual(pHit, { unchanged: true, etag: p1.etag });
    assert.equal(inspectEnvCalls, 1);
    assert.equal(inspectScAsyncCalls, 1);

    // Normal force:true refreshes lightweight state without busting env or shortcuts caches
    curState = { enableFileReveal: false };
    const pForce = await perfCtrl.handlePanelAction('state', { force: true });
    assert.equal(pForce.cnToolkit.state.enableFileReveal, false, 'force:true 应轻量同步最新 state.json');
    assert.equal(inspectEnvCalls, 1, '普通 force:true 不得穿透长 TTL 的 inspectEnvironment 缓存');
    assert.equal(inspectScAsyncCalls, 1, '普通 force:true 不得穿透 10 分钟快捷方式缓存');
    assert.ok(readStateCalls >= 1);

    // Explicit refreshEnv:true re-probes both env and shortcuts
    await perfCtrl.handlePanelAction('state', { force: true, refreshEnv: true });
    assert.equal(inspectEnvCalls, 2, '显式 refreshEnv:true 应重探安装环境');
    assert.equal(inspectScAsyncCalls, 2, '显式 refreshEnv:true 应重探快捷方式');

    // Async configureShortcuts backfills cache without re-running inspectShortcutsAsync
    const cfgRes = await perfCtrl.handlePanelAction('cdp.configureShortcuts', {});
    assert.equal(syncCfgCalls, 0);
    assert.equal(asyncCfgCalls, 1);
    assert.equal(cfgRes.shortcuts.anyConfigured, true, 'configureShortcutsAsync 返回的 status 应直接回填缓存');
    assert.equal(inspectScAsyncCalls, 2, '回填缓存后不应再触发二次 inspectShortcutsAsync');

    // Async restoreShortcuts backfills cache without re-running inspectShortcutsAsync
    const rstRes = await perfCtrl.handlePanelAction('cdp.restoreShortcuts', {});
    assert.equal(syncRestoreCalls, 0);
    assert.equal(asyncRestoreCalls, 1);
    assert.equal(rstRes.shortcuts.anyConfigured, false);
    assert.equal(inspectScAsyncCalls, 2);

    // Async restartInCdpMode backfills status from shortcutResult
    const restartRes = await perfCtrl.handlePanelAction('cdp.restart', { configureShortcuts: true });
    assert.equal(syncRestartCalls, 0);
    assert.equal(asyncRestartCalls, 1);
    assert.equal(restartRes.ok, true);
    const afterRestart = await perfCtrl.handlePanelAction('state', { force: true });
    assert.equal(afterRestart.shortcuts.anyConfigured, true);
    assert.equal(inspectScAsyncCalls, 2);

    // autoHealShortcutsOnCdpConnect must use configureShortcutsAsync and backfill cache
    if (process.platform !== 'darwin') {
      let healSyncCalls = 0;
      let healAsyncCalls = 0;
      let healInspectCalls = 0;
      const healCtrl = createSidecarController({
        pluginRoot: PLUGIN_ROOT,
        cdpLauncher: {
          inspectShortcutsAsync: async () => {
            healInspectCalls++;
            return { supported: true, exeExists: true, officialConfigured: false, dedicatedConfigured: false, anyConfigured: false, shortcuts: [] };
          },
          configureShortcuts: () => {
            healSyncCalls++;
            return { ok: true };
          },
          configureShortcutsAsync: async () => {
            healAsyncCalls++;
            return {
              ok: true,
              status: { supported: true, exeExists: true, officialConfigured: true, dedicatedConfigured: true, anyConfigured: true, shortcuts: [] },
            };
          },
        },
      });
      healCtrl.autoHealShortcutsOnCdpConnect();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(healSyncCalls, 0, 'autoHealShortcutsOnCdpConnect 不得调用同步 configureShortcuts');
      assert.equal(healAsyncCalls, 1, 'autoHealShortcutsOnCdpConnect 应调用异步 configureShortcutsAsync');
      const healedState = await healCtrl.handlePanelAction('state', {});
      assert.equal(healedState.shortcuts.anyConfigured, true, '自愈后 status 应直接回填缓存');
      assert.equal(healInspectCalls, 1, '自愈回填缓存后不应再重复触发 inspectShortcutsAsync');

      // 当独立快捷方式已配置（dedicatedConfigured=true）时，即使无官方快捷方式（Linux 或用户删掉官方图标）也不得反复写盘重建
      let skipHealCalls = 0;
      const skipHealCtrl = createSidecarController({
        pluginRoot: PLUGIN_ROOT,
        cdpLauncher: {
          inspectShortcutsAsync: async () => ({
            supported: true,
            exeExists: true,
            officialConfigured: false,
            dedicatedConfigured: true,
            anyConfigured: true,
            shortcuts: [],
          }),
          configureShortcutsAsync: async () => {
            skipHealCalls++;
            return { ok: true };
          },
        },
      });
      skipHealCtrl.autoHealShortcutsOnCdpConnect();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(skipHealCalls, 0, '独立快捷方式已存在时不得因 officialConfigured=false 重复写盘');
    }

    // Concurrent brain.scan single-flight coalescing + async brain.clean
    const [b1, b2] = await Promise.all([
      perfCtrl.handlePanelAction('brain.scan', { minAgeHours: 24 }),
      perfCtrl.handlePanelAction('brain.scan', { minAgeHours: 24 }),
    ]);
    assert.equal(brainScanCalls, 1, '并发 brain.scan 必须合并为单飞请求');
    assert.equal(b1.scanToken, 'tok-async');
    assert.equal(b2.scanToken, 'tok-async');
    const cleanRes = await perfCtrl.handlePanelAction('brain.clean', { scanToken: 'tok-async' });
    assert.equal(brainCleanCalls, 1);
    assert.equal(cleanRes.freedBytes, 4096);

    // 4b. title-coordinator.mjs: fast pre-screen skips readTranslatedTitlesMap & avoids redundant full clone
    let readMapCalls = 0;
    const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const idleSummaries = {
      '33333333-3333-3333-3333-333333333333': {
        summary: 'Old English Conversation',
        status: 'IDLE',
        lastModifiedTime: oldIso,
      },
      '44444444-4444-4444-4444-444444444444': {
        summary: '已经翻译好的中文标题',
        status: 'IDLE',
        lastModifiedTime: new Date().toISOString(),
      },
    };
    const tcFast = createTitleCoordinator({
      getLsConfigFn: () => ({ addr: '127.0.0.1:42000', csrf: 'tok' }),
      getCnStateFn: () => ({ autoChineseTitle: true }),
      readTranslatedTitlesMapFn: () => {
        readMapCalls++;
        return {};
      },
      callRpcFn: async (_addr, _csrf, method) => {
        if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: idleSummaries };
        return { conversations: [] };
      },
    });
    await tcFast.refreshTrajectoryMeta();
    const summariesRefBefore = tcFast.getSummaries();
    await tcFast.autoTranslateRecentTitles();
    assert.equal(readMapCalls, 0, '无近 1h/运行中待译英文标题时不得读盘 translated-titles.json');
    assert.equal(tcFast.getSummaries(), summariesRefBefore, '无变更增量同步不得无意义克隆 summaries 对象');

    // 4c. main.mjs line limit & static asset mtime cache check
    const mainSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/main.mjs'), 'utf8');
    const mainLineCount = mainSrc.split(/\r?\n/).length;
    assert.ok(mainLineCount < 350, `sidecars/prompt_panel/main.mjs 必须保持 <350 行，当前 ${mainLineCount} 行`);
    assert.ok(mainSrc.includes('readCachedStaticAsset'), 'main.mjs 应对静态资源启用 mtimeMs 内存缓存');

    // 4d. app.js: docClickHandler early return, resetTransients zero-render, destroy guard, usage backoff, rgb regex before canvas
    const appSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
    const makeMockEl = (id = '') => {
      const classes = new Set();
      const attrs = {};
      const listeners = {};
      return {
        id,
        dataset: {},
        style: { cssText: '' },
        textContent: '',
        innerHTML: '',
        title: '',
        disabled: false,
        checked: false,
        inert: false,
        offsetWidth: 0,
        className: '',
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (x) => classes.has(x),
          toggle: (x, force) => (force === undefined ? (classes.has(x) ? classes.delete(x) : classes.add(x)) : force ? classes.add(x) : classes.delete(x)),
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => attrs[k] ?? null,
        addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
        removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((x) => x !== fn); },
        dispatchEvent: (ev) => { for (const fn of listeners[ev.type] || []) fn(ev); },
        querySelector: () => makeMockEl(),
        querySelectorAll: () => [],
        closest: () => null,
        contains: () => false,
        focus: () => {},
        blur: () => {},
        appendChild: () => {},
        remove: () => {},
      };
    };

    const docListeners = {};
    let canvasCreated = 0;
    const htmlEl = makeMockEl('html');
    const byId = new Map();
    const getEl = (id) => {
      if (!byId.has(id)) byId.set(id, makeMockEl(id));
      return byId.get(id);
    };
    const mockDoc = {
      hidden: false,
      documentElement: htmlEl,
      createElement: (tag) => {
        if (tag === 'canvas') canvasCreated++;
        return makeMockEl(tag);
      },
      getElementById: (id) => (id === 'card-desktop-mount' ? null : getEl(id)),
      querySelectorAll: () => [],
      addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); },
      removeEventListener: (t, fn) => { docListeners[t] = (docListeners[t] || []).filter((x) => x !== fn); },
    };

    const appSandbox = {
      document: mockDoc,
      __kupadeskPanelEmbedded: true,
      getComputedStyle: () => ({ color: 'rgb(18, 20, 24)' }),
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      URLSearchParams,
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      Map,
      Set,
      Date,
      Object,
      Array,
    };
    appSandbox.window = appSandbox;
    appSandbox.globalThis = appSandbox;
    vm.runInContext(appSrc, vm.createContext(appSandbox), { filename: 'sidecars/prompt_panel/app.js' });

    let usageAttempts = 0;
    let stateUpdateAfterDestroy = 0;
    let resolveLateState = null;
    const mockState = {
      etag: 'e1',
      pluginVersion: '2.3.16',
      cdp: { connected: true, attachedCount: 1, port: 9222 },
      shortcuts: { supported: true, anyConfigured: true },
      desktop: { clientVersion: '1.0.0' },
      cnToolkit: { platform: 'win32', state: {} },
      cnTitleStats: { pendingEnglishCount: 0, translating: false, metaReady: true },
      release: { hasUpdate: false, pendingRestart: false },
    };
    let isFirstState = true;
    const panelCtrl = appSandbox.window.__kupadeskMountPanel({
      root: { getElementById: getEl, querySelectorAll: () => [] },
      themeEl: htmlEl,
      embedded: false,
      invoke: async (action) => {
        if (action === 'usage.stats') {
          usageAttempts++;
          throw new Error('ls_offline');
        }
        if (action === 'brain.scan') return { reclaimableBytes: 0, categories: [] };
        if (action === 'state') {
          if (isFirstState) {
            isFirstState = false;
            return mockState;
          }
          return await new Promise((r) => { resolveLateState = r; });
        }
        return {};
      },
      onStateUpdate: () => {
        stateUpdateAfterDestroy++;
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(canvasCreated, 0, '独立面板 rgb() 主题色探测必须走正则快路径，禁止创建 Canvas');
    assert.equal(htmlEl.dataset.theme, 'dark');

    // docClickHandler must NOT call composedPath when dropdown is closed
    let composedPathCalls = 0;
    for (const fn of docListeners.click || []) {
      fn({
        composedPath: () => {
          composedPathCalls++;
          return [];
        },
        target: null,
      });
    }
    assert.equal(composedPathCalls, 0, '模型下拉未打开时 docClickHandler 必须早退，不得调用 composedPath()');

    // resetTransients with no active confirm/dropdown must NOT touch DOM
    const badgeEl = getEl('desktop-mount-badge');
    badgeEl.textContent = 'SENTINEL';
    panelCtrl.resetTransients();
    assert.equal(badgeEl.textContent, 'SENTINEL', '无弹窗/确认条开启时 resetTransients 不应触发 DOM 重渲染');

    // usage.stats failure backoff: switching to tools fails once, immediate non-force reload must NOT retry
    panelCtrl.switchView('tools');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(usageAttempts, 1);
    panelCtrl.reload(false);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(usageAttempts, 1, 'usage.stats 失败退避期内非 force 刷新不得重复请求');

    // destroy() must guard late in-flight state resolution
    const beforeDestroyUpdates = stateUpdateAfterDestroy;
    void panelCtrl.reload(true);
    await new Promise((r) => setTimeout(r, 10));
    panelCtrl.destroy();
    if (resolveLateState) resolveLateState({ ...mockState, etag: 'e2' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stateUpdateAfterDestroy, beforeDestroyUpdates, 'destroy() 后迟到的在途 state 响应不得再触发 onStateUpdate');

    console.log('Part 4 (Sidecar 性能修复与前端防退化守卫) 通过 ✓');
  }

  console.log('ALL SIDECAR & BACKEND MODULE TESTS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

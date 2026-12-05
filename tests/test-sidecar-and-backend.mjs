import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
const workspaceTools = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/workspace-tools.mjs')));
const brainCleaner = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/brain-cleaner.mjs')));
const convExporter = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/conversation-exporter.mjs')));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-backend-test-'));

try {
  // =========================================================================
  // Part 1: Sidecar Controller (ETag, cn.settings -> CDP sync, brain.clean token guard)
  // =========================================================================
  {
    let curState = {
      enableCn: true,
      brandTitle: 'english',
      enablePromptPredict: true,
      autoTranslateThinking: true,
    };
    let reinjectCalls = 0;
    let invalidatePredCalls = 0;

    const fakeCnCore = {
      readState: () => ({ ...curState }),
      inspectEnvironment: () => ({ state: { ...curState }, hasCn: true, platform: process.platform }),
      updateSettings: (patch) => {
        curState = { ...curState, ...patch };
        return { state: { ...curState }, hasCn: true, platform: process.platform };
      },
      dispatchAction: () => ({ ok: true }),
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
      invalidatePromptPredictionsFn: () => {
        invalidatePredCalls++;
      },
    });

    // State ETag caching
    const s1 = await ctrl.handlePanelAction('state', {});
    assert.ok(s1.etag, '首次 state 必须生成有效 etag');
    assert.equal(s1.cnToolkit.state.enableCn, true);

    const s2 = await ctrl.handlePanelAction('state', { etag: s1.etag });
    assert.deepEqual(s2, { unchanged: true, etag: s1.etag }, 'ETag 命中时应返回 unchanged: true');

    // cn.settings turning off enableCn & enablePromptPredict
    const saved = await ctrl.handlePanelAction('cn.settings', {
      enableCn: false,
      enablePromptPredict: false,
    });
    assert.equal(saved.needsReload, true, 'CDP 在线关闭 enableCn 必须标记 needsReload: true');
    assert.equal(reinjectCalls, 1, 'CDP 关键设置变更必须触发 reinjectAll');
    assert.equal(invalidatePredCalls, 1, '关闭 enablePromptPredict 必须触发 invalidatePromptPredictions');
    assert.notEqual(saved.etag, s1.etag, '状态变更后 etag 必须变化');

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

    assert.equal(workspaceTools.scanBrainCache, brainCleaner.scanBrainCache);
    assert.equal(workspaceTools.cleanBrainCache, brainCleaner.cleanBrainCache);
    assert.equal(workspaceTools.renderConversationMarkdown, convExporter.renderConversationMarkdown);
    assert.equal(workspaceTools.exportConversationToFile, convExporter.exportConversationToFile);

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
    const recentScanNull = brainCleaner.scanBrainCache({ brainDir: brainPruneDir, minAgeHours: null });
    assert.equal(recentScanNull.minAgeHours, 24, 'minAgeHours 为 null 时必须回落为默认 24 小时');
    const recentScanEmpty = brainCleaner.scanBrainCache({ brainDir: brainPruneDir, minAgeHours: '' });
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

  console.log('ALL SIDECAR & BACKEND MODULE TESTS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

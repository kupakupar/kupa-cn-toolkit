import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN_ROOT = __H_ROOT;
const require = createRequire(import.meta.url);

const titleUtils = require(join(PLUGIN_ROOT, 'lib', 'title-utils.cjs'));
const cnCore = require(join(PLUGIN_ROOT, 'lib', 'cn-core.cjs'));
const lsRpcMod = await import(__toFileUrl('lib/ls-rpc.mjs'));
const titleTranslator = await import(__toFileUrl('lib/title-translator.mjs'));
const autoTitleMod = await import(__toFileUrl('hooks/auto-title.mjs'));

const tempBase = mkdtempSync(join(tmpdir(), 'kupadesk-sidebar-title-test-'));

try {
  // 1. title-utils 判定与时间戳解析
  {
    assert.equal(
      titleUtils.getEffectiveTrajectoryTitle({
        summary: 'Old Summary',
        annotations: { title: 'Damai Root Detection Bypass' },
      }),
      'Damai Root Detection Bypass'
    );
    assert.equal(titleUtils.getEffectiveTrajectoryTitle({ summary: 'Only Summary' }), 'Only Summary');
    assert.equal(titleUtils.getEffectiveTrajectoryTitle(null), '');

    assert.equal(titleUtils.needsTitleTranslation('Witchfire Game Mod Development'), true);
    assert.equal(titleUtils.needsTitleTranslation('Monster Hunter Wilds Combo Mod'), true);
    assert.equal(titleUtils.needsTitleTranslation('提示词注入插件'), false);
    assert.equal(titleUtils.needsTitleTranslation('影之刃零mod'), false);
    assert.equal(titleUtils.needsTitleTranslation('Google Colab Ultra 计划...'), false);
    assert.equal(titleUtils.needsTitleTranslation('12345'), false);
    assert.equal(titleUtils.needsTitleTranslation('---'), false);
    assert.equal(titleUtils.needsTitleTranslation(''), false);

    assert.equal(titleUtils.parseProtoTimestampMs('2026-11-25T13:14:26Z'), Date.parse('2026-11-25T13:14:26Z'));
    assert.equal(titleUtils.parseProtoTimestampMs(1700000000), 1700000000000);
    assert.equal(titleUtils.parseProtoTimestampMs(1700000000123), 1700000000123);
    assert.equal(titleUtils.parseProtoTimestampMs({ seconds: '1700000000', nanos: 500000000 }), 1700000000500);
    assert.equal(titleUtils.parseProtoTimestampMs(null), 0);

    // v2.35.1：英文 annotations.title 在未记录过时必须允许自动翻译
    assert.equal(
      titleUtils.shouldAutoRenameSummary(
        { annotations: { title: 'Monster Hunter Wilds Combo Mod' } },
        { convId: 'conv-1', processedIds: {} }
      ),
      true
    );
    // 已记录过且用户改回英文时绝不再覆盖
    assert.equal(
      titleUtils.shouldAutoRenameSummary(
        { annotations: { title: 'User Custom English Name' } },
        { convId: 'CONV-1', processedIds: { 'conv-1': { title: '旧中文' } } }
      ),
      false
    );
    assert.equal(
      titleUtils.shouldAutoRenameSummary(
        { annotations: { title: '已经是中文' } },
        { convId: 'conv-2', processedIds: {} }
      ),
      false
    );
  }
  console.log('Test 1 (title-utils v2.35.1 annotations 与时间戳判定) PASSED');

  // 2. translated-titles.json 持久化、合并写入、500条上限与候选筛选
  {
    const dir = join(tempBase, 'store-a');
    mkdirSync(dir, { recursive: true });
    titleTranslator.recordTranslatedTitles(
      [{ convId: 'Conv-A', title: '女巫之火 Mod 开发', originalTitle: 'Witchfire Mod Dev', source: 'llm', at: 1000 }],
      { dataDir: dir }
    );
    titleTranslator.recordTranslatedTitles(
      [{ convId: 'Conv-B', title: '大麦 Root 检测绕过', originalTitle: 'Damai Root Detection Bypass', source: 'llm', at: 2000 }],
      { dataDir: dir }
    );
    const loaded = titleTranslator.readTranslatedTitlesMap(dir);
    assert.equal(loaded['conv-a'].title, '女巫之火 Mod 开发');
    assert.equal(loaded['conv-b'].title, '大麦 Root 检测绕过');

    // 超 500 条自动裁剪保留最新的 500 条
    const bulk = [];
    for (let i = 0; i < 515; i++) {
      bulk.push({ convId: `bulk-${i}`, title: `会话标题${i}`, originalTitle: `Conv ${i}`, source: 'llm', at: 5000 + i });
    }
    const capped = titleTranslator.recordTranslatedTitles(bulk, { dataDir: dir });
    assert.equal(Object.keys(capped).length, 500);
    assert.equal(Boolean(capped['bulk-514']), true);
    assert.equal(Boolean(capped['conv-a']), false);

    // collectPendingEnglishTitles auto vs history 模式
    const nowMs = 1_795_600_000_000;
    const summaries = {
      'conv-recent-processed': {
        annotations: { title: 'Manual English Revert' },
        lastModifiedTime: new Date(nowMs - 5 * 60_000).toISOString(),
      },
      'conv-recent-new': {
        annotations: { title: 'Witchfire Game Mod Development' },
        lastModifiedTime: new Date(nowMs - 2 * 60_000).toISOString(),
      },
      'conv-old-english': {
        annotations: { title: 'Damai Root Detection Bypass' },
        lastModifiedTime: new Date(nowMs - 5 * 3600_000).toISOString(),
      },
      'conv-active-old-ts': {
        annotations: { title: 'Live Task Without Fresh Ts' },
        lastModifiedTime: new Date(nowMs - 5 * 3600_000).toISOString(),
      },
      'conv-already-cn': {
        annotations: { title: '一体化直播间工具设计' },
        lastModifiedTime: new Date(nowMs - 1000).toISOString(),
      },
    };
    const processedMap = { 'conv-recent-processed': { title: '以前译过的中文' } };
    const autoList = titleTranslator.collectPendingEnglishTitles(summaries, {
      mode: 'auto',
      processedMap,
      activeIds: new Set(['conv-active-old-ts']),
      recentWindowMs: 3600_000,
      nowMs,
    });
    assert.deepEqual(
      autoList.map((x) => x.convId),
      ['conv-recent-new', 'conv-active-old-ts']
    );

    const historyList = titleTranslator.collectPendingEnglishTitles(summaries, {
      mode: 'history',
      processedMap,
      nowMs,
    });
    assert.deepEqual(
      historyList.map((x) => x.convId),
      ['conv-recent-new', 'conv-recent-processed', 'conv-old-english', 'conv-active-old-ts']
    );
  }
  console.log('Test 2 (持久化映射、上限裁剪与 auto/history 筛选) PASSED');

  // 3. translateTitlesBatch：Google 免费通道批量标记、分隔符破坏兜底与双端点回退
  {
    const fetchUrls = [];
    const googleRes = await titleTranslator.translateTitlesBatch(
      ['Witchfire Game Mod Development', 'Damai Root Detection Bypass'],
      {
        fetchFn: async (url) => {
          fetchUrls.push(url);
          if (url.includes('translate.googleapis.com')) {
            throw new Error('googleapis timeout');
          }
          return {
            ok: true,
            json: async () => [[['女巫之火游戏 Mod 开发\n\n[[KDT_1]]\n\n大麦 Root 检测绕过']]],
          };
        },
      }
    );
    assert.equal(fetchUrls[0].includes('translate.googleapis.com'), true);
    assert.equal(fetchUrls[1].includes('translate.google.com'), true);
    assert.deepEqual(googleRes, ['女巫之火游戏 Mod 开发', '大麦 Root 检测绕过']);
  }
  console.log('Test 3 (免费通道批量标记解析与双域名降级) PASSED');

  // 4. applyTranslatedTitles 并发写回与 hooks/auto-title.mjs v2.35.1 保护手动重命名
  {
    const hookData = join(tempBase, 'hook-data');
    mkdirSync(hookData, { recursive: true });
    let activeTitle = 'Monster Hunter Wilds Combo Mod';
    const annotationWrites = [];

    const mockRpcDefault = async (method, body) => {
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'conv-v235-1': { annotations: { title: activeTitle } },
          },
        };
      }
      if (method === 'UpdateConversationAnnotations') {
        annotationWrites.push(body);
        activeTitle = body.annotations.title;
        return {};
      }
      throw new Error(`默认免费引擎下不应调用内部模型 RPC: ${method}`);
    };

    const firstRun = await autoTitleMod.runAutoTitle(
      { conversationId: 'conv-v235-1', lastUserInput: 'Help me build a combo mod' },
      {
        dataDir: hookData,
        lsAddress: '127.0.0.1:9999',
        callRpc: mockRpcDefault,
        fetchFn: async () => ({
          ok: true,
          json: async () => [[['怪物猎人荒野连招 Mod']]],
        }),
      }
    );
    assert.equal(firstRun.renamed, true);
    assert.equal(firstRun.source, 'google');
    assert.equal(firstRun.title, '怪物猎人荒野连招 Mod');
    assert.equal(annotationWrites.length, 1);

    // 用户手动把侧边栏标题改回英文后，再次触发绝不覆盖
    activeTitle = 'User Preferred English Title';
    const secondRun = await autoTitleMod.runAutoTitle(
      { conversationId: 'conv-v235-1', lastUserInput: 'Follow-up turn' },
      { dataDir: hookData, lsAddress: '127.0.0.1:9999', callRpc: mockRpcDefault }
    );
    assert.deepEqual(secondRun, { skipped: 'not_eligible' });
    assert.equal(annotationWrites.length, 1, '手动改回英文后不得再次写回');
  }
  console.log('Test 4 (hooks/auto-title v2.35.1 与手动重命名保护) PASSED');

  // 5. Sidecar 路由与前端 UI 静态契约校验
  {
    const sidecarMainSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'main.mjs'), 'utf8');
    const sidecarControllerSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'controller.mjs'), 'utf8');
    const sidecarTitleSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'title-coordinator.mjs'), 'utf8');
    const sidecarWatchdogSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'ls-watchdog.mjs'), 'utf8');
    const sidecarBackendSrc = [sidecarMainSrc, sidecarControllerSrc, sidecarTitleSrc, sidecarWatchdogSrc].join('\n');
    const indexHtmlSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'index.html'), 'utf8');
    const appJsSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'app.js'), 'utf8');

    assert.equal(sidecarControllerSrc.includes("case 'cn.translateHistoryTitles':"), true);
    assert.equal(
      sidecarMainSrc.includes("['/api/cn/translate-history-titles', 'cn.translateHistoryTitles', 'POST']"),
      true
    );
    assert.equal(/\bcnTitleStats\s*[,:]/.test(sidecarControllerSrc), true);
    assert.equal(sidecarMainSrc.includes('clearInterval(autoTitleTimer)'), true);
    assert.equal(sidecarMainSrc.includes('AUTO_TITLE_POLL_MS = 45_000'), true);
    assert.equal(sidecarTitleSrc.includes('includeConversationList: false'), true);
    assert.equal(sidecarBackendSrc.includes('startParentLsWatchdog'), true);
    assert.equal(sidecarWatchdogSrc.includes('clearInterval(timer)'), true);

    assert.equal(indexHtmlSrc.includes('id="cn-title-history-box"'), true);
    assert.equal(indexHtmlSrc.includes('id="cn-title-history-info"'), true);
    assert.equal(indexHtmlSrc.includes('id="cn-translate-history-btn"'), true);
    assert.equal(appJsSrc.includes("'/api/cn/translate-history-titles'"), true);
    assert.equal(appJsSrc.includes("ui.titlePhase = 'translating'"), true);
  }
  console.log('Test 5 (宿主机路由、桥接白名单与控制面板契约校验) PASSED');

  // 6. listAllConversations 分页/防死循环 与 mergeConversationSummaries 过滤子会话及兼容合并
  {
    const calls = [];
    const pagedConvs = await titleTranslator.listAllConversations(
      async (method, body) => {
        calls.push({ method, body });
        if (!body.pageToken) {
          return {
            conversations: [
              {
                id: 'conv-root-1',
                metadata: { createTime: '2026-11-20T00:00:00Z', rootConversationId: 'conv-root-1' },
                annotations: {},
                state: { summary: 'Refactor payment checkout flow', runState: 'RUN_STATE_IDLE', updateTime: '2026-11-21T00:00:00Z' },
              },
              {
                id: 'conv-swarm-child',
                metadata: { createTime: '2026-11-20T01:00:00Z', rootConversationId: 'conv-root-1' },
                annotations: {},
                state: { summary: 'Subagent task under root', runState: 'RUN_STATE_IDLE' },
              },
            ],
            nextPageToken: 'page-2',
          };
        }
        if (body.pageToken === 'page-2') {
          return {
            conversations: [
              {
                id: 'conv-parent-child',
                metadata: { parentConversationId: 'conv-root-1', rootConversationId: 'conv-parent-child' },
                annotations: {},
                state: { summary: 'Direct parent child', runState: 'RUN_STATE_IDLE' },
              },
              {
                id: 'conv-root-2',
                metadata: { createTime: '2026-11-19T00:00:00Z', rootConversationId: 'conv-root-2' },
                annotations: { title: 'Existing Legacy App Audit' },
                state: { summary: 'Long prompt', runState: 'RUN_STATE_IDLE', updateTime: '2026-11-22T00:00:00Z' },
              },
              {
                id: 'CONV-ROOT-1',
                metadata: { rootConversationId: 'CONV-ROOT-1' },
                annotations: {},
                state: { summary: 'Duplicate casing should dedupe' },
              },
            ],
            nextPageToken: 'page-2', // 模拟异常重复 token 检验防死循环
          };
        }
        throw new Error(`不应请求额外页: ${body.pageToken}`);
      },
      { pageSize: 50, maxPages: 5 }
    );
    assert.equal(calls.length, 2, '重复 nextPageToken 时应及时中止分页防止死循环');
    assert.equal(calls[0].method, '/product.v1.ConversationService/ListConversations');
    assert.equal(pagedConvs.length, 4, '应按小写 ID 去重 CONV-ROOT-1');

    const merged = titleTranslator.mergeConversationSummaries(pagedConvs, {
      'conv-root-1': {
        summary: 'Short Loaded Title',
        annotations: { lastUserViewTime: '2026-11-26T00:00:00Z' },
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 42,
      },
      'conv-legacy-only': {
        summary: 'Only In Trajectory Memory',
        annotations: {},
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
      'conv-traj-child': {
        summary: 'Should filter traj child',
        trajectoryMetadata: { rootConversationId: 'conv-root-1' },
      },
    });

    assert.deepEqual(Object.keys(merged).sort(), ['conv-legacy-only', 'conv-root-1', 'conv-root-2']);
    assert.equal(merged['conv-root-1'].summary, 'Short Loaded Title');
    assert.equal(merged['conv-root-1'].status, 'CASCADE_RUN_STATUS_RUNNING');
    assert.equal(merged['conv-root-1'].lastModifiedTime, '2026-11-21T00:00:00Z');
    assert.equal(merged['conv-root-1'].stepCount, 42);
    assert.equal(merged['conv-root-2'].annotations.title, 'Existing Legacy App Audit');
    assert.equal(merged['conv-legacy-only'].summary, 'Only In Trajectory Memory');

    // 验证全量合并对未加载历史对话均能扫描识别为待译英文标题
    const pendingAll = titleTranslator.collectPendingEnglishTitles(merged, { mode: 'history', limit: 200 });
    assert.equal(pendingAll.length, 3);
    assert.equal(pendingAll.some((it) => it.convId === 'conv-root-2'), true);
    assert.equal(pendingAll.some((it) => it.convId === 'conv-root-1'), true);
  }
  console.log('Test 6 (listAllConversations 分页与 mergeConversationSummaries 子会话过滤) PASSED');

  // 7. applyTranslatedTitles 新主写回优先与 404 回退，以及 ls-rpc /product.v1.* 路径与鉴权头测试
  {
    const writeDir = join(tempBase, 'write-path-test');
    mkdirSync(writeDir, { recursive: true });

    // 7a. UpdateConversation 确认成功后不重复调 UpdateConversationAnnotations
    const primaryCalls = [];
    const resPrimary = await titleTranslator.applyTranslatedTitles(
      [{ convId: 'conv-unloaded-1', title: '支付模块重构', originalTitle: 'Refactor payment', source: 'llm' }],
      {
        dataDir: writeDir,
        invokeRpc: async (method, body) => {
          primaryCalls.push({ method, body });
          if (method === '/product.v1.ConversationService/UpdateConversation') {
            return {
              id: body.conversationId,
              annotations: { title: body.annotations.title },
            };
          }
          throw new Error(`确认成功后不应回退调用 ${method}`);
        },
      }
    );
    assert.equal(resPrimary.applied, 1);
    assert.equal(resPrimary.failed, 0);
    assert.equal(primaryCalls.length, 1);
    assert.equal(primaryCalls[0].method, '/product.v1.ConversationService/UpdateConversation');
    assert.deepEqual(primaryCalls[0].body, {
      conversationId: 'conv-unloaded-1',
      annotations: { title: '支付模块重构' },
    });

    // 7b. 当 UpdateConversation 返回 404 时自动回退 UpdateConversationAnnotations
    const fallbackCalls = [];
    const resFallback = await titleTranslator.applyTranslatedTitles(
      [{ convId: 'conv-old-client', title: '旧版客户端回退测试', originalTitle: 'Legacy Client Test', source: 'llm' }],
      {
        dataDir: writeDir,
        invokeRpc: async (method, body) => {
          fallbackCalls.push({ method, body });
          if (method === '/product.v1.ConversationService/UpdateConversation') {
            throw Object.assign(new Error('HTTP 404'), { status: 404 });
          }
          if (method === 'UpdateConversationAnnotations') {
            return {};
          }
          throw new Error(`未预期 RPC: ${method}`);
        },
      }
    );
    assert.equal(resFallback.applied, 1);
    assert.equal(resFallback.failed, 0);
    assert.deepEqual(
      fallbackCalls.map((c) => c.method),
      ['/product.v1.ConversationService/UpdateConversation', 'UpdateConversationAnnotations']
    );
    assert.equal(fallbackCalls[1].body.cascadeId, 'conv-old-client');
    assert.deepEqual(fallbackCalls[1].body.cascadeIds, ['conv-old-client']);

    // 7c. ls-rpc 对 /product.v1.ConversationService/* 正确拼装路径与鉴权头
    const capturedRequests = [];
    const mockHttpMod = {
      request(reqOpts, cb) {
        capturedRequests.push(reqOpts);
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          process.nextTick(() => {
            cb(res);
            res.emit('data', Buffer.from(JSON.stringify({ conversations: [] }), 'utf8'));
            res.emit('end');
          });
        };
        return req;
      },
    };

    await lsRpcMod.callLocalLsRpc(
      'http://127.0.0.1:19164',
      'test-csrf-token',
      '/product.v1.ConversationService/ListConversations',
      { pageSize: 10 },
      { httpMod: mockHttpMod }
    );
    await lsRpcMod.callLocalLsRpc(
      'http://127.0.0.1:19164',
      'test-csrf-token',
      'GetAllCascadeTrajectories',
      { excludeSubtrajectories: true },
      { httpMod: mockHttpMod }
    );

    assert.equal(capturedRequests.length, 2);
    assert.equal(capturedRequests[0].path, '/product.v1.ConversationService/ListConversations');
    assert.equal(capturedRequests[0].headers['Connect-Protocol-Version'], '1');
    assert.equal(capturedRequests[0].headers['x-antigravity-csrf-token'], 'test-csrf-token');
    assert.equal(capturedRequests[0].headers['x-codeium-csrf-token'], 'test-csrf-token');

    assert.equal(capturedRequests[1].path, '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories');
    assert.equal(capturedRequests[1].headers['x-codeium-csrf-token'], 'test-csrf-token');
    assert.equal(capturedRequests[1].headers['x-antigravity-csrf-token'], undefined);

    // 7d. 校验 sidecars/prompt_panel/title-coordinator.mjs 已接入 listAllConversations 与 mergeConversationSummaries
    const sidecarTitleSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'title-coordinator.mjs'), 'utf8');
    assert.equal(sidecarTitleSrc.includes('listAllConversations'), true);
    assert.equal(sidecarTitleSrc.includes('mergeConversationSummaries'), true);
  }
  console.log('Test 7 (UpdateConversation 优先与 404 回退、ls-rpc 路径头契约校验) PASSED');

  // 8. hooks/auto-title.mjs 已译会话提前零 RPC 返回 + 避免顶层静态加载 cn-core.cjs 等重模块
  {
    const hookSrc = readFileSync(join(PLUGIN_ROOT, 'hooks', 'auto-title.mjs'), 'utf8');
    assert.equal(hookSrc.includes("require('../lib/cn-core.cjs')"), false, 'hooks/auto-title.mjs 不得顶层静态加载重型 cn-core.cjs');
    assert.equal(/import\s*\(\s*'\.\.\/lib\/title-translator\.mjs'\s*\)/.test(hookSrc), true, 'hooks/auto-title.mjs 应动态延迟加载 title-translator.mjs');

    const earlyDir = join(tempBase, 'early-skip-hook');
    mkdirSync(earlyDir, { recursive: true });
    titleTranslator.recordTranslatedTitles(
      [{ convId: 'conv-already-done', title: '已完成译名会话', originalTitle: 'Already Done', source: 'google' }],
      { dataDir: earlyDir }
    );
    let rpcCount = 0;
    const skippedRes = await autoTitleMod.runAutoTitle(
      { conversationId: 'CONV-ALREADY-DONE', lastUserInput: 'Turn 50 follow-up' },
      {
        dataDir: earlyDir,
        lsAddress: '127.0.0.1:9999',
        callRpc: async () => {
          rpcCount++;
          throw new Error('已译会话不应发起任何 LS RPC');
        },
      }
    );
    assert.deepEqual(skippedRes, { skipped: 'not_eligible' });
    assert.equal(rpcCount, 0, '已译会话命中 translated-titles.json 时必须零 RPC 直接跳过');
  }
  console.log('Test 8 (hooks/auto-title.mjs 零 RPC 快路径与延迟加载) PASSED');

  // 9. translateTitlesBatch 传输/超时故障不触发 12× 逐条放大重试且连续故障批间熔断
  {
    const thirtyTitles = Array.from({ length: 30 }, (_, i) => `Refactor Service Module Number ${i + 1}`);

    // 9a. Google 引擎网络超时：每批 2 个域名失败，连续 2 批即熔断（4 次调用，绝非 30+ 逐条放大）
    let googleCalls = 0;
    const googleOut = await titleTranslator.translateTitlesBatch(thirtyTitles, {
      fetchFn: async () => {
        googleCalls++;
        throw new Error('ETIMEDOUT');
      },
      timeoutMs: 200,
    });
    assert.equal(googleOut.length, 30);
    assert.equal(googleCalls, 4, `Google 传输故障应仅尝试 2 批 × 2 端点 = 4 次并熔断，实测 ${googleCalls}`);

    // 9b. Google 引擎请求成功但分隔符被破坏时仍正常降级逐条翻译
    let googleFallbackCalls = 0;
    const googleCorruptOut = await titleTranslator.translateTitlesBatch(
      ['Alpha Task Title', 'Beta Task Title'],
      {
        fetchFn: async (_url, init) => {
          googleFallbackCalls++;
          const body = String(init?.body || '');
          if (body.includes('KDT_1')) {
            return { ok: true, json: async () => [[['被破坏的合并译文缺少标记']]] };
          }
          if (body.includes('Alpha')) return { ok: true, json: async () => [[['阿尔法任务标题']]] };
          return { ok: true, json: async () => [[['贝塔任务标题']]] };
        },
      }
    );
    assert.equal(googleFallbackCalls, 3);
    assert.deepEqual(googleCorruptOut, ['阿尔法任务标题', '贝塔任务标题']);
  }
  console.log('Test 9 (translateTitlesBatch 传输故障防逐条放大与批间熔断) PASSED');

  console.log('\nALL SIDEBAR TITLE TRANSLATION TESTS PASSED!');
} finally {
  rmSync(tempBase, { recursive: true, force: true });
}

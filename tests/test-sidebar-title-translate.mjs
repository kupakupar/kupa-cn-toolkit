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

  // 3. translateTitlesBatch：批量标记、模型降级、标记破坏回退、Google 双端点回退
  {
    const rpcCalls = [];
    const batchRes = await titleTranslator.translateTitlesBatch(
      ['Witchfire Game Mod Development', 'Monster Hunter Wilds Combo Mod', 'Damai Root Detection Bypass'],
      {
        state: { thoughtTranslateEngine: 'model', thoughtTranslateModelId: 'auto' },
        invokeRpc: async (method, body) => {
          rpcCalls.push(body);
          return {
            response: [
              '[[KDT_0]] 女巫之火游戏 Mod 开发',
              '[[KDT_1]] 怪物猎人荒野连招 Mod',
              '[[KDT_2]] 大麦 Root 检测绕过',
            ].join('\n'),
          };
        },
      }
    );
    assert.equal(rpcCalls.length, 1, '3条标题应合并成单次批量模型调用');
    assert.equal(rpcCalls[0].model, 'MODEL_GOOGLE_GEMINI_2_5_FLASH');
    assert.deepEqual(batchRes, [
      '女巫之火游戏 Mod 开发',
      '怪物猎人荒野连招 Mod',
      '大麦 Root 检测绕过',
    ]);

    // 批量分隔符被破坏时自动并发逐条保底译出
    let modeCalls = 0;
    const corruptedRes = await titleTranslator.translateTitlesBatch(
      ['Alpha Feature', 'Beta Fix'],
      {
        state: { thoughtTranslateEngine: 'model', thoughtTranslateModelId: 'MODEL_CLAUDE_TEST' },
        invokeRpc: async (_method, body) => {
          modeCalls++;
          if (body.model === 'MODEL_CLAUDE_TEST') {
            throw Object.assign(new Error('unsupported'), { status: 400 });
          }
          if (body.prompt.includes('[[KDT_0]]')) {
            return { response: '没有按照编号标记输出的内容' };
          }
          if (body.prompt.includes('Alpha Feature')) return { response: '功能优化研发' };
          return { response: '测试问题修复' };
        },
      }
    );
    assert.equal(modeCalls >= 3, true);
    assert.deepEqual(corruptedRes, ['功能优化研发', '测试问题修复']);

    // 免费 Google 网页引擎 + 备选域名降级
    const fetchUrls = [];
    const googleRes = await titleTranslator.translateTitlesBatch(
      ['Witchfire Game Mod Development', 'Damai Root Detection Bypass'],
      {
        state: { thoughtTranslateEngine: 'google' },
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
  console.log('Test 3 (批量标记解析、模型/域名降级与破坏兜底) PASSED');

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

    // 手动切换为 AI 模型引擎时 hooks/auto-title.mjs 也同步生效
    cnCore.writeState({ thoughtTranslateEngine: 'model' }, hookData);
    const modelHookRun = await autoTitleMod.runAutoTitle(
      { conversationId: 'conv-v235-model', lastUserInput: 'Debug root detection' },
      {
        dataDir: hookData,
        lsAddress: '127.0.0.1:9999',
        callRpc: async (method, body) => {
          if (method === 'GetAllCascadeTrajectories') {
            return { trajectorySummaries: { 'conv-v235-model': { annotations: { title: 'Damai Root Detection Bypass' } } } };
          }
          if (method === 'GetModelResponse') {
            return { response: '大麦 Root 检测绕过' };
          }
          if (method === 'UpdateConversationAnnotations') {
            annotationWrites.push(body);
            return {};
          }
          return {};
        },
      }
    );
    assert.equal(modelHookRun.renamed, true);
    assert.equal(modelHookRun.source, 'llm');
    assert.equal(modelHookRun.title, '大麦 Root 检测绕过');
  }
  console.log('Test 4 (hooks/auto-title v2.35.1、手动重命名保护与引擎联动) PASSED');

  // 5. 宿主机路由、桌面桥接白名单与前端 UI 静态契约校验
  {
    const mainHostSrc = readFileSync(join(PLUGIN_ROOT, 'desktop', 'main-host.cjs'), 'utf8');
    const sidecarMainSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'main.mjs'), 'utf8');
    const sidecarControllerSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'controller.mjs'), 'utf8');
    const sidecarTitleSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'title-coordinator.mjs'), 'utf8');
    const sidecarWatchdogSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'ls-watchdog.mjs'), 'utf8');
    const sidecarBackendSrc = [sidecarMainSrc, sidecarControllerSrc, sidecarTitleSrc, sidecarWatchdogSrc].join('\n');
    const indexHtmlSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'index.html'), 'utf8');
    const appJsSrc = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'prompt_panel', 'app.js'), 'utf8');

    assert.equal(mainHostSrc.includes("'cn.translateHistoryTitles'"), true);
    assert.equal(sidecarControllerSrc.includes("case 'cn.translateHistoryTitles':"), true);
    assert.equal(
      sidecarMainSrc.includes("['/api/cn/translate-history-titles', 'cn.translateHistoryTitles', 'POST']"),
      true
    );
    assert.equal(sidecarControllerSrc.includes('cnTitleStats:'), true);
    assert.equal(sidecarMainSrc.includes('clearInterval(autoTitleTimer)'), true);
    assert.equal(sidecarMainSrc.includes('AUTO_TITLE_POLL_MS = 45_000'), true);
    assert.equal(sidecarTitleSrc.includes('includeConversationList: false'), true);
    assert.equal(sidecarBackendSrc.includes('startParentLsWatchdog'), true);
    assert.equal(sidecarWatchdogSrc.includes('clearInterval(timer)'), true);

    assert.equal(indexHtmlSrc.includes('id="cn-title-history-box"'), true);
    assert.equal(indexHtmlSrc.includes('id="cn-title-history-info"'), true);
    assert.equal(indexHtmlSrc.includes('id="cn-translate-history-btn"'), true);
    assert.equal(appJsSrc.includes("'/api/cn/translate-history-titles'"), true);
    assert.equal(appJsSrc.includes('translatingHistoryTitles'), true);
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

  console.log('\nALL SIDEBAR TITLE TRANSLATION TESTS PASSED!');
} finally {
  rmSync(tempBase, { recursive: true, force: true });
}

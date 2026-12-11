import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT, toFileUrl } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const agyCli = require(path.join(PLUGIN_ROOT, 'lib/agy-cli.cjs'));
const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));
const llmTranslation = require(path.join(PLUGIN_ROOT, 'lib/llm-translation.cjs'));
const titleTranslator = await import(toFileUrl('lib/title-translator.mjs'));
const autoTitleMod = await import(toFileUrl('hooks/auto-title.mjs'));
const { createPromptPredictorEngine } = await import(toFileUrl('lib/prompt-predictor.mjs'));
const { createSidecarController } = await import(toFileUrl('sidecars/prompt_panel/controller.mjs'));
const { createTitleCoordinator } = await import(toFileUrl('sidecars/prompt_panel/title-coordinator.mjs'));

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-translate-engines-'));

function makeFakeAgyChild(spawnLog, responder) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.cmd = cmd;
    child.args = args;
    child.opts = opts;
    child.killed = false;
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.destroy = () => {};
    child.stderr.destroy = () => {};
    let warmupDone = false;
    child.stdin = {
      write(line) {
        const msg = JSON.parse(String(line).trim());
        setImmediate(() => {
          if (!warmupDone) {
            warmupDone = true;
            child.stdout.emit(
              'data',
              Buffer.from(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } })}\n`)
            );
            return;
          }
          const out = responder(msg.message.content, args);
          child.stdout.emit(
            'data',
            Buffer.from(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: out } })}\n`)
          );
        });
        return true;
      },
      end() {},
      destroy() {},
    };
    child.kill = () => {
      child.killed = true;
      if (child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('exit', 0));
      }
      return true;
    };
    spawnLog.push(child);
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'init', init: {} })}\n`));
    });
    return child;
  };
}

try {
  // 1. agy-cli.cjs 严格真实模型校验（绝不伪造/调用不存在的模型）
  {
    const parsed = agyCli.parseAgyModelsOutput(
      [
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
        'gemini-pro-orchestrator-neon\tOrchestrator',
      ].join('\n')
    );
    assert.equal(parsed.length, 3);
    assert.equal(parsed.some((m) => m.id.includes('orchestrator')), false);

    // 在线列表为空时拒绝猜测任何静态模型
    const emptyRes = agyCli.resolveValidatedAgyModel('gemini-2.5-flash-lite', []);
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.modelId, '');

    // 已下线/不存在的旧模型名必须自动回退到真实存在的低消耗模型并标记 fallbackFrom
    const staleRes = agyCli.resolveValidatedAgyModel('gemini-2.5-flash-lite', parsed);
    assert.equal(staleRes.ok, true);
    assert.equal(staleRes.modelId, 'gemini-4-neon-low');
    assert.equal(staleRes.fallbackFrom, 'gemini-2.5-flash-lite');

    // 真实存在的指定模型原样命中
    const exactRes = agyCli.resolveValidatedAgyModel('claude-sonnet-5-5-low', parsed);
    assert.equal(exactRes.ok, true);
    assert.equal(exactRes.modelId, 'claude-sonnet-5-5-low');
    assert.equal(exactRes.fallbackFrom, '');

    // 真实 stream runner 使用校验后模型在 tmpdir 启动，切换模型时自动轮换
    const spawns = [];
    const runner = agyCli.createAgyStreamRunner({
      systemPrompt: '你是翻译器',
      resolveBin: () => 'C:\\fake\\agy.exe',
      execFileImpl: async () => ({
        stdout: 'gemini-4-neon-low\tGemini 4 Neon (Low)\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n',
      }),
      spawnImpl: makeFakeAgyChild(spawns, (content, args) => `译(${args[1]}):${content.slice(-12)}`),
      idleTimeoutMs: 60_000,
    });
    const r1 = await runner.runTurn({ prompt: 'Hello world', requestedModel: 'non-existent-model-v0' });
    assert.equal(r1.modelId, 'gemini-4-neon-low', '不存在的模型名绝不能直接传给 agy --model');
    assert.equal(r1.fallbackFrom, 'non-existent-model-v0');
    assert.equal(spawns[0].args[1], 'gemini-4-neon-low');
    assert.equal(spawns[0].opts.cwd, os.tmpdir());

    const r2 = await runner.runTurn({ prompt: 'Second turn', requestedModel: 'claude-sonnet-5-5-low' });
    assert.equal(r2.modelId, 'claude-sonnet-5-5-low');
    assert.equal(spawns.length, 2, '切换有效模型时应轮换 worker');
    runner.stop();
    console.log('Test 1 (agy-cli 实时模型校验、防不存在模型与 stream-json 轮换) PASSED');
  }

  // 2. cn-core.cjs 配置校验、URL 安全策略与 API Key 脱敏
  {
    const dir = path.join(tmpBase, 'cn-core');
    fs.mkdirSync(dir, { recursive: true });
    const d0 = cnCore.readState(dir);
    assert.equal(d0.translateEngine, 'google');
    assert.equal(d0.translateModel, 'auto');
    assert.equal(d0.titleTranslateEngine, 'inherit');
    assert.equal(d0.titleTranslateModel, 'auto');
    assert.equal(d0.customTranslateBaseUrl, '');
    assert.equal(d0.customTranslateApiKey, '');
    assert.equal(d0.customTranslateModel, '');

    // 远程 http:// 必须拒绝；本机回环 http://127.0.0.1 与远程 https:// 放行
    assert.throws(
      () => cnCore.updateSettings({ customTranslateBaseUrl: 'http://api.example.com/v1' }, { dataDir: dir, manualDir: 'C:/missing' }),
      /https:\/\//
    );
    assert.throws(
      () => cnCore.updateSettings({ customTranslateBaseUrl: 'https://user:pass@api.example.com/v1' }, { dataDir: dir, manualDir: 'C:/missing' }),
      /内嵌账号密码/
    );
    cnCore.updateSettings(
      {
        translateEngine: 'custom',
        titleTranslateEngine: 'agy',
        titleTranslateModel: 'gemini-4-neon-low',
        customTranslateBaseUrl: 'http://127.0.0.1:11434/v1/',
        customTranslateApiKey: 'sk-super-secret-1234567890',
        customTranslateModel: 'qwen2.5:7b',
      },
      { dataDir: dir, manualDir: 'C:/missing' }
    );
    const saved = cnCore.readState(dir);
    assert.equal(saved.customTranslateBaseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(saved.customTranslateApiKey, 'sk-super-secret-1234567890');
    assert.equal(saved.customTranslateModel, 'qwen2.5:7b');
    assert.equal(saved.titleTranslateEngine, 'agy');

    const redacted = cnCore.redactStateForClient(saved);
    assert.equal(redacted.customTranslateApiKey, '', '客户端脱敏视图绝不能泄露明文 API Key');
    assert.equal(redacted.customTranslateHasApiKey, true);
    assert.ok(redacted.customTranslateApiKeyMask.includes('••••'));

    cnCore.updateSettings({ clearCustomTranslateApiKey: true }, { dataDir: dir, manualDir: 'C:/missing' });
    assert.equal(cnCore.readState(dir).customTranslateApiKey, '');
    console.log('Test 2 (cn-core 多引擎设置校验、URL 安全策略与 Key 脱敏) PASSED');
  }

  // 3. llm-translation.cjs 自定义 API（OpenAI 兼容 + Ollama /api/tags + 404 不存在模型报错）与 agy 批量翻译
  {
    llmTranslation.clearThoughtTranslateCache();
    // 3a. Ollama /api/tags 回退拉取
    const ollamaRes = await llmTranslation.listCustomTranslateModels({
      baseUrl: 'http://127.0.0.1:11434/v1',
      fetchFn: async (url) => {
        if (url.endsWith('/v1/models')) {
          return { ok: false, status: 404, text: async () => 'not found' };
        }
        assert.equal(url, 'http://127.0.0.1:11434/api/tags');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              models: [{ name: 'qwen2.5:7b' }, { name: 'nomic-embed-text' }, { name: 'llama3.2:latest' }],
            }),
        };
      },
    });
    assert.equal(ollamaRes.ok, true);
    assert.equal(ollamaRes.source, 'ollama');
    assert.deepEqual(
      ollamaRes.models.map((m) => m.id),
      ['llama3.2:latest', 'qwen2.5:7b'],
      '应自动过滤 embed 非文本模型'
    );

    // 3b. 自定义 API 批量翻译 + 占位符保真 + 缓存隔离 + 404 不存在模型提示
    let customCalls = 0;
    const customFetch = async (url, init) => {
      customCalls++;
      const payload = JSON.parse(init.body);
      if (payload.model === 'ghost-model-999') {
        return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'model not found' } }) };
      }
      const userText = payload.messages[1].content;
      const bodyPart = userText.split('\n\n').slice(1).join('\n\n');
      const translated = bodyPart
        .split(/(\s*\[\[\s*KDP_\d+\s*\]\]\s*)/g)
        .map((seg) => (/^\s*\[\[\s*KDP_\d+\s*\]\]\s*$/.test(seg) ? seg : `自译:${seg}`))
        .join('');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: `<think>hidden</think>\n${translated}` } }] }),
      };
    };

    const customState = {
      translateEngine: 'custom',
      customTranslateBaseUrl: 'https://api.deepseek.com/v1',
      customTranslateApiKey: 'sk-test-key',
      customTranslateModel: 'deepseek-chat',
    };
    const rCustom = await llmTranslation.translateBatchToZhCN(['Check __KDC0__ state', 'Verify cache hit'], {
      state: customState,
      fetchFn: customFetch,
    });
    assert.equal(rCustom.engine, 'custom');
    assert.equal(rCustom.modelLabel, 'deepseek-chat');
    assert.deepEqual(rCustom.translations, ['自译:Check __KDC0__ state', '自译:Verify cache hit']);
    assert.equal(customCalls, 1);

    // 相同文本换模型名后必须命中不同缓存作用域
    const rCustomOtherModel = await llmTranslation.translateBatchToZhCN(['Check __KDC0__ state'], {
      state: { ...customState, customTranslateModel: 'deepseek-reasoner' },
      fetchFn: customFetch,
    });
    assert.equal(rCustomOtherModel.cachedCount, 0);
    assert.equal(customCalls, 2);

    // 不存在的自定义模型应明确提示重新拉取真实模型
    await assert.rejects(
      () =>
        llmTranslation.testTranslateConfig({
          state: { ...customState, customTranslateModel: 'ghost-model-999' },
          fetchFn: customFetch,
        }),
      /不存在或不可用/
    );

    // 3c. agy 批量思考翻译 + 旧模型自动回退真实模型
    const agySpawns = [];
    const fakeRunner = agyCli.createAgyStreamRunner({
      resolveBin: () => 'C:\\fake\\agy.exe',
      execFileImpl: async () => ({
        stdout: 'gemini-4-neon-low\tGemini 4 Neon (Low)\n',
      }),
      spawnImpl: makeFakeAgyChild(agySpawns, (prompt) => {
        const idx = prompt.indexOf('[[KDP_1]]');
        return idx >= 0 ? '段落一中文 [[KDP_1]] 段落二中文' : '单段中文';
      }),
    });
    const rAgy = await llmTranslation.translateBatchToZhCN(['Alpha thought', 'Beta thought'], {
      state: { translateEngine: 'agy', translateModel: 'retired-old-model' },
      agyRunner: fakeRunner,
    });
    assert.equal(rAgy.engine, 'agy');
    assert.equal(rAgy.modelId, 'gemini-4-neon-low');
    assert.equal(rAgy.fallbackFrom, 'retired-old-model');
    assert.deepEqual(rAgy.translations, ['段落一中文', '段落二中文']);
    fakeRunner.stop();
    console.log('Test 3 (llm-translation 自定义 OpenAI/Ollama API 与官方 agy 实时校验翻译) PASSED');
  }

  // 4. 对话标题（title-translator + hooks/auto-title + title-coordinator）继承与独立引擎配置
  {
    const customState = {
      autoChineseTitle: true,
      translateEngine: 'custom',
      titleTranslateEngine: 'inherit',
      customTranslateBaseUrl: 'https://api.deepseek.com/v1',
      customTranslateApiKey: 'sk-title-key',
      customTranslateModel: 'deepseek-chat',
    };
    const metaOut = {};
    const titles = await titleTranslator.translateTitlesBatch(
      ['Fix Login Timeout Bug', 'Add Ollama Model Picker'],
      {
        state: customState,
        metaOut,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: '[[KDT_0]] 修复登录超时缺陷\n[[KDT_1]] 新增 Ollama 模型选择' } }],
            }),
        }),
      }
    );
    assert.equal(metaOut.engine, 'custom');
    assert.deepEqual(titles, ['修复登录超时缺陷', '新增 Ollama 模型选择']);

    // 独立标题引擎覆盖：思考用 google，标题单独用 agy（且自动回退不存在模型）
    const titleSpawns = [];
    const titleRunner = agyCli.createAgyStreamRunner({
      resolveBin: () => 'C:\\fake\\agy.exe',
      execFileImpl: async () => ({ stdout: 'gemini-4-neon-low\tGemini 4 Neon (Low)\n' }),
      spawnImpl: makeFakeAgyChild(titleSpawns, () => '清理历史缓存配置'),
    });
    const agyMeta = {};
    const agyTitles = await titleTranslator.translateTitlesBatch(['Clean Legacy Cache Config'], {
      state: {
        translateEngine: 'google',
        titleTranslateEngine: 'agy',
        titleTranslateModel: 'missing-title-model',
      },
      agyRunner: titleRunner,
      metaOut: agyMeta,
    });
    assert.equal(agyMeta.engine, 'agy');
    assert.equal(agyMeta.modelId, 'gemini-4-neon-low');
    assert.deepEqual(agyTitles, ['清理历史缓存配置']);
    titleRunner.stop();

    // hooks/auto-title.mjs 在 agy 且短预算下交由常驻 Sidecar，custom 引擎则即时翻译并写回 source='custom'
    const hookDir = path.join(tmpBase, 'hook-custom');
    fs.mkdirSync(hookDir, { recursive: true });
    cnCore.writeState(customState, hookDir);
    const writtenTitles = [];
    const hookCustomRes = await autoTitleMod.runAutoTitle(
      { conversationId: 'conv-hook-custom', lastUserInput: 'Fix timeout' },
      {
        dataDir: hookDir,
        lsAddress: '127.0.0.1:9999',
        callRpc: async (method, body) => {
          if (method === 'GetAllCascadeTrajectories') {
            return { trajectorySummaries: { 'conv-hook-custom': { annotations: { title: 'Fix Login Timeout' } } } };
          }
          if (method.includes('UpdateConversation')) {
            writtenTitles.push(body.annotations.title);
            return { id: 'conv-hook-custom', annotations: { title: body.annotations.title } };
          }
          return {};
        },
        fetchFn: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '修复登录超时' } }] }),
        }),
      }
    );
    assert.equal(hookCustomRes.renamed, true);
    assert.equal(hookCustomRes.source, 'custom');
    assert.equal(hookCustomRes.title, '修复登录超时');
    assert.deepEqual(writtenTitles, ['修复登录超时']);

    cnCore.writeState({ ...customState, titleTranslateEngine: 'agy' }, hookDir);
    const hookAgyRes = await autoTitleMod.runAutoTitle(
      { conversationId: 'conv-hook-agy', lastUserInput: 'Fix timeout' },
      {
        dataDir: hookDir,
        lsAddress: '127.0.0.1:9999',
        budgetMs: 3000,
        callRpc: async (method) => {
          if (method === 'GetAllCascadeTrajectories') {
            return { trajectorySummaries: { 'conv-hook-agy': { annotations: { title: 'Fix Login Timeout' } } } };
          }
          return {};
        },
      }
    );
    assert.deepEqual(hookAgyRes, { skipped: 'deferred_to_sidecar' });

    // title-coordinator 遇到 0 译出且含错误时报错而非静默吞错
    const coord = createTitleCoordinator({
      getLsConfigFn: () => ({ addr: '127.0.0.1:9999', csrf: 'tok' }),
      getCnStateFn: () => ({
        autoChineseTitle: true,
        translateEngine: 'custom',
        titleTranslateEngine: 'inherit',
        customTranslateBaseUrl: '',
        customTranslateModel: '',
      }),
      callRpcFn: async (_a, _c, method) => {
        if (method === 'GetAllCascadeTrajectories') {
          return { trajectorySummaries: { 'conv-err-1': { annotations: { title: 'Configure Translation Settings' } } } };
        }
        return {};
      },
    });
    await assert.rejects(() => coord.translateHistoryEnglishTitles(), /历史标题翻译失败/);
    console.log('Test 4 (对话标题继承/独立引擎、auto-title Hook 与 title-coordinator 联动) PASSED');
  }

  // 5. controller.mjs Key 脱敏、thought.translate 透传完整配置、translate.models & translate.test 路由
  {
    const dir = path.join(tmpBase, 'ctrl-test');
    fs.mkdirSync(dir, { recursive: true });
    let capturedOpts = null;
    let stopAgyCalls = 0;
    const ctrl = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cnCore: {
        ...cnCore,
        readState: () => cnCore.readState(dir),
        inspectEnvironment: (o) => cnCore.inspectEnvironment({ ...o, dataDir: dir, manualDir: 'C:/missing' }),
        updateSettings: (p, o) => cnCore.updateSettings(p, { ...o, dataDir: dir, manualDir: 'C:/missing' }),
      },
      llmTranslation: {
        ...llmTranslation,
        translateBatchToZhCN: async (texts, opts) => {
          capturedOpts = opts;
          return { translations: texts.map((t) => `OK:${t}`), engine: opts.state.translateEngine, modelLabel: opts.state.customTranslateModel };
        },
        listCustomTranslateModels: async ({ baseUrl, apiKey }) => ({
          ok: true,
          available: true,
          models: [{ id: 'deepseek-chat', label: 'deepseek-chat' }],
          seenKey: apiKey,
          seenUrl: baseUrl,
        }),
        testTranslateConfig: async (opts) => ({
          ok: true,
          engine: opts.engine || opts.state.translateEngine,
          modelId: opts.state.customTranslateModel,
          modelLabel: opts.state.customTranslateModel,
          translated: '修复登录超时问题',
          latencyMs: 42,
          seenSavedKey: opts.state.customTranslateApiKey,
        }),
        stopAgyTranslator: () => {
          stopAgyCalls++;
        },
      },
    });

    const saveRes = await ctrl.handlePanelAction('cn.settings', {
      translateEngine: 'custom',
      customTranslateBaseUrl: 'https://api.deepseek.com/v1',
      customTranslateApiKey: 'sk-live-secret-999999',
      customTranslateModel: 'deepseek-chat',
    });
    assert.equal(saveRes.cnToolkit.state.customTranslateApiKey, '', 'cn.settings 返回中绝不能暴露明文 API Key');
    assert.equal(saveRes.cnToolkit.state.customTranslateHasApiKey, true);
    assert.equal(saveRes.cnStatus.state.customTranslateApiKey, '');
    assert.equal(stopAgyCalls, 1, '切换翻译设置应停止旧 agy 翻译子进程');

    const stateRes = await ctrl.handlePanelAction('state', { force: true });
    assert.equal(stateRes.cnToolkit.state.customTranslateApiKey, '', 'state 返回中绝不能暴露明文 API Key');
    assert.equal(stateRes.cnToolkit.state.customTranslateHasApiKey, true);

    const trRes = await ctrl.handlePanelAction('thought.translate', { texts: ['Test line'] });
    assert.equal(trRes.engine, 'custom');
    assert.equal(capturedOpts.state.customTranslateApiKey, 'sk-live-secret-999999', '后端翻译必须拿到真实保存的 API Key');

    const modelsRes = await ctrl.handlePanelAction('translate.models', { engine: 'custom' });
    assert.equal(modelsRes.seenKey, 'sk-live-secret-999999', '面板未重填 Key 时应自动复用已保存 Key 拉取模型');

    // 切到不同 Base URL（如本机 Ollama 或第三方中转）且未填新 Key 时，绝不得把旧服务商 API Key 泄漏给新地址
    const ollamaModelsRes = await ctrl.handlePanelAction('translate.models', {
      engine: 'custom',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '',
    });
    assert.equal(ollamaModelsRes.seenKey, '', '更换 Base URL 时绝不得将旧服务商 API Key 泄漏到新地址');

    const testRes = await ctrl.handlePanelAction('translate.test', { engine: 'custom' });
    assert.equal(testRes.ok, true);
    const crossOriginTestRes = await ctrl.handlePanelAction('translate.test', {
      engine: 'custom',
      baseUrl: 'https://other-provider.example.com/v1',
      apiKey: '',
    });
    assert.equal(crossOriginTestRes.ok, true);
    assert.equal(testRes.seenSavedKey, 'sk-live-secret-999999');
    console.log('Test 5 (controller 密钥脱敏、翻译配置透传与 models/test 契约) PASSED');
  }

  // 6. prompt-predictor.mjs 同步杜绝调用不存在的模型
  {
    const spawns = [];
    const predictor = createPromptPredictorEngine({
      getConfig: () => ({ enablePromptPredict: true, promptPredictModel: 'retired-ghost-model' }),
      resolveBin: () => 'C:\\fake\\agy.exe',
      execFileImpl: async () => ({ stdout: 'gemini-4-neon-low\tGemini 4 Neon (Low)\n' }),
      spawnImpl: makeFakeAgyChild(spawns, () => '提交并发布'),
      turnTimeoutMs: 5000,
      warmupTimeoutMs: 5000,
    });
    const res = await predictor.predictNextPrompt({
      turnKey: 'ghost-fallback-1',
      lastAssistant: '全部修改已完成，是否现在提交？',
    });
    assert.equal(res.completed, true);
    assert.equal(spawns[0].args[1], 'gemini-4-neon-low', '预知引擎也必须将不存在的旧模型自动回退到真实在线模型');
    predictor.stop();

    const noModelSpawns = [];
    const predictorNoModels = createPromptPredictorEngine({
      getConfig: () => ({ enablePromptPredict: true, promptPredictModel: 'auto' }),
      resolveBin: () => 'C:\\fake\\agy.exe',
      execFileImpl: async () => ({ stdout: '' }),
      spawnImpl: makeFakeAgyChild(noModelSpawns, () => '不应调用'),
    });
    const noModelRes = await predictorNoModels.predictNextPrompt({
      turnKey: 'empty-models-1',
      lastAssistant: '全部修改已完成，是否需要现在提交代码并发布新版本？',
    });
    assert.equal(noModelRes.completed, false);
    assert.equal(noModelSpawns.length, 0, '未拿到真实模型列表时绝不得盲猜并拉起 agy');
    predictorNoModels.stop();
    console.log('Test 6 (prompt-predictor 实时模型校验与空列表防盲猜) PASSED');
  }

  // 7. 本地离线小模型引擎（lib/local-mt.cjs + 占位符保真 + SHA-256 篡改拒绝 + 思考/标题/Controller 集成）
  {
    const localMt = require(path.join(PLUGIN_ROOT, 'lib/local-mt.cjs'));
    const localMtWorker = require(path.join(PLUGIN_ROOT, 'lib/local-mt-worker.cjs'));

    // 7a. 占位符无损映射，绝不误伤正文普通词
    const enc = localMtWorker.encodePlaceholders('Check __KDC0__ and __KDC12__ with KDC99 text');
    assert.equal(enc.encoded, 'Check KDC0 and KDC12 with KDC99 text');
    const dec = localMtWorker.decodePlaceholders('检查 KDC0 和 KDC12 以及 KDC99 文本', enc.present);
    assert.equal(dec, '检查 __KDC0__ 和 __KDC12__ 以及 KDC99 文本');

    // 7b. 下载校验：篡改内容触发 SHA-256 拒绝且清理 .part 临时文件
    const badDlDir = path.join(tmpBase, 'local-mt-bad-dl');
    fs.mkdirSync(badDlDir, { recursive: true });
    await assert.rejects(
      () =>
        localMt.downloadLocalMtModel({
          dataDir: badDlDir,
          fetchFn: async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
          }),
        }),
      /SHA-256/
    );
    const mtSub = path.join(badDlDir, 'local-mt');
    const leftoverParts = fs.existsSync(mtSub) ? fs.readdirSync(mtSub).filter((f) => f.endsWith('.part')) : [];
    assert.equal(leftoverParts.length, 0, '校验失败必须清理 .part 临时文件');

    // 7c. 通过注入 mock workerFactory 验证思考译中 + 对话标题 + testTranslateConfig 完整闭环
    const makeMockMtWorker = () => {
      const w = new EventEmitter();
      w.terminated = false;
      w.postMessage = (msg) => {
        if (msg.type === 'shutdown') {
          w.terminated = true;
          return;
        }
        if (msg.type === 'translate') {
          setImmediate(() => {
            w.emit('message', {
              type: 'result',
              id: msg.id,
              translations: msg.texts.map((t) => `离线译:${t}`),
            });
          });
        }
      };
      w.terminate = async () => {
        w.terminated = true;
      };
      setImmediate(() => w.emit('message', { type: 'ready' }));
      return w;
    };

    llmTranslation.clearThoughtTranslateCache();
    const rLocal = await llmTranslation.translateBatchToZhCN(['Debug __KDC0__ flow', 'Check worker'], {
      state: { translateEngine: 'local' },
      localMtWorkerFactory: makeMockMtWorker,
    });
    assert.equal(rLocal.engine, 'local');
    assert.equal(rLocal.modelLabel, '本地离线小模型');
    assert.deepEqual(rLocal.translations, ['离线译:Debug __KDC0__ flow', '离线译:Check worker']);

    const titleMeta = {};
    const localTitles = await titleTranslator.translateTitlesBatch(['Fix Login Bug', 'Optimize Cache'], {
      state: { titleTranslateEngine: 'local' },
      localMtWorkerFactory: makeMockMtWorker,
      metaOut: titleMeta,
    });
    assert.equal(titleMeta.engine, 'local');
    assert.deepEqual(localTitles, ['离线译:Fix Login Bug', '离线译:Optimize Cache']);

    const localTestRes = await llmTranslation.testTranslateConfig({
      state: { translateEngine: 'local' },
      localMtWorkerFactory: makeMockMtWorker,
    });
    assert.equal(localTestRes.ok, true);
    assert.equal(localTestRes.engine, 'local');
    assert.ok(localTestRes.translated.includes('离线译:'));
    localMt.stopLocalMtWorker();

    // 7d. controller.mjs translate.local 与 state.localMt 契约
    const ctrlDir = path.join(tmpBase, 'ctrl-local-mt');
    fs.mkdirSync(ctrlDir, { recursive: true });
    let removedCalled = 0;
    const ctrlLocal = createSidecarController({
      pluginRoot: PLUGIN_ROOT,
      cnCore: {
        ...cnCore,
        readState: () => cnCore.readState(ctrlDir),
        inspectEnvironment: (o) => cnCore.inspectEnvironment({ ...o, dataDir: ctrlDir, manualDir: 'C:/missing' }),
        updateSettings: (p, o) => cnCore.updateSettings(p, { ...o, dataDir: ctrlDir, manualDir: 'C:/missing' }),
      },
      llmTranslation: {
        ...llmTranslation,
        getLocalMtStatus: () => ({ ready: true, downloading: false, progressPct: 100, modelId: localMt.LOCAL_MT_MODEL_ID }),
        removeLocalMtModel: () => {
          removedCalled++;
          return { ready: false, downloading: false, progressPct: 0, modelId: localMt.LOCAL_MT_MODEL_ID };
        },
      },
    });
    const stLocal = await ctrlLocal.handlePanelAction('state', { force: true });
    assert.equal(stLocal.localMt.ready, true);
    const rmRes = await ctrlLocal.handlePanelAction('translate.local', { op: 'remove' });
    assert.equal(rmRes.ready, false);
    assert.equal(removedCalled, 1);
    console.log('Test 7 (本地离线小模型占位符保真、SHA-256 门禁与全链路集成) PASSED');
  }

  console.log('\nALL TRANSLATE ENGINE TESTS PASSED!');
} finally {
  llmTranslation.stopAgyTranslator();
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

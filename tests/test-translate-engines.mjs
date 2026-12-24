import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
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

    // Gemini Helium 在线时自动模式应优先选中低耗全套餐可用的 gemini-helium-low
    const withHelium = agyCli.parseAgyModelsOutput(
      [
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'gemini-helium-low\tGemini Helium (Low)',
        'gemini-helium-xhigh\tGemini Helium (Extra)',
      ].join('\n')
    );
    const heliumPick = agyCli.resolveValidatedAgyModel('auto', withHelium);
    assert.equal(heliumPick.ok, true);
    assert.equal(heliumPick.modelId, 'gemini-helium-low', '在线包含 Gemini Helium 时 auto 应优先选中 gemini-helium-low');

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

  // 6. 混元 Hy-MT3 1.8B 单一本地离线引擎：兼容忽略旧 localMtProfile、专用模板、HTTPS/SHA-256 校验、GPU->CPU 回退、全链路集成、残留清理与 Ollama 复用
  {
    const localMt = require(path.join(PLUGIN_ROOT, 'lib/local-mt.cjs'));
    const localHyMt = require(path.join(PLUGIN_ROOT, 'lib/local-hymt.cjs'));

    // 6a. 旧 state.json 残留 localMtProfile 时静默忽略且不再暴露
    const migDirLegacy = path.join(tmpBase, 'mig-legacy');
    fs.mkdirSync(migDirLegacy, { recursive: true });
    fs.writeFileSync(
      path.join(migDirLegacy, 'state.json'),
      JSON.stringify({ translateEngine: 'local', localMtProfile: 'bergamot' }),
      'utf8'
    );
    const migState = cnCore.readState(migDirLegacy);
    assert.equal(migState.translateEngine, 'local');
    assert.equal('localMtProfile' in migState, false, 'v3.0.0 不应再保留已退役的 localMtProfile 字段');

    // 6b. 官方无 system-prompt 专用模板与输出清理
    assert.equal(localHyMt.isHyMtModelName('hf.co/tencent/Hy-MT3-7B-GGUF:Q4_K_M'), true);
    assert.equal(localHyMt.isHyMtModelName('Hy-MT2-1.8B'), true);
    assert.equal(localHyMt.isHyMtModelName('deepseek-chat'), false);
    const pCode = localHyMt.buildHyMtUserPrompt('Fix __KDC0__ race condition', { mode: 'thought' });
    assert.ok(pCode.includes('__KDC0__') && pCode.includes('原样保留'));
    const pTitle = localHyMt.buildHyMtUserPrompt('Refactor Auth Middleware', { mode: 'title' });
    assert.ok(pTitle.includes('简洁自然'));
    assert.equal(localHyMt.cleanHyMtOutput('<think>hmm</think>\n「重构鉴权中间件。」', { mode: 'title' }), '重构鉴权中间件');

    // 6c. 下载安全：拒绝 HTTP 降级重定向与篡改 SHA-256，且清理临时 .part 文件
    const secDir = path.join(tmpBase, 'hymt-sec');
    fs.mkdirSync(secDir, { recursive: true });
    await assert.rejects(
      () =>
        localHyMt.downloadHyMtModel({
          dataDir: secDir,
          skipRuntime: true,
          fetchFn: async () => ({
            ok: false,
            status: 302,
            headers: { get: () => 'http://evil.example.com/model.gguf' },
          }),
        }),
      /HTTPS/
    );
    await assert.rejects(
      () =>
        localHyMt.downloadHyMtModel({
          dataDir: secDir,
          skipRuntime: true,
          fetchFn: async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => new Uint8Array([9, 8, 7, 6]).buffer,
          }),
        }),
      /SHA-256/
    );
    const hySub = path.join(secDir, 'local-mt', 'hymt3');
    const badParts = fs.existsSync(hySub) ? fs.readdirSync(hySub).filter((f) => f.endsWith('.part')) : [];
    assert.equal(badParts.length, 0, 'Hy-MT3 校验失败必须清理 .part 文件');

    // 6d. 自定义 API 识别 Hy-MT 模型自动切用无 system 角色模板
    const customCapturedBodies = [];
    const customHyRes = await llmTranslation.requestModelTranslation({
      engine: 'custom',
      customBaseUrl: 'http://127.0.0.1:11434/v1',
      customModel: 'hf.co/tencent/Hy-MT3-7B-GGUF:Q4_K_M',
      userPrompt: localHyMt.buildHyMtUserPrompt('Check cache hit rate'),
      fetchFn: async (_url, init) => {
        customCapturedBodies.push(JSON.parse(String(init.body || '{}')));
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '检查缓存命中率' } }] }),
        };
      },
    });
    assert.equal(customHyRes.text, '检查缓存命中率');
    assert.equal(customCapturedBodies[0].messages.length, 1, '自定义 API 调用 Hy-MT 模型时不得附带 system 角色消息');
    assert.equal(customCapturedBodies[0].messages[0].role, 'user');

    // 6e. 真实本地回环 HTTP 服务端模拟 llama-server：验证 GPU 失败自动回退 CPU、思考/标题/测试全链路与残留清理
    const fakeDataDir = path.join(tmpBase, 'hymt-e2e');
    const fakeHyDir = path.join(fakeDataDir, 'local-mt', 'hymt3');
    const fakeBinDir = path.join(fakeHyDir, 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeExeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    fs.writeFileSync(path.join(fakeBinDir, fakeExeName), 'stub-exe', 'utf8');
    fs.writeFileSync(
      path.join(fakeBinDir, 'runtime-meta.json'),
      JSON.stringify({
        releaseTag: localHyMt.LLAMA_RELEASE_TAG,
        accel: 'Vulkan GPU',
        serverExe: fakeExeName,
        archiveSize: 100,
      }),
      'utf8'
    );
    const fakeModelFd = fs.openSync(path.join(fakeHyDir, localHyMt.HYMT3_MODEL_SPEC.name), 'w');
    fs.ftruncateSync(fakeModelFd, localHyMt.HYMT3_MODEL_SPEC.size);
    fs.closeSync(fakeModelFd);

    const noOllamaFetch = (url, init) => {
      if (String(url).includes(':11434/')) return Promise.reject(new Error('mock no ollama'));
      return globalThis.fetch(url, init);
    };

    const seenServerCalls = [];
    const spawnAttempts = [];
    const activeMockServers = [];
    const fakeSpawnLlama = (_exe, args) => {
      const portIdx = args.indexOf('--port');
      const nglIdx = args.indexOf('--n-gpu-layers');
      const port = Number(args[portIdx + 1]);
      const ngl = String(args[nglIdx + 1]);
      spawnAttempts.push({ port, ngl });

      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.exitCode = null;
      child.kill = () => {
        child.exitCode = 0;
        child.emit('exit', 0);
      };

      if (ngl === 'auto') {
        setImmediate(() => {
          child.stderr.emit('data', 'vulkan init failed');
          child.exitCode = 1;
          child.emit('exit', 1);
        });
        return child;
      }

      const srv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          seenServerCalls.push(parsed);
          const promptText = String(parsed?.messages?.[0]?.content || '');
          const tail = promptText.split('\n\n').pop() || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: `混元译:${tail}` } }] }));
        });
      });
      srv.listen(port, '127.0.0.1');
      activeMockServers.push(srv);
      const origKill = child.kill;
      child.kill = () => {
        try { srv.close(); } catch {}
        origKill();
      };
      return child;
    };

    try {
      localHyMt._resetHyMtTestState();
      const hyBatch = await localMt.translateBatchLocalMt(
        ['Fix __KDC0__ deadlock', 'Verify retry queue'],
        {
          dataDir: fakeDataDir,
          mode: 'thought',
          fetchFn: noOllamaFetch,
          spawnImpl: fakeSpawnLlama,
          idleTimeoutMs: 60_000,
        }
      );
      assert.equal(spawnAttempts.length, 2, 'GPU 启动失败时应自动以 CPU (-ngl 0) 重试一次');
      assert.equal(spawnAttempts[0].ngl, 'auto');
      assert.equal(spawnAttempts[1].ngl, '0');
      assert.equal(seenServerCalls.length, 2);
      assert.equal(seenServerCalls[0].messages.length, 1, 'Hy-MT3 推理必须发送无 system 角色的单 user 消息');
      assert.equal(seenServerCalls[0].messages[0].role, 'user');
      assert.deepEqual(hyBatch.translations, ['混元译:Fix __KDC0__ deadlock', '混元译:Verify retry queue']);
      assert.equal(hyBatch.modelId, localHyMt.HYMT3_MODEL_ID);

      // 6f. 通过 llmTranslation / titleTranslator / testTranslateConfig 验证单引擎全链路集成
      llmTranslation.clearThoughtTranslateCache();
      const rLocal = await llmTranslation.translateBatchToZhCN(['Debug __KDC0__ flow', 'Check worker'], {
        state: { translateEngine: 'local' },
        dataDir: fakeDataDir,
        fetchFn: noOllamaFetch,
        localMtSpawnImpl: fakeSpawnLlama,
      });
      assert.equal(rLocal.engine, 'local');
      assert.equal(rLocal.modelLabel, localMt.LOCAL_MT_MODEL_LABEL);
      assert.deepEqual(rLocal.translations, ['混元译:Debug __KDC0__ flow', '混元译:Check worker']);

      const titleMeta = {};
      const localTitles = await titleTranslator.translateTitlesBatch(['Fix Login Bug', 'Optimize Cache'], {
        state: { titleTranslateEngine: 'local' },
        dataDir: fakeDataDir,
        fetchFn: noOllamaFetch,
        localMtSpawnImpl: fakeSpawnLlama,
        metaOut: titleMeta,
      });
      assert.equal(titleMeta.engine, 'local');
      assert.equal(localTitles.length, 2);
      assert.ok(localTitles[0].includes('混元译'));

      const localTestRes = await llmTranslation.testTranslateConfig({
        state: { translateEngine: 'local' },
        dataDir: fakeDataDir,
        fetchFn: noOllamaFetch,
        localMtSpawnImpl: fakeSpawnLlama,
      });
      assert.equal(localTestRes.ok, true);
      assert.equal(localTestRes.engine, 'local');
      assert.ok(localTestRes.translated.includes('混元译:'));
      localMt.stopLocalMtWorker();

      // 6g. controller.mjs translate.local 与 state.localMt 契约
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

      // 6h. 删除模型应同时清理 hymt3 目录与历史遗留的 Bergamot 旧权重文件
      const legacyBgWasm = path.join(fakeDataDir, 'local-mt', 'bergamot-translator-3.0.wasm');
      const legacyBgBin = path.join(fakeDataDir, 'local-mt', 'model.enzh.intgemm.alphas.bin');
      fs.writeFileSync(legacyBgWasm, 'dummy-wasm', 'utf8');
      fs.writeFileSync(legacyBgBin, 'dummy-bin', 'utf8');
      localMt.removeLocalMtModel({ dataDir: fakeDataDir });
      assert.equal(fs.existsSync(fakeHyDir), false, '删除模型应清空 hymt3 目录');
      assert.equal(fs.existsSync(legacyBgWasm), false, '删除模型应顺手清理旧版 Bergamot wasm 残留');
      assert.equal(fs.existsSync(legacyBgBin), false, '删除模型应顺手清理旧版 Bergamot 权重残留');

      // 6i. 本机 Ollama 已拉取 hy-mt3 时自动复用，免下本地 GGUF
      localHyMt._resetHyMtTestState();
      const ollamaCalls = [];
      const ollamaMockFetch = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/tags')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ models: [{ name: 'hf.co/tencent/Hy-MT3-1.8B-GGUF:Q4_K_M' }] }),
          };
        }
        if (u.endsWith('/api/chat')) {
          const parsed = JSON.parse(String(init.body || '{}'));
          ollamaCalls.push(parsed);
          return {
            ok: true,
            status: 200,
            json: async () => ({ message: { content: 'Ollama混元译:检查缓存' } }),
          };
        }
        throw new Error(`unexpected url ${u}`);
      };
      const olRes = await localMt.translateBatchLocalMt(['Check cache'], {
        dataDir: fakeDataDir,
        fetchFn: ollamaMockFetch,
      });
      assert.equal(olRes.translations[0], 'Ollama混元译:检查缓存');
      assert.equal(ollamaCalls.length, 1);
      assert.equal(ollamaCalls[0].keep_alive, '5m');
      assert.equal(localMt.getLocalMtStatus({ dataDir: fakeDataDir }).backend, 'ollama');

      // 6j. 自研 kupa-mt-engine (CUDA VMM 极速底座) 自动识别、--start-sleeping 预热、POST /wake 与 /v1/translate-batch 单次批量推理
      if (process.platform === 'win32' && process.arch === 'x64') {
        localHyMt._resetHyMtTestState();
        const kupaDataDir = path.join(tmpBase, 'hymt-kupa-vmm');
        const kupaHyDir = path.join(kupaDataDir, 'local-mt', 'hymt3');
        const kupaEngDir = path.join(kupaHyDir, 'kupa-engine');
        const kupaCudaBin = path.join(kupaEngDir, 'cuda-bin');
        fs.mkdirSync(kupaCudaBin, { recursive: true });
        fs.writeFileSync(path.join(kupaEngDir, 'kupa-mt-engine.exe'), 'stub-vmm-exe', 'utf8');
        for (const dll of ['llama.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cuda.dll', 'cublas64_13.dll', 'cublasLt64_13.dll']) {
          fs.writeFileSync(path.join(kupaCudaBin, dll), 'stub-dll', 'utf8');
        }
        const kModelFd = fs.openSync(path.join(kupaHyDir, localHyMt.HYMT3_MODEL_SPEC.name), 'w');
        fs.ftruncateSync(kModelFd, localHyMt.HYMT3_MODEL_SPEC.size);
        fs.closeSync(kModelFd);

        const kupaDisk = localHyMt.inspectInstalledHyMt(kupaDataDir);
        assert.equal(kupaDisk.ready, true, '存在自研 CUDA VMM 底座与模型时应识别为就绪');
        assert.equal(kupaDisk.kupaEngine.available, true);

        const seenSpawnArgs = [];
        let wakeHits = 0;
        let batchHits = 0;
        const fakeSpawnKupaVmm = (_exe, args) => {
          seenSpawnArgs.push(args);
          const port = Number(args[args.indexOf('--port') + 1]);
          const child = new EventEmitter();
          child.stderr = new EventEmitter();
          child.exitCode = null;
          const srv = http.createServer((req, res) => {
            if (req.url === '/health') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'ok', engine: 'kupa-mt-cuda-vmm', sleeping: true }));
              return;
            }
            if (req.url === '/wake' && req.method === 'POST') {
              wakeHits++;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, sleeping: false, wake_ms: 71.5 }));
              return;
            }
            if (req.url === '/v1/translate-batch' && req.method === 'POST') {
              let body = '';
              req.on('data', (c) => { body += c; });
              req.on('end', () => {
                batchHits++;
                const parsed = JSON.parse(body || '{}');
                const translations = (parsed.prompts || []).map((p) => `VMM批译:${String(p).split('\n\n').pop() || ''}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ translations }));
              });
              return;
            }
            res.writeHead(404);
            res.end();
          });
          srv.listen(port, '127.0.0.1');
          activeMockServers.push(srv);
          child.kill = () => {
            try { srv.close(); } catch {}
            child.exitCode = 0;
            child.emit('exit', 0);
          };
          return child;
        };

        const prewarmRes = await localMt.warmupLocalMt({
          dataDir: kupaDataDir,
          startSleeping: true,
          fetchFn: noOllamaFetch,
          spawnImpl: fakeSpawnKupaVmm,
        });
        assert.equal(prewarmRes.ok, true);
        assert.equal(prewarmRes.engineKind, 'kupa-mt-cuda-vmm');
        assert.ok(seenSpawnArgs[0].includes('--start-sleeping'), '后台静默预热应携带 --start-sleeping 避免开机占显存');
        assert.equal(wakeHits, 0, 'startSleeping 预热后不应立即触发 /wake');

        const wakeRes = await localMt.warmupLocalMt({
          dataDir: kupaDataDir,
          startSleeping: false,
          fetchFn: noOllamaFetch,
          spawnImpl: fakeSpawnKupaVmm,
        });
        assert.equal(wakeRes.ok, true);
        assert.equal(wakeHits, 1, '悬停提前唤醒应向已运行底座发送 POST /wake');

        const batchOut = await localMt.translateBatchLocalMt(['Alpha __KDC0__', 'Beta task', 'Gamma check'], {
          dataDir: kupaDataDir,
          fetchFn: noOllamaFetch,
          spawnImpl: fakeSpawnKupaVmm,
        });
        assert.equal(batchHits, 1, '多段翻译应合并为 1 次 /v1/translate-batch 锁步批推理请求');
        assert.deepEqual(batchOut.translations, ['VMM批译:Alpha __KDC0__', 'VMM批译:Beta task', 'VMM批译:Gamma check']);

        // controller translate.local op:'wake' 路由契约
        let ctrlWakeCalls = 0;
        const ctrlWake = createSidecarController({
          pluginRoot: PLUGIN_ROOT,
          cnCore: {
            ...cnCore,
            readState: () => cnCore.readState(kupaDataDir),
            inspectEnvironment: (o) => cnCore.inspectEnvironment({ ...o, dataDir: kupaDataDir, manualDir: 'C:/missing' }),
            updateSettings: (p, o) => cnCore.updateSettings(p, { ...o, dataDir: kupaDataDir, manualDir: 'C:/missing' }),
          },
          llmTranslation: {
            ...llmTranslation,
            getLocalMtStatus: () => ({ ready: true, downloading: false, progressPct: 100, backend: 'CUDA VMM 极速底座' }),
            warmupLocalMt: async () => {
              ctrlWakeCalls++;
              return { ok: true, engineKind: 'kupa-mt-cuda-vmm' };
            },
          },
        });
        const wAct = await ctrlWake.handlePanelAction('translate.local', { op: 'wake', background: false });
        assert.equal(wAct.ok, true);
        assert.equal(ctrlWakeCalls, 1);
      }
    } finally {
      localHyMt._resetHyMtTestState();
      for (const s of activeMockServers) {
        try { s.close(); } catch {}
      }
    }
    console.log('Test 6 (Hy-MT3 1.8B 单一本地引擎、GPU->CPU 回退、全链路集成、残留清理与 Ollama 自动复用) PASSED');
  }

  console.log('\nALL TRANSLATE ENGINE TESTS PASSED!');
} finally {
  llmTranslation.stopAgyTranslator();
  llmTranslation.stopLocalMtWorker();
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

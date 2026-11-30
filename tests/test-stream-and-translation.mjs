import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PLUGIN_ROOT } from './_helpers.mjs';
import { callLocalLsRpcStream, clearLsProtocolCache } from '../lib/ls-rpc.mjs';
import { createDeadlineBudget } from '../lib/hook-io.mjs';
import { runCommandGuard } from '../hooks/command-guard.mjs';

const require = createRequire(import.meta.url);
const projectorMod = require(path.join(PLUGIN_ROOT, 'lib/stream-json-projector.cjs'));
const llmTranslation = require(path.join(PLUGIN_ROOT, 'lib/llm-translation.cjs'));

// 1. Canonical streaming JSON projector: drops non-whitelisted huge fields, preserves SCALAR/DURATION/SUMMARY_ENTRY
{
  const schema = {
    trajectorySummaries: { [projectorMod.SUMMARY_ENTRY]: { status: projectorMod.SCALAR } },
    generatorMetadata: {
      '*': {
        chatModel: {
          timeToFirstToken: projectorMod.DURATION,
          usage: { inputTokens: projectorMod.SCALAR },
        },
      },
    },
  };
  const proj = projectorMod.createStreamJsonProjector(schema);
  const raw = JSON.stringify({
    trajectorySummaries: {
      '11111111-2222-3333-4444-555555555555': { status: 'IDLE', giantPayload: 'x'.repeat(50000) },
    },
    generatorMetadata: [
      {
        chatModel: {
          timeToFirstToken: { seconds: 1, nanos: 500000000 },
          usage: { inputTokens: '1234', ignoredBlob: 'y'.repeat(50000) },
        },
      },
    ],
  });
  for (let i = 0; i < raw.length; i += 37) {
    proj.write(raw.slice(i, i + 37));
  }
  const out = proj.finish();
  assert.equal(out.trajectorySummaries['11111111-2222-3333-4444-555555555555'].status, 'IDLE');
  assert.equal(out.trajectorySummaries['11111111-2222-3333-4444-555555555555'].giantPayload, undefined);
  assert.equal(out.generatorMetadata[0].chatModel.timeToFirstToken.seconds, 1);
  assert.equal(out.generatorMetadata[0].chatModel.usage.inputTokens, '1234');
  assert.equal(out.generatorMetadata[0].chatModel.usage.ignoredBlob, undefined);
}

// 2. callLocalLsRpcStream over loopback HTTP + protocol cache
{
  clearLsProtocolCache();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ generatorMetadata: [{ chatModel: { model: 'g4' } }], unused: 'drop' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const res = await callLocalLsRpcStream(
      `127.0.0.1:${port}`,
      'tok',
      'GetCascadeTrajectoryGeneratorMetadata',
      { cascadeId: 'abc' },
      {
        connectHeader: true,
        createProjector: () =>
          projectorMod.createStreamJsonProjector({
            generatorMetadata: { '*': { chatModel: { model: projectorMod.SCALAR } } },
          }),
      }
    );
    assert.equal(res.generatorMetadata[0].chatModel.model, 'g4');
    assert.equal(res.unused, undefined);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

// 3. llm-translation endpointKey cache isolation (switching LS ports invalidates model catalog cache)
{
  llmTranslation.clearThoughtModelCache();
  let calls = 0;
  const makeRpc = (modelName) => async (method) => {
    if (method === 'GetUserStatus') {
      calls++;
      return {
        cascadeModelConfigData: {
          clientModelConfigs: [{ label: modelName, modelOrAlias: { model: `MODEL_${modelName}` } }],
        },
      };
    }
    return {};
  };
  const r1 = await llmTranslation.listAvailableTranslationModels({ endpointKey: 'ep-1', lsRpcFn: makeRpc('ALPHA') });
  const r1Cached = await llmTranslation.listAvailableTranslationModels({ endpointKey: 'ep-1', lsRpcFn: makeRpc('BETA') });
  assert.equal(calls, 1, '同一 endpointKey 应命中 5 分钟模型目录缓存');
  assert.ok(r1.models.some((m) => m.id === 'MODEL_ALPHA'));
  assert.ok(r1Cached.models.some((m) => m.id === 'MODEL_ALPHA'));

  const r2 = await llmTranslation.listAvailableTranslationModels({ endpointKey: 'ep-2', lsRpcFn: makeRpc('BETA') });
  assert.equal(calls, 2, '切换 endpointKey 后必须立即失效旧模型目录缓存');
  assert.ok(r2.models.some((m) => m.id === 'MODEL_BETA'));
}

// 4. hook-io deadline budget & testable runCommandGuard
{
  const b = createDeadlineBudget(2000);
  assert.ok(b.remainingMs() > 0 && b.remainingMs() <= 2000);
  assert.equal(b.expired(100), false);
  assert.ok(b.clamp(5000) <= 2000);
  assert.ok(b.clamp(100, 300) <= 100, 'clamp 不得突破 requestedMs 上限');

  const bZero = createDeadlineBudget(0);
  assert.equal(bZero.remainingMs(), 0, 'totalMs=0 必须立即耗尽而非回退默认值');
  assert.equal(bZero.clamp(500), 0);

  const res = runCommandGuard(
    { toolCall: { name: 'run_command', args: { CommandLine: 'python -c "print(\\"hi\\")"', NotificationTimeoutSeconds: 60 } } },
    { state: { pwshCommandGuard: true } }
  );
  assert.equal(res.decision, 'deny');
}

// 5. callLocalLsRpcStream HTTP 200 projector error must NOT trigger protocol fallback
{
  let hitCount = 0;
  const errServer = http.createServer((req, res) => {
    hitCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ huge: 'x'.repeat(2048) }));
  });
  await new Promise((r) => errServer.listen(0, '127.0.0.1', r));
  try {
    const port = errServer.address().port;
    await assert.rejects(
      () =>
        callLocalLsRpcStream(
          `127.0.0.1:${port}`,
          'tok',
          'GetCascadeTrajectoryGeneratorMetadata',
          {},
          {
            createProjector: () => projectorMod.createStreamJsonProjector({ huge: projectorMod.SCALAR }, { maxBytes: 128 }),
          }
        ),
      /内存上限/
    );
    assert.equal(hitCount, 1, 'HTTP 200 后投影器抛错不得切协议重试');
  } finally {
    await new Promise((r) => errServer.close(r));
  }
}

// 6. getLsModelConfigs endpoint switch race isolation
{
  let releaseOld = null;
  const oldPromise = new Promise((r) => {
    releaseOld = r;
  });
  const pOld = llmTranslation.listAvailableTranslationModels({
    endpointKey: 'ep-race-old',
    lsRpcFn: async () => {
      await oldPromise;
      return {
        cascadeModelConfigData: {
          clientModelConfigs: [{ label: 'OLD', modelOrAlias: { model: 'MODEL_OLD' } }],
        },
      };
    },
  });
  const resNew = await llmTranslation.listAvailableTranslationModels({
    endpointKey: 'ep-race-new',
    lsRpcFn: async () => ({
      cascadeModelConfigData: {
        clientModelConfigs: [{ label: 'NEW', modelOrAlias: { model: 'MODEL_NEW' } }],
      },
    }),
  });
  releaseOld();
  await pOld;
  const resNewAgain = await llmTranslation.listAvailableTranslationModels({
    endpointKey: 'ep-race-new',
    lsRpcFn: async () => {
      throw new Error('不应穿透缓存');
    },
  });
  assert.ok(resNew.models.some((m) => m.id === 'MODEL_NEW'));
  assert.ok(resNewAgain.models.some((m) => m.id === 'MODEL_NEW'));
  assert.ok(!resNewAgain.models.some((m) => m.id === 'MODEL_OLD'), '旧端点飞行请求绝不可污染新端点缓存');
}

console.log('ALL BATCH 2 STREAM, TRANSLATION & HOOK TESTS PASSED!');

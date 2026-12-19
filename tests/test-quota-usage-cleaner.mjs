import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildUsageSummary,
  createQuotaUsageService,
  detectCacheDrops,
  formatResetCountdown,
  parseQuotaPools,
  parseTranscriptJsonlUsage,
} from '../lib/quota-usage.mjs';
import {
  cleanBrainCacheAsync,
  scanBrainCacheAsync,
} from '../lib/brain-cleaner.mjs';
import {
  exportConversationToFile,
  renderConversationMarkdown,
} from '../lib/conversation-exporter.mjs';

const results = [];
async function run(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || String(err) });
    console.error(`FAIL: ${name}\n`, err);
  }
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'kupa-v220-qwc-'));

try {
  await run('1. parseQuotaPools keeps pools stable across balance changes & handles protobuf3 omitted 0', () => {
    const now = Date.parse('2026-11-28T16:00:00Z');
    const makeCfg = (claudeRem) => ({
      userStatus: {
        planStatus: { planInfo: { planName: 'Pro' }, availablePromptCredits: 500 },
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'M1' }, quotaInfo: { remainingFraction: 0.967, resetTime: '2026-11-28T18:30:00Z' } },
            { label: 'Gemini 3.8 Flash (Medium)', modelOrAlias: { model: 'M3' }, quotaInfo: { remainingFraction: 0.967, resetTime: '2026-11-28T18:30:00Z' } },
            { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'M4' }, quotaInfo: claudeRem === 0 ? { resetTime: '2026-11-28T20:00:00Z' } : { remainingFraction: claudeRem, resetTime: '2026-11-28T20:00:00Z' } },
            { label: 'GPT-OSS 120B (Medium)', modelOrAlias: { model: 'M5' }, quotaInfo: { remainingFraction: 1, resetTime: '2026-11-28T20:00:00Z' } },
          ],
        },
      },
    });
    const at100 = parseQuotaPools(makeCfg(1), { nowMs: now });
    const at90 = parseQuotaPools(makeCfg(0.9), { nowMs: now });
    const at0 = parseQuotaPools(makeCfg(0), { nowMs: now });
    // Pool count remains stable (3: Gemini / Claude / GPT) whether Claude is 100%, 90%, or 0%
    assert.equal(at100.pools.length, 3);
    assert.equal(at90.pools.length, 3);
    assert.equal(at0.pools.length, 3);
    assert.equal(at0.pools[1].name, 'Claude 系列');
    assert.equal(at0.pools[1].remainingPct, 0);
    assert.equal(at0.pools[1].status, 'critical');
    assert.equal(formatResetCountdown('2026-11-28T16:00:30Z', now), '即将重置');

    // Gemini Helium + (Extra) 思考档位归属 gemini 家族且正确剥离后缀
    const heliumParsed = parseQuotaPools({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: 'Gemini Helium (Extra)', modelOrAlias: { model: 'gemini-helium-xhigh' }, quotaInfo: { remainingFraction: 0.88, resetTime: '2026-11-28T18:30:00Z' } },
            { label: 'Helium (High)', modelOrAlias: { model: 'gemini-helium-high' }, quotaInfo: { remainingFraction: 0.88, resetTime: '2026-11-28T18:30:00Z' } },
          ],
        },
      },
    }, { nowMs: now });
    assert.equal(heliumParsed.pools.length, 1);
    assert.deepEqual(heliumParsed.pools[0].families, ['gemini']);
    assert.ok(heliumParsed.pools[0].sampleModels.includes('Gemini Helium'), '应剥离 (Extra) 后缀保留规范模型名 Gemini Helium');
    assert.ok(heliumParsed.pools[0].sampleModels.includes('Helium'), '短名称 Helium 亦应归入 gemini 家族');
  });

  await run('2. detectCacheDrops flags sustained drop (>=2 consecutive turns) & ignores single shard cold-miss / short model switch', () => {
    const entries = [
      { stepIndices: [1], chatModel: { model: 'g4', usage: { inputTokens: 15000, cacheReadTokens: 85000 }, chatStartMetadata: { createdAt: '2026-11-28T10:01:00Z', checkpointIndex: '0' } } },
      // Single-turn shard cold miss immediately recovering -> MUST NOT false alarm!
      { stepIndices: [2], chatModel: { model: 'g4', usage: { inputTokens: 90000, cacheReadTokens: 0 }, chatStartMetadata: { createdAt: '2026-11-28T10:02:00Z', checkpointIndex: '0' } } },
      { stepIndices: [3], chatModel: { model: 'g4', usage: { inputTokens: 12000, cacheReadTokens: 88000 }, chatStartMetadata: { createdAt: '2026-11-28T10:03:00Z', checkpointIndex: '0' } } },
      // Genuine sustained drop (2 consecutive cold turns within 2 mins on same model & checkpoint) -> MUST FLAG!
      { stepIndices: [4], chatModel: { model: 'g4', usage: { inputTokens: 90000, cacheReadTokens: 10000 }, chatStartMetadata: { createdAt: '2026-11-28T10:04:00Z', checkpointIndex: '0' } } },
      { stepIndices: [5], chatModel: { model: 'g4', usage: { inputTokens: 88000, cacheReadTokens: 12000 }, chatStartMetadata: { createdAt: '2026-11-28T10:05:00Z', checkpointIndex: '0' } } },
      // Warm again on g4
      { stepIndices: [6], chatModel: { model: 'g4', usage: { inputTokens: 20000, cacheReadTokens: 80000 }, chatStartMetadata: { createdAt: '2026-11-28T10:06:00Z', checkpointIndex: '0' } } },
      // Short (<8k) request on different model 'claude' MUST reset boundary
      { stepIndices: [7], chatModel: { model: 'claude', usage: { inputTokens: 1000, cacheReadTokens: 0 }, chatStartMetadata: { createdAt: '2026-11-28T10:07:00Z', checkpointIndex: '0' } } },
      { stepIndices: [8], chatModel: { model: 'g4', usage: { inputTokens: 90000, cacheReadTokens: 10000 }, chatStartMetadata: { createdAt: '2026-11-28T10:08:00Z', checkpointIndex: '0' } } },
      { stepIndices: [9], chatModel: { model: 'g4', usage: { inputTokens: 90000, cacheReadTokens: 10000 }, chatStartMetadata: { createdAt: '2026-11-28T10:09:00Z', checkpointIndex: '0' } } },
    ];
    const drops = detectCacheDrops(entries, { convId: 'conv-1' });
    assert.equal(drops.length, 1);
    assert.equal(drops[0].prevPct, 88);
    assert.equal(drops[0].currPct, 12);
    // Past timestamp (>1 min ago) must NOT claim "即将重置"
    assert.equal(formatResetCountdown('2026-11-28T10:00:00Z', Date.parse('2026-11-28T12:00:00Z')), '');
  });

  await run('3. Usage stats align cacheWriteTokens denominator & empty transcript falls back to LS', async () => {
    const brainDir = join(tmpRoot, 'brain-usage');
    const dataDir = join(tmpRoot, 'data-usage');
    const convId = '11111111-1111-1111-1111-111111111111';
    const logsDir = join(brainDir, convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    // Transcript with ONLY USER_INPUT must NOT block LS fallback!
    writeFileSync(join(logsDir, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', created_at: nowIso, content: 'hi' }) + '\n', 'utf8');

    let lsFallbackCalls = 0;
    const svc = createQuotaUsageService({
      getLsConfigFn: () => ({ addr: '127.0.0.1:9999', csrf: 'x' }),
      getDataDirFn: () => dataDir,
      getBrainDirFn: () => brainDir,
      invokeRpcFn: async (method) => {
        if (method === 'GetAllCascadeTrajectories') {
          return { trajectorySummaries: { [convId]: { stepCount: 2, lastModifiedTime: nowIso } } };
        }
        return {};
      },
      streamGeneratorMetaFn: async () => {
        lsFallbackCalls++;
        return {
          generatorMetadatas: [
            {
              chatModel: {
                model: 'g4',
                usage: { inputTokens: 2000, cacheReadTokens: 8000, cacheWriteTokens: 10000, outputTokens: 100 },
                chatStartMetadata: { createdAt: nowIso },
              },
            },
          ],
        };
      },
    });

    const summary = await svc.getUsageStats({ force: true });
    assert.equal(lsFallbackCalls, 1);
    assert.equal(summary.today.totalTokens, 20100);
    assert.equal(summary.today.cacheHitRate, 40);
    assert.equal(summary.heatmap.length, 84);

    // 3b. Small (<= 4 MiB) transcript with real PLANNER_RESPONSE must backfill directly without LS fallback
    const convId2 = '22222222-2222-2222-2222-222222222222';
    const logsDir2 = join(brainDir, convId2, '.system_generated', 'logs');
    mkdirSync(logsDir2, { recursive: true });
    writeFileSync(
      join(logsDir2, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
      }) + '\n',
      'utf8'
    );
    const summary2 = await svc.getUsageStats({ force: true });
    assert.equal(lsFallbackCalls, 1, '本地 <=4MiB transcript 应直接读取回填，不应回退 LS');
    assert.equal(summary2.today.totalTokens, 20100 + 10500);
  });

  await run('4. Brain Cleaner blocks cross-session junctions, protects fresh scratch files & locks scanToken', async () => {
    const brainDir = join(tmpRoot, 'brain-clean');
    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 72 * 3600 * 1000);

    const oldConvId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const freshSubConvId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const protectedConvId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

    // Protected target conversation (also referenced by a junction trap inside oldConv!)
    const protDir = join(brainDir, protectedConvId);
    mkdirSync(join(protDir, 'tasks'), { recursive: true });
    writeFileSync(join(protDir, 'tasks', 'keep-me.log'), 'protected', 'utf8');

    // Old cleanable conversation with valid scratch + junction trap in .system_generated -> protDir
    const oldDir = join(brainDir, oldConvId);
    mkdirSync(join(oldDir, 'scratch'), { recursive: true });
    writeFileSync(join(oldDir, 'scratch', 'old.js'), 'x'.repeat(2048));
    writeFileSync(join(oldDir, 'plan.md'), '# Keep Plan');
    utimesSync(join(oldDir, 'scratch', 'old.js'), oldTime, oldTime);
    utimesSync(join(oldDir, 'scratch'), oldTime, oldTime);
    utimesSync(join(oldDir, 'plan.md'), oldTime, oldTime);
    utimesSync(oldDir, oldTime, oldTime);
    try {
      symlinkSync(protDir, join(oldDir, '.system_generated'), 'junction');
    } catch {}
    utimesSync(oldDir, oldTime, oldTime);

    // Conversation with old root mtime (72h) BUT freshly modified scratch file (now!) -> MUST BE PROTECTED!
    const freshSubDir = join(brainDir, freshSubConvId);
    mkdirSync(join(freshSubDir, 'scratch'), { recursive: true });
    writeFileSync(join(freshSubDir, 'scratch', 'working.js'), 'y'.repeat(4096));
    utimesSync(freshSubDir, oldTime, oldTime);

    const scan = await scanBrainCacheAsync({ brainDir, minAgeHours: 24, nowMs, force: true });
    assert.ok(scan.scanToken);
    assert.equal(scan.cleanableConversationCount, 1);
    assert.equal(scan.reclaimableBytes, 2048);

    // Touch old.js AFTER scan preview -> scanToken clean must detect change and skip!
    writeFileSync(join(oldDir, 'scratch', 'old.js'), 'x'.repeat(2048) + 'new');
    const skippedRes = await cleanBrainCacheAsync({ brainDir, minAgeHours: 24, scanToken: scan.scanToken, nowMs: Date.now() });
    assert.equal(skippedRes.removedCount, 0);
    assert.equal(skippedRes.skippedChanged, 1);
    assert.equal(existsSync(join(oldDir, 'scratch', 'old.js')), true);

    // Re-backdate & clean cleanly
    utimesSync(join(oldDir, 'scratch', 'old.js'), oldTime, oldTime);
    utimesSync(join(oldDir, 'scratch'), oldTime, oldTime);
    utimesSync(oldDir, oldTime, oldTime);
    const scan2 = await scanBrainCacheAsync({ brainDir, minAgeHours: 24, nowMs, force: true });
    const cleanRes = await cleanBrainCacheAsync({ brainDir, minAgeHours: 24, scanToken: scan2.scanToken, nowMs });
    assert.equal(cleanRes.freedBytes, 2048 + 3);
    assert.equal(existsSync(join(oldDir, 'scratch')), false);
    assert.equal(existsSync(join(oldDir, 'plan.md')), true);
    assert.equal(existsSync(join(protDir, 'tasks', 'keep-me.log')), true);
    assert.equal(existsSync(join(freshSubDir, 'scratch', 'working.js')), true);
  });

  await run('5. Markdown export matches full log by step_index, preserves triple newlines & uses exclusive wx', async () => {
    const brainDir = join(tmpRoot, 'brain-export');
    const outDir = join(tmpRoot, 'downloads');
    const convId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const logsDir = join(brainDir, convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const codeBody = '```txt\nline1\n\n\nline2\n```';
    const compact = [
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', model: 'g4', content: 'short...', truncated_fields: ['content'] }),
    ].join('\n') + '\n';
    // Misaligned line numbers: step 9 on line 0, step 10 on line 1!
    const full = [
      JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', model: 'g4', content: 'WRONG_STEP_9' }),
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', model: 'g4', content: codeBody }),
    ].join('\n') + '\n';

    writeFileSync(join(logsDir, 'transcript.jsonl'), compact, 'utf8');
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), full, 'utf8');

    const mdRes = await renderConversationMarkdown({ conversationId: convId, brainDir, title: '代码换行验证' });
    assert.ok(mdRes.markdown.includes(codeBody), 'Must preserve exact triple newlines inside code block');
    assert.ok(!mdRes.markdown.includes('WRONG_STEP_9'), 'Must pair by step_index rather than raw line number');

    const e1 = await exportConversationToFile({ conversationId: convId, brainDir, outputDir: outDir, title: '同分导出', nowMs: 1700000000000 });
    const e2 = await exportConversationToFile({ conversationId: convId, brainDir, outputDir: outDir, title: '同分导出', nowMs: 1700000000000 });
    assert.notEqual(e1.filePath, e2.filePath);
    assert.equal(existsSync(e1.filePath), true);
    assert.equal(existsSync(e2.filePath), true);
  });

  await run('6. quota-usage.mjs uses async fs.promises for brain transcript scan and aggregates cleanly', async () => {
    const src = readFileSync(new URL('../lib/quota-usage.mjs', import.meta.url), 'utf8');
    assert.equal(/\b(?:readdirSync|statSync|readFileSync)\b/.test(src), false, 'quota-usage.mjs 不得残留同步目录/日志读盘调用');

    const brainDir = join(tmpRoot, 'brain-async-scan');
    const dataDir = join(tmpRoot, 'data-async-scan');
    const convId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const logsDir = join(brainDir, convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    // 根目录杂散文件应由 withFileTypes 直接跳过
    writeFileSync(join(brainDir, 'stray.json'), '{}', 'utf8');
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        model: 'gemini-4-neon',
        input_tokens: 1200,
        cache_read_tokens: 4800,
        output_tokens: 300,
      })}\n`,
      'utf8'
    );

    const svc = createQuotaUsageService({
      getLsConfigFn: () => null,
      getDataDirFn: () => dataDir,
      getBrainDirFn: () => brainDir,
    });
    const stats = await svc.getUsageStats({ force: true });
    assert.equal(stats.today.requests, 1);
    assert.equal(stats.today.inputTokens, 1200);
    assert.equal(stats.today.cacheReadTokens, 4800);
    assert.equal(stats.today.outputTokens, 300);
  });

  await run('7. scanBrainCacheAsync & cleanBrainCacheAsync support single-flight, 15s TTL cache, TOCTOU & cache invalidation', async () => {
    const brainDir = join(tmpRoot, 'brain-clean-async');
    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 72 * 3600 * 1000);
    const convA = '12121212-1212-1212-1212-121212121212';
    const convB = '34343434-3434-3434-3434-343434343434';

    const dirA = join(brainDir, convA);
    mkdirSync(join(dirA, 'scratch'), { recursive: true });
    writeFileSync(join(dirA, 'scratch', 'temp.log'), 'a'.repeat(3072), 'utf8');
    writeFileSync(join(dirA, 'notes.md'), '# keep', 'utf8');
    utimesSync(join(dirA, 'scratch', 'temp.log'), oldTime, oldTime);
    utimesSync(join(dirA, 'scratch'), oldTime, oldTime);
    utimesSync(join(dirA, 'notes.md'), oldTime, oldTime);
    utimesSync(dirA, oldTime, oldTime);

    const dirB = join(brainDir, convB);
    mkdirSync(join(dirB, 'scratch'), { recursive: true });
    writeFileSync(join(dirB, 'scratch', 'fresh.log'), 'b'.repeat(1024), 'utf8');

    // Concurrent calls share single-flight promise and identical scanToken
    const [s1, s2] = await Promise.all([
      scanBrainCacheAsync({ brainDir, minAgeHours: 24, nowMs }),
      scanBrainCacheAsync({ brainDir, minAgeHours: 24, nowMs }),
    ]);
    assert.equal(s1.scanToken, s2.scanToken, '并发 scanBrainCacheAsync 应复用 single-flight');
    assert.equal(s1.cleanableConversationCount, 1);
    assert.equal(s1.protectedConversationCount, 1);
    assert.equal(s1.reclaimableBytes, 3072);

    // Subsequent call within 15s TTL returns cached response
    const s3 = await scanBrainCacheAsync({ brainDir, minAgeHours: 24, nowMs: nowMs + 5000 });
    assert.equal(s3.scanToken, s1.scanToken, '15s TTL 内重复扫描应命中缓存');

    assert.equal(s1.totalBytes, s1.reclaimableBytes + s1.protectedBytes);

    // Clean async consumes scanToken, removes target, invalidates cache & rescans fresh
    const cleanRes = await cleanBrainCacheAsync({ brainDir, minAgeHours: 24, scanToken: s1.scanToken, nowMs });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.removedCount, 1);
    assert.equal(cleanRes.freedBytes, 3072);
    assert.equal(cleanRes.remainingReclaimableBytes, 0);
    assert.ok(cleanRes.scanAfter && cleanRes.scanAfter.scanToken !== s1.scanToken);
    assert.equal(existsSync(join(dirA, 'scratch')), false);
    assert.equal(existsSync(join(dirA, 'notes.md')), true);
    assert.equal(existsSync(join(dirB, 'scratch', 'fresh.log')), true);
  });

  await run('8. quota-usage caches 0-request empty snapshots & pushTranscriptLine skips JSON.parse on non-token lines', async () => {
    const brainDir = join(tmpRoot, 'brain-empty-negcache');
    const dataDir = join(tmpRoot, 'data-empty-negcache');
    const convEmpty = '56565656-5656-5656-5656-565656565656';
    const logsDir = join(brainDir, convEmpty, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(join(logsDir, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: 'ping' }) + '\n', 'utf8');

    let lsGenCalls = 0;
    const svc = createQuotaUsageService({
      getLsConfigFn: () => ({ addr: '127.0.0.1:9999', csrf: 'tok' }),
      getDataDirFn: () => dataDir,
      getBrainDirFn: () => brainDir,
      invokeRpcFn: async (method) => {
        if (method === 'GetAllCascadeTrajectories') {
          return { trajectorySummaries: { [convEmpty]: { stepCount: 1, lastModifiedTime: nowIso } } };
        }
        return {};
      },
      streamGeneratorMetaFn: async () => {
        lsGenCalls++;
        return { generatorMetadata: [] };
      },
    });

    const first = await svc.getUsageStats({ force: true });
    assert.equal(lsGenCalls, 1);
    assert.equal(first.trackedConversations, 0);
    const diskLedger = JSON.parse(readFileSync(join(dataDir, 'usage-stats.json'), 'utf8'));
    assert.equal(diskLedger.convSnapshots[convEmpty]?.source, 'ls-empty');
    assert.equal(diskLedger.convSnapshots[convEmpty]?.requests, 0);
    assert.ok(diskLedger.convSnapshots[convEmpty]?.checkedTranscriptSig);

    // Subsequent cache-miss sync MUST NOT re-query LS for unchanged 0-request trajectory
    svc.invalidate();
    await svc.getUsageStats({ force: false });
    assert.equal(lsGenCalls, 1, '0-request 空快照应阻止后续轮次穿透重拉 LS RPC');

    // pushTranscriptLine regex pre-check skips JSON.parse for escaped TOOL_RESULT & 0-token PLANNER_RESPONSE
    const lines = [
      JSON.stringify({ type: 'TOOL_RESULT', content: 'fake "type":"PLANNER_RESPONSE","input_tokens":99999 ' + 'x'.repeat(2048) }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 0, output_tokens: 0, thinking: 'y'.repeat(2048) }),
      JSON.stringify({ type: 'CHECKPOINT' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: nowIso, input_tokens: 500, cache_read_tokens: 1500, output_tokens: 200 }),
    ].join('\n');

    const origParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = (...args) => {
      parseCount++;
      return origParse(...args);
    };
    let parsed;
    try {
      parsed = parseTranscriptJsonlUsage(lines, { convId: 'conv-regex', fallbackIso: nowIso });
    } finally {
      JSON.parse = origParse;
    }
    assert.equal(parseCount, 2, '仅 CHECKPOINT 与含非零 token 的 PLANNER_RESPONSE 应进入 JSON.parse');
    assert.equal(parsed.requests, 1);
  });
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);

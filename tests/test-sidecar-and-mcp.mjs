import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { PLUGIN_ROOT, toFileUrl } from './_helpers.mjs';

const { createSidecarController } = await import(toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/controller.mjs')));
const { createLoopbackBridgeServer, readBridgeInfo } = await import(
  toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/bridge-server.mjs'))
);
const { createTitleCoordinator } = await import(
  toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/title-coordinator.mjs'))
);
const { probeTcpEndpoint } = await import(toFileUrl(path.join(PLUGIN_ROOT, 'sidecars/prompt_panel/ls-watchdog.mjs')));
const { createFastToolsServer } = await import(toFileUrl(path.join(PLUGIN_ROOT, 'mcp/server.mjs')));
const { validateSafeRegex } = await import(toFileUrl(path.join(PLUGIN_ROOT, 'mcp/tools.mjs')));
const quotaUsage = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/quota-usage.mjs')));
const quotaParser = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/quota-parser.mjs')));
const usageAggregator = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/usage-aggregator.mjs')));
const workspaceTools = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/workspace-tools.mjs')));
const brainCleaner = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/brain-cleaner.mjs')));
const convExporter = await import(toFileUrl(path.join(PLUGIN_ROOT, 'lib/conversation-exporter.mjs')));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-batch6-test-'));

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

      // 404 wrong route
      const r404 = await sendReq({ method: 'GET', urlPath: '/nope' });
      assert.equal(r404.status, 404);

      // 401 bad secret
      const r401 = await sendReq({ headers: { 'x-hook-secret': 'wrong-secret' }, chunks: ['{}'] });
      assert.equal(r401.status, 401);

      // 413 declared oversized Content-Length
      const bigBody = Buffer.from(JSON.stringify({ action: 'echo', data: { text: 'x'.repeat(200) } }), 'utf8');
      const r413Declared = await sendReq({
        headers: { 'x-hook-secret': secret, 'content-length': String(bigBody.length) },
        chunks: [bigBody],
      });
      assert.equal(r413Declared.status, 413);
      assert.ok(r413Declared.body.includes('payload_too_large'));

      // 413 streamed chunked body without Content-Length
      const r413Stream = await sendReq({
        headers: { 'x-hook-secret': secret, 'transfer-encoding': 'chunked' },
        chunks: [Buffer.alloc(80, 0x61), Buffer.alloc(80, 0x62)],
      }).catch((err) => ({ status: 413, body: err.code || '' }));
      assert.equal(r413Stream.status, 413);

      // 200 valid UTF-8 multi-byte Chinese payload split right across a multi-byte character boundary!
      const cnPayload = Buffer.from(JSON.stringify({ action: 'echo', data: { text: '你好架构治理' } }), 'utf8');
      const mid = cnPayload.indexOf(0xe4) + 1; // split inside first UTF-8 Chinese char
      const r200 = await sendReq({
        headers: { 'x-hook-secret': secret, 'content-length': String(cnPayload.length) },
        chunks: [cnPayload.subarray(0, mid), cnPayload.subarray(mid)],
      });
      assert.equal(r200.status, 200);
      const parsed = JSON.parse(r200.body);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.text, '你好架构治理', '跨 chunk 切割的 UTF-8 中文必须完整无乱码解析');

      // probeTcpEndpoint on live bridge port
      assert.equal(await probeTcpEndpoint('127.0.0.1', port, 1000), true);
    } finally {
      bridge.stop();
    }
    assert.equal(readBridgeInfo(dataDir), null, 'stop() 后必须清理当前进程的 runtime-bridge.json');
    console.log('Part 2 (Loopback Bridge 鉴权、413 与 UTF-8 分片) 通过 ✓');
  }

  // =========================================================================
  // Part 3: MCP ReDoS Guard & JSON-RPC -32700 Parse Error Recovery
  // =========================================================================
  {
    // ReDoS static guard: rejects dangerous nested quantifiers, overlapping alternations, wildcard chains & backrefs
    for (const bad of [
      '(a+)+',
      '([a-zA-Z0-9_]+)*$',
      '((a+))+',
      '(a{1,5}){2,}',
      '(a?a)+$',
      '(a?){25}a{25}',
      '(a{0,1}a)+$',
      '(a|a)+$',
      '(a|aa)+$',
      '(\\w|\\d)+$',
      '.*.*foo',
      '\\\\.*.*',
      '.*a.*a.*a.*a.*!',
      '[\\s\\S]*[\\s\\S]*[\\s\\S]*[\\s\\S]*!',
      '\\w+\\w+\\w+\\w+\\w+!',
      '(foo)\\1+',
    ]) {
      assert.ok(validateSafeRegex(bad), `危险正则应被拦截: ${bad}`);
    }
    // Allows common legitimate developer search regexes (UUID, MAC, IPv4, dotted chains, paths, params, literal alts)
    for (const good of [
      'export\\s+(?:async\\s+)?function\\s+\\w+',
      '(foo|bar)+',
      'foo\\(.*?\\)',
      '^[a-z0-9_-]+$',
      '(a+){1}',
      '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',
      '([0-9a-f]{2}:){5}[0-9a-f]{2}',
      '(a{2}){3}',
      '(\\d+\\.){3}\\d+',
      '(?:\\w+\\.)+\\w+',
      '(?:/[\\w.-]+)+',
      '(?:\\w+,\\s*)+',
    ]) {
      assert.equal(validateSafeRegex(good), null, `正常代码正则不应被误杀: ${good}`);
    }

    // In-process MCP server transport test: -32700, fragmented headers, mixed LF/CRLF, oversized body skip, BOM & empty file, graceful EOF
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    const wsDir = path.join(tmpRoot, 'mcp-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'sample.js'), 'export async function hello() { return 42; }\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'empty.txt'), '', 'utf8');
    // UTF-8 BOM file
    const bomPath = path.join(wsDir, 'script.ps1');
    fs.writeFileSync(bomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Write-Host "old"\n', 'utf8')]));

    const receivedChunks = [];
    output.on('data', (c) => receivedChunks.push(c.toString('utf8')));
    let endCalledCount = 0;

    const mcp = createFastToolsServer({
      allowedRoots: [wsDir],
      cwd: wsDir,
      input,
      output,
      stderr,
      onEnd: () => {
        endCalledCount++;
      },
    });
    mcp.start();

    // 1. Malformed NDJSON -> must emit -32700
    input.write('{broken-json\n');
    // 2. Valid NDJSON ping -> must recover and reply id:1
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    // 3. Fragmented multi-header Content-Length (Content-Type arrives in separate chunk BEFORE Content-Length!)
    const ping2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
    input.write('Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n');
    input.write(`Content-Length: ${Buffer.byteLength(ping2, 'utf8')}\r\n\r\n${ping2}`);
    // 4. Mixed LF header frame immediately followed by CRLF header frame in single buffer
    const ping3 = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' });
    const ping4 = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' });
    input.write(
      `Content-Length: ${Buffer.byteLength(ping3, 'utf8')}\n\n${ping3}` +
      `Content-Length: ${Buffer.byteLength(ping4, 'utf8')}\r\n\r\n${ping4}`
    );
    // 5. Oversized Content-Length frame must NOT leak its body as NDJSON!
    const fakeBigBody = JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'ping' }) + '\n';
    input.write(`Content-Length: 99999999\r\n\r\n${fakeBigBody}`);
    await new Promise((r) => setTimeout(r, 40));
    const outBeforeReset = receivedChunks.join('');
    assert.ok(outBeforeReset.includes('-32700'), '非法 JSON 必须返回标准 JSON-RPC -32700 Parse Error');
    assert.ok(outBeforeReset.includes('"id":1'), 'NDJSON 错误恢复后应正常响应 id:1');
    assert.ok(outBeforeReset.includes('"id":2'), '多头部 Content-Length 分片到达必须完整解析 id:2');
    assert.ok(outBeforeReset.includes('"id":3') && outBeforeReset.includes('"id":4'), 'LF/CRLF 混合缓冲必须依次交付 id:3 与 id:4');
    assert.ok(!outBeforeReset.includes('"id":999'), '被拒超大 Content-Length 的载荷绝不能泄漏当作 NDJSON 执行');

    // 6. Fresh server: test BOM preservation, empty file batch_read, ReDoS search, and EOF-while-in-flight
    const input2 = new PassThrough();
    const output2 = new PassThrough();
    const stderr2 = new PassThrough();
    const out2Chunks = [];
    output2.on('data', (c) => out2Chunks.push(c.toString('utf8')));
    let eof2 = false;
    const mcp2 = createFastToolsServer({
      allowedRoots: [wsDir],
      cwd: wsDir,
      input: input2,
      output: output2,
      stderr: stderr2,
      onEnd: () => {
        eof2 = true;
      },
    });
    mcp2.start();

    const sendCL = (stream, obj) => {
      const s = JSON.stringify(obj);
      stream.write(`Content-Length: ${Buffer.byteLength(s, 'utf8')}\r\n\r\n${s}`);
    };
    sendCL(input2, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'apply_edits',
        arguments: { edits: [{ path: 'script.ps1', target: '"old"', replacement: '"new"' }] },
      },
    });
    sendCL(input2, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'batch_read',
        arguments: { files: [{ path: 'empty.txt', startLine: 1 }, { path: 'empty.txt', startLine: 2 }] },
      },
    });
    sendCL(input2, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'batch_search',
        arguments: {
          queries: [
            { id: 'badRe', type: 'regex', pattern: '(a+)+' },
            { id: 'goodRe', type: 'regex', pattern: 'export\\s+(?:async\\s+)?function\\s+\\w+' },
          ],
        },
      },
    });
    // Close stdin immediately while async requests are still in flight!
    input2.end();
    await new Promise((r) => setTimeout(r, 120));

    const allOut2 = out2Chunks.join('');
    assert.equal(eof2, true, '所有在途请求完成后必须触发 onEnd');
    // Parse framed Content-Length responses cleanly
    const responses2 = new Map();
    let rem = allOut2;
    while (rem.length > 0) {
      const idx = rem.indexOf('\r\n\r\n');
      if (idx < 0) break;
      const lenM = rem.slice(0, idx).match(/Content-Length:\s*(\d+)/i);
      if (!lenM) break;
      const bufRem = Buffer.from(rem.slice(idx + 4), 'utf8');
      const len = Number(lenM[1]);
      const msg = JSON.parse(bufRem.subarray(0, len).toString('utf8'));
      responses2.set(msg.id, msg);
      rem = bufRem.subarray(len).toString('utf8');
    }
    assert.ok(responses2.has(10) && responses2.has(11) && responses2.has(12), 'stdin EOF 必须等待全部在途异步响应写出');
    const bomAfter = fs.readFileSync(bomPath);
    assert.equal(bomAfter[0] === 0xef && bomAfter[1] === 0xbb && bomAfter[2] === 0xbf, true, 'apply_edits 必须保留 UTF-8 BOM');
    assert.ok(bomAfter.toString('utf8').includes('"new"'));
    const readData2 = JSON.parse(responses2.get(11).result.content[0].text);
    assert.equal(readData2.files[0].ok, true, '空文件 startLine=1 应成功');
    assert.equal(readData2.files[1].ok, false, '空文件 startLine=2 应报越界');
    assert.ok(readData2.files[1].error.includes('超出文件总行数 (0)'));
    const searchData2 = JSON.parse(responses2.get(12).result.content[0].text);
    assert.equal(searchData2.results[0].ok, false);
    assert.ok(searchData2.results[0].error.includes('嵌套量词'));
    assert.equal(searchData2.results[1].ok, true);
    assert.equal(searchData2.results[1].matches[0].file, 'sample.js');
    console.log('Part 3 (MCP 帧同步、ReDoS、BOM、空文件与优雅 EOF) 通过 ✓');
  }

  // =========================================================================
  // Part 4: Decomposed Module Facade Parity & Title Coordinator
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
    console.log('Part 4 (门面一致、TitleCoordinator、120天账本裁剪与安全窗口) 通过 ✓');
  }

  console.log('ALL BATCH 6 SIDECAR, MCP & BACKEND MODULE TESTS PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const PLUGIN_ROOT = __H_ROOT;
const require = createRequire(import.meta.url);

const {
  createCdpInjector,
  createCdpBundleBuilder,
  discoverCdpEndpoint,
  encodeJsLiteral,
  isEligibleCdpTarget,
  parseDevToolsActivePort,
} = await import(`file:///${PLUGIN_ROOT.replace(/\\/g, '/')}/lib/cdp-injector.mjs`);

const cdpLauncher = require(path.join(PLUGIN_ROOT, 'lib', 'cdp-launcher.cjs'));
const ctxMonitor = require(path.join(PLUGIN_ROOT, 'lib', 'context-monitor.js'));
const cnCore = require(path.join(PLUGIN_ROOT, 'lib', 'cn-core.cjs'));

// ---------------------------------------------------------------------------
// Minimal RFC-6455 WebSocket Frame Encoder / Decoder for Real Mock CDP Server
// ---------------------------------------------------------------------------
function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createMockCdpServer({ getProbeExtra = null } = {}) {
  const receivedCmds = [];
  const sockets = new Set();
  const targets = [
    { targetId: 'hub-1', type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:42100/' },
    { targetId: 'preview-1', type: 'page', title: 'Local Vite Preview', url: 'http://127.0.0.1:5173/' },
    { targetId: 'dev-1', type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html' },
    { targetId: 'sc-1', type: 'page', title: 'Kupa CN Toolkit', url: 'http://127.0.0.1:42101/' },
    { targetId: 'blank-1', type: 'page', title: '', url: 'about:blank' },
  ];
  const sessionTargetMap = new Map();
  let scriptSeq = 1;
  let sessionSeq = 1;

  function sendJson(socket, obj) {
    if (!socket.destroyed) {
      socket.write(encodeWsTextFrame(JSON.stringify(obj)));
    }
  }

  function broadcastEvent(method, params, sessionId) {
    const msg = sessionId ? { method, params, sessionId } : { method, params };
    for (const s of sockets) sendJson(s, msg);
  }

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;
        const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        buf = buf.subarray(offset + maskLen + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
        }
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(Buffer.from([0x8a, 0x00]));
          continue;
        }
        if (opcode !== 0x1) continue;

        const msg = JSON.parse(payload.toString('utf8'));
        receivedCmds.push(msg);

        let result = {};
        if (msg.method === 'Target.getTargets') {
          result = { targetInfos: targets };
        } else if (msg.method === 'Target.attachToTarget') {
          const sid = `sess-${sessionSeq++}`;
          sessionTargetMap.set(sid, msg.params?.targetId || '');
          result = { sessionId: sid };
        } else if (msg.method === 'Page.getFrameTree') {
          result = { frameTree: { frame: { id: `frame-${msg.sessionId || '0'}` } } };
        } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          result = { identifier: `script-${scriptSeq++}` };
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression || '');
          const tid = sessionTargetMap.get(msg.sessionId) || '';
          if (expr.includes('window.electronNative') && expr.includes('isHub')) {
            const isHub = tid !== 'preview-1';
            const extra = typeof getProbeExtra === 'function' ? (getProbeExtra(tid, msg.sessionId, msg.params?.contextId) || {}) : {};
            result = { result: { type: 'object', value: { isHub, isPanel: false, href: isHub ? 'https://127.0.0.1:42100/' : 'http://127.0.0.1:5173/', ...extra } } };
          } else {
            result = { result: { type: 'object', value: { ok: true, skipped: false, errors: [] } } };
          }
        }
        sendJson(socket, { id: msg.id, result });
        if (msg.method === 'Runtime.enable' && msg.sessionId) {
          sendJson(socket, {
            method: 'Runtime.executionContextCreated',
            sessionId: msg.sessionId,
            params: {
              context: {
                id: 100 + Number(String(msg.sessionId).replace(/\D/g, '') || 1),
                auxData: { isDefault: true, frameId: `frame-${msg.sessionId}` },
              },
            },
          });
        }
      }
    });

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  return {
    server,
    receivedCmds,
    targets,
    broadcastEvent,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timeout');
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

// ---------------------------------------------------------------------------
// 1. Context monitor exports, syntax & native ring hide/restore checks
// ---------------------------------------------------------------------------
await test('context-monitor.js 导出 createContextMonitorService 与 RENDERER_INJECT_SOURCE（含原生圆环隐藏/恢复）', async () => {
  assert.equal(typeof ctxMonitor.createContextMonitorService, 'function');
  assert.equal(typeof ctxMonitor.RENDERER_INJECT_SOURCE, 'string');
  new vm.Script(ctxMonitor.RENDERER_INJECT_SOURCE, { filename: 'ctx_renderer.js' });
  // 速率小窗与上下文小窗彻底分窗，无 card-tps 重复项
  assert.ok(ctxMonitor.RENDERER_INJECT_SOURCE.includes("id: 'speed-pane'"));
  assert.ok(ctxMonitor.RENDERER_INJECT_SOURCE.includes("id: 'ctx-pane'"));
  assert.ok(!ctxMonitor.RENDERER_INJECT_SOURCE.includes("id: 'card-tps'"));
  // v2.36+ 原生上下文圆环避让与销毁恢复样式
  assert.ok(ctxMonitor.RENDERER_INJECT_SOURCE.includes('context-usage-indicator'));
  assert.ok(ctxMonitor.RENDERER_INJECT_SOURCE.includes('ag-ctx-hide-native-indicator'));
});

await test('context_monitor 流式 JSON 投影器对本地 Mock LS 准确计算上下文/缓存/速率', async () => {
  const convId = '11111111-2222-3333-4444-555555555555';
  const mockLs = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      assert.equal(req.headers['x-codeium-csrf-token'], 'test-csrf');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/GetAllCascadeTrajectories')) {
        res.end(
          JSON.stringify({
            trajectorySummaries: {
              [convId]: { stepCount: 5, status: 'IDLE', lastModifiedTime: '2026-11-28T15:00:00Z' },
            },
          })
        );
      } else if (req.url.endsWith('/GetUserStatus')) {
        res.end(
          JSON.stringify({
            userStatus: {
              cascadeModelConfigData: {
                clientModelConfigs: [
                  { label: 'Gemini 2.5 Pro', modelOrAlias: { model: 'MODEL_GOOGLE_GEMINI_2_5_PRO' } },
                ],
              },
            },
          })
        );
      } else if (req.url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        const parsed = JSON.parse(body || '{}');
        if (parsed.generatorMetadataOffset > 0) {
          res.end(JSON.stringify({ generatorMetadata: [] }));
          return;
        }
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                chatModel: {
                  model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
                  timeToFirstToken: '1.2s',
                  streamingDuration: '1.0s',
                  usage: {
                    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                    inputTokens: '1000',
                    cacheReadTokens: '4000',
                    cacheWriteTokens: '0',
                    outputTokens: '150',
                    responseOutputTokens: '120',
                    thinkingOutputTokens: '30',
                  },
                },
              },
              {
                chatModel: {
                  model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
                  timeToFirstToken: '0.8s',
                  streamingDuration: '2.0s',
                  usage: {
                    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                    inputTokens: '2000',
                    cacheReadTokens: '8000',
                    cacheWriteTokens: '0',
                    outputTokens: '200',
                    responseOutputTokens: '160',
                    thinkingOutputTokens: '40',
                  },
                  chatStartMetadata: {
                    contextWindowMetadata: {
                      estimatedTokensUsed: '50000',
                      maxContextTokens: '200000',
                      tokenBreakdown: {
                        totalTokens: '50000',
                        groups: [
                          { type: 'SYSTEM_PROMPT', numTokens: '10000' },
                          { type: 'CHAT_MESSAGES', numTokens: '40000' },
                        ],
                      },
                    },
                  },
                },
              },
            ],
          })
        );
      } else {
        res.end('{}');
      }
    });
  });

  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  const port = mockLs.address().port;
  try {
    const svc = ctxMonitor.createContextMonitorService(() => ({
      host: '127.0.0.1',
      port,
      csrf: 'test-csrf',
      key: `127.0.0.1:${port}:test-csrf`,
    }));
    const m = await svc.getMetrics(convId, true);
    assert.equal(m.status, 'ready');
    assert.equal(m.context.usedTokens, 50000);
    assert.equal(m.context.maxTokens, 200000);
    assert.equal(m.context.model, 'Gemini 2.5 Pro');
    assert.ok(Math.abs(m.cache.latest.hitRate - 0.8) < 1e-6);
    assert.ok(Math.abs(m.speed.latestTps - 80) < 1e-6);
    assert.ok(Math.abs(m.speed.peakTps - 120) < 1e-6);
    assert.equal(m.speed.sampleCount, 2);
    assert.equal(m.speed.totalResponseTokens, 280);
    assert.equal(m.speed.totalThinkingTokens, 70);
    assert.ok(Math.abs(m.speed.avgTtftSeconds - 1.0) < 1e-6);
    assert.equal(m.speed.recentSlots.length, 2);
    assert.ok(m.breakdown.categories.some((c) => c.key === 'system_prompt' && c.tokens === 10000));
  } finally {
    await new Promise((r) => mockLs.close(r));
  }
});

// ---------------------------------------------------------------------------
// 2. CDP Bundle Builder & Feature Toggle Checks
// ---------------------------------------------------------------------------
await test('createCdpBundleBuilder 生成全量与按需裁剪的合法 JS 注入包', async () => {
  const builder = createCdpBundleBuilder({ pluginRoot: PLUGIN_ROOT });
  const full = builder.buildBundle({
    enableContextMonitor: true,
    enableQuotaBadge: true,
    enableFileReveal: true,
    enablePromptPresets: true,
  });
  new vm.Script(full.source, { filename: 'cdp-bundle-full.js' });
  assert.ok(full.source.includes('window.__kupadeskDesktopBridge'));
  assert.ok(full.source.includes('window.__agCtxBridge'));
  assert.ok(full.source.includes('__agCtxMonitorInstalled'));
  assert.ok(full.source.includes('__AG_FILE_REVEAL_PLUGIN_START__'));
  assert.ok(full.source.includes('__kupadeskDesktopMounted'));
  assert.equal(full.source.includes('__ANTIGRAVITY_CHINESE_LOCALIZATION_START__'), false, 'v3.0.0 桌面注入包不应再包含已退役的界面汉化引擎');
  assert.equal(full.source.includes('__agProcessFoldInstalled'), false, 'v3.0.0 桌面注入包不应再包含已退役的执行过程收纳');
  assert.equal(full.source.includes('__kupadeskMountPanel'), false, '桌面注入包不应再内嵌侧边面板 app.js');
  assert.equal(full.source.includes('__kupadeskPanelEmbedded'), false, '桌面注入包不应再依赖已废弃的 __kupadeskPanelEmbedded 浮窗豁免');
  assert.equal(full.source.includes('window.__kupadeskLogoDataUrl'), false, '桌面注入包不应再内嵌 Logo base64');
  assert.equal(full.source.includes('__agPromptPredictDestroy'), false, '桌面注入包不应再包含已下线的下一句预知');

  const minimal = builder.buildBundle({
    enableContextMonitor: false,
    enableQuotaBadge: false,
    enableFileReveal: false,
    enablePromptPresets: false,
  });
  new vm.Script(minimal.source, { filename: 'cdp-bundle-minimal.js' });
  assert.ok(!minimal.source.includes('__agCtxMonitorInstalled'));
  assert.ok(!minimal.source.includes('__AG_FILE_REVEAL_PLUGIN_START__'));
  assert.equal('cn' in minimal.features, false);
  assert.equal('processFold' in minimal.features, false);
  assert.equal('topbarWidget' in minimal.features, false);
  assert.equal('promptPredict' in minimal.features, false);

  // invalidate() must cleanly reset bundle cache without throwing ReferenceError
  assert.doesNotThrow(() => builder.invalidate(), 'invalidate() 不应抛出异常');
  const rebuilt = builder.buildBundle({ enableContextMonitor: true, enableQuotaBadge: true }, { ownerId: 'owner-check-1' });
  assert.ok(rebuilt.source.includes('owner-check-1'), 'buildBundle 应写入 __kupaCdpOwnerId 归属标识');
});

// ---------------------------------------------------------------------------
// 3. CDP Port Parsing, Target Filtering & Real RFC-6455 WebSocket E2E
// ---------------------------------------------------------------------------
await test('DevToolsActivePort 解析、目标过滤与真实 WebSocket 全链路注入及双向桥接', async () => {
  assert.deepEqual(parseDevToolsActivePort('54321\n/devtools/browser/abc\n'), {
    port: 54321,
    wsPath: '/devtools/browser/abc',
    wsUrl: 'ws://127.0.0.1:54321/devtools/browser/abc',
  });
  assert.equal(isEligibleCdpTarget({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:42100/' }), true);
  assert.equal(isEligibleCdpTarget({ type: 'page', title: 'Kupa CN Toolkit', url: 'http://127.0.0.1:42100/' }), false);
  assert.equal(isEligibleCdpTarget({ type: 'page', title: 'DevTools', url: 'devtools://devtools' }), false);
  assert.equal(isEligibleCdpTarget({ type: 'webview', title: 'Other', url: 'http://127.0.0.1:42100/' }), false);

  const mockCdp = createMockCdpServer();
  const port = await mockCdp.listen();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-cdp-test-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/test-id\n`, 'utf8');

  const discovered = await discoverCdpEndpoint({ activePortFileOverride: portFile });
  assert.equal(discovered.port, port);

  const bridgeCalls = [];
  const issuedTokens = [];
  const injector = createCdpInjector({
    pluginRoot: PLUGIN_ROOT,
    activePortFileOverride: portFile,
    discoverIntervalMs: 200,
    buildBundleOverride: (st, extra) => {
      if (extra?.bridgeToken) issuedTokens.push(extra.bridgeToken);
      return {
        source: `window.__testBundleApplied = ${encodeJsLiteral(st)};`,
        features: {
          contextMonitor: st.enableContextMonitor !== false,
          fileReveal: st.enableFileReveal !== false,
        },
      };
    },
    getState: () => ({ enableContextMonitor: true, enableFileReveal: true }),
    onBridgeCall: async (action, payload, ctx) => {
      assert.equal(ctx?.trustedHub, true, '必须仅允许已校验可信 Hub 调用');
      bridgeCalls.push({ action, payload });
      if (action === 'state') {
        return { ok: true, data: { pluginVersion: '2.0.0', cdp: { connected: true, port } } };
      }
      if (action === 'file.reveal') {
        return { ok: true, data: { ok: true, path: payload.fileUri } };
      }
      return { ok: false, error: 'unknown' };
    },
  });

  try {
    injector.start();
    // 等待连接到 hub-1 并完成注入（非 Hub 的 preview-1 必须被分离，绝不绑定 __kupaCdpSend）
    await waitFor(() => injector.getStatus().connected && injector.getStatus().attachedCount === 1);

    const detachCmds = mockCdp.receivedCmds.filter((c) => c.method === 'Target.detachFromTarget');
    assert.ok(detachCmds.length >= 1, '非 Hub 本地预览页必须被自动分离');

    const bindingCmds = mockCdp.receivedCmds.filter((c) => c.method === 'Runtime.addBinding');
    assert.equal(bindingCmds.length, 1, '仅可信 Hub 允许注册 __kupaCdpSend 绑定');
    const bindingCmd = bindingCmds[0];
    assert.equal(bindingCmd.params.name, '__kupaCdpSend');
    assert.ok(Number.isInteger(bindingCmd.params.executionContextId), '绑定必须限定到主框架执行上下文');

    await waitFor(() => mockCdp.receivedCmds.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
    await waitFor(() =>
      mockCdp.receivedCmds.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__testBundleApplied'))
    );

    // P0 安全验证：无正确令牌或错误上下文的调用必须被静默拒绝
    const sessionId = bindingCmd.sessionId;
    const validCtxId = bindingCmd.params.executionContextId;
    const validToken = issuedTokens[0];
    assert.ok(validToken && validToken.length >= 16, '应生成随机桥接令牌');

    mockCdp.broadcastEvent(
      'Runtime.bindingCalled',
      { name: '__kupaCdpSend', executionContextId: validCtxId, payload: JSON.stringify({ id: 'bad-tok', token: 'forged', action: 'cdp.restart', payload: {} }) },
      sessionId
    );
    mockCdp.broadcastEvent(
      'Runtime.bindingCalled',
      { name: '__kupaCdpSend', executionContextId: 99999, payload: JSON.stringify({ id: 'bad-ctx', token: validToken, action: 'cdp.restart', payload: {} }) },
      sessionId
    );

    // 合法可信 Hub 上下文 + 令牌调用 state 和 file.reveal
    mockCdp.broadcastEvent(
      'Runtime.bindingCalled',
      { name: '__kupaCdpSend', executionContextId: validCtxId, payload: JSON.stringify({ id: 'req-1', token: validToken, action: 'state', payload: { force: true } }) },
      sessionId
    );
    mockCdp.broadcastEvent(
      'Runtime.bindingCalled',
      { name: '__kupaCdpSend', executionContextId: validCtxId, payload: JSON.stringify({ id: 'req-2', token: validToken, action: 'file.reveal', payload: { fileUri: 'file:///C:/demo.txt' } }) },
      sessionId
    );

    const recvState = await waitFor(() =>
      mockCdp.receivedCmds.find(
        (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__kupaCdpRecv("req-1"')
      )
    );
    assert.ok(recvState.params.expression.includes('"pluginVersion":"2.0.0"'));
    assert.equal(recvState.params.contextId, validCtxId, '回包必须精确发回调用上下文');

    const recvReveal = await waitFor(() =>
      mockCdp.receivedCmds.find(
        (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__kupaCdpRecv("req-2"')
      )
    );
    assert.ok(recvReveal.params.expression.includes('"ok":true'));
    assert.equal(bridgeCalls.length, 2, '伪造令牌与非法上下文调用必须全部拦截');

    // 模拟 blank-1 导航到 Antigravity 本地地址 -> 自动动态附加
    mockCdp.broadcastEvent('Target.targetInfoChanged', {
      targetInfo: { targetId: 'blank-1', type: 'page', title: 'Antigravity Window 2', url: 'https://127.0.0.1:42100/chat' },
    });
    await waitFor(() => injector.getStatus().attachedCount === 2);

    // 测试热重注入 + 页面刷新（先删旧 onNewDocument 再加新脚本并 Page.reload）
    const reinjectRes = await injector.reinjectAll({ reloadPages: true });
    assert.equal(reinjectRes.ok, true);
    assert.equal(reinjectRes.reinjected, 2);
    assert.ok(mockCdp.receivedCmds.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument'));
    assert.ok(mockCdp.receivedCmds.some((c) => c.method === 'Page.reload'));

    // P0 安全验证：主框架导航至非本地页面必须立刻撤权并分离
    mockCdp.broadcastEvent(
      'Page.frameNavigated',
      { frame: { id: `frame-${sessionId}`, url: 'https://evil.example.com/' } },
      sessionId
    );
    await waitFor(() => injector.getStatus().attachedCount === 1);

    // 模拟窗口销毁清理
    mockCdp.broadcastEvent('Target.targetDestroyed', { targetId: 'blank-1' });
    await waitFor(() => injector.getStatus().attachedCount === 0);
  } finally {
    injector.stop();
    await mockCdp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. cdp-launcher.cjs 快捷方式配置/还原（隔离临时目录）与文件定位测试
// ---------------------------------------------------------------------------
await test('cdp-launcher.cjs 隔离目录下快捷方式配置/还原与文件定位参数校验', async () => {
  // 测试文件定位（用 mock spawn，不实际弹出资源管理器）
  const tmpFileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-reveal-'));
  const sampleFile = path.join(tmpFileDir, 'hello world.txt');
  fs.writeFileSync(sampleFile, 'hi', 'utf8');
  try {
    const fileUrl = new URL(`file:///${sampleFile.replace(/\\/g, '/')}`).toString() + '#L1-L2';
    let spawned = null;
    const res = cdpLauncher.revealFileInExplorer(fileUrl, {
      spawnFn: (cmd, args, opts) => {
        spawned = { cmd, args, opts };
        return { unref() {} };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(path.normalize(res.path), path.normalize(sampleFile));
    if (process.platform === 'win32') {
      assert.equal(spawned.cmd, 'explorer.exe');
      assert.ok(spawned.args[0].includes('/select,'));
      assert.ok(spawned.args[0].includes('hello world.txt'));
    }
    assert.throws(() => cdpLauncher.revealFileInExplorer('https://example.com'), /仅支持 file:\/\//);
  } finally {
    fs.rmSync(tmpFileDir, { recursive: true, force: true });
  }

  // 在隔离临时目录测试 Windows 快捷方式创建、检测、还原（绝不触碰用户真实桌面）
  if (process.platform === 'win32') {
    const tmpScRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-sc-'));
    const fakeDesktop = path.join(tmpScRoot, 'Desktop');
    const fakePrograms = path.join(tmpScRoot, 'Programs');
    fs.mkdirSync(fakeDesktop, { recursive: true });
    fs.mkdirSync(fakePrograms, { recursive: true });
    try {
      const customDirs = { desktopDir: fakeDesktop, programsDir: fakePrograms };
      const ledgerPath = path.join(tmpScRoot, 'ledger.json');
      const before = cdpLauncher.inspectShortcuts({ customDirs });
      if (before.exeExists) {
        assert.equal(before.anyConfigured, false);

        // P1 回归：dryRun + configureShortcuts 绝不能落盘创建快捷方式
        const dryWithSc = cdpLauncher.restartInCdpMode({ dryRun: true, configureShortcuts: true, customDirs, ledgerPath });
        assert.equal(dryWithSc.ok, true);
        assert.equal(dryWithSc.dryRun, true);
        assert.equal(fs.existsSync(path.join(fakeDesktop, 'Antigravity (Kupa CN).lnk')), false, 'dryRun 绝不能写盘');

        const cfg = cdpLauncher.configureShortcuts({ customDirs, createDedicated: true, ledgerPath });
        assert.equal(cfg.ok, true);
        assert.equal(cfg.status.anyConfigured, true);
        assert.equal(cfg.status.dedicatedConfigured, true);
        assert.ok(fs.existsSync(path.join(fakeDesktop, 'Antigravity (Kupa CN).lnk')));

        const rest = cdpLauncher.restoreShortcuts({ customDirs, ledgerPath });
        assert.equal(rest.ok, true);
        assert.equal(rest.status.anyConfigured, false);
        assert.ok(!fs.existsSync(path.join(fakeDesktop, 'Antigravity (Kupa CN).lnk')));

        // 预检 CDP 重启不执行真实重启
        const dry = cdpLauncher.restartInCdpMode({ dryRun: true });
        assert.equal(dry.ok, true);
        assert.equal(dry.dryRun, true);
        assert.equal(dry.cdpFlag, '--remote-debugging-port=0');
      }
    } finally {
      fs.rmSync(tmpScRoot, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 5. cn-core.cjs 状态新字段持久化与校验
// ---------------------------------------------------------------------------
await test('cn-core.cjs 支持 enableContextMonitor/enableFileReveal 持久化并兼容忽略历史废字段', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-state-'));
  try {
    // 模拟历史 state.json 残留已下线字段（含 v3.0.0 退役项），读取时应静默忽略且不报错
    fs.writeFileSync(
      path.join(tmpData, 'state.json'),
      JSON.stringify({
        enableCn: true,
        enableProcessFold: false,
        localMtProfile: 'bergamot',
        enableTopbarWidget: true,
        enablePromptPredict: true,
        promptPredictModel: 'auto',
      }),
      'utf8'
    );
    const def = cnCore.readState(tmpData);
    assert.equal(def.enableContextMonitor, true);
    assert.equal(def.enableFileReveal, true);
    assert.equal('enableCn' in def, false);
    assert.equal('enableProcessFold' in def, false);
    assert.equal('localMtProfile' in def, false);
    assert.equal('enableTopbarWidget' in def, false);
    assert.equal('enablePromptPredict' in def, false);
    assert.equal(def.cdpPort, 0);

    cnCore.updateSettings({ enableContextMonitor: false, enableFileReveal: false, cdpPort: 9222 }, { dataDir: tmpData });
    const after = cnCore.readState(tmpData);
    assert.equal(after.enableContextMonitor, false);
    assert.equal(after.enableFileReveal, false);
    assert.equal(after.cdpPort, 9222);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. CDP 性能回归：非 Hub 负缓存与零调试域启停、增量热切开关、导航防双遍 1.56MB 求值、getStatus 零 getState
// ---------------------------------------------------------------------------
await test('cdp-injector 性能回归：非 Hub 负缓存防自激、增量切开关、导航防双遍求值与 getStatus 免 getState', async () => {
  let navProbeExtra = null;
  const mockCdp = createMockCdpServer({
    getProbeExtra: (tid) => (tid === 'hub-1' && navProbeExtra ? navProbeExtra : null),
  });
  // 增加第二个 Hub 窗口用于多窗口并行验证
  mockCdp.targets.push({ targetId: 'hub-2', type: 'page', title: 'Antigravity 2', url: 'https://127.0.0.1:42100/w2' });

  const port = await mockCdp.listen();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-cdp-perf-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/perf-id\n`, 'utf8');

  let curState = {
    enableContextMonitor: true,
    enableQuotaBadge: true,
    enableFileReveal: true,
    enablePromptPresets: true,
  };
  let getStateCalls = 0;

  const injector = createCdpInjector({
    pluginRoot: PLUGIN_ROOT,
    activePortFileOverride: portFile,
    discoverIntervalMs: 200,
    getState: () => {
      getStateCalls++;
      return curState;
    },
  });

  try {
    injector.start();
    await waitFor(() => injector.getStatus().connected && injector.getStatus().attachedCount === 2, 6000);

    // 1. 非 Hub 本地页 preview-1：不得提前开启 Runtime.enable / Page.enable，且重复 targetInfoChanged 必须命中负缓存
    const previewAttachCmds = mockCdp.receivedCmds.filter(
      (c) => c.method === 'Target.attachToTarget' && c.params?.targetId === 'preview-1'
    );
    assert.equal(previewAttachCmds.length, 1, 'preview-1 初始仅应探测一次');
    // 找出 preview-1 曾经的 sessionId（位于 detachFromTarget）
    const previewDetachSids = new Set(
      mockCdp.receivedCmds.filter((c) => c.method === 'Target.detachFromTarget').map((c) => c.params?.sessionId)
    );
    const previewEnableCmds = mockCdp.receivedCmds.filter(
      (c) => (c.method === 'Runtime.enable' || c.method === 'Page.enable') && previewDetachSids.has(c.sessionId)
    );
    assert.equal(previewEnableCmds.length, 0, '非 Hub 预检失败前绝不能启用 Runtime.enable 或 Page.enable');

    // 连续推送 5 次 preview-1 的 targetInfoChanged（模拟标题/HMR/attached 变动）
    for (let i = 0; i < 5; i++) {
      mockCdp.broadcastEvent('Target.targetInfoChanged', {
        targetInfo: { targetId: 'preview-1', type: 'page', title: `Vite HMR ${i}`, url: 'http://127.0.0.1:5173/' },
      });
    }
    await new Promise((r) => setTimeout(r, 80));
    const previewAttachAfter = mockCdp.receivedCmds.filter(
      (c) => c.method === 'Target.attachToTarget' && c.params?.targetId === 'preview-1'
    );
    assert.equal(previewAttachAfter.length, 1, '负缓存期内重复 targetInfoChanged 不得再次 attach 非 Hub 目标');

    // 2. getStatus() 在已连接态不应调用 getState()
    const callsBeforeStatus = getStateCalls;
    const st1 = injector.getStatus();
    const st2 = injector.getStatus();
    assert.equal(st1.attachedCount, 2);
    assert.equal(st2.injectedFeatures.quotaBadge, true);
    assert.equal(getStateCalls, callsBeforeStatus, 'connected=true 时 getStatus() 不应调用 getState()');

    // 3. 关闭单个开关（enableQuotaBadge: false）：reinjectAll 的 Runtime.evaluate 应走轻量增量（< 8KB），而非 1.56MB 整包
    const cmdCountBeforeOff = mockCdp.receivedCmds.length;
    curState = { ...curState, enableQuotaBadge: false };
    const offRes = await injector.reinjectAll({ reloadPages: false });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.reinjected, 2);
    const offEvals = mockCdp.receivedCmds
      .slice(cmdCountBeforeOff)
      .filter((c) => c.method === 'Runtime.evaluate');
    assert.equal(offEvals.length, 2, '两个可信窗口应并行完成同步');
    for (const ev of offEvals) {
      const expr = String(ev.params?.expression || '');
      assert.ok(expr.includes('__kupaSetFeatures'), '关闭开关必须下发 __kupaSetFeatures');
      assert.ok(expr.length < 8 * 1024, `纯关闭开关应仅发轻量表达式 (<8KB)，实际 ${(expr.length / 1024).toFixed(1)}KB`);
    }

    // 4. 重新开启单个开关（enableQuotaBadge: true）：Runtime.evaluate 应仅增量下发 quotaBadge（< 120KB，不含其它整包模块）
    const cmdCountBeforeOn = mockCdp.receivedCmds.length;
    curState = { ...curState, enableQuotaBadge: true };
    const onRes = await injector.reinjectAll({ reloadPages: false });
    assert.equal(onRes.ok, true);
    const onEvals = mockCdp.receivedCmds
      .slice(cmdCountBeforeOn)
      .filter((c) => c.method === 'Runtime.evaluate');
    assert.equal(onEvals.length, 2);
    for (const ev of onEvals) {
      const expr = String(ev.params?.expression || '');
      assert.ok(expr.includes('__agQuotaBadgeInstalled'), '重新开启配额徽标应增量注入 quotaBadge 模块');
      assert.ok(!expr.includes('__agCtxMonitorInstalled'), '增量开启单模块不得夹带未变更的上下文监控模块');
      assert.ok(expr.length < 120 * 1024, `增量注入单模块应 <120KB，实际 ${(expr.length / 1024).toFixed(1)}KB`);
    }

    // 5. 验证 createCdpBundleBuilder 共享业务主体模板与 mtime 缓存命中
    const builder = createCdpBundleBuilder({ pluginRoot: PLUGIN_ROOT });
    const b1 = builder.buildBundle(curState, { bridgeToken: 'tok-window-1' });
    const b2 = builder.buildBundle(curState, { bridgeToken: 'tok-window-2' });
    assert.equal(b1.bundleSig, b2.bundleSig, '不同窗口 token 应共享同一业务主体签名');
    assert.ok(b1.source.includes('tok-window-1') && !b1.source.includes('tok-window-2'));
    assert.ok(b2.source.includes('tok-window-2') && !b2.source.includes('tok-window-1'));
    assert.ok(b1.source.includes(b1.bundleSig), 'Bundle 必须写入 __kupaBundleSig 供导航防双遍求值校验');

    // 6. 导航后当前新文档已由 onNewDocument 注入同版本 bundleSig：仅补绑 Runtime.addBinding + 轻量 token/features 刷新，跳过 1.56MB 二次求值
    const hub1Bind = mockCdp.receivedCmds.find((c) => c.method === 'Runtime.addBinding');
    assert.ok(hub1Bind?.sessionId);
    navProbeExtra = { injectedOk: true, bundleSig: b1.bundleSig };
    const cmdCountBeforeNav = mockCdp.receivedCmds.length;
    mockCdp.broadcastEvent(
      'Runtime.executionContextsCleared',
      {},
      hub1Bind.sessionId
    );
    mockCdp.broadcastEvent(
      'Page.frameNavigated',
      { frame: { id: `frame-${hub1Bind.sessionId}`, url: 'https://127.0.0.1:42100/c/nav-2' } },
      hub1Bind.sessionId
    );
    mockCdp.broadcastEvent(
      'Runtime.executionContextCreated',
      { context: { id: 888, auxData: { isDefault: true, frameId: `frame-${hub1Bind.sessionId}` } } },
      hub1Bind.sessionId
    );
    await waitFor(() =>
      mockCdp.receivedCmds
        .slice(cmdCountBeforeNav)
        .some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__kupaCdpUpdateToken'))
    );
    const navCmds = mockCdp.receivedCmds.slice(cmdCountBeforeNav);
    assert.ok(
      navCmds.some((c) => c.method === 'Runtime.addBinding' && c.params?.executionContextId === 888),
      '导航后必须为新执行上下文补绑 __kupaCdpSend'
    );
    assert.equal(
      navCmds.filter((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument').length,
      0,
      '新文档已命中同版本 onNewDocument 时不得重复删除重传 1.56MB onNewDocument'
    );
    const navNonProbeEvals = navCmds.filter(
      (c) => c.method === 'Runtime.evaluate' && !String(c.params?.expression || '').includes('isHub')
    );
    assert.equal(navNonProbeEvals.length, 1);
    assert.ok(
      navNonProbeEvals[0].params.expression.length < 4 * 1024,
      `导航后轻量同步必须 <4KB，实际 ${navNonProbeEvals[0].params.expression.length}B`
    );

    // 7. 显式 reinjectAll({ forceFullEval: true, forceInvalidate: true }) 必须真正整包重注且 invalidate() 无异常
    const cmdCountBeforeForce = mockCdp.receivedCmds.length;
    const forceRes = await injector.reinjectAll({ reloadPages: false, forceInvalidate: true, forceFullEval: true });
    assert.equal(forceRes.ok, true);
    const forceEvals = mockCdp.receivedCmds
      .slice(cmdCountBeforeForce)
      .filter((c) => c.method === 'Runtime.evaluate');
    assert.equal(forceEvals.length, 2);
    for (const ev of forceEvals) {
      assert.ok(String(ev.params?.expression || '').includes('Kupa CN Toolkit CDP Runtime Bundle'), 'forceFullEval 必须下发完整注入包以恢复被外部卸载的模块');
    }
  } finally {
    injector.stop();
    await mockCdp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. 热升级竞态自愈：旧 Sidecar 退出误执行 teardown 后，新 Sidecar 自动检测并整包自愈重注；退出时带 ownerId 守卫
// ---------------------------------------------------------------------------
await test('热升级竞态自愈：外部 teardown 清空 __kupadeskDesktopMounted 后自动整包重注，stop() 带 ownerId 防误杀', async () => {
  let simulatedWiped = false;
  const mockCdp = createMockCdpServer({
    getProbeExtra: (tid) => {
      if (tid !== 'hub-1') return null;
      return { injectedOk: !simulatedWiped, bundleSig: '' };
    },
  });
  const port = await mockCdp.listen();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-cdp-heal-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/heal-id\n`, 'utf8');

  const injector = createCdpInjector({
    pluginRoot: PLUGIN_ROOT,
    activePortFileOverride: portFile,
    discoverIntervalMs: 200,
    postAttachHealDelaysMs: [140],
    getState: () => ({ enableContextMonitor: true, enableQuotaBadge: true, enableFileReveal: true, enablePromptPresets: true }),
  });

  const countFullBundleEvals = () =>
    mockCdp.receivedCmds.filter(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('Kupa CN Toolkit CDP Runtime Bundle')
    ).length;

  try {
    injector.start();
    await waitFor(() => injector.getStatus().connected && injector.getStatus().attachedCount === 1, 5000);
    assert.equal(countFullBundleEvals(), 1, '首次挂载应完成整包注入');

    // 模拟旧版 Sidecar 延迟退出误删页面模块（injectedOk 变为 false）
    simulatedWiped = true;
    await waitFor(() => countFullBundleEvals() >= 2, 3000);
    simulatedWiped = false;

    const cmdsBeforeStop = mockCdp.receivedCmds.length;
    injector.stop();
    await new Promise((r) => setTimeout(r, 40));
    const stopTeardowns = mockCdp.receivedCmds
      .slice(cmdsBeforeStop)
      .filter((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__kupaCdpOwnerId'));
    assert.equal(stopTeardowns.length, 1, 'stop() 下发的 teardown 必须附带 __kupaCdpOwnerId 归属校验防误杀新进程');
  } finally {
    injector.stop();
    await mockCdp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nALL ${passed} CDP & ZERO-ASAR TESTS PASSED!`);

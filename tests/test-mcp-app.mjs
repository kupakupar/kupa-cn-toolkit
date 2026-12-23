import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './_helpers.mjs';
import {
  ALLOWED_PANEL_ACTIONS,
  APP_MIME_TYPE,
  APP_URI,
  buildMcpAppHtml,
  createMcpAppServer,
} from '../mcp/app-server.mjs';
import { createLoopbackBridgeServer } from '../sidecars/prompt_panel/bridge-server.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-mcp-app-test-'));

try {
  // 1. Single-file HTML assembly & strict CSP compliance
  {
    const html = buildMcpAppHtml({ pluginRoot: PLUGIN_ROOT });
    assert.ok(html.includes('data-mcp-global="1"'), '组装 HTML 必须包含 data-mcp-global="1"');
    assert.ok(html.includes('__kupaMcpExtApps'), '组装 HTML 必须内联官方 ext-apps 客户端 SDK');
    assert.ok(html.includes('__kupadeskMountPanel'), '组装 HTML 必须内联面板主控制器 app.js');
    assert.ok(html.includes('kupa_panel_invoke'), '组装 HTML 必须桥接至 kupa_panel_invoke');
    assert.ok(!/<script\s+src=/i.test(html), '严禁外链 <script src=...>，确保满足 default-src none CSP');
    assert.ok(!/<link\s+rel="stylesheet"/i.test(html), '严禁外链样式表，确保满足 default-src none CSP');
    assert.ok(Buffer.byteLength(html, 'utf8') < 2 * 1024 * 1024, '单文件 HTML 体积应远小于 10 MiB 限制');

    // Verify every inline <script> block compiles cleanly under Node VM
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    assert.equal(scripts.length, 5, '应包含 5 段内联脚本（首帧防闪白主题脚本、embedded 标志、SDK、app.js、MCP 引导）');
    assert.ok(scripts[0].includes('dataset.theme'), '首段防闪白脚本应在 <style> 前同步写入 dataset.theme');
    for (let i = 0; i < scripts.length; i++) {
      new vm.Script(scripts[i], { filename: `mcp-app-inline-${i}.js` });
    }
  }
  console.log('Test 1 (单文件 HTML 组装、零外链 CSP 合规与脚本编译检查) PASSED');

  // 2. JSON-RPC protocol, entrypoint metadata & action allowlist guard
  {
    const calls = [];
    const srv = createMcpAppServer({
      pluginRoot: PLUGIN_ROOT,
      invokeBridgeFn: async (action, data) => {
        calls.push({ action, data });
        if (action === 'state') {
          return { ok: true, data: { pluginVersion: '2.4.0', cdp: { connected: true, port: 9222 }, sync: { enabled: false } } };
        }
        return { ok: true, data: { echoed: action } };
      },
    });

    const initRes = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    assert.equal(initRes.result.protocolVersion, '2025-06-18');
    assert.ok(initRes.result.capabilities.tools && initRes.result.capabilities.resources);

    // Notification must not produce a response
    const notifRes = await srv.handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notifRes, null);

    const pingRes = await srv.handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingRes.result, {});

    const resList = await srv.handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, APP_URI);
    assert.equal(resList.result.resources[0].mimeType, APP_MIME_TYPE);

    const resRead = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: APP_URI },
    });
    assert.equal(resRead.result.contents[0].mimeType, APP_MIME_TYPE);
    assert.equal(resRead.result.contents[0]._meta.ui.prefersBorder, false);

    const toolsRes = await srv.handleJsonRpcMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    const openTool = toolsRes.result.tools.find((t) => t.name === 'open_kupa_cn_toolkit');
    const invokeTool = toolsRes.result.tools.find((t) => t.name === 'kupa_panel_invoke');
    assert.ok(openTool && invokeTool);
    assert.equal(openTool._meta.ui.resourceUri, APP_URI);
    assert.deepEqual(openTool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'global', title: 'Kupa CN Toolkit' },
    ]);
    assert.deepEqual(invokeTool._meta.ui.visibility, ['app']);

    // Entrypoint launch calls tool with {}
    const openCall = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'open_kupa_cn_toolkit', arguments: {} },
    });
    assert.equal(openCall.result.structuredContent.ok, true);
    assert.equal(openCall.result.structuredContent.initialTab, 'features');
    assert.match(openCall.result.content[0].text, /桌面实时增强：已连接/);

    // Allowlisted action passes; non-allowlisted action rejected
    assert.ok(ALLOWED_PANEL_ACTIONS.has('sync.action'));
    const denied = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'kupa_panel_invoke', arguments: { action: 'evil.exec', data: {} } },
    });
    assert.equal(denied.result.structuredContent.ok, false);
    assert.equal(denied.result.structuredContent.code, 'action_not_allowed');

    const allowed = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'kupa_panel_invoke', arguments: { action: 'sync.action', data: { op: 'status' } } },
    });
    assert.equal(allowed.result.structuredContent.ok, true);
    assert.equal(allowed.result.structuredContent.data.echoed, 'sync.action');
  }
  console.log('Test 2 (JSON-RPC 握手、全局左侧栏入口元数据与动作白名单防线) PASSED');

  // 3. Real authenticated loopback Sidecar bridge integration & restart self-healing
  {
    const bridgeDataDir = path.join(tmpDir, 'bridge-data');
    fs.mkdirSync(bridgeDataDir, { recursive: true });
    let bridgeGen = 1;
    let bridge = createLoopbackBridgeServer({
      getDataDirFn: () => bridgeDataDir,
      onAction: async (action, data) => ({ gen: bridgeGen, action, op: data?.op || '' }),
    });
    await bridge.start();

    const srv = createMcpAppServer({
      pluginRoot: PLUGIN_ROOT,
      bridgeDirs: [bridgeDataDir],
    });
    const r1 = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'kupa_panel_invoke', arguments: { action: 'state', data: { force: true } } },
    });
    assert.equal(r1.result.structuredContent.ok, true);
    assert.equal(r1.result.structuredContent.data.gen, 1);

    // Simulate Sidecar restart with brand new port & secret
    bridge.stop();
    bridgeGen = 2;
    bridge = createLoopbackBridgeServer({
      getDataDirFn: () => bridgeDataDir,
      onAction: async (action) => ({ gen: bridgeGen, action }),
    });
    await bridge.start();

    const r2 = await srv.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'kupa_panel_invoke', arguments: { action: 'cn.status', data: {} } },
    });
    assert.equal(r2.result.structuredContent.ok, true);
    assert.equal(r2.result.structuredContent.data.gen, 2);
    bridge.stop();
  }
  console.log('Test 3 (真实回环鉴权 Sidecar 桥接与重启自动自愈) PASSED');

  // 4. Real child-process stdio NDJSON handshake & clean exit
  {
    const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'mcp', 'app-server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PROMPT_INJECTOR_DATA_DIR: path.join(tmpDir, 'empty-data') },
    });
    const responses = [];
    let outBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      let idx;
      while ((idx = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: APP_URI } }) + '\n');
    child.stdin.end();

    const exitCode = await new Promise((resolveExit) => {
      child.once('close', resolveExit);
    });
    assert.equal(exitCode, 0, 'stdin 关闭后 MCP 服务端应平滑 0 退出');
    assert.equal(responses.length, 3, '应返回 3 条响应（通知不产生响应）');
    assert.equal(responses[0].id, 1);
    assert.equal(responses[1].result.tools.length, 2);
    assert.equal(responses[2].result.contents[0].uri, APP_URI);
  }
  console.log('Test 4 (真实子进程 stdio NDJSON 通信与平滑退出) PASSED');

  console.log('\nALL MCP APP TESTS PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

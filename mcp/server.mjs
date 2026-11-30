/**
 * Kupa CN Toolkit — Testable Composite MCP Server Factory (`mcp/server.mjs`).
 *
 * Pure, side-effect-free factory wiring:
 * - `./workspace-sandbox.mjs` (server-enforced workspace root boundary)
 * - `./tools.mjs` (batch_search, batch_read, apply_edits, project_snapshot)
 * - `./stdio-transport.mjs` (bounded NDJSON + Content-Length JSON-RPC 2.0 framing)
 */
import { createRequire } from 'node:module';
import { createStdioTransport } from './stdio-transport.mjs';
import { TOOLS, createFastToolsHandlers } from './tools.mjs';
import { createWorkspaceSandbox } from './workspace-sandbox.mjs';

const require = createRequire(import.meta.url);
const { getPluginVersion } = require('../lib/runtime-config.cjs');

const PROTOCOL_VERSION = '2024-11-05';

export function createFastToolsServer({
  allowedRoots = null,
  cwd = process.cwd(),
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  onEnd = null,
} = {}) {
  const serverInfo = {
    name: 'kupa-fast-tools',
    version: getPluginVersion(),
  };
  const sandbox = createWorkspaceSandbox({ allowedRoots, cwd });
  const handlers = createFastToolsHandlers(sandbox);

  let inFlightCount = 0;
  let inputEnded = false;
  let endNotified = false;

  const maybeNotifyEnd = () => {
    if (inputEnded && inFlightCount === 0 && !endNotified) {
      endNotified = true;
      onEnd?.();
    }
  };

  const transport = createStdioTransport({
    input,
    output,
    stderr,
    onMessage: (msg, framing) => {
      inFlightCount++;
      return Promise.resolve()
        .then(() => handleRpcRequest(msg, framing))
        .finally(() => {
          inFlightCount--;
          maybeNotifyEnd();
        });
    },
    onEnd: () => {
      inputEnded = true;
      maybeNotifyEnd();
    },
  });

  async function handleRpcRequest(msg, framing) {
    if (!msg || typeof msg !== 'object') return;
    const id = msg.id;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (id === undefined || id === null) return;

    const reply = (payload) => transport.writeMessage(payload, framing);

    try {
      if (method === 'initialize') {
        const clientProto =
          typeof params.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : PROTOCOL_VERSION;
        reply({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo,
          },
        });
        return;
      }

      if (method === 'ping') {
        reply({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        reply({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params.name || '').trim();
        const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        let data;
        try {
          if (toolName === 'batch_search') data = await handlers.handleBatchSearch(toolArgs);
          else if (toolName === 'batch_read') data = await handlers.handleBatchRead(toolArgs);
          else if (toolName === 'apply_edits') data = handlers.handleApplyEdits(toolArgs);
          else if (toolName === 'project_snapshot') data = await handlers.handleProjectSnapshot(toolArgs);
          else {
            reply({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `未知工具: ${toolName}` },
            });
            return;
          }
          reply({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            },
          });
        } catch (toolErr) {
          reply({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: toolErr?.message || String(toolErr) }],
            },
          });
        }
        return;
      }

      reply({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `不支持的 MCP 方法: ${method}` },
      });
    } catch (err) {
      reply({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || '内部错误' },
      });
    }
  }

  return {
    sandbox,
    handlers,
    transport,
    handleRpcRequest,
    start: () => transport.start(),
  };
}

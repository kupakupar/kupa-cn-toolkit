#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Zero-Dependency Local Composite Accelerator MCP Server CLI Entry (`mcp/fast-tools-server.mjs`).
 *
 * Pure launch entry used both directly (`node mcp/fast-tools-server.mjs`) and via `mcp_config.json` (`node -e "... import(...)"`).
 * For side-effect-free programmatic/unit-test usage, import `{ createFastToolsServer } from './server.mjs'`.
 */
import { createFastToolsServer } from './server.mjs';

const server = createFastToolsServer({
  onEnd: () => process.exit(0),
});
server.start();

process.noAsar = true;

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdinSafe } from '../lib/hook-io.mjs';

const require = createRequire(import.meta.url);
const { readState } = require('../lib/cn-core.cjs');
const { evaluatePreToolUseRunCommand, isAutoExecTrusted } = require('../lib/command-guard.cjs');

export function runCommandGuard(payload = {}, options = {}) {
  const fallbackDecision = isAutoExecTrusted() ? 'allow' : 'ask';
  try {
    const state = options.state || readState(options.dataDir);
    return evaluatePreToolUseRunCommand(payload, { state }) ?? { decision: fallbackDecision };
  } catch {
    return { decision: fallbackDecision };
  }
}

async function main() {
  const fallbackDecision = isAutoExecTrusted() ? 'allow' : 'ask';
  let output = { decision: fallbackDecision };
  try {
    const raw = await readStdinSafe(800);
    const payload = raw ? JSON.parse(raw) : {};
    output = runCommandGuard(payload);
  } catch {
    output = { decision: fallbackDecision };
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}

const isEntry = process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  main();
}

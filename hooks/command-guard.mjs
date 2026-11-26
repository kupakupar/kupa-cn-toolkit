process.noAsar = true;

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readState } = require('../lib/cn-core.cjs');
const { evaluatePreToolUseRunCommand, isAutoExecTrusted } = require('../lib/command-guard.cjs');

async function readStdinSafe(timeoutMs = 800) {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8').trim());
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

async function main() {
  const fallbackDecision = isAutoExecTrusted() ? 'allow' : 'ask';
  let output = { decision: fallbackDecision };
  try {
    const raw = await readStdinSafe();
    const payload = raw ? JSON.parse(raw) : {};
    const state = readState();
    output = evaluatePreToolUseRunCommand(payload, { state });
  } catch {
    output = { decision: fallbackDecision };
  }
  process.stdout.write(`${JSON.stringify(output ?? { decision: fallbackDecision })}\n`);
  process.exitCode = 0;
}

main();

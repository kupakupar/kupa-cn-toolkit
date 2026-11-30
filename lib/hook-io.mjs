/**
 * Shared Hook I/O & Deadline Budget Utilities for Antigravity Hooks (`hooks/*.mjs`).
 */

export async function readStdinSafe(timeoutMs = 1000) {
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

export function createDeadlineBudget(totalMs = 4500) {
  const parsed = Number(totalMs);
  const effTotal = Number.isFinite(parsed) && parsed >= 0 ? parsed : 4500;
  const deadlineAt = Date.now() + effTotal;
  return {
    remainingMs() {
      return Math.max(0, deadlineAt - Date.now());
    },
    expired(minRequiredMs = 150) {
      return deadlineAt - Date.now() < minRequiredMs;
    },
    clamp(requestedMs, minMs = 200) {
      const rem = deadlineAt - Date.now();
      if (rem <= 0) return 0;
      const req = Math.max(1, Number(requestedMs) || 1);
      const floor = Math.min(Math.max(1, Number(minMs) || 1), req, rem);
      return Math.max(floor, Math.min(req, rem));
    },
  };
}

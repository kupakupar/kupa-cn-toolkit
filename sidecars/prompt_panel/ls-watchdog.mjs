/**
 * Kupa CN Toolkit — Parent Process & Language Server TCP Watchdog (`sidecars/prompt_panel/ls-watchdog.mjs`).
 *
 * - Monitors parent process liveness and loopback LS TCP reachability so orphan sidecars exit cleanly.
 */
import net from 'node:net';
import { parseLsEndpoint } from '../../lib/ls-rpc.mjs';

const DEFAULT_WATCHDOG_MS = 30_000;
const DEFAULT_MAX_FAILS = 2;

export function probeTcpEndpoint(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let socket;
    try {
      socket = net.createConnection({ host, port });
    } catch {
      finish(false);
      return;
    }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      try {
        socket.destroy();
      } catch {}
      finish(true);
    });
    socket.once('timeout', () => {
      try {
        socket.destroy();
      } catch {}
      finish(false);
    });
    socket.once('error', () => {
      try {
        socket.destroy();
      } catch {}
      finish(false);
    });
  });
}

export function startParentLsWatchdog({
  getLsConfigFn,
  isShutdownFn = () => false,
  onOrphanExit,
  intervalMs = DEFAULT_WATCHDOG_MS,
  maxFails = DEFAULT_MAX_FAILS,
  probeFn = probeTcpEndpoint,
} = {}) {
  if (isShutdownFn()) return () => {};
  const { addr: rawAddr } = getLsConfigFn?.() || {};
  if (!rawAddr) return () => {};

  let endpoint = null;
  try {
    endpoint = parseLsEndpoint(rawAddr);
  } catch {
    return () => {};
  }

  let failStreak = 0;
  let checking = false;
  let exited = false;
  const triggerExit = (reason) => {
    if (exited) return;
    exited = true;
    clearInterval(timer);
    onOrphanExit?.(reason);
  };
  const timer = setInterval(async () => {
    if (exited || isShutdownFn() || checking) return;
    checking = true;
    try {
      if (process.ppid && process.ppid > 1) {
        try {
          process.kill(process.ppid, 0);
        } catch (err) {
          if (err?.code === 'ESRCH') {
            triggerExit('parent_gone');
            return;
          }
        }
      }

      const reachable = await probeFn(endpoint.host, endpoint.port, 1500);
      if (reachable) {
        failStreak = 0;
      } else {
        failStreak++;
        if (failStreak >= maxFails) {
          triggerExit('ls_unreachable');
        }
      }
    } finally {
      checking = false;
    }
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return () => {
    clearInterval(timer);
  };
}

/**
 * Kupa CN Toolkit — Loopback-Only Desktop Bridge HTTP Server (`sidecars/prompt_panel/bridge-server.mjs`).
 *
 * - Listens exclusively on `127.0.0.1:0` with a per-process 256-bit random `x-hook-secret` verified via `timingSafeEqual`.
 * - Enforces byte-accurate 512 KiB request payload limits (both declared `Content-Length` and streamed chunks) with HTTP 413.
 * - Guards listen/stop races, bounds HTTP timeouts, closes keep-alive sockets on shutdown, and manages `runtime-bridge.json`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { atomicWriteJsonSync } = require('../../lib/atomic-fs.cjs');

export const MAX_BRIDGE_BODY_BYTES = 512 * 1024;

export function getBridgeFilePath(dataDir) {
  return join(dataDir, 'runtime-bridge.json');
}

export function writeBridgeInfo(dataDir, info) {
  atomicWriteJsonSync(
    getBridgeFilePath(dataDir),
    {
      pid: process.pid,
      port: Number(info.port),
      secret: String(info.secret),
      updatedAt: new Date().toISOString(),
    },
    { privateMode: true }
  );
}

export function readBridgeInfo(dataDir) {
  try {
    const file = getBridgeFilePath(dataDir);
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, 'utf-8'));
    if (!data || !Number.isInteger(data.port) || data.port <= 0 || typeof data.secret !== 'string' || !data.secret) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function removeBridgeInfo(dataDir, expectedPid = process.pid) {
  try {
    const cur = readBridgeInfo(dataDir);
    const file = getBridgeFilePath(dataDir);
    if (cur && cur.pid === expectedPid && existsSync(file)) {
      unlinkSync(file);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

export function createLoopbackBridgeServer({
  getDataDirFn = null,
  onAction,
  maxBodyBytes = MAX_BRIDGE_BODY_BYTES,
  persistBridgeFile = true,
} = {}) {
  const hookSecret = randomBytes(32).toString('hex');
  const hookSecretBuf = Buffer.from(hookSecret, 'utf8');
  let stopped = false;

  function verifyHookSecret(headerVal) {
    if (typeof headerVal !== 'string' || !headerVal) return false;
    const candidateBuf = Buffer.from(headerVal, 'utf8');
    if (candidateBuf.length !== hookSecretBuf.length) return false;
    return timingSafeEqual(candidateBuf, hookSecretBuf);
  }

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/bridge') {
      res.writeHead(404, { Connection: 'close' });
      res.end();
      return;
    }
    if (!verifyHookSecret(req.headers['x-hook-secret'])) {
      res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      req.pause();
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'payload_too_large' }), () => {
        try {
          req.destroy();
        } catch {}
      });
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    const releaseBuffers = () => {
      chunks.length = 0;
      totalBytes = 0;
    };

    req.on('data', (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        aborted = true;
        releaseBuffers();
        req.pause();
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload_too_large' }), () => {
          try {
            req.destroy();
          } catch {}
        });
        return;
      }
      chunks.push(buf);
    });
    req.on('error', () => {
      aborted = true;
      releaseBuffers();
    });
    req.on('close', () => {
      if (!req.complete) {
        aborted = true;
        releaseBuffers();
      }
    });
    req.on('end', async () => {
      if (aborted || res.writableEnded || res.headersSent || res.destroyed) {
        releaseBuffers();
        return;
      }
      try {
        const body = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
        releaseBuffers();
        const payload = body ? JSON.parse(body) : {};
        const act = String(payload?.action || '').trim();
        const out = await onAction(act, payload?.data || {});
        if (res.writableEnded || res.headersSent || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, data: out }));
      } catch (err) {
        releaseBuffers();
        if (res.writableEnded || res.headersSent || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: err?.message || '操作失败',
            code: err?.code || 'bridge_error',
          })
        );
      }
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  function start() {
    if (stopped) {
      return Promise.resolve({ port: 0, secret: hookSecret });
    }
    return new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', rejectListen);
        server.on('error', () => {});
        if (stopped) {
          try {
            server.closeAllConnections?.();
            server.close();
          } catch {}
          resolveListen({ port: 0, secret: hookSecret });
          return;
        }
        const addr = server.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        if (persistBridgeFile && typeof getDataDirFn === 'function' && port > 0) {
          try {
            writeBridgeInfo(getDataDirFn(), { port, secret: hookSecret });
          } catch {}
        }
        resolveListen({ port, secret: hookSecret });
      });
    });
  }

  function stop() {
    stopped = true;
    if (persistBridgeFile && typeof getDataDirFn === 'function') {
      removeBridgeInfo(getDataDirFn(), process.pid);
    }
    try {
      server.closeAllConnections?.();
    } catch {}
    try {
      server.close();
    } catch {}
  }

  return {
    server,
    secret: hookSecret,
    verifyHookSecret,
    start,
    stop,
  };
}

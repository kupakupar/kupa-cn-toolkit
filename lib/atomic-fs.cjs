'use strict';

/**
 * Kupa CN Toolkit — Canonical Cross-Platform Atomic Persistence.
 *
 * Guarantees:
 *  - Unique temp file per write (`pid + timestamp + 4 random bytes`) to eliminate
 *    cross-process race conditions (Sidecar + Stop hook + CLI).
 *  - Retries Windows `EPERM` / `EBUSY` / `EACCES` rename contention with brief
 *    non-spinning `Atomics.wait` backoff.
 *  - Never falls back to non-atomic partial overwrites of the target JSON.
 *  - Always cleans up orphaned temp files in `finally`.
 *  - Optionally backs up corrupted JSON files (`*.corrupt.<ts>`) before recovery
 *    so subsequent writes never silently destroy corrupted user ledgers.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(ms) {
  const dur = Math.max(0, Math.min(2000, Number(ms) || 0));
  if (dur <= 0) return;
  if (SLEEP_BUF && typeof Atomics === 'object' && typeof Atomics.wait === 'function') {
    try {
      Atomics.wait(SLEEP_BUF, 0, 0, dur);
      return;
    } catch (_e) {}
  }
  const end = Date.now() + dur;
  while (Date.now() < end) {
    // Fallback spin only when SharedArrayBuffer is unavailable.
  }
}

function tryChmod(targetPath, mode) {
  if (typeof mode !== 'number') return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch (_e) {
    // Windows does not enforce POSIX permission bits.
  }
}

function atomicWriteFileSync(filePath, content, options = {}) {
  const {
    encoding = 'utf8',
    privateMode = false,
    mode,
    retries = 4,
  } = options || {};

  const target = path.resolve(String(filePath));
  const dir = path.dirname(target);
  fs.mkdirSync(dir, privateMode ? { recursive: true, mode: 0o700 } : { recursive: true });
  if (privateMode) tryChmod(dir, 0o700);

  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${target}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const effectiveMode = typeof mode === 'number' ? mode : (privateMode ? 0o600 : undefined);
  const writeOpts = Buffer.isBuffer(content)
    ? (effectiveMode !== undefined ? { mode: effectiveMode } : undefined)
    : (effectiveMode !== undefined ? { encoding, mode: effectiveMode } : encoding);

  try {
    fs.writeFileSync(tmpPath, content, writeOpts);
    if (effectiveMode !== undefined) tryChmod(tmpPath, effectiveMode);

    let lastErr = null;
    const maxAttempts = Math.max(1, Number(retries) || 1);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, target);
        if (effectiveMode !== undefined) tryChmod(target, effectiveMode);
        return target;
      } catch (err) {
        lastErr = err;
        const code = String(err && err.code || '');
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt + 1 >= maxAttempts) {
          throw err;
        }
        sleepSyncMs(15 * (attempt + 1));
      }
    }
    throw lastErr || new Error(`原子写入失败: ${target}`);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_e) {
      // Ignore temp cleanup failure.
    }
  }
}

function atomicWriteJsonSync(filePath, data, options = {}) {
  const trailingNewline = options && options.trailingNewline === false ? '' : '\n';
  const payload = JSON.stringify(data, null, 2) + trailingNewline;
  return atomicWriteFileSync(filePath, payload, options);
}

function backupCorruptFileSync(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const rand = crypto.randomBytes(4).toString('hex');
    const backupPath = `${filePath}.corrupt.${Date.now()}.${rand}`;
    try {
      fs.renameSync(filePath, backupPath);
      return backupPath;
    } catch (_renameErr) {
      fs.copyFileSync(filePath, backupPath);
      return backupPath;
    }
  } catch (_e) {
    return '';
  }
}

function readFileTextWithRetrySync(target, retries = 3) {
  const maxAttempts = Math.max(1, Number(retries) || 1);
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return { ok: true, existed: true, text: fs.readFileSync(target, 'utf8') };
    } catch (err) {
      lastErr = err;
      const code = String(err && err.code || '');
      if (code === 'ENOENT') {
        return { ok: true, existed: false, text: '' };
      }
      if (!RETRYABLE_RENAME_CODES.has(code) || attempt + 1 >= maxAttempts) {
        return { ok: false, existed: true, error: err };
      }
      sleepSyncMs(15 * (attempt + 1));
    }
  }
  return { ok: false, existed: true, error: lastErr };
}

function readJsonSafeSync(filePath, options = {}) {
  const {
    fallback = null,
    backupCorrupt = false,
    validate = null,
    retries = 3,
  } = options || {};
  const target = path.resolve(String(filePath));
  const readRes = readFileTextWithRetrySync(target, retries);
  if (!readRes.existed) {
    return { ok: true, existed: false, corrupt: false, data: fallback, corruptBackup: '' };
  }
  if (!readRes.ok) {
    // Transient filesystem I/O / lock errors are NOT JSON corruption — never rename/backup healthy files!
    return { ok: false, existed: true, corrupt: false, data: fallback, corruptBackup: '', error: readRes.error };
  }
  const raw = readRes.text;
  if (!raw || !raw.trim()) {
    const corruptBackup = backupCorrupt ? backupCorruptFileSync(target) : '';
    return { ok: false, existed: true, corrupt: true, data: fallback, corruptBackup };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const corruptBackup = backupCorrupt ? backupCorruptFileSync(target) : '';
    return { ok: false, existed: true, corrupt: true, data: fallback, corruptBackup, error: err };
  }
  if (typeof validate === 'function' && !validate(parsed)) {
    const corruptBackup = backupCorrupt ? backupCorruptFileSync(target) : '';
    return { ok: false, existed: true, corrupt: true, data: fallback, corruptBackup };
  }
  return { ok: true, existed: true, corrupt: false, data: parsed, corruptBackup: '' };
}

module.exports = {
  sleepSyncMs,
  atomicWriteFileSync,
  atomicWriteJsonSync,
  backupCorruptFileSync,
  readJsonSafeSync,
};

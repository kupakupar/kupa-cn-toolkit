/**
 * Kupa CN Toolkit — Cloud Sync Cryptography, E2EE Secrets Vault & Local Credential Protection
 * (`lib/sync-crypto.mjs`).
 *
 * - Zero external npm dependencies (pure Node `node:crypto` + `lib/atomic-fs.cjs` + `lib/win-process.cjs`).
 * - E2EE `secrets.enc`: `scrypt` (N=16384, r=8, p=1) + `AES-256-GCM` with versioned AAD.
 * - Local machine credentials (OAuth Refresh Token / cached passphrase):
 *   - Windows: DPAPI (`ProtectedData::Protect(..., CurrentUser)`) via env-var PowerShell (zero interpolation).
 *   - macOS: Keychain (`security`) with `0o600` file fallback.
 *   - Linux: `0o600` file inside `0o700` directory via `atomicWriteJsonSync`.
 * - Secret extraction & hydration for `mcp_config.json` (prevents plaintext API keys from ever leaving the device).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');
const { runWindowsPowerShell } = require('./win-process.cjs');

export const E2EE_FORMAT = 'kupa-sync-e2ee-v1';
const E2EE_AAD = Buffer.from('kupa-sync-secrets-v1', 'utf8');
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 });
const MAC_KEYCHAIN_SERVICE = 'kupa-cn-toolkit-sync';

const SECRET_PLACEHOLDER_PREFIX = '${KUPA_SECRET:';
const SECRET_PLACEHOLDER_RE = /^\$\{KUPA_SECRET:([A-Za-z0-9._-]+)\}$/;
const SECRET_KEY_NAME_RE = /(?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential|cookie|private[_-]?key|client[_-]?secret|access[_-]?key)/i;
const SECRET_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})$/i;

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(input) ? input : String(input ?? ''), 'utf8').digest('hex');
}

export function computeDeterministicSecretsFingerprint(secretsObj, passphrase) {
  const src = secretsObj && typeof secretsObj === 'object' ? secretsObj : {};
  const keys = Object.keys(src).sort();
  if (keys.length === 0 || !passphrase) return '';
  const canonical = JSON.stringify(keys.map((k) => [k, String(src[k] ?? '')]));
  return crypto.createHmac('sha256', String(passphrase)).update(canonical, 'utf8').digest('hex');
}

export function encryptSecretsVault(secretsObj, passphrase) {
  const pwd = typeof passphrase === 'string' ? passphrase : '';
  if (pwd.length < 6) {
    throw new Error('同步加密主密码至少需要 6 个字符');
  }
  const plain = JSON.stringify({
    v: 1,
    updatedAt: new Date().toISOString(),
    secrets: secretsObj && typeof secretsObj === 'object' ? secretsObj : {},
  });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pwd, salt, SCRYPT_PARAMS.keyLen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_PARAMS.maxmem,
  });
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(E2EE_AAD);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      format: E2EE_FORMAT,
      kdf: 'scrypt',
      kdfParams: { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, keyLen: SCRYPT_PARAMS.keyLen },
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: enc.toString('base64'),
    };
  } finally {
    key.fill(0);
  }
}

export function decryptSecretsVault(envelope, passphrase) {
  const pwd = typeof passphrase === 'string' ? passphrase : '';
  if (!pwd) {
    throw new Error('需要输入同步加密主密码以解密 secrets.enc');
  }
  if (!envelope || typeof envelope !== 'object' || envelope.format !== E2EE_FORMAT) {
    throw new Error('无效的加密密钥包格式');
  }
  const kp = envelope.kdfParams || {};
  const N = Number(kp.N) || SCRYPT_PARAMS.N;
  const r = Number(kp.r) || SCRYPT_PARAMS.r;
  const p = Number(kp.p) || SCRYPT_PARAMS.p;
  const keyLen = Number(kp.keyLen) || SCRYPT_PARAMS.keyLen;
  if (N < 1024 || N > 131072 || r < 1 || r > 32 || p < 1 || p > 16 || keyLen !== 32) {
    throw new Error('加密参数超出安全范围');
  }
  const salt = Buffer.from(String(envelope.salt || ''), 'base64');
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  if (salt.length < 8 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('加密密钥包结构不完整');
  }

  const key = crypto.scryptSync(pwd, salt, keyLen, { N, r, p, maxmem: 128 * 1024 * 1024 });
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(E2EE_AAD);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(dec);
    return parsed && typeof parsed.secrets === 'object' && parsed.secrets !== null ? parsed.secrets : {};
  } catch {
    throw new Error('同步加密主密码错误或密文已损坏');
  } finally {
    key.fill(0);
  }
}

function sanitizeSecretPathSegment(seg) {
  return String(seg || 'x').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'x';
}

function isSecretLikeEntry(keyName, val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length < 6) return false;
  if (SECRET_PLACEHOLDER_RE.test(trimmed)) return false;
  if (/^\$\{[A-Za-z0-9_.:-]+\}$/.test(trimmed)) return false;
  if (SECRET_VALUE_RE.test(trimmed)) return true;
  if (SECRET_KEY_NAME_RE.test(String(keyName || ''))) {
    // Skip obvious non-secret placeholders or booleans
    if (/^(?:true|false|none|null|your[_-]|changeme|example|<.*>)$/i.test(trimmed)) return false;
    return true;
  }
  return false;
}

export function extractSecretsFromMcpConfig(mcpConfig) {
  const secrets = {};
  if (!mcpConfig || typeof mcpConfig !== 'object') {
    return { sanitized: mcpConfig, secrets };
  }
  const clone = JSON.parse(JSON.stringify(mcpConfig));
  const servers = clone.mcpServers && typeof clone.mcpServers === 'object' ? clone.mcpServers : null;
  if (!servers) return { sanitized: clone, secrets };

  for (const [serverName, srv] of Object.entries(servers)) {
    if (!srv || typeof srv !== 'object') continue;
    const safeSrv = sanitizeSecretPathSegment(serverName);

    for (const mapField of ['env', 'headers']) {
      const obj = srv[mapField];
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      for (const [k, v] of Object.entries(obj)) {
        if (isSecretLikeEntry(k, v)) {
          const ref = `mcp.${safeSrv}.${mapField}.${sanitizeSecretPathSegment(k)}`;
          secrets[ref] = String(v);
          obj[k] = `${SECRET_PLACEHOLDER_PREFIX}${ref}}`;
        }
      }
    }

    if (Array.isArray(srv.args)) {
      for (let i = 0; i < srv.args.length; i++) {
        const arg = srv.args[i];
        if (typeof arg !== 'string') continue;
        const eqIdx = arg.indexOf('=');
        if (eqIdx > 0) {
          const flagKey = arg.slice(0, eqIdx);
          const flagVal = arg.slice(eqIdx + 1);
          if (isSecretLikeEntry(flagKey, flagVal)) {
            const ref = `mcp.${safeSrv}.arg_${i}`;
            secrets[ref] = flagVal;
            srv.args[i] = `${flagKey}=${SECRET_PLACEHOLDER_PREFIX}${ref}}`;
            continue;
          }
        }
        if (SECRET_VALUE_RE.test(arg.trim())) {
          const ref = `mcp.${safeSrv}.arg_${i}`;
          secrets[ref] = arg;
          srv.args[i] = `${SECRET_PLACEHOLDER_PREFIX}${ref}}`;
        }
      }
    }
  }
  return { sanitized: clone, secrets };
}

export function hydrateSecretsIntoMcpConfig(sanitizedMcp, secrets) {
  if (!sanitizedMcp || typeof sanitizedMcp !== 'object') return sanitizedMcp;
  const map = secrets && typeof secrets === 'object' ? secrets : {};
  const clone = JSON.parse(JSON.stringify(sanitizedMcp));
  const replaceInStr = (str) => {
    if (typeof str !== 'string' || !str.includes(SECRET_PLACEHOLDER_PREFIX)) return str;
    return str.replace(/\$\{KUPA_SECRET:([A-Za-z0-9._-]+)\}/g, (full, ref) => {
      return typeof map[ref] === 'string' ? map[ref] : full;
    });
  };
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (typeof node[i] === 'string') node[i] = replaceInStr(node[i]);
        else if (node[i] && typeof node[i] === 'object') walk(node[i]);
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string') node[k] = replaceInStr(v);
        else if (v && typeof v === 'object') walk(v);
      }
    }
  };
  walk(clone);
  return clone;
}

// ---------------------------------------------------------------------------
// Local Machine Credential Store (DPAPI on Windows / Keychain on macOS / 0600)
// ---------------------------------------------------------------------------
function dpapiProtectWin(plainText) {
  const b64In = Buffer.from(String(plainText ?? ''), 'utf8').toString('base64');
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$raw = [Convert]::FromBase64String($env:KUPA_PS_SECRET_B64)',
    '$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($enc))',
  ].join('\n');
  return runWindowsPowerShell(psScript, { envVars: { KUPA_PS_SECRET_B64: b64In }, timeout: 10000 });
}

function dpapiUnprotectWin(cipherB64) {
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$enc = [Convert]::FromBase64String($env:KUPA_PS_SECRET_B64)',
    '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($raw))',
  ].join('\n');
  const outB64 = runWindowsPowerShell(psScript, { envVars: { KUPA_PS_SECRET_B64: String(cipherB64 || '') }, timeout: 10000 });
  return Buffer.from(outB64, 'base64').toString('utf8');
}

function getCredStoreFile(dataDir) {
  return path.join(path.resolve(dataDir), 'sync-credentials.local.json');
}

const credStoreFileCache = new Map(); // storePath -> { sig, data }
const decryptedCredCache = new Map(); // `${storePath}|${keyName}` -> { sig, value }

function readCredStoreCached(storePath) {
  if (!fs.existsSync(storePath)) {
    credStoreFileCache.delete(storePath);
    return { sig: '', data: null };
  }
  try {
    const st = fs.statSync(storePath);
    const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    const hit = credStoreFileCache.get(storePath);
    if (hit && hit.sig === sig) return hit;
    const data = readJsonSafeSync(storePath, { fallback: null }).data;
    const entry = { sig, data };
    credStoreFileCache.set(storePath, entry);
    return entry;
  } catch {
    return { sig: '', data: null };
  }
}

function invalidateCredCache(storePath) {
  credStoreFileCache.delete(storePath);
  const prefix = `${storePath}|`;
  for (const k of Array.from(decryptedCredCache.keys())) {
    if (k.startsWith(prefix)) decryptedCredCache.delete(k);
  }
}

export function hasLocalCredential(dataDir, keyName) {
  const safeKey = sanitizeSecretPathSegment(keyName);
  const storePath = getCredStoreFile(dataDir);
  const { data } = readCredStoreCached(storePath);
  const entry = data?.entries?.[safeKey];
  if (!entry || typeof entry !== 'object') return false;
  if (entry.scheme === 'mac-keychain') return true;
  return typeof entry.data === 'string' && entry.data.length > 0;
}

export function saveLocalCredential(dataDir, keyName, secretValue, { platform = process.platform, useOsStore = true } = {}) {
  const safeKey = sanitizeSecretPathSegment(keyName);
  const storePath = getCredStoreFile(dataDir);
  invalidateCredCache(storePath);
  const cur = readJsonSafeSync(storePath, { fallback: { v: 1, entries: {} } }).data || { v: 1, entries: {} };
  if (!cur.entries || typeof cur.entries !== 'object') cur.entries = {};

  if (!secretValue) {
    delete cur.entries[safeKey];
    atomicWriteJsonSync(storePath, cur, { privateMode: true });
    invalidateCredCache(storePath);
    if (useOsStore && platform === 'darwin') {
      try {
        execFileSync('security', ['delete-generic-password', '-s', MAC_KEYCHAIN_SERVICE, '-a', safeKey], { stdio: 'ignore', timeout: 5000 });
      } catch {}
    }
    return { scheme: 'deleted' };
  }

  const text = String(secretValue);
  if (useOsStore && platform === 'win32') {
    try {
      const protectedB64 = dpapiProtectWin(text);
      if (protectedB64) {
        cur.entries[safeKey] = { scheme: 'win-dpapi', data: protectedB64, updatedAt: Date.now() };
        atomicWriteJsonSync(storePath, cur, { privateMode: true });
        const { sig } = readCredStoreCached(storePath);
        if (sig) decryptedCredCache.set(`${storePath}|${safeKey}`, { sig, value: text });
        return { scheme: 'win-dpapi' };
      }
    } catch {
      // Fallback to 0600 file if DPAPI unavailable in restricted test environment
    }
  } else if (useOsStore && platform === 'darwin') {
    try {
      execFileSync(
        'security',
        ['add-generic-password', '-U', '-s', MAC_KEYCHAIN_SERVICE, '-a', safeKey, '-w', text],
        { stdio: 'ignore', timeout: 5000 }
      );
      cur.entries[safeKey] = { scheme: 'mac-keychain', data: '', updatedAt: Date.now() };
      atomicWriteJsonSync(storePath, cur, { privateMode: true });
      const { sig } = readCredStoreCached(storePath);
      if (sig) decryptedCredCache.set(`${storePath}|${safeKey}`, { sig, value: text });
      return { scheme: 'mac-keychain' };
    } catch {
      // Fallback to 0600 file
    }
  }

  cur.entries[safeKey] = { scheme: 'file-0600', data: Buffer.from(text, 'utf8').toString('base64'), updatedAt: Date.now() };
  atomicWriteJsonSync(storePath, cur, { privateMode: true });
  const { sig } = readCredStoreCached(storePath);
  if (sig) decryptedCredCache.set(`${storePath}|${safeKey}`, { sig, value: text });
  return { scheme: 'file-0600' };
}

export function loadLocalCredential(dataDir, keyName, { platform = process.platform, useOsStore = true } = {}) {
  const safeKey = sanitizeSecretPathSegment(keyName);
  const storePath = getCredStoreFile(dataDir);
  const { sig, data: cur } = readCredStoreCached(storePath);
  if (!cur) return '';
  const entry = cur?.entries?.[safeKey];
  if (!entry || typeof entry !== 'object') return '';

  const cacheKey = `${storePath}|${safeKey}`;
  const cached = decryptedCredCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value;
  }

  let value = '';
  if (entry.scheme === 'win-dpapi') {
    if (platform !== 'win32' || !useOsStore) return '';
    try {
      value = dpapiUnprotectWin(entry.data);
    } catch {
      return '';
    }
  } else if (entry.scheme === 'mac-keychain') {
    if (platform !== 'darwin' || !useOsStore) return '';
    try {
      value = execFileSync('security', ['find-generic-password', '-s', MAC_KEYCHAIN_SERVICE, '-a', safeKey, '-w'], {
        encoding: 'utf8',
        timeout: 5000,
      }).trim();
    } catch {
      return '';
    }
  } else if (entry.scheme === 'file-0600' && typeof entry.data === 'string') {
    try {
      value = Buffer.from(entry.data, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }

  if (value && sig) {
    decryptedCredCache.set(cacheKey, { sig, value });
  }
  return value;
}

export function clearAllLocalCredentials(dataDir, { platform = process.platform, useOsStore = true } = {}) {
  const storePath = getCredStoreFile(dataDir);
  if (useOsStore && platform === 'darwin' && fs.existsSync(storePath)) {
    const cur = readJsonSafeSync(storePath, { fallback: null }).data;
    for (const k of Object.keys(cur?.entries || {})) {
      try {
        execFileSync('security', ['delete-generic-password', '-s', MAC_KEYCHAIN_SERVICE, '-a', k], { stdio: 'ignore', timeout: 5000 });
      } catch {}
    }
  }
  try {
    if (fs.existsSync(storePath)) fs.unlinkSync(storePath);
  } catch {}
  invalidateCredCache(storePath);
}

/**
 * Kupa CN Toolkit — Google Drive Hidden `appDataFolder` Transport (`lib/sync-transport-gdrive.mjs`).
 *
 * - Zero private cloud & zero npm dependencies (pure Node 24 `fetch` + `http` + `crypto`).
 * - Requests ONLY the non-sensitive `https://www.googleapis.com/auth/drive.appdata` scope
 *   (invisible in user's Drive root, exempt from restricted-scope CASA audit).
 * - Implements standard Desktop OAuth 2.0 PKCE (S256) via ephemeral `127.0.0.1:0` loopback.
 * - Stores OAuth refresh token strictly locally via `lib/sync-crypto.mjs` (DPAPI / Keychain / 0600).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { hasLocalCredential, loadLocalCredential, saveLocalCredential } from './sync-crypto.mjs';

export const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const MANIFEST_FILE_NAME = 'kupa-cn-sync-manifest.json';
const SNAPSHOT_PREFIX = 'kupa-cn-sync-snap-';
const SNAPSHOT_SUFFIX = '.json.gz';
const BLOB_PREFIX = 'kupa-cn-sync-blob-';
const BLOB_SUFFIX = '.zip';
const SNAPSHOT_ID_RE = /^[A-Za-z0-9._-]{4,80}$/;
const BLOB_ID_RE = /^[A-Za-z0-9._-]{6,120}$/;
const MULTIPART_MAX_BYTES = 4 * 1024 * 1024;
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const LONG_HTTP_TIMEOUT_MS = 90_000;
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);
const CRED_REFRESH_KEY = 'gdrive_refresh_token';
const CRED_CLIENT_SECRET_KEY = 'gdrive_client_secret';

async function fetchWithTimeout(fetchFn, url, init = {}, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const ms = Math.max(1000, Number(timeoutMs) || DEFAULT_HTTP_TIMEOUT_MS);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    if (controller) {
      timer = setTimeout(() => controller.abort(new Error(`Google Drive 请求超时 (${Math.round(ms / 1000)}s)`)), ms);
      timer.unref?.();
    }
    return await fetchFn(url, controller ? { ...init, signal: controller.signal } : init);
  } catch (err) {
    if (controller?.signal?.aborted) {
      throw new Error(`Google Drive 网络请求超时 (${Math.round(ms / 1000)}s)，请检查代理或网络连通性`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function sleepAsync(ms) {
  await new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generatePkcePair() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier, 'ascii').digest());
  return { verifier, challenge };
}

function assertValidSnapshotId(snapshotId) {
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error(`无效的快照标识: ${snapshotId}`);
  }
}

function assertValidBlobId(blobId) {
  if (typeof blobId !== 'string' || !BLOB_ID_RE.test(blobId) || blobId.includes('..')) {
    throw new Error(`无效的插件包标识: ${blobId}`);
  }
}

function buildMultipartBody(metadataObj, contentBuf, contentType) {
  const boundary = `kupa_sync_${crypto.randomBytes(12).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadataObj)}\r\n` +
      `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    boundary,
    body: Buffer.concat([head, Buffer.isBuffer(contentBuf) ? contentBuf : Buffer.from(String(contentBuf), 'utf8'), tail]),
  };
}

/**
 * Starts an ephemeral loopback OAuth 2.0 PKCE session for Google Drive `appDataFolder`.
 * Returns `{ authUrl, redirectUri, waitForTokens(), cancel() }`.
 */
export async function startGdrivePkceLogin({
  clientId,
  clientSecret = '',
  timeoutMs = 5 * 60_000,
  fetchFn = globalThis.fetch,
} = {}) {
  const cid = String(clientId || '').trim();
  if (!cid) {
    throw new Error('请先填写 Google OAuth Desktop Client ID');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('当前运行环境不支持 fetch 网络请求');
  }

  const { verifier, challenge } = generatePkcePair();
  const state = base64Url(crypto.randomBytes(16));

  let resolveCb;
  let rejectCb;
  const cbPromise = new Promise((res, rej) => {
    resolveCb = res;
    rejectCb = rej;
  });

  let closed = false;
  let timer = null;

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/oauth2callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const retState = reqUrl.searchParams.get('state') || '';
      const code = reqUrl.searchParams.get('code') || '';
      const errParam = reqUrl.searchParams.get('error') || '';

      if (errParam) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>授权已取消</title><body style="font-family:system-ui;padding:32px"><h3>Google Drive 授权未完成</h3><p>可关闭此页面并返回 Antigravity。</p></body>');
        cleanup();
        rejectCb(new Error(`Google 授权失败: ${errParam}`));
        return;
      }
      if (!code || retState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>无效回调</title><body style="font-family:system-ui;padding:32px"><h3>授权状态校验失败</h3><p>请重新发起登录。</p></body>');
        cleanup();
        rejectCb(new Error('OAuth 回调 state 校验失败'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>授权成功</title><body style="font-family:system-ui;padding:32px"><h3>✓ Google Drive 授权成功</h3><p>现在可以关闭此标签页，返回 Antigravity 面板查看云同步状态。</p></body>');
      cleanup();
      resolveCb({ code });
    } catch (err) {
      cleanup();
      rejectCb(err);
    }
  });

  function cleanup() {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      server.close();
    } catch {}
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const port = server.address().port;
  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;

  const authParams = new URLSearchParams({
    client_id: cid,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GDRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  const authUrl = `${OAUTH_AUTH_ENDPOINT}?${authParams.toString()}`;

  timer = setTimeout(() => {
    cleanup();
    rejectCb(new Error('Google 授权等待超时（5 分钟），请重试'));
  }, timeoutMs);
  timer.unref?.();

  return {
    authUrl,
    redirectUri,
    cancel() {
      cleanup();
      rejectCb(new Error('已取消 Google Drive 授权'));
    },
    async waitForTokens() {
      const { code } = await cbPromise;
      const body = new URLSearchParams({
        client_id: cid,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      });
      if (String(clientSecret || '').trim()) {
        body.set('client_secret', String(clientSecret).trim());
      }
      const res = await fetchWithTimeout(
        fetchFn,
        OAUTH_TOKEN_ENDPOINT,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        },
        DEFAULT_HTTP_TIMEOUT_MS
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.access_token) {
        throw new Error(json.error_description || json.error || `换取 OAuth Token 失败 (HTTP ${res.status})`);
      }
      return {
        accessToken: String(json.access_token),
        refreshToken: String(json.refresh_token || ''),
        expiresIn: Number(json.expires_in || 3600),
      };
    },
  };
}

export function saveGdriveCredentials(dataDir, { refreshToken, clientSecret } = {}, credOpts = {}) {
  if (typeof refreshToken === 'string') {
    saveLocalCredential(dataDir, CRED_REFRESH_KEY, refreshToken, credOpts);
  }
  if (typeof clientSecret === 'string') {
    saveLocalCredential(dataDir, CRED_CLIENT_SECRET_KEY, clientSecret, credOpts);
  }
}

export function hasGdriveRefreshToken(dataDir) {
  return Boolean(dataDir && hasLocalCredential(dataDir, CRED_REFRESH_KEY));
}

export function loadGdriveCredentials(dataDir, credOpts = {}) {
  return {
    refreshToken: loadLocalCredential(dataDir, CRED_REFRESH_KEY, credOpts),
    clientSecret: loadLocalCredential(dataDir, CRED_CLIENT_SECRET_KEY, credOpts),
  };
}

export function clearGdriveCredentials(dataDir, credOpts = {}) {
  saveLocalCredential(dataDir, CRED_REFRESH_KEY, '', credOpts);
  saveLocalCredential(dataDir, CRED_CLIENT_SECRET_KEY, '', credOpts);
}

export function createGdriveAppDataTransport({
  clientId,
  clientSecret = '',
  refreshToken = '',
  dataDir = '',
  fetchFn = globalThis.fetch,
  credOpts = {},
} = {}) {
  const cid = String(clientId || '').trim();
  if (!cid) {
    throw new Error('未配置 Google OAuth Client ID');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('当前运行环境不支持 fetch 网络请求');
  }

  let cachedAccessToken = '';
  let tokenExpiresAt = 0;

  function resolveSecrets() {
    const stored = dataDir ? loadGdriveCredentials(dataDir, credOpts) : { refreshToken: '', clientSecret: '' };
    return {
      refreshToken: String(refreshToken || stored.refreshToken || '').trim(),
      clientSecret: String(clientSecret || stored.clientSecret || '').trim(),
    };
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && cachedAccessToken && Date.now() < tokenExpiresAt - 60_000) {
      return cachedAccessToken;
    }
    const sec = resolveSecrets();
    if (!sec.refreshToken) {
      throw new Error('尚未登录 Google Drive 账号，请先完成 OAuth 授权');
    }
    const body = new URLSearchParams({
      client_id: cid,
      refresh_token: sec.refreshToken,
      grant_type: 'refresh_token',
    });
    if (sec.clientSecret) body.set('client_secret', sec.clientSecret);

    const res = await fetchWithTimeout(
      fetchFn,
      OAUTH_TOKEN_ENDPOINT,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      },
      DEFAULT_HTTP_TIMEOUT_MS
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      if (String(json?.error || '').toLowerCase() === 'invalid_grant') {
        const err = new Error('Google Drive 授权已过期（invalid_grant），请点击「重新授权」恢复同步');
        err.code = 'gdrive_auth_expired';
        throw err;
      }
      throw new Error(json.error_description || json.error || `刷新 Google 登录凭据失败 (HTTP ${res.status})`);
    }
    cachedAccessToken = String(json.access_token);
    tokenExpiresAt = Date.now() + Math.max(120, Number(json.expires_in || 3600)) * 1000;
    return cachedAccessToken;
  }

  async function authedFetch(url, init = {}, { retryAuth = true, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, maxRetries = 3 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const token = await getAccessToken();
      let res;
      try {
        res = await fetchWithTimeout(
          fetchFn,
          url,
          {
            ...init,
            headers: {
              ...(init.headers || {}),
              Authorization: `Bearer ${token}`,
            },
          },
          timeoutMs
        );
      } catch (err) {
        lastErr = err;
        if (attempt + 1 < maxRetries) {
          await sleepAsync(400 * (attempt + 1));
          continue;
        }
        throw err;
      }
      if (res.status === 401 && retryAuth) {
        cachedAccessToken = '';
        return authedFetch(url, init, { retryAuth: false, timeoutMs, maxRetries: 1 });
      }
      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt + 1 < maxRetries) {
        const retryAfter = Number(res.headers?.get?.('retry-after') || 0);
        const backoff = retryAfter > 0 ? Math.min(8000, retryAfter * 1000) : 500 * Math.pow(2, attempt);
        await sleepAsync(backoff);
        continue;
      }
      return res;
    }
    throw lastErr || new Error('Google Drive 网络请求重试耗尽');
  }

  async function listAppDataFiles(nameFilter = '') {
    const qParts = ['trashed = false'];
    if (nameFilter) {
      const safeName = String(nameFilter).replace(/['\\]/g, '');
      qParts.push(`name = '${safeName}'`);
    }
    const collected = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({
        spaces: 'appDataFolder',
        fields: 'nextPageToken,files(id,name,size,modifiedTime)',
        orderBy: 'modifiedTime desc',
        pageSize: '100',
        q: qParts.join(' and '),
      });
      if (pageToken) qs.set('pageToken', pageToken);
      const res = await authedFetch(`${DRIVE_FILES_API}?${qs.toString()}`, { method: 'GET' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error?.message || `读取 Google Drive appDataFolder 列表失败 (HTTP ${res.status})`);
      }
      if (Array.isArray(json.files)) {
        collected.push(...json.files);
      }
      pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
      if (!pageToken) break;
    }
    return collected;
  }

  async function queryResumableOffset(uploadUri, total) {
    try {
      const probe = await authedFetch(
        uploadUri,
        {
          method: 'PUT',
          headers: { 'Content-Range': `bytes */${total}`, 'Content-Length': '0' },
        },
        { timeoutMs: DEFAULT_HTTP_TIMEOUT_MS, maxRetries: 1 }
      );
      if (probe.status === 308) {
        const rangeHdr = probe.headers?.get?.('range') || probe.headers?.get?.('Range') || '';
        const m = /^bytes=0-(\d+)$/i.exec(rangeHdr);
        return m ? Math.min(total, Number(m[1]) + 1) : 0;
      }
      if (probe.ok) {
        return total;
      }
    } catch {}
    return -1;
  }

  async function resumableUploadAppDataFile(fileName, buf, contentType, existingId = '') {
    const isPatch = Boolean(existingId);
    const initUrl = isPatch
      ? `${DRIVE_UPLOAD_API}/${encodeURIComponent(existingId)}?uploadType=resumable&fields=id`
      : `${DRIVE_UPLOAD_API}?uploadType=resumable&fields=id`;
    const initBody = isPatch ? '{}' : JSON.stringify({ name: fileName, parents: ['appDataFolder'] });
    const initRes = await authedFetch(initUrl, {
      method: isPatch ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': contentType,
        'X-Upload-Content-Length': String(buf.length),
      },
      body: initBody,
    });
    if (!initRes.ok) {
      const errJson = await initRes.json().catch(() => ({}));
      throw new Error(errJson?.error?.message || `初始化分片上传失败 (HTTP ${initRes.status})`);
    }
    const uploadUri = initRes.headers?.get?.('location') || initRes.headers?.get?.('Location') || '';
    if (!uploadUri) {
      throw new Error('Google Drive 未返回分片上传地址 (Location)');
    }

    const total = buf.length;
    let offset = 0;
    let chunkRetries = 0;
    while (offset < total) {
      const end = Math.min(offset + RESUMABLE_CHUNK_BYTES, total);
      const chunk = buf.subarray(offset, end);
      let putRes;
      try {
        putRes = await authedFetch(
          uploadUri,
          {
            method: 'PUT',
            headers: {
              'Content-Type': contentType,
              'Content-Length': String(chunk.length),
              'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
            },
            body: chunk,
          },
          { timeoutMs: LONG_HTTP_TIMEOUT_MS, maxRetries: 1 }
        );
      } catch (err) {
        if (chunkRetries < 3) {
          chunkRetries += 1;
          await sleepAsync(600 * chunkRetries);
          const resumed = await queryResumableOffset(uploadUri, total);
          if (resumed >= 0 && resumed < total) {
            offset = resumed;
            continue;
          }
          continue;
        }
        throw err;
      }
      if (putRes.status === 308) {
        chunkRetries = 0;
        const rangeHdr = putRes.headers?.get?.('range') || putRes.headers?.get?.('Range') || '';
        const m = /^bytes=0-(\d+)$/i.exec(rangeHdr);
        if (m) {
          const acked = Number(m[1]) + 1;
          offset = acked > offset ? Math.min(total, acked) : end;
        } else {
          const probed = await queryResumableOffset(uploadUri, total);
          offset = probed > offset ? probed : end;
        }
        continue;
      }
      if (RETRYABLE_HTTP_STATUS.has(putRes.status) && chunkRetries < 3) {
        chunkRetries += 1;
        await sleepAsync(700 * chunkRetries);
        const resumed = await queryResumableOffset(uploadUri, total);
        if (resumed >= 0 && resumed < total) offset = resumed;
        continue;
      }
      const json = await putRes.json().catch(() => ({}));
      if (!putRes.ok) {
        throw new Error(json?.error?.message || `分片上传插件包失败 (HTTP ${putRes.status})`);
      }
      return json.id || existingId || 'uploaded';
    }
    throw new Error('分片上传结束但未收到云端确认');
  }

  async function upsertAppDataFile(fileName, buf, contentType) {
    const existing = await listAppDataFiles(fileName);
    const payloadBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
    if (payloadBuf.length > MULTIPART_MAX_BYTES) {
      return await resumableUploadAppDataFile(fileName, payloadBuf, contentType, existing[0]?.id || '');
    }
    if (existing.length > 0) {
      const fileId = existing[0].id;
      const res = await authedFetch(`${DRIVE_UPLOAD_API}/${encodeURIComponent(fileId)}?uploadType=media`, {
        method: 'PATCH',
        headers: { 'Content-Type': contentType },
        body: payloadBuf,
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson?.error?.message || `更新云端文件失败 (HTTP ${res.status})`);
      }
      return fileId;
    }
    const { boundary, body } = buildMultipartBody(
      { name: fileName, parents: ['appDataFolder'] },
      payloadBuf,
      contentType
    );
    const res = await authedFetch(`${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.id) {
      throw new Error(json?.error?.message || `创建云端文件失败 (HTTP ${res.status})`);
    }
    return json.id;
  }

  async function downloadFileById(fileId) {
    const res = await authedFetch(
      `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media`,
      { method: 'GET' },
      { timeoutMs: LONG_HTTP_TIMEOUT_MS, maxRetries: 3 }
    );
    if (!res.ok) {
      throw new Error(`下载云端文件失败 (HTTP ${res.status})`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  async function deleteFileById(fileId) {
    const res = await authedFetch(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      throw new Error(`删除云端快照失败 (HTTP ${res.status})`);
    }
  }

  function snapshotFileName(snapshotId) {
    assertValidSnapshotId(snapshotId);
    return `${SNAPSHOT_PREFIX}${snapshotId}${SNAPSHOT_SUFFIX}`;
  }

  function blobFileName(blobId) {
    assertValidBlobId(blobId);
    return `${BLOB_PREFIX}${blobId}${BLOB_SUFFIX}`;
  }

  return {
    kind: 'gdrive',

    async testConnection() {
      const manifest = await this.readManifest();
      return {
        ok: true,
        kind: 'gdrive',
        location: 'Google Drive (appDataFolder)',
        revision: manifest?.revision || 0,
        snapshotCount: Array.isArray(manifest?.snapshots) ? manifest.snapshots.length : 0,
      };
    },

    async readManifest() {
      const files = await listAppDataFiles(MANIFEST_FILE_NAME);
      if (files.length === 0) return null;
      const buf = await downloadFileById(files[0].id);
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Google Drive manifest.json 内容无效');
      }
      return parsed;
    },

    async writeManifest(manifest) {
      const buf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      await upsertAppDataFile(MANIFEST_FILE_NAME, buf, 'application/json');
      return manifest;
    },

    async readSnapshot(snapshotId) {
      const files = await listAppDataFiles(snapshotFileName(snapshotId));
      if (files.length === 0) {
        throw new Error(`云端未找到历史快照: ${snapshotId}`);
      }
      return await downloadFileById(files[0].id);
    },

    async writeSnapshot(snapshotId, gzBuf) {
      await upsertAppDataFile(snapshotFileName(snapshotId), gzBuf, 'application/gzip');
      return { snapshotId, bytes: gzBuf.length };
    },

    async pruneSnapshots(keepIds = []) {
      const keepNames = new Set(keepIds.map((id) => `${SNAPSHOT_PREFIX}${id}${SNAPSHOT_SUFFIX}`));
      const all = await listAppDataFiles('');
      let removed = 0;
      for (const f of all) {
        if (!f.name || !f.name.startsWith(SNAPSHOT_PREFIX) || !f.name.endsWith(SNAPSHOT_SUFFIX)) continue;
        if (keepNames.has(f.name)) continue;
        try {
          await deleteFileById(f.id);
          removed += 1;
        } catch {}
      }
      return removed;
    },

    async hasBlob(blobId) {
      const files = await listAppDataFiles(blobFileName(blobId));
      return files.length > 0;
    },

    async readBlob(blobId) {
      const files = await listAppDataFiles(blobFileName(blobId));
      if (files.length === 0) {
        throw new Error(`云端未找到插件压缩包: ${blobId}`);
      }
      return await downloadFileById(files[0].id);
    },

    async writeBlob(blobId, zipBuf) {
      await upsertAppDataFile(blobFileName(blobId), zipBuf, 'application/zip');
      return { blobId, bytes: zipBuf.length };
    },

    async pruneBlobs(keepBlobIds = []) {
      const keepNames = new Set(keepBlobIds.map((id) => `${BLOB_PREFIX}${id}${BLOB_SUFFIX}`));
      const all = await listAppDataFiles('');
      let removed = 0;
      for (const f of all) {
        if (!f.name || !f.name.startsWith(BLOB_PREFIX) || !f.name.endsWith(BLOB_SUFFIX)) continue;
        if (keepNames.has(f.name)) continue;
        try {
          await deleteFileById(f.id);
          removed += 1;
        } catch {}
      }
      return removed;
    },
  };
}

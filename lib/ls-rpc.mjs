/**
 * Local Antigravity Language Server RPC helper.
 * Normalizes bare host:port, http:// and https:// endpoints with loopback-only self-signed TLS tolerance
 * and per-endpoint protocol caching.
 */
import http from 'node:http';
import https from 'node:https';

const SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/';
export const LANGUAGE_SERVER_SERVICE_PREFIX = SERVICE_PREFIX;
export const CONVERSATION_SERVICE_PREFIX = '/product.v1.ConversationService/';
const lsProtocolCache = new Map();

function resolveRpcPath(method, options = {}) {
  const raw = String(method || '').trim();
  if (raw.startsWith('/')) {
    return raw;
  }
  const prefix = typeof options?.servicePrefix === 'string' && options.servicePrefix
    ? options.servicePrefix
    : SERVICE_PREFIX;
  return `${prefix}${raw}`;
}

export function clearLsProtocolCache() {
  lsProtocolCache.clear();
}

export function parseLsEndpoint(rawAddr) {
  const cleaned = String(rawAddr || '').trim().replace(/\/+$/, '');
  if (!cleaned) {
    throw Object.assign(new Error('Language Server 地址为空'), { code: 'ls_unavailable' });
  }

  let explicitProtocol = null;
  let toParse = cleaned;
  if (/^https:\/\//i.test(cleaned)) {
    explicitProtocol = 'https';
  } else if (/^http:\/\//i.test(cleaned)) {
    explicitProtocol = 'http';
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) {
    throw Object.assign(new Error(`不支持的 Language Server 协议: ${cleaned}`), { code: 'ls_unavailable' });
  } else {
    toParse = `http://${cleaned}`;
  }

  let parsed;
  try {
    parsed = new URL(toParse);
  } catch {
    throw Object.assign(new Error(`无效的 Language Server 地址: ${cleaned}`), { code: 'ls_unavailable' });
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host) {
    throw Object.assign(new Error(`无效的 Language Server 主机名: ${cleaned}`), { code: 'ls_unavailable' });
  }

  const port = parsed.port
    ? Number(parsed.port)
    : explicitProtocol === 'https'
      ? 443
      : 80;

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw Object.assign(new Error(`无效的 Language Server 端口: ${cleaned}`), { code: 'ls_unavailable' });
  }

  const lowerHost = host.toLowerCase();
  const isLoopback = lowerHost === '127.0.0.1' || lowerHost === 'localhost' || lowerHost === '::1';

  return {
    host,
    port,
    explicitProtocol,
    isLoopback,
    key: `${lowerHost}:${port}`,
  };
}

function buildLsRpcRequest(protocol, endpoint, csrfToken, method, payloadText, options) {
  const rpcPath = resolveRpcPath(method, options);
  const isProductApi = rpcPath.startsWith('/product.v1.');
  const connectHeader = isProductApi || Boolean(options.connectHeader);
  const mod = protocol === 'https' ? (options.httpsMod || https) : (options.httpMod || http);

  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payloadText, 'utf8'),
  };
  if (connectHeader) {
    headers['Connect-Protocol-Version'] = '1';
  }
  if (csrfToken) {
    headers['x-codeium-csrf-token'] = csrfToken;
    if (isProductApi) {
      headers['x-antigravity-csrf-token'] = csrfToken;
    }
  }

  return {
    mod,
    reqOptions: {
      hostname: endpoint.host,
      port: endpoint.port,
      path: rpcPath,
      method: 'POST',
      agent: false,
      ...(protocol === 'https' && endpoint.isLoopback ? { rejectUnauthorized: false } : {}),
      headers,
    },
  };
}

function sendRpcOnce(protocol, endpoint, csrfToken, method, payloadText, options) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 2000;
  const { mod, reqOptions } = buildLsRpcRequest(protocol, endpoint, csrfToken, method, payloadText, options);

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;
    let responseStatus = null;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const fail = (err, { nonRetryable = false } = {}) => {
      if (settled) return;
      settled = true;
      const outErr = err instanceof Error ? err : new Error(String(err || 'RPC 请求失败'));
      if (nonRetryable || responseStatus !== null) {
        outErr.nonRetryable = true;
        if (responseStatus !== null && typeof outErr.status !== 'number') {
          outErr.status = responseStatus;
        }
      }
      try { activeRes?.destroy(); } catch {}
      try { req.destroy(); } catch {}
      reject(outErr);
    };

    const req = mod.request(reqOptions, (res) => {
      activeRes = res;
      responseStatus = res.statusCode;
      const chunks = [];
      res.on('data', (chunk) => {
        if (!settled) chunks.push(chunk);
      });
      res.on('error', (err) => fail(err, { nonRetryable: true }));
      res.on('end', () => {
        if (settled) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errMsg = `RPC ${method} HTTP ${res.statusCode}`;
          try {
            const errObj = JSON.parse(raw);
            if (errObj?.message) errMsg = String(errObj.message);
          } catch {
            // Ignore non-JSON error body.
          }
          fail(Object.assign(new Error(errMsg), { status: res.statusCode, rawBody: raw.slice(0, 300) }), {
            nonRetryable: true,
          });
          return;
        }
        try {
          done(raw ? JSON.parse(raw) : {});
        } catch {
          fail(Object.assign(new Error(`RPC ${method} 返回无效 JSON`), { status: res.statusCode }), {
            nonRetryable: true,
          });
        }
      });
    });

    req.on('error', (err) => fail(err));
    req.setTimeout(timeoutMs, () => {
      fail(Object.assign(new Error(`RPC ${method} 请求超时`), { code: 'timeout' }));
    });
    req.end(payloadText);
  });
}

function sendRpcStreamOnce(protocol, endpoint, csrfToken, method, payloadText, options) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 8000;
  const { mod, reqOptions } = buildLsRpcRequest(protocol, endpoint, csrfToken, method, payloadText, options);
  const projector = options.createProjector();

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes = null;
    let responseStatus = null;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const fail = (err, { nonRetryable = false } = {}) => {
      if (settled) return;
      settled = true;
      const outErr = err instanceof Error ? err : new Error(String(err || 'RPC 流式请求失败'));
      if (nonRetryable || responseStatus !== null) {
        outErr.nonRetryable = true;
        if (responseStatus !== null && typeof outErr.status !== 'number') {
          outErr.status = responseStatus;
        }
      }
      try { activeRes?.destroy(); } catch {}
      try { req.destroy(); } catch {}
      reject(outErr);
    };

    const req = mod.request(reqOptions, (res) => {
      activeRes = res;
      responseStatus = res.statusCode;
      res.on('error', (err) => fail(err, { nonRetryable: true }));
      if (res.statusCode < 200 || res.statusCode >= 300) {
        fail(Object.assign(new Error(`RPC ${method} HTTP ${res.statusCode}`), { status: res.statusCode }), {
          nonRetryable: true,
        });
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (settled) return;
        try {
          projector.write(chunk);
        } catch (err) {
          fail(err, { nonRetryable: true });
        }
      });
      res.on('end', () => {
        if (settled) return;
        try {
          done(projector.finish());
        } catch (err) {
          fail(err, { nonRetryable: true });
        }
      });
    });

    req.on('error', (err) => fail(err));
    req.setTimeout(timeoutMs, () => {
      fail(Object.assign(new Error(`RPC ${method} 流式请求超时`), { code: 'timeout' }));
    });
    req.end(payloadText);
  });
}

async function executeWithProtocolFallback(rawAddr, csrfToken, method, bodyObj, options, sendFn, fallbackMsg) {
  const endpoint = parseLsEndpoint(rawAddr);
  const payloadText = JSON.stringify(bodyObj || {});
  const cachedProto = lsProtocolCache.get(endpoint.key);

  let order;
  if (endpoint.explicitProtocol) {
    order = [endpoint.explicitProtocol];
  } else if (cachedProto) {
    order = cachedProto === 'https' ? ['https', 'http'] : ['http', 'https'];
  } else {
    order = ['http', 'https'];
  }

  let lastErr = null;
  for (const protocol of order) {
    try {
      const data = await sendFn(protocol, endpoint, csrfToken, method, payloadText, options);
      lsProtocolCache.set(endpoint.key, protocol);
      if (lsProtocolCache.size > 16) {
        lsProtocolCache.delete(lsProtocolCache.keys().next().value);
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (err && (typeof err.status === 'number' || err.nonRetryable === true)) {
        throw err;
      }
    }
  }

  throw lastErr || new Error(fallbackMsg);
}

export async function callLocalLsRpc(rawAddr, csrfToken, method, bodyObj = {}, options = {}) {
  return executeWithProtocolFallback(
    rawAddr,
    csrfToken,
    method,
    bodyObj,
    options,
    sendRpcOnce,
    `Language Server RPC ${method} 调用失败`
  );
}

export async function callLocalLsRpcStream(rawAddr, csrfToken, method, bodyObj = {}, options = {}) {
  if (typeof options.createProjector !== 'function') {
    throw new Error('callLocalLsRpcStream 需要提供 createProjector 工厂函数');
  }
  return executeWithProtocolFallback(
    rawAddr,
    csrfToken,
    method,
    bodyObj,
    options,
    sendRpcStreamOnce,
    `Language Server RPC ${method} 流式调用失败`
  );
}

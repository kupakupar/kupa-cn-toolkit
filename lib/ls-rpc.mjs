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

function sendRpcOnce(protocol, endpoint, csrfToken, method, payloadText, options) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 2000;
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

  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        hostname: endpoint.host,
        port: endpoint.port,
        path: rpcPath,
        method: 'POST',
        agent: false,
        ...(protocol === 'https' && endpoint.isLoopback ? { rejectUnauthorized: false } : {}),
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            let errMsg = `RPC ${method} HTTP ${res.statusCode}`;
            try {
              const errObj = JSON.parse(raw);
              if (errObj?.message) errMsg = String(errObj.message);
            } catch {
              // Ignore non-JSON error body.
            }
            reject(Object.assign(new Error(errMsg), { status: res.statusCode, rawBody: raw.slice(0, 300) }));
            return;
          }
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch {
            reject(new Error(`RPC ${method} 返回无效 JSON`));
          }
        });
      }
    );

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`RPC ${method} 请求超时`), { code: 'timeout' }));
    });
    req.end(payloadText);
  });
}

export async function callLocalLsRpc(rawAddr, csrfToken, method, bodyObj = {}, options = {}) {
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
      const data = await sendRpcOnce(protocol, endpoint, csrfToken, method, payloadText, options);
      lsProtocolCache.set(endpoint.key, protocol);
      if (lsProtocolCache.size > 16) {
        lsProtocolCache.delete(lsProtocolCache.keys().next().value);
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (err && typeof err.status === 'number') {
        throw err;
      }
    }
  }

  throw lastErr || new Error(`Language Server RPC ${method} 调用失败`);
}

'use strict';

/**
 * Kupa CN Toolkit — Free Online Translation Engine & Panel Asset Loader.
 *
 * Uses zero internal Language Server inference RPCs.
 * Provides:
 *  - `requestGoogleTranslate` / `translateBatchToZhCN` (bounded concurrency, endpoint cooldown, LRU cache, in-flight dedup)
 *  - `readLogoDataUrl` / `readPanelAssets` (mtime+size cached panel asset readers)
 */

const fs = require('fs');
const path = require('path');
const { PLUGIN_ROOT } = require('./runtime-config.cjs');

const THOUGHT_CACHE_MAX = 600;
const THOUGHT_BATCH_CHAR_LIMIT = 3200;
const THOUGHT_TIMEOUT_MS = 8000;
const GOOGLE_ENDPOINT_COOLDOWN_MS = 90 * 1000;
const GOOGLE_BATCH_CONCURRENCY = 3;
const GOOGLE_GLOBAL_MAX_INFLIGHT = 4;
const TRANSLATE_ENDPOINTS = Object.freeze([
  'https://translate.googleapis.com/translate_a/single',
  'https://translate.google.com/translate_a/single',
]);

const thoughtTranslateCache = new Map();
const thoughtTranslateInFlight = new Map();
const googleEndpointFailedUntil = new Map();
let lastHealthyGoogleEndpoint = '';
let googleInFlightActive = 0;
const googleInFlightQueue = [];

async function withGoogleConcurrencySlot(fn) {
  if (googleInFlightActive >= GOOGLE_GLOBAL_MAX_INFLIGHT) {
    await new Promise((resolve) => googleInFlightQueue.push(resolve));
  }
  googleInFlightActive += 1;
  try {
    return await fn();
  } finally {
    googleInFlightActive = Math.max(0, googleInFlightActive - 1);
    const next = googleInFlightQueue.shift();
    if (next) next();
  }
}

function getOrderedGoogleEndpoints(now = Date.now()) {
  const healthy = [];
  const cooled = [];
  for (const ep of TRANSLATE_ENDPOINTS) {
    const until = googleEndpointFailedUntil.get(ep) || 0;
    if (until > now) {
      cooled.push({ ep, until });
    } else {
      if (until) googleEndpointFailedUntil.delete(ep);
      healthy.push(ep);
    }
  }
  if (lastHealthyGoogleEndpoint) {
    const idx = healthy.indexOf(lastHealthyGoogleEndpoint);
    if (idx > 0) {
      healthy.splice(idx, 1);
      healthy.unshift(lastHealthyGoogleEndpoint);
    }
  }
  cooled.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooled.map((x) => x.ep)];
}

function markGoogleEndpointFailed(ep, now = Date.now()) {
  if (!ep) return;
  googleEndpointFailedUntil.set(ep, now + GOOGLE_ENDPOINT_COOLDOWN_MS);
  if (lastHealthyGoogleEndpoint === ep) lastHealthyGoogleEndpoint = '';
}

function markGoogleEndpointHealthy(ep) {
  if (!ep) return;
  googleEndpointFailedUntil.delete(ep);
  lastHealthyGoogleEndpoint = ep;
}

function lruGet(cache, key) {
  if (!cache.has(key)) return null;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function lruSet(cache, key, val, maxSize) {
  if (!key || typeof val !== 'string') return;
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, val);
}

function clearThoughtTranslateCache() {
  thoughtTranslateCache.clear();
  thoughtTranslateInFlight.clear();
  googleEndpointFailedUntil.clear();
  lastHealthyGoogleEndpoint = '';
}

async function requestGoogleTranslate(queryText, { electron, fetchFn, timeoutMs = THOUGHT_TIMEOUT_MS } = {}) {
  const doFetch =
    typeof fetchFn === 'function'
      ? fetchFn
      : electron && electron.net && typeof electron.net.fetch === 'function'
        ? electron.net.fetch.bind(electron.net)
        : typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;
  if (!doFetch) {
    throw new Error('当前运行时不支持网络请求');
  }

  const body = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: 'zh-CN',
    dt: 't',
    q: queryText,
  }).toString();

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : THOUGHT_TIMEOUT_MS;

  return withGoogleConcurrencySlot(async () => {
    const endpoints = getOrderedGoogleEndpoints();
    const deadline = Date.now() + effectiveTimeout;
    let lastErr = null;
    for (let idx = 0; idx < endpoints.length; idx++) {
      const endpoint = endpoints[idx];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastErr = lastErr || new Error('翻译请求超时');
        break;
      }
      const hasNext = idx < endpoints.length - 1;
      const attemptTimeout = hasNext
        ? Math.max(1, Math.min(remaining, Math.ceil(remaining * 0.65)))
        : remaining;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), attemptTimeout) : null;
      try {
        const res = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          },
          body,
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!res || !res.ok) {
          throw new Error(`HTTP ${res ? res.status : 'error'}`);
        }
        const data = await res.json();
        const translated = Array.isArray(data?.[0])
          ? data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('')
          : '';
        if (!translated && String(queryText || '').trim()) {
          throw new Error('空翻译响应');
        }
        markGoogleEndpointHealthy(endpoint);
        return translated;
      } catch (err) {
        lastErr = err;
        markGoogleEndpointFailed(endpoint);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastErr || new Error('翻译请求失败');
  });
}

function splitBatchTranslation(joined, count) {
  const regex = /\s*\[\[\s*KDP_(\d+)\s*\]\]\s*/g;
  const parts = [];
  let lastEnd = 0;
  let expectedIdx = 1;
  let m;
  while ((m = regex.exec(joined)) !== null) {
    const idx = Number(m[1]);
    if (idx !== expectedIdx) return null;
    parts.push(joined.slice(lastEnd, m.index).trim());
    lastEnd = m.index + m[0].length;
    expectedIdx++;
  }
  parts.push(joined.slice(lastEnd).trim());
  if (parts.length !== count || expectedIdx !== count) return null;
  return parts;
}

async function translateBatchChunk(chunk, opts = {}) {
  if (chunk.length === 1) {
    const single = await requestGoogleTranslate(chunk[0], opts);
    return [single.trim()];
  }
  const combined = chunk.map((text, idx) => (idx === 0 ? text : `\n\n[[KDP_${idx}]]\n\n${text}`)).join('');
  const joined = await requestGoogleTranslate(combined, opts);
  const split = splitBatchTranslation(joined, chunk.length);
  if (split) return split;

  // 若偶发分隔符缺失，对该批内部以小并发逐条兜底确保 100% 不串段
  const out = new Array(chunk.length);
  const concurrency = 3;
  let cursor = 0;
  async function worker() {
    while (cursor < chunk.length) {
      const i = cursor++;
      const res = await requestGoogleTranslate(chunk[i], opts);
      out[i] = res.trim();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunk.length) }, () => worker()));
  return out;
}

async function translateBatchToZhCN(texts, opts = {}) {
  if (!Array.isArray(texts)) {
    throw new Error('无效的翻译入参');
  }
  const items = texts.slice(0, 200).map((t) => String(t ?? '').trim().slice(0, 4000));
  let totalChars = 0;
  for (const s of items) totalChars += s.length;
  if (totalChars > 80000) {
    throw new Error('翻译文本总长超出限制');
  }

  let cachedCount = 0;
  const needFetch = [];
  const waitPromises = [];
  const seenMissing = new Set();

  for (const text of items) {
    if (!text) continue;
    const hit = lruGet(thoughtTranslateCache, text);
    if (hit !== null) {
      cachedCount++;
      continue;
    }
    if (seenMissing.has(text)) continue;
    seenMissing.add(text);
    const inFlight = thoughtTranslateInFlight.get(text);
    if (inFlight) {
      waitPromises.push(inFlight);
    } else {
      needFetch.push(text);
    }
  }

  let fetchedCount = 0;
  if (needFetch.length > 0) {
    const batches = [];
    let cur = [];
    let curChars = 0;
    for (const s of needFetch) {
      const sepCost = cur.length > 0 ? 16 : 0;
      if (cur.length > 0 && curChars + sepCost + s.length > THOUGHT_BATCH_CHAR_LIMIT) {
        batches.push(cur);
        cur = [s];
        curChars = s.length;
      } else {
        cur.push(s);
        curChars += sepCost + s.length;
      }
    }
    if (cur.length > 0) batches.push(cur);

    const deferred = new Map();
    for (const s of needFetch) {
      let resolveFn;
      let rejectFn;
      const p = new Promise((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
      });
      p.catch(() => {});
      thoughtTranslateInFlight.set(s, p);
      deferred.set(s, { resolveFn, rejectFn });
    }

    try {
      let bCursor = 0;
      let batchFailed = false;
      const workerCount = Math.min(GOOGLE_BATCH_CONCURRENCY, batches.length);
      async function googleBatchWorker() {
        while (!batchFailed && bCursor < batches.length) {
          const batch = batches[bCursor++];
          try {
            const translatedList = await translateBatchChunk(batch, opts);
            for (let i = 0; i < batch.length; i++) {
              const src = batch[i];
              const dst = translatedList[i] ?? src;
              lruSet(thoughtTranslateCache, src, dst, THOUGHT_CACHE_MAX);
              fetchedCount++;
              deferred.get(src)?.resolveFn(dst);
            }
          } catch (err) {
            batchFailed = true;
            throw err;
          }
        }
      }
      await Promise.all(Array.from({ length: workerCount }, () => googleBatchWorker()));
    } catch (err) {
      for (const s of needFetch) {
        deferred.get(s)?.rejectFn(err);
      }
      throw err;
    } finally {
      for (const s of needFetch) {
        thoughtTranslateInFlight.delete(s);
      }
    }
  }

  if (waitPromises.length > 0) {
    await Promise.all(waitPromises);
  }

  const translations = items.map((s) => (s ? lruGet(thoughtTranslateCache, s) ?? s : ''));
  return { translations, cachedCount, fetchedCount, engine: 'google', modelLabel: '免费在线翻译' };
}

const logoDataUrlCache = new Map();
const panelAssetsCache = new Map();

function getFileStatSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch (_e) {
    return '';
  }
}

function readLogoDataUrl(pluginRoot = PLUGIN_ROOT) {
  try {
    const logoPath = path.join(pluginRoot, 'assets', 'logo.svg');
    const sig = getFileStatSig(logoPath);
    if (!sig) {
      logoDataUrlCache.delete(logoPath);
      return '';
    }
    const cached = logoDataUrlCache.get(logoPath);
    if (cached && cached.sig === sig) {
      return cached.value;
    }
    const svgText = fs.readFileSync(logoPath, 'utf8');
    const pngMatch = svgText.match(/href="(data:image\/png;base64,[^"]+)"/i);
    const value =
      pngMatch && pngMatch[1]
        ? pngMatch[1]
        : `data:image/svg+xml;base64,${Buffer.from(svgText, 'utf8').toString('base64')}`;
    if (logoDataUrlCache.size >= 16) {
      const oldest = logoDataUrlCache.keys().next().value;
      if (oldest !== undefined) logoDataUrlCache.delete(oldest);
    }
    logoDataUrlCache.set(logoPath, { sig, value });
    return value;
  } catch (_e) {
    return '';
  }
}

function readPanelAssets(pluginRoot = PLUGIN_ROOT) {
  const panelDir = path.join(pluginRoot, 'sidecars', 'prompt_panel');
  const htmlPath = path.join(panelDir, 'index.html');
  const cssPath = path.join(panelDir, 'styles.css');
  const logoPath = path.join(pluginRoot, 'assets', 'logo.svg');
  const htmlSig = getFileStatSig(htmlPath);
  const cssSig = getFileStatSig(cssPath);
  const logoSig = getFileStatSig(logoPath);
  const cacheKey = `${panelDir}|${logoPath}`;
  const cached = panelAssetsCache.get(cacheKey);
  if (cached && htmlSig && cssSig && cached.htmlSig === htmlSig && cached.cssSig === cssSig && cached.logoSig === logoSig) {
    return { ...cached.value };
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const rawBody = bodyMatch ? bodyMatch[1] : html;
  const bodyHtml = rawBody.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').trim();
  const value = { bodyHtml, css, logoDataUrl: readLogoDataUrl(pluginRoot) };
  if (htmlSig && cssSig) {
    if (panelAssetsCache.size >= 16) {
      const oldest = panelAssetsCache.keys().next().value;
      if (oldest !== undefined) panelAssetsCache.delete(oldest);
    }
    panelAssetsCache.set(cacheKey, { htmlSig, cssSig, logoSig, value });
  }
  return { ...value };
}

module.exports = {
  TRANSLATE_ENDPOINTS,
  requestGoogleTranslate,
  translateBatchToZhCN,
  clearThoughtTranslateCache,
  readLogoDataUrl,
  readPanelAssets,
};

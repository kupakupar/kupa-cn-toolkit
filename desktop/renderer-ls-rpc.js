/**
 * Kupa CN Toolkit — Renderer Same-Origin Language Server RPC & Read-Only Traffic Observer.
 *
 * - Strictly read-only, zero-mutation WebSocket/fetch observer capturing loopback CSRF token & active model.
 * - Supports Connect-JSON and gRPC-Web JSON framing against loopback-only origins.
 * - Provides model catalog fetching, speed-first model ranking, prompt formatting, and batch planning.
 * - Exposes `window.__kupaRendererLsRpc` with symmetric `destroy()` restoring patched prototypes.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined') return;
    if (window.__kupaRendererLsRpcInstalled && window.__kupaRendererLsRpc) return;
    window.__kupaRendererLsRpcInstalled = true;

    const WS_ENDPOINT_RE = /\/connect-websocket(?:\?|$)/i;
    const LS_ANY_HTTP_RE = /\/exa\.language_server_pb\.LanguageServerService\/([A-Za-z0-9_]+)(?:\?|$)/i;
    const TRUSTED_LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

    const BUILTIN_FAST_TRANSLATE_MODELS = [
      { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH', label: 'Gemini 2.5 Flash (极速)' },
      { model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', label: 'Gemini 2.5 Flash Lite (超极速)' },
    ];

    const lsRpcEnv = {
      origin: '',
      csrfToken: '',
      tokensByOrigin: new Map(),
      useGrpcWeb: false,
      lastModel: '',
      origFetch: null,
      modelCatalog: null,
      catalogFetchedAt: 0,
      catalogPending: null,
    };

    let origWsSendRef = null;
    let observedWsSendRef = null;
    let origFetchRawRef = null;
    let observedFetchRef = null;

    function extractHeaderCI(headers, targetName) {
      if (!headers) return '';
      const lower = targetName.toLowerCase();
      try {
        if (typeof headers.get === 'function') {
          return String(headers.get(targetName) || headers.get(lower) || '').trim();
        }
        if (Array.isArray(headers)) {
          for (const pair of headers) {
            if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === lower) {
              return String(pair[1] || '').trim();
            }
          }
          return '';
        }
        if (typeof headers === 'object') {
          for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === lower) return String(headers[k] || '').trim();
          }
        }
      } catch (_e) {}
      return '';
    }

    function isTrustedLoopbackOrigin(origin) {
      return typeof origin === 'string' && TRUSTED_LOOPBACK_ORIGIN_RE.test(origin.trim());
    }

    function getHostLoopbackOrigin() {
      try {
        const locOrigin =
          typeof location !== 'undefined' && location.origin && location.origin !== 'null'
            ? location.origin
            : '';
        if (isTrustedLoopbackOrigin(locOrigin)) return locOrigin;
      } catch (_e) {}
      return '';
    }

    function bindCsrfTokenToOrigin(origin, token) {
      const tk = String(token || '').trim();
      const orig = String(origin || '').trim();
      if (!tk || !isTrustedLoopbackOrigin(orig)) return;
      lsRpcEnv.tokensByOrigin.set(orig, tk);
      if (!lsRpcEnv.origin || lsRpcEnv.origin === orig) {
        lsRpcEnv.csrfToken = tk;
      }
    }

    function resolveRendererCsrfToken(targetOrigin = '') {
      const desiredOrigin = String(targetOrigin || lsRpcEnv.origin || getHostLoopbackOrigin() || '').trim();
      if (desiredOrigin) {
        if (!isTrustedLoopbackOrigin(desiredOrigin)) return '';
        const bound = lsRpcEnv.tokensByOrigin.get(desiredOrigin);
        if (bound) return bound;
        const hostOrigin = getHostLoopbackOrigin();
        if (hostOrigin && desiredOrigin !== hostOrigin) {
          return '';
        }
      }
      if (lsRpcEnv.csrfToken && (!desiredOrigin || !lsRpcEnv.origin || lsRpcEnv.origin === desiredOrigin)) {
        return lsRpcEnv.csrfToken;
      }
      try {
        const cfgToken = typeof window !== 'undefined' ? window.__APP_CONFIG__?.csrfToken : '';
        if (typeof cfgToken === 'string' && cfgToken.trim()) {
          const hostOrigin = getHostLoopbackOrigin();
          if (hostOrigin) bindCsrfTokenToOrigin(hostOrigin, cfgToken);
          else lsRpcEnv.csrfToken = cfgToken.trim();
          return cfgToken.trim();
        }
      } catch (_e) {}
      try {
        const ls = typeof window !== 'undefined' ? window.localStorage : null;
        const stored = ls && typeof ls.getItem === 'function' ? ls.getItem('agy_session_csrf_token') : '';
        if (typeof stored === 'string' && stored.trim()) {
          const hostOrigin = getHostLoopbackOrigin();
          if (hostOrigin) bindCsrfTokenToOrigin(hostOrigin, stored);
          else lsRpcEnv.csrfToken = stored.trim();
          return stored.trim();
        }
      } catch (_e) {}
      return '';
    }

    function captureLsRpcMeta(rawUrl, input, init) {
      try {
        let parsedOrigin = '';
        if (rawUrl) {
          const base = getHostLoopbackOrigin() || undefined;
          const u = new URL(rawUrl, base);
          if (!isTrustedLoopbackOrigin(u.origin)) {
            return;
          }
          parsedOrigin = u.origin;
        }
        const hdrSources = [init && init.headers, input && typeof input === 'object' ? input.headers : null];
        let capturedCsrf = '';
        for (const hs of hdrSources) {
          if (!hs) continue;
          const csrf = extractHeaderCI(hs, 'x-codeium-csrf-token');
          if (csrf) capturedCsrf = csrf;
          const ct = extractHeaderCI(hs, 'content-type').toLowerCase();
          if (ct.includes('grpc-web')) lsRpcEnv.useGrpcWeb = true;
        }
        const hostOrigin = getHostLoopbackOrigin();
        if (parsedOrigin && (capturedCsrf || (hostOrigin && parsedOrigin === hostOrigin))) {
          lsRpcEnv.origin = parsedOrigin;
          if (capturedCsrf) {
            bindCsrfTokenToOrigin(parsedOrigin, capturedCsrf);
          }
        }
        if (init && typeof init.body === 'string' && init.body.includes('requestedModel')) {
          const parsed = JSON.parse(init.body);
          const m =
            parsed?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
            parsed?.request?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
            '';
          if (typeof m === 'string' && m.trim()) lsRpcEnv.lastModel = m.trim();
        }
      } catch (_e) {}
    }

    function installLsRpcObserver() {
      if (window.__kupadeskLsObserverInstalled) return;
      window.__kupadeskLsObserverInstalled = true;

      if (typeof WebSocket === 'function' && WebSocket.prototype && typeof WebSocket.prototype.send === 'function') {
        const origWsSend = WebSocket.prototype.send;
        origWsSendRef = origWsSend;
        const observedKupaWsSend = function observedKupaWsSend(data) {
          try {
            const wsUrl = String(this && this.url ? this.url : '');
            if (
              typeof data === 'string' &&
              WS_ENDPOINT_RE.test(wsUrl) &&
              (data.includes('x-codeium-csrf-token') || data.includes('requestedModel'))
            ) {
              const parsed = JSON.parse(data);
              if (parsed && typeof parsed === 'object') {
                if (!lsRpcEnv.csrfToken && parsed.headers && typeof parsed.headers === 'object') {
                  const rawTk = parsed.headers['x-codeium-csrf-token'] ?? parsed.headers['X-Codeium-Csrf-Token'];
                  const tk = Array.isArray(rawTk) ? rawTk[0] : rawTk;
                  if (typeof tk === 'string' && tk.trim()) {
                    lsRpcEnv.csrfToken = tk.trim();
                  }
                }
                const wsModel =
                  parsed.payload?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
                  parsed.payload?.request?.cascadeConfig?.plannerConfig?.requestedModel?.model ||
                  '';
                if (typeof wsModel === 'string' && wsModel.trim()) {
                  lsRpcEnv.lastModel = wsModel.trim();
                }
              }
            }
          } catch (_e) {}
          return origWsSend.call(this, data);
        };
        observedWsSendRef = observedKupaWsSend;
        WebSocket.prototype.send = observedKupaWsSend;
      }

      const fetchTarget =
        typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
          ? globalThis.fetch
          : typeof window.fetch === 'function'
          ? window.fetch
          : null;
      if (fetchTarget) {
        origFetchRawRef = fetchTarget;
        const origFetch = fetchTarget.bind(typeof globalThis !== 'undefined' ? globalThis : window);
        lsRpcEnv.origFetch = origFetch;
        const observedKupaFetch = function observedKupaFetch(input, init) {
          try {
            const rawUrl =
              typeof input === 'string'
                ? input
                : input && typeof input === 'object' && typeof input.url === 'string'
                ? input.url
                : '';
            if (rawUrl && LS_ANY_HTTP_RE.test(rawUrl)) {
              captureLsRpcMeta(rawUrl, input, init);
            }
          } catch (_e) {}
          return origFetch(input, init);
        };
        observedFetchRef = observedKupaFetch;
        window.fetch = observedKupaFetch;
        if (typeof globalThis !== 'undefined') {
          globalThis.fetch = observedKupaFetch;
        }
      }
    }

    function encodeGrpcWebJsonFrame(bodyObj) {
      const encoded = new TextEncoder().encode(JSON.stringify(bodyObj || {}));
      const out = new Uint8Array(5 + encoded.byteLength);
      const view = new DataView(out.buffer);
      view.setUint8(0, 0);
      view.setUint32(1, encoded.byteLength, false);
      out.set(encoded, 5);
      return out;
    }

    function decodeGrpcWebJsonResponse(arrayBuffer) {
      const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer || 0);
      const decoder = new TextDecoder('utf-8');
      let offset = 0;
      let dataObj = null;
      let grpcStatus = 0;
      let grpcMessage = '';

      while (offset + 5 <= bytes.byteLength) {
        const flags = bytes[offset];
        const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 5);
        const len = view.getUint32(1, false);
        offset += 5;
        if (offset + len > bytes.byteLength) break;
        const frameText = decoder.decode(bytes.subarray(offset, offset + len));
        offset += len;
        if ((flags & 0x80) !== 0) {
          for (const line of frameText.split(/\r?\n/)) {
            const colon = line.indexOf(':');
            if (colon <= 0) continue;
            const k = line.slice(0, colon).trim().toLowerCase();
            const v = line.slice(colon + 1).trim();
            if (k === 'grpc-status') grpcStatus = Number(v) || 0;
            else if (k === 'grpc-message') {
              try {
                grpcMessage = decodeURIComponent(v);
              } catch (_e) {
                grpcMessage = v;
              }
            }
          }
        } else if (flags === 0) {
          if (frameText.trim()) dataObj = JSON.parse(frameText);
        }
      }
      if (grpcStatus !== 0) {
        throw Object.assign(new Error(grpcMessage || `gRPC 错误 (${grpcStatus})`), {
          status: grpcStatus === 3 ? 400 : grpcStatus === 5 ? 404 : 500,
          grpcStatus,
        });
      }
      return dataObj || {};
    }

    async function sendSameOriginLsFormat(url, method, payloadObj, asGrpcWeb, { signal = null } = {}) {
      let targetOrigin = '';
      try {
        targetOrigin = new URL(url).origin;
      } catch (_e) {
        throw new Error('无效的语言服务地址');
      }
      if (!isTrustedLoopbackOrigin(targetOrigin)) {
        throw new Error('拒绝向非本机回环服务发送会话凭证');
      }
      if (signal && signal.aborted) {
        throw Object.assign(new Error('已取消翻译'), { name: 'AbortError', aborted: true });
      }
      const headers = {
        'Content-Type': asGrpcWeb ? 'application/grpc-web+json' : 'application/json',
      };
      if (asGrpcWeb) {
        headers['X-Grpc-Web'] = '1';
        headers['X-User-Agent'] = 'CONNECT_ES_USER_AGENT';
      } else {
        headers['Connect-Protocol-Version'] = '1';
      }
      const csrf = resolveRendererCsrfToken(targetOrigin);
      if (csrf) {
        headers['x-codeium-csrf-token'] = csrf;
      }
      const body = asGrpcWeb ? encodeGrpcWebJsonFrame(payloadObj || {}) : JSON.stringify(payloadObj || {});
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const onExternalAbort = () => {
        try {
          controller?.abort();
        } catch (_e) {}
      };
      if (signal && controller) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = controller ? setTimeout(() => controller.abort(), 45000) : null;
      try {
        const res = await lsRpcEnv.origFetch(url, {
          method: 'POST',
          headers,
          body,
          ...(controller ? { signal: controller.signal } : {}),
        });
        const ct = String(
          res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : ''
        ).toLowerCase();
        if (!res.ok) {
          let errMsg = `RPC ${method} HTTP ${res.status}`;
          try {
            const txt = await res.text();
            const j = JSON.parse(txt);
            if (j?.message) errMsg = String(j.message);
          } catch (_e) {}
          if (res.status === 401 || res.status === 403) {
            errMsg = `会话鉴权失败 (HTTP ${res.status})，请先发一条消息或刷新重试`;
          }
          throw Object.assign(new Error(errMsg), { status: res.status });
        }
        if (asGrpcWeb || ct.includes('grpc-web')) {
          const buf = await res.arrayBuffer();
          return decodeGrpcWebJsonResponse(buf);
        }
        const txt = await res.text();
        return txt ? JSON.parse(txt) : {};
      } finally {
        if (timer) clearTimeout(timer);
        if (signal && controller) {
          signal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    async function callSameOriginLsRpc(method, payloadObj, { signal = null } = {}) {
      if (typeof lsRpcEnv.origFetch !== 'function') {
        throw new Error('同源 RPC 通道未就绪');
      }
      const candidateBase =
        (lsRpcEnv.origin && isTrustedLoopbackOrigin(lsRpcEnv.origin) ? lsRpcEnv.origin : '') ||
        getHostLoopbackOrigin();
      if (!candidateBase) {
        throw new Error('等待会话就绪，请先操作一下页面后点击重试');
      }
      const url = `${candidateBase}/exa.language_server_pb.LanguageServerService/${method}`;
      try {
        return await sendSameOriginLsFormat(url, method, payloadObj, false, { signal });
      } catch (err) {
        if (err && (err.aborted || err.name === 'AbortError')) throw err;
        if (err && (err.status === 415 || err.status === 400 || err.status === 404)) {
          return await sendSameOriginLsFormat(url, method, payloadObj, true, { signal });
        }
        throw err;
      }
    }

    function normalizeRendererModelCatalog(configs) {
      if (!Array.isArray(configs)) return [];
      const out = [];
      const seen = new Set();
      for (const cfg of configs) {
        if (!cfg || typeof cfg !== 'object') continue;
        const model = String(cfg.modelOrAlias?.model || '').trim();
        if (!model || seen.has(model)) continue;
        seen.add(model);
        const label = String(cfg.label || cfg.modelId || model).trim() || model;
        out.push({ model, label });
      }
      return out;
    }

    function rankRendererAccountModels(configs) {
      const list = normalizeRendererModelCatalog(configs).filter((item) => {
        const hay = `${item.model} ${item.label}`;
        return !/image|audio|tts|embed|video/i.test(item.model) && !/orchestrator/i.test(hay);
      });
      const score = (item) => {
        const hay = `${item.model} ${item.label}`;
        const isThinking = /thinking/i.test(hay);
        const isFlash = /flash/i.test(hay);
        const isLite = /haiku|mini|lite/i.test(hay);
        const isLow = /\blow\b|\bminimal\b/i.test(item.label) || !/\b(medium|high|xhigh)\b/i.test(item.label);
        const isMed = /\bmedium\b/i.test(item.label);
        if (!isThinking && isFlash) return isLow ? 8 : isMed ? 10 : 12;
        if (!isThinking && isLite) return isLow ? 14 : 16;
        if (/gpt-oss/i.test(hay)) return 18;
        if (!isThinking && /claude/i.test(hay)) return isLow ? 20 : 22;
        if (!isThinking) return isLow ? 26 : 30;
        if (isFlash) return 40;
        return 50;
      };
      return list
        .map((item, idx) => ({ item, sc: score(item), idx }))
        .sort((a, b) => a.sc - b.sc || a.idx - b.idx)
        .map((x) => x.item);
    }

    function pickPreferredRendererModel(configs, { strategy = 'fast', modelId = 'auto', currentModel = '' } = {}) {
      const list = normalizeRendererModelCatalog(configs);
      const cur = String(currentModel || '').trim();
      const wanted = String(modelId || '').trim();
      if (wanted && /^MODEL_[A-Z0-9_]{2,80}$/.test(wanted)) {
        const hitBuiltin = BUILTIN_FAST_TRANSLATE_MODELS.find((x) => x.model === wanted);
        const hitAcct = list.find((x) => x.model === wanted);
        return { model: wanted, label: hitBuiltin?.label || hitAcct?.label || wanted };
      }
      if (wanted === 'current' || (!wanted && strategy === 'current')) {
        if (cur) return list.find((x) => x.model === cur) || { model: cur, label: cur };
      }
      return { ...BUILTIN_FAST_TRANSLATE_MODELS[0] };
    }

    function buildRendererModelPrompt(joinedText, count) {
      const sepRule = count > 1 ? '；原样独立成行保留[[KDP_n]]分段标记' : '';
      return `将以下AI思考过程逐段意译为自然流畅的简体中文。哪怕是极短的英文标题或短语也必须译为中文，禁止漏译或照抄英文句子；仅输出译文，禁止解释或代码块外壳；原样保留__KDC0__等占位符、代码标识符、路径与专有名词${sepRule}：\n${joinedText}`;
    }

    function splitRendererBatchTranslation(joined, count) {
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

    function parseRendererModelResponse(raw, expectedCount) {
      let cleaned = String(raw ?? '').trim();
      const fenceMatch = cleaned.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
      if (fenceMatch) cleaned = fenceMatch[1].trim();
      if (!cleaned) return null;
      if (expectedCount <= 1) return [cleaned];
      return splitRendererBatchTranslation(cleaned, expectedCount);
    }

    async function getRendererModelCatalog() {
      const age = Date.now() - lsRpcEnv.catalogFetchedAt;
      if (
        lsRpcEnv.catalogFetchedAt > 0 &&
        age < 300000 &&
        Array.isArray(lsRpcEnv.modelCatalog) &&
        lsRpcEnv.modelCatalog.length > 0
      ) {
        return lsRpcEnv.modelCatalog;
      }
      if (lsRpcEnv.catalogPending) return lsRpcEnv.catalogPending;
      lsRpcEnv.catalogPending = callSameOriginLsRpc('GetUserStatus', {})
        .then((res) => {
          const configs =
            res?.userStatus?.cascadeModelConfigData?.clientModelConfigs ||
            res?.cascadeModelConfigData?.clientModelConfigs ||
            [];
          if (Array.isArray(configs) && configs.length > 0) {
            lsRpcEnv.modelCatalog = configs;
            lsRpcEnv.catalogFetchedAt = Date.now();
          } else {
            lsRpcEnv.catalogFetchedAt = 0;
          }
          return lsRpcEnv.modelCatalog || [];
        })
        .catch(() => {
          lsRpcEnv.catalogFetchedAt = 0;
          return lsRpcEnv.modelCatalog || [];
        })
        .finally(() => {
          lsRpcEnv.catalogPending = null;
        });
      return lsRpcEnv.catalogPending;
    }

    function planRendererProgressiveBatches(clean) {
      if (!clean.length) return [];
      if (clean.length === 1) return [[clean[0]]];
      const batches = [[clean[0]], [clean[1]]];
      let cur = [];
      let curChars = 0;
      for (let i = 2; i < clean.length; i++) {
        const s = clean[i];
        const sepCost = cur.length > 0 ? 16 : 0;
        if (cur.length > 0 && (cur.length >= 2 || curChars + sepCost + s.length > 750)) {
          batches.push(cur);
          cur = [s];
          curChars = s.length;
        } else {
          cur.push(s);
          curChars += sepCost + s.length;
        }
      }
      if (cur.length > 0) batches.push(cur);
      return batches;
    }

    async function listRendererTranslationModels() {
      let configs = Array.isArray(lsRpcEnv.modelCatalog) ? lsRpcEnv.modelCatalog : [];
      if (!configs.length && resolveRendererCsrfToken() && typeof lsRpcEnv.origFetch === 'function') {
        try {
          configs = await getRendererModelCatalog();
        } catch (_e) {}
      }
      const out = [];
      const seen = new Set();
      for (const b of BUILTIN_FAST_TRANSLATE_MODELS) {
        seen.add(b.model);
        out.push({ id: b.model, label: b.label, group: 'fast' });
      }
      for (const a of rankRendererAccountModels(configs)) {
        if (seen.has(a.model)) continue;
        seen.add(a.model);
        out.push({ id: a.model, label: a.label, group: 'account' });
      }
      if (out.length === BUILTIN_FAST_TRANSLATE_MODELS.length) {
        try {
          const invoke = window.__kupadeskDesktopBridge?.invoke;
          if (typeof invoke === 'function') {
            const bridgeRes = await invoke('thought.listModels', {});
            const res = bridgeRes && bridgeRes.ok ? bridgeRes.data : bridgeRes;
            if (Array.isArray(res?.models)) {
              for (const m of res.models) {
                if (m?.id && !seen.has(m.id)) {
                  seen.add(m.id);
                  out.push(m);
                }
              }
            }
          }
        } catch (_e) {}
      }
      return out;
    }

    function splitLongThoughtText(text, maxLen = 3600) {
      const s = String(text || '').trim();
      if (s.length <= maxLen) return [s];
      const chunks = [];
      let pos = 0;
      while (pos < s.length) {
        if (s.length - pos <= maxLen) {
          chunks.push(s.slice(pos));
          break;
        }
        const slice = s.slice(pos, pos + maxLen);
        let cut = Math.max(
          slice.lastIndexOf('\n'),
          slice.lastIndexOf('。'),
          slice.lastIndexOf('. '),
          slice.lastIndexOf('! '),
          slice.lastIndexOf('? ')
        );
        if (cut < Math.floor(maxLen * 0.45)) {
          const sp = slice.lastIndexOf(' ');
          cut = sp >= Math.floor(maxLen * 0.5) ? sp : maxLen;
        } else if (slice[cut] === '.' || slice[cut] === '!' || slice[cut] === '?' || slice[cut] === '。') {
          cut += 1;
        }
        const piece = s.slice(pos, pos + cut).trim();
        if (piece) chunks.push(piece);
        pos += Math.max(1, cut);
        while (pos < s.length && /\s/.test(s[pos])) pos++;
      }
      return chunks.length ? chunks : [s];
    }

    function destroy() {
      try {
        if (observedWsSendRef && typeof WebSocket === 'function' && WebSocket.prototype?.send === observedWsSendRef) {
          WebSocket.prototype.send = origWsSendRef;
        }
      } catch (_e) {}
      try {
        if (observedFetchRef && window.fetch === observedFetchRef) {
          window.fetch = origFetchRawRef;
        }
        if (observedFetchRef && typeof globalThis !== 'undefined' && globalThis.fetch === observedFetchRef) {
          globalThis.fetch = origFetchRawRef;
        }
      } catch (_e) {}
      window.__kupadeskLsObserverInstalled = false;
      window.__kupaRendererLsRpcInstalled = false;
      delete window.__kupaRendererLsRpc;
    }

    installLsRpcObserver();

    window.__kupaRendererLsRpc = Object.freeze({
      env: lsRpcEnv,
      BUILTIN_FAST_TRANSLATE_MODELS,
      isTrustedLoopbackOrigin,
      getHostLoopbackOrigin,
      getTargetOrigin: () =>
        (lsRpcEnv.origin && isTrustedLoopbackOrigin(lsRpcEnv.origin) ? lsRpcEnv.origin : '') ||
        getHostLoopbackOrigin(),
      resolveCsrfToken: resolveRendererCsrfToken,
      callSameOriginLsRpc,
      normalizeModelCatalog: normalizeRendererModelCatalog,
      getModelCatalog: getRendererModelCatalog,
      rankAccountModels: rankRendererAccountModels,
      pickPreferredModel: pickPreferredRendererModel,
      buildModelPrompt: buildRendererModelPrompt,
      parseModelResponse: parseRendererModelResponse,
      planProgressiveBatches: planRendererProgressiveBatches,
      listTranslationModels: listRendererTranslationModels,
      splitLongThoughtText,
      destroy,
    });
  } catch (_e) {}
})();

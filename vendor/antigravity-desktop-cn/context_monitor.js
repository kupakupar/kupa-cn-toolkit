'use strict';

function createContextMonitorService(getLsEndpointFn) {
    const http = require('http');
    const https = require('https');

    const RPC_SERVICE = '/exa.language_server_pb.LanguageServerService/';
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const SETTLED_STATUS_RE = /IDLE|WAITING_FOR_USER|DONE|COMPLETED|CANCELLED|CANCELED|STOPPED|FAILED|ERROR/i;
    const RUNNING_STATUS_RE = /RUNNING|BUSY|IN_PROGRESS/i;

    const portProtocols = new Map();
    const sessionCache = new Map();
    const inflightRequests = new Map();
    let summariesCache = { endpointKey: '', at: 0, data: null, pending: null };
    let modelCatalogCache = { endpointKey: '', map: new Map(), fetchedAt: 0, pending: null };

    // -------------------------------------------------------------------------
    // 1. 轻量级流式 JSON 白名单投影器（避免长对话大包占用内存）
    // -------------------------------------------------------------------------

    // 优先复用共享流式白名单 JSON 投影器（lib/stream-json-projector.cjs），在旧 app.asar 独立环境中安全回退
    let sharedProjector = null;
    try {
        sharedProjector = require('../../lib/stream-json-projector.cjs');
        if (!sharedProjector || typeof sharedProjector.createStreamJsonProjector !== 'function') {
            sharedProjector = null;
        }
    } catch (_e) {
        sharedProjector = null;
    }

    const SCALAR = sharedProjector ? sharedProjector.SCALAR : 'scalar';
    const DURATION = sharedProjector ? sharedProjector.DURATION : Symbol('duration');
    const DURATION_OBJECT_SCHEMA = { seconds: SCALAR, nanos: SCALAR };
    const DROP = Symbol('drop');
    const SUMMARY_ENTRY = sharedProjector ? sharedProjector.SUMMARY_ENTRY : Symbol('summaryEntry');

    // buildContextBreakdown 仅消费顶层分组的 type 与 numTokens；移除未使用的 2 层嵌套 children/name/source，
    // 防止 200+ 轮长对话投影体积线性膨胀击穿 STREAM_MAX_BYTES (4MB) 上限
    const TOP_LEVEL_TOKEN_GROUP_SCHEMA = {
        type: SCALAR,
        numTokens: SCALAR,
    };

    const SUMMARY_SCHEMA = {
        stepCount: SCALAR,
        lastModifiedTime: SCALAR,
        status: SCALAR,
        lastUserInputStepIndex: SCALAR,
    };
    const GENERATOR_SCHEMA = {
        chatModel: {
            model: SCALAR,
            modelDisplayName: SCALAR,
            responseModel: SCALAR,
            timeToFirstToken: DURATION,
            streamingDuration: DURATION,
            usage: {
                apiProvider: SCALAR,
                inputTokens: SCALAR,
                outputTokens: SCALAR,
                responseOutputTokens: SCALAR,
                thinkingOutputTokens: SCALAR,
                cacheReadTokens: SCALAR,
                cacheWriteTokens: SCALAR,
            },
            chatStartMetadata: {
                contextWindowMetadata: {
                    estimatedTokensUsed: SCALAR,
                    maxContextTokens: SCALAR,
                    tokenBreakdown: {
                        groups: { '*': TOP_LEVEL_TOKEN_GROUP_SCHEMA },
                    },
                },
            },
        },
    };
    const CLIENT_MODEL_CONFIG_SCHEMA = {
        label: SCALAR,
        modelId: SCALAR,
        modelOrAlias: {
            model: SCALAR,
            alias: SCALAR,
        },
    };
    const MODEL_CONFIG_DATA_SCHEMA = {
        clientModelConfigs: { '*': CLIENT_MODEL_CONFIG_SCHEMA },
    };
    const SUMMARIES_MAP_SCHEMA = { [SUMMARY_ENTRY]: SUMMARY_SCHEMA };
    const GENERATORS_ARRAY_SCHEMA = { '*': GENERATOR_SCHEMA };
    const RPC_PROJECTION_SCHEMA = {
        trajectorySummaries: SUMMARIES_MAP_SCHEMA,
        generatorMetadata: GENERATORS_ARRAY_SCHEMA,
        generatorMetadatas: GENERATORS_ARRAY_SCHEMA,
        userStatus: { cascadeModelConfigData: MODEL_CONFIG_DATA_SCHEMA },
        cascadeModelConfigData: MODEL_CONFIG_DATA_SCHEMA,
    };

    const STREAM_MAX_BYTES = 4 * 1024 * 1024;
    const STREAM_MAX_DEPTH = 64;
    const INVALID_PRIM = Symbol('invalidPrim');
    const STAGE_VALUE = 1;
    const STAGE_VALUE_OR_END = 2;
    const STAGE_KEY = 3;
    const STAGE_KEY_OR_END = 4;
    const STAGE_COLON = 5;
    const STAGE_COMMA_OR_END = 6;

    function isPrimCharCode(c) {
        return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 45 || c === 43 || c === 46;
    }

    function isPrimStartCode(c) {
        return (c >= 48 && c <= 57) || c === 45 || c === 116 || c === 102 || c === 110;
    }

    function hexDigitValue(c) {
        if (c >= 48 && c <= 57) return c - 48;
        if (c >= 97 && c <= 102) return c - 87;
        if (c >= 65 && c <= 70) return c - 55;
        return -1;
    }

    function isValidJsonNumberRange(s, start, end) {
        let i = start;
        if (i >= end) return false;
        if (s.charCodeAt(i) === 45) {
            i++;
            if (i >= end) return false;
        }
        const first = s.charCodeAt(i);
        if (first === 48) {
            i++;
        } else if (first >= 49 && first <= 57) {
            i++;
            while (i < end) {
                const c = s.charCodeAt(i);
                if (c < 48 || c > 57) break;
                i++;
            }
        } else {
            return false;
        }
        if (i < end && s.charCodeAt(i) === 46) {
            i++;
            if (i >= end) return false;
            const d = s.charCodeAt(i);
            if (d < 48 || d > 57) return false;
            i++;
            while (i < end) {
                const c = s.charCodeAt(i);
                if (c < 48 || c > 57) break;
                i++;
            }
        }
        if (i < end) {
            const e = s.charCodeAt(i);
            if (e === 101 || e === 69) {
                i++;
                if (i < end) {
                    const sign = s.charCodeAt(i);
                    if (sign === 43 || sign === 45) i++;
                }
                if (i >= end) return false;
                const d = s.charCodeAt(i);
                if (d < 48 || d > 57) return false;
                i++;
                while (i < end) {
                    const c = s.charCodeAt(i);
                    if (c < 48 || c > 57) break;
                    i++;
                }
            }
        }
        return i === end;
    }

    function parseOrValidatePrimitiveRange(s, start, end, keep) {
        const len = end - start;
        if (len <= 0 || len > 1024) return INVALID_PRIM;
        const c0 = s.charCodeAt(start);
        if (c0 === 116) {
            if (len === 4 && s.charCodeAt(start + 1) === 114 && s.charCodeAt(start + 2) === 117 && s.charCodeAt(start + 3) === 101) {
                return keep ? true : DROP;
            }
            return INVALID_PRIM;
        }
        if (c0 === 102) {
            if (len === 5 && s.charCodeAt(start + 1) === 97 && s.charCodeAt(start + 2) === 108 && s.charCodeAt(start + 3) === 115 && s.charCodeAt(start + 4) === 101) {
                return keep ? false : DROP;
            }
            return INVALID_PRIM;
        }
        if (c0 === 110) {
            if (len === 4 && s.charCodeAt(start + 1) === 117 && s.charCodeAt(start + 2) === 108 && s.charCodeAt(start + 3) === 108) {
                return keep ? null : DROP;
            }
            return INVALID_PRIM;
        }
        if (!isValidJsonNumberRange(s, start, end)) return INVALID_PRIM;
        return keep ? Number(s.slice(start, end)) : DROP;
    }

    /** 创建按白名单裁剪字段的流式 JSON 解析器，防止长对话 RPC 响应占满内存 */
    function createRpcJsonFilter(rootSchema = RPC_PROJECTION_SCHEMA, maxBytes = STREAM_MAX_BYTES) {
        if (sharedProjector && typeof sharedProjector.createStreamJsonProjector === 'function') {
            return sharedProjector.createStreamJsonProjector(rootSchema, {
                maxBytes,
                maxDepth: STREAM_MAX_DEPTH,
                keyCap: 1024,
                valCap: 4096,
            });
        }
        const framePool = [];
        let depth = 0;
        let tkKind = 0;
        let tkIsKey = false;
        let tkKeep = false;
        let tkBuf = '';
        let tkTruncated = false;
        let tkEsc = 0;
        let tkHexVal = 0;
        let rootValue;
        let completed = false;
        let retainedBytes = 0;

        const raise = (msg) => {
            throw new Error(msg || 'Language server 返回了无效 JSON');
        };

        const addCost = (bytes) => {
            retainedBytes += bytes;
            if (retainedBytes > maxBytes) raise('RPC 响应投影体积超出内存上限');
        };

        const resolveSlotSchema = () => {
            if (depth === 0) return rootSchema;
            const top = framePool[depth - 1];
            const schema = top.schema;
            if (!schema) return undefined;
            if (top.isSummaryMap) {
                return top.field && UUID_RE.test(top.field) ? schema[SUMMARY_ENTRY] : undefined;
            }
            const lookupKey = top.isArray ? '*' : top.field;
            return typeof schema === 'object' && Object.prototype.hasOwnProperty.call(schema, lookupKey)
                ? schema[lookupKey]
                : undefined;
        };

        const canReadValue = () => {
            if (depth === 0) return !completed;
            const stage = framePool[depth - 1].stage;
            return stage === STAGE_VALUE || stage === STAGE_VALUE_OR_END;
        };

        const commitValue = (val) => {
            if (depth === 0) {
                if (completed) raise();
                rootValue = val;
                completed = true;
                return;
            }
            const top = framePool[depth - 1];
            if (top.stage !== STAGE_VALUE && top.stage !== STAGE_VALUE_OR_END) raise();
            if (val !== DROP && top.target) {
                addCost(32 + (top.isSummaryMap && top.field ? top.field.length * 2 : 0));
                if (top.isArray) {
                    top.target.push(val);
                } else {
                    Object.defineProperty(top.target, top.field, {
                        value: val,
                        writable: true,
                        enumerable: true,
                        configurable: true,
                    });
                }
            }
            top.stage = STAGE_COMMA_OR_END;
            top.field = null;
        };

        const appendStringSlice = (chunk, start, end) => {
            if (!tkKeep || tkTruncated) return;
            const cap = tkIsKey ? 1024 : 4096;
            const segLen = end - start;
            const remain = cap - tkBuf.length;
            if (segLen > remain) {
                tkBuf = tkIsKey ? '' : tkBuf + chunk.slice(start, start + remain);
                tkTruncated = true;
            } else if (tkBuf.length === 0) {
                tkBuf = chunk.slice(start, end);
            } else {
                tkBuf += chunk.slice(start, end);
            }
        };

        const appendStringChar = (ch) => {
            if (!tkKeep || tkTruncated) return;
            const cap = tkIsKey ? 1024 : 4096;
            if (tkBuf.length >= cap) {
                if (tkIsKey) tkBuf = '';
                tkTruncated = true;
                return;
            }
            tkBuf += ch;
        };

        const closeString = () => {
            tkKind = 0;
            if (tkIsKey) {
                const top = framePool[depth - 1];
                if (tkKeep && !tkTruncated) {
                    top.field = top.isSummaryMap && UUID_RE.test(tkBuf) ? tkBuf.toLowerCase() : tkBuf;
                } else {
                    top.field = null;
                }
                tkBuf = '';
                top.stage = STAGE_COLON;
                return;
            }
            let out = DROP;
            if (tkKeep) {
                out = tkBuf;
                addCost(out.length * 2);
            }
            tkBuf = '';
            commitValue(out);
        };

        const closePrimitive = () => {
            const buf = tkBuf;
            const keep = tkKeep;
            tkKind = 0;
            tkBuf = '';
            const parsed = parseOrValidatePrimitiveRange(buf, 0, buf.length, keep);
            if (parsed === INVALID_PRIM) raise();
            commitValue(parsed);
        };

        const onDelimiterCode = (c) => {
            const top = depth > 0 ? framePool[depth - 1] : null;
            if (c === 123 || c === 91) {
                if (!canReadValue() || depth >= STREAM_MAX_DEPTH) raise();
                const isArray = c === 91;
                const raw = resolveSlotSchema();
                const schema = !isArray && raw === DURATION ? DURATION_OBJECT_SCHEMA : raw;
                const isSummaryMap = !isArray && schema === SUMMARIES_MAP_SCHEMA;
                const keep = typeof schema === 'object' && schema !== null && (!isArray || schema !== SUMMARIES_MAP_SCHEMA);
                const target = keep ? (isArray ? [] : {}) : null;
                if (target) addCost(64);
                let frame = framePool[depth];
                if (!frame) {
                    frame = { schema: undefined, isArray: false, isSummaryMap: false, target: null, field: null, stage: 0 };
                    framePool[depth] = frame;
                }
                frame.schema = schema;
                frame.isArray = isArray;
                frame.isSummaryMap = isSummaryMap;
                frame.target = target;
                frame.field = null;
                frame.stage = isArray ? STAGE_VALUE_OR_END : STAGE_KEY_OR_END;
                depth++;
                return;
            }
            if (c === 125 || c === 93) {
                const emptyStage = top && (top.isArray ? STAGE_VALUE_OR_END : STAGE_KEY_OR_END);
                if (!top || top.isArray !== (c === 93) || (top.stage !== STAGE_COMMA_OR_END && top.stage !== emptyStage)) {
                    raise();
                }
                const outTarget = top.target;
                top.schema = undefined;
                top.target = null;
                top.field = null;
                depth--;
                commitValue(outTarget || DROP);
                return;
            }
            if (c === 58) {
                if (!top || top.isArray || top.stage !== STAGE_COLON) raise();
                top.stage = STAGE_VALUE;
                return;
            }
            if (c === 44) {
                if (!top || top.stage !== STAGE_COMMA_OR_END) raise();
                top.stage = top.isArray ? STAGE_VALUE : STAGE_KEY;
                return;
            }
            raise();
        };

        return {
            write(chunk) {
                const len = chunk.length;
                let pos = 0;
                while (pos < len) {
                    if (tkKind === 1) {
                        if (tkEsc === 1) {
                            const c = chunk.charCodeAt(pos++);
                            if (c === 117) { tkEsc = 2; tkHexVal = 0; continue; }
                            let mapped;
                            switch (c) {
                                case 34: mapped = '"'; break;
                                case 92: mapped = '\\'; break;
                                case 47: mapped = '/'; break;
                                case 98: mapped = '\b'; break;
                                case 102: mapped = '\f'; break;
                                case 110: mapped = '\n'; break;
                                case 114: mapped = '\r'; break;
                                case 116: mapped = '\t'; break;
                                default: raise();
                            }
                            if (tkKeep && !tkTruncated) appendStringChar(mapped);
                            tkEsc = 0;
                            continue;
                        }
                        if (tkEsc >= 2) {
                            const hv = hexDigitValue(chunk.charCodeAt(pos++));
                            if (hv < 0) raise();
                            if (tkKeep && !tkTruncated) tkHexVal = (tkHexVal << 4) | hv;
                            if (tkEsc === 5) {
                                if (tkKeep && !tkTruncated) appendStringChar(String.fromCharCode(tkHexVal));
                                tkEsc = 0;
                            } else {
                                tkEsc++;
                            }
                            continue;
                        }
                        const segStart = pos;
                        while (pos < len) {
                            const c = chunk.charCodeAt(pos);
                            if (c === 34 || c === 92 || c < 32) break;
                            pos++;
                        }
                        if (tkKeep && !tkTruncated && pos > segStart) {
                            appendStringSlice(chunk, segStart, pos);
                        }
                        if (pos >= len) continue;
                        const ctrl = chunk.charCodeAt(pos++);
                        if (ctrl === 34) closeString();
                        else if (ctrl === 92) tkEsc = 1;
                        else raise();
                        continue;
                    }
                    if (tkKind === 2) {
                        const start = pos;
                        while (pos < len && isPrimCharCode(chunk.charCodeAt(pos))) pos++;
                        if (pos > start) {
                            tkBuf += chunk.slice(start, pos);
                            if (tkBuf.length > 1024) raise();
                        }
                        if (pos < len) closePrimitive();
                        continue;
                    }
                    const c = chunk.charCodeAt(pos++);
                    if (c === 32 || c === 10 || c === 13 || c === 9) continue;
                    if (c === 34) {
                        const top = depth > 0 ? framePool[depth - 1] : null;
                        const isKey = Boolean(top && !top.isArray && (top.stage === STAGE_KEY || top.stage === STAGE_KEY_OR_END));
                        if (!isKey && !canReadValue()) raise();
                        tkKind = 1;
                        tkIsKey = isKey;
                        if (isKey) {
                            tkKeep = Boolean(top.schema);
                        } else {
                            const slotSchema = resolveSlotSchema();
                            tkKeep = slotSchema === SCALAR || slotSchema === DURATION;
                        }
                        tkBuf = '';
                        tkTruncated = false;
                        tkEsc = 0;
                        tkHexVal = 0;
                        continue;
                    }
                    if (c === 123 || c === 125 || c === 91 || c === 93 || c === 58 || c === 44) {
                        onDelimiterCode(c);
                        continue;
                    }
                    if (!canReadValue() || !isPrimStartCode(c)) raise();
                    const start = pos - 1;
                    while (pos < len && isPrimCharCode(chunk.charCodeAt(pos))) pos++;
                    const slotSchema = resolveSlotSchema();
                    const keep = slotSchema === SCALAR || slotSchema === DURATION;
                    if (pos < len) {
                        const parsed = parseOrValidatePrimitiveRange(chunk, start, pos, keep);
                        if (parsed === INVALID_PRIM) raise();
                        commitValue(parsed);
                    } else {
                        if (pos - start > 1024) raise();
                        tkKind = 2;
                        tkKeep = keep;
                        tkBuf = chunk.slice(start, pos);
                    }
                }
            },
            finish() {
                if (tkKind === 2) closePrimitive();
                if (tkKind !== 0 || depth !== 0 || !completed || !rootValue || typeof rootValue !== 'object') {
                    raise();
                }
                return rootValue;
            },
        };
    }

    // -------------------------------------------------------------------------
    // 2. 本地 Language Server 发现与 ConnectRPC 调用
    // -------------------------------------------------------------------------

    function getLsEndpoint() {
        return typeof getLsEndpointFn === 'function' ? getLsEndpointFn() : null;
    }

    function isLoopbackHost(host) {
        const h = String(host || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
        return h === '127.0.0.1' || h === 'localhost' || h === '::1';
    }

    function sendRpcOnce(protocol, host, port, csrf, method, payloadText) {
        return new Promise((resolve, reject) => {
            const mod = protocol === 'https' ? https : http;
            const targetHost = host || '127.0.0.1';
            const req = mod.request(
                {
                    hostname: targetHost,
                    port,
                    path: RPC_SERVICE + method,
                    method: 'POST',
                    agent: false,
                    ...(protocol === 'https' && isLoopbackHost(targetHost) ? { rejectUnauthorized: false } : {}),
                    headers: {
                        'Content-Type': 'application/json',
                        'Connect-Protocol-Version': '1',
                        'x-codeium-csrf-token': csrf,
                        'Content-Length': Buffer.byteLength(payloadText),
                    },
                },
                (res) => {
                    const streamFilter = createRpcJsonFilter();
                    let settled = false;
                    const fail = (err) => {
                        if (settled) return;
                        settled = true;
                        reject(err);
                        res.destroy();
                        req.destroy();
                    };
                    res.setEncoding('utf8');
                    res.on('error', fail);
                    res.on('data', (chunk) => {
                        if (settled) return;
                        if (res.statusCode !== 200) return;
                        try {
                            streamFilter.write(chunk);
                        } catch (err) {
                            fail(err);
                        }
                    });
                    res.on('end', () => {
                        if (settled) return;
                        settled = true;
                        if (res.statusCode !== 200) {
                            reject(Object.assign(new Error(`RPC ${method} HTTP ${res.statusCode}`), { status: res.statusCode }));
                            return;
                        }
                        try {
                            resolve(streamFilter.finish());
                        } catch (err) {
                            reject(err);
                        }
                    });
                }
            );
            req.on('error', reject);
            req.setTimeout(10000, () => req.destroy(new Error(`RPC ${method} timeout`)));
            req.end(payloadText);
        });
    }

    async function callLsRpc(endpoint, method, body) {
        const payloadText = JSON.stringify(body || {});
        const host = endpoint.host || '127.0.0.1';
        const protoKey = `${host}:${endpoint.port}`;
        const preferred = portProtocols.get(protoKey) || 'https';
        const order = preferred === 'https' ? ['https', 'http'] : ['http', 'https'];
        let lastErr = null;
        for (const protocol of order) {
            try {
                const result = await sendRpcOnce(protocol, host, endpoint.port, endpoint.csrf, method, payloadText);
                portProtocols.set(protoKey, protocol);
                if (portProtocols.size > 16) portProtocols.delete(portProtocols.keys().next().value);
                return result;
            } catch (err) {
                lastErr = err;
                // HTTP 4xx/5xx 说明协议层已通，无需再换协议重试
                if (err && typeof err.status === 'number') throw err;
            }
        }
        throw lastErr || new Error('Language server RPC failed');
    }

    // -------------------------------------------------------------------------
    // 3. 上下文占用计算与增量分页读取
    // -------------------------------------------------------------------------

    function parseNonNegInt(value) {
        if (typeof value === 'number') {
            return Number.isSafeInteger(value) && value >= 0 ? value : null;
        }
        if (typeof value === 'string' && /^\d+$/.test(value)) {
            const n = Number(value);
            return Number.isSafeInteger(n) && n >= 0 ? n : null;
        }
        return null;
    }

    const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
    const CONTROL_CHARS_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
    const EFFORT_SUFFIX_RE = /^(.+?)[-_ ](thinking|xhigh|high|medium|low)$/i;
    const UPPER_ACRONYMS = new Map([
        ['gpt', 'GPT'],
        ['oss', 'OSS'],
        ['api', 'API'],
        ['oai', 'OpenAI'],
        ['openai', 'OpenAI'],
    ]);

    function cleanModelText(raw) {
        const str = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : raw;
        if (typeof str !== 'string') return '';
        return str.replace(CONTROL_CHARS_RE, '').trim().slice(0, 160);
    }

    /** 将底层枚举或连字符模型 ID 转为可读名称，不预设特定内部型号映射 */
    function formatFallbackModelLabel(rawName) {
        if (!rawName) return null;
        if (/\s/.test(rawName) && !/^MODEL_/i.test(rawName)) {
            return rawName;
        }
        let body = rawName.replace(/^models?\//i, '').replace(/^MODEL_/i, '');
        if (/^[a-z0-9._-]+$/i.test(body)) {
            body = body.replace(/-\d{8}$/, '');
            let effort = '';
            const effortMatch = body.match(EFFORT_SUFFIX_RE);
            if (effortMatch) {
                body = effortMatch[1];
                const tag = effortMatch[2].toLowerCase();
                effort = ` (${tag === 'xhigh' ? 'XHigh' : tag[0].toUpperCase() + tag.slice(1)})`;
            }
            const formatted = body
                .replace(/(\d)[_-](\d)/g, '$1.$2')
                .split(/[-_]+/)
                .filter(Boolean)
                .map((part) => {
                    const low = part.toLowerCase();
                    if (UPPER_ACRONYMS.has(low)) return UPPER_ACRONYMS.get(low);
                    if (/^\d/.test(part)) return part;
                    return part[0].toUpperCase() + part.slice(1).toLowerCase();
                })
                .join(' ');
            if (formatted) return formatted + effort;
        }
        return rawName;
    }

    /** 从官方 Language Server GetUserStatus 动态获取客户端当前可用模型显示名称映射 */
    async function getModelCatalog(endpoint) {
        if (modelCatalogCache.endpointKey !== endpoint.key) {
            modelCatalogCache = { endpointKey: endpoint.key, map: new Map(), fetchedAt: 0, pending: null };
        }
        const age = Date.now() - modelCatalogCache.fetchedAt;
        const ttl = modelCatalogCache.map.size > 0 ? MODEL_CATALOG_TTL_MS : 15000;
        if (modelCatalogCache.fetchedAt > 0 && age < ttl) {
            return modelCatalogCache.map;
        }
        if (modelCatalogCache.pending) return modelCatalogCache.pending;

        modelCatalogCache.pending = callLsRpc(endpoint, 'GetUserStatus', {})
            .then((res) => {
                const configs = (res && res.userStatus && res.userStatus.cascadeModelConfigData && res.userStatus.cascadeModelConfigData.clientModelConfigs)
                    || (res && res.cascadeModelConfigData && res.cascadeModelConfigData.clientModelConfigs)
                    || [];
                const nextMap = new Map();
                if (Array.isArray(configs)) {
                    for (const cfg of configs) {
                        if (!cfg || typeof cfg !== 'object') continue;
                        const label = cleanModelText(cfg.label);
                        if (!label) continue;
                        const refs = [
                            cfg.modelOrAlias && cfg.modelOrAlias.model,
                            cfg.modelOrAlias && cfg.modelOrAlias.alias,
                            cfg.modelId,
                        ];
                        for (const ref of refs) {
                            const key = cleanModelText(ref).toLowerCase();
                            if (!key) continue;
                            if (!nextMap.has(key)) nextMap.set(key, label);
                        }
                    }
                }
                modelCatalogCache.map = nextMap;
                modelCatalogCache.fetchedAt = Date.now();
                return nextMap;
            })
            .catch(() => {
                modelCatalogCache.fetchedAt = Date.now();
                return modelCatalogCache.map;
            })
            .finally(() => {
                modelCatalogCache.pending = null;
            });
        return modelCatalogCache.pending;
    }

    function resolveModelDisplayName(chatModel, modelCatalog) {
        if (!chatModel || typeof chatModel !== 'object') return null;
        const explicitDisplay = cleanModelText(chatModel.modelDisplayName);
        if (explicitDisplay && !/^MODEL_/i.test(explicitDisplay)) {
            return explicitDisplay;
        }
        const rawCandidates = [chatModel.modelDisplayName, chatModel.responseModel, chatModel.model];
        if (modelCatalog && modelCatalog.size > 0) {
            for (const raw of rawCandidates) {
                const text = cleanModelText(raw);
                if (!text) continue;
                const mapped = modelCatalog.get(text.toLowerCase());
                if (mapped) return mapped;
            }
        }
        for (const raw of rawCandidates) {
            const text = cleanModelText(raw);
            if (!text) continue;
            return formatFallbackModelLabel(text);
        }
        return null;
    }

    /** 解析数值、秒字符串 ("1.25s") 或 Protobuf Duration ({ seconds, nanos }) */
    function readDurationSec(value) {
        if (typeof value === 'number') {
            return Number.isFinite(value) && value >= 0 ? value : null;
        }
        if (typeof value === 'string' && /^\d+(?:\.\d+)?s$/.test(value)) {
            const secs = Number(value.slice(0, -1));
            return Number.isFinite(secs) && secs >= 0 ? secs : null;
        }
        if (value && typeof value === 'object') {
            if (value.seconds === undefined && value.nanos === undefined) return null;
            const secPart = Number(value.seconds ?? 0);
            const nanoPart = Number(value.nanos ?? 0);
            if (!Number.isSafeInteger(secPart) || secPart < 0 || !Number.isInteger(nanoPart) || nanoPart < 0 || nanoPart >= 1e9) {
                return null;
            }
            const total = secPart + nanoPart / 1e9;
            return Number.isFinite(total) && total >= 0 ? total : null;
        }
        return null;
    }

    /** 提取单轮对话响应的生成速率、首字延迟与思考 token 数 */
    function readSpeedSlot(chat) {
        if (!chat || typeof chat !== 'object') return null;
        const usage = chat.usage && typeof chat.usage === 'object' ? chat.usage : null;
        const ttft = readDurationSec(chat.timeToFirstToken);
        const duration = readDurationSec(chat.streamingDuration);
        const totalOut = usage ? parseNonNegInt(usage.outputTokens) : null;
        const visibleOut = usage ? parseNonNegInt(usage.responseOutputTokens) : null;
        const thinkOut = usage ? parseNonNegInt(usage.thinkingOutputTokens) : null;
        const generated = visibleOut !== null
            ? visibleOut
            : (totalOut !== null && thinkOut !== null ? Math.max(0, totalOut - thinkOut) : totalOut);

        const isRatioReliable = Boolean(
            generated !== null &&
            generated > 0 &&
            duration !== null &&
            duration >= 0.3 &&
            !(ttft !== null && ttft >= 2 && duration < 1 && ttft / duration >= 20)
        );
        if (ttft === null && !isRatioReliable && thinkOut === null) return null;
        return {
            ttft,
            duration: isRatioReliable ? duration : null,
            responseTokens: isRatioReliable ? generated : null,
            tps: isRatioReliable ? generated / duration : null,
            thinkingTokens: thinkOut,
        };
    }

    /** 汇总整段会话的最近速率、加权平均速率、峰值与近期走势 */
    function aggregateSpeedSlots(slots) {
        if (!Array.isArray(slots) || slots.length === 0) return null;
        let sumTokens = 0;
        let sumSeconds = 0;
        let speedCount = 0;
        let peakTps = null;
        let sumTtft = 0;
        let ttftCount = 0;
        let sumThinking = 0;
        let hasThinking = false;
        let lastSpeed = null;
        let lastLatency = null;
        const recent = [];
        for (const item of slots) {
            if (!item) continue;
            if (item.tps !== null && item.duration > 0 && item.responseTokens > 0) {
                sumTokens += item.responseTokens;
                sumSeconds += item.duration;
                speedCount++;
                if (peakTps === null || item.tps > peakTps) peakTps = item.tps;
                lastSpeed = item;
                recent.push({
                    tps: Math.round(item.tps * 10) / 10,
                    tokens: item.responseTokens,
                    duration: Math.round(item.duration * 100) / 100,
                    ttft: item.ttft !== null ? Math.round(item.ttft * 100) / 100 : null,
                });
                if (recent.length > 12) recent.shift();
            }
            if (item.ttft !== null) {
                sumTtft += item.ttft;
                ttftCount++;
            }
            if (item.thinkingTokens !== null) {
                sumThinking += item.thinkingTokens;
                hasThinking = true;
            }
            if (item.ttft !== null || item.thinkingTokens !== null) {
                lastLatency = item;
            }
        }
        const sessionTps = sumSeconds > 0 ? sumTokens / sumSeconds : null;
        if (!lastSpeed && !lastLatency && sessionTps === null) return null;
        return {
            latestTps: lastSpeed ? lastSpeed.tps : null,
            latestTokens: lastSpeed ? lastSpeed.responseTokens : null,
            latestDuration: lastSpeed ? lastSpeed.duration : null,
            sessionTps,
            peakTps,
            avgTtftSeconds: ttftCount > 0 ? sumTtft / ttftCount : null,
            sampleCount: speedCount,
            totalResponseTokens: speedCount > 0 ? sumTokens : null,
            totalDuration: speedCount > 0 ? sumSeconds : null,
            ttftSeconds: lastLatency ? lastLatency.ttft : null,
            thinkingTokens: lastLatency ? lastLatency.thinkingTokens : null,
            totalThinkingTokens: hasThinking ? sumThinking : null,
            recentSlots: recent,
        };
    }

    /** 提取单次模型请求的输入缓存读写统计 */
    function readCacheSlot(usage) {
        if (!usage || typeof usage !== 'object') return null;
        const input = parseNonNegInt(usage.inputTokens);
        if (input === null) return null;
        if (usage.cacheReadTokens !== undefined && parseNonNegInt(usage.cacheReadTokens) === null) return null;
        if (usage.cacheWriteTokens !== undefined && parseNonNegInt(usage.cacheWriteTokens) === null) return null;
        const read = parseNonNegInt(usage.cacheReadTokens) ?? 0;
        const write = parseNonNegInt(usage.cacheWriteTokens) ?? 0;
        const total = input + read + write;
        if (!Number.isSafeInteger(total) || total < 0 || read + write > total) return null;
        const provider = String(usage.apiProvider || '');
        if (total > 0 && !/GOOGLE_GEMINI|OPENAI|ANTHROPIC/.test(provider)) return null;
        return { input, read, write, total };
    }

    /** 汇总整段会话的缓存命中率 */
    function aggregateCacheSlots(slots) {
        if (!Array.isArray(slots) || slots.length === 0) return null;
        let totalRead = 0;
        let totalWrite = 0;
        let totalInput = 0;
        let count = 0;
        let lastSlot = null;
        for (const item of slots) {
            if (!item) continue;
            totalRead += item.read;
            totalWrite += item.write;
            totalInput += item.total;
            count++;
            lastSlot = item;
        }
        if (count === 0) return null;
        return {
            latest: lastSlot ? {
                readTokens: lastSlot.read,
                writeTokens: lastSlot.write,
                totalTokens: lastSlot.total,
                hitRate: lastSlot.total > 0 ? lastSlot.read / lastSlot.total : null,
            } : null,
            session: {
                readTokens: totalRead,
                writeTokens: totalWrite,
                totalTokens: totalInput,
                hitRate: totalInput > 0 ? totalRead / totalInput : null,
                requests: count,
            },
        };
    }

    function buildContextMetrics(chatModel, modelCatalog) {
        if (!chatModel || typeof chatModel !== 'object') return null;
        const startMeta = chatModel.chatStartMetadata;
        const ctxMeta = startMeta && startMeta.contextWindowMetadata;
        if (!ctxMeta || typeof ctxMeta !== 'object') return null;
        const usedTokens = parseNonNegInt(ctxMeta.estimatedTokensUsed);
        if (usedTokens === null) return null;
        const rawMax = parseNonNegInt(ctxMeta.maxContextTokens);
        const maxTokens = rawMax !== null && rawMax > 0 ? rawMax : null;
        return {
            usedTokens,
            maxTokens,
            remainingTokens: maxTokens === null ? null : Math.max(0, maxTokens - usedTokens),
            usedFraction: maxTokens === null ? null : usedTokens / maxTokens,
            remainingFraction: maxTokens === null ? null : Math.max(0, 1 - usedTokens / maxTokens),
            model: resolveModelDisplayName(chatModel, modelCatalog),
        };
    }

    async function getSummaries(endpoint, { ttlMs = 1500, force = false, requireId = '' } = {}) {
        if (summariesCache.endpointKey !== endpoint.key) {
            summariesCache = { endpointKey: endpoint.key, at: 0, data: null, pending: null };
            sessionCache.clear();
        }
        const now = Date.now();
        if (
            summariesCache.data &&
            (!force || (requireId && summariesCache.data[requireId] && now - summariesCache.at < 1000)) &&
            now - summariesCache.at < ttlMs
        ) {
            return summariesCache.data;
        }
        if (summariesCache.pending) return summariesCache.pending;
        summariesCache.pending = callLsRpc(endpoint, 'GetAllCascadeTrajectories', { excludeSubtrajectories: false })
            .then((res) => {
                const data = (res && res.trajectorySummaries && typeof res.trajectorySummaries === 'object')
                    ? res.trajectorySummaries
                    : {};
                summariesCache.data = data;
                summariesCache.at = Date.now();
                return data;
            })
            .finally(() => {
                summariesCache.pending = null;
            });
        return summariesCache.pending;
    }

    const GENERATOR_PAGE_MIN_FULL = 50;

    function hasContextTokens(chatModel) {
        const ctxMeta = chatModel && chatModel.chatStartMetadata && chatModel.chatStartMetadata.contextWindowMetadata;
        return Boolean(ctxMeta && typeof ctxMeta === 'object' && parseNonNegInt(ctxMeta.estimatedTokensUsed) !== null);
    }

    async function fetchLatestChatModel(endpoint, cascadeId, startOffset, initialChat, initialCacheSlots, initialSpeedSlots, isIncremental = false) {
        let offset = startOffset;
        let latestChat = initialChat || null;
        const cacheSlots = Array.isArray(initialCacheSlots) ? initialCacheSlots.slice(0, startOffset) : [];
        const speedSlots = Array.isArray(initialSpeedSlots) ? initialSpeedSlots.slice(0, startOffset) : [];
        const visitedOffsets = new Set();
        for (let pageIdx = 0; pageIdx < 1024; pageIdx++) {
            if (visitedOffsets.has(offset)) break;
            visitedOffsets.add(offset);
            const page = await callLsRpc(endpoint, 'GetCascadeTrajectoryGeneratorMetadata', {
                cascadeId,
                generatorMetadataOffset: offset,
                includeMessages: false,
            });
            const items = (page && (page.generatorMetadata || page.generatorMetadatas)) || [];
            if (!Array.isArray(items) || items.length === 0) {
                return { offset, latestChat, cacheSlots, speedSlots, emptyAtStart: pageIdx === 0 && startOffset > 0 };
            }
            for (let i = 0; i < items.length; i++) {
                const chat = items[i] && items[i].chatModel;
                if (chat) {
                    if (hasContextTokens(chat) || !latestChat) {
                        latestChat = chat;
                    }
                    cacheSlots[offset + i] = readCacheSlot(chat.usage);
                    speedSlots[offset + i] = readSpeedSlot(chat);
                } else {
                    cacheSlots[offset + i] = null;
                    speedSlots[offset + i] = null;
                }
            }
            offset += items.length;
            // 增量续读或非满页尾页（<50）直接结束循环，消除恒定多发的尾部空页 RPC
            if (items.length < GENERATOR_PAGE_MIN_FULL && (isIncremental || pageIdx > 0)) {
                break;
            }
        }
        cacheSlots.length = offset;
        speedSlots.length = offset;
        return { offset, latestChat, cacheSlots, speedSlots, emptyAtStart: false };
    }

    const TOKEN_TYPE_META = [
        { match: /(?:^|_)SYSTEM_PROMPT$|^1$/, key: 'system_prompt', label: '系统提示词', color: '#34d399', order: 1 },
        { match: /(?:^|_)MCP_TOOLS$|^4$/, key: 'mcp_tools', label: 'MCP 工具', color: '#fbbf24', order: 2 },
        { match: /(?:^|_)TOOLS$|^2$/, key: 'tools', label: '系统工具', color: '#c084fc', order: 3 },
        { match: /(?:^|_)RULES$|^3$/, key: 'rules', label: '规则文件', color: '#38bdf8', order: 4 },
        { match: /(?:^|_)SKILLS$|^5$/, key: 'skills', label: '技能定义', color: '#fb7185', order: 5 },
        { match: /(?:^|_)SUBAGENTS$|^6$/, key: 'subagents', label: '子代理', color: '#a78bfa', order: 6 },
        { match: /(?:^|_)(?:WORKFLOWS|PLUGINS|FLOWS)$|^(?:8|9|10)$/, key: 'extensions', label: '扩展与工作流', color: '#2dd4bf', order: 7 },
        { match: /(?:^|_)CHAT_MESSAGES$|^7$/, key: 'chat_messages', label: '对话消息', color: '#60a5fa', order: 8 },
    ];

    function resolveTokenTypeMeta(rawType) {
        const str = String(rawType ?? '').trim();
        for (const item of TOKEN_TYPE_META) {
            if (item.match.test(str)) return item;
        }
        return { key: 'other', label: '其他上下文', color: '#71717a', order: 90 };
    }

    /** 按官方 tokenBreakdown 原生分类直接构建上下文构成（不做步骤估算二次拆分） */
    function buildContextBreakdown(context, latestChat) {
        if (!context) return null;
        const denom = context.maxTokens !== null && context.maxTokens > 0 ? context.maxTokens : context.usedTokens;
        const basis = context.maxTokens !== null && context.maxTokens > 0 ? 'window' : 'used';

        const rawBreakdown = latestChat &&
            latestChat.chatStartMetadata &&
            latestChat.chatStartMetadata.contextWindowMetadata &&
            latestChat.chatStartMetadata.contextWindowMetadata.tokenBreakdown;
        const rawGroups = rawBreakdown && Array.isArray(rawBreakdown.groups) ? rawBreakdown.groups : [];

        const grouped = new Map();
        for (const grp of rawGroups) {
            if (!grp || typeof grp !== 'object') continue;
            const n = parseNonNegInt(grp.numTokens);
            if (n === null || n <= 0) continue;
            const meta = resolveTokenTypeMeta(grp.type);
            let cur = grouped.get(meta.key);
            if (!cur) {
                cur = { key: meta.key, label: meta.label, color: meta.color, order: meta.order, tokens: 0, isFree: false };
                grouped.set(meta.key, cur);
            }
            cur.tokens += n;
        }

        const categories = [];
        if (grouped.size > 0) {
            for (const g of grouped.values()) {
                if (g.tokens > 0) categories.push(g);
            }
            const totalPlaced = categories.reduce((s, c) => s + c.tokens, 0);
            if (context.usedTokens - totalPlaced > 64) {
                categories.push({
                    key: 'residual',
                    label: '其余会话上下文',
                    color: '#71717a',
                    order: 89,
                    tokens: context.usedTokens - totalPlaced,
                    isFree: false,
                });
            }
            categories.sort((a, b) => a.order - b.order);
        } else if (context.usedTokens > 0) {
            categories.push({
                key: 'messages_and_system',
                label: '已用上下文 (消息/提示/工具)',
                color: '#60a5fa',
                order: 8,
                tokens: context.usedTokens,
                isFree: false,
            });
        }

        if (context.remainingTokens !== null && context.maxTokens !== null) {
            categories.push({
                key: 'free_space',
                label: '可用空间',
                color: '#52525b',
                order: 99,
                tokens: context.remainingTokens,
                isFree: true,
            });
        }

        return {
            basis,
            denomTokens: denom,
            categories: categories.map((r) => ({
                ...r,
                fraction: denom > 0 ? r.tokens / denom : null,
            })),
        };
    }

    async function queryConversationContext(rawId, force) {
        const endpoint = getLsEndpoint();
        if (!endpoint) return { status: 'offline', running: false, conversationId: null, context: null, cache: null, speed: null, breakdown: null };
        if (typeof rawId !== 'string' || !UUID_RE.test(rawId)) {
            return { status: 'new', running: false, conversationId: null, context: null, cache: null, speed: null, breakdown: null };
        }
        const id = rawId.toLowerCase();
        const prevCached = sessionCache.get(id);
        const summaryTtlMs = prevCached && prevCached.settled ? 3500 : 1500;
        const summaries = await getSummaries(endpoint, { ttlMs: summaryTtlMs, force: Boolean(force), requireId: id });
        const summary = summaries[id];
        if (!summary) {
            return { status: 'new', running: false, conversationId: id, context: null, cache: null, speed: null, breakdown: null };
        }

        const stepCount = parseNonNegInt(summary.stepCount);
        const lastInputIdx = parseNonNegInt(summary.lastUserInputStepIndex);
        const statusStr = String(summary.status || '');
        const running = RUNNING_STATUS_RE.test(statusStr);
        const mark = JSON.stringify([stepCount, summary.lastModifiedTime || null, statusStr || null, lastInputIdx]);
        const settled = SETTLED_STATUS_RE.test(statusStr);

        const cached = sessionCache.get(id);
        const now = Date.now();
        if (cached && cached.endpointKey === endpoint.key && !force && cached.mark === mark) {
            const ttl = settled ? 60000 : 1200;
            if (now - cached.verifiedAt < ttl) {
                return cached.payload;
            }
        }

        // force=true 及 WAITING_FOR_USER/IDLE -> RUNNING 状态恢复均保留增量游标；
        // 仅当 stepCount/lastInputIdx 明显回退，或下方 scan.emptyAtStart 探测到轨迹截断时才回退全量兜底
        const canIncremental = Boolean(
            cached &&
            cached.endpointKey === endpoint.key &&
            cached.offset > 0 &&
            (stepCount === null || cached.stepCount === null || stepCount >= cached.stepCount) &&
            (lastInputIdx === null || cached.lastInputIdx === null || lastInputIdx >= cached.lastInputIdx)
        );

        const [modelCatalog, initialScan] = await Promise.all([
            getModelCatalog(endpoint),
            fetchLatestChatModel(
                endpoint,
                id,
                canIncremental ? Math.max(0, cached.offset - 1) : 0,
                canIncremental ? cached.lastChat : null,
                canIncremental ? cached.cacheSlots : null,
                canIncremental ? cached.speedSlots : null,
                canIncremental
            ),
        ]);
        let scan = initialScan;
        if (scan.emptyAtStart) {
            scan = await fetchLatestChatModel(endpoint, id, 0, null, null, null, false);
        }

        const context = buildContextMetrics(scan.latestChat, modelCatalog);
        const cache = aggregateCacheSlots(scan.cacheSlots);
        const speed = aggregateSpeedSlots(scan.speedSlots);
        const breakdown = buildContextBreakdown(context, scan.latestChat);
        const payload = {
            status: context ? 'ready' : 'waiting',
            running,
            conversationId: id,
            context,
            cache,
            speed,
            breakdown,
        };

        sessionCache.delete(id);
        sessionCache.set(id, {
            endpointKey: endpoint.key,
            mark,
            settled,
            stepCount,
            lastInputIdx,
            offset: scan.offset,
            lastChat: scan.latestChat,
            cacheSlots: scan.cacheSlots,
            speedSlots: scan.speedSlots,
            verifiedAt: Date.now(),
            payload,
        });
        while (sessionCache.size > 32) {
            sessionCache.delete(sessionCache.keys().next().value);
        }
        return payload;
    }

    function getMetrics(rawId, force) {
        const key = (typeof rawId === 'string' && UUID_RE.test(rawId) ? rawId.toLowerCase() : 'none') + ':' + (force ? '1' : '0');
        if (inflightRequests.has(key)) return inflightRequests.get(key);
        const promise = queryConversationContext(rawId, Boolean(force))
            .catch(() => ({ status: 'error', running: false, conversationId: typeof rawId === 'string' ? rawId.toLowerCase() : null, context: null, cache: null, speed: null, breakdown: null }))
            .finally(() => {
                inflightRequests.delete(key);
            });
        inflightRequests.set(key, promise);
        return promise;
    }

    function clearCache() {
        sessionCache.clear();
        summariesCache = { endpointKey: '', at: 0, data: null, pending: null };
        modelCatalogCache = { endpointKey: '', map: new Map(), fetchedAt: 0, pending: null };
    }

    return {
        queryConversationContext,
        getMetrics,
        clearCache,
    };
}

// -------------------------------------------------------------------------
// 4. 渲染层注入脚本（函数体直接序列化注入，避免模板字符串转义陷阱）
// -------------------------------------------------------------------------

function rendererBootstrap() {
        if (window.__agCtxMonitorInstalled) return;
        if (!window.__agCtxBridge || typeof window.__agCtxBridge.getMetrics !== 'function') return;
        window.__agCtxMonitorInstalled = true;
        try {

        const RING_HOST_CLASS = 'ag-ctx-monitor-host';
        const SPEED_HOST_CLASS = 'ag-ctx-speed-host';
        const CARD_PORTAL_ID = 'ag-ctx-card-portal';
        const POPOVER_OPEN_EVENT = 'kupa-composer-popover-open';
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        // 统一采用 Antigravity 原生 360° 完整细圆环（12 点方向起弧，外径与底栏时钟/日历 11.0px 逐像素对齐）
        const RING_R = 5.6;
        const RING_C = 2 * Math.PI * RING_R;
        const BIG_R = 23.5;
        const BIG_C = 2 * Math.PI * BIG_R;

        const instances = new Map();
        const convPayloadCache = new Map();
        function rememberConvPayload(convId, payload) {
            if (!convId || !payload || typeof payload !== 'object') return;
            if (payload.status !== 'ready' && !payload.context && !payload.speed) return;
            if (convPayloadCache.has(convId)) convPayloadCache.delete(convId);
            convPayloadCache.set(convId, payload);
            if (convPayloadCache.size > 40) {
                const oldest = convPayloadCache.keys().next().value;
                if (oldest !== undefined) convPayloadCache.delete(oldest);
            }
        }
        let cardPortal = null;
        let cardRoot = null;
        let activeInst = null;
        let activeAnchor = 'ring';
        let pinnedOpen = false;
        let hoverOpen = false;
        let breakdownOpen = false;
        let hoverTimer = null;
        let closeTimer = null;
        let cardHideTimer = null;
        let layoutScheduled = false;
        let cardPctDisplay = null;
        let cardPctRaf = 0;
        let destroyed = false;
        const prefersReducedMotion = () =>
            Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

        function isVisible(el) {
            return Boolean(el && el.isConnected && !el.closest('[hidden],[inert]') && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
        }

        function formatCompactTokens(n) {
            if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
            if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
            if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
            if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
            return String(n);
        }

        function formatExactTokens(n) {
            if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
            return n.toLocaleString('en-US');
        }

        function formatCacheStat(entry, extraRequests) {
            if (!entry || typeof entry.totalTokens !== 'number') {
                return { text: '—', title: '' };
            }
            const pctText = typeof entry.hitRate === 'number' && Number.isFinite(entry.hitRate)
                ? `${(entry.hitRate * 100).toFixed(entry.hitRate >= 0.9995 || entry.hitRate === 0 ? 0 : 1)}%`
                : '—';
            const text = entry.hitRate === null
                ? '—'
                : `${pctText} · ${formatCompactTokens(entry.readTokens)}`;
            const parts = [
                `命中 ${formatExactTokens(entry.readTokens)}`,
                `输入 ${formatExactTokens(entry.totalTokens)}`,
            ];
            if (entry.writeTokens > 0) parts.push(`写入 ${formatExactTokens(entry.writeTokens)}`);
            if (typeof extraRequests === 'number' && extraRequests > 0) parts.push(`${extraRequests} 次请求`);
            return { text, title: parts.join(' / ') };
        }

        function formatDuration(seconds) {
            if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—';
            if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
            if (seconds < 60) return `${seconds.toFixed(1).replace(/\.0$/, '')}s`;
            const mins = Math.floor(seconds / 60);
            const rem = Math.round(seconds % 60);
            return `${mins}m${rem < 10 ? '0' : ''}${rem}s`;
        }

        function formatTps(tps) {
            if (typeof tps !== 'number' || !Number.isFinite(tps) || tps < 0) return '—';
            return tps >= 100 ? `${Math.round(tps)} t/s` : `${tps.toFixed(1).replace(/\.0$/, '')} t/s`;
        }

        function formatSpeedView(speed, running) {
            const hasLatestTps = Boolean(speed && typeof speed.latestTps === 'number' && Number.isFinite(speed.latestTps));
            const hasSessionTps = Boolean(speed && typeof speed.sessionTps === 'number' && Number.isFinite(speed.sessionTps));
            const hasTtft = Boolean(speed && typeof speed.ttftSeconds === 'number' && Number.isFinite(speed.ttftSeconds));
            const thinkingTokens = speed && typeof speed.thinkingTokens === 'number' ? speed.thinkingTokens : 0;

            const primaryTps = hasLatestTps ? speed.latestTps : (hasSessionTps ? speed.sessionTps : null);
            const compactNum = primaryTps !== null
                ? (primaryTps >= 10 ? String(Math.round(primaryTps)) : primaryTps.toFixed(1).replace(/\.0$/, ''))
                : (running ? '…' : '--');
            const showUnit = primaryTps !== null;
            const mainText = primaryTps !== null
                ? formatTps(primaryTps)
                : (running ? '思考中' : '-- t/s');
            const subText = hasTtft ? formatDuration(speed.ttftSeconds) : '';

            const tpsText = hasLatestTps
                ? (hasSessionTps ? `${formatTps(speed.latestTps)} · 均 ${Math.round(speed.sessionTps)}` : formatTps(speed.latestTps))
                : (hasSessionTps ? `均 ${formatTps(speed.sessionTps)}` : '—');
            const tpsTitleParts = [];
            if (hasLatestTps && speed.latestTokens && speed.latestDuration) {
                tpsTitleParts.push(`最近输出 ${formatExactTokens(speed.latestTokens)} tok / ${formatDuration(speed.latestDuration)}`);
            }
            if (hasSessionTps) {
                tpsTitleParts.push(`会话平均 ${formatTps(speed.sessionTps)}`);
            }

            const pillTitleParts = [];
            if (primaryTps !== null) {
                pillTitleParts.push(`${hasLatestTps ? '生成速率' : '会话均速'} ${formatTps(primaryTps)}`);
            }
            if (hasTtft) {
                pillTitleParts.push(`首字耗时(含读取与思考) ${formatDuration(speed.ttftSeconds)}`);
            }
            if (thinkingTokens > 0) {
                pillTitleParts.push(`思考 ${formatCompactTokens(thinkingTokens)} tok`);
            }
            if (running) {
                pillTitleParts.push('正在运行');
            }
            if (!pillTitleParts.length) {
                pillTitleParts.push('模型生成速率与首字耗时');
            }

            return {
                mainText,
                compactNum,
                showUnit,
                hasTps: primaryTps !== null,
                subText,
                hasMetrics: primaryTps !== null || hasTtft || thinkingTokens > 0,
                pillTitle: pillTitleParts.join(' · '),
                tpsText,
                tpsTitle: tpsTitleParts.join(' / '),
            };
        }

        function detectDarkTheme(targetBox) {
            if (window.__kupaRuntime?.theme && typeof window.__kupaRuntime.theme.get === 'function') {
                return window.__kupaRuntime.theme.get() === 'dark';
            }
            const html = document.documentElement;
            const body = document.body;
            const explicit = String(
                html?.dataset?.theme ||
                body?.dataset?.theme ||
                html?.getAttribute?.('data-color-mode') ||
                ''
            ).toLowerCase();
            if (explicit === 'dark') return true;
            if (explicit === 'light') return false;
            if (body?.classList?.contains('dark') || html?.classList?.contains('dark')) return true;
            if (body?.classList?.contains('light') || html?.classList?.contains('light')) return false;
            const probeEls = [body, targetBox, html].filter(Boolean);
            for (const el of probeEls) {
                const bg = getComputedStyle(el).backgroundColor;
                const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
                if (!m) continue;
                const alpha = m[4] === undefined ? 1 : Number(m[4]);
                if (alpha === 0) continue;
                const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
                return lum < 0.5;
            }
            return matchMedia('(prefers-color-scheme: dark)').matches;
        }

        function resolveSpeedAnchor(container, modelBtn) {
            if (!modelBtn || !isVisible(modelBtn)) {
                return { speedParent: null, speedAfter: null };
            }
            const p = modelBtn.parentElement;
            if (p && p.children.length === 1 && p.parentElement && container.contains(p.parentElement)) {
                return { speedParent: p.parentElement, speedAfter: p };
            }
            if (p && container.contains(p)) {
                return { speedParent: p, speedAfter: modelBtn };
            }
            return { speedParent: null, speedAfter: null };
        }

        function findAllComposers() {
            const boxes = Array.from(document.querySelectorAll('[data-testid="agent-input-box"]')).filter(isVisible);
            const candidates = [];
            for (const box of boxes) {
                const footer = box.querySelector('.agy-composer-footer, [data-agent-composer-root]');
                if (footer && isVisible(footer) && footer.children.length >= 2) {
                    const rightGroup = footer.lastElementChild;
                    const leftGroup = footer.firstElementChild;
                    if (rightGroup && isVisible(rightGroup)) {
                        const permEl = rightGroup.querySelector('[data-testid="permissions-selector-trigger"]');
                        const sendEl = rightGroup.querySelector('[data-testid="send-button"], .agy-send-button, [data-testid="input-cancel-button"]');
                        const anchorEl = permEl || sendEl;
                        let beforeNode = null;
                        if (anchorEl) {
                            beforeNode = anchorEl;
                            while (beforeNode && beforeNode.parentElement !== rightGroup) {
                                beforeNode = beforeNode.parentElement;
                            }
                        }
                        const modelBtn = footer.querySelector('[data-testid="model-selector-trigger"]');
                        const { speedParent, speedAfter } = resolveSpeedAnchor(footer, modelBtn);
                        candidates.push({
                            box,
                            toolbar: footer,
                            mountParent: rightGroup,
                            beforeNode,
                            afterNode: null,
                            leftGroup,
                            modelBtn,
                            speedParent,
                            speedAfter,
                        });
                        continue;
                    }
                }

                // 兜底：若未来 footer 结构变化，回退到 model-selector-trigger 所在行
                const modelBtn = box.querySelector('[data-testid="model-selector-trigger"]');
                if (!modelBtn || !isVisible(modelBtn)) continue;
                const row = modelBtn.closest('.agy-composer-footer, [data-agent-composer-root], [data-testid="input-box-bottom-toolbar"]') || modelBtn.parentElement;
                if (!row || !isVisible(row)) continue;
                let leftGroup = modelBtn.parentElement;
                while (leftGroup && leftGroup.parentElement && leftGroup !== row && leftGroup.parentElement !== row) {
                    leftGroup = leftGroup.parentElement;
                }
                if (!leftGroup) leftGroup = row;
                let branch = modelBtn;
                while (branch && branch.parentElement !== leftGroup) branch = branch.parentElement;
                const { speedParent, speedAfter } = resolveSpeedAnchor(row, modelBtn);
                candidates.push({
                    box,
                    toolbar: row,
                    mountParent: leftGroup,
                    beforeNode: branch ? branch.nextSibling : null,
                    afterNode: branch || null,
                    leftGroup,
                    modelBtn,
                    speedParent,
                    speedAfter,
                });
            }
            return candidates;
        }

        const SUBPANE_BOUNDARY_SEL =
            '[data-testid="side-question-tab-content"],[data-media-drop-scope="subpane"],aside,[role="tabpanel"],[data-pane-id]';
        const SUB_CONV_SEL =
            '[data-testid="subagent-tab-conversation"],[data-testid="side-question-tab-conversation"]';

        function resolveConversationId(comp) {
            if (!comp || !comp.box || !comp.box.isConnected) return null;
            const readValidId = (el) => {
                if (!el) return null;
                const val = el.getAttribute('data-cascade-id');
                return UUID_RE.test(val || '') ? val.toLowerCase() : null;
            };

            // 阶段 1：纯沿 parentElement 做 O(depth) 属性匹配，零 isVisible 回流、零兄弟子树扫描
            let boundaryEl = null;
            for (let el = comp.box, hops = 0; el && el !== document.body && hops < 28; el = el.parentElement, hops++) {
                if (el.matches?.('[data-testid="conversation-view"]')) {
                    return readValidId(el);
                }
                const direct = readValidId(el);
                if (direct) return direct;
                if (el.matches?.(SUBPANE_BOUNDARY_SEL)) {
                    boundaryEl = el;
                    break;
                }
            }

            // 阶段 2：仅在子代理/侧边问答子面板边界未命中直系 ID 时，在该子面板内做一次定向查询
            if (boundaryEl) {
                const subViews = boundaryEl.querySelectorAll(SUB_CONV_SEL);
                for (let i = 0; i < subViews.length; i++) {
                    const subView = subViews[i];
                    if (subView.contains(comp.box)) continue;
                    if (!isVisible(subView)) continue;
                    return readValidId(subView);
                }
                return null;
            }

            const pathMatch = location.pathname.match(/\/c\/([0-9a-f-]{36})/i);
            return pathMatch && UUID_RE.test(pathMatch[1]) ? pathMatch[1].toLowerCase() : null;
        }

        function h(tag, attrs, ...children) {
            const el = document.createElement(tag);
            if (attrs) {
                for (const [k, v] of Object.entries(attrs)) {
                    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
                }
            }
            for (const ch of children) {
                if (ch === undefined || ch === null) continue;
                el.appendChild(typeof ch === 'string' ? document.createTextNode(ch) : ch);
            }
            return el;
        }

        function svgEl(tag, attrs, ...children) {
            const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
            if (attrs) {
                for (const [k, v] of Object.entries(attrs)) {
                    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
                }
            }
            for (const ch of children) {
                if (ch) el.appendChild(ch);
            }
            return el;
        }

        const THEME_VARS_CSS = `
            :host {
                --ctx-fg: var(--foreground, #ffffff);
                --ctx-fg-2: var(--secondary-foreground, #bcbdc6);
                --ctx-muted: var(--muted-foreground, #87888f);
                --ctx-pill-hover: var(--secondary, rgba(255, 255, 255, 0.075));
                --ctx-pill-active: rgba(255, 255, 255, 0.12);
                --ctx-track: rgba(255, 255, 255, 0.10);
                --ctx-card-bg: var(--card, #131317);
                --ctx-card-border: var(--glass-border, rgba(255, 255, 255, 0.085));
                --ctx-card-highlight: var(--glass-highlight, rgba(255, 255, 255, 0.085));
                --ctx-card-shadow: var(--glass-shadow, 0 20px 44px -12px rgba(0, 0, 0, 0.48), 0 3px 10px -2px rgba(0, 0, 0, 0.30));
                --ctx-divider: var(--border, rgba(255, 255, 255, 0.06));
                --ctx-surface-soft: var(--muted, rgba(255, 255, 255, 0.042));
                --ctx-badge-bg: rgba(255, 255, 255, 0.06);
                --ctx-accent: var(--chart-1, #60a5fa);
                --ctx-ok: var(--success, #7aae66);
                --ctx-warn: var(--warning, #f3c949);
                --ctx-danger: var(--error, #de5555);
                --ctx-idle: rgba(135, 136, 143, 0.65);
                --ctx-tone: var(--ctx-idle);
                font-family: var(--font-family, "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif);
            }
            :host([data-theme="light"]) {
                --ctx-fg: var(--foreground, #111318);
                --ctx-fg-2: var(--secondary-foreground, #4b505c);
                --ctx-muted: var(--muted-foreground, #767b87);
                --ctx-pill-hover: rgba(15, 23, 42, 0.055);
                --ctx-pill-active: rgba(15, 23, 42, 0.095);
                --ctx-track: rgba(15, 23, 42, 0.095);
                --ctx-card-bg: var(--card, #ffffff);
                --ctx-card-border: var(--glass-border, rgba(15, 23, 42, 0.09));
                --ctx-card-highlight: rgba(255, 255, 255, 0.72);
                --ctx-card-shadow: var(--glass-shadow, 0 12px 32px -12px rgba(16, 32, 80, 0.16), 0 2px 6px -2px rgba(16, 32, 80, 0.06));
                --ctx-divider: var(--border, rgba(15, 23, 42, 0.07));
                --ctx-surface-soft: rgba(15, 23, 42, 0.035);
                --ctx-badge-bg: rgba(15, 23, 42, 0.055);
                --ctx-accent: #2f71e3;
                --ctx-ok: #2ea043;
                --ctx-warn: #9a5b00;
                --ctx-danger: #c62828;
                --ctx-idle: rgba(118, 123, 135, 0.62);
            }
            :host([data-level="normal"]) { --ctx-tone: var(--ctx-accent); }
            :host([data-level="warn"]) { --ctx-tone: var(--ctx-warn); }
            :host([data-level="danger"]) { --ctx-tone: var(--ctx-danger); }
            :host([data-level="idle"]) { --ctx-tone: var(--ctx-idle); }
            * { box-sizing: border-box; }
        `;

        const NATIVE_HIDE_STYLE_ID = 'ag-ctx-hide-native-indicator';
        function ensureNativeIndicatorHiddenStyle() {
            if (destroyed) return;
            if (document.getElementById(NATIVE_HIDE_STYLE_ID)) return;
            const hostParent = document.head || document.documentElement;
            if (!hostParent) return;
            const st = document.createElement('style');
            st.id = NATIVE_HIDE_STYLE_ID;
            st.setAttribute('data-kupa-own', '1');
            st.setAttribute('data-ag-localization-skip', 'true');
            // Antigravity 2.38.0+ 原生上下文圆环与本模块重复：开启时纯 CSS 隐藏，关闭开关/卸载时立即无损恢复
            st.textContent = '[data-testid="context-usage-indicator"] { display: none !important; }';
            hostParent.appendChild(st);
        }

        function getPortalMountParent() {
            return document.body || document.documentElement;
        }

        function ensureCardPortal() {
            if (!cardPortal) {
                const portalZ = window.__kupaRuntime?.Z_INDEX?.POPOVER || 2147482960;
                cardPortal = document.createElement('div');
                cardPortal.id = CARD_PORTAL_ID;
                cardPortal.setAttribute('data-kupa-own', '1');
                cardPortal.setAttribute('data-ag-localization-skip', 'true');
                cardPortal.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:visible;z-index:' + portalZ + ';pointer-events:none;';
                cardRoot = cardPortal.attachShadow({ mode: 'open' });

                const styleEl = document.createElement('style');
                styleEl.textContent = `
                    ${THEME_VARS_CSS}
                    .card {
                        pointer-events: auto;
                        position: fixed;
                        z-index: ${portalZ};
                        width: 300px;
                        max-width: calc(100vw - 16px);
                        max-height: calc(100vh - 24px);
                        padding: 12px 14px 13px;
                        border-radius: 12px;
                        background: var(--ctx-card-bg);
                        backdrop-filter: blur(20px) saturate(1.6);
                        -webkit-backdrop-filter: blur(20px) saturate(1.6);
                        border: 1px solid var(--ctx-card-border);
                        box-shadow: inset 0 1px 0 var(--ctx-card-highlight), var(--ctx-card-shadow);
                        color: var(--ctx-fg);
                        font-size: 12px;
                        opacity: 0;
                        transform: translate3d(0, 4px, 0) scale(0.985);
                        transform-origin: bottom right;
                        transition:
                            opacity 140ms cubic-bezier(0.4, 0, 1, 1),
                            transform 140ms cubic-bezier(0.4, 0, 1, 1);
                    }
                    .card::after {
                        content: "";
                        position: absolute;
                        left: 0;
                        right: 0;
                        bottom: -12px;
                        height: 12px;
                        background: transparent;
                    }
                    .card[data-side="below"] {
                        transform-origin: top right;
                        transform: translate3d(0, -4px, 0) scale(0.985);
                    }
                    .card[data-side="below"]::after {
                        bottom: auto;
                        top: -12px;
                    }
                    .card[data-anchor="speed"] {
                        width: 276px;
                        transform-origin: bottom center;
                    }
                    .card[data-anchor="speed"][data-side="below"] {
                        transform-origin: top center;
                    }
                    .card-pane[hidden] { display: none; }
                    .card[data-open="true"] {
                        opacity: 1;
                        transform: translate3d(0, 0, 0) scale(1);
                        transition:
                            opacity 190ms cubic-bezier(0.22, 1, 0.36, 1),
                            transform 190ms cubic-bezier(0.22, 1, 0.36, 1);
                    }
                    .card[data-open="false"] {
                        pointer-events: none;
                    }
                    .card[hidden] { display: none; }
                    .card-head {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        margin-bottom: 12px;
                    }
                    .card-head-left {
                        display: inline-flex;
                        align-items: center;
                        gap: 7px;
                        min-width: 0;
                    }
                    .card-head-right {
                        display: inline-flex;
                        align-items: center;
                        gap: 4px;
                        flex: none;
                    }
                    .card-close {
                        appearance: none;
                        border: 0;
                        margin: 0;
                        width: 20px;
                        height: 20px;
                        padding: 0;
                        border-radius: 6px;
                        background: transparent;
                        color: var(--ctx-muted);
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        cursor: pointer;
                        transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
                    }
                    .card-close:hover { background: var(--ctx-pill-hover); color: var(--ctx-fg); }
                    .card-close:active { transform: scale(0.92); }
                    .card-close[hidden] { display: none; }
                    .card-title {
                        font-size: 12px;
                        font-weight: 500;
                        color: var(--ctx-muted);
                        letter-spacing: 0.01em;
                    }
                    .bd-toggle {
                        appearance: none;
                        border: 0;
                        margin: 0;
                        background: var(--ctx-surface-soft);
                        color: var(--ctx-fg-2);
                        display: inline-flex;
                        align-items: center;
                        gap: 3px;
                        height: 22px;
                        padding: 0 7px;
                        border-radius: 9999px;
                        font: inherit;
                        font-size: 11px;
                        font-weight: 450;
                        cursor: pointer;
                        transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
                    }
                    .bd-toggle:hover,
                    .bd-toggle[aria-expanded="true"] {
                        background: var(--ctx-pill-hover);
                        color: var(--ctx-fg);
                    }
                    .bd-toggle:active { transform: scale(0.95); }
                    .bd-toggle:focus-visible {
                        outline: 1.5px solid var(--primary, #2f71e3);
                        outline-offset: 1px;
                    }
                    .bd-chevron {
                        width: 11px;
                        height: 11px;
                        display: block;
                        flex: none;
                        color: var(--ctx-muted);
                        transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
                    }
                    .bd-toggle[aria-expanded="true"] .bd-chevron {
                        transform: rotate(180deg);
                    }
                    .breakdown-wrap {
                        display: grid;
                        grid-template-rows: 0fr;
                        opacity: 0;
                        transition:
                            grid-template-rows 165ms cubic-bezier(0.4, 0, 1, 1),
                            opacity 125ms cubic-bezier(0.4, 0, 1, 1);
                    }
                    .breakdown-wrap.open {
                        grid-template-rows: 1fr;
                        opacity: 1;
                        transition:
                            grid-template-rows 225ms cubic-bezier(0.22, 1, 0.36, 1),
                            opacity 185ms cubic-bezier(0.22, 1, 0.36, 1);
                    }
                    .breakdown-inner {
                        min-height: 0;
                        overflow: hidden;
                    }
                    .breakdown {
                        max-height: clamp(80px, calc(100vh - 330px), 210px);
                        overflow-y: auto;
                        padding-bottom: 10px;
                        margin-bottom: 11px;
                        border-bottom: 1px solid var(--ctx-divider);
                        display: flex;
                        flex-direction: column;
                        gap: 6px;
                        scrollbar-width: thin;
                        scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
                    }
                    .breakdown::-webkit-scrollbar { width: 5px; }
                    .breakdown::-webkit-scrollbar-track { background: transparent; }
                    .breakdown::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.18); border-radius: 999px; }
                    :host([data-theme="light"]) .breakdown::-webkit-scrollbar-thumb { background: rgba(15, 23, 42, 0.18); }
                    .bd-bar {
                        display: flex;
                        align-items: stretch;
                        gap: 2px;
                        width: 100%;
                        height: 6px;
                        border-radius: 9999px;
                        overflow: hidden;
                        background: var(--ctx-track);
                        margin-bottom: 4px;
                        flex: none;
                    }
                    .bd-bar[hidden] { display: none; }
                    .bd-seg {
                        height: 100%;
                        flex: 0 1 auto;
                        min-width: 2px;
                        border-radius: 1px;
                        transition: width 300ms cubic-bezier(0.22, 1, 0.36, 1);
                    }
                    .bd-seg[data-free="true"] {
                        flex: 1 1 auto;
                        min-width: 0;
                        background: transparent !important;
                    }
                    .bd-list {
                        display: flex;
                        flex-direction: column;
                        gap: 4.5px;
                    }
                    .bd-row {
                        display: grid;
                        grid-template-columns: 7px minmax(0, 1fr) auto 42px;
                        align-items: center;
                        gap: 7px;
                        font-size: 11.5px;
                        line-height: 1.35;
                    }
                    .bd-dot {
                        width: 7px;
                        height: 7px;
                        border-radius: 50%;
                        flex: none;
                    }
                    .bd-name {
                        overflow: hidden;
                        text-overflow: ellipsis;
                        white-space: nowrap;
                        color: var(--ctx-fg-2);
                    }
                    .bd-row[data-free="true"] .bd-name,
                    .bd-row[data-free="true"] .bd-pct {
                        color: var(--ctx-muted);
                    }
                    .bd-tokens {
                        font-variant-numeric: tabular-nums;
                        color: var(--ctx-muted);
                        text-align: right;
                    }
                    .bd-pct {
                        font-variant-numeric: tabular-nums;
                        font-weight: 500;
                        color: var(--ctx-fg);
                        text-align: right;
                    }
                    .bd-empty {
                        font-size: 11.5px;
                        color: var(--ctx-muted);
                        padding: 2px 0;
                    }
                    .state-badge {
                        font-size: 10.5px;
                        font-weight: 500;
                        padding: 1.5px 7px;
                        border-radius: 9999px;
                        background: color-mix(in srgb, var(--ctx-tone) 13%, transparent);
                        color: var(--ctx-tone);
                    }
                    .card-body {
                        display: flex;
                        align-items: center;
                        gap: 15px;
                    }
                    .big-gauge-wrap {
                        position: relative;
                        width: 58px;
                        height: 58px;
                        flex: none;
                    }
                    .big-gauge {
                        width: 58px;
                        height: 58px;
                        display: block;
                    }
                    .big-track {
                        fill: none;
                        stroke: var(--ctx-track);
                        stroke-width: 3.4;
                    }
                    .big-arc {
                        fill: none;
                        stroke: var(--ctx-tone);
                        stroke-width: 3.4;
                        stroke-linecap: round;
                        transition: stroke-dashoffset 280ms cubic-bezier(0.22, 1, 0.36, 1), stroke 180ms ease;
                    }
                    .big-center {
                        position: absolute;
                        inset: 0;
                        display: flex;
                        flex-direction: column;
                        align-items: center;
                        justify-content: center;
                    }
                    .big-pct {
                        font-size: 13px;
                        font-weight: 600;
                        color: var(--ctx-fg);
                        font-variant-numeric: tabular-nums;
                        letter-spacing: -0.02em;
                        line-height: 1.15;
                    }
                    .big-sub {
                        font-size: 9.5px;
                        color: var(--ctx-muted);
                        margin-top: 1px;
                    }
                    .stats {
                        flex: 1;
                        min-width: 0;
                        display: grid;
                        gap: 6px;
                    }
                    .stat-row {
                        display: flex;
                        align-items: baseline;
                        justify-content: space-between;
                        gap: 8px;
                    }
                    .stat-label {
                        font-size: 11.5px;
                        color: var(--ctx-muted);
                        white-space: nowrap;
                    }
                    .stat-value {
                        font-size: 12px;
                        font-weight: 500;
                        color: var(--ctx-fg);
                        font-variant-numeric: tabular-nums;
                        text-align: right;
                    }
                    .card-foot {
                        margin-top: 12px;
                        padding-top: 10px;
                        border-top: 1px solid var(--ctx-divider);
                        display: grid;
                        gap: 6px;
                    }
                    .foot-row {
                        display: flex;
                        align-items: baseline;
                        justify-content: space-between;
                        gap: 10px;
                        font-size: 11.5px;
                    }
                    .foot-row[hidden] { display: none; }
                    .foot-row .stat-value {
                        font-size: 11.5px;
                        font-weight: 450;
                        color: var(--ctx-fg-2);
                        overflow: hidden;
                        text-overflow: ellipsis;
                        white-space: nowrap;
                        max-width: 196px;
                    }
                    .speed-badge[data-tone="running"] {
                        background: color-mix(in srgb, var(--ctx-accent) 14%, transparent);
                        color: var(--ctx-accent);
                    }
                    .speed-badge[data-tone="ready"] {
                        background: color-mix(in srgb, var(--ctx-ok) 14%, transparent);
                        color: var(--ctx-ok);
                    }
                    .speed-badge[data-tone="idle"] {
                        background: color-mix(in srgb, var(--ctx-idle) 16%, transparent);
                        color: var(--ctx-muted);
                    }
                    .speed-hero {
                        display: flex;
                        align-items: center;
                        gap: 14px;
                    }
                    .speed-hero-main {
                        min-width: 86px;
                        min-height: 58px;
                        padding: 7px 10px;
                        border-radius: 10px;
                        background: var(--ctx-surface-soft);
                        display: flex;
                        flex-direction: column;
                        align-items: center;
                        justify-content: center;
                        gap: 3px;
                        flex: none;
                    }
                    .speed-big-line {
                        display: inline-flex;
                        align-items: baseline;
                        gap: 2.5px;
                        white-space: nowrap;
                    }
                    .speed-big-num {
                        font-size: 20px;
                        font-weight: 600;
                        color: var(--ctx-fg);
                        font-variant-numeric: tabular-nums;
                        letter-spacing: -0.025em;
                        line-height: 1.05;
                    }
                    .speed-big-unit {
                        font-size: 10.5px;
                        font-weight: 450;
                        color: var(--ctx-muted);
                    }
                    .speed-big-unit[hidden] { display: none; }
                    .speed-big-sub {
                        font-size: 9.5px;
                        color: var(--ctx-muted);
                        line-height: 1.1;
                    }
                    .speed-trend {
                        margin-top: 11px;
                        padding-top: 9px;
                        border-top: 1px solid var(--ctx-divider);
                    }
                    .speed-trend[hidden] { display: none; }
                    .speed-trend-head {
                        display: flex;
                        align-items: baseline;
                        justify-content: space-between;
                        gap: 8px;
                        margin-bottom: 6px;
                    }
                    .speed-trend-label {
                        font-size: 11px;
                        color: var(--ctx-muted);
                    }
                    .speed-trend-peak {
                        font-size: 11px;
                        font-weight: 450;
                        color: var(--ctx-fg-2);
                        font-variant-numeric: tabular-nums;
                    }
                    .speed-bars {
                        display: flex;
                        align-items: flex-end;
                        gap: 4px;
                        height: 24px;
                    }
                    .speed-bar {
                        flex: 1 1 0;
                        min-width: 4px;
                        max-width: 30px;
                        min-height: 3px;
                        border-radius: 3px 3px 1px 1px;
                        background: color-mix(in srgb, var(--ctx-accent) 34%, transparent);
                        transition: height 240ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms ease;
                    }
                    .speed-bar[data-latest="true"] {
                        background: var(--ctx-accent);
                    }
                    .speed-bar:hover {
                        background: var(--ctx-fg);
                    }
                    @media (prefers-reduced-motion: reduce) {
                        *, *::before, *::after {
                            animation-duration: 0.01ms !important;
                            transition-duration: 0.01ms !important;
                        }
                    }
                `;

                const ctxPane = h(
                    'div',
                    { class: 'card-pane', id: 'ctx-pane' },
                    h(
                        'div',
                        { class: 'breakdown-wrap', id: 'card-breakdown-wrap' },
                        h(
                            'div',
                            { class: 'breakdown-inner' },
                            h(
                                'div',
                                { class: 'breakdown', id: 'card-breakdown' },
                                h('div', { class: 'bd-bar', id: 'bd-bar', hidden: '' }),
                                h('div', { class: 'bd-list', id: 'bd-categories' }),
                                h('div', { class: 'bd-empty', id: 'bd-note', hidden: '' }, '')
                            )
                        )
                    ),
                    h(
                        'div',
                        { class: 'card-head' },
                        h(
                            'div',
                            { class: 'card-head-left' },
                            h('span', { class: 'card-title' }, '上下文窗口'),
                            h('span', { class: 'state-badge', id: 'card-badge' }, '等待对话')
                        ),
                        h(
                            'div',
                            { class: 'card-head-right' },
                            h(
                                'button',
                                {
                                    type: 'button',
                                    class: 'bd-toggle',
                                    id: 'card-breakdown-toggle',
                                    'aria-expanded': 'false',
                                    'aria-label': '展开上下文分类构成',
                                    title: '展开上下文分类构成',
                                },
                                h('span', { id: 'bd-toggle-text' }, '构成'),
                                svgEl(
                                    'svg',
                                    { class: 'bd-chevron', viewBox: '0 0 12 12', 'aria-hidden': 'true' },
                                    svgEl('path', {
                                        d: 'M2.5 7.5L6 4l3.5 3.5',
                                        fill: 'none',
                                        stroke: 'currentColor',
                                        'stroke-width': '1.5',
                                        'stroke-linecap': 'round',
                                        'stroke-linejoin': 'round',
                                    })
                                )
                            ),
                            h(
                                'button',
                                {
                                    type: 'button',
                                    class: 'card-close',
                                    id: 'card-close-btn',
                                    'aria-label': '关闭详情卡片',
                                    title: '已固定 · 点击关闭 (Esc)',
                                    hidden: '',
                                },
                                svgEl(
                                    'svg',
                                    { width: '11', height: '11', viewBox: '0 0 12 12', 'aria-hidden': 'true' },
                                    svgEl('path', {
                                        d: 'M3 3l6 6M9 3l-6 6',
                                        fill: 'none',
                                        stroke: 'currentColor',
                                        'stroke-width': '1.6',
                                        'stroke-linecap': 'round',
                                    })
                                )
                            )
                        )
                    ),
                    h(
                        'div',
                        { class: 'card-body' },
                        h(
                            'div',
                            { class: 'big-gauge-wrap' },
                            svgEl(
                                'svg',
                                { class: 'big-gauge', viewBox: '0 0 58 58', 'aria-hidden': 'true' },
                                svgEl('circle', {
                                    class: 'big-track',
                                    cx: '29',
                                    cy: '29',
                                    r: String(BIG_R),
                                }),
                                svgEl('circle', {
                                    class: 'big-arc',
                                    id: 'big-arc',
                                    cx: '29',
                                    cy: '29',
                                    r: String(BIG_R),
                                    'stroke-dasharray': `${BIG_C.toFixed(2)}`,
                                    'stroke-dashoffset': `${BIG_C.toFixed(2)}`,
                                    transform: 'rotate(-90 29 29)',
                                })
                            ),
                            h(
                                'div',
                                { class: 'big-center' },
                                h('span', { class: 'big-pct', id: 'card-pct' }, '--'),
                                h('span', { class: 'big-sub' }, '已用')
                            )
                        ),
                        h(
                            'div',
                            { class: 'stats' },
                            h('div', { class: 'stat-row' }, h('span', { class: 'stat-label' }, '已用 Token'), h('span', { class: 'stat-value', id: 'card-used' }, '—')),
                            h('div', { class: 'stat-row' }, h('span', { class: 'stat-label' }, '剩余可用'), h('span', { class: 'stat-value', id: 'card-rem' }, '—')),
                            h('div', { class: 'stat-row' }, h('span', { class: 'stat-label' }, '窗口上限'), h('span', { class: 'stat-value', id: 'card-max' }, '—'))
                        )
                    ),
                    h(
                        'div',
                        { class: 'card-foot' },
                        h('div', { class: 'foot-row' }, h('span', { class: 'stat-label' }, '当前模型'), h('span', { class: 'stat-value', id: 'card-model', title: '' }, '—')),
                        h('div', { class: 'foot-row' }, h('span', { class: 'stat-label' }, '本次缓存'), h('span', { class: 'stat-value', id: 'card-cache-last', title: '' }, '—')),
                        h('div', { class: 'foot-row' }, h('span', { class: 'stat-label' }, '累计缓存'), h('span', { class: 'stat-value', id: 'card-cache-total', title: '' }, '—'))
                    )
                );

                const speedPane = h(
                    'div',
                    { class: 'card-pane', id: 'speed-pane', hidden: '' },
                    h(
                        'div',
                        { class: 'card-head' },
                        h(
                            'div',
                            { class: 'card-head-left' },
                            h('span', { class: 'card-title' }, '生成速率'),
                            h('span', { class: 'state-badge speed-badge', id: 'speed-badge', 'data-tone': 'idle' }, '待采样')
                        ),
                        h(
                            'div',
                            { class: 'card-head-right' },
                            h(
                                'button',
                                {
                                    type: 'button',
                                    class: 'card-close',
                                    id: 'speed-close-btn',
                                    'aria-label': '关闭速率详情',
                                    title: '已固定 · 点击关闭 (Esc)',
                                    hidden: '',
                                },
                                svgEl(
                                    'svg',
                                    { width: '11', height: '11', viewBox: '0 0 12 12', 'aria-hidden': 'true' },
                                    svgEl('path', {
                                        d: 'M3 3l6 6M9 3l-6 6',
                                        fill: 'none',
                                        stroke: 'currentColor',
                                        'stroke-width': '1.6',
                                        'stroke-linecap': 'round',
                                    })
                                )
                            )
                        )
                    ),
                    h(
                        'div',
                        { class: 'speed-hero' },
                        h(
                            'div',
                            { class: 'speed-hero-main' },
                            h(
                                'div',
                                { class: 'speed-big-line' },
                                h('span', { class: 'speed-big-num', id: 'speed-big-num' }, '--'),
                                h('span', { class: 'speed-big-unit', id: 'speed-big-unit', hidden: '' }, 't/s')
                            ),
                            h('span', { class: 'speed-big-sub', id: 'speed-big-sub' }, '最近输出')
                        ),
                        h(
                            'div',
                            { class: 'stats' },
                            h('div', { class: 'stat-row' }, h('span', { class: 'stat-label' }, '会话均速'), h('span', { class: 'stat-value', id: 'speed-avg', title: '' }, '—')),
                            h('div', { class: 'stat-row' }, h('span', { class: 'stat-label' }, '首字延迟'), h('span', { class: 'stat-value', id: 'speed-ttft', title: '' }, '—')),
                            h('div', { class: 'stat-row' }, h('span', { class: 'stat-label' }, '流式耗时'), h('span', { class: 'stat-value', id: 'speed-dur', title: '' }, '—'))
                        )
                    ),
                    h(
                        'div',
                        { class: 'speed-trend', id: 'speed-trend', hidden: '' },
                        h(
                            'div',
                            { class: 'speed-trend-head' },
                            h('span', { class: 'speed-trend-label' }, '近期走势'),
                            h('span', { class: 'speed-trend-peak', id: 'speed-peak' }, '')
                        ),
                        h('div', { class: 'speed-bars', id: 'speed-bars' })
                    ),
                    h(
                        'div',
                        { class: 'card-foot' },
                        h('div', { class: 'foot-row' }, h('span', { class: 'stat-label' }, '最近输出'), h('span', { class: 'stat-value', id: 'speed-last-out', title: '' }, '—')),
                        h('div', { class: 'foot-row' }, h('span', { class: 'stat-label' }, '最近思考'), h('span', { class: 'stat-value', id: 'speed-thinking', title: '' }, '—')),
                        h('div', { class: 'foot-row', id: 'speed-session-row', hidden: '' }, h('span', { class: 'stat-label' }, '会话累计'), h('span', { class: 'stat-value', id: 'speed-session-total', title: '' }, '—'))
                    )
                );

                const card = h(
                    'section',
                    { class: 'card', id: 'ctx-card', role: 'dialog', 'aria-label': '上下文窗口详情', hidden: '', 'data-open': 'false' },
                    ctxPane,
                    speedPane
                );

                const wrap = h('div', { class: 'ctx-portal-wrap', 'data-ag-localization-skip': 'true' }, card);
                cardRoot.appendChild(styleEl);
                cardRoot.appendChild(wrap);

                cardRoot.getElementById('card-breakdown-toggle').addEventListener('click', (e) => {
                    e.stopPropagation();
                    breakdownOpen = !breakdownOpen;
                    pinnedOpen = true;
                    updateCardVisibility();
                });
                cardRoot.getElementById('card-close-btn').addEventListener('click', (e) => {
                    e.stopPropagation();
                    closeCard();
                });
                cardRoot.getElementById('speed-close-btn').addEventListener('click', (e) => {
                    e.stopPropagation();
                    closeCard();
                });

                card.addEventListener('pointerenter', () => {
                    clearTimeout(closeTimer);
                });
                card.addEventListener('pointerleave', () => {
                    scheduleHoverClose();
                });
                cardRoot.addEventListener('pointerdown', (e) => e.stopPropagation());
                cardRoot.addEventListener('click', (e) => e.stopPropagation());
            }

            const mountParent = getPortalMountParent();
            if (mountParent && cardPortal.parentElement !== mountParent) {
                mountParent.appendChild(cardPortal);
            }
        }

        function createInstance(comp) {
            const host = document.createElement('div');
            host.className = RING_HOST_CLASS;
            host.setAttribute('data-kupa-own', '1');
            host.setAttribute('data-ag-ctx-role', 'ring');
            host.setAttribute('data-ag-localization-skip', 'true');
            host.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;min-width:0;position:relative;margin-right:2px;';

            const root = host.attachShadow({ mode: 'open' });
            const styleEl = document.createElement('style');
            styleEl.textContent = `
                ${THEME_VARS_CSS}
                :host([data-compact="hidden"]) { display: none !important; }
                .trigger {
                    display: inline-flex;
                    align-items: center;
                    gap: 3px;
                    height: 28px;
                    padding: 0 5px 0 3px;
                    border: 0;
                    border-radius: 9999px;
                    background: transparent;
                    color: var(--ctx-fg-2);
                    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
                    font-size: 12px;
                    font-weight: 350;
                    font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
                    line-height: 16px;
                    letter-spacing: normal;
                    cursor: pointer;
                    user-select: none;
                    transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
                }
                .trigger:hover,
                .trigger[aria-expanded="true"] {
                    background: var(--ctx-pill-hover);
                    color: var(--ctx-fg);
                }
                .trigger:active { background: var(--ctx-pill-active); transform: scale(0.96); }
                .trigger:focus-visible {
                    outline: 1.5px solid var(--primary, #2f71e3);
                    outline-offset: 1px;
                }
                :host([data-compact="icon"]) .trigger {
                    width: 28px;
                    padding: 0;
                    justify-content: center;
                }
                :host([data-compact="icon"]) .pct-text { display: none; }
                .mini-gauge {
                    width: 14px;
                    height: 14px;
                    flex: none;
                    display: block;
                }
                .mini-track {
                    fill: none;
                    stroke: rgba(255, 255, 255, 0.18);
                    stroke-width: 1.4;
                }
                :host([data-theme="light"]) .mini-track {
                    stroke: rgba(15, 23, 42, 0.14);
                }
                .mini-arc {
                    fill: none;
                    stroke: currentColor;
                    opacity: 0.88;
                    stroke-width: 1.4;
                    stroke-linecap: round;
                    transition: stroke-dashoffset 280ms cubic-bezier(0.22, 1, 0.36, 1), stroke 180ms ease, opacity 140ms ease;
                }
                .trigger:hover .mini-arc,
                .trigger[aria-expanded="true"] .mini-arc {
                    opacity: 1;
                }
                .pct-text {
                    font-variant-numeric: tabular-nums;
                    font-weight: 350;
                    font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
                    color: inherit;
                    transition: color 160ms ease;
                }
                :host([data-level="idle"]) .pct-text { color: var(--ctx-muted); }
                @media (prefers-reduced-motion: reduce) {
                    .trigger, .mini-arc, .pct-text { transition: none !important; }
                }
            `;

            const trigger = h(
                'button',
                { type: 'button', class: 'trigger', id: 'ctx-trigger', 'aria-label': '上下文窗口占用', 'aria-expanded': 'false' },
                svgEl(
                    'svg',
                    { class: 'mini-gauge', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
                    svgEl('circle', {
                        class: 'mini-track',
                        cx: '8',
                        cy: '8',
                        r: String(RING_R),
                    }),
                    svgEl('circle', {
                        class: 'mini-arc',
                        id: 'mini-arc',
                        cx: '8',
                        cy: '8',
                        r: String(RING_R),
                        'stroke-dasharray': `${RING_C.toFixed(2)}`,
                        'stroke-dashoffset': `${RING_C.toFixed(2)}`,
                        transform: 'rotate(-90 8 8)',
                    })
                ),
                h('span', { class: 'pct-text', id: 'mini-pct' }, '--')
            );
            const wrap = h('div', { class: 'ctx-wrap', 'data-ag-localization-skip': 'true' }, trigger);
            root.appendChild(styleEl);
            root.appendChild(wrap);

            const speedHost = document.createElement('div');
            speedHost.className = SPEED_HOST_CLASS;
            speedHost.setAttribute('data-kupa-own', '1');
            speedHost.setAttribute('data-ag-ctx-role', 'speed');
            speedHost.setAttribute('data-ag-localization-skip', 'true');
            speedHost.setAttribute('data-theme', detectDarkTheme(comp.box) ? 'dark' : 'light');
            speedHost.setAttribute('data-empty', 'true');
            speedHost.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;min-width:0;position:relative;margin:0;';

            const speedRoot = speedHost.attachShadow({ mode: 'open' });
            const speedStyle = document.createElement('style');
            speedStyle.textContent = `
                ${THEME_VARS_CSS}
                :host([data-compact="hidden"]),
                :host([data-empty="true"]) { display: none !important; }
                :host([data-compact="brief"]) .speed-unit { display: none; }
                .ctx-speed-wrap { display: inline-flex; align-items: center; }
                .speed-pill {
                    appearance: none;
                    border: 0;
                    margin: 0;
                    background: transparent;
                    color: var(--ctx-fg-2);
                    display: inline-flex;
                    align-items: center;
                    gap: 3px;
                    height: 28px;
                    padding: 0 2px 0 5px;
                    border-radius: 9999px;
                    cursor: pointer;
                    font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
                    font-size: 12px;
                    font-weight: 350;
                    font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
                    line-height: 16px;
                    letter-spacing: normal;
                    font-variant-numeric: tabular-nums;
                    white-space: nowrap;
                    user-select: none;
                    transition: background-color 140ms cubic-bezier(0.2, 0, 0, 1), color 140ms cubic-bezier(0.2, 0, 0, 1), transform 90ms cubic-bezier(0.2, 0, 0, 1);
                }
                .speed-pill:hover,
                .speed-pill[aria-expanded="true"] {
                    background: var(--ctx-pill-hover);
                    color: var(--ctx-fg);
                }
                .speed-pill:active { background: var(--ctx-pill-active); transform: scale(0.96); }
                .speed-pill:focus-visible {
                    outline: 1.5px solid var(--primary, #2f71e3);
                    outline-offset: 1px;
                }
                .speed-icon {
                    width: 14px;
                    height: 14px;
                    flex: none;
                    display: block;
                    color: currentColor;
                    opacity: 0.84;
                    transition: opacity 140ms ease;
                }
                .speed-pill:hover .speed-icon,
                .speed-pill[aria-expanded="true"] .speed-icon {
                    opacity: 1;
                }
                :host([data-running="true"]) .speed-icon {
                    animation: agCtxPulse 1.8s ease-in-out infinite;
                }
                .speed-val {
                    display: inline-flex;
                    align-items: baseline;
                    gap: 2px;
                    color: inherit;
                }
                .speed-num {
                    color: inherit;
                    font-size: 12px;
                    font-weight: 350;
                    font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
                }
                .speed-unit {
                    color: inherit;
                    font-size: 11px;
                    font-weight: 350;
                    font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
                    opacity: 0.66;
                }
                .speed-unit[hidden] { display: none; }
                @keyframes agCtxPulse {
                    0%, 100% { opacity: 0.88; }
                    50% { opacity: 0.50; }
                }
                @media (prefers-reduced-motion: reduce) {
                    .speed-pill, .speed-icon { transition: none !important; animation: none !important; }
                }
            `;

            const speedTrigger = h(
                'button',
                {
                    type: 'button',
                    class: 'speed-pill',
                    id: 'speed-trigger',
                    'aria-label': '模型生成速率与首字耗时',
                    'aria-expanded': 'false',
                },
                svgEl(
                    'svg',
                    {
                        class: 'speed-icon',
                        viewBox: '0 0 16 16',
                        fill: 'none',
                        stroke: 'currentColor',
                        'stroke-width': '1.4',
                        'stroke-linecap': 'round',
                        'stroke-linejoin': 'round',
                        'aria-hidden': 'true',
                    },
                    svgEl('path', { d: 'M9.2 2.1 3.7 9.1h4.2l-.9 4.8 5.5-7H8.3l.9-4.8Z' })
                ),
                h(
                    'span',
                    { class: 'speed-val' },
                    h('span', { class: 'speed-num', id: 'speed-num' }, '--'),
                    h('span', { class: 'speed-unit', id: 'speed-unit', hidden: '' }, 't/s')
                )
            );
            const speedWrap = h('div', { class: 'ctx-speed-wrap', 'data-ag-localization-skip': 'true' }, speedTrigger);
            speedRoot.appendChild(speedStyle);
            speedRoot.appendChild(speedWrap);

            const inst = {
                box: comp.box,
                comp,
                host,
                root,
                speedHost,
                speedRoot,
                conversationId: null,
                latestPayload: null,
                lastFetchAt: 0,
                lastToolbarWidth: -1,
                lastBadgeSig: '',
                lastCardSig: '',
                isFetching: false,
                fetchEpoch: 0,
                resizeObserver: null,
            };

            bindCardTrigger(inst, trigger, 'ring');
            root.addEventListener('pointerdown', (e) => e.stopPropagation());
            root.addEventListener('click', (e) => e.stopPropagation());

            bindCardTrigger(inst, speedTrigger, 'speed');
            speedRoot.addEventListener('pointerdown', (e) => e.stopPropagation());
            speedRoot.addEventListener('click', (e) => e.stopPropagation());

            return inst;
        }

        function ensureInstanceUi(inst, comp) {
            inst.comp = comp;
            const { host, speedHost } = inst;

            let ringMoved = false;
            const parent = comp.mountParent;
            const targetBefore = comp.beforeNode && comp.beforeNode.parentElement === parent ? comp.beforeNode : null;
            const targetAfter = comp.afterNode && comp.afterNode.parentElement === parent ? comp.afterNode : null;
            if (targetAfter) {
                let cur = host.previousElementSibling;
                while (cur && cur !== targetAfter && (cur === speedHost || (cur.hasAttribute && cur.hasAttribute('data-kupa-quota-badge')))) {
                    cur = cur.previousElementSibling;
                }
                if (host.parentElement !== parent || cur !== targetAfter) {
                    parent.insertBefore(host, targetAfter.nextSibling);
                    ringMoved = true;
                }
            } else if (targetBefore) {
                if (host.parentElement !== parent || host.nextElementSibling !== targetBefore) {
                    parent.insertBefore(host, targetBefore);
                    ringMoved = true;
                }
            } else if (host.parentElement !== parent) {
                parent.appendChild(host);
                ringMoved = true;
            }

            // 速度微标统一紧贴三指标最左侧（[speed] [quota] [ring] [permissions]），与配额徽标零 DOM 争抢
            let speedMoved = false;
            if (parent && parent.isConnected && host.parentElement === parent) {
                let quotaSib = null;
                for (const ch of parent.children) {
                    if (ch && ch.hasAttribute && ch.hasAttribute('data-kupa-quota-badge')) {
                        quotaSib = ch;
                        break;
                    }
                }
                const speedBefore = quotaSib || host;
                if (speedHost.parentElement !== parent || speedHost.nextElementSibling !== speedBefore) {
                    parent.insertBefore(speedHost, speedBefore);
                    speedMoved = true;
                }
            } else if (speedHost.isConnected) {
                speedHost.remove();
                speedMoved = true;
            }

            if (speedMoved || ringMoved || !inst.resizeObserver) {
                observeToolbar(inst, comp);
            }
            return Boolean(speedMoved || ringMoved);
        }

        function bindCardTrigger(inst, btn, anchorName) {
            btn.addEventListener('pointerenter', () => {
                clearTimeout(closeTimer);
                if (pinnedOpen) return;
                clearTimeout(hoverTimer);
                const switchingOpen = Boolean(hoverOpen && activeInst === inst && activeAnchor !== anchorName);
                hoverTimer = setTimeout(() => {
                    activeInst = inst;
                    activeAnchor = anchorName;
                    hoverOpen = true;
                    updateCardVisibility();
                }, switchingOpen ? 90 : 200);
            });
            btn.addEventListener('pointerleave', () => {
                clearTimeout(hoverTimer);
                scheduleHoverClose();
            });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                clearTimeout(hoverTimer);
                clearTimeout(closeTimer);
                if (pinnedOpen && activeInst === inst && activeAnchor === anchorName) {
                    pinnedOpen = false;
                    hoverOpen = false;
                } else {
                    activeInst = inst;
                    activeAnchor = anchorName;
                    pinnedOpen = true;
                }
                updateCardVisibility();
            });
        }

        function closeCard() {
            pinnedOpen = false;
            hoverOpen = false;
            updateCardVisibility();
        }

        function scheduleHoverClose() {
            clearTimeout(closeTimer);
            closeTimer = setTimeout(() => {
                hoverOpen = false;
                updateCardVisibility();
            }, 220);
        }

        function getActiveAnchorTrigger() {
            if (!activeInst) return { mode: 'ring', el: null };
            const useSpeed = Boolean(
                activeAnchor === 'speed' &&
                activeInst.speedHost &&
                activeInst.speedHost.isConnected &&
                activeInst.speedHost.getAttribute('data-compact') !== 'hidden' &&
                activeInst.speedHost.getAttribute('data-empty') !== 'true'
            );
            return {
                mode: useSpeed ? 'speed' : 'ring',
                el: useSpeed
                    ? activeInst.speedRoot.getElementById('speed-trigger')
                    : activeInst.root.getElementById('ctx-trigger'),
            };
        }

        function updateCardVisibility(skipFetch = false) {
            ensureCardPortal();
            const card = cardRoot ? cardRoot.getElementById('ctx-card') : null;
            if (!card) return;
            const anchor = getActiveAnchorTrigger();
            const canShow = Boolean(
                activeInst &&
                activeInst.host.isConnected &&
                anchor.el &&
                (anchor.mode === 'speed' || activeInst.host.getAttribute('data-compact') !== 'hidden')
            );
            const open = Boolean((pinnedOpen || hoverOpen) && canShow);

            for (const inst of instances.values()) {
                const isThisInst = open && inst === activeInst;
                inst.root.getElementById('ctx-trigger').setAttribute('aria-expanded', String(isThisInst && anchor.mode === 'ring'));
                inst.speedRoot.getElementById('speed-trigger').setAttribute('aria-expanded', String(isThisInst && anchor.mode === 'speed'));
            }

            const closeBtn = cardRoot.getElementById('card-close-btn');
            const speedCloseBtn = cardRoot.getElementById('speed-close-btn');
            const ctxPane = cardRoot.getElementById('ctx-pane');
            const speedPane = cardRoot.getElementById('speed-pane');
            if (closeBtn) closeBtn.hidden = !pinnedOpen;
            if (speedCloseBtn) speedCloseBtn.hidden = !pinnedOpen;
            if (ctxPane) ctxPane.hidden = anchor.mode !== 'ring';
            if (speedPane) speedPane.hidden = anchor.mode !== 'speed';
            card.setAttribute('data-anchor', anchor.mode);
            card.setAttribute('aria-label', anchor.mode === 'speed' ? '模型生成速率详情' : '上下文窗口详情');

            clearTimeout(cardHideTimer);
            if (open) {
                try {
                    window.dispatchEvent(new CustomEvent(POPOVER_OPEN_EVENT, { detail: { source: 'ctx' } }));
                } catch {}
                card.hidden = false;
                renderPortalCard(activeInst);
                positionCard();
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => {
                        if (pinnedOpen || hoverOpen) card.setAttribute('data-open', 'true');
                    });
                } else {
                    card.setAttribute('data-open', 'true');
                }
            } else {
                card.setAttribute('data-open', 'false');
                if (prefersReducedMotion()) {
                    card.hidden = true;
                } else {
                    cardHideTimer = setTimeout(() => {
                        if (!pinnedOpen && !hoverOpen) card.hidden = true;
                    }, 155);
                }
            }
        }

        function positionCard() {
            if (!cardRoot) return;
            const card = cardRoot.getElementById('ctx-card');
            if (!card || card.hidden) return;
            const anchor = getActiveAnchorTrigger();
            if (!anchor.el || !anchor.el.isConnected) {
                card.setAttribute('data-open', 'false');
                card.hidden = true;
                return;
            }
            const tr = anchor.el.getBoundingClientRect();
            const cw = card.offsetWidth || (anchor.mode === 'speed' ? 276 : 300);
            const ch = card.offsetHeight || 205;
            const idealLeft = anchor.mode === 'ring' ? (tr.right - cw) : (tr.left + tr.width / 2 - cw / 2);
            const left = Math.min(Math.max(8, idealLeft), Math.max(8, window.innerWidth - cw - 8));
            card.style.left = `${Math.round(left)}px`;

            // 默认使用 bottom 锚定在触发器上方 8px，展开「构成」时卡片底边稳如磐石、丝滑向上生长，绝不抽搐！
            const spaceAbove = tr.top - 8;
            if (spaceAbove >= Math.min(ch, 210) || tr.bottom + 210 > window.innerHeight) {
                const bottomPx = Math.max(8, window.innerHeight - tr.top + 8);
                card.style.top = 'auto';
                card.style.bottom = `${Math.round(bottomPx)}px`;
                card.setAttribute('data-side', 'above');
            } else {
                const topPx = Math.min(Math.max(8, window.innerHeight - ch - 8), tr.bottom + 8);
                card.style.bottom = 'auto';
                card.style.top = `${Math.round(topPx)}px`;
                card.setAttribute('data-side', 'below');
            }
        }

        function observeToolbar(inst, comp) {
            if (inst.resizeObserver) inst.resizeObserver.disconnect();
            if (typeof ResizeObserver !== 'function') return;
            inst.resizeObserver = new ResizeObserver(() => {
                fitInstanceLayout(inst);
                if (inst === activeInst) positionCard();
            });
            // 仅观察外层固定宽度的工具栏与（回退模式下的）左组，严禁观察承载微标的 mountParent 自身以免触发 ResizeObserver 自激抖动
            if (comp.toolbar) inst.resizeObserver.observe(comp.toolbar);
            if (comp.leftGroup && comp.mountParent === comp.leftGroup) {
                inst.resizeObserver.observe(comp.leftGroup);
            }
        }

        function setAttrIfChanged(el, attr, val) {
            if (!el) return;
            if (!val) {
                if (el.hasAttribute(attr)) el.removeAttribute(attr);
            } else if (el.getAttribute(attr) !== val) {
                el.setAttribute(attr, val);
            }
        }

        function fitInstanceLayout(inst) {
            const { host, speedHost, comp } = inst;
            if (!host || !comp || !comp.toolbar || !comp.toolbar.isConnected) return;
            const dark = detectDarkTheme(comp.box);
            const themeVal = dark ? 'dark' : 'light';
            const prevHostCompact = host.getAttribute('data-compact') || '';
            const prevSpeedCompact = speedHost && speedHost.isConnected ? (speedHost.getAttribute('data-compact') || '') : '';
            setAttrIfChanged(host, 'data-theme', themeVal);

            const tbWidth = comp.toolbar.clientWidth || 0;
            inst.lastToolbarWidth = tbWidth;
            const lg = comp.leftGroup;
            const inLeft = Boolean(lg && comp.mountParent === lg);

            let nextSpeedCompact = '';
            let nextHostCompact = '';

            if (!inLeft) {
                // 现代底栏布局（位于权限按钮左侧）纯按工具栏宽度计算，严禁先删后加 data-compact 导致每轮轮询微抖
                if (speedHost && speedHost.isConnected) {
                    setAttrIfChanged(speedHost, 'data-theme', themeVal);
                    if (tbWidth > 0 && tbWidth < 330) nextSpeedCompact = 'hidden';
                    else if (tbWidth > 0 && tbWidth < 460) nextSpeedCompact = 'brief';
                    setAttrIfChanged(speedHost, 'data-compact', nextSpeedCompact);
                }
                if (tbWidth > 0 && tbWidth < 190) nextHostCompact = 'hidden';
                else if (tbWidth > 0 && tbWidth < 310) nextHostCompact = 'icon';
                setAttrIfChanged(host, 'data-compact', nextHostCompact);
            } else {
                host.removeAttribute('data-compact');
                const isWrappedBelowModel = (el) => {
                    if (!el || !el.isConnected || !comp.modelBtn || !comp.modelBtn.isConnected) return false;
                    const mr = comp.modelBtn.getBoundingClientRect();
                    const er = el.getBoundingClientRect();
                    return er.width > 0 && mr.height > 0 && er.top >= mr.bottom - 2;
                };
                const leftOverflow = () => Boolean(lg && lg.isConnected && lg.scrollWidth > lg.clientWidth + 2);

                if (speedHost && speedHost.isConnected) {
                    setAttrIfChanged(speedHost, 'data-theme', themeVal);
                    speedHost.removeAttribute('data-compact');
                    const speedLeftOverflow = Boolean(isWrappedBelowModel(speedHost) || leftOverflow());
                    if ((tbWidth > 0 && tbWidth < 460) || speedLeftOverflow) {
                        nextSpeedCompact = 'brief';
                        speedHost.setAttribute('data-compact', 'brief');
                        if ((tbWidth > 0 && tbWidth < 330) || isWrappedBelowModel(speedHost) || leftOverflow()) {
                            nextSpeedCompact = 'hidden';
                            speedHost.setAttribute('data-compact', 'hidden');
                        }
                    }
                }

                const wrapped = () => Boolean(isWrappedBelowModel(host));
                const ringLeftOverflow = () => Boolean(leftOverflow());
                const needCompact = (tbWidth > 0 && tbWidth < 310) || wrapped() || ringLeftOverflow();
                if (needCompact) {
                    nextHostCompact = 'icon';
                    host.setAttribute('data-compact', 'icon');
                    if ((tbWidth > 0 && tbWidth < 190) || wrapped() || ringLeftOverflow()) {
                        nextHostCompact = 'hidden';
                        host.setAttribute('data-compact', 'hidden');
                    }
                }
            }

            if (inst === activeInst && (pinnedOpen || hoverOpen)) {
                if (prevHostCompact !== nextHostCompact || prevSpeedCompact !== nextSpeedCompact) {
                    updateCardVisibility(true);
                } else {
                    positionCard();
                }
            }
        }

        function computeStatusState(payload) {
            const ctx = payload && payload.context;
            const hasRatio = Boolean(ctx && typeof ctx.usedFraction === 'number' && Number.isFinite(ctx.usedFraction));
            const ratio = hasRatio ? Math.max(0, ctx.usedFraction) : 0;
            const clampedRatio = Math.min(1, ratio);

            let level = 'idle';
            let badgeText = payload && payload.status === 'new' ? '新对话' : '等待对话';
            if (payload && payload.status === 'offline') {
                badgeText = '等待服务';
            } else if (ctx && !hasRatio) {
                badgeText = '容量未知';
            } else if (hasRatio) {
                if (ratio >= 0.9) { level = 'danger'; badgeText = '接近上限'; }
                else if (ratio >= 0.7) { level = 'warn'; badgeText = '占用偏高'; }
                else { level = 'normal'; badgeText = '正常'; }
            }
            return { ctx, hasRatio, ratio, clampedRatio, level, badgeText };
        }

        function formatPct(fraction) {
            if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction <= 0) return '0.0%';
            if (fraction < 0.0005) return '<0.1%';
            return `${(fraction * 100).toFixed(1)}%`;
        }

        function replaceChildrenSafe(parent, nodes) {
            if (!parent) return;
            while (parent.firstChild) parent.removeChild(parent.firstChild);
            for (const n of nodes) parent.appendChild(n);
        }

        function animateCardPct(el, targetRatio, hasRatio) {
            if (!el) return;
            if (cardPctRaf) {
                cancelAnimationFrame(cardPctRaf);
                cardPctRaf = 0;
            }
            if (!hasRatio) {
                cardPctDisplay = null;
                el.textContent = '--';
                return;
            }
            const targetPct = targetRatio * 100;
            if (
                cardPctDisplay === null ||
                prefersReducedMotion() ||
                Math.abs(targetPct - cardPctDisplay) < 0.08 ||
                typeof requestAnimationFrame !== 'function'
            ) {
                cardPctDisplay = targetPct;
                el.textContent = `${targetPct.toFixed(1)}%`;
                return;
            }
            const startVal = cardPctDisplay;
            const delta = targetPct - startVal;
            const startAt = performance.now();
            const duration = 280;
            const step = (now) => {
                const t = Math.min(1, (now - startAt) / duration);
                const eased = 1 - Math.pow(1 - t, 3);
                cardPctDisplay = startVal + delta * eased;
                el.textContent = `${cardPctDisplay.toFixed(1)}%`;
                if (t < 1 && !destroyed) {
                    cardPctRaf = requestAnimationFrame(step);
                } else {
                    cardPctDisplay = targetPct;
                    el.textContent = `${targetPct.toFixed(1)}%`;
                    cardPctRaf = 0;
                }
            };
            cardPctRaf = requestAnimationFrame(step);
        }

        function renderBreakdownSection(inst) {
            if (!cardRoot) return;
            const breakdownWrap = cardRoot.getElementById('card-breakdown-wrap');
            const toggleBtn = cardRoot.getElementById('card-breakdown-toggle');
            const toggleText = cardRoot.getElementById('bd-toggle-text');
            const barEl = cardRoot.getElementById('bd-bar');
            const catListEl = cardRoot.getElementById('bd-categories');
            const noteEl = cardRoot.getElementById('bd-note');
            if (!breakdownWrap || !toggleBtn) return;

            const bd = inst && inst.latestPayload ? inst.latestPayload.breakdown : null;
            toggleBtn.setAttribute('aria-expanded', String(breakdownOpen));
            if (toggleText) {
                toggleText.textContent = '构成';
            }

            breakdownWrap.classList.toggle('open', Boolean(breakdownOpen));
            if (!breakdownOpen) return;

            const denom = bd && typeof bd.denomTokens === 'number' ? bd.denomTokens : 0;
            const categories = bd && Array.isArray(bd.categories) ? bd.categories : [];

            // 按 cat.key 复用现有分段与列表 DOM 节点，让 CSS width 320ms 过渡真实丝滑生效、零 GC 抖动！
            if (barEl) {
                const existingSegs = new Map();
                for (const ch of Array.from(barEl.children)) {
                    const k = ch.getAttribute && ch.getAttribute('data-key');
                    if (k) existingSegs.set(k, ch);
                }
                const nextKeys = new Set();
                let segCount = 0;
                for (const cat of categories) {
                    const key = String(cat.key || cat.label || '');
                    const frac = typeof cat.fraction === 'number'
                        ? cat.fraction
                        : (denom > 0 && typeof cat.tokens === 'number' ? cat.tokens / denom : 0);
                    if (!(denom > 0 && typeof cat.tokens === 'number' && cat.tokens > 0 && frac > 0)) continue;
                    const pct = Math.min(100, Math.max(0, frac * 100));
                    const pctWidth = `${pct.toFixed(2)}%`;
                    const pctStr = cat.fraction === null || cat.fraction === undefined ? '—' : formatPct(cat.fraction);
                    const title = `${cat.label}: ${formatExactTokens(cat.tokens)}${pctStr !== '—' ? ` · ${pctStr}` : ''}`;
                    let seg = existingSegs.get(key);
                    if (!seg) {
                        seg = h('span', { class: 'bd-seg', 'data-key': key });
                    }
                    if (seg.title !== title) seg.title = title;
                    if (cat.isFree) {
                        if (seg.getAttribute('data-free') !== 'true') seg.setAttribute('data-free', 'true');
                        if (seg.style.background) seg.style.background = '';
                    } else {
                        if (seg.hasAttribute('data-free')) seg.removeAttribute('data-free');
                        const bg = cat.color || '#64748b';
                        if (seg.dataset.bg !== bg) {
                            seg.dataset.bg = bg;
                            seg.style.background = bg;
                        }
                    }
                    if (seg.dataset.pctW !== pctWidth) {
                        seg.dataset.pctW = pctWidth;
                        seg.style.width = pctWidth;
                    }
                    nextKeys.add(key);
                    const targetBefore = barEl.children[segCount] || null;
                    if (targetBefore !== seg) {
                        barEl.insertBefore(seg, targetBefore);
                    }
                    segCount++;
                }
                for (const [k, node] of existingSegs.entries()) {
                    if (!nextKeys.has(k)) node.remove();
                }
                barEl.hidden = segCount === 0;
            }

            if (catListEl) {
                const existingRows = new Map();
                for (const ch of Array.from(catListEl.children)) {
                    const k = ch.getAttribute && ch.getAttribute('data-key');
                    if (k) existingRows.set(k, ch);
                }
                const nextRowKeys = new Set();
                let rowCount = 0;
                for (const cat of categories) {
                    const key = String(cat.key || cat.label || '');
                    const tokStr = formatCompactTokens(cat.tokens);
                    const pctStr = cat.fraction === null || cat.fraction === undefined ? '—' : formatPct(cat.fraction);
                    const title = `${cat.label}: ${formatExactTokens(cat.tokens)}${pctStr !== '—' ? ` · ${pctStr}` : ''}`;
                    let row = existingRows.get(key);
                    if (!row) {
                        row = h(
                            'div',
                            { class: 'bd-row', 'data-key': key },
                            h('span', { class: 'bd-dot' }),
                            h('span', { class: 'bd-name' }),
                            h('span', { class: 'bd-tokens' }),
                            h('span', { class: 'bd-pct' })
                        );
                    }
                    if (row.title !== title) row.title = title;
                    if (cat.isFree) {
                        if (row.getAttribute('data-free') !== 'true') row.setAttribute('data-free', 'true');
                    } else if (row.hasAttribute('data-free')) {
                        row.removeAttribute('data-free');
                    }
                    const dotColor = cat.color || '#64748b';
                    if (row.children[0].dataset.bg !== dotColor) {
                        row.children[0].dataset.bg = dotColor;
                        row.children[0].style.background = dotColor;
                    }
                    const labelText = cat.label || cat.key;
                    if (row.children[1].textContent !== labelText) row.children[1].textContent = labelText;
                    if (row.children[2].textContent !== tokStr) row.children[2].textContent = tokStr;
                    if (row.children[3].textContent !== pctStr) row.children[3].textContent = pctStr;
                    nextRowKeys.add(key);
                    const targetRowBefore = catListEl.children[rowCount] || null;
                    if (targetRowBefore !== row) {
                        catListEl.insertBefore(row, targetRowBefore);
                    }
                    rowCount++;
                }
                for (const [k, node] of existingRows.entries()) {
                    if (!nextRowKeys.has(k)) node.remove();
                }
            }

            if (noteEl) {
                if (!bd) {
                    noteEl.hidden = false;
                    noteEl.textContent = '等待首个请求后展示分类构成';
                } else if (categories.length === 0) {
                    noteEl.hidden = false;
                    noteEl.textContent = '暂无可拆分的构成数据';
                } else {
                    noteEl.hidden = true;
                    noteEl.textContent = '';
                }
            }
        }

        function renderSpeedPane(inst) {
            if (!cardRoot || !inst) return;
            const payload = inst.latestPayload;
            const speed = payload && payload.speed;
            const isRunning = Boolean(payload && payload.running);

            const hasLatestTps = Boolean(speed && typeof speed.latestTps === 'number' && Number.isFinite(speed.latestTps));
            const hasSessionTps = Boolean(speed && typeof speed.sessionTps === 'number' && Number.isFinite(speed.sessionTps));
            const hasTtft = Boolean(speed && typeof speed.ttftSeconds === 'number' && Number.isFinite(speed.ttftSeconds));
            const hasLatestDur = Boolean(speed && typeof speed.latestDuration === 'number' && Number.isFinite(speed.latestDuration));
            const hasLatestTok = Boolean(speed && typeof speed.latestTokens === 'number' && Number.isFinite(speed.latestTokens) && speed.latestTokens > 0);
            const hasPeakTps = Boolean(speed && typeof speed.peakTps === 'number' && Number.isFinite(speed.peakTps));
            const hasAvgTtft = Boolean(speed && typeof speed.avgTtftSeconds === 'number' && Number.isFinite(speed.avgTtftSeconds));
            const sampleCount = speed && typeof speed.sampleCount === 'number' && speed.sampleCount > 0 ? speed.sampleCount : 0;
            const thinkingTokens = speed && typeof speed.thinkingTokens === 'number' && speed.thinkingTokens > 0 ? speed.thinkingTokens : 0;
            const totalThinkingTokens = speed && typeof speed.totalThinkingTokens === 'number' && speed.totalThinkingTokens > 0 ? speed.totalThinkingTokens : 0;
            const totalResponseTokens = speed && typeof speed.totalResponseTokens === 'number' && speed.totalResponseTokens > 0 ? speed.totalResponseTokens : 0;
            const totalDuration = speed && typeof speed.totalDuration === 'number' && speed.totalDuration > 0 ? speed.totalDuration : 0;
            const recentSlots = speed && Array.isArray(speed.recentSlots) ? speed.recentSlots : [];

            const primaryTps = hasLatestTps ? speed.latestTps : (hasSessionTps ? speed.sessionTps : null);

            const badgeEl = cardRoot.getElementById('speed-badge');
            if (badgeEl) {
                if (isRunning) {
                    badgeEl.textContent = '生成中';
                    badgeEl.setAttribute('data-tone', 'running');
                } else if (primaryTps !== null) {
                    badgeEl.textContent = sampleCount > 0 ? `${sampleCount} 轮` : '已采样';
                    badgeEl.setAttribute('data-tone', 'ready');
                } else {
                    badgeEl.textContent = '待采样';
                    badgeEl.setAttribute('data-tone', 'idle');
                }
            }

            const bigNumEl = cardRoot.getElementById('speed-big-num');
            const bigUnitEl = cardRoot.getElementById('speed-big-unit');
            const bigSubEl = cardRoot.getElementById('speed-big-sub');
            if (bigNumEl && bigUnitEl && bigSubEl) {
                if (primaryTps !== null) {
                    bigNumEl.textContent = primaryTps >= 100
                        ? String(Math.round(primaryTps))
                        : primaryTps.toFixed(1).replace(/\.0$/, '');
                    bigUnitEl.hidden = false;
                    bigSubEl.textContent = hasLatestTps ? '最近输出' : '会话均速';
                } else {
                    bigNumEl.textContent = isRunning ? '…' : '--';
                    bigUnitEl.hidden = true;
                    bigSubEl.textContent = isRunning ? '思考中' : '等待采样';
                }
            }

            const avgEl = cardRoot.getElementById('speed-avg');
            if (avgEl) {
                avgEl.textContent = hasSessionTps ? formatTps(speed.sessionTps) : '—';
                const avgParts = [];
                if (hasSessionTps) avgParts.push(`加权均速 ${formatTps(speed.sessionTps)}`);
                if (hasPeakTps) avgParts.push(`峰值 ${formatTps(speed.peakTps)}`);
                avgEl.title = avgParts.join(' · ');
            }

            const ttftEl = cardRoot.getElementById('speed-ttft');
            if (ttftEl) {
                ttftEl.textContent = hasTtft ? formatDuration(speed.ttftSeconds) : '—';
                const ttftParts = [];
                if (hasTtft) ttftParts.push(`首字耗时（含读取与思考）${formatDuration(speed.ttftSeconds)}`);
                if (hasAvgTtft) ttftParts.push(`会话平均 ${formatDuration(speed.avgTtftSeconds)}`);
                ttftEl.title = ttftParts.join(' / ');
            }

            const durEl = cardRoot.getElementById('speed-dur');
            if (durEl) {
                durEl.textContent = hasLatestDur ? formatDuration(speed.latestDuration) : '—';
                durEl.title = hasLatestDur ? `最近一轮正文流式输出耗时 ${formatDuration(speed.latestDuration)}` : '';
            }

            const trendEl = cardRoot.getElementById('speed-trend');
            const peakEl = cardRoot.getElementById('speed-peak');
            const barsEl = cardRoot.getElementById('speed-bars');
            if (trendEl && barsEl) {
                if (recentSlots.length >= 2) {
                    trendEl.hidden = false;
                    const maxBarTps = Math.max(
                        1,
                        hasPeakTps ? speed.peakTps : 0,
                        ...recentSlots.map((s) => (typeof s.tps === 'number' && Number.isFinite(s.tps) ? s.tps : 0))
                    );
                    if (peakEl) {
                        peakEl.textContent = `峰值 ${formatTps(maxBarTps)}`;
                    }
                    const sig = recentSlots.map((s) => `${s.tps}:${s.tokens}:${s.duration}`).join('|') + `@${maxBarTps.toFixed(1)}`;
                    if (barsEl.dataset.sig !== sig) {
                        barsEl.dataset.sig = sig;
                        const barNodes = recentSlots.map((slot, idx) => {
                            const pct = Math.max(14, Math.min(100, Math.round((slot.tps / maxBarTps) * 100)));
                            const tipParts = [`第 ${idx + 1} 轮：${formatTps(slot.tps)}`];
                            if (slot.tokens > 0) tipParts.push(`${formatExactTokens(slot.tokens)} tok`);
                            if (slot.duration > 0) tipParts.push(formatDuration(slot.duration));
                            if (typeof slot.ttft === 'number') tipParts.push(`首字 ${formatDuration(slot.ttft)}`);
                            const bar = h('span', {
                                class: 'speed-bar',
                                title: tipParts.join(' · '),
                                ...(idx === recentSlots.length - 1 ? { 'data-latest': 'true' } : {}),
                            });
                            bar.style.height = `${pct}%`;
                            return bar;
                        });
                        replaceChildrenSafe(barsEl, barNodes);
                    }
                } else {
                    trendEl.hidden = true;
                    if (barsEl.dataset.sig) {
                        barsEl.dataset.sig = '';
                        replaceChildrenSafe(barsEl, []);
                    }
                }
            }

            const lastOutEl = cardRoot.getElementById('speed-last-out');
            if (lastOutEl) {
                lastOutEl.textContent = hasLatestTok ? `${formatCompactTokens(speed.latestTokens)} tok` : '—';
                lastOutEl.title = hasLatestTok
                    ? `${formatExactTokens(speed.latestTokens)} tok${hasLatestDur ? ` / ${formatDuration(speed.latestDuration)}` : ''}`
                    : '';
            }

            const thinkingEl = cardRoot.getElementById('speed-thinking');
            if (thinkingEl) {
                thinkingEl.textContent = thinkingTokens > 0 ? `${formatCompactTokens(thinkingTokens)} tok` : '—';
                const thinkParts = [];
                if (thinkingTokens > 0) thinkParts.push(`最近思考 ${formatExactTokens(thinkingTokens)} tok`);
                if (totalThinkingTokens > 0) thinkParts.push(`会话累计 ${formatExactTokens(totalThinkingTokens)} tok`);
                thinkingEl.title = thinkParts.join(' / ');
            }

            const sessionRowEl = cardRoot.getElementById('speed-session-row');
            const sessionTotalEl = cardRoot.getElementById('speed-session-total');
            if (sessionRowEl && sessionTotalEl) {
                if (totalResponseTokens > 0) {
                    sessionRowEl.hidden = false;
                    const durSuffix = totalDuration > 0 ? ` · ${formatDuration(totalDuration)}` : '';
                    sessionTotalEl.textContent = `${formatCompactTokens(totalResponseTokens)} tok${durSuffix}`;
                    const sesParts = [`累计输出 ${formatExactTokens(totalResponseTokens)} tok`];
                    if (totalDuration > 0) sesParts.push(`流式总耗时 ${formatDuration(totalDuration)}`);
                    if (sampleCount > 0) sesParts.push(`共 ${sampleCount} 轮`);
                    sessionTotalEl.title = sesParts.join(' / ');
                } else {
                    sessionRowEl.hidden = true;
                }
            }
        }

        function computeCardSig(inst, dark) {
            const payload = inst && inst.latestPayload;
            let payloadStr = 'null';
            if (payload) {
                try {
                    payloadStr = JSON.stringify(payload);
                } catch {
                    payloadStr = String(Date.now());
                }
            }
            return `${dark ? 1 : 0}|${activeAnchor}|${breakdownOpen ? 1 : 0}|${payloadStr}`;
        }

        function renderPortalCard(inst) {
            ensureCardPortal();
            if (!cardPortal || !cardRoot || !inst) return;
            const dark = detectDarkTheme(inst.box);
            inst.lastCardSig = computeCardSig(inst, dark);
            const payload = inst.latestPayload;
            const { ctx, hasRatio, ratio, clampedRatio, level, badgeText } = computeStatusState(payload);
            const anchor = getActiveAnchorTrigger();

            cardPortal.setAttribute('data-theme', dark ? 'dark' : 'light');
            cardPortal.setAttribute('data-level', level);

            const ctxPane = cardRoot.getElementById('ctx-pane');
            const speedPane = cardRoot.getElementById('speed-pane');
            if (ctxPane) ctxPane.hidden = anchor.mode !== 'ring';
            if (speedPane) speedPane.hidden = anchor.mode !== 'speed';

            if (anchor.mode === 'speed') {
                renderSpeedPane(inst);
                return;
            }

            const bigArc = cardRoot.getElementById('big-arc');
            if (bigArc) {
                bigArc.setAttribute('stroke-dasharray', `${BIG_C.toFixed(2)}`);
                bigArc.setAttribute('stroke-dashoffset', `${(BIG_C * (1 - clampedRatio)).toFixed(2)}`);
            }
            animateCardPct(cardRoot.getElementById('card-pct'), ratio, hasRatio);
            cardRoot.getElementById('card-badge').textContent = badgeText;

            const usedEl = cardRoot.getElementById('card-used');
            const remEl = cardRoot.getElementById('card-rem');
            const maxEl = cardRoot.getElementById('card-max');
            const modelEl = cardRoot.getElementById('card-model');
            const cacheLastEl = cardRoot.getElementById('card-cache-last');
            const cacheTotalEl = cardRoot.getElementById('card-cache-total');

            if (ctx) {
                usedEl.textContent = formatCompactTokens(ctx.usedTokens);
                usedEl.title = formatExactTokens(ctx.usedTokens);
                remEl.textContent = ctx.remainingTokens === null ? '—' : formatCompactTokens(ctx.remainingTokens);
                remEl.title = ctx.remainingTokens === null ? '' : formatExactTokens(ctx.remainingTokens);
                maxEl.textContent = ctx.maxTokens === null ? '不可用' : formatCompactTokens(ctx.maxTokens);
                maxEl.title = ctx.maxTokens === null ? '' : formatExactTokens(ctx.maxTokens);
                modelEl.textContent = ctx.model || '—';
                modelEl.title = ctx.model || '';
            } else {
                usedEl.textContent = '—';
                usedEl.title = '';
                remEl.textContent = '—';
                remEl.title = '';
                maxEl.textContent = '—';
                maxEl.title = '';
                modelEl.textContent = '—';
                modelEl.title = '';
            }

            const cache = payload && payload.cache;
            const lastStat = formatCacheStat(cache && cache.latest);
            const totalStat = formatCacheStat(cache && cache.session, cache && cache.session && cache.session.requests);
            cacheLastEl.textContent = lastStat.text;
            cacheLastEl.title = lastStat.title;
            cacheTotalEl.textContent = totalStat.text;
            cacheTotalEl.title = totalStat.title;

            renderBreakdownSection(inst);
        }

        function renderInstance(inst) {
            const { host, root, speedHost, speedRoot } = inst;
            const dark = detectDarkTheme(inst.box);
            const payload = inst.latestPayload;
            const { hasRatio, ratio, clampedRatio, level } = computeStatusState(payload);
            const isRunning = Boolean(payload && payload.running);
            const pctShort = hasRatio ? `${Math.round(ratio * 100)}%` : '--';
            const pctDetail = hasRatio ? `${(ratio * 100).toFixed(1)}%` : '--';
            const dashOffset = (RING_C * (1 - clampedRatio)).toFixed(2);
            const speedView = formatSpeedView(payload && payload.speed, isRunning);
            const hideSpeed = Boolean(!isRunning && !speedView.hasTps);

            // 展示签名 Diff：轮询返回无变化 payload 时跳过重复属性写入与 fitInstanceLayout 回流
            const badgeSig = `${dark ? 1 : 0}|${level}|${dashOffset}|${pctShort}|${pctDetail}|${isRunning ? 1 : 0}|${hideSpeed ? 1 : 0}|${speedView.compactNum}|${speedView.showUnit ? 1 : 0}|${speedView.hasTps ? 1 : 0}|${speedView.pillTitle}`;
            if (inst.lastBadgeSig !== badgeSig || inst.lastToolbarWidth < 0) {
                inst.lastBadgeSig = badgeSig;
                const themeVal = dark ? 'dark' : 'light';
                setAttrIfChanged(host, 'data-theme', themeVal);
                setAttrIfChanged(host, 'data-level', level);

                const miniArc = root.getElementById('mini-arc');
                if (miniArc) {
                    setAttrIfChanged(miniArc, 'stroke-dashoffset', dashOffset);
                }

                const miniPctEl = root.getElementById('mini-pct');
                if (miniPctEl && miniPctEl.textContent !== pctShort) {
                    miniPctEl.textContent = pctShort;
                }
                setAttrIfChanged(
                    root.getElementById('ctx-trigger'),
                    'aria-label',
                    hasRatio ? `上下文窗口占用 ${pctDetail}` : '上下文窗口待采样'
                );

                setAttrIfChanged(speedHost, 'data-theme', themeVal);
                setAttrIfChanged(speedHost, 'data-running', String(isRunning));
                setAttrIfChanged(speedHost, 'data-has-speed', String(speedView.hasTps));
                setAttrIfChanged(speedHost, 'data-empty', String(hideSpeed));
                const speedNumEl = speedRoot.getElementById('speed-num');
                const speedUnitEl = speedRoot.getElementById('speed-unit');
                const speedBtnEl = speedRoot.getElementById('speed-trigger');
                if (speedNumEl.textContent !== speedView.compactNum) {
                    speedNumEl.textContent = speedView.compactNum;
                }
                if (speedUnitEl.hidden !== !speedView.showUnit) {
                    speedUnitEl.hidden = !speedView.showUnit;
                }
                if (speedBtnEl.hasAttribute('title')) {
                    speedBtnEl.removeAttribute('title');
                }
                setAttrIfChanged(speedBtnEl, 'aria-label', speedView.pillTitle);

                fitInstanceLayout(inst);
            }

            if (inst === activeInst && (pinnedOpen || hoverOpen)) {
                const nextCardSig = computeCardSig(inst, dark);
                if (inst.lastCardSig !== nextCardSig) {
                    renderPortalCard(inst);
                    positionCard();
                }
            }
        }

        async function refreshInstance(inst, force = false) {
            if (inst.isFetching) {
                return;
            }
            const convId = inst.conversationId;
            const myEpoch = inst.fetchEpoch;
            if (!convId) {
                inst.lastFetchAt = Date.now();
                const alreadyNew = inst.latestPayload && inst.latestPayload.status === 'new' && inst.latestPayload.conversationId === null;
                if (!alreadyNew) {
                    inst.latestPayload = { status: 'new', running: false, conversationId: null, context: null, cache: null, speed: null, breakdown: null };
                    renderInstance(inst);
                }
                return;
            }
            if (destroyed) return;
            inst.isFetching = true;
            inst.lastFetchAt = Date.now();
            try {
                const res = await window.__agCtxBridge.getMetrics(convId, force);
                if (destroyed || myEpoch !== inst.fetchEpoch || convId !== inst.conversationId || !instances.has(inst.box)) return;
                inst.latestPayload = res || { status: 'error', running: false, conversationId: convId, context: null, cache: null, speed: null, breakdown: null };
                if (res) rememberConvPayload(convId, inst.latestPayload);
                renderInstance(inst);
            } catch {
                // 保持已有显示，待下一轮自动重连
            } finally {
                if (!destroyed && myEpoch === inst.fetchEpoch) {
                    inst.isFetching = false;
                }
            }
        }

        function sync() {
            if (destroyed || !document.documentElement) return;
            const comps = findAllComposers();
            const seen = new Set(comps.map((c) => c.box));

            for (const [box, inst] of instances.entries()) {
                if (seen.has(box)) continue;
                if (inst.resizeObserver) inst.resizeObserver.disconnect();
                if (inst.host.isConnected) inst.host.remove();
                if (inst.speedHost.isConnected) inst.speedHost.remove();
                instances.delete(box);
                if (activeInst === inst) {
                    activeInst = null;
                    closeCard();
                }
            }

            if (!comps.length) return;
            ensureCardPortal();

            for (const comp of comps) {
                let inst = instances.get(comp.box);
                const isNew = !inst;
                if (isNew) {
                    inst = createInstance(comp);
                    instances.set(comp.box, inst);
                }
                const moved = ensureInstanceUi(inst, comp);
                const nextId = resolveConversationId(comp);
                if (isNew || nextId !== inst.conversationId) {
                    inst.conversationId = nextId;
                    inst.fetchEpoch++;
                    inst.latestPayload = nextId ? (convPayloadCache.get(nextId) || null) : null;
                    inst.lastFetchAt = 0;
                    inst.lastToolbarWidth = -1;
                    inst.lastBadgeSig = '';
                    inst.lastCardSig = '';
                    inst.isFetching = false;
                    renderInstance(inst);
                    void refreshInstance(inst, true);
                } else if (moved || (comp.toolbar && comp.toolbar.clientWidth !== inst.lastToolbarWidth)) {
                    fitInstanceLayout(inst);
                }
            }
        }

        let layoutRafId = 0;
        let rootWaitTimer = null;

        function scheduleSync() {
            if (destroyed || layoutScheduled) return;
            layoutScheduled = true;
            layoutRafId = requestAnimationFrame(() => {
                layoutRafId = 0;
                layoutScheduled = false;
                if (destroyed) return;
                sync();
            });
        }

        function isOwnUiTarget(target) {
            if (!target) return false;
            const el = target.nodeType === 1 ? target : target.parentElement;
            if (!el) return false;
            if (el.id === NATIVE_HIDE_STYLE_ID) return true;
            if (window.__kupaRuntime && typeof window.__kupaRuntime.isOwnNode === 'function') {
                return Boolean(window.__kupaRuntime.isOwnNode(el));
            }
            if (el.closest && el.closest('[data-kupa-own="1"], [data-kupa-prompt-ghost="1"], [data-kupa-quota-badge], #kupa-quota-popover-host')) return true;
            if (cardPortal && (el === cardPortal || cardPortal.contains(el))) return true;
            for (const inst of instances.values()) {
                if (el === inst.host || inst.host.contains(el)) return true;
                if (el === inst.speedHost || inst.speedHost.contains(el)) return true;
            }
            return false;
        }

        const FLOATING_POPOVER_SEL =
            '[role="tooltip"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-slot="tooltip-content"], [data-slot="popover-content"]';

        function isFloatingPopoverNode(n) {
            if (!n || n.nodeType !== 1) return false;
            const role = n.getAttribute?.('role');
            if (role === 'tooltip') return true;
            if (role === 'dialog' && n.hasAttribute?.('data-side') && n.getAttribute?.('aria-modal') !== 'true') return true;
            return Boolean(n.matches?.(FLOATING_POPOVER_SEL));
        }

        function isNoisyChatTarget(target) {
            if (!target || !target.closest) return false;
            return Boolean(
                target.closest(
                    `[data-testid="agent-response"], [data-step-list="true"], [contenteditable="true"], [data-lexical-editor="true"], pre, code, .monaco-editor, ${FLOATING_POPOVER_SEL}`
                )
            );
        }

        function allIgnoredNodes(nodeList) {
            if (!nodeList || nodeList.length === 0) return true;
            for (let i = 0; i < nodeList.length; i++) {
                const n = nodeList[i];
                if (!isOwnUiTarget(n) && !isFloatingPopoverNode(n)) return false;
            }
            return true;
        }

        const ATTR_RELEVANT_CONTAINER_SEL =
            '[data-testid="agent-input-box"], [data-testid="conversation-view"], [data-testid="subagent-tab-conversation"], [role="tabpanel"], .agy-composer-footer';

        const domObserver = new MutationObserver((records) => {
            if (destroyed) return;
            let relevant = false;
            let urgent = false;
            for (let idx = 0; idx < records.length; idx++) {
                const r = records[idx];
                const el = r?.target?.nodeType === 1 ? r.target : r?.target?.parentElement;
                if (!el) continue;

                // O(1) class/style 白名单过滤前置，在调用 closest() 前直接过滤 99% 无关属性噪声
                if (r.type === 'attributes') {
                    const attr = r.attributeName;
                    if ((attr === 'class' || attr === 'style') && !el.matches?.(ATTR_RELEVANT_CONTAINER_SEL)) {
                        continue;
                    }
                    if (isOwnUiTarget(el) || isNoisyChatTarget(el)) continue;
                    if (attr === 'data-cascade-id') {
                        urgent = true;
                        relevant = true;
                        break;
                    }
                    relevant = true;
                    continue;
                }

                if (r.type === 'childList') {
                    if (isOwnUiTarget(el) || isNoisyChatTarget(el)) continue;
                    const added = r.addedNodes;
                    const removed = r.removedNodes;
                    const hasAdded = Boolean(added && added.length > 0);
                    const hasRemoved = Boolean(removed && removed.length > 0);
                    if (!relevant && (hasAdded || hasRemoved) && allIgnoredNodes(added) && allIgnoredNodes(removed)) {
                        continue;
                    }
                    if (!urgent && hasAdded) {
                        for (let i = 0; i < added.length; i++) {
                            const n = added[i];
                            if (!n || n.nodeType !== 1 || isOwnUiTarget(n) || isFloatingPopoverNode(n)) continue;
                            if (n.matches?.('[data-testid="agent-response"], [data-step-list="true"]')) continue;
                            if (
                                n.matches?.('[data-testid="agent-input-box"], [data-testid="permissions-selector-trigger"], [data-testid="conversation-view"]') ||
                                n.querySelector?.('[data-testid="agent-input-box"], [data-testid="permissions-selector-trigger"]')
                            ) {
                                urgent = true;
                                break;
                            }
                        }
                    }
                    relevant = true;
                    if (urgent) break;
                }
            }
            if (!relevant) return;
            // 切对话新挂载输入栏或切换 cascadeId 时在浏览器首帧 Paint 前同步挂入速度/圆环微标，消除 1 帧闪原版与 -- 闪烁
            if (urgent) {
                if (layoutRafId) {
                    cancelAnimationFrame(layoutRafId);
                    layoutRafId = 0;
                    layoutScheduled = false;
                }
                sync();
                return;
            }
            scheduleSync();
        });

        let unsubTheme = null;
        if (window.__kupaRuntime?.theme && typeof window.__kupaRuntime.theme.subscribe === 'function') {
            unsubTheme = window.__kupaRuntime.theme.subscribe(() => {
                if (destroyed) return;
                for (const inst of instances.values()) {
                    renderInstance(inst);
                }
            });
        }

        let observerStarted = false;
        function attachDomObserverWhenReady() {
            if (destroyed || observerStarted) return;
            if (document.documentElement) {
                observerStarted = true;
                ensureNativeIndicatorHiddenStyle();
                domObserver.observe(document.documentElement, {
                    childList: true,
                    subtree: true,
                    attributes: true,
                    attributeFilter: ['class', 'style', 'hidden', 'inert', 'data-cascade-id', 'data-testid'],
                });
                return;
            }
            rootWaitTimer = setTimeout(attachDomObserverWhenReady, 25);
        }
        attachDomObserverWhenReady();

        const onDocPointerDown = () => {
            if (pinnedOpen || hoverOpen) closeCard();
        };
        const onDocKeydown = (e) => {
            if (e.key === 'Escape' && (pinnedOpen || hoverOpen)) closeCard();
        };
        const onOtherPopoverOpen = (e) => {
            if (e && e.detail && e.detail.source && e.detail.source !== 'ctx') {
                clearTimeout(hoverTimer);
                if (pinnedOpen || hoverOpen) closeCard();
            }
        };
        let resizeRafId = 0;
        const onWinResize = () => {
            if (destroyed || resizeRafId) return;
            resizeRafId = requestAnimationFrame(() => {
                resizeRafId = 0;
                if (destroyed) return;
                for (const inst of instances.values()) {
                    fitInstanceLayout(inst);
                }
                positionCard();
            });
        };
        const onDomReady = () => {
            if (destroyed) return;
            ensureNativeIndicatorHiddenStyle();
            attachDomObserverWhenReady();
            sync();
        };

        const onVisibilityChange = () => {
            if (destroyed || document.hidden) return;
            attachDomObserverWhenReady();
            sync();
            for (const inst of instances.values()) {
                void refreshInstance(inst, false);
            }
        };

        document.addEventListener('pointerdown', onDocPointerDown);
        document.addEventListener('keydown', onDocKeydown);
        document.addEventListener('focusin', scheduleSync);
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('resize', onWinResize);
        window.addEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);

        let pollTick = 0;
        const pollTimer = setInterval(() => {
            if (destroyed || document.hidden) return;
            attachDomObserverWhenReady();
            pollTick++;
            // 已有 domObserver 与 focusin 实时接管，稳态轮询仅在无实例、实例断连或每 5 秒兜底同步一次，避免每秒回流
            let needFallbackSync = instances.size === 0 || pollTick % 5 === 0;
            if (!needFallbackSync) {
                for (const [box, inst] of instances.entries()) {
                    if (!box.isConnected || !inst.host.isConnected) {
                        needFallbackSync = true;
                        break;
                    }
                }
            }
            if (needFallbackSync) sync();
            const now = Date.now();
            for (const inst of instances.values()) {
                const interval = inst.latestPayload && inst.latestPayload.running ? 1100 : 2200;
                if (now - inst.lastFetchAt >= interval) {
                    void refreshInstance(inst, false);
                }
            }
        }, 1000);

        // 支持零刷新热卸载：彻底取消排队 rAF、DOMContentLoaded 监听与在途异步请求，防止残留回挂
        window.__agCtxMonitorDestroy = () => {
            if (destroyed) return;
            destroyed = true;
            clearInterval(pollTimer);
            clearTimeout(hoverTimer);
            clearTimeout(closeTimer);
            clearTimeout(cardHideTimer);
            if (rootWaitTimer) {
                clearTimeout(rootWaitTimer);
                rootWaitTimer = null;
            }
            if (layoutRafId) {
                cancelAnimationFrame(layoutRafId);
                layoutRafId = 0;
            }
            if (resizeRafId) {
                cancelAnimationFrame(resizeRafId);
                resizeRafId = 0;
            }
            layoutScheduled = false;
            if (cardPctRaf) {
                cancelAnimationFrame(cardPctRaf);
                cardPctRaf = 0;
            }
            if (typeof unsubTheme === 'function') {
                try { unsubTheme(); } catch {}
                unsubTheme = null;
            }
            try { domObserver.disconnect(); } catch {}
            document.removeEventListener('DOMContentLoaded', onDomReady);
            document.removeEventListener('pointerdown', onDocPointerDown);
            document.removeEventListener('keydown', onDocKeydown);
            document.removeEventListener('focusin', scheduleSync);
            document.removeEventListener('visibilitychange', onVisibilityChange);
            window.removeEventListener('resize', onWinResize);
            window.removeEventListener(POPOVER_OPEN_EVENT, onOtherPopoverOpen);
            for (const inst of instances.values()) {
                inst.fetchEpoch++;
                try { if (inst.resizeObserver) inst.resizeObserver.disconnect(); } catch {}
                try { inst.host.remove(); } catch {}
                try { inst.speedHost.remove(); } catch {}
            }
            instances.clear();
            activeInst = null;
            if (cardPortal) {
                try { cardPortal.remove(); } catch {}
                cardPortal = null;
                cardRoot = null;
            }
            try {
                const hideSt = document.getElementById(NATIVE_HIDE_STYLE_ID);
                if (hideSt) hideSt.remove();
            } catch {}
            window.__agCtxMonitorInstalled = false;
            delete window.__agCtxMonitorDestroy;
        };

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
        } else {
            sync();
        }
        } catch (err) {
            window.__agCtxMonitorInstalled = false;
            throw err;
        }
    }

const RENDERER_INJECT_SOURCE = `'use strict';(${rendererBootstrap.toString()})();`;

(function initAntigravityContextMonitor() {
    if (typeof process === 'undefined' || process.type !== 'browser') return;
    if (global.__agContextMonitorInstalled) return;
    global.__agContextMonitorInstalled = true;

    const { app, ipcMain, BrowserWindow, webContents } = require('electron');
    const languageServer = require('./languageServer');
    let hubUtils = null;
    try {
        hubUtils = require('./utils');
    } catch {}

    const LOCAL_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

    function getElectronLsEndpoint() {
        let port = typeof languageServer.getLsPort === 'function' ? Number(languageServer.getLsPort()) : 0;
        let csrf = typeof languageServer.getLsCsrfToken === 'function' ? String(languageServer.getLsCsrfToken() || '').trim() : '';

        if ((!Number.isInteger(port) || port <= 0 || !csrf)) {
            try {
                const authBootstrap = require('./authBootstrap');
                if ((!Number.isInteger(port) || port <= 0) && typeof authBootstrap.getActiveLsPort === 'function') {
                    port = Number(authBootstrap.getActiveLsPort());
                }
                if (!csrf && typeof authBootstrap.getActiveLsCsrfToken === 'function') {
                    csrf = String(authBootstrap.getActiveLsCsrfToken() || '').trim();
                }
            } catch {}
        }

        if (!csrf) {
            const proc = typeof languageServer.getLsProcess === 'function' ? languageServer.getLsProcess() : null;
            const args = Array.isArray(proc && proc.spawnargs) ? proc.spawnargs : [];
            for (let i = 0; i < args.length; i++) {
                const arg = String(args[i] || '');
                if (arg === '--csrf_token' && i + 1 < args.length) {
                    csrf = String(args[i + 1] || '');
                    break;
                }
                if (arg.startsWith('--csrf_token=')) {
                    csrf = arg.slice('--csrf_token='.length);
                    break;
                }
            }
        }
        if (!Number.isInteger(port) || port <= 0 || port > 65535 || !csrf) return null;
        return { host: '127.0.0.1', port, csrf, key: `${port}:${csrf}` };
    }

    const service = createContextMonitorService(getElectronLsEndpoint);

    ipcMain.handle('ag-ctx:metrics', async (event, rawId, force) => {
        const senderUrl = event && event.senderFrame ? event.senderFrame.url : '';
        if (!LOCAL_ORIGIN_RE.test(senderUrl)) {
            return { status: 'offline', running: false, conversationId: null, context: null, cache: null, speed: null, breakdown: null };
        }
        return service.getMetrics(rawId, force);
    });

    function isTargetHubWebContents(wc) {
        if (!wc || wc.isDestroyed()) return false;
        const wcType = typeof wc.getType === 'function' ? wc.getType() : '';
        if (wcType === 'webview' || wcType === 'devtools' || wcType === 'remote' || wcType === 'offscreen' || wcType === 'backgroundPage') {
            return false;
        }
        if (hubUtils && typeof hubUtils.getLocalHubWindows === 'function' && typeof hubUtils.getHubWebContents === 'function') {
            try {
                const hubWins = hubUtils.getLocalHubWindows();
                if (Array.isArray(hubWins) && hubWins.length > 0) {
                    return hubWins.some((w) => hubUtils.getHubWebContents(w) === wc);
                }
            } catch {}
        }
        return true;
    }

    function injectIntoWebContents(wc) {
        if (!isTargetHubWebContents(wc)) return;
        const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
        if (!LOCAL_ORIGIN_RE.test(url)) return;
        Promise.resolve(wc.executeJavaScript(RENDERER_INJECT_SOURCE, false)).catch((err) => {
            if (err && err.message) {
                console.warn('[ag-ctx-monitor] renderer inject failed:', err.message);
            }
        });
    }

    app.on('web-contents-created', (_event, wc) => {
        wc.on('dom-ready', () => injectIntoWebContents(wc));
        wc.on('did-finish-load', () => injectIntoWebContents(wc));
    });

    try {
        const list = typeof webContents?.getAllWebContents === 'function'
            ? webContents.getAllWebContents()
            : BrowserWindow.getAllWindows().map((w) => !w.isDestroyed() && w.webContents).filter(Boolean);
        for (const wc of list) {
            injectIntoWebContents(wc);
        }
    } catch {}
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        createContextMonitorService,
        RENDERER_INJECT_SOURCE,
    };
}

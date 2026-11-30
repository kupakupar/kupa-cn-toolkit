/**
 * Kupa CN Toolkit — Model Quota Pools, Local Usage Stats, 12-Week Heatmap & Cache-Drop Detector.
 *
 * - Reads live quota info from local Antigravity Language Server (`GetUserStatus`) and groups
 *   quota pools stably by server pool ID or `(family, subFamily, resetTime)` so remaining-fraction
 *   changes never cause pools to split/merge unpredictably.
 * - Maintains an idempotent, privacy-first local usage ledger (`usage-stats.json`) with true
 *   atomic rename retries (never destructive overwrite on rename failure) and streamed reading of
 *   large `transcript.jsonl` files (up to 128 MiB) + paginated LS fallback supporting both
 *   `generatorMetadata` and `generatorMetadatas`.
 * - Aligns total input & cache hit-rate denominators with `context_monitor.js` (`input + cacheRead + cacheWrite`).
 * - Tracks model & compaction checkpoint boundaries across EVERY request (including short ones) and
 *   only uses real per-entry timestamps (never fabricated file mtime) for cache-drop detection.
 */
import { randomBytes } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { callLocalLsRpc, parseLsEndpoint } from './ls-rpc.mjs';

const RPC_SERVICE = '/exa.language_server_pb.LanguageServerService/';
const QUOTA_CACHE_TTL_MS = 30_000;
const USAGE_CACHE_TTL_MS = 60_000;
const LEDGER_RETENTION_DAYS = 120;
const MAX_CONVS_SYNC_PER_PASS = 10;
const MAX_LS_PAGES_PER_CONV = 20;
const MAX_TRANSCRIPTS_PER_PASS = 220;
const MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
const SYNC_CONCURRENCY = 2;
const STREAM_MAX_BYTES = 4 * 1024 * 1024;
const STREAM_MAX_DEPTH = 48;

const FAMILY_ORDER = { gemini: 0, claude: 1, gpt: 2, other: 3 };
const FAMILY_DISPLAY = {
  gemini: 'Gemini',
  claude: 'Claude',
  gpt: 'GPT',
  other: '其他模型',
};

// ---------------------------------------------------------------------------
// 1. Quota Pool Parsing & Stable Grouping
// ---------------------------------------------------------------------------

function detectModelFamily(label = '', modelId = '') {
  const hay = `${label} ${modelId}`;
  if (/claude|anthropic/i.test(hay)) return 'claude';
  if (/gemini|orchestrator|google/i.test(hay)) return 'gemini';
  if (/gpt|openai|\bo[134](?:\b|-|_)/i.test(hay)) return 'gpt';
  return 'other';
}

function stripEffortSuffix(label = '') {
  return String(label || '')
    .replace(/\s*\((?:XHigh|High|Medium|Low|Minimal|Thinking|Fast|Ultra|Default)\)\s*$/i, '')
    .trim();
}

function derivePoolName(families, baseNames) {
  const sortedFamilies = Array.from(families).sort(
    (a, b) => (FAMILY_ORDER[a] ?? 9) - (FAMILY_ORDER[b] ?? 9)
  );
  if (sortedFamilies.length === 1) {
    const fam = sortedFamilies[0];
    if (fam === 'gemini') {
      const names = Array.from(baseNames);
      const nonOrch = names.filter((n) => !/orchestrator/i.test(n));
      const poolNames = nonOrch.length > 0 ? nonOrch : names;
      if (poolNames.length > 0 && poolNames.every((n) => /flash/i.test(n))) {
        return 'Gemini Flash';
      }
      if (poolNames.length > 0 && poolNames.every((n) => !/flash/i.test(n))) {
        return poolNames.some((n) => /gemini\s*4/i.test(n)) ? 'Gemini 4' : 'Gemini Pro';
      }
      return 'Gemini 系列';
    }
    if (fam === 'claude') return 'Claude 系列';
    if (fam === 'gpt') return 'GPT 系列';
    return '其他模型';
  }
  return sortedFamilies.map((f) => FAMILY_DISPLAY[f] || f).join(' / ');
}

export function formatResetCountdown(resetTimeIso, nowMs = Date.now()) {
  if (!resetTimeIso) return '';
  const targetMs = Date.parse(resetTimeIso);
  if (!Number.isFinite(targetMs)) return '';
  // 已过期超过 1 分钟不再误导显示“即将重置”
  if (targetMs <= nowMs - 60_000) return '';
  const diffSec = Math.max(0, Math.round((targetMs - nowMs) / 1000));
  if (diffSec <= 45) return '即将重置';
  const totalMin = Math.ceil(diffSec / 60);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const dt = new Date(targetMs);
  const hhmm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  if (days > 0) {
    const md = `${dt.getMonth() + 1}/${dt.getDate()}`;
    return hours > 0 ? `${days}天${hours}小时 (${md} ${hhmm})` : `${days}天 (${md} ${hhmm})`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}小时${mins}分 (${hhmm})` : `${hours}小时 (${hhmm})`;
  }
  return `${mins}分钟 (${hhmm})`;
}

export function parseQuotaPools(userStatusPayload, { nowMs = Date.now() } = {}) {
  const root = userStatusPayload?.userStatus || userStatusPayload || {};
  const configs = root?.cascadeModelConfigData?.clientModelConfigs;
  const list = Array.isArray(configs) ? configs : [];

  const planStatus = root?.planStatus || {};
  const planInfo = planStatus?.planInfo || {};
  const userTier = root?.userTier || {};
  const plan = {
    name: String(planInfo?.planName || '').trim(),
    tierName: String(userTier?.name || '').trim(),
    teamsTier: String(planInfo?.teamsTier || '').trim(),
    availablePromptCredits: Number.isFinite(Number(planStatus?.availablePromptCredits))
      ? Number(planStatus.availablePromptCredits)
      : null,
    availableFlowCredits: Number.isFinite(Number(planStatus?.availableFlowCredits))
      ? Number(planStatus.availableFlowCredits)
      : null,
    monthlyPromptCredits: Number.isFinite(Number(planInfo?.monthlyPromptCredits))
      ? Number(planInfo.monthlyPromptCredits)
      : null,
    monthlyFlowCredits: Number.isFinite(Number(planInfo?.monthlyFlowCredits))
      ? Number(planInfo.monthlyFlowCredits)
      : null,
  };

  const groups = new Map();
  let totalModels = 0;

  for (const cfg of list) {
    const q = cfg?.quotaInfo;
    if (!q || typeof q !== 'object') continue;
    const resetTime = typeof q.resetTime === 'string' ? q.resetTime.trim() : '';
    const hasRem = typeof q.remainingFraction === 'number' && Number.isFinite(q.remainingFraction);
    if (!hasRem && !resetTime) continue;

    // protobuf3 JSON 会省略数值为 0 的 float 字段：有 resetTime 且缺省 remainingFraction 表示已耗尽 (0)
    const rawRem = hasRem ? q.remainingFraction : 0;
    const remainingFraction = Math.max(0, Math.min(1, rawRem));
    const label = String(cfg?.label || cfg?.modelId || cfg?.modelOrAlias?.model || '').trim();
    const modelId = String(cfg?.modelOrAlias?.model || cfg?.modelId || '').trim();
    if (!label && !modelId) continue;

    totalModels++;
    const family = detectModelFamily(label, modelId);
    const serverPoolId = String(q.quotaId || q.poolId || cfg.quotaPoolId || '').trim();
    // 优先使用服务端显式池 ID；无服务端池 ID 时按 (family, resetTime) 稳定归组，
    // 绝不将不同厂商家族强行按 100% 余额拼成一池，避免用掉 1% 后凭空分裂
    const poolKey = serverPoolId
      ? `srv:${serverPoolId}`
      : `fam:${family}|${resetTime || 'none'}`;

    let bucket = groups.get(poolKey);
    if (!bucket) {
      bucket = {
        poolKey,
        resetTime,
        remainingFraction,
        minRemainingFraction: remainingFraction,
        hasDivergentFractions: false,
        families: new Set(),
        baseNames: new Set(),
        models: [],
        items: [],
      };
      groups.set(poolKey, bucket);
    } else if (Math.abs(bucket.remainingFraction - remainingFraction) > 0.005) {
      bucket.hasDivergentFractions = true;
      if (remainingFraction < bucket.minRemainingFraction) {
        bucket.minRemainingFraction = remainingFraction;
      }
    }
    bucket.families.add(family);
    const baseName = stripEffortSuffix(label || modelId);
    if (baseName) bucket.baseNames.add(baseName);
    bucket.models.push(label || modelId);
    bucket.items.push({ family, baseName, label: label || modelId, remainingFraction, resetTime });
  }

  // 若同家族内确有不同余量档位（如 Gemini Flash 与 Pro 独立计费），再按子系列（Flash vs 非 Flash）拆分
  const finalBuckets = [];
  for (const bucket of groups.values()) {
    if (bucket.hasDivergentFractions && bucket.families.size === 1 && bucket.families.has('gemini')) {
      const subMap = new Map();
      for (const it of bucket.items) {
        const subKey = /flash/i.test(it.baseName) ? 'flash' : 'pro';
        let sub = subMap.get(subKey);
        if (!sub) {
          sub = {
            resetTime: it.resetTime,
            remainingFraction: it.remainingFraction,
            families: new Set(['gemini']),
            baseNames: new Set(),
            models: [],
          };
          subMap.set(subKey, sub);
        } else if (it.remainingFraction < sub.remainingFraction) {
          sub.remainingFraction = it.remainingFraction;
        }
        if (it.baseName) sub.baseNames.add(it.baseName);
        sub.models.push(it.label);
      }
      finalBuckets.push(...subMap.values());
    } else {
      finalBuckets.push({
        resetTime: bucket.resetTime,
        remainingFraction: bucket.minRemainingFraction,
        families: bucket.families,
        baseNames: bucket.baseNames,
        models: bucket.models,
      });
    }
  }

  const pools = [];
  for (const bucket of finalBuckets) {
    const families = Array.from(bucket.families).sort(
      (a, b) => (FAMILY_ORDER[a] ?? 9) - (FAMILY_ORDER[b] ?? 9)
    );
    const primaryOrder = FAMILY_ORDER[families[0]] ?? 9;
    let remainingPct = Math.round(bucket.remainingFraction * 100);
    if (bucket.remainingFraction > 0 && remainingPct === 0) remainingPct = 1;
    const status = remainingPct <= 15 ? 'critical' : remainingPct <= 35 ? 'warn' : 'ok';
    const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    const resetInSec = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null;
    const name = derivePoolName(bucket.families, bucket.baseNames);
    const sampleModels = Array.from(bucket.baseNames)
      .filter((n) => !/orchestrator/i.test(n))
      .slice(0, 4);
    if (sampleModels.length === 0) {
      sampleModels.push(...Array.from(bucket.baseNames).slice(0, 3));
    }

    const fiveHour = {
      window: '5h',
      remainingFraction: Number(bucket.remainingFraction.toFixed(6)),
      remainingPct,
      status,
      resetTime: bucket.resetTime,
      resetInSec,
      resetText: formatResetCountdown(bucket.resetTime, nowMs),
    };

    pools.push({
      id: `${families.join('-')}-${pools.length}`,
      name,
      families,
      primaryOrder,
      remainingFraction: fiveHour.remainingFraction,
      remainingPct,
      status,
      resetTime: bucket.resetTime,
      resetInSec,
      resetText: fiveHour.resetText,
      fiveHour,
      weekly: null,
      modelCount: bucket.models.length,
      sampleModels,
    });
  }

  pools.sort((a, b) => {
    if (a.primaryOrder !== b.primaryOrder) return a.primaryOrder - b.primaryOrder;
    return a.remainingFraction - b.remainingFraction;
  });

  const hasExplicitConfigList = Array.isArray(configs);
  return {
    ok: pools.length > 0,
    hasExplicitConfigList,
    source: 'user-status',
    hasWeekly: false,
    plan,
    pools: pools.map(({ primaryOrder: _po, ...rest }) => rest),
    totalModels,
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

function localizeSummaryGroupName(displayName = '', families = []) {
  const raw = String(displayName || '').trim();
  if (/^gemini\s+models$/i.test(raw)) return 'Gemini 模型';
  if (/^claude\s+(?:and|&)\s+gpt\s+models$/i.test(raw)) return 'Claude 与 GPT 模型';
  if (/^claude\s+models$/i.test(raw)) return 'Claude 模型';
  if (/^gpt\s+models$/i.test(raw)) return 'GPT 模型';
  if (raw) return raw;
  if (families.length === 1) {
    if (families[0] === 'gemini') return 'Gemini 模型';
    if (families[0] === 'claude') return 'Claude 模型';
    if (families[0] === 'gpt') return 'GPT 模型';
  }
  return families.map((f) => FAMILY_DISPLAY[f] || f).join(' 与 ') || '模型配额';
}

function detectGroupFamilies(group) {
  const bucketIds = Array.isArray(group?.buckets) ? group.buckets.map((b) => String(b?.bucketId || '')).join(' ') : '';
  const hay = `${group?.displayName || ''} ${group?.description || ''} ${bucketIds}`;
  const set = new Set();
  if (/gemini|orchestrator|google/i.test(hay)) set.add('gemini');
  if (/claude|anthropic|opus|sonnet/i.test(hay)) set.add('claude');
  if (/\bgpt\b|gpt-|openai|\bo[134]\b/i.test(hay)) set.add('gpt');
  if (set.size === 0) set.add('other');
  return Array.from(set).sort((a, b) => (FAMILY_ORDER[a] ?? 9) - (FAMILY_ORDER[b] ?? 9));
}

function normalizeQuotaBucket(rawBucket, nowMs) {
  if (!rawBucket || typeof rawBucket !== 'object' || rawBucket.disabled) return null;
  const resetTime = typeof rawBucket.resetTime === 'string' ? rawBucket.resetTime.trim() : '';
  const hasRem = typeof rawBucket.remainingFraction === 'number' && Number.isFinite(rawBucket.remainingFraction);
  if (!hasRem && !resetTime) return null;
  const rawRem = hasRem ? rawBucket.remainingFraction : 0;
  const remainingFraction = Math.max(0, Math.min(1, rawRem));
  let remainingPct = Math.round(remainingFraction * 100);
  if (remainingFraction > 0 && remainingPct === 0) remainingPct = 1;
  const status = remainingPct <= 15 ? 'critical' : remainingPct <= 35 ? 'warn' : 'ok';
  const resetMs = resetTime ? Date.parse(resetTime) : NaN;
  const resetInSec = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : null;
  const rawWin = String(rawBucket.window || '').trim().toLowerCase();
  const idHay = `${rawWin} ${rawBucket.bucketId || ''} ${rawBucket.displayName || ''}`;
  let windowKind = rawWin || 'other';
  if (rawWin === 'weekly' || /weekly|7d|week/i.test(idHay)) windowKind = 'weekly';
  else if (rawWin === '5h' || /5h|five.?hour|5-hour/i.test(idHay)) windowKind = '5h';

  return {
    bucketId: String(rawBucket.bucketId || '').trim(),
    window: windowKind,
    displayName: String(rawBucket.displayName || '').trim(),
    remainingFraction: Number(remainingFraction.toFixed(6)),
    remainingPct,
    status,
    resetTime,
    resetInSec,
    resetText: formatResetCountdown(resetTime, nowMs),
  };
}

export function parseQuotaSummary(summaryPayload, { nowMs = Date.now(), plan = null, totalModels = 0 } = {}) {
  const root = summaryPayload?.response || summaryPayload || {};
  const rawGroups = Array.isArray(root?.groups) ? root.groups : [];
  const pools = [];
  let hasWeekly = false;

  for (const grp of rawGroups) {
    if (!grp || typeof grp !== 'object') continue;
    const rawBuckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    const normalized = rawBuckets.map((b) => normalizeQuotaBucket(b, nowMs)).filter(Boolean);
    if (normalized.length === 0) continue;

    const families = detectGroupFamilies(grp);
    const primaryOrder = FAMILY_ORDER[families[0]] ?? 9;
    const fiveHour = normalized.find((b) => b.window === '5h') || null;
    const weekly = normalized.find((b) => b.window === 'weekly') || null;
    if (weekly) hasWeekly = true;

    const primary = fiveHour || weekly || normalized[0];
    const tightestPct = Math.min(
      fiveHour ? fiveHour.remainingPct : 100,
      weekly ? weekly.remainingPct : 100
    );
    const overallStatus = tightestPct <= 15 ? 'critical' : tightestPct <= 35 ? 'warn' : 'ok';

    pools.push({
      id: `${families.join('-')}-${pools.length}`,
      name: localizeSummaryGroupName(grp.displayName, families),
      families,
      primaryOrder,
      description: String(grp.description || '').trim(),
      remainingFraction: primary.remainingFraction,
      remainingPct: primary.remainingPct,
      status: primary.status,
      overallStatus,
      resetTime: primary.resetTime,
      resetInSec: primary.resetInSec,
      resetText: primary.resetText,
      fiveHour,
      weekly,
      buckets: normalized,
    });
  }

  pools.sort((a, b) => a.primaryOrder - b.primaryOrder);

  return {
    ok: pools.length > 0,
    source: 'summary',
    hasWeekly,
    plan: plan || { name: '', tierName: '' },
    pools: pools.map(({ primaryOrder: _po, ...rest }) => rest),
    totalModels,
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 2. Streaming Whitelist JSON Projector for GeneratorMetadata (Single & Plural)
// ---------------------------------------------------------------------------

const SCALAR = 'scalar';
const DROP = Symbol('drop');
const JSON_ESCAPE_CHARS = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const JSON_PRIMITIVE_RE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

const GENERATOR_ENTRY_SCHEMA = {
  stepIndices: { '*': SCALAR },
  chatModel: {
    model: SCALAR,
    modelDisplayName: SCALAR,
    responseModel: SCALAR,
    usage: {
      model: SCALAR,
      apiProvider: SCALAR,
      inputTokens: SCALAR,
      outputTokens: SCALAR,
      responseOutputTokens: SCALAR,
      thinkingOutputTokens: SCALAR,
      cacheReadTokens: SCALAR,
      cacheWriteTokens: SCALAR,
      messageId: SCALAR,
      responseId: SCALAR,
    },
    chatStartMetadata: {
      createdAt: SCALAR,
      startStepIndex: SCALAR,
      checkpointIndex: SCALAR,
    },
  },
};

const USAGE_PROJECTION_SCHEMA = {
  generatorMetadata: { '*': GENERATOR_ENTRY_SCHEMA },
  generatorMetadatas: { '*': GENERATOR_ENTRY_SCHEMA },
};

function createStreamJsonProjector(rootSchema = USAGE_PROJECTION_SCHEMA, maxBytes = STREAM_MAX_BYTES) {
  const frames = [];
  let activeToken = null;
  let rootValue;
  let completed = false;
  let retainedBytes = 0;

  const raise = (msg) => {
    throw new Error(msg || 'Language Server 返回无效 JSON');
  };
  const addCost = (bytes) => {
    retainedBytes += bytes;
    if (retainedBytes > maxBytes) raise('RPC 投影超出安全内存上限');
  };
  const topFrame = () => frames[frames.length - 1];
  const resolveSlotSchema = () => {
    const top = topFrame();
    if (!top) return rootSchema;
    const key = top.isArray ? '*' : top.field;
    return top.schema && typeof top.schema === 'object' && Object.prototype.hasOwnProperty.call(top.schema, key)
      ? top.schema[key]
      : undefined;
  };
  const canReadValue = () => {
    const top = topFrame();
    return top ? top.stage === 'value' || top.stage === 'valueOrEnd' : !completed;
  };
  const commitValue = (val) => {
    const top = topFrame();
    if (!top) {
      if (completed) raise();
      rootValue = val;
      completed = true;
      return;
    }
    if (top.stage !== 'value' && top.stage !== 'valueOrEnd') raise();
    if (val !== DROP && top.target) {
      addCost(24);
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
    top.stage = 'commaOrEnd';
    top.field = null;
  };
  const appendStr = (text) => {
    const tk = activeToken;
    if (!tk.isKey && tk.schema !== SCALAR) return;
    if (tk.truncated) return;
    tk.buf += text;
    const cap = tk.isKey ? 256 : 512;
    if (tk.buf.length > cap) {
      tk.buf = tk.isKey ? '' : tk.buf.slice(0, cap);
      tk.truncated = true;
    }
  };
  const closeStr = () => {
    const tk = activeToken;
    activeToken = null;
    if (tk.isKey) {
      const top = topFrame();
      top.field = tk.truncated ? null : tk.buf;
      top.stage = 'colon';
      return;
    }
    let out = DROP;
    if (tk.schema === SCALAR) {
      out = tk.buf;
      addCost(out.length * 2);
    }
    commitValue(out);
  };
  const closePrim = () => {
    const tk = activeToken;
    activeToken = null;
    if (!JSON_PRIMITIVE_RE.test(tk.buf)) raise();
    commitValue(tk.schema === SCALAR ? JSON.parse(tk.buf) : DROP);
  };
  const onDelim = (ch) => {
    const top = topFrame();
    if (ch === '{' || ch === '[') {
      if (!canReadValue() || frames.length >= STREAM_MAX_DEPTH) raise();
      const isArray = ch === '[';
      const schema = resolveSlotSchema();
      const keep = typeof schema === 'object' && schema !== null;
      const target = keep ? (isArray ? [] : {}) : null;
      if (target) addCost(48);
      frames.push({
        schema,
        isArray,
        target,
        field: null,
        stage: isArray ? 'valueOrEnd' : 'keyOrEnd',
      });
      return;
    }
    if (ch === '}' || ch === ']') {
      const emptyStage = top && (top.isArray ? 'valueOrEnd' : 'keyOrEnd');
      if (!top || top.isArray !== (ch === ']') || (top.stage !== 'commaOrEnd' && top.stage !== emptyStage)) {
        raise();
      }
      frames.pop();
      commitValue(top.target || DROP);
      return;
    }
    if (ch === ':') {
      if (!top || top.isArray || top.stage !== 'colon') raise();
      top.stage = 'value';
      return;
    }
    if (ch === ',') {
      if (!top || top.stage !== 'commaOrEnd') raise();
      top.stage = top.isArray ? 'value' : 'key';
      return;
    }
    raise();
  };

  return {
    write(chunk) {
      let pos = 0;
      while (pos < chunk.length) {
        const tk = activeToken;
        if (tk && tk.kind === 'str') {
          if (tk.esc === 1) {
            const ch = chunk[pos++];
            if (ch === 'u') {
              tk.esc = 2;
              tk.hex = '';
              continue;
            }
            const mapped = JSON_ESCAPE_CHARS[ch];
            if (mapped === undefined) raise();
            appendStr(mapped);
            tk.esc = 0;
            continue;
          }
          if (tk.esc === 2) {
            const ch = chunk[pos++];
            if (!/[0-9a-f]/i.test(ch)) raise();
            tk.hex += ch;
            if (tk.hex.length === 4) {
              appendStr(String.fromCharCode(parseInt(tk.hex, 16)));
              tk.esc = 0;
            }
            continue;
          }
          const scan = /["\\\x00-\x1f]/g;
          scan.lastIndex = pos;
          const hit = scan.exec(chunk);
          const segEnd = hit ? hit.index : chunk.length;
          appendStr(chunk.slice(pos, segEnd));
          pos = segEnd;
          if (!hit) continue;
          const ctrl = chunk[pos++];
          if (ctrl === '"') closeStr();
          else if (ctrl === '\\') tk.esc = 1;
          else raise();
          continue;
        }
        if (tk && tk.kind === 'prim') {
          const start = pos;
          while (pos < chunk.length && /[a-zA-Z0-9+\-.]/.test(chunk[pos])) pos++;
          tk.buf += chunk.slice(start, pos);
          if (tk.buf.length > 256) raise();
          if (pos < chunk.length) closePrim();
          continue;
        }
        const ch = chunk[pos++];
        if (ch === ' ' || ch === '\r' || ch === '\n' || ch === '\t') continue;
        if (ch === '"') {
          const top = topFrame();
          const isKey = Boolean(top && !top.isArray && (top.stage === 'key' || top.stage === 'keyOrEnd'));
          if (!isKey && !canReadValue()) raise();
          activeToken = {
            kind: 'str',
            isKey,
            schema: isKey ? null : resolveSlotSchema(),
            buf: '',
            truncated: false,
            esc: 0,
            hex: '',
          };
          continue;
        }
        if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
          onDelim(ch);
          continue;
        }
        if (!canReadValue() || !/[tfn\d-]/.test(ch)) raise();
        activeToken = { kind: 'prim', schema: resolveSlotSchema(), buf: ch };
      }
    },
    finish() {
      if (activeToken && activeToken.kind === 'prim') closePrim();
      if (activeToken || frames.length || !completed || !rootValue || typeof rootValue !== 'object') {
        raise();
      }
      return rootValue;
    },
  };
}

function streamGeneratorMetadataPage(rawAddr, csrfToken, cascadeId, offset = 0, { timeoutMs = 8000 } = {}) {
  const endpoint = parseLsEndpoint(rawAddr);
  const payloadText = JSON.stringify({
    cascadeId,
    generatorMetadataOffset: offset,
    includeMessages: false,
  });
  const protos = endpoint.explicitProtocol ? [endpoint.explicitProtocol] : ['http', 'https'];

  const attempt = (proto) =>
    new Promise((resolve, reject) => {
      const mod = proto === 'https' ? https : http;
      const filter = createStreamJsonProjector(USAGE_PROJECTION_SCHEMA);
      const headers = {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'Content-Length': Buffer.byteLength(payloadText, 'utf8'),
      };
      if (csrfToken) headers['x-codeium-csrf-token'] = csrfToken;

      const req = mod.request(
        {
          hostname: endpoint.host,
          port: endpoint.port,
          path: `${RPC_SERVICE}GetCascadeTrajectoryGeneratorMetadata`,
          method: 'POST',
          agent: false,
          ...(proto === 'https' && endpoint.isLoopback ? { rejectUnauthorized: false } : {}),
          headers,
        },
        (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            reject(Object.assign(new Error(`RPC HTTP ${res.statusCode}`), { status: res.statusCode }));
            return;
          }
          res.setEncoding('utf8');
          let failed = false;
          res.on('data', (chunk) => {
            if (failed) return;
            try {
              filter.write(chunk);
            } catch (err) {
              failed = true;
              res.destroy();
              reject(err);
            }
          });
          res.on('error', (err) => {
            if (!failed) {
              failed = true;
              reject(err);
            }
          });
          res.on('end', () => {
            if (failed) return;
            try {
              resolve(filter.finish());
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(new Error('读取会话用量元数据超时'), { code: 'timeout' }));
      });
      req.end(payloadText);
    });

  return (async () => {
    let lastErr = null;
    for (const proto of protos) {
      try {
        return await attempt(proto);
      } catch (err) {
        lastErr = err;
        if (err && typeof err.status === 'number') throw err;
      }
    }
    throw lastErr || new Error('读取会话用量元数据失败');
  })();
}

async function fetchAllGeneratorMetadataPages(rawAddr, csrfToken, cascadeId, { timeoutMs = 8000 } = {}) {
  const all = [];
  let offset = 0;
  for (let pageIdx = 0; pageIdx < MAX_LS_PAGES_PER_CONV; pageIdx++) {
    const page = await streamGeneratorMetadataPage(rawAddr, csrfToken, cascadeId, offset, { timeoutMs });
    const items = Array.isArray(page?.generatorMetadata)
      ? page.generatorMetadata
      : Array.isArray(page?.generatorMetadatas)
        ? page.generatorMetadatas
        : [];
    if (items.length === 0) break;
    all.push(...items);
    offset += items.length;
    // 若服务端不分页直接返回全量（或尾页明显少于单页），下一次带 offset=all.length 会立即返回空数组
    if (items.length < 50 && pageIdx > 0) break;
  }
  return { generatorMetadata: all };
}

// ---------------------------------------------------------------------------
// 3. Usage Aggregation, Streamed Transcript Backfill, Cache-Drop & Heatmap
// ---------------------------------------------------------------------------

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function formatLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyDayBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
    cacheDrops: 0,
  };
}

export function detectCacheDrops(entries, { convId = '', fallbackIso = '' } = {}) {
  if (!Array.isArray(entries) || entries.length < 3) return [];
  const drops = [];
  let prev = null; // 最近一次高命中/基准轮次
  let pendingDrop = null; // 首次低命中先观察，连续 >=2 轮均低命中才确认为持续掉命（彻底过滤服务端单次隐式分片回源）

  for (let i = 0; i < entries.length; i++) {
    const cm = entries[i]?.chatModel;
    const usage = cm?.usage;
    if (!usage || typeof usage !== 'object') continue;

    const inputTokens = toNum(usage.inputTokens);
    const cacheReadTokens = toNum(usage.cacheReadTokens);
    const cacheWriteTokens = toNum(usage.cacheWriteTokens);
    const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;

    const model = String(cm.model || usage.model || cm.responseModel || '').trim();
    const modelLabel = String(cm.modelDisplayName || model).trim();
    const checkpointIndex =
      cm.chatStartMetadata?.checkpointIndex !== undefined ? String(cm.chatStartMetadata.checkpointIndex) : '';
    const rawCreatedAt = String(cm.chatStartMetadata?.createdAt || '').trim();
    const tsMs = rawCreatedAt ? Date.parse(rawCreatedAt) : NaN;
    const firstStep = Array.isArray(entries[i]?.stepIndices) ? Number(entries[i].stepIndices[0]) : NaN;

    // 即使当前是短请求（<8k），也要更新模型/检查点边界，防止跨模型误报
    if (totalInput < 8000) {
      if (prev && ((model && prev.model && model !== prev.model) || checkpointIndex !== prev.checkpointIndex)) {
        prev = null;
        pendingDrop = null;
      }
      continue;
    }

    const hitRate = cacheReadTokens / totalInput;

    const checkWithinWindow = (base) => {
      if (!base) return false;
      const sameModel = !model || !base.model || model === base.model;
      const sameCheckpoint = checkpointIndex === base.checkpointIndex;
      if (!sameModel || !sameCheckpoint) return false;
      const hasStepAdvance =
        Number.isFinite(firstStep) && Number.isFinite(base.firstStep) && firstStep > base.firstStep;
      if (Number.isFinite(tsMs) && Number.isFinite(base.tsMs)) {
        const gapMs = tsMs - base.tsMs;
        if (gapMs === 0 && !hasStepAdvance) return false;
        return gapMs >= 0 && gapMs <= 10 * 60 * 1000;
      }
      if (Number.isFinite(firstStep) && Number.isFinite(base.firstStep)) {
        const stepGap = firstStep - base.firstStep;
        return stepGap > 0 && stepGap <= 15;
      }
      return false;
    };

    if (pendingDrop) {
      if (checkWithinWindow(pendingDrop.last) && hitRate < 0.35) {
        drops.push({
          convId,
          // 仅使用真实请求时间戳，绝不用文件 mtime 伪造近期掉命告警
          at: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : pendingDrop.at || '',
          prevPct: Math.round(pendingDrop.prevHitRate * 100),
          currPct: Math.round(hitRate * 100),
          wastedTokens: pendingDrop.wastedTokens + inputTokens + cacheWriteTokens,
          model: modelLabel || model,
        });
        pendingDrop = null;
        prev = { hitRate, model, checkpointIndex, tsMs, firstStep };
        continue;
      }
      // 下一轮迅速恢复命中（服务端单次分片轮换）-> 丢弃假警报
      pendingDrop = null;
    }

    if (prev && checkWithinWindow(prev) && prev.hitRate >= 0.5 && hitRate <= prev.hitRate - 0.35 && hitRate < 0.35) {
      pendingDrop = {
        prevHitRate: prev.hitRate,
        at: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : '',
        wastedTokens: inputTokens + cacheWriteTokens,
        last: { hitRate, model, checkpointIndex, tsMs, firstStep },
      };
      continue;
    }

    prev = { hitRate, model, checkpointIndex, tsMs, firstStep };
  }
  return drops;
}

export function aggregateConversationUsage(entries, { convId = '', fallbackIso = '' } = {}) {
  const daily = {};
  const fallbackMs = fallbackIso ? Date.parse(fallbackIso) : Date.now();
  const safeFallbackMs = Number.isFinite(fallbackMs) ? fallbackMs : Date.now();
  const seenMsgIds = new Set();
  const dedupedEntries = [];
  let totalRequests = 0;

  if (Array.isArray(entries)) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const cm = entry?.chatModel;
      const usage = cm?.usage;
      if (!usage || typeof usage !== 'object') {
        dedupedEntries.push(entry);
        continue;
      }

      const msgId = String(usage.messageId || usage.responseId || '').trim();
      if (msgId) {
        if (seenMsgIds.has(msgId)) continue;
        seenMsgIds.add(msgId);
      }
      dedupedEntries.push(entry);

      const inputTokens = toNum(usage.inputTokens);
      const outputTokens = toNum(usage.outputTokens);
      const thinkingTokens = toNum(usage.thinkingOutputTokens);
      const cacheReadTokens = toNum(usage.cacheReadTokens);
      const cacheWriteTokens = toNum(usage.cacheWriteTokens);
      if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) continue;

      const createdAt = String(cm.chatStartMetadata?.createdAt || '').trim();
      const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
      const dayKey = formatLocalDateKey(Number.isFinite(parsedMs) ? parsedMs : safeFallbackMs);
      if (!daily[dayKey]) daily[dayKey] = emptyDayBucket();
      const b = daily[dayKey];
      b.inputTokens += inputTokens;
      b.outputTokens += outputTokens;
      b.thinkingTokens += thinkingTokens;
      b.cacheReadTokens += cacheReadTokens;
      b.cacheWriteTokens += cacheWriteTokens;
      b.requests += 1;
      totalRequests += 1;
    }
  }

  const cacheDrops = detectCacheDrops(dedupedEntries, { convId });
  for (const drop of cacheDrops) {
    const ms = drop.at ? Date.parse(drop.at) : safeFallbackMs;
    const dayKey = formatLocalDateKey(Number.isFinite(ms) ? ms : safeFallbackMs);
    if (!daily[dayKey]) daily[dayKey] = emptyDayBucket();
    daily[dayKey].cacheDrops += 1;
  }

  return { daily, cacheDrops: cacheDrops.slice(-5), requests: totalRequests };
}

function pushTranscriptLine(line, entries, state) {
  const isCheckpoint = line.includes('"CHECKPOINT"');
  const isPlanner = line.includes('"PLANNER_RESPONSE"');
  if (!isCheckpoint && !isPlanner) return;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (obj?.type === 'CHECKPOINT') {
    state.checkpointEpoch++;
    return;
  }
  if (obj?.type !== 'PLANNER_RESPONSE') return;

  const inputTokens = toNum(obj.input_tokens);
  const cacheReadTokens = toNum(obj.cache_read_tokens);
  const outputTokens = toNum(obj.output_tokens);
  const cacheWriteTokens = toNum(obj.cache_write_tokens);
  if (inputTokens + cacheReadTokens + outputTokens + cacheWriteTokens === 0) return;

  entries.push({
    stepIndices: Number.isFinite(Number(obj.step_index)) ? [Number(obj.step_index)] : [],
    chatModel: {
      model: String(obj.model || '').trim(),
      modelDisplayName: String(obj.model || '').trim(),
      usage: {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        cacheWriteTokens,
        thinkingOutputTokens: toNum(obj.thinking_output_tokens),
      },
      chatStartMetadata: {
        // 仅保留真实记录时间戳，不拿文件 mtime 伪造
        createdAt: String(obj.created_at || '').trim(),
        checkpointIndex: String(state.checkpointEpoch),
      },
    },
  });
}

export function parseTranscriptJsonlUsage(rawText, { convId = '', fallbackIso = '' } = {}) {
  const entries = [];
  const state = { checkpointEpoch: 0 };
  const text = String(rawText || '');
  let start = 0;
  while (start < text.length) {
    let nl = text.indexOf('\n', start);
    if (nl < 0) nl = text.length;
    const line = text.slice(start, nl).trim();
    start = nl + 1;
    if (line) pushTranscriptLine(line, entries, state);
  }
  return aggregateConversationUsage(entries, { convId, fallbackIso });
}

async function parseTranscriptFileStreamed(filePath, { convId = '', fallbackIso = '' } = {}) {
  const entries = [];
  const state = { checkpointEpoch: 0 };
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line) pushTranscriptLine(line, entries, state);
    }
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      input.destroy();
    } catch {}
  }
  return aggregateConversationUsage(entries, { convId, fallbackIso });
}

function summarizeWindow(buckets) {
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let requests = 0;
  let cacheDrops = 0;
  let activeDays = 0;

  for (const b of buckets) {
    if (!b) continue;
    const dayTotal = b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens;
    if (dayTotal > 0 || b.requests > 0) activeDays++;
    inputTokens += b.inputTokens;
    outputTokens += b.outputTokens;
    thinkingTokens += b.thinkingTokens;
    cacheReadTokens += b.cacheReadTokens;
    cacheWriteTokens += b.cacheWriteTokens;
    requests += b.requests;
    cacheDrops += b.cacheDrops;
  }

  // 与 context_monitor.js 口径一致：totalInput 计入 input + cacheRead + cacheWrite
  const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = totalInput + outputTokens;
  const cacheHitRate = totalInput > 0 ? Math.round((cacheReadTokens / totalInput) * 1000) / 10 : 0;

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
    requests,
    activeDays,
    cacheDrops,
  };
}

export function buildUsageSummary(ledger, { nowMs = Date.now(), weeks = 12 } = {}) {
  const snapshots = ledger?.convSnapshots && typeof ledger.convSnapshots === 'object' ? ledger.convSnapshots : {};
  const mergedDaily = {};
  const allDrops = [];

  for (const snap of Object.values(snapshots)) {
    if (!snap || typeof snap !== 'object') continue;
    if (snap.daily && typeof snap.daily === 'object') {
      for (const [dayKey, b] of Object.entries(snap.daily)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || !b) continue;
        if (!mergedDaily[dayKey]) mergedDaily[dayKey] = emptyDayBucket();
        const dst = mergedDaily[dayKey];
        dst.inputTokens += toNum(b.inputTokens);
        dst.outputTokens += toNum(b.outputTokens);
        dst.thinkingTokens += toNum(b.thinkingTokens);
        dst.cacheReadTokens += toNum(b.cacheReadTokens);
        dst.cacheWriteTokens += toNum(b.cacheWriteTokens);
        dst.requests += toNum(b.requests);
        dst.cacheDrops += toNum(b.cacheDrops);
      }
    }
    if (Array.isArray(snap.cacheDrops)) {
      for (const d of snap.cacheDrops) {
        if (d && typeof d === 'object') allDrops.push(d);
      }
    }
  }

  const todayDate = new Date(nowMs);
  todayDate.setHours(0, 0, 0, 0);
  const todayKey = formatLocalDateKey(todayDate.getTime());

  const last7Keys = [];
  for (let i = 0; i < 7; i++) {
    const dt = new Date(todayDate.getTime() - i * 86_400_000);
    last7Keys.push(formatLocalDateKey(dt.getTime()));
  }

  const todayDowMon0 = (todayDate.getDay() + 6) % 7;
  const endSundayMs = todayDate.getTime() + (6 - todayDowMon0) * 86_400_000;
  const totalCells = Math.max(4, Math.min(26, weeks)) * 7;
  const startMondayMs = endSundayMs - (totalCells - 1) * 86_400_000;

  const rawCells = [];
  const nonZeroTotals = [];
  for (let idx = 0; idx < totalCells; idx++) {
    const cellMs = startMondayMs + idx * 86_400_000;
    const isFuture = cellMs > todayDate.getTime();
    const dateKey = formatLocalDateKey(cellMs);
    const b = !isFuture ? mergedDaily[dateKey] : null;
    const totalTokens = b ? b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens : 0;
    if (totalTokens > 0) nonZeroTotals.push(totalTokens);
    rawCells.push({
      date: dateKey,
      dow: idx % 7,
      week: Math.floor(idx / 7),
      totalTokens,
      cacheReadTokens: b ? b.cacheReadTokens : 0,
      requests: b ? b.requests : 0,
      cacheDrops: b ? b.cacheDrops : 0,
      future: isFuture,
      level: 0,
    });
  }

  nonZeroTotals.sort((a, b) => a - b);
  const q1 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.25)] : 0;
  const q2 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.5)] : 0;
  const q3 = nonZeroTotals.length ? nonZeroTotals[Math.floor(nonZeroTotals.length * 0.78)] : 0;

  for (const cell of rawCells) {
    if (cell.future || cell.totalTokens <= 0) {
      cell.level = 0;
    } else if (cell.totalTokens >= q3 && q3 > 0) {
      cell.level = 4;
    } else if (cell.totalTokens >= q2 && q2 > 0) {
      cell.level = 3;
    } else if (cell.totalTokens >= q1 && q1 > 0) {
      cell.level = 2;
    } else {
      cell.level = 1;
    }
  }

  const todaySummary = summarizeWindow(mergedDaily[todayKey] ? [mergedDaily[todayKey]] : []);
  allDrops.sort((a, b) => (Date.parse(b.at || '') || 0) - (Date.parse(a.at || '') || 0));
  // 仅当今日确有有效输入样本、近 30 分钟内发生持续掉命且今日整体命中率确有明显劣化（<70%）时才提示
  const recentCacheDrop =
    todaySummary.requests > 0 && todaySummary.cacheHitRate < 70
      ? allDrops.find((d) => {
          const ts = Date.parse(d.at || '');
          return Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts <= 30 * 60 * 1000;
        }) || null
      : null;

  return {
    ok: true,
    todayKey,
    today: todaySummary,
    last7d: summarizeWindow(last7Keys.map((k) => mergedDaily[k]).filter(Boolean)),
    total: summarizeWindow(Object.values(mergedDaily)),
    weeks,
    heatmap: rawCells,
    recentCacheDrop,
    trackedConversations: Object.keys(snapshots).length,
    updatedAt: ledger?.updatedAt || new Date(nowMs).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 4. Safe Atomic Ledger Persistence & Sidecar Service Factory
// ---------------------------------------------------------------------------

function mergeLedgers(diskLedger, memLedger) {
  const merged = {
    version: 1,
    updatedAt: memLedger.updatedAt || diskLedger.updatedAt || '',
    convSnapshots: { ...(diskLedger.convSnapshots || {}) },
  };
  for (const [id, snap] of Object.entries(memLedger.convSnapshots || {})) {
    const prev = merged.convSnapshots[id];
    if (!prev || (snap?.syncedAt || 0) >= (prev?.syncedAt || 0)) {
      merged.convSnapshots[id] = snap;
    }
  }
  return merged;
}

function readLedger(filePath) {
  try {
    if (!existsSync(filePath)) {
      return { version: 1, updatedAt: '', convSnapshots: {} };
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.convSnapshots && typeof parsed.convSnapshots === 'object') {
      return parsed;
    }
  } catch {
    // 若损坏不清空磁盘原件，返回空内存对象等待下次正常合并写回
  }
  return { version: 1, updatedAt: '', convSnapshots: {} };
}

function atomicWriteLedger(filePath, memLedger) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  // 落盘前再读取并合并磁盘最新版本，避免双 Sidecar 并发互相覆盖
  const latestDisk = readLedger(filePath);
  const finalData = mergeLedgers(latestDisk, memLedger);
  const payload = JSON.stringify(finalData, null, 2) + '\n';
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;

  try {
    writeFileSync(tmpPath, payload, 'utf8');
    let renamed = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!renamed) {
      // 严禁直接覆盖正式 JSON（防半写损坏），直接抛出并保留原账本完整
      throw lastErr || new Error('原子替换用量账本失败');
    }
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
}

function pruneOldLedgerEntries(ledger, nowMs = Date.now()) {
  const cutoffMs = nowMs - LEDGER_RETENTION_DAYS * 86_400_000;
  const cutoffKey = formatLocalDateKey(cutoffMs);
  const snapshots = ledger.convSnapshots || {};
  for (const [convId, snap] of Object.entries(snapshots)) {
    if (!snap || typeof snap !== 'object') {
      delete snapshots[convId];
      continue;
    }
    if (snap.daily && typeof snap.daily === 'object') {
      for (const dayKey of Object.keys(snap.daily)) {
        if (dayKey < cutoffKey) delete snap.daily[dayKey];
      }
      if (Object.keys(snap.daily).length === 0) {
        delete snapshots[convId];
      }
    }
  }
}

async function scanBrainTranscriptsIntoLedger(ledger, brainDir, nowMs = Date.now()) {
  if (!brainDir || !existsSync(brainDir)) return { dirty: false, coveredIds: new Set() };
  const coveredIds = new Set();
  const cutoffMs = nowMs - LEDGER_RETENTION_DAYS * 86_400_000;
  let dirty = false;
  let scanned = 0;

  let entries;
  try {
    entries = readdirSync(brainDir);
  } catch {
    return { dirty: false, coveredIds };
  }

  for (const convId of entries) {
    if (scanned >= MAX_TRANSCRIPTS_PER_PASS) break;
    const tPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = statSync(tPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRANSCRIPT_BYTES) continue;
    if (st.mtimeMs < cutoffMs) continue;

    const sig = `${Math.floor(st.mtimeMs)}:${st.size}`;
    const prev = ledger.convSnapshots[convId];
    if (prev && prev.source === 'transcript' && prev.fileSig === sig && prev.requests > 0 && prev.cacheDropAlgo === 2) {
      coveredIds.add(convId);
      continue;
    }

    scanned++;
    try {
      // 大文件自动采用流式行扫描，小文件直接读取以追求极致速度
      const agg =
        st.size > 4 * 1024 * 1024
          ? await parseTranscriptFileStreamed(tPath, { convId, fallbackIso: new Date(st.mtimeMs).toISOString() })
          : parseTranscriptJsonlUsage(readFileSync(tPath, 'utf8'), {
              convId,
              fallbackIso: new Date(st.mtimeMs).toISOString(),
            });

      // 仅当确实提取到有效用量记录时才标记为已覆盖，绝不让只有 USER_INPUT 的日志跳过 LS 回填或覆盖旧快照
      if (agg.requests > 0) {
        coveredIds.add(convId);
        ledger.convSnapshots[convId] = {
          source: 'transcript',
          fileSig: sig,
          cacheDropAlgo: 2,
          requests: agg.requests,
          syncedAt: nowMs,
          daily: agg.daily,
          cacheDrops: agg.cacheDrops,
        };
        dirty = true;
      }
    } catch {
      // 跳过单个损坏或正在写入的日志，保留旧快照
    }
  }
  return { dirty, coveredIds };
}

export function createQuotaUsageService({
  getLsConfigFn,
  getDataDirFn,
  getBrainDirFn = () => join(homedir(), '.gemini', 'antigravity', 'brain'),
  invokeRpcFn = null,
  streamGeneratorMetaFn = null,
} = {}) {
  let quotaCache = { at: 0, value: null, pending: null, expiredRetrySig: '', expiredRetryAt: 0 };
  let usageCache = { at: 0, value: null, pending: null };

  const getLedgerPath = () => join(getDataDirFn(), 'usage-stats.json');

  const callRpc = async (method, body = {}, opts = {}) => {
    const cfg = getLsConfigFn?.();
    if (!cfg || !cfg.addr) {
      throw Object.assign(new Error('尚未连接到 Antigravity 语言服务'), { code: 'ls_unavailable' });
    }
    if (typeof invokeRpcFn === 'function') {
      return invokeRpcFn(method, body, opts);
    }
    return callLocalLsRpc(cfg.addr, cfg.csrf || '', method, body, {
      timeoutMs: opts.timeoutMs || 4000,
      connectHeader: true,
    });
  };

  const fetchGenMeta = async (cascadeId) => {
    const cfg = getLsConfigFn?.();
    if (!cfg || !cfg.addr) return { generatorMetadata: [] };
    if (typeof streamGeneratorMetaFn === 'function') {
      return streamGeneratorMetaFn(cascadeId);
    }
    return fetchAllGeneratorMetadataPages(cfg.addr, cfg.csrf || '', cascadeId, { timeoutMs: 8000 });
  };

  function refreshBucketCountdown(bucket, now) {
    if (!bucket || typeof bucket !== 'object') return bucket;
    const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    const resetInSec = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - now) / 1000)) : null;
    return {
      ...bucket,
      resetInSec,
      resetText: formatResetCountdown(bucket.resetTime, now),
    };
  }

  function isBucketExpired(bucket, now) {
    const ms = bucket?.resetTime ? Date.parse(bucket.resetTime) : NaN;
    return Number.isFinite(ms) && ms <= now;
  }

  function getExpiredSig(val, now) {
    if (!val || !Array.isArray(val.pools)) return '';
    const parts = [];
    for (const p of val.pools) {
      if (isBucketExpired(p, now)) parts.push(`${p.id}:p:${p.resetTime}`);
      if (isBucketExpired(p?.fiveHour, now)) parts.push(`${p.id}:5h:${p.fiveHour.resetTime}`);
      if (isBucketExpired(p?.weekly, now)) parts.push(`${p.id}:wk:${p.weekly.resetTime}`);
    }
    return parts.join('|');
  }

  function mergeSummaryWithFallback(summaryParsed, fallbackParsed) {
    if (!summaryParsed || !Array.isArray(summaryParsed.pools) || summaryParsed.pools.length === 0) {
      return fallbackParsed;
    }
    const fbPools = Array.isArray(fallbackParsed?.pools) ? fallbackParsed.pools : [];
    const coveredFamilies = new Set();
    const mergedPools = summaryParsed.pools.map((sp) => {
      const fams = Array.isArray(sp.families) ? sp.families : [];
      fams.forEach((f) => coveredFamilies.add(f));
      if (sp.fiveHour) return sp;
      // 新接口仅返回周配额时，从旧接口按家族补全 5 小时余量，绝不伪造
      const matchingFb = fbPools.filter(
        (fp) => Array.isArray(fp.families) && fp.families.some((f) => fams.includes(f)) && fp.fiveHour
      );
      if (matchingFb.length === 0) return sp;
      matchingFb.sort((a, b) => a.fiveHour.remainingFraction - b.fiveHour.remainingFraction);
      const fbFive = matchingFb[0].fiveHour;
      const tightestPct = Math.min(
        fbFive.remainingPct,
        sp.weekly ? sp.weekly.remainingPct : 100
      );
      const overallStatus = tightestPct <= 15 ? 'critical' : tightestPct <= 35 ? 'warn' : 'ok';
      return {
        ...sp,
        fiveHour: fbFive,
        remainingFraction: fbFive.remainingFraction,
        remainingPct: fbFive.remainingPct,
        status: fbFive.status,
        overallStatus,
        resetTime: fbFive.resetTime,
        resetInSec: fbFive.resetInSec,
        resetText: fbFive.resetText,
      };
    });

    // 保留未被新接口覆盖的旧接口家族池（例如新接口仅返回 Gemini、漏掉 Claude/GPT 时）
    for (const fp of fbPools) {
      const fams = Array.isArray(fp.families) ? fp.families : [];
      if (fams.length > 0 && fams.every((f) => !coveredFamilies.has(f))) {
        mergedPools.push(fp);
      }
    }
    mergedPools.sort((a, b) => {
      const oa = FAMILY_ORDER[a.families?.[0]] ?? 9;
      const ob = FAMILY_ORDER[b.families?.[0]] ?? 9;
      return oa - ob;
    });

    return {
      ...summaryParsed,
      ok: mergedPools.length > 0,
      hasWeekly: mergedPools.some((p) => Boolean(p.weekly)),
      pools: mergedPools,
      plan: fallbackParsed?.plan?.name || fallbackParsed?.plan?.tierName ? fallbackParsed.plan : summaryParsed.plan,
      totalModels: fallbackParsed?.totalModels || summaryParsed.totalModels || 0,
    };
  }

  async function getQuotaStatus({ force = false } = {}) {
    const now = Date.now();
    const expiredSig = getExpiredSig(quotaCache.value, now);
    // 同一已过期 resetTime 仅立即穿透一次，随后退避 15 秒，避免 LS 持续返回旧时间导致每次请求双倍 RPC
    const shouldBypassForExpiry = Boolean(
      expiredSig && (expiredSig !== quotaCache.expiredRetrySig || now - quotaCache.expiredRetryAt >= 15_000)
    );
    if (!force && !shouldBypassForExpiry && quotaCache.value && now - quotaCache.at < QUOTA_CACHE_TTL_MS) {
      const refreshedPools = quotaCache.value.pools.map((p) => {
        const nextBase = refreshBucketCountdown(p, now);
        return {
          ...nextBase,
          fiveHour: refreshBucketCountdown(p.fiveHour, now),
          weekly: refreshBucketCountdown(p.weekly, now),
          buckets: Array.isArray(p.buckets) ? p.buckets.map((b) => refreshBucketCountdown(b, now)) : undefined,
        };
      });
      return { ...quotaCache.value, pools: refreshedPools };
    }
    if (quotaCache.pending) return quotaCache.pending;

    quotaCache.pending = (async () => {
      try {
        const [summarySettled, userStatusSettled] = await Promise.allSettled([
          callRpc('RetrieveUserQuotaSummary', {}, { timeoutMs: 3500 }),
          callRpc(
            'GetUserStatus',
            { metadata: { ideName: 'antigravity', extensionName: 'antigravity' } },
            { timeoutMs: 3500 }
          ),
        ]);

        const fetchedNow = Date.now();
        const userStatusRaw = userStatusSettled.status === 'fulfilled' ? userStatusSettled.value : null;
        const fallbackParsed = userStatusRaw ? parseQuotaPools(userStatusRaw, { nowMs: fetchedNow }) : null;

        let parsed = null;
        if (summarySettled.status === 'fulfilled' && summarySettled.value) {
          const summaryParsed = parseQuotaSummary(summarySettled.value, {
            nowMs: fetchedNow,
            plan: fallbackParsed?.plan || { name: '', tierName: '' },
            totalModels: fallbackParsed?.totalModels || 0,
          });
          if (summaryParsed.ok && summaryParsed.pools.length > 0) {
            parsed = mergeSummaryWithFallback(summaryParsed, fallbackParsed);
          }
        }
        if (!parsed && fallbackParsed && fallbackParsed.pools.length > 0) {
          parsed = fallbackParsed;
        }
        if (!parsed) {
          // 若服务端返回缺少配额字段的空对象，保留上次有效快照并标明 stale，绝不把正常徽标清空隐藏
          if (quotaCache.value && quotaCache.value.pools?.length > 0) {
            return { ...quotaCache.value, stale: true, error: '配额接口返回空数据，已保留上次有效余量' };
          }
          if (fallbackParsed && fallbackParsed.hasExplicitConfigList) {
            return fallbackParsed;
          }
          const reason =
            (summarySettled.status === 'rejected' && summarySettled.reason) ||
            (userStatusSettled.status === 'rejected' && userStatusSettled.reason);
          throw reason || new Error('配额拉取失败');
        }

        const nextExpiredSig = getExpiredSig(parsed, Date.now());
        quotaCache = {
          at: Date.now(),
          value: parsed,
          pending: null,
          expiredRetrySig: nextExpiredSig,
          expiredRetryAt: nextExpiredSig ? Date.now() : 0,
        };
        return parsed;
      } catch (err) {
        if (quotaCache.value) {
          return { ...quotaCache.value, stale: true, error: err?.message || '配额拉取失败' };
        }
        return {
          ok: false,
          hasWeekly: false,
          plan: { name: '', tierName: '' },
          pools: [],
          totalModels: 0,
          error: err?.message || '尚未连接到 Antigravity 语言服务',
          fetchedAt: new Date().toISOString(),
        };
      } finally {
        quotaCache.pending = null;
      }
    })();

    return quotaCache.pending;
  }

  async function syncUsageLedger({ force = false } = {}) {
    const now = Date.now();
    const ledgerPath = getLedgerPath();
    const ledger = readLedger(ledgerPath);
    let dirty = false;

    const brainDir = typeof getBrainDirFn === 'function' ? getBrainDirFn() : '';
    const transcriptScan = await scanBrainTranscriptsIntoLedger(ledger, brainDir, now);
    if (transcriptScan.dirty) dirty = true;

    try {
      const traj = await callRpc('GetAllCascadeTrajectories', { excludeSubtrajectories: true }, { timeoutMs: 3500 });
      const summaries =
        traj?.trajectorySummaries && typeof traj.trajectorySummaries === 'object' ? traj.trajectorySummaries : {};

      const candidates = Object.entries(summaries)
        .filter(([id]) => !transcriptScan.coveredIds.has(id))
        .map(([id, s]) => ({
          id,
          stepCount: Number(s?.stepCount || 0),
          lastModifiedTime: String(s?.lastModifiedTime || s?.createdTime || ''),
          modifiedMs: Date.parse(s?.lastModifiedTime || s?.createdTime || '') || 0,
        }))
        .filter((c) => {
          const prev = ledger.convSnapshots[c.id];
          if (!prev) return true;
          if (force && now - (prev.syncedAt || 0) > 15_000) {
            return prev.lastModifiedTime !== c.lastModifiedTime || prev.stepCount !== c.stepCount;
          }
          return prev.lastModifiedTime !== c.lastModifiedTime || prev.stepCount !== c.stepCount;
        })
        .sort((a, b) => b.modifiedMs - a.modifiedMs)
        .slice(0, MAX_CONVS_SYNC_PER_PASS);

      let cursor = 0;
      const worker = async () => {
        while (cursor < candidates.length) {
          const item = candidates[cursor++];
          try {
            const gm = await fetchGenMeta(item.id);
            const entries = Array.isArray(gm?.generatorMetadata)
              ? gm.generatorMetadata
              : Array.isArray(gm?.generatorMetadatas)
                ? gm.generatorMetadatas
                : [];
            const agg = aggregateConversationUsage(entries, {
              convId: item.id,
              fallbackIso: item.lastModifiedTime,
            });
            if (agg.requests > 0) {
              ledger.convSnapshots[item.id] = {
                source: 'ls',
                stepCount: item.stepCount,
                lastModifiedTime: item.lastModifiedTime,
                requests: agg.requests,
                syncedAt: Date.now(),
                daily: agg.daily,
                cacheDrops: agg.cacheDrops,
              };
              dirty = true;
            }
          } catch {
            // 保留旧快照
          }
        }
      };

      if (candidates.length > 0) {
        const workers = Array.from({ length: Math.min(SYNC_CONCURRENCY, candidates.length) }, () => worker());
        await Promise.all(workers);
      }
    } catch {
      // LS 离线时直接返回本地统计
    }

    if (dirty) {
      pruneOldLedgerEntries(ledger, now);
      ledger.updatedAt = new Date(now).toISOString();
      try {
        atomicWriteLedger(ledgerPath, ledger);
      } catch {
        // 原子写失败时保留原磁盘账本，内存返回最新统计
      }
    }

    return buildUsageSummary(ledger, { nowMs: now, weeks: 12 });
  }

  async function getUsageStats({ force = false } = {}) {
    const now = Date.now();
    if (!force && usageCache.value && now - usageCache.at < USAGE_CACHE_TTL_MS) {
      return usageCache.value;
    }
    if (usageCache.pending) return usageCache.pending;

    usageCache.pending = (async () => {
      try {
        const summary = await syncUsageLedger({ force });
        usageCache = { at: Date.now(), value: summary, pending: null };
        return summary;
      } finally {
        usageCache.pending = null;
      }
    })();

    return usageCache.pending;
  }

  return {
    getQuotaStatus,
    getUsageStats,
    invalidate() {
      quotaCache.at = 0;
      usageCache.at = 0;
    },
  };
}

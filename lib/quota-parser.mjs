/**
 * Kupa CN Toolkit — Quota Pool & Summary Pure Domain Parser (`lib/quota-parser.mjs`).
 *
 * - Parses Antigravity `GetUserStatus` and `RetrieveUserQuotaSummary` payloads into normalized quota pools.
 * - Groups pools stably by server pool ID or `(family, resetTime)` with Gemini Flash/Pro sub-family splitting.
 * - Pure, stateless, zero I/O.
 */

const FAMILY_ORDER = { gemini: 0, claude: 1, gpt: 2, other: 3 };
const FAMILY_DISPLAY = {
  gemini: 'Gemini',
  claude: 'Claude',
  gpt: 'GPT',
  other: '其他模型',
};

function detectModelFamily(label = '', modelId = '') {
  const hay = `${label} ${modelId}`;
  if (/claude|anthropic/i.test(hay)) return 'claude';
  if (/gemini|orchestrator|google|\b(?:helium|neon|carbon|hydrogen|argon)\b/i.test(hay)) return 'gemini';
  if (/gpt|openai|\bo[134](?:\b|-|_)/i.test(hay)) return 'gpt';
  return 'other';
}

function stripEffortSuffix(label = '') {
  return String(label || '')
    .replace(/\s*\((?:Extra\s*High|Extra|XHigh|High|Medium|Low|Minimal|Thinking|Fast|Ultra|Default)\)\s*$/i, '')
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

function parseOptionalFiniteNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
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
    availablePromptCredits: parseOptionalFiniteNum(planStatus?.availablePromptCredits),
    availableFlowCredits: parseOptionalFiniteNum(planStatus?.availableFlowCredits),
    monthlyPromptCredits: parseOptionalFiniteNum(planInfo?.monthlyPromptCredits),
    monthlyFlowCredits: parseOptionalFiniteNum(planInfo?.monthlyFlowCredits),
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

export function refreshBucketCountdown(bucket, now) {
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

export function getExpiredSig(val, now) {
  if (!val || !Array.isArray(val.pools)) return '';
  const parts = [];
  for (const p of val.pools) {
    if (isBucketExpired(p, now)) parts.push(`${p.id}:p:${p.resetTime}`);
    if (isBucketExpired(p?.fiveHour, now)) parts.push(`${p.id}:5h:${p.fiveHour.resetTime}`);
    if (isBucketExpired(p?.weekly, now)) parts.push(`${p.id}:wk:${p.weekly.resetTime}`);
  }
  return parts.join('|');
}

export function mergeSummaryWithFallback(summaryParsed, fallbackParsed) {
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

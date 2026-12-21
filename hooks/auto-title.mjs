process.noAsar = true;

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeadlineBudget, readStdinSafe } from '../lib/hook-io.mjs';

const require = createRequire(import.meta.url);

function resolveCnDataDir(overrideDir) {
  if (overrideDir && String(overrideDir).trim()) {
    return path.resolve(String(overrideDir).trim());
  }
  const envPrompt = process.env.PROMPT_INJECTOR_DATA_DIR;
  if (envPrompt && String(envPrompt).trim()) {
    return path.join(path.resolve(String(envPrompt).trim()), 'cn-toolkit');
  }
  const envData = process.env.PLUGIN_DATA;
  if (envData && String(envData).trim()) {
    return path.join(path.resolve(String(envData).trim()), 'cn-toolkit');
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'prompt-injector', 'cn-toolkit');
}

function readHookStateFast(overrideDir) {
  const defaults = {
    autoChineseTitle: true,
    translateEngine: 'google',
    translateModel: 'auto',
    localMtProfile: 'hymt3',
    titleTranslateEngine: 'inherit',
    titleTranslateModel: 'auto',
    customTranslateBaseUrl: '',
    customTranslateApiKey: '',
    customTranslateModel: '',
  };
  const candidates = [path.join(resolveCnDataDir(overrideDir), 'state.json')];
  if (!overrideDir) {
    candidates.push(path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-cn-toolkit', 'state.json'));
  }
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return defaults;
      return {
        autoChineseTitle: typeof parsed.autoChineseTitle === 'boolean' ? parsed.autoChineseTitle : true,
        translateEngine: typeof parsed.translateEngine === 'string' ? parsed.translateEngine.trim() : 'google',
        translateModel: typeof parsed.translateModel === 'string' ? parsed.translateModel.trim() : 'auto',
        localMtProfile:
          typeof parsed.localMtProfile === 'string' && parsed.localMtProfile.trim()
            ? parsed.localMtProfile.trim().toLowerCase()
            : parsed.translateEngine === 'local'
              ? 'bergamot'
              : 'hymt3',
        titleTranslateEngine:
          typeof parsed.titleTranslateEngine === 'string' ? parsed.titleTranslateEngine.trim() : 'inherit',
        titleTranslateModel:
          typeof parsed.titleTranslateModel === 'string' ? parsed.titleTranslateModel.trim() : 'auto',
        customTranslateBaseUrl:
          typeof parsed.customTranslateBaseUrl === 'string' ? parsed.customTranslateBaseUrl.trim() : '',
        customTranslateApiKey:
          typeof parsed.customTranslateApiKey === 'string' ? parsed.customTranslateApiKey.trim() : '',
        customTranslateModel:
          typeof parsed.customTranslateModel === 'string' ? parsed.customTranslateModel.trim() : '',
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      return defaults;
    }
  }
  return defaults;
}

function hasProcessedTitleFast(conversationId, overrideDir) {
  const key = String(conversationId || '').trim().toLowerCase();
  if (!key) return false;
  const filePath = path.join(resolveCnDataDir(overrideDir), 'translated-titles.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const items = parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object'
      ? parsed.items
      : null;
    if (!items) return false;
    if (Object.prototype.hasOwnProperty.call(items, key)) return true;
    for (const k of Object.keys(items)) {
      if (String(k || '').trim().toLowerCase() === key) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function runAutoTitle(payload = {}, options = {}) {
  const budget =
    options.budget && typeof options.budget.clamp === 'function'
      ? options.budget
      : createDeadlineBudget(options.budgetMs ?? 4300);
  const state = readHookStateFast(options.dataDir);
  if (state.autoChineseTitle === false) {
    return { skipped: 'disabled' };
  }

  const conversationId = String(payload.conversationId || '').trim();
  const addr = String(options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();

  if (!conversationId || (!addr && typeof options.callRpc !== 'function')) {
    return { skipped: 'missing_context' };
  }
  // 在任何动态模块加载与 LS RPC 之前先查本地已译缓存，99% 后续轮次零网络直接返回
  if (hasProcessedTitleFast(conversationId, options.dataDir)) {
    return { skipped: 'not_eligible' };
  }
  if (budget.expired(250)) {
    return { skipped: 'budget_exhausted' };
  }

  const [{ callLocalLsRpc }, titleTranslatorMod] = await Promise.all([
    import('../lib/ls-rpc.mjs'),
    import('../lib/title-translator.mjs'),
  ]);
  const {
    CONVERSATION_SERVICE_PREFIX,
    readTranslatedTitlesMap,
    recordTranslatedTitles,
    resolveEffectiveTitleEngine,
    translateTitlesBatch,
    writeConversationTitle,
  } = titleTranslatorMod;
  const {
    deriveChineseTitle,
    extractFirstUserRequest,
    getEffectiveTrajectoryTitle,
    needsTitleTranslation,
    shouldAutoRenameSummary,
  } = require('../lib/title-utils.cjs');

  const invokeRpc = typeof options.callRpc === 'function'
    ? options.callRpc
    : (method, bodyObj, rpcOpts) => callLocalLsRpc(addr, csrfToken, method, bodyObj, rpcOpts);

  const trajectories = await invokeRpc('GetAllCascadeTrajectories', {
    excludeSubtrajectories: true,
  }, { timeoutMs: budget.clamp(1400) }).catch(() => null);
  const summaries = trajectories?.trajectorySummaries;
  let summaryObj = summaries?.[conversationId];
  if (!summaryObj && summaries && typeof summaries === 'object') {
    const lower = conversationId.toLowerCase();
    const matchedKey = Object.keys(summaries).find((k) => k.toLowerCase() === lower);
    if (matchedKey) summaryObj = summaries[matchedKey];
  }
  if (!summaryObj && !budget.expired(300)) {
    try {
      const convRes = await invokeRpc(
        `${CONVERSATION_SERVICE_PREFIX}GetConversation`,
        { conversationId },
        { timeoutMs: budget.clamp(1100), connectHeader: true }
      );
      const conv = convRes?.conversation && typeof convRes.conversation === 'object' ? convRes.conversation : convRes;
      if (conv && typeof conv === 'object' && conv.id) {
        summaryObj = {
          summary: typeof conv.state?.summary === 'string' ? conv.state.summary : '',
          annotations: conv.annotations && typeof conv.annotations === 'object' ? conv.annotations : {},
        };
      }
    } catch {
      // 旧版客户端不支持 ConversationService 时静默忽略
    }
  }

  const processedMap = readTranslatedTitlesMap(options.dataDir);
  if (!shouldAutoRenameSummary(summaryObj, { convId: conversationId, processedIds: processedMap })) {
    return { skipped: 'not_eligible' };
  }
  if (budget.expired(400)) {
    return { skipped: 'budget_exhausted' };
  }

  const effectiveTitle = getEffectiveTrajectoryTitle(summaryObj);
  const needTrans = needsTitleTranslation(effectiveTitle);
  const firstPrompt =
    !needTrans || effectiveTitle.length < 18
      ? extractFirstUserRequest(payload.transcriptPath, payload.lastUserInput)
      : '';
  const effectiveCfg = resolveEffectiveTitleEngine(state);
  const preferredSource = effectiveCfg.engine || 'google';
  const translateTimeout = Math.max(250, Math.floor(budget.clamp(2400) / 2));

  let nextTitle = '';
  let source = 'rule';

  if (needTrans) {
    // 官方 agy CLI 与本地 56MB Bergamot WASM 冷启动均需数秒，短生命周期 Hook 直接交由常驻 Sidecar 协调器复用热进程翻译
    if (
      ((preferredSource === 'agy' && !options.agyRunner) ||
        (preferredSource === 'local' && !options.localMtWorkerFactory)) &&
      budget.expired(5000)
    ) {
      return { skipped: 'deferred_to_sidecar' };
    }
    if (budget.expired(400)) {
      return { skipped: 'budget_exhausted' };
    }
    const [translated] = await translateTitlesBatch(
      [{ title: effectiveTitle, context: firstPrompt }],
      {
        state,
        dataDir: options.dataDir,
        fetchFn: options.fetchFn,
        agyRunner: options.agyRunner,
        localMtWorkerFactory: options.localMtWorkerFactory,
        timeoutMs: translateTimeout,
      }
    );
    nextTitle = translated || '';
    source = preferredSource;
  } else {
    nextTitle = deriveChineseTitle(firstPrompt);
    source = 'rule';
    if (!nextTitle && firstPrompt && !budget.expired(400)) {
      if (
        ((preferredSource === 'agy' && !options.agyRunner) ||
          (preferredSource === 'local' && !options.localMtWorkerFactory)) &&
        budget.expired(5000)
      ) {
        return { skipped: 'deferred_to_sidecar' };
      }
      const [generated] = await translateTitlesBatch(
        [{ title: '', context: firstPrompt }],
        {
          state,
          dataDir: options.dataDir,
          fetchFn: options.fetchFn,
          agyRunner: options.agyRunner,
          localMtWorkerFactory: options.localMtWorkerFactory,
          maxLen: 16,
          timeoutMs: translateTimeout,
        }
      );
      nextTitle = generated || '';
      source = preferredSource;
    }
  }

  if (!nextTitle) {
    return { skipped: 'no_suitable_chinese_title' };
  }
  if (budget.expired(250)) {
    return { skipped: 'budget_exhausted' };
  }

  await writeConversationTitle(invokeRpc, conversationId, nextTitle, { timeoutMs: budget.clamp(1400) });

  recordTranslatedTitles(
    [
      {
        convId: conversationId,
        title: nextTitle,
        originalTitle: effectiveTitle || (typeof summaryObj?.summary === 'string' ? summaryObj.summary.trim() : ''),
        source,
      },
    ],
    { dataDir: options.dataDir }
  );

  return { renamed: true, title: nextTitle, source };
}

async function main() {
  try {
    const budget = createDeadlineBudget(4300);
    const raw = await readStdinSafe(budget.clamp(700, 100));
    const payload = raw ? JSON.parse(raw) : {};
    await runAutoTitle(payload, { budget });
  } catch {
    // 静默兜底，绝不阻塞或影响对话结束
  }
  process.stdout.write('{}\n');
  process.exitCode = 0;
}

const isEntry = process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  main();
}

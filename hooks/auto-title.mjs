process.noAsar = true;

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeadlineBudget, readStdinSafe } from '../lib/hook-io.mjs';
import { callLocalLsRpc } from '../lib/ls-rpc.mjs';
import {
  CONVERSATION_SERVICE_PREFIX,
  readTranslatedTitlesMap,
  recordTranslatedTitles,
  translateTitlesBatch,
  writeConversationTitle,
} from '../lib/title-translator.mjs';

const require = createRequire(import.meta.url);
const { readState } = require('../lib/cn-core.cjs');
const { getLsConfigFromEnv } = require('../lib/runtime-config.cjs');
const {
  deriveChineseTitle,
  extractFirstUserRequest,
  getEffectiveTrajectoryTitle,
  needsTitleTranslation,
  shouldAutoRenameSummary,
} = require('../lib/title-utils.cjs');

export async function runAutoTitle(payload = {}, options = {}) {
  const budget =
    options.budget && typeof options.budget.clamp === 'function'
      ? options.budget
      : createDeadlineBudget(options.budgetMs ?? 4300);
  const state = readState(options.dataDir);
  if (state.autoChineseTitle === false) {
    return { skipped: 'disabled' };
  }

  const envLs = getLsConfigFromEnv();
  const conversationId = String(payload.conversationId || '').trim();
  const addr = String(options.lsAddress || envLs.addr || '').trim();
  const csrfToken = String(options.csrfToken ?? envLs.csrf ?? '').trim();

  if (!conversationId || (!addr && typeof options.callRpc !== 'function')) {
    return { skipped: 'missing_context' };
  }
  if (budget.expired(250)) {
    return { skipped: 'budget_exhausted' };
  }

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
  const firstPrompt = extractFirstUserRequest(payload.transcriptPath, payload.lastUserInput);
  const preferredSource = state.thoughtTranslateEngine === 'google' ? 'google' : 'llm';

  let nextTitle = '';
  let source = 'rule';

  if (needsTitleTranslation(effectiveTitle)) {
    if (budget.expired(400)) {
      return { skipped: 'budget_exhausted' };
    }
    const [translated] = await translateTitlesBatch(
      [{ title: effectiveTitle, context: firstPrompt }],
      {
        state,
        invokeRpc,
        fetchFn: options.fetchFn,
        timeoutMs: budget.clamp(1900),
      }
    );
    nextTitle = translated || '';
    source = preferredSource;
  } else {
    nextTitle = deriveChineseTitle(firstPrompt);
    source = 'rule';
    if (!nextTitle && firstPrompt && !budget.expired(400)) {
      const [generated] = await translateTitlesBatch(
        [{ title: '', context: firstPrompt }],
        {
          state,
          invokeRpc,
          fetchFn: options.fetchFn,
          maxLen: 16,
          timeoutMs: budget.clamp(1900),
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

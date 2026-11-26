process.noAsar = true;

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const {
  deriveChineseTitle,
  extractFirstUserRequest,
  getEffectiveTrajectoryTitle,
  needsTitleTranslation,
  shouldAutoRenameSummary,
} = require('../lib/title-utils.cjs');

async function readStdinSafe(timeoutMs = 1500) {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8').trim());
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

export async function runAutoTitle(payload = {}, options = {}) {
  const state = readState(options.dataDir);
  if (state.autoChineseTitle === false) {
    return { skipped: 'disabled' };
  }

  const conversationId = String(payload.conversationId || '').trim();
  const addr = String(options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();

  if (!conversationId || (!addr && typeof options.callRpc !== 'function')) {
    return { skipped: 'missing_context' };
  }

  const invokeRpc = typeof options.callRpc === 'function'
    ? options.callRpc
    : (method, bodyObj, rpcOpts) => callLocalLsRpc(addr, csrfToken, method, bodyObj, rpcOpts);

  const trajectories = await invokeRpc('GetAllCascadeTrajectories', {
    excludeSubtrajectories: true,
  }, { timeoutMs: 2000 }).catch(() => null);
  const summaries = trajectories?.trajectorySummaries;
  let summaryObj = summaries?.[conversationId];
  if (!summaryObj && summaries && typeof summaries === 'object') {
    const lower = conversationId.toLowerCase();
    const matchedKey = Object.keys(summaries).find((k) => k.toLowerCase() === lower);
    if (matchedKey) summaryObj = summaries[matchedKey];
  }
  if (!summaryObj) {
    try {
      const convRes = await invokeRpc(
        `${CONVERSATION_SERVICE_PREFIX}GetConversation`,
        { conversationId },
        { timeoutMs: 2000, connectHeader: true }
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

  const effectiveTitle = getEffectiveTrajectoryTitle(summaryObj);
  const firstPrompt = extractFirstUserRequest(payload.transcriptPath, payload.lastUserInput);
  const preferredSource = state.thoughtTranslateEngine === 'google' ? 'google' : 'llm';

  let nextTitle = '';
  let source = 'rule';

  if (needsTitleTranslation(effectiveTitle)) {
    const [translated] = await translateTitlesBatch(
      [{ title: effectiveTitle, context: firstPrompt }],
      {
        state,
        invokeRpc,
        fetchFn: options.fetchFn,
      }
    );
    nextTitle = translated || '';
    source = preferredSource;
  } else {
    nextTitle = deriveChineseTitle(firstPrompt);
    source = 'rule';
    if (!nextTitle && firstPrompt) {
      const [generated] = await translateTitlesBatch(
        [{ title: '', context: firstPrompt }],
        {
          state,
          invokeRpc,
          fetchFn: options.fetchFn,
          maxLen: 16,
        }
      );
      nextTitle = generated || '';
      source = preferredSource;
    }
  }

  if (!nextTitle) {
    return { skipped: 'no_suitable_chinese_title' };
  }

  await writeConversationTitle(invokeRpc, conversationId, nextTitle);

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
    const raw = await readStdinSafe();
    const payload = raw ? JSON.parse(raw) : {};
    await runAutoTitle(payload);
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

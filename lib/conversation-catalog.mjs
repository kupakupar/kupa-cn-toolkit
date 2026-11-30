/**
 * Kupa CN Toolkit — Conversation Catalog & Summary Merger.
 *
 * Separates generic Antigravity conversation listing/merging from the sidebar title
 * translator so Sidecar global state & brain-cache protection do not reverse-depend
 * on title translation logic.
 */
import { createRequire } from 'node:module';
import { CONVERSATION_SERVICE_PREFIX } from './ls-rpc.mjs';

const require = createRequire(import.meta.url);
const { parseProtoTimestampMs } = require('./title-utils.cjs');

export { CONVERSATION_SERVICE_PREFIX };

export function getSummaryTimestampMs(summaryObj) {
  if (!summaryObj || typeof summaryObj !== 'object') return 0;
  return Math.max(
    parseProtoTimestampMs(summaryObj.lastModifiedTime),
    parseProtoTimestampMs(summaryObj.createdTime),
    parseProtoTimestampMs(summaryObj.lastUserInputTime),
    parseProtoTimestampMs(summaryObj.trajectoryMetadata?.createdAt),
    parseProtoTimestampMs(summaryObj.metadata?.createdAt),
    parseProtoTimestampMs(summaryObj.metadata?.updateTime),
    parseProtoTimestampMs(summaryObj.metadata?.createTime),
    parseProtoTimestampMs(summaryObj.state?.updateTime)
  );
}

export function isTopLevelConversation(conv) {
  if (!conv || typeof conv !== 'object') return false;
  const id = String(conv.id || '').trim();
  if (!id) return false;
  const parentId = String(conv.metadata?.parentConversationId || '').trim();
  if (parentId) return false;
  const rootId = String(conv.metadata?.rootConversationId || '').trim();
  if (rootId && rootId.toLowerCase() !== id.toLowerCase()) return false;
  return true;
}

/**
 * 分页拉取 ConversationService 全量本地历史会话（含未点开加载的对话）。
 */
export async function listAllConversations(
  invokeRpc,
  { pageSize = 100, maxPages = 5, includeArchived = false, timeoutMs = 4000 } = {}
) {
  if (typeof invokeRpc !== 'function') {
    throw new Error('缺少 Language Server RPC 调用通道');
  }
  const effectivePageSize = Math.min(100, Math.max(1, Number(pageSize) || 100));
  const effectiveMaxPages = Math.max(1, Number(maxPages) || 5);
  const seenTokens = new Set();
  const seenIds = new Set();
  const conversations = [];
  let pageToken = '';

  for (let page = 0; page < effectiveMaxPages; page++) {
    const body = {
      pageSize: effectivePageSize,
      includeArchived: Boolean(includeArchived),
    };
    if (pageToken) {
      body.pageToken = pageToken;
    }
    const res = await invokeRpc(
      `${CONVERSATION_SERVICE_PREFIX}ListConversations`,
      body,
      { timeoutMs, connectHeader: true }
    );
    const batch = Array.isArray(res?.conversations) ? res.conversations : [];
    for (const conv of batch) {
      const id = String(conv?.id || '').trim();
      const key = id.toLowerCase();
      if (!key || seenIds.has(key)) continue;
      seenIds.add(key);
      conversations.push(conv);
    }
    const nextToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
    if (!nextToken || seenTokens.has(nextToken)) {
      break;
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  return conversations;
}

/**
 * 合并全量 ConversationService 列表与内存 GetAllCascadeTrajectories 摘要，过滤子会话并保留运行态信息。
 */
export function mergeConversationSummaries(conversations, trajectorySummaries) {
  const merged = {};
  const keyMap = new Map();

  if (Array.isArray(conversations)) {
    for (const conv of conversations) {
      if (!isTopLevelConversation(conv)) continue;
      const convId = String(conv.id || '').trim();
      const lower = convId.toLowerCase();
      if (!convId || keyMap.has(lower)) continue;
      const createdAt = typeof conv.metadata?.createTime === 'string' ? conv.metadata.createTime : '';
      const updatedAt = typeof conv.state?.updateTime === 'string' ? conv.state.updateTime : '';
      merged[convId] = {
        summary: typeof conv.state?.summary === 'string' ? conv.state.summary.trim() : '',
        annotations: conv.annotations && typeof conv.annotations === 'object' ? { ...conv.annotations } : {},
        status: typeof conv.state?.runState === 'string' ? conv.state.runState : '',
        lastModifiedTime: updatedAt || createdAt,
        createdTime: createdAt,
      };
      keyMap.set(lower, convId);
    }
  }

  if (trajectorySummaries && typeof trajectorySummaries === 'object') {
    for (const [rawId, traj] of Object.entries(trajectorySummaries)) {
      const trajId = String(rawId || '').trim();
      const lower = trajId.toLowerCase();
      if (!trajId || !traj || typeof traj !== 'object') continue;

      const trajParentId = String(
        traj.trajectoryMetadata?.parentConversationId || traj.parentConversationId || ''
      ).trim();
      if (trajParentId) continue;
      const trajRootId = String(traj.trajectoryMetadata?.rootConversationId || '').trim();
      if (trajRootId && trajRootId.toLowerCase() !== lower) continue;

      const canonicalKey = keyMap.get(lower);
      if (canonicalKey && merged[canonicalKey]) {
        const existing = merged[canonicalKey];
        const trajTitle = typeof traj.annotations?.title === 'string' ? traj.annotations.title.trim() : '';
        const existingTitle = typeof existing.annotations?.title === 'string' ? existing.annotations.title.trim() : '';
        const finalTitle = trajTitle || existingTitle;
        const mergedAnnotations = {
          ...(existing.annotations || {}),
          ...(traj.annotations && typeof traj.annotations === 'object' ? traj.annotations : {}),
        };
        if (finalTitle) {
          mergedAnnotations.title = finalTitle;
        }
        const trajSummary = typeof traj.summary === 'string' ? traj.summary.trim() : '';
        merged[canonicalKey] = {
          ...traj,
          summary: trajSummary || existing.summary || '',
          annotations: mergedAnnotations,
          status: typeof traj.status === 'string' && traj.status.trim() ? traj.status : existing.status,
          lastModifiedTime: traj.lastModifiedTime || existing.lastModifiedTime || '',
          createdTime: traj.createdTime || existing.createdTime || '',
        };
      } else {
        merged[trajId] = { ...traj };
        keyMap.set(lower, trajId);
      }
    }
  }

  return merged;
}

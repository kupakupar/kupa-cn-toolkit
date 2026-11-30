/**
 * Kupa CN Toolkit — One-Click Conversation Markdown Exporter (`lib/conversation-exporter.mjs`).
 *
 * - Streams `transcript.jsonl` and selectively recovers truncated records from `transcript_full.jsonl`.
 * - Exclusively creates exported Markdown files (`flag: 'wx'`) to avoid concurrent overwrite races.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { UUID_RE, getDefaultBrainDir } from './brain-cleaner.mjs';

export function getDefaultExportDir() {
  const downloads = join(homedir(), 'Downloads');
  if (existsSync(downloads)) return downloads;
  return homedir();
}

function extractUserRequestText(rawContent = '') {
  const text = String(rawContent || '').trim();
  if (!text) return '';
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match && match[1]) {
    return match[1].trim();
  }
  return text
    .replace(
      /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>/gi,
      ''
    )
    .trim();
}

function sanitizeFileName(raw, fallback = 'conversation') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return cleaned || fallback;
}

function formatTimestampShort(isoStr) {
  const ms = isoStr ? Date.parse(isoStr) : NaN;
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatStampForFilename(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function parseOptionalStepIndex(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * 按 step_index + type（或仅在缺少 step_index 时按行号+type）安全流式读取 transcript_full.jsonl，
 * 仅合并截断字段，并在结束或提前退出时显式销毁底层流。
 */
async function readFullRecordsByMatch(filePath, targets) {
  const result = new Map();
  if (!targets || targets.size === 0 || !existsSync(filePath)) {
    return result;
  }

  const byStep = new Map();
  const byLine = new Map();
  for (const [key, info] of targets.entries()) {
    if (Number.isFinite(info.stepIndex)) {
      byStep.set(`${info.stepIndex}|${info.type}`, key);
    } else {
      byLine.set(`${info.lineNo}|${info.type}`, key);
    }
  }

  const input = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let lineNo = 0;
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      const curLineNo = lineNo++;
      if (!line) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const parsedStep = parseOptionalStepIndex(obj?.step_index);
      const stepKey = Number.isFinite(parsedStep) ? `${parsedStep}|${obj.type}` : '';
      const lineKey = `${curLineNo}|${obj?.type || ''}`;
      const matchKey = (stepKey && byStep.get(stepKey)) || byLine.get(lineKey);
      if (matchKey) {
        result.set(matchKey, obj);
        if (result.size >= targets.size) {
          break;
        }
      }
    }
  } catch {
    // 忽略异常，保留紧凑日志并标示未恢复
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      input.destroy();
    } catch {}
  }
  return result;
}

export function resolveLatestConversationId({
  conversationId = '',
  brainDir = getDefaultBrainDir(),
  trajectorySummaries = null,
} = {}) {
  const explicit = String(conversationId || '').trim();
  if (explicit) {
    if (!UUID_RE.test(explicit)) {
      throw new Error('无效的对话 ID');
    }
    return explicit;
  }

  if (trajectorySummaries && typeof trajectorySummaries === 'object') {
    const sorted = Object.entries(trajectorySummaries)
      .filter(([id]) => UUID_RE.test(id))
      .map(([id, s]) => ({
        id,
        ms: Date.parse(s?.lastModifiedTime || s?.createdTime || '') || 0,
      }))
      .sort((a, b) => b.ms - a.ms);
    for (const item of sorted) {
      const tPath = join(brainDir, item.id, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(tPath)) return item.id;
    }
  }

  if (!existsSync(brainDir)) return '';
  let bestId = '';
  let bestMtime = 0;
  try {
    for (const name of readdirSync(brainDir)) {
      if (!UUID_RE.test(name)) continue;
      const tPath = join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = statSync(tPath);
        if (st.isFile() && st.size > 0 && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestId = name;
        }
      } catch {}
    }
  } catch {}
  return bestId;
}

export async function renderConversationMarkdown({
  conversationId = '',
  title = '',
  brainDir = getDefaultBrainDir(),
  trajectorySummaries = null,
  includeThinking = false,
  nowMs = Date.now(),
} = {}) {
  const convId = resolveLatestConversationId({ conversationId, brainDir, trajectorySummaries });
  if (!convId) {
    throw new Error('未找到可导出的本地对话记录');
  }

  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  if (!existsSync(compactPath)) {
    throw new Error(`未找到该对话的本地记录（${convId.slice(0, 8)}）`);
  }

  const parsedRows = [];
  const needFullTargets = new Map();
  const compactStream = createReadStream(compactPath, { encoding: 'utf8' });
  const rl = createInterface({ input: compactStream, crlfDelay: Infinity });
  let lineNo = 0;

  try {
    for await (const rawLine of rl) {
      const curLineNo = lineNo++;
      const line = rawLine.trim();
      if (!line) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== 'USER_INPUT' && obj?.type !== 'PLANNER_RESPONSE') continue;
      const trunc = Array.isArray(obj.truncated_fields) ? obj.truncated_fields : [];
      const rowKey = `row:${curLineNo}`;
      const stepIndex = parseOptionalStepIndex(obj.step_index);
      if (trunc.includes('content') || (includeThinking && trunc.includes('thinking'))) {
        needFullTargets.set(rowKey, { lineNo: curLineNo, stepIndex, type: obj.type, trunc });
      }
      parsedRows.push({ rowKey, obj, trunc });
    }
  } finally {
    try {
      rl.close();
    } catch {}
    try {
      compactStream.destroy();
    } catch {}
  }

  const fullMap = await readFullRecordsByMatch(fullPath, needFullTargets);
  const turns = [];
  let firstModel = '';

  for (const row of parsedRows) {
    const fullObj = fullMap.get(row.rowKey);
    const merged = { ...row.obj };
    let unrecoveredTrunc = false;

    if (row.trunc.length > 0) {
      if (fullObj && fullObj.type === row.obj.type) {
        for (const f of row.trunc) {
          if ((f === 'content' || (includeThinking && f === 'thinking')) && typeof fullObj[f] === 'string') {
            merged[f] = fullObj[f];
          }
        }
      } else if (row.trunc.includes('content') || (includeThinking && row.trunc.includes('thinking'))) {
        unrecoveredTrunc = true;
      }
    }

    if (merged.type === 'USER_INPUT') {
      const text = extractUserRequestText(merged.content || '');
      if (!text) continue;
      turns.push({
        role: 'user',
        createdAt: String(merged.created_at || ''),
        text: unrecoveredTrunc ? `${text}\n\n> *[注：完整日志缺失，此条消息可能不完整]*` : text,
      });
    } else if (merged.type === 'PLANNER_RESPONSE') {
      if (!firstModel && merged.model) firstModel = String(merged.model);
      const reply = String(merged.content || '').trim();
      const thinking = includeThinking ? String(merged.thinking || '').trim() : '';
      if (!reply && !thinking) continue;
      turns.push({
        role: 'assistant',
        createdAt: String(merged.created_at || ''),
        model: String(merged.model || ''),
        text: unrecoveredTrunc && reply ? `${reply}\n\n> *[注：完整日志缺失，此条回复可能不完整]*` : reply,
        thinking,
      });
    }
  }

  if (turns.length === 0) {
    throw new Error('当前对话尚无正文的问答内容可导出');
  }

  const summaryObj = trajectorySummaries?.[convId] || null;
  const resolvedTitle =
    String(title || summaryObj?.annotations?.title || summaryObj?.summary || '').trim() ||
    turns.find((t) => t.role === 'user')?.text?.split(/\r?\n/)[0]?.slice(0, 36) ||
    `Antigravity 对话 ${convId.slice(0, 8)}`;

  const blocks = [
    `# ${resolvedTitle}`,
    `> 导出时间：${formatTimestampShort(new Date(nowMs).toISOString())} · 会话 ID：\`${convId}\`${firstModel ? ` · 模型：\`${firstModel}\`` : ''} · 共 ${turns.length} 条消息`,
    '---',
  ];

  for (const turn of turns) {
    const ts = formatTimestampShort(turn.createdAt);
    if (turn.role === 'user') {
      blocks.push(`## 用户${ts ? `（${ts}）` : ''}`);
      blocks.push(turn.text);
      blocks.push('---');
    } else {
      const modelTag = turn.model ? ` · \`${turn.model}\`` : '';
      blocks.push(`## 助手${ts ? `（${ts}${modelTag}）` : ''}`);
      if (turn.thinking) {
        blocks.push(`<details>\n<summary>思考过程</summary>\n\n${turn.thinking}\n\n</details>`);
      }
      if (turn.text) {
        blocks.push(turn.text);
      }
      blocks.push('---');
    }
  }

  const markdown = blocks.join('\n\n') + '\n';
  return {
    conversationId: convId,
    title: resolvedTitle,
    turnCount: turns.length,
    markdown,
    bytes: Buffer.byteLength(markdown, 'utf8'),
  };
}

export async function exportConversationToFile(options = {}) {
  const rendered = await renderConversationMarkdown(options);
  const outDir = resolve(options.outputDir || getDefaultExportDir());
  mkdirSync(outDir, { recursive: true });

  const safeTitle = sanitizeFileName(rendered.title, `conversation-${rendered.conversationId.slice(0, 8)}`);
  const stamp = formatStampForFilename(options.nowMs || Date.now());

  let filePath = '';
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const suffix = attempt === 1 ? '' : attempt < 1000 ? `-${attempt}` : `-${randomBytes(4).toString('hex')}`;
    const candidate = join(outDir, `Antigravity-${safeTitle}-${stamp}${suffix}.md`);
    try {
      writeFileSync(candidate, rendered.markdown, { encoding: 'utf8', flag: 'wx' });
      filePath = candidate;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  if (!filePath) {
    const fallback = join(outDir, `Antigravity-${safeTitle}-${stamp}-${randomBytes(4).toString('hex')}.md`);
    writeFileSync(fallback, rendered.markdown, { encoding: 'utf8', flag: 'wx' });
    filePath = fallback;
  }

  return {
    ok: true,
    conversationId: rendered.conversationId,
    title: rendered.title,
    turnCount: rendered.turnCount,
    bytes: rendered.bytes,
    fileName: basename(filePath),
    filePath,
  };
}

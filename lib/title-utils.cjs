'use strict';

process.noAsar = true;

const fs = require('fs');

const MAX_READ_BYTES = 32 * 1024;
const MAX_TITLE_LEN = 18;

const GENERIC_BLACKLIST_RE = /^(?:这个|这些|那个|那些|这里|那里|继续|好的|好|可以|行|谢谢|感谢|收到|明白|了解|看看|看下|帮我看看|帮我看下|看看这个|看一下这个|看下这个|还有这个|还有这些|再试一次|重来|不对|错了|报错了|看图|如题|如图|怎么回事|为啥|为什么)$/;
const GREETING_ONLY_RE = /^(?:你好|您好|嗨|哈喽|在吗|有人吗|有个问题|请教个问题|请问一下|请问|麻烦了|拜托了)[呀啊嘛呢哦哈吧]*$/;
const ORAL_PREFIX_RE = /^(?:\d+[\.、\)）]\s*)*(?:你好|您好|嗨|哈喽|请问一下|请问|麻烦你|麻烦|劳驾|那个|就是|然后|顺便问下|顺便|还有就是|还有|我想问一下|我想问|我想让|我想|我要|我需要|我这边|能帮我|能不能帮我|能不能|可不可以帮我|可不可以|可以帮我|请你帮我|请帮我|帮我|帮忙|请|试着)[，,：:\s]*/;
const ORAL_SUFFIX_RE = /[，,\s]*(?:好吗|行吗|可以吗|可以嘛|行不行|怎么样|好不好|谢谢|多谢|麻烦了)[？?！!。.]*$/;

function hasChinese(text) {
    return /[\u4e00-\u9fff]/.test(String(text || ''));
}

function countChinese(text) {
    const matches = String(text || '').match(/[\u4e00-\u9fff]/g);
    return matches ? matches.length : 0;
}

function unwrapUserPromptText(raw) {
    let text = String(raw || '');
    const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
    if (reqMatch) {
        return reqMatch[1].trim();
    }
    text = text
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
        .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ');
    return text.trim();
}

function readHeadUtf8(filePath, maxBytes = MAX_READ_BYTES) {
    if (!filePath || !fs.existsSync(filePath)) return '';
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        if (bytesRead <= 0) return '';
        let slice = buf.subarray(0, bytesRead);
        // 若截断在完整文件中间，丢弃尾部可能被截断的最后半行
        if (bytesRead === maxBytes) {
            const lastNl = slice.lastIndexOf(10);
            if (lastNl > 0) {
                slice = slice.subarray(0, lastNl);
            }
        }
        return slice.toString('utf8');
    } catch (_e) {
        return '';
    } finally {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (_e) {}
        }
    }
}

function extractFirstUserRequest(transcriptPath, fallbackLastUserInput) {
    const head = readHeadUtf8(transcriptPath);
    if (head) {
        let firstAny = '';
        for (const line of head.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const obj = JSON.parse(trimmed);
                if (obj && obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
                    const text = unwrapUserPromptText(obj.content);
                    if (!text) continue;
                    if (obj.source === 'USER_EXPLICIT') {
                        return text;
                    }
                    if (!firstAny) firstAny = text;
                }
            } catch (_e) {}
        }
        if (firstAny) return firstAny;
    }
    return unwrapUserPromptText(fallbackLastUserInput);
}

function cleanPromptNoise(raw) {
    let text = String(raw || '');
    // 移除围栏代码块与引用标记
    text = text.replace(/```[\s\S]*?```/g, ' ');
    // 移除图片链接，保留 Markdown 链接文字
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // 移除 XML/HTML 标签
    text = text.replace(/<[^>]+>/g, ' ');
    // 移除 URL 与 file:// URI
    text = text.replace(/(?:https?|file):\/\/[^\s"'<>]+/gi, ' ');
    // 移除 Windows 路径 (如 C:\foo\bar 或 C:/foo/bar) 与多级 Unix 路径
    text = text.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, ' ');
    text = text.replace(/(?:~|(?<=^|\s)\/[A-Za-z0-9_.-]+)\/[^\s"'<>]+/g, ' ');
    // 去掉反引号符号但保留短标识符内容
    text = text.replace(/`([^`\r\n]{1,36})`/g, '$1').replace(/`[^`]*`/g, ' ');
    return text.replace(/[ \t\u00a0]+/g, ' ').trim();
}

function cleanClauseForTitle(clause) {
    let s = String(clause || '').trim();
    s = s.replace(/^[\d一二三四五六七八九十]+[\.、\)）]\s*/, '');
    s = s.replace(/^[-*•·—]+\s*/, '');
    if (GENERIC_BLACKLIST_RE.test(s) || GREETING_ONLY_RE.test(s)) {
        return '';
    }

    for (let i = 0; i < 4; i++) {
        const next = s.replace(ORAL_PREFIX_RE, '').trim();
        if (next === s) break;
        if (countChinese(next) < 2) break;
        s = next;
    }

    const withoutSuffix = s.replace(ORAL_SUFFIX_RE, '').trim();
    if (countChinese(withoutSuffix) >= 2) {
        s = withoutSuffix;
    }

    // 仅保留逗号前的简洁主句（若主句已有足够信息且整体偏长）
    if (s.length > MAX_TITLE_LEN) {
        const commaIdx = s.search(/[，,]/);
        if (commaIdx >= 5 && commaIdx <= MAX_TITLE_LEN) {
            s = s.slice(0, commaIdx).trim();
        }
    }

    s = s.replace(/^[，,、：:；;。！？!?\-—·.\s]+|[，,、：:；;。！？!?\-—·.\s]+$/g, '');
    return s;
}

function truncateCleanly(text, maxLen = MAX_TITLE_LEN) {
    let s = String(text || '').trim();
    if (s.length <= maxLen) return s;

    let cut = s.slice(0, maxLen);
    const nextChar = s[maxLen] || '';
    const lastChar = cut[cut.length - 1] || '';
    if (/[A-Za-z0-9_.-]/.test(lastChar) && /[A-Za-z0-9_.-]/.test(nextChar)) {
        const retreated = cut.replace(/[A-Za-z0-9_.-]+$/, '');
        if (countChinese(retreated) >= 4) {
            cut = retreated;
        }
    }

    cut = cut.replace(/[，,、：:；;。！？!?\-—·.\s]+$/g, '');
    cut = cut.replace(/[的与和或]$/g, '').trim();
    return cut;
}

function deriveChineseTitle(rawPrompt) {
    const cleaned = cleanPromptNoise(rawPrompt);
    if (!hasChinese(cleaned)) return '';

    const rawClauses = cleaned
        .split(/[\r\n。！？!?；;]+/)
        .map((c) => c.trim())
        .filter(Boolean);

    let chosen = '';
    for (let i = 0; i < rawClauses.length; i++) {
        const candidate = cleanClauseForTitle(rawClauses[i]);
        if (!candidate || countChinese(candidate) < 2) continue;
        if (GREETING_ONLY_RE.test(candidate)) continue;
        if (GENERIC_BLACKLIST_RE.test(candidate)) continue;

        chosen = candidate;
        if (chosen.length < 5 && i + 1 < rawClauses.length) {
            const nextCand = cleanClauseForTitle(rawClauses[i + 1]);
            if (nextCand && countChinese(nextCand) >= 2 && !GENERIC_BLACKLIST_RE.test(nextCand)) {
                chosen = `${chosen} ${nextCand}`.trim();
            }
        }
        break;
    }

    if (!chosen) return '';
    chosen = truncateCleanly(chosen, MAX_TITLE_LEN);
    if (countChinese(chosen) < 2 || GENERIC_BLACKLIST_RE.test(chosen)) {
        return '';
    }
    return chosen;
}

function getEffectiveTrajectoryTitle(summaryObj) {
    if (!summaryObj || typeof summaryObj !== 'object') return '';
    const customTitle = summaryObj.annotations && typeof summaryObj.annotations.title === 'string'
        ? summaryObj.annotations.title.trim()
        : '';
    if (customTitle) return customTitle;
    return typeof summaryObj.summary === 'string' ? summaryObj.summary.trim() : '';
}

function needsTitleTranslation(title) {
    if (typeof title !== 'string') return false;
    const trimmed = title.trim();
    if (!trimmed || hasChinese(trimmed)) return false;
    return /[A-Za-z\u00C0-\u024F\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF]/.test(trimmed);
}

function parseProtoTimestampMs(ts) {
    if (ts === null || ts === undefined || ts === '') return 0;
    if (typeof ts === 'number') {
        if (!Number.isFinite(ts) || ts <= 0) return 0;
        return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
    }
    if (typeof ts === 'string') {
        const trimmed = ts.trim();
        if (!trimmed) return 0;
        if (/^\d+(\.\d+)?$/.test(trimmed)) {
            const num = Number(trimmed);
            return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    if (typeof ts === 'object') {
        const sec = Number(ts.seconds ?? ts.sec ?? 0);
        const nanos = Number(ts.nanos ?? 0);
        if (Number.isFinite(sec) && sec > 0) {
            return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
        }
    }
    return 0;
}

function shouldAutoRenameSummary(summaryObj, { convId = '', processedIds = null } = {}) {
    if (!summaryObj || typeof summaryObj !== 'object') return false;
    const key = String(convId || '').trim().toLowerCase();
    if (key && processedIds) {
        if (typeof processedIds.has === 'function' && processedIds.has(key)) return false;
        if (typeof processedIds === 'object' && Object.prototype.hasOwnProperty.call(processedIds, key)) return false;
    }

    const effectiveTitle = getEffectiveTrajectoryTitle(summaryObj);
    if (!effectiveTitle) return true;
    return needsTitleTranslation(effectiveTitle);
}

function sanitizeGeneratedChineseTitle(raw, maxLen = MAX_TITLE_LEN) {
    let text = String(raw || '').trim();
    if (!text) return '';
    text = text.replace(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/g, '$1').trim();
    const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    let s = firstLine.replace(/^(?:标题|中文标题|对话标题|总结|Title)\s*[：:]\s*/i, '').trim();
    for (let i = 0; i < 3; i++) {
        const next = s
            .replace(/^[，,、：:；;。！？!?\-—·.\s]+|[，,、：:；;。！？!?\-—·.\s]+$/g, '')
            .replace(/^[“"'`「『《【]+|[”"'`」』》】]+$/g, '')
            .trim();
        if (next === s) break;
        s = next;
    }
    if (!s || countChinese(s) < 2) return '';
    s = truncateCleanly(s, maxLen);
    if (!s || countChinese(s) < 2 || GENERIC_BLACKLIST_RE.test(s) || GREETING_ONLY_RE.test(s)) {
        return '';
    }
    return s;
}

module.exports = {
    hasChinese,
    countChinese,
    extractFirstUserRequest,
    deriveChineseTitle,
    sanitizeGeneratedChineseTitle,
    shouldAutoRenameSummary,
    getEffectiveTrajectoryTitle,
    needsTitleTranslation,
    parseProtoTimestampMs
};
